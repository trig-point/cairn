import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "../src/herdr-signing/mac-tools.ts";
import { SETUP_CLOUDFLARE_API, SETUP_CLOUDFLARE_TOKEN_PAGE, SETUP_CLOUDFLARE_ACCESS_SUFFIX, SETUP_CLOUDFLARE_ADD_SITE, SETUP_CLOUDFLARE_ONE_ORIGIN } from "@cairn/contract/config";
import { readFile, mkdtemp, writeFile, symlink, link, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { inspect } from "node:util";
import { stat } from "node:fs/promises";
import { createWindowsConfigWriteOperations, nativeHandleIdentity, type NativeFileReading } from "@cairn/host-service";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { SteppedClock } from "./support/setup-clock.mts";
import { createSetupHandoffs, type SetupHandoffs } from "../src/setup-handoffs.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { SetupCancelled } from "../src/setup-types.ts";
import { cloudflareSetup } from "../src/setup/cloudflare-steps.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { askSetupQuestions } from "../src/setup-questions.ts";
import { createCloudflareClient, CloudflareError, readCloudflareToken, type CloudflareClient } from "../src/setup/cloudflare-client.ts";
import { checkCloudflareZoneLayout, checkCloudflareAccount, listCloudflareAccounts, checkCloudflareToken, checkCloudflareZone, checkCloudflareOrganization, checkCloudflareIdentityProvider, createCloudflareOrganization, createCloudflareIdentityProvider, cloudflareTokenLink, cloudflareTokenCleanup } from "../src/setup/cloudflare-account.ts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { withOutsideCommands, withOutsideCommandStep } from "../src/outside-command.ts";
import { SETUP_STEP_CEILING_MS } from "../src/setup-runner.ts";
import { withWindowsFixturePowerShell } from "./support/windows-private-fixture.mts";

const fixtures = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/responses.json", import.meta.url), "utf8")) as {
  account: { id: string; name: string }; zone: { id: string; name: string; status: string; type: string; account: { id: string } };
  organization: { auth_domain: string; name: string }; provider: { id: string; name: string; type: string }; token: { id: string; status: string };
};
const accountId = fixtures.account.id;
const onboardingPage = `${SETUP_CLOUDFLARE_ONE_ORIGIN}/${accountId}/onboarding`;
const testOptions = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const secret = "test".repeat(10);
const success = (result: unknown, result_info?: unknown): Response => Response.json({ success: true, errors: [], messages: [], result, ...(result_info === undefined ? {} : { result_info }) });
const failure = (status: number, message = "upstream failed"): Response => Response.json({ success: false, errors: [{ code: 1000, message }], messages: [], result: null }, { status });
const missing = () => failure(404, "organization not found");
await test("domain choices accept a number or name and check DNS before offering a free hostname", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudflare-choices-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const choice of ["", "1", fixtures.zone.name.toUpperCase(), "2"]) {
    const other = { ...fixtures.zone, id: "d".repeat(32), name: "other.test" };
    const zones = choice === "" ? [fixtures.zone] : [fixtures.zone, other];
    const selected = choice === "2" ? other : fixtures.zone;
    const api = harness([success(fixtures.token), success(zones), success([{ name: `cairn.${selected.name}` }]), success([{ name: `cairn-2.${selected.name}` }]), success([]), success([]), success([])]);
    let pasted = false;
    const session = cloudflareSetup({ interactive: true, prompt: assert.fail, fetcher: api.fetcher });
    const handoffs: SetupHandoffs = { human: assert.fail, terminal: assert.fail, secret: async (_instruction, use) => {
      const token = Buffer.from(secret); pasted = true;
      try { await use(token); } finally { token.fill(0); }
    } };
    const defaults: string[] = [];
    let attempts = 0;
    try {
      const answers = await askSetupQuestions((question, fallback) => {
        assert.ok(pasted);
        if (question === "Your domain on Cloudflare?") {
          assert.equal(fallback, choice === "" ? fixtures.zone.name : "");
          return Promise.resolve(attempts++ === 0 ? `missing.${fixtures.zone.name}` : choice);
        }
        if (question.endsWith("hostname?")) {
          assert.equal(api.calls.at(-1)?.path.includes("/dns_records?name="), true);
          defaults.push(fallback);
        }
        return Promise.resolve(question === "Allowed sign-in email?" ? "person@example.test" : "");
      }, () => {}, "host", new AbortController().signal, undefined, undefined,
      { role: "host", nodeId: "host", agents: ["claude"], gatewayKinds: ["claude"], modelGatewayMachine: "host" }, session.questions({ platform: process.platform, environment: { HOME: root } }, handoffs));
      assert.equal(answers.cloudflare?.domain, selected.name);
      assert.deepEqual(defaults, [`cairn-3.${selected.name}`, `cairn-uplink.${selected.name}`, `cairn-relay.${selected.name}`]);
      assert.ok(api.calls.slice(2).every(call => call.path.startsWith(`/client/v4/zones/${selected.id}/dns_records?`)));
      assert.equal(api.responses.length, 0);
    } finally { session.dispose(); api.client.dispose(); }
  }
}));
await test("empty or malformed zones and failed DNS reads never offer an unchecked default", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudflare-no-choices-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const responses of [[success([])], [success([{}])], [success(null)], [success([fixtures.zone]), failure(403)]]) {
    const api = harness([success(fixtures.token), ...responses]);
    const session = cloudflareSetup({ interactive: true, prompt: assert.fail, fetcher: api.fetcher });
    const questions = session.questions({ platform: process.platform, environment: { HOME: root } }, { human: assert.fail, terminal: assert.fail, secret: (_instruction, use) => use(Buffer.from(secret)) });
    try {
      if (responses.length === 1) await assert.rejects(questions.zones(new AbortController().signal));
      else {
        await questions.zones(new AbortController().signal);
        await assert.rejects(questions.hostnameDefault(fixtures.zone.name, "cairn", new AbortController().signal));
      }
      assert.equal(api.responses.length, 0);
    } finally { session.dispose(false); api.client.dispose(); }
  }
}));
await test("pre-question Cloudflare reads stop at the step deadline without timing the token prompt", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudflare-deadline-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const stalled of ["verify", "zones", "dns_records", "dns_variant"]) {
    const clock = new SteppedClock();
    const reached = Promise.withResolvers<void>();
    let dnsReads = 0;
    let requestAborted = false;
    const session = cloudflareSetup({ interactive: true, prompt: assert.fail, clock, fetcher: (input, options) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (stalled === "dns_variant" && path.endsWith("dns_records") && ++dnsReads === 1) {
        clock.advance(SETUP_STEP_CEILING_MS / 2);
        return Promise.resolve(success([{ name: `cairn.${fixtures.zone.name}` }]));
      }
      if (path.endsWith(stalled) || stalled === "dns_variant" && dnsReads === 2) {
        reached.resolve();
        return new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => {
          requestAborted = true; reject(new Error("Request aborted", { cause: options!.signal!.reason }));
        }, { once: true }));
      }
      return Promise.resolve(success(path.endsWith("verify") ? fixtures.token : [fixtures.zone]));
    } });
    const questions = session.questions({ platform: process.platform, environment: { HOME: root } }, { human: assert.fail, terminal: assert.fail, secret: (_instruction, use) => {
      assert.equal(clock.callbacks.size, 0, "The token prompt must not consume the network deadline");
      return use(Buffer.from(secret));
    } });
    const pending = (async () => {
      await questions.zones(new AbortController().signal);
      if (stalled.startsWith("dns_")) await questions.hostnameDefault(fixtures.zone.name, "cairn", new AbortController().signal);
    })();
    const rejected = assert.rejects(pending);
    await reached.promise;
    assert.equal(clock.callbacks.size, 1, "Cloudflare read must have a step deadline");
    clock.advance(stalled === "dns_variant" ? SETUP_STEP_CEILING_MS / 2 : SETUP_STEP_CEILING_MS);
    const abortedWithinDeadline = requestAborted;
    if (!requestAborted) clock.advance(SETUP_STEP_CEILING_MS);
    try { await rejected; assert.equal(clock.callbacks.size, 0); assert.equal(abortedWithinDeadline, true, "Variants share one lookup deadline"); }
    finally { session.dispose(false); }
  }
}));
await test("failed token-file runs keep the file instead of asking for a paste", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudflare-file-rerun-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = await writeTokenFixture(join(root, "token"), secret);
  for (const [initiallyVerified, status] of [[false, "unknown"], [true, "unknown"], [true, "expired"]] as const) {
    const api = harness([...(initiallyVerified ? [success(fixtures.token)] : []), success(status === "expired" ? { ...fixtures.token, status } : {})]);
    const session = cloudflareSetup({ interactive: false, tokenFile: file, prompt: assert.fail, fetcher: api.fetcher });
    try {
      const check = () => session.steps[0]!.check({ answers: { role: "host" } as SetupAnswers, platform: process.platform, environment: { HOME: root }, repositoryRoot: root }, new AbortController().signal);
      if (initiallyVerified) assert.equal((await check()).state, "done-and-ours");
      assert.equal((await check()).state, status === "expired" ? "conflicting" : "unknown");
      assert.equal(session.dispose(false)?.instruction, status === "expired" ? "Create a new cairn-setup token before rerunning setup." : "Keep the cairn-setup token file for the rerun.");
      assert.equal(await readFile(file, "utf8"), secret);
    } finally { session.dispose(); api.client.dispose(); }
  }
}));
await test("Cloudflare list retries stop at the question deadline", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudflare-retry-deadline-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ["zones", "dns_records"]) {
    const clock = new SteppedClock();
    const waiting = Promise.withResolvers<void>();
    const set = clock.set.bind(clock);
    clock.set = (callback, milliseconds) => { const handle = set(callback, milliseconds); if (milliseconds === 1_000) waiting.resolve(); return handle; };
    const session = cloudflareSetup({ interactive: true, prompt: assert.fail, clock, fetcher: input => {
      const requested = new URL(input instanceof Request ? input.url : input).pathname;
      if (requested.endsWith(path)) {
        clock.advance(SETUP_STEP_CEILING_MS - 500);
        return Promise.resolve(success([], { page: 1, total_count: 1, total_pages: 1 }));
      }
      return Promise.resolve(success(requested.endsWith("verify") ? fixtures.token : [fixtures.zone]));
    } });
    const questions = session.questions({ platform: process.platform, environment: { HOME: root } },
      { human: assert.fail, terminal: assert.fail, secret: (_instruction, use) => use(Buffer.from(secret)) });
    const pending = (async () => { await questions.zones(new AbortController().signal); if (path === "dns_records") await questions.hostnameDefault(fixtures.zone.name, "cairn", new AbortController().signal); })();
    const rejected = assert.rejects(pending);
    await waiting.promise;
    clock.advance(500);
    const pendingTimers = clock.callbacks.size;
    clock.step();
    try { await rejected; assert.equal(pendingTimers, 0, "The deadline must cancel the retry wait"); }
    finally { session.dispose(false); }
  }
}));
await test("Cloudflare HTTP logs slow success, typed rejection and redacted transport failure under the step deadline", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudflare-log-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const local = { platform: process.platform, environment: { HOME: root, USERPROFILE: root, LOCALAPPDATA: root } };
  for (const outcome of ["slow", "rejected", "transport", "deadline"] as const) {
    const deadline = new AbortController(); const clock = new SteppedClock(); let elapsed = 0; let calls = 0;
    let requestTimers = 0;
    const ready = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    const client = createCloudflareClient(Buffer.from(secret), async (_url, options) => {
      calls++; ready.resolve(); await release.promise;
      if (outcome === "transport") throw new Error(`offline ${secret}; Bearer synthetic-header-secret`);
      if (outcome === "deadline") options!.signal!.throwIfAborted();
      return outcome === "rejected" ? failure(403, `vendor body ${secret}`) : success(fixtures.token);
    });
    const path = join(root, `${outcome}.jsonl`);
    try {
      const pending = withOutsideCommands(local, () => withOutsideCommandStep({ signal: deadline.signal, milliseconds: 60_000, clock, now: () => elapsed },
        async () => {
          const timer = context.mock.method(AbortSignal, "timeout", () => { requestTimers++; return new AbortController().signal; });
          try { return await client.request("/user/tokens/verify"); }
          finally { timer.mock.restore(); }
        }), { path }).catch((error: unknown) => error);
      await ready.promise; elapsed = outcome === "deadline" ? 60_000 : 40_000;
      if (outcome === "deadline") deadline.abort(new Error("Step deadline"));
      release.resolve(); const result = await pending;
      assert.equal(requestTimers, 0, "Cloudflare installed a separate request timer");
      const text = await readFile(path, "utf8"); const row = JSON.parse(text.trim()) as Record<string, unknown>;
      assert.equal(calls, 1); assert.equal(row.elapsedMs, elapsed); assert.deepEqual(row.limit, { kind: "step", milliseconds: 60_000 });
      assert.doesNotMatch(text + inspect(result, { depth: null }), new RegExp(`${secret}|synthetic-header-secret|vendor body`));
      if (outcome === "slow") { assert.deepEqual(result, { result: fixtures.token }); assert.equal(row.exitCode, 0); }
      else { assert.ok(result instanceof CloudflareError); assert.equal(result.kind, outcome === "rejected" ? "authentication" : "unknown");
        assert.equal(result.rejected, outcome === "rejected"); assert.equal(result.status, outcome === "rejected" ? 403 : 0);
        assert.deepEqual(result.codes, outcome === "rejected" ? [1000] : []); assert.ok(result.cause); assert.notEqual(row.stderrTail, ""); }
    } finally { client.dispose(); }
  }
}));
type Call = { path: string; method: string; body: unknown };
function harness(responses: (Response | Error)[], clock: ToolClock = new SteppedClock()) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = (input, options) => {
    const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, new URL(SETUP_CLOUDFLARE_API).origin);
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("Authorization"), `Bearer ${secret}`);
    calls.push({ path: `${url.pathname}${url.search}`, method: options?.method ?? "GET", body: typeof options?.body === "string" ? JSON.parse(options.body) : undefined });
    const next = responses.shift();
    assert.ok(next, "unexpected API call");
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next);
  };
  return { client: createCloudflareClient(Buffer.from(secret), fetcher, clock), calls, responses, fetcher, clock };
}
// Returns the path written: Windows secures a directory it creates, not the temp directory that already exists.
async function writeTokenFixture(file: string, value: string): Promise<string> {
  if (process.platform !== "win32") {
    await writeFile(file, value, { mode: 0o600 });
    return file;
  }
  const writer = createWindowsConfigWriteOperations();
  const privateFile = join(dirname(file), "private", basename(file));
  await writer.createPrivateDirectory(dirname(privateFile)); await writer.writeNewFile(privateFile, value);
  return privateFile;
}
async function actionSession(responses: (Response | Error)[], prompt = () => Promise.resolve("team")) {
  const api = harness([success(fixtures.token), success([fixtures.account]), ...responses]);
  // Setup constructs its own client, which must share the harness's stepped clock.
  const set = mock.method(SYSTEM_TOOL_CLOCK, "set", api.clock.set.bind(api.clock));
  const clear = mock.method(SYSTEM_TOOL_CLOCK, "clear", api.clock.clear.bind(api.clock));
  const session = cloudflareSetup({ interactive: true, prompt, fetcher: api.fetcher });
  const context = { answers: { role: "host", cloudflare: { domain: fixtures.zone.name, browserHostname: `browser.${fixtures.zone.name}`, uplinkHostname: `uplink.${fixtures.zone.name}` } } as SetupAnswers, platform: process.platform, environment: {}, repositoryRoot: "/unused" };
  const signal = new AbortController().signal;
  const handoffs: SetupHandoffs = { human: () => Promise.reject(new Error("unexpected human stop")), terminal: () => Promise.reject(new Error("unexpected terminal")), secret: async (_instruction, use) => {
    const buffer = Buffer.from(secret); try { await use(buffer); } finally { buffer.fill(0); }
  } };
  await session.steps[0]!.action(context, handoffs, signal);
  assert.equal((await session.steps[1]!.check(context, signal)).state, "done-and-ours");
  return { ...api, ...session, context, signal, handoffs, dispose: (succeeded = true) => {
    try { return session.dispose(succeeded); }
    finally { set.mock.restore(); clear.mock.restore(); }
  } };
}
await test("readiness rechecks account, zone, organization and provider before handing off the client", testOptions, async () => {
  const input = await actionSession([success([fixtures.account]), success([fixtures.zone]), success(fixtures.organization), success([fixtures.provider])]);
  try {
    const ready = await input.getReadiness(fixtures.zone.name, input.signal);
    assert.equal(ready.accountId, accountId);
    assert.equal(ready.zoneId, fixtures.zone.id);
    assert.equal(ready.zoneName, fixtures.zone.name);
    assert.equal(ready.identityProviderId, fixtures.provider.id);
    assert.equal(ready.teamDomain, fixtures.organization.auth_domain);
    assert.deepEqual(Object.keys(ready).sort(), ["accountId", "client", "identityProviderId", "teamDomain", "zoneId", "zoneName"]);
    assert.ok(input.calls.every((call) => call.method === "GET"));
    assert.equal(input.responses.length, 0);
    input.dispose();
    await assert.rejects(input.getReadiness(fixtures.zone.name));
  } finally { input.dispose(); input.client.dispose(); }
});
await test("readiness refuses unselected, cancelled, empty, mismatched and failed observations", testOptions, async () => {
  const unstarted = cloudflareSetup({ interactive: false, prompt: () => assert.fail("must not ask") });
  await assert.rejects(unstarted.getReadiness(fixtures.zone.name), /token/);
  unstarted.dispose();
  for (const responses of [
    [failure(403)], [success([])], [success([fixtures.account]), success([])],
    [success([fixtures.account]), success([{ ...fixtures.zone, account: { id: "123e105f4ecef8ad9ca31a8372d0c353" } }])],
    [success([fixtures.account]), success([fixtures.zone]), missing()],
    [success([fixtures.account]), success([fixtures.zone]), success(fixtures.organization), success([])],
    [success([fixtures.account]), success([fixtures.zone]), success(fixtures.organization), success([{}])],
  ]) {
    const input = await actionSession(responses);
    try { await assert.rejects(input.getReadiness(fixtures.zone.name)); assert.ok(input.calls.every((call) => call.method === "GET")); }
    finally { input.dispose(); input.client.dispose(); }
  }
  const input = await actionSession([]);
  try { await assert.rejects(input.getReadiness(fixtures.zone.name, AbortSignal.abort())); assert.equal(input.calls.length, 2); }
  finally { input.dispose(); input.client.dispose(); }
});
await test("organization action retries a name collision without changing other settings", testOptions, async () => {
  const names = ["taken", "available"];
  const input = await actionSession([missing(), missing(), failure(409), missing(), missing(), success(fixtures.organization), success(fixtures.organization)], () => Promise.resolve(names.shift()!));
  try {
    await input.steps[3]!.action(input.context, input.handoffs, input.signal);
    assert.equal(names.length, 0);
    assert.deepEqual(input.calls.filter((call) => call.method === "POST").map((call) => call.body), [
      { name: "taken", auth_domain: `taken${SETUP_CLOUDFLARE_ACCESS_SUFFIX}` }, { name: "available", auth_domain: `available${SETUP_CLOUDFLARE_ACCESS_SUFFIX}` }]);
  } finally { input.dispose(); input.client.dispose(); }
});
await test("organization action hands a plan refusal to onboarding and checks completion", testOptions, async () => {
  const input = await actionSession([missing(), missing(), failure(403, "select a subscription plan"), missing(), success(fixtures.organization)]);
  let handedOff = false;
  try {
    await input.steps[3]!.action(input.context, { ...input.handoffs, human: async (instruction, check, page) => {
      assert.match(instruction, /free plan/); assert.ok(page?.endsWith(`/${accountId}/onboarding`));
      assert.equal((await check()).state, "done-and-ours"); handedOff = true;
    } }, input.signal);
    assert.equal(handedOff, true);
  } finally { input.dispose(); input.client.dispose(); }
});
await test("organization action hands a plan refusal on the read to onboarding", testOptions, async () => {
  const input = await actionSession([failure(403, "select a subscription plan"), success(fixtures.organization)],
    () => assert.fail("must not ask for a team name"));
  const pages: (string | undefined)[] = [];
  try {
    await input.steps[3]!.action(input.context, { ...input.handoffs, human: async (instruction, check, page) => {
      assert.equal(instruction, "Finish Zero Trust onboarding with the free plan.");
      pages.push(page);
      assert.equal((await check()).state, "done-and-ours");
    } }, input.signal);
    assert.deepEqual(pages, [onboardingPage]);
    assert.deepEqual(input.calls.slice(2).map((call) => call.method), ["GET", "GET"]);
  } finally { input.dispose(); input.client.dispose(); }
});
await test("provider action creates One-time PIN only after a complete empty list", testOptions, async () => {
  const pin = { ...fixtures.provider, type: "onetimepin", name: "One-time PIN" };
  const input = await actionSession([success([], { page: 1, total_count: 0 }), success(pin), success([pin])]);
  try {
    await input.steps[4]!.action(input.context, input.handoffs, input.signal);
    assert.deepEqual(input.calls.filter((call) => call.method === "POST").map((call) => call.body), [{ name: "One-time PIN", type: "onetimepin", config: {} }]);
  } finally { input.dispose(); input.client.dispose(); }
});
await test("tokenFile step verifies a private file without requesting a hidden handoff", testOptions, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cai2858-step-file-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = await writeTokenFixture(join(directory, "token"), secret);
  const api = harness([success(fixtures.token)]);
  const session = cloudflareSetup({ interactive: false, tokenFile: file, prompt: () => assert.fail("must not ask"), fetcher: api.fetcher });
  try {
    assert.equal((await session.steps[0]!.check({ answers: { role: "host" } as SetupAnswers, platform: process.platform, environment: {}, repositoryRoot: "/unused" }, new AbortController().signal)).state, "done-and-ours");
    assert.equal(api.calls.length, 1);
  } finally { session.dispose(); api.client.dispose(); }
});
await test("zone action polls through the real handoff within the runner budget", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cai2858-zone-action-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const ready of [true, false]) {
    const pending = () => success([{ ...fixtures.zone, status: "pending" }]);
    const input = await actionSession([pending(), pending(), pending(), ready ? success([fixtures.zone]) : pending(), ...(ready ? [success([fixtures.zone])] : [])]);
    const clock = new SteppedClock();
    const polling = Promise.withResolvers<void>();
    const set = clock.set.bind(clock);
    clock.set = (callback, milliseconds) => { const handle = set(callback, milliseconds); if (milliseconds === 1_000) polling.resolve(); return handle; };
    const step = input.steps[2]!;
    const lines: string[] = [];
    const running = runSetupSteps([{ ...step, action: (current, handoffs, signal) => step.action(current, { ...handoffs, human: (...request) => createSetupHandoffs({ clock, signal, print: () => undefined, mode: "interactive", isTTY: true, runProgram: () => Promise.resolve() }).human(...request) }, signal) }],
      { ...input.context, environment: { HOME: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") } }, { clock, print: (line) => { lines.push(line); } });
    try {
      await polling.promise; clock.advance(ready ? 1_000 : 600_000);
      const result = await running;
      assert.equal(result.exitCode, ready ? 0 : 1);
      if (!ready) assert.match(result.reason!, /timed out/);
      assert.equal(clock.callbacks.size, 0);
      assert.ok(input.calls.every((call) => call.method === "GET"));
    } finally { input.dispose(); input.client.dispose(); }
  }
}));
await test("Windows token input requires a private native reading bound to the open file", testOptions, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cai2858-windows-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = await writeTokenFixture(join(directory, "token"), secret);
  const safe: NativeFileReading = { kind: "read", identity: nativeHandleIdentity(await stat(file, { bigint: true })), owner: "owner", user: "owner", private: true, reparse: false, realPath: file };
  for (const reading of [{ ...safe, private: false }, { ...safe, reparse: true }, { ...safe, owner: "other" }, { ...safe, identity: { volume: "different", fileId: "different" } }, { ...safe, realPath: `${file}-other` }, { kind: "unreadable", reason: "denied" }] as NativeFileReading[]) {
    await assert.rejects(readCloudflareToken(file, { platform: "win32", inspectFile: () => Promise.resolve(reading) }), CloudflareError);
  }
  let inspected = false;
  const value = await readCloudflareToken(file, { platform: "win32", inspectFile: (path, kind) => { assert.equal(path, file); assert.equal(kind, "file"); inspected = true; return Promise.resolve(safe); } });
  assert.equal(inspected, true); assert.equal(value.toString(), secret); value.fill(0);
});
await test("Windows token input rejects hard links even with a private native reading", testOptions, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cai2858-hard-link-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = await writeTokenFixture(join(directory, "token"), secret);
  await link(file, join(directory, "alias"));
  const stats = await stat(file, { bigint: true });
  assert.equal(stats.nlink, 2n);
  const safe: NativeFileReading = { kind: "read", identity: nativeHandleIdentity(stats), owner: "owner", user: "owner", private: true, reparse: false, realPath: file };
  await assert.rejects(readCloudflareToken(file, { platform: "win32", inspectFile: () => Promise.resolve(safe) }), CloudflareError);
});
await test("account action repeats a mistyped ID before accepting an observed choice", testOptions, async () => {
  const other = { ...fixtures.account, id: "123e105f4ecef8ad9ca31a8372d0c353" };
  const api = harness([success(fixtures.token), success([fixtures.account, other]), success([fixtures.account, other])]);
  const replies = ["mistyped-account", accountId];
  const session = cloudflareSetup({ interactive: true, fetcher: api.fetcher, prompt: () => Promise.resolve(replies.shift()!) });
  const context = { answers: { role: "host" } as SetupAnswers, platform: process.platform, environment: {}, repositoryRoot: "/unused" };
  const signal = new AbortController().signal;
  const handoffs = { human: () => Promise.resolve(), terminal: () => Promise.resolve(), secret: async (_instruction: string, use: (buffer: Buffer) => Promise<void>) => { await use(Buffer.from(secret)); } };
  try {
    await session.steps[0]!.action(context, handoffs, signal);
    await session.steps[1]!.action(context, handoffs, signal);
    assert.equal(replies.length, 0, "Mistyped account was not re-asked");
    assert.equal((await session.steps[1]!.check(context, signal)).state, "done-and-ours");
  } finally { session.dispose(); api.client.dispose(); }
});

