import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import nodeTest, { after, type TestContext, type TestOptions } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import filesystem, { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import filePromises, { rename } from "node:fs/promises";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { withFixturePrivacyHelper } from "../../../test-support/fixture-privacy.mts";
import fc from "fast-check";
import { MODEL_BALANCER_IDS } from "@cairn/contract/config";
import { gatewayKeyName, GATEWAY_KEY_PLACEHOLDER_PREFIX, MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES, parseConnectorFrame, type EarlierGatewayPin } from "@cairn/contract/fleet";
import { durableReplaceFile, withNativeFileHelper, withServiceCommandPolicy } from "@cairn/host-service";
import { currentWindowsScriptSignal } from "@cairn/host-service/windows-powershell";
import { systemKeyVerdictProbes } from "../src/model-gateway/acceptance.ts";
import { installedGeminiKeys } from "../src/model-gateway/gemini-keys.ts";
import type { DockerRunner } from "../src/model-gateway/docker-exec.ts";
import { BalancerKeyAdmin } from "../src/model-gateway/balancer-keys.ts";
import { KEYLESS_GATEWAY_REASON, removeAllMachineKeys, type RemoveAllMachineKeysOptions } from "../src/model-gateway/all-machine-keys.ts";
import { GatewayKeyRecords } from "../src/model-gateway/key-records.ts";
import { powershellPrivacy } from "../src/model-gateway/windows-privacy.ts";
import { FakeBalancers, SteppedClock, fingerprintOf, parseInput, settleWith } from "./support/gateway-balancers.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { fixtureWindowsPrivacy, makePrivateFixtureDirectory, profileScratchParent, setFixturePrivacy } from "./support/native-private-fixture.mts";

const helpersReady = Promise.withResolvers<ReturnType<typeof AsyncLocalStorage.snapshot>>();
const finishHelpers = Promise.withResolvers<void>();
const helpersClosed = withNativeFileHelper(() => withFixturePrivacyHelper(() => {
  helpersReady.resolve(AsyncLocalStorage.snapshot());
  return finishHelpers.promise;
}));
const withHelpers = await helpersReady.promise;
after(async () => {
  finishHelpers.resolve();
  await helpersClosed;
});

const test = (name: string, { freshHelpers, ...settings }: TestOptions & { freshHelpers?: boolean }, body: (context: TestContext) => Promise<void>) =>
  nodeTest(name, settings, context => freshHelpers
    ? withNativeFileHelper(() => withFixturePrivacyHelper(() => body(context)))
    : withHelpers(() => body(context)));

const noContainers = { exitCode: 0, stdout: "" };
const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
// The model and action fixtures can publish scratch records without starting PowerShell for each move.
const scratchReplace = process.platform === "win32" ? rename : undefined;
const NAMES = { claude: "gw-teamclaude", codex: "gw-codex-lb" } as const;
const KEY = "fixture-retained-key-0000001";
const fingerprint = fingerprintOf(KEY);
const raw = { nodeId: "departed", fingerprint, key: KEY };
const tombstone = { nodeId: "departed", fingerprint, confirmed: ["claude", "codex"] as const, generation: 41, confirmedAt: "2026-10-16T16:00:00.000Z" };

void test("a hung standalone Windows ACL check ends at the key action deadline", { ...options, freshHelpers: true }, async context => {
  const fixture = await setup(context);
  const clock = fixture.configuration.clock;
  const entered = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<{ exitCode: number; stdout: string; stderr: string }>();
  context.mock.method(AbortSignal, "timeout", (remaining: number) => {
    const controller = new AbortController();
    clock.setTimeout(() => controller.abort(), remaining);
    return controller.signal;
  });
  const admin = new BalancerKeyAdmin({ ...fixture.configuration, keyRecords: {
    ...fixture.configuration.keyRecords, platform: "win32", windowsPrivacy: powershellPrivacy(),
  } });
  const pending = withServiceCommandPolicy({
    capture: () => {
      currentWindowsScriptSignal()?.addEventListener("abort", () => closed.resolve({ exitCode: 1, stdout: "", stderr: "" }), { once: true });
      entered.resolve();
      return closed.promise;
    },
    session: () => assert.fail("the ACL check uses standalone PowerShell"),
  }, () => admin.reconcile(["gateway"], "gateway", 41, { remainingMs: () => 1500 - clock.now(), replyExpired: () => false }));
  try {
    await entered.promise;
    assert.ok(clock.fireNext());
    assert.equal(clock.now(), 1500);
    assert.deepEqual(await pending, { kind: "refused", code: "gateway-key-unwritable" });
    await admin.whenIdle();
  } finally { closed.resolve({ exitCode: 1, stdout: "", stderr: "" }); }
});

void nodeTest("record reads and replacements reuse one native helper including readback and cleanup", { ...options, skip: process.platform !== "win32" }, context => withFixturePrivacyHelper(async () => {
  const fixture = await setup(context);
  fixture.seed();
  await setFixturePrivacy(fixture.path, "file", true);
  const starts: string[] = [];
  const write = filesystem.writeFileSync;
  const scripts = context.mock.method(filesystem, "writeFileSync", (...argumentsList: Parameters<typeof write>) => {
    const text = typeof argumentsList[1] === "string" ? argumentsList[1] : Buffer.isBuffer(argumentsList[1]) ? argumentsList[1].toString("utf8") : "";
    if (text.includes("# cairn-operation: native-file-helper")) starts.push(text);
    return write(...argumentsList);
  });
  syncBuiltinESMExports();
  try {
    const records = new GatewayKeyRecords(fixture.configuration.keyRecords);
    assert.deepEqual(await records.read(), [raw]);
    assert.equal(starts.filter((script) => script.includes("# cairn-operation: native-file-helper")).length, 1);
    starts.length = 0;
    await records.replace([tombstone]);
    assert.deepEqual(fixture.read().keys, [tombstone]);
    assert.equal(starts.filter((script) => script.includes("# cairn-operation: native-file-helper")).length, 1);
  } finally { scripts.mock.restore(); syncBuiltinESMExports(); }
}));

async function setup(context: TestContext, replace?: typeof durableReplaceFile) {
  const root = await makePrivateFixtureDirectory("cairn-key-record-", profileScratchParent());
  context.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.ok(!existsSync(root), `private fixture still present: ${root}`);
  });
  const directory = join(root, "records");
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, "keys.json");
  const balancers = new FakeBalancers(NAMES);
  const calls: string[] = [];
  const configuration = {
    docker: balancers.docker, ports: { claude: 3456, codex: 2455 }, containers: NAMES,
    clock: new SteppedClock(), probes: balancers.probes, generateKey: () => KEY,
    keyRecords: { path, windowsPrivacy: fixtureWindowsPrivacy, ...(replace === undefined ? {} : { replace }) },
    confirmationTime: () => tombstone.confirmedAt,
    rejectionProbes: {
      claude: () => { calls.push("claude"); return Promise.resolve("rejected" as const); },
      codex: () => { calls.push("codex"); return Promise.resolve("rejected" as const); },
    },
  };
  const seed = (entry: unknown = raw) => writeFileSync(path, JSON.stringify({ version: 1, keys: [entry] }), { mode: 0o600 });
  const read = () => JSON.parse(readFileSync(path, "utf8")) as { version: number; keys: Array<Record<string, unknown>> };
  return { root, directory, path, balancers, calls, configuration, seed, read };
}

void test("issuance durably retains its key before either balancer receives it", options, async (context) => {
  const fixture = await setup(context);
  let checked = false;
  const docker = async (...argumentsList: Parameters<typeof fixture.balancers.docker>) => {
    if (argumentsList[0][0] === "exec" && parseInput(argumentsList[1], argumentsList[0].includes("--user") ? "node" : "python")["op"] === "add") {
      assert.ok(existsSync(fixture.path), "retry material must exist before the first add");
      const entry = fixture.read().keys[0];
      assert.ok(typeof entry?.issuedAt === "string");
      assert.deepEqual(fixture.read(), { version: 1, keys: [{ ...raw, nodeId: "alpha", issuedAt: entry.issuedAt }] });
      checked = true;
    }
    return await fixture.balancers.docker(...argumentsList);
  };
  assert.equal((await new BalancerKeyAdmin({ ...fixture.configuration, docker }).issue("alpha")).kind, "ok");
  assert.ok(checked);
  await context.test("owner-only POSIX modes", { skip: process.platform === "win32" ? "Windows enforces owner-only access with ACLs" : false }, () => {
    assert.equal(statSync(fixture.path).mode & 0o777, 0o600);
    assert.equal(statSync(fixture.directory).mode & 0o777, 0o700);
  });
  assert.deepEqual(readdirSync(fixture.directory), ["keys.json"]);
});

void test("unsafe, malformed and linked records refuse issuance before any add", options, async (context) => {
  const fixture = await setup(context);
  for (const state of ["malformed", "shared-file", "shared-directory", "link", "wrong-hash", "duplicate", "oversized"]) {
    await context.test(state, { skip: state === "link" ? fileSymlinkSkip : false }, async () => {
      rmSync(fixture.path, { force: true });
      await setFixturePrivacy(fixture.directory, "directory", true);
      fixture.seed();
      if (state === "malformed") writeFileSync(fixture.path, "{");
      if (state === "shared-file") await setFixturePrivacy(fixture.path, "file", false);
      if (state === "shared-directory") await setFixturePrivacy(fixture.directory, "directory", false);
      if (state === "link") {
        rmSync(fixture.path);
        symlinkSync(join(fixture.root, "outside"), fixture.path);
      }
      if (state === "wrong-hash") fixture.seed({ ...raw, fingerprint: "0".repeat(64) });
      if (state === "duplicate") writeFileSync(fixture.path, JSON.stringify({ version: 1, keys: [raw, raw] }));
      if (state === "oversized") writeFileSync(fixture.path, " ".repeat(1_048_577));
      const result = await new BalancerKeyAdmin(fixture.configuration).issue("alpha");
      assert.deepEqual(result, { kind: "refused", code: "gateway-key-unwritable" }, state);
      assert.deepEqual(await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 41), { kind: "refused", code: "gateway-key-unwritable" }, state);
    });
  }
  assert.equal(fixture.balancers.calls.filter((call) => call.argv[0] === "exec").length, 0);
});