await test("token template contains all six permissions and explicit all-account/all-zone scope", testOptions, () => {
  const url = new URL(cloudflareTokenLink());
  assert.equal(url.origin, new URL(SETUP_CLOUDFLARE_TOKEN_PAGE).origin);
  assert.equal(url.pathname, "/profile/api-tokens");
  assert.equal(url.searchParams.get("accountId"), "*");
  assert.equal(url.searchParams.get("zoneId"), "all");
  assert.equal(url.searchParams.get("name"), "cairn-setup");
  const expected = [{ key: "argotunnel", type: "edit" }, { key: "dns", type: "edit" }, { key: "access", type: "edit" }, { key: "access_acct", type: "edit" }, { key: "account_settings", type: "read" }, { key: "zone", type: "read" }];
  assert.deepEqual(JSON.parse(url.searchParams.get("permissionGroupKeys")!), expected);
  assert.deepEqual(cloudflareTokenCleanup(), { instruction: "Delete the cairn-setup token.", page: SETUP_CLOUDFLARE_TOKEN_PAGE });
});
const manualTokenInstructions = [
  "If Cloudflare asks, select your account first.",
  "Form incomplete? Choose Create Custom Token with All accounts and All zones.",
  "Account, Cloudflare Tunnel, Edit",
  "Zone, DNS, Edit",
  "Account, Access: Apps and Policies, Edit",
  "Account, Access: Organizations, Identity Providers, and Groups, Edit",
  "Account, Account Settings, Read",
  "Zone, Zone, Read",
];