function dockerOperations(balancers: FakeBalancers): unknown[] {
  return balancers.calls.splice(0).map(({ argv, input }) => {
    if (argv[0] !== "exec") return argv[0];
    const language = argv.includes("--user") ? "node" : "python";
    return [argv[4], parseInput(input, language)["op"]];
  });
}

void test("quiet key checks reuse their pins and first listings", options, async (context) => {
  const { balancers, configuration } = await setup(context);
  const admin = new BalancerKeyAdmin(configuration);
  const claude = balancers.containerId("claude");
  const codex = balancers.containerId("codex");
  assert.deepEqual(await admin.reconcile(["gateway"], "gateway", 41), { kind: "ok", value: {
    claude: { available: true, keys: [], cleanup: [] }, codex: { available: true, keys: [], cleanup: [] }, expected: ["claude", "codex"],
  } });
  assert.deepEqual(dockerOperations(balancers), ["container", "image", [claude, "list"], "container", "image", [codex, "list"], [claude, "retain"]]);
  balancers.teamClaude.push({ name: gatewayKeyName("gateway", fingerprint), key: KEY });
  const quiet = await admin.reconcile(["gateway"], "gateway", 42);
  assert.ok(quiet.kind === "ok" && quiet.value.claude?.available === true);
  assert.deepEqual(quiet.value.claude.keys, [{ nodeId: "gateway", fingerprint, accepted: true }]);
  assert.deepEqual(dockerOperations(balancers), [[claude, "list"], [codex, "list"], [claude, "retain"]]);
  balancers.imageInspect.claude = "malformed";
  assert.deepEqual(await admin.issue("alpha"), { kind: "refused", code: "gateway-container-mismatch" });
  assert.deepEqual(dockerOperations(balancers), ["container", "image"]);
});

void test("a failed key exec refreshes only its own pin on the next check", options, async (context) => {
  const { balancers, configuration } = await setup(context);
  let failExec = false;
  const admin = new BalancerKeyAdmin({ ...configuration, docker: async (...argumentsList) => {
    const reply = await balancers.docker(...argumentsList);
    return failExec && argumentsList[0][0] === "exec" && argumentsList[0].includes("python3") ? { exitCode: 127, stdout: "" } : reply;
  } });
  const claude = balancers.containerId("claude");
  const codex = balancers.containerId("codex");
  await admin.reconcile(["gateway"], "gateway", 41);
  balancers.calls.length = 0;
  failExec = true;
  const failure = await admin.reconcile(["gateway"], "gateway", 42);
  assert.ok(failure.kind === "ok" && failure.value.codex?.available === false);
  assert.deepEqual(dockerOperations(balancers), [[claude, "list"], [codex, "list"], [claude, "retain"]]);
  failExec = false;
  const recovered = await admin.reconcile(["gateway"], "gateway", 43);
  assert.ok(recovered.kind === "ok" && recovered.value.codex?.available === true);
  assert.deepEqual(dockerOperations(balancers), [[claude, "list"], "container", "image", [codex, "list"], [claude, "retain"]]);
});

void test("a swapped container is refused until its new ID passes inspection", options, async (context) => {
  const { balancers, configuration } = await setup(context);
  const admin = new BalancerKeyAdmin(configuration);
  const claude = balancers.containerId("claude");
  const codex = balancers.containerId("codex");
  const replacement = "0".repeat(64);
  const expectedImage = balancers.imageInspect.claude;
  await admin.reconcile(["gateway"], "gateway", 41);
  balancers.calls.length = 0;
  balancers.containerInspect.claude = balancers.containerInspect.claude.replace(claude, replacement);
  balancers.imageInspect.claude = "[]";
  const swapped = await admin.reconcile(["gateway"], "gateway", 42);
  assert.ok(swapped.kind === "ok" && swapped.value.claude?.available === false);
  assert.deepEqual(dockerOperations(balancers), [[claude, "list"], [codex, "list"]]);
  const untrusted = await admin.reconcile(["gateway"], "gateway", 43);
  assert.ok(untrusted.kind === "ok" && untrusted.value.claude?.available === false);
  assert.deepEqual(dockerOperations(balancers), ["container", "image", [codex, "list"]]);
  balancers.imageInspect.claude = expectedImage;
  const trusted = await admin.reconcile(["gateway"], "gateway", 44);
  assert.ok(trusted.kind === "ok" && trusted.value.claude?.available === true);
  assert.deepEqual(dockerOperations(balancers), ["container", "image", [replacement, "list"], [codex, "list"], [replacement, "retain"]]);
});

void test("empty stores still require live rejection, then atomically replace raw retry material with a tombstone", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed();
  const admin = new BalancerKeyAdmin(fixture.configuration);
  await admin.reconcile(["gateway"], "gateway", 41);
  assert.deepEqual(fixture.calls, ["claude", "codex"]);
  assert.deepEqual(fixture.read().keys[0], tombstone);
  assert.ok(!readFileSync(fixture.path, "utf8").includes(KEY));
  fixture.calls.length = 0;
  await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 42);
  assert.deepEqual(fixture.calls, [], "a restart uses absence plus the durable tombstone");
});

void test("retained revoke records preserve Gemini confirmations", options, async (context) => {
  const fixture = await setup(context);
  const geminiTombstone = { ...tombstone, confirmed: ["claude", "codex", "gemini"] };
  fixture.seed(geminiTombstone);
  await setFixturePrivacy(fixture.path, "file", true);
  const records = new GatewayKeyRecords(fixture.configuration.keyRecords);
  assert.deepEqual(await records.read(), [geminiTombstone]);
  const admin = new BalancerKeyAdmin(fixture.configuration);
  const result = await admin.reconcile(["gateway"], "gateway", 42);
  assert.ok(result.kind === "ok");
  assert.deepEqual(result.value.expected, ["claude", "codex"]);
  assert.equal(result.value.gemini, undefined);
  assert.deepEqual(await records.read(), [geminiTombstone]);
  for (const confirmed of [["gemini", "gemini"], ["gemini", "muse"]]) {
    fixture.seed({ ...geminiTombstone, confirmed });
    await assert.rejects(() => records.read(), { message: "gateway key record unreadable" });
  }
});

void test("unknown and accepted responses retain the raw key for a later pass", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed();
  for (const verdict of ["unknown", "accepted"] as const) {
    let probed = false;
    const rejectionProbes = { ...fixture.configuration.rejectionProbes, codex: () => { probed = true; return Promise.resolve(verdict); } };
    const result = await settleWith(fixture.configuration.clock, new BalancerKeyAdmin({ ...fixture.configuration, rejectionProbes }).reconcile(["gateway"], "gateway", 41));
    assert.ok(probed, verdict);
    assert.deepEqual(fixture.read().keys, [raw], verdict);
    assert.ok(result.kind === "ok");
    assert.equal(result.value.codex?.cleanup?.[0]?.liveRejected, verdict === "accepted" ? false : undefined, verdict);
  }
});

void test("a linked ancestor and missing Windows ACL verification refuse retention", options, async (context) => {
  const fixture = await setup(context);
  const alias = join(fixture.root, "alias");
  await linkDirectory(fixture.directory, alias);
  for (const keyRecords of [{ ...fixture.configuration.keyRecords, path: join(alias, "keys.json") }, { path: fixture.path, platform: "win32" as const }]) {
    assert.deepEqual(await new BalancerKeyAdmin({ ...fixture.configuration, keyRecords }).issue("alpha"), { kind: "refused", code: "gateway-key-unwritable" });
  }
  assert.ok(!existsSync(fixture.path));
});

void test("a reappearing fingerprint voids confirmation and is deleted without a raw copy", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed(tombstone);
  fixture.balancers.codexRows.push({ name: gatewayKeyName("departed", fingerprint), key: KEY, active: true });
  await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 42);
  assert.deepEqual(fixture.read().keys[0]?.confirmed, ["claude"]);
  assert.equal(fixture.balancers.codexRows.length, 0, "a reappearing revoked key must be deleted");
  const retry = await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 43);
  assert.ok(retry.kind === "ok");
  assert.deepEqual(retry.value.codex?.cleanup, [{ nodeId: "departed", fingerprint, storeAbsent: true, reason: "raw-key-unavailable" }],
    "later absence cannot repair a void tombstone");
});

void test("process death after the last rejection and before replacement leaves retry material durable", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed();
  const child = spawn(process.execPath, ["--input-type=module", "-"], { stdio: ["pipe", "ignore", "pipe", "ipc"], windowsHide: true });
  let childErrors = "";
  child.stderr?.on("data", (bytes: Buffer) => { childErrors += bytes.toString("utf8"); });
  assert.ok(child.stdin !== null);
  context.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  const ready = Promise.race([once(child, "message"), closed.then(() => { throw new Error(`child exited before the replacement boundary: ${childErrors}`); })]);
  child.stdin.end(`
import { BalancerKeyAdmin } from ${JSON.stringify(new URL("../src/model-gateway/balancer-keys.ts", import.meta.url).href)};
import { FakeBalancers, SteppedClock } from ${JSON.stringify(new URL("./support/gateway-balancers.mts", import.meta.url).href)};
import { fixtureWindowsPrivacy } from ${JSON.stringify(new URL("./support/native-private-fixture.mts", import.meta.url).href)};
const balancers = new FakeBalancers(${JSON.stringify(NAMES)});
const probed = [];
const probe = (balancer) => async () => { probed.push(balancer); return "rejected"; };
const admin = new BalancerKeyAdmin({ docker: balancers.docker, containers: ${JSON.stringify(NAMES)}, ports: { claude: 3456, codex: 2455 }, clock: new SteppedClock(),
  rejectionProbes: { claude: probe("claude"), codex: probe("codex") },
  keyRecords: { path: ${JSON.stringify(fixture.path)}, windowsPrivacy: fixtureWindowsPrivacy, replace: async () => {
    process.channel.ref();
    process.send({ probed });
    await new Promise(() => {});
  } },
});
await admin.reconcile(["gateway"], "gateway", 41);
`);
  assert.deepEqual((await ready)[0], { probed: ["claude", "codex"] });
  child.kill("SIGKILL");
  const [code, signal] = await closed;
  assert.equal(code, null);
  assert.equal(signal, "SIGKILL");
  assert.deepEqual(fixture.read().keys, [raw]);
  await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 41);
  assert.deepEqual(fixture.calls, ["claude", "codex"]);
  assert.equal(fixture.read().keys[0]?.key, undefined);
  assert.deepEqual(readdirSync(fixture.directory), ["keys.json"]);
});

void test("a completed retry removes protected temporary copies left by an interrupted replacement", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed();
  const temporary = join(fixture.directory, ".gateway-keys-11111111-1111-4111-8111-111111111111.tmp");
  writeFileSync(temporary, JSON.stringify({ version: 1, keys: [raw] }), { mode: 0o600 });
  await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 41);
  assert.deepEqual(readdirSync(fixture.directory), ["keys.json"]);
  assert.ok(!readFileSync(fixture.path, "utf8").includes(KEY));
});

void test("an interrupted final tombstone replacement retains the key and a restart probes again", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed();
  const keyRecords = { ...fixture.configuration.keyRecords, replace: () => Promise.reject(new Error("interrupted before rename")) };
  await new BalancerKeyAdmin({ ...fixture.configuration, keyRecords }).reconcile(["gateway"], "gateway", 41);
  assert.deepEqual(fixture.calls, ["claude", "codex"], "interruption follows both successful probes");
  assert.deepEqual(fixture.read().keys, [raw]);
  fixture.calls.length = 0;
  await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 41);
  assert.deepEqual(fixture.calls, ["claude", "codex"]);
  assert.equal(fixture.read().keys[0]?.key, undefined);
});

void test("an unavailable container leaves its keys unchecked while the other balancer deletes a retained key", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed();
  const name = gatewayKeyName("departed", fingerprint);
  fixture.balancers.codexRows.push({ name, key: KEY, active: true });
  fixture.balancers.containerInspect.claude = "null false null null";
  const result = await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 41);
  assert.ok(result.kind === "ok");
  assert.deepEqual(result.value.claude?.cleanup, [{ nodeId: "departed", fingerprint, reason: "unavailable" }]);
  assert.equal(fixture.balancers.codexRows.length, 0);
  assert.deepEqual(fixture.calls, ["codex"]);
  assert.deepEqual(fixture.read().keys, [raw]);
});

void test("a recovered tombstoned key is deleted and probed again", options, async (context) => {
  const fixture = await setup(context);
  fixture.seed(tombstone);
  fixture.balancers.teamClaude.push({ name: gatewayKeyName("departed", fingerprint), key: KEY });
  await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 42);
  assert.ok(fixture.balancers.teamClaude.every((entry) => entry.key !== KEY));
  assert.deepEqual(fixture.calls, ["claude", "codex"]);
  assert.deepEqual(fixture.read().keys, [{ ...tombstone, generation: 42 }]);
});

void test("a reused candidate survives failed add and acceptance without a member report", options, async (context) => {
  const fixture = await setup(context);
  const initial = await new BalancerKeyAdmin(fixture.configuration).issue("alpha");
  assert.ok(initial.kind === "ok");
  const names = fixture.balancers.names();
  const records = fixture.read();
  for (const failure of ["add", "acceptance"]) {
    const docker: typeof fixture.balancers.docker = async (...argumentsList) => {
      if (argumentsList[0][0] === "exec" && argumentsList[0].includes("--user")) {
        const request = parseInput(argumentsList[1], "node");
        if (request["op"] === "add") {
          assert.equal(request["name"], gatewayKeyName("alpha", fingerprint));
          if (failure === "add") return { exitCode: 0, stdout: JSON.stringify({ refused: "gateway-key-name-taken" }) };
        }
      }
      return await fixture.balancers.docker(...argumentsList);
    };
    const admin = new BalancerKeyAdmin({ ...fixture.configuration, docker, generateKey: () => "fixture-unused-retry-key",
      probes: { ...fixture.balancers.probes, codex: () => Promise.resolve(false) } });
    assert.equal((await settleWith(fixture.configuration.clock, admin.issue("alpha"))).kind, "refused");
    assert.deepEqual(fixture.balancers.names(), names, failure);
    assert.deepEqual(fixture.read(), records, failure);
  }
});

void test("agent-held older keys and stale reports never authorize admitted deletion", options, async (context) => {
  const fixture = await setup(context);
  let sequence = 0;
  const admin = new BalancerKeyAdmin({ ...fixture.configuration, generateKey: () => `fixture-agent-held-${sequence++}` });
  const keys: string[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const issued = await admin.issue("alpha", keys.length === 0 ? undefined : fingerprintOf(keys.at(-1)!));
    assert.ok(issued.kind === "ok");
    keys.push(issued.value);
    await admin.reconcile(["gateway", "alpha"], "gateway", 41);
    for (const key of keys) assert.ok(fixture.balancers.codexAccepts(key) && fixture.balancers.teamClaudeAccepts(key));
  }
  fixture.balancers.codexRows.splice(-1, 1);
  assert.deepEqual(await admin.issue("alpha", fingerprintOf(keys[0]!)), { kind: "ok", value: keys.at(-1) });
  for (const key of keys) assert.ok(fixture.balancers.codexAccepts(key) && fixture.balancers.teamClaudeAccepts(key));
});

void test("issue, delivery, report and reconcile interleavings obey a hand-written key model", options, async (context) => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("issue", "store", "report", "stale", "reconcile", "revoke"), { minLength: 1, maxLength: 16 }), async (steps) => {
    const fixture = await setup(context, scratchReplace);
    let sequence = 0;
    const admin = new BalancerKeyAdmin({ ...fixture.configuration, generateKey: () => `fixture-property-model-${sequence++}` });
    const issued: string[] = [];
    const adopted = new Set<string>();
    let stored: string | undefined;
    let report: string | undefined;
    let admitted = true;
    const issue = async () => {
      const previousSequence = sequence;
      const result = await admin.issue("alpha", report);
      assert.ok(result.kind === "ok");
      assert.ok(issued.includes(result.value) || (sequence > previousSequence && result.value === `fixture-property-model-${sequence - 1}`));
      if (!issued.includes(result.value)) issued.push(result.value);
    };
    const assertStores = () => {
      for (const balancer of [fixture.balancers.teamClaude, fixture.balancers.codexRows]) assert.deepEqual(
        balancer.filter((entry) => entry.name.startsWith("cairn-alpha-")).map((entry) => entry.key), admitted ? issued : []);
    };
    for (const step of steps) {
      if (step === "issue" && admitted) await issue();
      if (step === "store") stored = issued.at(-1);
      if (step === "report" && stored !== undefined) { report = fingerprintOf(stored); adopted.add(stored); }
      if (step === "stale" && adopted.size > 0) report = fingerprintOf([...adopted][0]!);
      if (step === "revoke") admitted = false;
      if (step === "reconcile" || step === "revoke") await admin.reconcile(admitted ? ["gateway", "alpha"] : ["gateway"], "gateway", 41);
      assertStores();
      const records = await new GatewayKeyRecords(fixture.configuration.keyRecords).read();
      assert.ok(records.filter((entry) => "key" in entry && entry.issuedAt !== undefined && !adopted.has(entry.key)).length <= 1);
    }
  }), { numRuns: 50, examples: [
    [["issue", "store", "report", "issue", "issue", "reconcile"]],
    [["issue", "store", "report", "issue", "store", "report", "issue", "revoke"]],
    [["issue", "store", "report", "issue", "stale", "issue", "reconcile"]],
  ] });
});

void test("legacy TeamClaude retry material is retained before deletion and both stores are re-read", options, async (context) => {
  const fixture = await setup(context);
  fixture.balancers.teamClaude.push({ name: gatewayKeyName("departed", fingerprint), key: KEY });
  const docker = async (...argumentsList: Parameters<typeof fixture.balancers.docker>) => {
    const [argv, input] = argumentsList;
    if (argv[0] === "exec") {
      const language = argv.includes("--user") ? "node" : "python";
      const request = parseInput(input, language);
      if (request["op"] === "delete") assert.deepEqual(fixture.read().keys, [raw]);
    }
    return await fixture.balancers.docker(...argumentsList);
  };
  await new BalancerKeyAdmin({ ...fixture.configuration, docker }).reconcile(["gateway"], "gateway", 41);
  assert.ok(existsSync(fixture.path), "legacy raw material must survive deletion");
  assert.equal(fixture.read().keys[0]?.key, undefined);
  for (const language of ["node", "python"] as const) {
    const listings = fixture.balancers.calls.filter((call) => call.argv[0] === "exec"
      && call.argv.includes(language === "node" ? "--user" : "python3") && parseInput(call.input, language)["op"] === "list");
    assert.ok(listings.length >= 2, `${language}: observed the store after deletion`);
  }
});