await test("the token step prints manual permissions after the creation link", testOptions, async () => {
  const api = harness([success(fixtures.token)]);
  const session = cloudflareSetup({ interactive: true, prompt: () => assert.fail("must not ask"), fetcher: api.fetcher });
  const lines: string[] = [];
  const signal = new AbortController().signal;
  const context = { answers: { role: "host" } as SetupAnswers, platform: process.platform, environment: {}, repositoryRoot: "/unused" };
  const handoffs = createSetupHandoffs({
    clock: SYSTEM_TOOL_CLOCK, signal, print: line => lines.push(line), mode: "interactive", isTTY: true,
    readSecret: prompt => {
      assert.equal(prompt, "Create the cairn-setup token, then paste it.");
      return Promise.resolve(Buffer.from(secret));
    },
  });
  try {
    await session.steps[0]!.action(context, handoffs, signal);
    assert.deepEqual(lines, ["Create the cairn-setup token, then paste it.", "Open in a browser:", cloudflareTokenLink(), ...manualTokenInstructions]);
  } finally { session.dispose(); api.client.dispose(); }
});

await test("runner prints the creation link for expired and disabled tokens", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cai2858-inactive-token-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = await writeTokenFixture(join(root, "token"), secret);
  const setupContext = {
    answers: { role: "host" } as SetupAnswers, platform: process.platform, repositoryRoot: "/unused",
    environment: { HOME: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") },
  };
  const ordinaryStop: string[] = [];
  const stop = await runSetupSteps([{
    id: "cloudflare-zone", applies: () => true,
    check: () => Promise.resolve({ state: "conflicting", reason: "Add your domain.", url: SETUP_CLOUDFLARE_ADD_SITE }),
    action: () => assert.fail("must not act"),
  }], setupContext, { print: line => ordinaryStop.push(line) });
  assert.equal(stop.exitCode, 1);
  assert.deepEqual(ordinaryStop, ["cloudflare-zone: Add your domain.", "Open in a browser:", SETUP_CLOUDFLARE_ADD_SITE]);

  for (const status of ["expired", "disabled"]) {
    const api = harness([success({ ...fixtures.token, status })]);
    const session = cloudflareSetup({ interactive: false, tokenFile: file, prompt: () => assert.fail("must not ask"), fetcher: api.fetcher });
    const lines: string[] = [];
    try {
      const result = await runSetupSteps([session.steps[0]!], setupContext, { print: (line) => { lines.push(line); } });
      assert.equal(result.exitCode, 1);
      assert.equal(result.check?.state, "conflicting");
      const linkIndex = lines.indexOf(cloudflareTokenLink());
      assert.ok(linkIndex >= 0, `${status} refusal must print the token creation link`);
      assert.deepEqual(lines.slice(linkIndex + 1), manualTokenInstructions);
      assert.equal(api.calls.length, 1);
    } finally { session.dispose(); api.client.dispose(); }
  }
}));
await test("account selection requires a unique observed account, including later pages", testOptions, async () => {
  const other = { id: "123e105f4ecef8ad9ca31a8372d0c353", name: "Other account" };
  const { client, calls } = harness([success([fixtures.account], { page: 1, total_count: 2 }), success([other], { page: 2, total_count: 2 })]);
  assert.deepEqual(await listCloudflareAccounts(client), [fixtures.account, other]);
  assert.match(calls[1]!.path, /page=2/);
  for (const [accounts, selected, state] of [[[fixtures.account], undefined, "done-and-ours"], [[fixtures.account, other], undefined, "conflicting"], [[fixtures.account, other], other.id, "done-and-ours"], [[], undefined, "conflicting"], [[{}], undefined, "unknown"], [[fixtures.account, fixtures.account], undefined, "unknown"], [[fixtures.account], other.id, "conflicting"]] as const) {
    const current = harness([success(accounts)]);
    assert.equal((await checkCloudflareAccount(current.client, selected)).state, state);
  }
});
await test("a missing page, malformed envelope, wrong page, and denied observations never become absence", testOptions, async (context) => {
  context.mock.method(globalThis, "setTimeout", () => assert.fail("retry used the real clock"));
  for (const responses of [Array.from({ length: 4 }, () => success([], { total_count: 2 })), [success([fixtures.account], { page: 9, total_count: 1 })], [Response.json({ success: true })], [failure(403)], [new Error(secret)]]) {
    const api = harness(responses);
    const attempts = responses.length;
    try {
      const pending = checkCloudflareAccount(api.client);
      await finishRetries(pending, api.clock, attempts === 4 ? 3 : 0);
      assert.equal((await pending).state, "unknown");
      assert.equal(api.calls.length, attempts);
      assert.equal(api.responses.length, 0);
    } finally { api.client.dispose(); }
  }
});
await test("zone must match the selected account and exact active full zone", testOptions, async () => {
  for (const [zones, expected] of [[[fixtures.zone], "done-and-ours"], [[], "absent"], [[{ ...fixtures.zone, status: "pending" }], "absent"], [[{ ...fixtures.zone, type: "partial" }], "conflicting"], [[{ ...fixtures.zone, account: { id: "123e105f4ecef8ad9ca31a8372d0c353" } }], "conflicting"], [[fixtures.zone, fixtures.zone], "conflicting"], [[{}], "unknown"]] as const) {
    const { client } = harness([success(zones)]);
    const checked = await checkCloudflareZone(client, accountId, "example.test");
    assert.equal(checked.state, expected);
    if (checked.state === "absent") assert.match(checked.url!, /dns\/zone-setups/);
  }
  const invalid = harness([]);
  assert.equal((await checkCloudflareZone(invalid.client, accountId, "not a domain")).state, "conflicting");
  assert.equal(invalid.calls.length, 0);
});
await test("existing organization is reused unchanged and secret provider config never escapes", testOptions, async () => {
  const { client, calls } = harness([success(fixtures.organization), success([fixtures.provider])]);
  const organization = await createCloudflareOrganization(client, accountId, "different-team");
  assert.deepEqual(organization, { state: "done-and-ours", value: { name: fixtures.organization.name, auth_domain: fixtures.organization.auth_domain } });
  const provider = await createCloudflareIdentityProvider(client, accountId);
  assert.deepEqual(provider, { state: "done-and-ours", value: { id: fixtures.provider.id, name: fixtures.provider.name, type: fixtures.provider.type } });
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.doesNotMatch(JSON.stringify(provider), /synthetic-provider-secret/);
});
await test("uncertain organization writes read back and never blindly retry", testOptions, async () => {
  for (const response of [success(fixtures.organization), missing(), failure(500)]) {
    const { client, calls } = harness([missing(), new Error(`timeout ${secret}`), response]);
    const checked = await createCloudflareOrganization(client, accountId, "test");
    assert.equal(checked.state, response.status === 200 ? "done-and-ours" : "unknown");
    assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  }
});
await test("failed or malformed organization and provider reads never cause creation", testOptions, async () => {
  for (const response of [failure(403), failure(404), failure(500), success(null), success({})]) {
    const first = harness([response]);
    assert.equal((await createCloudflareOrganization(first.client, accountId, "test")).state, "unknown");
    assert.equal(first.calls.length, 1);
  }
  for (const response of [failure(403), success(null), success([{}])]) {
    const second = harness([response]);
    assert.equal((await createCloudflareIdentityProvider(second.client, accountId)).state, "unknown");
    assert.equal(second.calls.length, 1);
  }
  const plan = harness([failure(403, "select a subscription plan")]);
  try {
    const reading = await createCloudflareOrganization(plan.client, accountId, "test");
    assert.deepEqual(reading, { state: "absent", reason: "Choose the free Zero Trust plan, then retry.", url: onboardingPage });
    assert.deepEqual(plan.calls.map((call) => call.method), ["GET"]);
  } finally { plan.client.dispose(); }
});
await test("client errors and inspection contain no token or vendor error body; disposed client cannot call", testOptions, async () => {
  const { client, calls } = harness([failure(403, secret)]);
  await assert.rejects(client.request("/accounts"), (error: unknown) => {
    assert.ok(error instanceof CloudflareError);
    assert.equal(error.kind, "authentication");
    assert.doesNotMatch(inspect(error), new RegExp(secret));
    return true;
  });
  const readings = [];
  for (const { operation, check } of [
    { operation: "zone list", check: (client: CloudflareClient) => checkCloudflareZone(client, accountId, fixtures.zone.name) },
    { operation: "Access organization read", check: (client: CloudflareClient) => checkCloudflareOrganization(client, accountId) },
  ]) {
    const api = harness([failure(403, secret)]);
    try { readings.push([operation, await check(api.client)]); }
    finally { api.client.dispose(); }
  }
  assert.deepEqual(readings, [
    ["zone list", { state: "unknown", reason: "Cloudflare zone list failed: HTTP 403, code 1000. Retry setup." }],
    ["Access organization read", { state: "unknown", reason: "Cloudflare Access organization read failed: HTTP 403, code 1000. Retry setup." }],
  ]);
  assert.doesNotMatch(inspect(client), new RegExp(secret));
  client.dispose();
  await assert.rejects(client.request("/accounts"), CloudflareError);
  assert.equal(calls.length, 1);
  for (const path of ["https://example.test", "//example.test", "/accounts/../../../evil", "/accounts\\evil"]) await assert.rejects(harness([]).client.request(path), CloudflareError);
});
await test("Cloudflare setup identifies failed operations and unreadable replies", testOptions, async () => {
  const cases: {
    operation: string;
    check: (client: CloudflareClient) => Promise<unknown>;
    responses: (reply: Response) => Response[];
    unreadable: () => Response;
    unreadableStatus?: number;
  }[] = [
    { operation: "token verify", check: checkCloudflareToken, responses: reply => [reply], unreadable: () => success({}) },
    { operation: "account token verify", check: checkCloudflareToken,
      responses: reply => [failure(401), success([fixtures.account]), reply], unreadable: () => success({}) },
    { operation: "account list", check: checkCloudflareAccount, responses: reply => [reply], unreadable: () => success([{}]) },
    { operation: "zone list", check: client => checkCloudflareZone(client, accountId, fixtures.zone.name),
      responses: reply => [reply], unreadable: () => success({}) },
    { operation: "Access organization read", check: client => checkCloudflareOrganization(client, accountId),
      responses: reply => [reply], unreadable: () => success({}) },
    { operation: "Access organization create", check: client => createCloudflareOrganization(client, accountId, "cairn"),
      responses: reply => [missing(), reply, missing()], unreadable: () => Response.json({ success: true, errors: [] }), unreadableStatus: 200 },
    { operation: "identity provider read", check: client => checkCloudflareIdentityProvider(client, accountId),
      responses: reply => [reply], unreadable: () => success([{}]) },
    { operation: "identity provider create", check: client => createCloudflareIdentityProvider(client, accountId),
      responses: reply => [success([]), reply, success([])], unreadable: () => new Response("{"), unreadableStatus: 200 },
  ];
  const actual = [];
  const expected = [];
  for (const { operation, check, responses, unreadable, unreadableStatus } of cases) {
    for (const { reply, detail } of [
      { reply: failure(503), detail: "failed: HTTP 503, code 1000" },
      { reply: unreadable(), detail: unreadableStatus === undefined
        ? "returned a reply setup cannot read" : `returned a reply setup cannot read: HTTP ${unreadableStatus}` },
      { reply: new Response("<html>Bad Gateway</html>", { status: 502 }), detail: "returned a reply setup cannot read: HTTP 502" },
    ]) {
      const api = harness(responses(reply));
      try {
        actual.push(await check(api.client));
        expected.push({ state: "unknown", reason: `Cloudflare ${operation} ${detail}. Retry setup.` });
      } finally { api.client.dispose(); }
    }
  }
  assert.deepEqual(actual, expected);
});
await test("token file input rejects missing, empty, malformed, oversized, directories and symlinks without exposing contents", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const directory = await mkdtemp(join(tmpdir(), "cai2858-"));
  try {
    const file = await writeTokenFixture(join(directory, "token"), `${secret}\n`);
    const token = await readCloudflareToken(file);
    assert.equal(token.toString(), secret);
    token.fill(0);
    await writeFile(file, `${secret}.~+/-==\n`);
    const bearer = await readCloudflareToken(file);
    assert.equal(bearer.toString(), `${secret}.~+/-==`); bearer.fill(0);
    for (const [invalid, reason] of [[join(directory, "missing"), "was not found"], [directory, "must be a regular file"]] as const) await assert.rejects(readCloudflareToken(invalid), (error: unknown) => error instanceof CloudflareError && error.message === `${invalid} ${reason}.`);
    await assert.rejects(readCloudflareToken(`${file}\n\u001b[2J`), (error: unknown) => error instanceof CloudflareError && error.message.startsWith(`${file}\\u000a\\u001b[2J `));
    await context.test("a symlink to the token file", { skip: fileSymlinkSkip }, async () => {
      const linked = join(directory, "link");
      await symlink(file, linked);
      await assert.rejects(readCloudflareToken(linked), CloudflareError);
    });
    for (const content of ["", "bad\ninput", "a".repeat(4097)]) {
      await writeFile(file, content);
      try { const value = await readCloudflareToken(file); createCloudflareClient(value).dispose(); assert.fail("invalid token accepted"); }
      catch (error) { assert.ok(error instanceof CloudflareError); assert.equal(error.message, `${file} does not contain a Cloudflare token.`); assert.doesNotMatch(String(error), /bad|aaaaa/); }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}));