function recordHelper(helpers: string[], args: readonly string[], input: string | undefined): void {
  if (args[0] === "run" && args[1] === "--rm") helpers.push(args.includes("--entrypoint") ? "volume" : input?.includes('request = "PUT"') ? "PUT" : "GET");
}

async function geminiFixture(context: TestContext, replace: typeof durableReplaceFile | undefined = scratchReplace,
  foreign = randomBytes(32).toString("base64url"), name = "cairn-probe-gemini") {
  const fixture = await setup(context, replace);
  const record = join(fixture.root, "install-record.json");
  const volume = name + "-data";
  const id = "a".repeat(64);
  const image = "sha256:" + "b".repeat(64);
  const secret = randomBytes(32).toString("base64url");
  const placeholder = GATEWAY_KEY_PLACEHOLDER_PREFIX + randomBytes(32).toString("base64url");
  const config = { management: { "secret-key": secret, "allow-remote": false, "disable-control-panel": true },
    server: { host: "", port: 8317 }, observability: { logs: { "request-log": false }, usage: { "usage-statistics-enabled": true } },
    oauth: { "auth-dir": "/data/auth" }, access: { "api-keys": [placeholder] }, "api-keys": { gemini: [] },
    "quota-exceeded": { "switch-project": false, "switch-preview-model": false } };
  const state = { down: false, unreadable: false, loseReadback: false, conflict: true, refuseKept: false, writes: 0, hung: false, lagging: "" };
  const managementStarted = Promise.withResolvers<void>();
  const finishManagement = Promise.withResolvers<void>();
  const polled = Promise.withResolvers<boolean>();
  const active = new Set([placeholder]);
  const verdicts: string[] = [];
  const helpers: string[] = [];
  let version = 1;
  writeFileSync(record, JSON.stringify({ version: 1, modelGateway: { balancers: ["gemini"],
    resources: [{ kind: "container", name, volume, image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, containerId: id, created: true, ports: [8317] }] } }));
  const docker: DockerRunner = async (args, input, timeout, signal) => {
    if (signal === undefined) {
      if (args[1] === "ls") return noContainers;
      return await fixture.balancers.docker(args, input, timeout);
    }
    recordHelper(helpers, args, input);
    const ok = (stdout: string) => ({ exitCode: 0, stdout });
    if (args[0] === "image") return ok(image);
    if (args[0] === "container") {
      assert.equal(args.at(-1), id);
      if (args[3]?.includes("cairn.created")) return ok(`${id}|/${name}|1|["ALL"]|["no-new-privileges"]|volume:${volume}:/data:true|${!state.down}|2026-12-28T10:00:00.000000001Z`);
      return ok(`${id}|${image}|true|bridge|/${name}`);
    }
    if (args.includes("--entrypoint")) return ok(secret + "\0" + JSON.stringify(config));
    assert.ok(args.includes("container:" + id) && args.includes("--log-driver") && args.includes("none"));
    managementStarted.resolve();
    if (state.hung) {
      await finishManagement.promise;
      throw new Error("Fixture management connection closed.");
    }
    const request = input ?? "";
    assert.equal(args.some(arg => arg.includes(secret)), false);
    const etag = () => `"${version.toString(16).padStart(64, "0")}"`;
    const reply = (status: number, body: unknown) => ok(`HTTP/1.1 ${status} Fixture\r\nETag: ${etag()}\r\n\r\n${JSON.stringify(body)}`);
    if (request.includes('request = "GET"')) {
      if (state.unreadable) throw new Error([...active, secret].join(" "));
      return reply(200, [...active]);
    }
    state.writes++;
    assert.ok(request.includes(JSON.stringify("If-Match: " + etag())));
    if (state.conflict) {
      state.conflict = false;
      active.add(foreign);
      version++;
      return reply(412, {});
    }
    const body = JSON.parse(JSON.parse(request.split("data-binary = ")[1]!) as string) as string[];
    const records = fixture.read().keys;
    const departed = records.find(entry => entry.fingerprint === fingerprintOf(KEY));
    if (!body.includes(KEY)) assert.ok(!Array.isArray(departed?.confirmed) || !departed.confirmed.includes("gemini"));
    assert.ok(body.every(key => key === placeholder || key === foreign || records.some(entry => entry.fingerprint === fingerprintOf(key))),
      "ownership must be durable before any client-list replacement");
    active.clear();
    for (const key of body) active.add(key);
    version++;
    state.unreadable = state.loseReadback;
    state.loseReadback = false;
    return reply(200, { status: "ok" });
  };
  const stepped = fixture.configuration.clock;
  const clock = { now: () => stepped.now(), clearTimeout: (timer: unknown) => stepped.clearTimeout(timer),
    setTimeout: (callback: () => void, delay: number) => {
      const timer = stepped.setTimeout(callback, delay);
      if (delay === 500) polled.resolve(true);
      return timer;
    } };
  const settings = { ...fixture.configuration, clock, docker, generateKey: () => randomBytes(32).toString("base64url"),
    findGemini: installedGeminiKeys(docker, record, name),
    rejectionProbes: { ...fixture.configuration.rejectionProbes, gemini: (_port: number, key: string) => {
      const behind = state.lagging === fingerprintOf(key);
      if (behind) state.lagging = "";
      const accepted = (active.has(key) !== behind) && !state.refuseKept;
      verdicts.push(fingerprintOf(key) + ":" + (accepted ? "200" : "401"));
      return Promise.resolve(accepted ? "accepted" as const : "rejected" as const);
    } },
  };
  return { ...fixture, record, settings, state, active, verdicts, helpers, placeholder, foreign, secret,
    managementStarted: managementStarted.promise, finishManagement: finishManagement.resolve, polled: polled.promise };
}

void test("Gemini retries the recorded key after a landed PUT loses readback", options, async context => {
  const fixture = await geminiFixture(context, durableReplaceFile);
  fixture.state.loseReadback = true;
  const create = () => new BalancerKeyAdmin({ ...fixture.settings, ports: {} });
  const first = await create().issue("alpha");
  assert.equal(first.kind, "refused");
  assert.equal(fixture.state.writes, 2);
  const saved = String(fixture.read().keys[0]?.key);
  assert.ok(fixture.active.has(saved));
  assert.equal([saved, fixture.secret].some(key => JSON.stringify(first).includes(key)), false);
  fixture.state.unreadable = false;
  fixture.state.lagging = fingerprintOf(saved);
  const retried = create().issue("alpha");
  assert.equal(await Promise.race([fixture.polled, retried.then(() => false)]), true);
  assert.ok(fixture.configuration.clock.fireNext());
  const issued = await retried;
  assert.ok(issued.kind === "ok" && issued.value === saved);
  assert.equal(fixture.state.writes, 2);
  assert.equal(fixture.read().keys.length, 1);
  const listing = await create().reconcile(["gateway", "alpha"], "gateway", 41);
  assert.ok(listing.kind === "ok" && listing.value.gemini?.available);
  assert.deepEqual(listing.value.gemini.keys, [{ nodeId: "alpha", fingerprint: fingerprintOf(saved), accepted: true }]);
  assert.deepEqual(listing.value.gemini.foreign, [fingerprintOf(fixture.foreign)]);
  assert.equal([saved, fixture.foreign, fixture.placeholder, fixture.secret].some(key => JSON.stringify(listing).includes(key)), false);
});

void test("Gemini cleanup needs a retained owner and a live kept-key control", options, async context => {
  const fixture = await geminiFixture(context);
  const admin = new BalancerKeyAdmin({ ...fixture.settings, ports: {} });
  const kept = await admin.issue("gateway");
  const removed = await admin.issue("departed");
  assert.ok(kept.kind === "ok" && removed.kind === "ok");
  fixture.state.refuseKept = true;
  const run = () => admin.reconcile(["gateway"], "gateway", 41);
  const gap = await run();
  assert.ok(gap.kind === "ok");
  assert.equal(gap.value.gemini?.cleanup?.[0]?.reason, "probe-unknown");
  fixture.state.refuseKept = false;
  fixture.verdicts.length = 0;
  fixture.state.lagging = fingerprintOf(removed.value);
  const checking = run();
  assert.equal(await Promise.race([fixture.polled, checking.then(() => false)]), true);
  assert.ok(fixture.configuration.clock.fireNext());
  const ready = await checking;
  assert.ok(ready.kind === "ok");
  assert.equal(ready.value.gemini?.cleanup?.[0]?.liveRejected, true);
  assert.deepEqual(fixture.verdicts, [fingerprintOf(kept.value) + ":200", fingerprintOf(removed.value) + ":200", fingerprintOf(removed.value) + ":401"]);
  assert.ok(fixture.active.has(fixture.placeholder) && fixture.active.has(fixture.foreign));
  await new GatewayKeyRecords(fixture.settings.keyRecords).replace([]);
  const unknown = await run();
  assert.ok(unknown.kind === "ok" && unknown.value.gemini?.available);
  assert.deepEqual(unknown.value.gemini.cleanup, []);
  assert.ok(unknown.value.gemini.foreign?.includes(fingerprintOf(kept.value)));
  fixture.balancers.codexRows.push({ name: gatewayKeyName("departed", fingerprintOf(kept.value)), key: kept.value, active: true });
  const foreign = await new BalancerKeyAdmin({ ...fixture.settings, ports: { codex: 2455 } }).reconcile(["gateway"], "gateway", 42);
  assert.ok(foreign.kind === "ok");
  assert.deepEqual(foreign.value.gemini?.cleanup, [{ nodeId: "departed", fingerprint: fingerprintOf(kept.value),
    storeAbsent: false, reason: "key-present" }]);
});

void test("a Gemini revoke runs only the Docker helpers it needs", options, async context => {
  const fixture = await geminiFixture(context);
  const admin = new BalancerKeyAdmin({ ...fixture.settings, ports: {} });
  assert.ok((await admin.issue("alpha")).kind === "ok" && (await admin.issue("departed")).kind === "ok");
  const revoke = async (admitted: readonly string[]) => {
    fixture.helpers.length = 0;
    const result = await admin.reconcile(admitted, "gateway", 41);
    assert.ok(result.kind === "ok" && result.value.gemini?.available);
    assert.equal(result.value.gemini.cleanup?.every(removal => removal.liveRejected), true);
    return fixture.helpers.join(" ");
  };
  assert.equal(await revoke(["gateway", "alpha"]), "volume GET PUT GET");
  assert.ok((await admin.issue("second")).kind === "ok");
  fixture.state.conflict = true;
  assert.equal(await revoke(["gateway", "alpha"]), "volume GET PUT GET PUT GET");
  assert.equal(await revoke(["gateway"]), "volume GET PUT GET");
  fixture.seed(raw);
  assert.equal(await revoke(["gateway"]), "volume GET");
});

void test("Claude and Codex issue and rotate while installed Gemini is down", options, async context => {
  const fixture = await geminiFixture(context);
  fixture.state.down = true;
  const admin = new BalancerKeyAdmin(fixture.settings);
  const first = await admin.issue("alpha");
  assert.ok(first.kind === "ok");
  const rotation = await admin.issue("alpha", fingerprintOf(first.value));
  assert.ok(rotation.kind === "ok" && rotation.value !== first.value);
  assert.ok(fixture.balancers.teamClaudeAccepts(rotation.value) && fixture.balancers.codexAccepts(rotation.value));
  const pending = await admin.reconcile(["gateway", "alpha"], "gateway", 41);
  assert.ok(pending.kind === "ok");
  assert.deepEqual(pending.value.gemini, { available: false, failure: "container-unreachable", cleanup: [] });
  fixture.state.down = false;
  fixture.balancers.calls.length = 0;
  assert.ok((await admin.issue("alpha", fingerprintOf(rotation.value), undefined, "gemini")).kind === "ok");
  assert.equal(fixture.balancers.calls.length, 0);
  assert.ok(fixture.active.has(rotation.value));
  const activeRotation = await admin.issue("alpha", fingerprintOf(rotation.value));
  assert.ok(activeRotation.kind === "ok");
  assert.ok(fixture.active.has(rotation.value) && !fixture.active.has(activeRotation.value));
  assert.ok((await admin.issue("alpha", fingerprintOf(activeRotation.value), undefined, "gemini")).kind === "ok");
  assert.ok(!fixture.active.has(rotation.value) && fixture.active.has(activeRotation.value));
  const record = readFileSync(fixture.record, "utf8");
  writeFileSync(fixture.record, record.replace('"balancers":["gemini"]', '"balancers":["claude","codex"]'));
  // Test contract corrected because: a deselected container that still runs must confirm a revoke.
  assert.deepEqual(await admin.issue("bravo", undefined, undefined, "gemini"), { kind: "refused", code: "not-gateway" });
  const residual = await admin.reconcile(["gateway"], "gateway", 42);
  assert.ok(residual.kind === "ok" && residual.value.expected?.includes("gemini"));
  assert.equal(residual.value.gemini?.available, true);
  assert.equal(residual.value.gemini?.cleanup?.every(removal => removal.liveRejected), true);
  assert.equal(fixture.active.has(activeRotation.value), false);
  rmSync(fixture.record);
  const absent = await admin.reconcile(["gateway", "alpha"], "gateway", 42);
  assert.ok(absent.kind === "ok");
  assert.equal(absent.value.gemini, undefined);
  assert.equal(absent.value.expected, undefined);
});

void test("every model balancer has a verdict probe and parses in confirmed and expected", options, async context => {
  const { configuration } = await setup(context);
  const store = new GatewayKeyRecords(configuration.keyRecords);
  for (const id of MODEL_BALANCER_IDS) {
    assert.equal(typeof systemKeyVerdictProbes[id], "function");
    const retained = { ...tombstone, confirmed: [id] };
    await store.replace([retained]);
    assert.deepEqual(await store.read(), [retained]);
    const result = { expected: [id], [id]: { available: true, keys: [], cleanup: [] } };
    const reply = parseConnectorFrame(JSON.stringify({ type: "connector.action.reply", action: "gateway.keys.reconcile",
      requestId: "fixture", outcome: "ok", result }));
    assert.ok(reply.type === "connector.action.reply" && reply.outcome === "ok");
    assert.deepEqual(reply.result, result);
  }
});

void test("a hung Gemini management read gives legacy actions the remaining deadline", options, async context => {
  for (const remaining of [1800, 40_000]) {
    const fixture = await geminiFixture(context);
    fixture.state.hung = true;
    const clock = fixture.configuration.clock;
    const deadline = { remainingMs: () => remaining - clock.now(), replyExpired: () => false };
    const admin = new BalancerKeyAdmin(fixture.settings);
    const issued = await Promise.race([admin.issue("alpha", undefined, deadline), fixture.managementStarted.then(() => undefined)]);
    assert.ok(issued?.kind === "ok");
    const rotated = await admin.issue("alpha", fingerprintOf(issued.value), deadline);
    assert.ok(rotated.kind === "ok" && rotated.value !== issued.value);
    assert.equal(clock.pendingTimers, 0);
    const pending = admin.reconcile(["gateway", "alpha"], "gateway", 41, deadline);
    await fixture.managementStarted;
    assert.ok(clock.fireNext());
    const reconciled = await pending;
    assert.ok(reconciled.kind === "ok" && reconciled.value.claude?.available && reconciled.value.codex?.available);
    assert.equal(reconciled.value.gemini?.available, false);
    assert.equal(clock.now(), Math.min(4000, remaining));
    assert.ok(fixture.balancers.calls.every(call => call.timeoutMilliseconds <= remaining));
  }
});

void test("Gemini-only issuance replaces a revoked or reset key while retaining retry ownership", options, async context => {
  const fixture = await geminiFixture(context);
  const admin = new BalancerKeyAdmin({ ...fixture.settings, ports: {} });
  const original = await admin.issue("departed");
  assert.ok(original.kind === "ok");
  const old = fingerprintOf(original.value);
  const revoked = await admin.reconcile(["gateway"], "gateway", 41);
  assert.ok(revoked.kind === "ok" && revoked.value.gemini?.cleanup?.[0]?.liveRejected);
  assert.ok(fixture.read().keys.some(entry => entry.fingerprint === old && entry.key === undefined));
  const reissued = await admin.issue("departed", old, undefined, "gemini");
  assert.ok(reissued.kind === "ok" && reissued.value !== original.value);
  assert.ok(fixture.active.has(reissued.value) && !fixture.active.has(original.value));
  await new GatewayKeyRecords(fixture.settings.keyRecords).replace([]);
  fixture.active.delete(reissued.value);
  fixture.state.loseReadback = true;
  const stale = fingerprintOf(reissued.value);
  assert.equal((await admin.issue("departed", stale, undefined, "gemini")).kind, "refused");
  fixture.state.unreadable = false;
  const replacement = await admin.issue("departed", stale, undefined, "gemini");
  assert.ok(replacement.kind === "ok" && replacement.value !== reissued.value);
  assert.equal(fixture.read().keys.length, 1);
  assert.ok(fixture.active.has(replacement.value) && fixture.active.has(fixture.placeholder));
});

void test("a mixed Gemini enrollment with lost ownership keeps the existing Codex key", options, async context => {
  const fixture = await geminiFixture(context);
  fixture.balancers.codexAuth = true;
  for (const claudeDown of [false, true]) {
    const ports = claudeDown ? fixture.settings.ports : { codex: 2455 };
    const admin = new BalancerKeyAdmin({ ...fixture.settings, ports });
    fixture.balancers.teamClaudeDown = claudeDown;
    fixture.balancers.codexRows.push({ name: gatewayKeyName("alpha", fingerprint), key: KEY, active: true });
    assert.deepEqual(await admin.issue("alpha", fingerprint, undefined, "gemini"), { kind: "refused", code: "gateway-key-unwritable" });
    assert.equal(fixture.state.writes, 0);
    assert.ok(fixture.balancers.codexAccepts(KEY));
  }
});

void test("legacy reconciliation and issue pass five stalled Gemini enrollments", options, async context => {
  const fixture = await geminiFixture(context);
  fixture.state.hung = true;
  const clock = fixture.configuration.clock;
  const admin = new BalancerKeyAdmin(fixture.settings);
  const enrollments = Array.from({ length: 5 }, (_, index) => admin.issue(`enrolling-${index}`, undefined, undefined, "gemini"));
  const deadline = { remainingMs: () => 2_000 - clock.now(), replyExpired: () => false };
  await fixture.managementStarted;
  const listed = await admin.reconcile(["gateway"], "gateway", 41, deadline);
  assert.ok(listed.kind === "ok" && listed.value.claude?.available && listed.value.codex?.available);
  assert.equal(listed.value.gemini?.available, false);
  const issued = await admin.issue("alpha", undefined, deadline);
  assert.ok(issued.kind === "ok");
  assert.ok(fixture.balancers.teamClaudeAccepts(issued.value) && fixture.balancers.codexAccepts(issued.value));
  assert.deepEqual(fixture.read().keys.map(entry => entry.nodeId).sort(), ["alpha", "enrolling-0"]);
  assert.equal(clock.now(), 0);
  const idle = admin.stop();
  assert.ok(clock.fireNext());
  assert.ok((await Promise.all(enrollments)).every(result => result.kind === "refused"));
  fixture.finishManagement();
  await idle;
});