await test("supported zone layout requires direct hostnames in one full zone", testOptions, () => {
  assert.equal(checkCloudflareZoneLayout("example.test", ["browser.example.test", "uplink.example.test"]).state, "done-and-ours");
  for (const names of [[], ["example.test"], ["browser.other.test"], ["nested.browser.example.test"], ["*.example.test"]]) assert.equal(checkCloudflareZoneLayout("example.test", names).state, "conflicting");
});
await test("a token file readable by another user is refused", testOptions, async (context) => {
  if (process.platform === "win32") { context.skip("POSIX file-mode contract"); return; }
  const directory = await mkdtemp(join(tmpdir(), "cai2858-mode-"));
  try {
    const file = join(directory, "token");
    await writeFile(file, secret, { mode: 0o600 });
    await chmod(file, 0o644);
    await assert.rejects(readCloudflareToken(file), CloudflareError);
    const session = cloudflareSetup({ interactive: false, tokenFile: file, prompt: () => assert.fail("must not ask"), fetcher: () => assert.fail("must not call Cloudflare") });
    const lines: string[] = [];
    const logPath = join(directory, "setup.jsonl");
    const local = { platform: process.platform, environment: { HOME: directory, XDG_STATE_HOME: join(directory, "state") } };
    try {
      const result = await withOutsideCommands(local, () => runSetupSteps([session.steps[0]!], {
        ...local, answers: { role: "host" } as SetupAnswers, repositoryRoot: "/unused",
      }, { print: (line) => { lines.push(line); } }), { path: logPath });
      const reason = `${file} must be a private file owned by you.`;
      assert.equal(result.exitCode, 1);
      assert.ok(lines.some((line) => line.startsWith(`cloudflare-token: ${reason}`)), lines.join("\n"));
      const log = await readFile(logPath, "utf8");
      assert.ok(log.includes(reason), log);
      assert.doesNotMatch(lines.join("\n") + log, new RegExp(`${secret}|Cannot check this step`));
    } finally { session.dispose(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

await test("cancelling a token-file read clears the acquired token buffer", testOptions, async context => withWindowsFixturePowerShell(async () => {
  const root = await mkdtemp(join(tmpdir(), "cloudflare-cancel-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const file = await writeTokenFixture(join(root, "token"), secret);
  const controller = new AbortController();
  const from = Buffer.from.bind(Buffer); let observed: Buffer | undefined;
  context.mock.method(Buffer, "from", (...argumentsList: unknown[]) => {
    const value = Reflect.apply(from, Buffer, argumentsList) as Buffer;
    if (argumentsList[0] === secret) { observed = value; controller.abort(); }
    return value;
  });
  const session = cloudflareSetup({ interactive: false, tokenFile: file, prompt: assert.fail, fetcher: assert.fail });
  try {
    await assert.rejects(session.steps[0]!.check({ answers: { role: "host" } as SetupAnswers, platform: process.platform, environment: { HOME: root }, repositoryRoot: root }, controller.signal));
    assert.ok(observed); assert.ok(observed.every((byte) => byte === 0));
  } finally { session.dispose(); }
}));

await test("functional account reads verify a token when the verify endpoint lacks permission", testOptions, async () => {
  const user = harness([success(fixtures.token)]);
  assert.equal((await checkCloudflareToken(user.client)).state, "done-and-ours");
  assert.equal(user.calls.length, 1);
  const valid = harness([failure(403), success([fixtures.account])]);
  assert.equal((await checkCloudflareToken(valid.client)).state, "done-and-ours");
  const denied = harness([failure(403), failure(403)]);
  assert.equal((await checkCloudflareToken(denied.client)).state, "unknown");
});
await test("account-owned tokens require active account verification after user rejection", testOptions, async () => {
  const other = { ...fixtures.account, id: "d".repeat(32) };
  for (const accounts of [[fixtures.account], [other, fixtures.account]]) {
    const api = harness([failure(401), success(accounts), ...(accounts.length > 1 ? [failure(401)] : []), success(fixtures.token)]);
    try {
      assert.equal((await checkCloudflareToken(api.client)).state, "done-and-ours");
      assert.equal(api.calls.at(-1)?.path, `/client/v4/accounts/${accountId}/tokens/verify`);
      assert.equal(api.responses.length, 0);
    } finally { api.client.dispose(); }
  }
});
await test("account-token checks keep uncertain discovery and verification distinct from rejection", testOptions, async () => {
  for (const { responses, reason } of [
    { responses: [success([])], reason: "Cloudflare account list failed. Retry setup." },
    ...[success([{}]), success([fixtures.account, fixtures.account])].map(response =>
      ({ responses: [response], reason: "Cloudflare account list returned a reply setup cannot read. Retry setup." })),
    { responses: [failure(503)], reason: "Cloudflare account list failed: HTTP 503, code 1000. Retry setup." },
    ...[success({}), success({ ...fixtures.token, status: "unknown" })].map(response =>
      ({ responses: [success([fixtures.account]), response], reason: "Cloudflare account token verify returned a reply setup cannot read. Retry setup." })),
    { responses: [success([fixtures.account]), failure(503)], reason: "Cloudflare account token verify failed: HTTP 503, code 1000. Retry setup." },
    { responses: [success([fixtures.account]), new Error("offline")], reason: "Cloudflare account token verify failed. Retry setup." },
  ]) {
    const api = harness([failure(401), ...responses]);
    try {
      assert.deepEqual(await checkCloudflareToken(api.client), { state: "unknown", reason });
      assert.equal(api.responses.length, 0);
    } finally { api.client.dispose(); }
  }
});
await test("rejected tokens request replacement while uncertain checks keep the token for retry", testOptions, async () => {
  const rejected = () => Response.json({ success: false, errors: [{ code: 9109, message: "Invalid access token" }], result: null }, { status: 403 });
  const context = { answers: { role: "host" } as SetupAnswers, platform: process.platform, environment: {}, repositoryRoot: "/unused" };
  const signal = new AbortController().signal;
  for (const scenario of [
    { name: "verify 401/1000", responses: [failure(401), rejected()], rejected: true, account: false },
    ...[failure(401), rejected(), success({ ...fixtures.token, status: "disabled" }), success({ ...fixtures.token, status: "expired" })].map(response =>
      ({ name: "account token rejected", responses: [failure(401), success([fixtures.account]), response], rejected: true, account: false })),
    { name: "fallback account 403/9109", responses: [failure(403), rejected()], rejected: true, account: false },
    { name: "account 403/9109", responses: [rejected()], rejected: true, account: true },
    { name: "verify 503", reason: "Cloudflare token verify failed: HTTP 503, code 1000. Retry setup.", responses: [failure(503)], rejected: false, account: false },
    { name: "fallback account 503", reason: "Cloudflare account list failed: HTTP 503, code 1000. Retry setup.", responses: [failure(403), failure(503)], rejected: false, account: false },
    { name: "network error", reason: "Cloudflare token verify failed. Retry setup.", responses: [new Error("offline")], rejected: false, account: false },
  ]) {
    const api = harness([success(fixtures.token), ...scenario.responses]);
    const session = cloudflareSetup({ interactive: true, prompt: assert.fail, fetcher: api.fetcher, clock: api.clock });
    try {
      await session.steps[0]!.action(context, { human: assert.fail, terminal: assert.fail, secret: (_instruction, use) => use(Buffer.from(secret)) }, signal);
      const result = await session.steps[scenario.account ? 1 : 0]!.check(context, signal);
      assert.equal(result.state, scenario.rejected ? "conflicting" : "unknown", scenario.name);
      assert.equal("reason" in result && result.reason, scenario.rejected ? "Cloudflare rejected the token." : ("reason" in scenario && scenario.reason), scenario.name);
      assert.equal(session.dispose(false)?.instruction, scenario.rejected ? "Create a new cairn-setup token before rerunning setup." : "Keep the cairn-setup token; paste it again when you rerun setup.", scenario.name);
      assert.equal(api.responses.length, 0, scenario.name);
    } finally { session.dispose(); api.client.dispose(); }
  }
  const readiness = await actionSession([rejected()]);
  try {
    await assert.rejects(readiness.getReadiness(fixtures.zone.name, readiness.signal), { message: "Cloudflare rejected the token." });
    assert.equal(readiness.dispose(false)?.instruction, "Create a new cairn-setup token before rerunning setup.");
  } finally { readiness.dispose(); readiness.client.dispose(); }
  const fresh = cloudflareSetup({ interactive: true, prompt: assert.fail, fetcher: () => Promise.resolve(failure(401)) });
  try {
    await assert.rejects(fresh.steps[0]!.action(context,
      { human: assert.fail, terminal: assert.fail, secret: (_instruction, use) => use(Buffer.from(secret)) }, signal), { message: "Cloudflare rejected the token." });
    assert.equal(fresh.dispose(false)?.instruction, "Create a new cairn-setup token before rerunning setup.");
  } finally { fresh.dispose(); }
});
await test("Cloudflare token cancellation leaves no token cleanup advice", async () => {
  const session = cloudflareSetup({ interactive: true, prompt: assert.fail, fetcher: assert.fail });
  const context = {
    answers: { role: "host" } as SetupAnswers, platform: "win32" as const, environment: {}, repositoryRoot: "/unused",
  };
  await assert.rejects(session.steps[0]!.action(context, {
    human: assert.fail, terminal: assert.fail, secret: () => Promise.reject(new SetupCancelled()),
  }, new AbortController().signal), SetupCancelled);
  assert.equal(session.dispose(false), undefined);
});
await test("runner steps use the hidden handoff, select among accounts, adopt existing settings and dispose", testOptions, async () => {
  const other = { ...fixtures.account, id: "123e105f4ecef8ad9ca31a8372d0c353" };
  const api = harness([success(fixtures.token), success(fixtures.token), success([fixtures.account, other]), success([fixtures.account, other]), success([fixtures.account, other]), success([fixtures.zone]), success(fixtures.organization), success([fixtures.provider])]);
  const session = cloudflareSetup({ interactive: true, prompt: () => Promise.resolve(accountId), fetcher: api.fetcher });
  const answers = { role: "host", cloudflare: { domain: fixtures.zone.name, browserHostname: `browser.${fixtures.zone.name}`, uplinkHostname: `uplink.${fixtures.zone.name}` } } as SetupAnswers;
  const context = { answers, platform: process.platform, environment: {}, repositoryRoot: "/unused" };
  const signal = new AbortController().signal;
  let secrets = 0;
  const pages: (string | undefined)[] = [];
  const handoffs = { human: () => Promise.reject(new Error("unexpected human stop")), terminal: () => Promise.reject(new Error("unexpected terminal")), secret: async (_instruction: string, use: (buffer: Buffer) => Promise<void>, page?: string) => {
    const buffer = Buffer.from(secret); secrets += 1; pages.push(page);
    try { await use(buffer); } finally { buffer.fill(0); }
  } };
  for (const step of session.steps) {
    assert.equal(step.applies(context), true);
    const before = await step.check(context, signal);
    if (before.state === "absent") { await step.action(context, handoffs, signal); assert.equal((await step.check(context, signal)).state, "done-and-ours"); }
    else assert.equal(before.state, "done-and-ours");
  }
  assert.equal(secrets, 1);
  assert.deepEqual(pages, [cloudflareTokenLink()]);
  assert.equal(session.dispose()?.instruction, "Delete the cairn-setup token.");
  assert.equal((await session.steps[0]!.check(context, signal)).state, "unknown");
  assert.ok(api.calls.every((call) => call.method === "GET"));
  assert.equal(api.responses.length, 0); api.client.dispose();
});
await test("agent mode never asks an ordinary prompt for account selection", testOptions, async () => {
  const session = cloudflareSetup({ interactive: false, prompt: () => { throw new Error("prompt leaked"); } });
  const context = { answers: { role: "host" } as SetupAnswers, platform: process.platform, environment: {}, repositoryRoot: "/unused" };
  const step = session.steps[0]!;
  await assert.rejects(step.action(context, { secret: () => Promise.reject(new Error("human-required")), human: () => Promise.resolve(), terminal: () => Promise.resolve() }, new AbortController().signal), /human-required/);
  assert.equal(session.dispose()?.page, SETUP_CLOUDFLARE_TOKEN_PAGE);
});

const laggingList = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/lagging-list.json", import.meta.url), "utf8")) as { count: number; result_info: { page: number; per_page: number; count: number; total_count: number; total_pages: number } };
async function stepBackoff(clock: SteppedClock, finished: () => boolean): Promise<void> {
  while (clock.callbacks.size === 0 && !finished()) await nextTurn();
  assert.equal(clock.callbacks.size, 1);
  clock.step();
}
async function finishRetries(pending: Promise<unknown>, clock: ToolClock, retries: number): Promise<void> {
  assert.ok(clock instanceof SteppedClock);
  let finished = false;
  const outcome = pending.then(() => { finished = true; }, (error: unknown) => { finished = true; throw error; });
  const observer = mock.method(clock, "set");
  try { for (let attempt = 0; attempt < retries; attempt += 1) await stepBackoff(clock, () => finished); }
  finally { observer.mock.restore(); }
  assert.deepEqual(observer.mock.calls.map(call => call.arguments[1]), retries === 3 ? [1_000, 2_000, 4_000] : []);
  await outcome;
  assert.equal(clock.callbacks.size, 0);
}
await test("lagging list metadata restarts at page one without retaining earlier items", testOptions, async () => {
  for (const paginated of [false, true]) {
    const clock = new SteppedClock();
    const stale = Array.from({ length: laggingList.count }, (_, index) => ({ id: `stale-${index}` }));
    const prefix = paginated ? [success(["earlier-page"], { page: 1, total_pages: 2 })] : [];
    const api = harness([...prefix, success(stale, { ...laggingList.result_info, ...(paginated ? { page: 2, total_count: 25, total_pages: 2 } : {}) }), success(["complete"], { page: 1, total_count: 1, total_pages: 1 })], clock);
    let finished = false;
    const pending = api.client.list("/accounts").finally(() => { finished = true; });
    const outcome = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
    try {
      await stepBackoff(clock, () => finished);
      assert.deepEqual(await outcome, { value: ["complete"] });
      assert.deepEqual(api.calls.map((call) => new URL(`https://example.test${call.path}`).searchParams.get("page")), paginated ? ["1", "2", "1"] : ["1", "1"]);
      assert.equal(clock.callbacks.size, 0);
    } finally { api.client.dispose(); }
  }
});