void test("a timed-out Gemini write holds the client-list queue until it settles", options, async context => {
  const fixture = await geminiFixture(context);
  fixture.state.conflict = false;
  const arrived = Promise.withResolvers<void>();
  const close = Promise.withResolvers<void>();
  const nextArrived = Promise.withResolvers<void>();
  const nextClose = Promise.withResolvers<void>();
  let opened = 0;
  let writes = 0;
  const docker: DockerRunner = async (...args) => {
    if (args[1]?.includes('request = "PUT"')) {
      if (++writes === 1) {
        arrived.resolve();
        await close.promise;
      } else {
        nextArrived.resolve();
        await nextClose.promise;
      }
    }
    return await fixture.settings.docker(...args);
  };
  const find = installedGeminiKeys(docker, fixture.record, "cairn-probe-gemini");
  const admin = new BalancerKeyAdmin({ ...fixture.settings, ports: {}, findGemini: signal => {
    opened++;
    return find(signal);
  } });
  const first = admin.issue("alpha");
  let drained = false;
  const idle = admin.whenIdle().then(() => { drained = true; });
  const second = admin.issue("bravo");
  try {
    await arrived.promise;
    assert.ok(fixture.configuration.clock.fireNext());
    assert.equal((await first).kind, "refused");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(opened, 1);
    close.resolve();
    await nextArrived.promise;
    assert.equal(drained, false);
  } finally { close.resolve(); nextClose.resolve(); }
  assert.ok((await second).kind === "ok");
  await idle;
  assert.equal(opened, 2);
  assert.equal(fixture.state.writes, 2);
  for (const entry of fixture.read().keys) assert.ok(typeof entry.key === "string" && fixture.active.has(entry.key));
});

void test("an exhausted Gemini budget retains the installed balancer in cleanup scope", options, async context => {
  const { settings, configuration } = await geminiFixture(context);
  const clock = configuration.clock;
  const found = Promise.withResolvers<void>();
  let geminiCalls = 0;
  const admin = new BalancerKeyAdmin({ ...settings, findGemini: async signal => {
    const install = await settings.findGemini(signal);
    found.resolve();
    return install;
  }, docker: async (...args) => {
    if (args[3] !== undefined) geminiCalls++;
    const reply = await settings.docker(...args);
    if (args[0][0] === "exec" && parseInput(args[1], args[0].includes("--user") ? "node" : "python")["op"] === "retain") {
      await found.promise;
      clock.advance(1000);
    }
    return reply;
  } });
  const result = await admin.reconcile(["gateway"], "gateway", 41, { remainingMs: () => 1000, replyExpired: () => false });
  assert.ok(result.kind === "ok" && result.value.claude?.available && result.value.codex?.available);
  assert.deepEqual(result.value.expected, ["claude", "codex", "gemini"]);
  assert.equal(result.value.gemini?.available, false);
  assert.equal(geminiCalls, 0);
});

void test("Gemini persists tombstone invalidation before removing a reappeared key", { ...options, freshHelpers: true }, async context => {
  const fixture = await geminiFixture(context, durableReplaceFile);
  fixture.seed({ ...tombstone, confirmed: ["gemini"] });
  fixture.active.add(KEY);
  const admin = new BalancerKeyAdmin({ ...fixture.settings, ports: {} });
  const result = await admin.reconcile(["gateway"], "gateway", 41);
  assert.ok(result.kind === "ok" && result.value.gemini?.available);
  assert.equal(result.value.gemini.cleanup?.[0]?.reason, "fingerprint-reappeared");
  assert.equal(fixture.active.has(KEY), false);

  fixture.seed({ ...tombstone, confirmed: ["gemini"] });
  fixture.active.add(KEY);
  const stalled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const lstat = filePromises.lstat;
  let reads = 0;
  context.mock.method(filePromises, "lstat", async (path: string, ...args: []) => {
    if (path === fixture.directory && ++reads === 3) {
      stalled.resolve();
      await resume.promise;
    }
    return await lstat(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const pending = admin.reconcile(["gateway"], "gateway", 42);
    await Promise.race([stalled.promise, pending.then(() => { throw new Error("No invalidation write"); })]);
    assert.ok(fixture.configuration.clock.fireNext());
    const reply = await pending;
    assert.ok(reply.kind === "ok");
    assert.equal(reply.value.gemini?.failure, "delete-unconfirmed");
  } finally {
    resume.resolve();
    await admin.whenIdle();
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.ok(fixture.active.has(KEY));
  assert.deepEqual(fixture.read().keys[0]?.confirmed, ["gemini"]);
});

void test("transport debugging leaves legacy key actions available and names corrupt install evidence", options, async context => {
  const fixture = await geminiFixture(context);
  const diagnostics: string[] = [];
  const admin = new BalancerKeyAdmin({ ...fixture.settings, onDiagnostic: message => diagnostics.push(message) });
  const previous = process.env.NODE_DEBUG;
  process.env.NODE_DEBUG = "*";
  try {
    assert.equal((await admin.issue("alpha")).kind, "ok");
    assert.equal((await admin.issue("alpha", undefined, undefined, "gemini")).kind, "refused");
    const blocked = await admin.reconcile(["gateway", "alpha"], "gateway", 41);
    assert.ok(blocked.kind === "ok" && blocked.value.claude?.available && blocked.value.codex?.available);
    assert.equal(blocked.value.gemini?.available, false);
  } finally {
    if (previous === undefined) delete process.env.NODE_DEBUG;
    else process.env.NODE_DEBUG = previous;
  }
  writeFileSync(fixture.record, '{"version":2}');
  const corrupt = await admin.reconcile(["gateway", "alpha"], "gateway", 41);
  assert.ok(corrupt.kind === "ok" && corrupt.value.claude?.available && corrupt.value.codex?.available);
  assert.equal(corrupt.value.gemini, undefined);
  assert.equal(corrupt.value.expected, undefined);
  assert.match(diagnostics.join(" "), /install record unavailable or invalid/u);
});

void test("a Gemini gateway on an earlier pin is managed with that pin's image until the pin loses key work", options, async context => {
  const { settings, record } = await geminiFixture(context);
  const repository = MODEL_GATEWAY_IMAGES.gemini.repoDigest.split("@")[0]!;
  const pin = { reference: `${repository}:v1.0.0`, repoDigest: `${repository}@sha256:${"e".repeat(64)}`, keys: true };
  const list = MODEL_GATEWAY_IMAGES.gemini.earlier as EarlierGatewayPin[];
  const added = list.push(pin) - 1;
  context.after(() => { list.splice(added, 1); });
  writeFileSync(record, readFileSync(record, "utf8").replace(MODEL_GATEWAY_IMAGES.gemini.repoDigest, pin.repoDigest));
  const images: string[] = [];
  const docker: DockerRunner = async (...args) => {
    images.push(...args[0].filter(argument => argument.startsWith(repository)));
    return await settings.docker(...args);
  };
  const create = () => new BalancerKeyAdmin({ ...settings, ports: {}, findGemini: installedGeminiKeys(docker, record, "cairn-probe-gemini") });
  assert.equal((await create().issue("alpha")).kind, "ok");
  assert.deepEqual([...new Set(images)], [pin.repoDigest]);
  list.splice(added, 1, { ...pin, keys: false });
  assert.equal((await create().issue("bravo")).kind, "refused");
});

type Removable = Awaited<ReturnType<typeof setup>>;

function takeOver(fixture: Removable, changes: Partial<RemoveAllMachineKeysOptions> = {}) {
  const { balancers, configuration } = fixture;
  const answer = (accepts: boolean) => Promise.resolve(accepts ? "accepted" as const : "rejected" as const);
  return settleWith(configuration.clock, removeAllMachineKeys({ ...configuration,
    docker: async (...args) => args[0][1] === "ls" ? noContainers : await configuration.docker(...args),
    limitMilliseconds: 600_000, rejectionProbes: {
    claude: (_port, key) => answer(balancers.teamClaudeAccepts(key)),
    codex: (_port, key) => answer(!balancers.codexAuth || balancers.codexAccepts(key)),
  }, ...changes }));
}

/** Gives one machine a key in both balancers, as an earlier install did. */
function earlierKey(fixture: Removable, nodeId: string, key = `fixture-earlier-key-${nodeId}`): string {
  const name = gatewayKeyName(nodeId, fingerprintOf(key));
  fixture.balancers.teamClaude.push({ name, key });
  fixture.balancers.codexRows.push({ name, key, active: true });
  fixture.balancers.codexAuth = true;
  return name;
}

void test("a take-over removes every machine's key, this one's too, and leaves and names hand-made keys", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const own = earlierKey(fixture, "gateway");
  const other = earlierKey(fixture, "laptop");
  const rowOnly = gatewayKeyName("gone", fingerprintOf("fixture-codex-only-key"));
  fixture.balancers.codexRows.push({ name: rowOnly, key: "fixture-codex-only-key", active: true });
  const mislabelled = "cairn-laptop-000000000000";
  fixture.balancers.teamClaude.push({ name: "operator-laptop", key: "fixture-hand-made-key-1" }, { name: mislabelled, key: "fixture-hand-made-key-2" });
  fixture.balancers.codexRows.push({ name: "operator-script", key: "fixture-hand-made-key-3", active: true });
  const result = await takeOver(fixture);
  assert.equal(result.complete, true);
  assert.deepEqual(result.gateways.claude, { state: "cleared", left: ["operator-laptop", mislabelled], unnamedLeft: 0,
    removed: [{ name: own, proof: "refused" }, { name: other, proof: "refused" }, { name: rowOnly, proof: "absent" }] });
  assert.deepEqual(result.gateways.codex, { state: "cleared", left: ["operator-script"], unnamedLeft: 0,
    removed: [{ name: own, proof: "refused" }, { name: other, proof: "refused" }, { name: rowOnly, proof: "absent" }] });
  assert.deepEqual(fixture.balancers.names(), { claude: ["operator-laptop", mislabelled], codex: ["operator-script"] });
  await new GatewayKeyRecords(fixture.configuration.keyRecords).replace([]);
  const current = new BalancerKeyAdmin(fixture.configuration);
  const issued = await current.issue("laptop");
  assert.deepEqual(issued, { kind: "ok", value: KEY });
  assert.equal(await fixture.balancers.probes.claude(3456, KEY, 1_000), true);
  const listed = await current.reconcile(["gateway", "laptop"], "gateway", 41);
  assert.ok(listed.kind === "ok" && listed.value.claude?.available && listed.value.claude.keys.some(key => key.fingerprint === fingerprintOf(KEY)));
  await current.reconcile(["gateway"], "gateway", 42);
  assert.equal(await fixture.balancers.probes.claude(3456, KEY, 1_000), false);
});

void test("one take-over call goes on past a single pass's time until every key is proven", options, async context => {
  const fixture = await setup(context, scratchReplace);
  for (let machine = 0; machine < 12; machine++) earlierKey(fixture, `machine${machine}`);
  const slow = () => {
    fixture.configuration.clock.advance(4_000);
    return Promise.resolve("rejected" as const);
  };
  const result = await takeOver(fixture, { rejectionProbes: { claude: slow, codex: slow } });
  assert.equal(result.complete, true);
  assert.ok(result.gateways.codex?.state === "cleared" && result.gateways.codex.removed.length === 12);
  assert.ok(fixture.configuration.clock.now() > 90_000, "more than two passes' worth of probing");
});

void test("a take-over broken off by an unreadable gateway is no success, and the next run finishes it", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const name = earlierKey(fixture, "laptop");
  fixture.balancers.teamClaudeDown = true;
  const broken = await takeOver(fixture);
  assert.equal(broken.complete, false);
  assert.deepEqual(broken.gateways.claude, { state: "unreadable", reason: "store-unreadable", keys: [name] });
  assert.equal(broken.gateways.codex?.state, "cleared");
  fixture.balancers.teamClaudeDown = false;
  const finished = await takeOver(fixture);
  assert.equal(finished.complete, true);
  assert.deepEqual(finished.gateways.claude, { state: "cleared", left: [], unnamedLeft: 0, removed: [{ name, proof: "refused" }] });
});

void test("a TeamClaude key still accepted stays unconfirmed, and its copy outlives the deletion for the next run", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const name = earlierKey(fixture, "laptop");
  const stale = () => Promise.resolve("accepted" as const);
  const broken = await takeOver(fixture, { rejectionProbes: { claude: stale, codex: () => Promise.resolve("rejected" as const) } });
  assert.equal(broken.complete, false);
  assert.deepEqual(broken.gateways.claude, { state: "unconfirmed", reason: "key-accepted", keys: [name] });
  assert.deepEqual(fixture.read().keys.map(entry => entry.key), ["fixture-earlier-key-laptop"]);
  assert.equal((await takeOver(fixture)).complete, true);
});

void test("codex-lb letting requests in without a key is unconfirmed under its own reason", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const name = earlierKey(fixture, "laptop");
  fixture.balancers.codexAuth = false;
  const result = await takeOver(fixture);
  assert.equal(result.complete, false);
  assert.deepEqual(result.gateways.codex, { state: "unconfirmed", reason: KEYLESS_GATEWAY_REASON, keys: [name] });
  assert.equal(fixture.balancers.codexAuth, false);
});

void test("a take-over records and removes a generated CLIProxyAPI key nobody recorded, and counts the hand-made one", options, async context => {
  const fixture = await geminiFixture(context);
  const generated = "cairn-gw-" + "c".repeat(48);
  fixture.active.add(generated);
  fixture.active.add(fixture.foreign);
  // The install lookup reads a real file, so this call must not have the stepped clock fired under it.
  const result = await removeAllMachineKeys({ ...fixture.settings, ports: {}, limitMilliseconds: 600_000 });
  assert.equal(result.complete, true);
  assert.deepEqual(result.gateways, { claude: { state: "absent" }, codex: { state: "absent" }, gemini: { state: "cleared", left: [], unnamedLeft: 1,
    removed: [{ name: gatewayKeyName("earlier-install", fingerprintOf(generated)), proof: "refused" }] } });
  assert.deepEqual([...fixture.active].sort(), [fixture.foreign, fixture.placeholder].sort());
});

void test("a three-gateway retry promotes the stand-in owner and keeps refusal proof", options, async context => {
  const fixture = await geminiFixture(context);
  const key = "cairn-gw-" + "c".repeat(48);
  const name = earlierKey(fixture, "laptop", key);
  fixture.active.add(key);
  fixture.balancers.teamClaudeDown = true;
  const sweep = () => removeAllMachineKeys({ ...fixture.settings, limitMilliseconds: 600_000 });
  const first = await sweep();
  assert.equal(first.complete, false);
  assert.deepEqual(fixture.read().keys.map(entry => entry.nodeId), ["earlier-install"]);
  fixture.balancers.teamClaudeDown = false;
  const second = await sweep();
  assert.deepEqual(fixture.read().keys.map(entry => entry.nodeId), ["laptop"]);
  assert.equal(second.complete, true);
  assert.equal(fixture.read().keys.every(entry => "key" in entry), true);
  for (const gateway of Object.values(second.gateways)) {
    assert.equal(gateway.state, "cleared");
    if (gateway.state === "cleared") assert.deepEqual(gateway.removed, [{ name, proof: "refused" }]);
  }
});

void test("a running gateway without a port or install record is named and blocks completion", options, async context => {
  const fixture = await setup(context, scratchReplace);
  earlierKey(fixture, "laptop");
  const result = await takeOver(fixture, { ports: { codex: 2455 }, docker: async (...args) =>
    args[0][1] === "ls" ? { exitCode: 0, stdout: `${NAMES.claude}\n${MODEL_GATEWAY_CONTAINER_NAMES.gemini}\n` } : await fixture.balancers.docker(...args) });
  assert.equal(result.complete, false);
  assert.equal(result.gateways.claude.state, "unreadable");
  assert.equal(result.gateways.gemini.state, "unreadable");
  assert.equal(result.gateways.codex.state, "cleared");
});

void test("a restored Gemini key gets a real refusal and a hand-made prefix match stays", options, async context => {
  const key = "cairn-gw-" + "c".repeat(48);
  const handmade = key + "-custom";
  const fixture = await geminiFixture(context, scratchReplace, handmade, MODEL_GATEWAY_CONTAINER_NAMES.gemini);
  const fingerprint = fingerprintOf(key);
  fixture.seed({ ...tombstone, fingerprint, confirmed: ["gemini"] });
  fixture.active.add(key);
  fixture.active.add(handmade);
  fixture.state.conflict = false;
  const result = await removeAllMachineKeys({ ...fixture.settings, findGemini: () => Promise.resolve(undefined),
    recordPath: fixture.record, ports: {}, limitMilliseconds: 600_000 });
  assert.equal(result.complete, true);
  assert.deepEqual(result.gateways.gemini, { state: "cleared", left: [], unnamedLeft: 1,
    removed: [{ name: gatewayKeyName(tombstone.nodeId, fingerprint), proof: "refused" }] });
  assert.equal(fixture.verdicts.includes(fingerprint + ":401"), true);
  assert.equal(fixture.active.has(handmade), true);
});

void test("remote Docker stores cannot use loopback refusal as proof", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const name = earlierKey(fixture, "laptop");
  let probes = 0;
  const probe = () => { probes++; return Promise.resolve("rejected" as const); };
  const result = await takeOver(fixture, { dockerHost: "fixture-docker-host", rejectionProbes: { claude: probe, codex: probe } });
  assert.equal(result.complete, false);
  for (const balancer of ["claude", "codex"] as const) {
    const gateway = result.gateways[balancer];
    assert.equal(gateway.state, "unconfirmed");
    if (gateway.state === "unconfirmed") assert.equal(gateway.reason, "remote-gateway-probe-unavailable");
  }
  assert.equal(fixture.balancers.names().claude.includes(name), false);
  assert.equal(fixture.balancers.names().codex.includes(name), false);
  assert.equal(probes, 0);
});

void test("an unreadable install record does not stop a sweep that made progress", options, async context => {
  const fixture = await setup(context, scratchReplace);
  earlierKey(fixture, "laptop");
  let lookups = 0;
  const result = await takeOver(fixture, { findGemini: () => {
    lookups++;
    return lookups === 1 ? Promise.reject(new Error("fixture lookup failed")) : Promise.resolve(undefined);
  } });
  assert.equal(lookups, 2);
  assert.equal(result.complete, true);
});

void test("a sweep that spends its remaining time on the final read cannot report success", options, async context => {
  const fixture = await setup(context, scratchReplace);
  earlierKey(fixture, "laptop");
  const limitMilliseconds = 60_000;
  const result = await takeOver(fixture, { limitMilliseconds, docker: async (...args) => {
    if (args[0][1] !== "ls") return await fixture.balancers.docker(...args);
    if (args[0][0] === "volume") fixture.configuration.clock.advance(limitMilliseconds);
    return noContainers;
  } });
  assert.equal(result.complete, false);
  assert.deepEqual(result.gateways.gemini, { state: "unconfirmed", reason: "deadline-expired", keys: [] });
});

void test("an orphaned gateway volume prevents a sweep from completing", options, async context => {
  const fixture = await setup(context, scratchReplace);
  fixture.seed();
  const before = readFileSync(fixture.path);
  const docker: DockerRunner = args => Promise.resolve(args[0] === "volume"
    ? { exitCode: 0, stdout: "teamclaude-data\ncodex-lb-data\ncliproxyapi-data\n" } : noContainers);
  const result = await takeOver(fixture, { ports: {}, docker });
  assert.equal(result.complete, false);
  for (const gateway of Object.values(result.gateways)) {
    assert.deepEqual(gateway, { state: "unreadable", reason: "gateway-volume-without-container", keys: [] });
  }
  assert.equal(readFileSync(fixture.path).equals(before), true);
});

void test("a sweep confirms absence when both container and volume inventories are empty", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const inventories: string[] = [];
  const result = await takeOver(fixture, { ports: {}, docker: args => {
    inventories.push(args[0]!);
    return Promise.resolve(noContainers);
  } });
  assert.deepEqual(inventories, ["container", "volume"]);
  assert.equal(result.complete, true);
  for (const gateway of Object.values(result.gateways)) assert.deepEqual(gateway, { state: "absent" });
});

void test("a sweep refuses absence while moving or previous containers remain", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const result = await takeOver(fixture, { ports: {}, docker: args => Promise.resolve(args[0] === "volume" ? noContainers
    : { exitCode: 0, stdout: `${NAMES.claude}-moving\n${NAMES.codex}-previous\n` }) });
  assert.equal(result.complete, false);
  assert.equal(result.gateways.claude.state, "unreadable");
  assert.equal(result.gateways.codex.state, "unreadable");
  assert.equal(result.gateways.gemini.state, "absent");
  const checked = await takeOver(fixture, { ports: { claude: 3456 }, docker: async (...args) =>
    args[0][1] === "ls" ? { exitCode: 0, stdout: `${NAMES.claude}-previous\n` } : await fixture.balancers.docker(...args) });
  assert.equal(checked.gateways.claude.state, "unreadable");
  const unreadable = await takeOver(fixture, { ports: { claude: 3456 }, docker: async (...args) =>
    args[0][1] === "ls" ? { exitCode: 1, stdout: "" } : await fixture.balancers.docker(...args) });
  assert.equal(unreadable.gateways.claude.state, "unreadable");
});

void test("a failed volume inventory cannot prove gateway absence", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const result = await takeOver(fixture, { ports: {}, docker: args =>
    Promise.resolve(args[0] === "volume" ? { exitCode: 1, stdout: "" } : noContainers) });
  assert.equal(result.complete, false);
  for (const gateway of Object.values(result.gateways)) {
    assert.deepEqual(gateway, { state: "unreadable", reason: "gateway-volumes-unreadable", keys: [] });
  }
});

void test("a late final read preserves a gateway's existing failure reason", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const limitMilliseconds = 60_000;
  const result = await takeOver(fixture, { ports: {}, limitMilliseconds, docker: args => {
    if (args[0] === "container") {
      fixture.configuration.clock.advance(limitMilliseconds);
      return Promise.resolve({ exitCode: 0, stdout: MODEL_GATEWAY_CONTAINER_NAMES.gemini });
    }
    return Promise.resolve(noContainers);
  } });
  assert.equal(result.complete, false);
  assert.deepEqual(result.gateways.gemini, { state: "unreadable", reason: "gateway-install-not-found", keys: [] });
});

void test("a failed Gemini ownership write leaves the generated key in the gateway", options, async context => {
  const fixture = await geminiFixture(context, () => Promise.reject(new Error("fixture record write failed")));
  const key = "cairn-gw-" + "d".repeat(48);
  fixture.active.add(key);
  const result = await removeAllMachineKeys({ ...fixture.settings, ports: {}, limitMilliseconds: 600_000 });
  assert.equal(result.complete, false);
  assert.deepEqual(result.gateways.gemini, { state: "unreadable", reason: "store-unreadable", keys: [] });
  assert.equal(fixture.state.writes, 0);
  assert.equal(fixture.active.has(key), true);
});

void test("a partial sweep retains the raw key for a later refusal from Codex", options, async context => {
  const fixture = await setup(context, scratchReplace);
  const name = earlierKey(fixture, raw.nodeId, KEY);
  const partial = await takeOver(fixture, { ports: { claude: 3456 }, docker: async (...args) =>
    args[0][1] === "ls" ? { exitCode: 0, stdout: NAMES.codex } : await fixture.balancers.docker(...args) });
  assert.equal(partial.complete, false);
  assert.equal(fixture.read().keys.some(entry => "key" in entry && fingerprintOf(String(entry.key)) === fingerprint), true);
  const complete = await takeOver(fixture);
  assert.equal(complete.complete, true);
  assert.deepEqual(complete.gateways.codex, { state: "cleared", removed: [{ name, proof: "refused" }], left: [], unnamedLeft: 0 });
});

void test("a sweep with no ports or install record preserves the key record", options, async context => {
  const fixture = await setup(context, scratchReplace);
  fixture.seed();
  const before = readFileSync(fixture.path);
  await takeOver(fixture, { ports: {} });
  assert.equal(readFileSync(fixture.path).equals(before), true);
});

void test("Codex request evidence wins over an alias without a raw copy in either order", options, async context => {
  const original = Object.getOwnPropertyDescriptor(BalancerKeyAdmin.prototype, "removeAllMachineKeys") as
    { value: BalancerKeyAdmin["removeAllMachineKeys"] };
  let reverse = false;
  context.mock.method(BalancerKeyAdmin.prototype, "removeAllMachineKeys", async function (
    this: BalancerKeyAdmin, ...args: Parameters<BalancerKeyAdmin["removeAllMachineKeys"]>
  ): ReturnType<BalancerKeyAdmin["removeAllMachineKeys"]> {
    const sweep = await original.value.apply(this, args);
    const passes = sweep.passes.slice(0, 1);
    if (!reverse) return { ...sweep, passes };
    return { ...sweep, passes: passes.map(pass => {
      if (pass.kind !== "ok" || pass.value.codex?.cleanup === undefined) return pass;
      return { ...pass, value: { ...pass.value, codex: { ...pass.value.codex, cleanup: [...pass.value.codex.cleanup].reverse() } } };
    }) };
  });
  const fixture = await setup(context, scratchReplace);
  for (const reversed of [false, true]) {
    reverse = reversed;
    fixture.seed({ ...raw, nodeId: "earlier-install" });
    fixture.balancers.codexRows.push({ name: gatewayKeyName(raw.nodeId, fingerprint), key: KEY, active: true });
    fixture.balancers.codexAuth = true;
    const result = await takeOver(fixture, { rejectionProbes: { codex: () => Promise.resolve("accepted" as const) } });
    assert.equal(result.complete, false);
    assert.deepEqual(result.gateways.codex, { state: "unconfirmed", reason: "key-accepted", keys: [gatewayKeyName("earlier-install", fingerprint)] });
  }
});

void test("a key record refuses the same fingerprint under two real owners", options, async context => {
  const fixture = await setup(context, scratchReplace);
  fixture.seed();
  writeFileSync(fixture.path, JSON.stringify({ version: 1, keys: [raw, { ...raw, nodeId: "another-owner" }] }));
  const result = await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 41);
  assert.deepEqual(result, { kind: "refused", code: "gateway-key-unwritable" });
  assert.equal(fixture.balancers.calls.length, 0);
});

void test("the running connector's own pass neither asks for hand-made keys nor touches them", options, async context => {
  const fixture = await setup(context);
  fixture.balancers.teamClaude.push({ name: "operator-laptop", key: "fixture-hand-made-key-1" });
  const result = await new BalancerKeyAdmin(fixture.configuration).reconcile(["gateway"], "gateway", 41);
  assert.ok(result.kind === "ok" && !JSON.stringify(result.value).includes("operator-laptop"));
  assert.ok(fixture.balancers.calls.filter(call => call.argv[0] === "exec")
    .every(call => parseInput(call.input, call.argv.includes("--user") ? "node" : "python")["others"] === undefined));
  assert.deepEqual(fixture.balancers.names().claude, ["operator-laptop"]);
});

void test("Gemini client key issue and revocation stop before writes during a saved update", options, async context => {
  const fixture = await geminiFixture(context);
  fixture.seed();
  fixture.active.add(KEY);
  const original = readFileSync(fixture.record, "utf8");
  const pinned = MODEL_GATEWAY_IMAGES.gemini.repoDigest;
  const move = { kind: "gemini", step: "starting", oldId: "a".repeat(64), oldImage: pinned,
    oldDigest: pinned, newImage: pinned, newDigest: pinned, accounts: [], keyRequired: true };
  const save = (update: unknown) => {
    const record = JSON.parse(original) as { modelGateway: { move?: unknown } };
    record.modelGateway.move = update;
    writeFileSync(fixture.record, JSON.stringify(record));
  };
  const admin = new BalancerKeyAdmin(fixture.settings);
  await context.test("refuses Gemini client key issue before recording ownership", async () => {
    save(move);
    assert.deepEqual(await admin.issue("alpha", undefined, undefined, "gemini"), { kind: "refused", code: "gateway-update-open" });
    assert.equal(fixture.read().keys.length, 1);
    assert.equal(fixture.state.writes, 0);
  });
  await context.test("refuses Gemini client key revocation while reconciling other gateways", async () => {
    save(move);
    const result = await admin.reconcile(["gateway"], "gateway", 41);
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.partialDeepStrictEqual(result.value, { claude: { available: true }, codex: { available: true }, gemini: { available: false,
      writeRefusal: "A cliproxyapi update is not finished. Run: cairn model-gateway update gemini" } });
    assert.equal(fixture.state.writes, 0);
  });
});
