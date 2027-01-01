#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, userInfo, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FIXTURE_EMAIL } from "../support/install-fixture-identity.mts";
import { journeyLogName, machineCheckLogName } from "../support/install-run-files.mts";
import { AccessApi, AccessFailure, AccessRun, accessCensus, captureBrowserPane, accessBrowserFailureLine, browserCaseResults, browserFailureLine, removeStaleAccessPolicies, bootstrapInstalledAccess, browserEnvironment, browserFailure, exactAccessOrigin, installedBrowserCommand, journeyWords, privateAccessFile, publishAccessResult, requireAuthenticatedHealth, safeAccessError, writeAccessFile, type AccessRecord } from "../support/install-access.mts";
import { publishMacScreens } from "../../../ci/install-screens.mts";
import type { BrowserContext, Page } from "playwright";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { checkWindowsInstalledCairn, herdrCaptureProblem, installedHerdrConfigHome, windowsWindowReport, type WindowObservation, parseWindowsReplicaInputs, refreshWindowsSavedSignIns, requireWindowsClaudeSignIn, restoreWindowsSavedSignIns, verifyWindowsSession, runWindowsInstalledJourney, requireCleanWindowsInventory, requireWindowsUninstallConfirmation, windowsRunCompleted, collectUninstallEvidence, captureRevokeEvidence, installedCairnResult, stoppedAtCeiling, waitForWindowsRemoval, WINDOWS_INSTALL_CEILING_MS, WINDOWS_UNINSTALL_CEILING_MS, windowsSignInPaths, verifyWindowsSavedBytes, disposeWindowsRun, saveWindowsBalancerSignIns, windowsBrowserEvidence, prepareWindowsRunAccess, launchWindowsBootstrap } from "../support/install-windows.mts";
import { collectFailures } from "../support/install-inventory.mts";
import { publish } from "../support/install-macos-host-guest.mts";
import { PAIR_JOBS, PAIR_STEPS, waitForPairStep } from "../support/install-pair.mts";
import { spawnPageSnapshot } from "../pages/spawn.mts";
import { helperFailureLine } from "../support/install-helper-diagnostic.mts";
import { excerpt } from "../support/install-revoke-evidence.mts";
import { pairRevokeConfirmed } from "../../../ci/installed-product.mts";
import { recordWindowsBootstrap, recordWindowsHealth, verifyWindowsHealth, windowsFailureDetail } from "../support/install-windows.mts";
import { installResultLines, parseStageReceipt, readInstallBundle, reduceInstall, writeReceiptFile, type InstallMachine, type StageResult } from "../support/install-stage-receipts.mts";

void test("Windows receipts require a started bootstrap and fresh completion markers", async context => {
  const directory = await mkdtemp(join(tmpdir(), "windows-receipts-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const build = "a".repeat(40), log = `Cairn commit: ${build}`, at = "2026-11-26T00:00:00.000Z";
  const machine: InstallMachine = { platform: "windows", build, run: "17", attempt: "2", image: "ami-123", instance: "i-456" };
  const marker = (writer: string, run: string, ended = true) => [JSON.stringify({ kind: "begin", writer, run, at }), ...(ended ? [JSON.stringify({ kind: "end", writer, run, at })] : [])];
  for (const [name, fresh, start, expected] of [
    ["skipped", [], false, []], ["early commit", marker("bootstrap", "current", false), true, ["failed"]],
    ["stale setup", marker("bootstrap", "current"), true, ["passed", "failed"]],
    ["incomplete setup", [...marker("bootstrap", "current"), ...marker("setup", "next", false)], true, ["passed", "failed"]],
    ["torn setup", [...marker("bootstrap", "current"), '{"kind":"begin","writer":"setup"'], true, ["passed", "failed"]],
    ["complete", [...marker("bootstrap", "current"), ...marker("setup", "next"),
      JSON.stringify({ kind: "windows-task", taskName: "cairn-sidecar", ownership: "created", writer: "install-host", run: "next", at })], true, ["passed", "passed", "passed"]],
  ] as const) {
    const folder = await mkdtemp(join(directory, "stage-")), path = join(folder, "ownership.jsonl");
    await writeReceiptFile(folder, "machine.json", machine);
    await writeFile(path, marker("setup", "previous").join("\n") + "\n");
    const record = (stage: StageResult) => writeReceiptFile(folder, `${stage.stage}.json`, { ...machine, ...stage });
    const result = recordWindowsBootstrap(path, build, async started => {
      if (start) started();
      await appendFile(path, fresh.join("\n"));
      return log;
    }, () => Promise.resolve(log), record);
    if (name === "complete") {
      await verifyWindowsHealth(build, await result, () => Promise.resolve({ code: 0, output: `cairn ${build}` }), () => Promise.resolve(["\\Cairn-Sidecar"]),
        () => record({ stage: "health", outcome: "passed" }));
    } else await assert.rejects(result, name === "torn setup" ? /WINDOWS_SETUP_OWNERSHIP_UNREADABLE/u : /WINDOWS_(BOOTSTRAP|SETUP)_/u, name);
    const bundle = (await readInstallBundle(folder, machine))!;
    assert.deepEqual(bundle.receipts.filter(Boolean).map(receipt => receipt?.outcome), expected, name);
    if (!start) assert.deepEqual(reduceInstall(machine, [bundle], true), { platform: "windows", stage: "machine-ready", outcome: "not tested" });
  }
  const prepared = Promise.withResolvers<void>(), setup = Promise.withResolvers<string>(), observed = Promise.withResolvers<boolean>();
  let reads = 0;
  const path = join(directory, "live.jsonl");
  const result = recordWindowsBootstrap(path, build, async started => {
    started();
    await writeFile(path, marker("bootstrap", "live").join("\n")).then(prepared.resolve);
    return setup.promise;
  }, () => Promise.resolve(log), async stage => {
    await writeReceiptFile(directory, `${stage.stage}.json`, { ...machine, ...stage });
    if (stage.stage === "install") observed.resolve(true);
  }, async () => { if (++reads === 1) await prepared.promise; else { observed.resolve(false); await setup.promise; } });
  try {
    assert.equal(await observed.promise, true, "install receipt must precede setup exit");
    assert.deepEqual(JSON.parse(await readFile(join(directory, "install.json"), "utf8")), { ...machine, stage: "install", outcome: "passed" });
  } finally { setup.resolve(log); await assert.rejects(result, /WINDOWS_SETUP_INCOMPLETE/u); }
});

void test("Windows health stops at the first failed assertion", async () => {
  const build = "a".repeat(40);
  for (const [failure, count] of [["LAUNCHER", 1], ["BUILD", 1], ["SERVICE", 2], ["TUNNEL", 3]] as const) {
    const calls: string[] = [];
    await assert.rejects(verifyWindowsHealth(build, ["cairn-sidecar", "cairn-connector"], () => {
      calls.push("launcher");
      if (failure === "LAUNCHER") return Promise.reject(new Error("WINDOWS_HEALTH_LAUNCHER"));
      return Promise.resolve({ code: 0, output: `cairn ${failure === "BUILD" ? "b".repeat(40) : build}` });
    }, () => {
      calls.push("tasks");
      return Promise.resolve(failure === "SERVICE" ? ["\\cairn-sidecar"] : ["\\cairn-sidecar", "\\cairn-connector"]);
    }, () => {
      calls.push("tunnel");
      return Promise.reject(new Error("WINDOWS_HEALTH_TUNNEL"));
    }), { message: `WINDOWS_HEALTH_${failure}` });
    assert.deepEqual(calls, ["launcher", "tasks", "tunnel"].slice(0, count));
  }
});

void test("installed health checks the authenticated tunnel response without a browser", async () => {
  const origin = "https://localhost", secret = { clientId: "fixture-id", clientSecret: "fixture-secret" };
  const paths: string[] = [];
  const healthy: typeof fetch = (url, options) => {
    assert.ok(url instanceof URL);
    assert.equal(url.origin, origin);
    paths.push(url.pathname);
    assert.equal(options?.redirect, "manual");
    assert.deepEqual(options?.headers, { "CF-Access-Client-Id": secret.clientId, "CF-Access-Client-Secret": secret.clientSecret });
    return Promise.resolve(url.pathname === "/healthz"
      ? Response.json({ status: "ok", accessVerification: "on" })
      : new Response(`<title>${PRODUCT_NAME}</title><div id="root"></div>`, { headers: { "content-type": "text/html; charset=utf-8" } }));
  };
  await requireAuthenticatedHealth(origin, secret, healthy);
  assert.deepEqual(paths, ["/healthz", "/"]);
  await assert.rejects(requireAuthenticatedHealth(origin, secret, () => Promise.resolve(Response.json({ status: "ok", accessVerification: "off" }))), /ACCESS_HEALTH_RESPONSE/u);
});

const appRootTitled = (title: string): typeof fetch => url => {
  assert.ok(url instanceof URL);
  return Promise.resolve(url.pathname === "/healthz"
    ? Response.json({ status: "ok", accessVerification: "on" })
    : new Response(`<title>${title}</title><div id="root"></div>`, { headers: { "content-type": "text/html" } }));
};

void test("installed health accepts the app page of a build from before the rename", async () => {
  await requireAuthenticatedHealth("https://localhost", { clientId: "fixture-id", clientSecret: "fixture-secret" }, appRootTitled("Cairn"));
});

void test("installed health refuses an app page with another title", async () => {
  await assert.rejects(requireAuthenticatedHealth("https://localhost", { clientId: "fixture-id", clientSecret: "fixture-secret" }, appRootTitled("Sign in")), /ACCESS_APP_RESPONSE/u);
});

void test("installed health fails when the authenticated app root returns 503", async context => {
  const secret = { clientId: "fixture-id", clientSecret: "fixture-secret" };
  const server = createServer((request, response) => {
    if (request.headers["cf-access-client-id"] !== secret.clientId || request.headers["cf-access-client-secret"] !== secret.clientSecret) {
      response.writeHead(401).end();
    } else if (request.url === "/healthz") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "ok", accessVerification: "on" }));
    } else {
      response.writeHead(request.url === "/" ? 503 : 404).end();
    }
  });
  context.after(() => server[Symbol.asyncDispose]());
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await assert.rejects(requireAuthenticatedHealth(`http://127.0.0.1:${address.port}`, secret), error => safeAccessError(error) === "ACCESS_APP_STATUS_503");
});

void test("Windows health preserves a 403 in the receipt and summaries", async context => {
  const directory = await mkdtemp(join(tmpdir(), "windows-health-"));
  const server = createServer((_request, response) => response.writeHead(403).end("Private guest text"));
  context.after(async () => { await server[Symbol.asyncDispose](); await rm(directory, { recursive: true, force: true }); });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const machine: InstallMachine = { platform: "windows", run: "17", attempt: "2", image: "ami-123", instance: "i-456", build: "a".repeat(40) };
  await writeReceiptFile(directory, "machine.json", machine);
  let now = 0;
  const request: typeof fetch = async (...args) => { const response = await fetch(...args); now += 2 ** 40; return response; };
  const write = (stage: StageResult) => writeReceiptFile(directory, "health.json", { ...machine, ...stage });
  for (const record of [write, undefined]) await assert.rejects(recordWindowsHealth(record,
    () => requireAuthenticatedHealth(`http://127.0.0.1:${address.port}`, { clientId: "fixture-id", clientSecret: "fixture-secret" }, request, () => now)),
    error => windowsFailureDetail("health", new AggregateError([error], "Private guest text"), Boolean(record)) === "ACCESS_HEALTH_STATUS_403");
  assert.equal(parseStageReceipt({ ...machine, stage: "health", outcome: "failed", errorCode: "Private guest text" }), undefined);
  const bundle = (await readInstallBundle(directory, machine))!;
  assert.deepEqual(installResultLines(reduceInstall(machine, [bundle], false), machine.attempt), ["Windows: failed (health, ACCESS_HEALTH_STATUS_403)"]);
});

void test("Windows replica inputs and session proof require the assigned desktop runner without HOME", () => {
  const input = { answersFile: join(tmpdir(), "answers.json"), cloudflareTokenFile: join(tmpdir(), "token"), browserOrigin: "https://localhost", account: "GUEST\\test-user", runnerId: 24567, computer: "guest", session: 1, accountSid: "S-1-5-21-100-200-300-1001" };
  assert.deepEqual(parseWindowsReplicaInputs(input), input);
  assert.deepEqual(parseWindowsReplicaInputs({ ...input, browserOrigin: undefined }), { ...input, browserOrigin: undefined });
  const session = { ...input, desktop: true, desktopOwnerSids: [input.accountSid], elevated: false, homePresent: false };
  verifyWindowsSession(session, input, "host");
  verifyWindowsSession({ ...session, account: input.account.toUpperCase(), computer: input.computer.toUpperCase() }, input, "host");
  for (const change of [{ account: "other" }, { session: 0 }, { session: 2 }, { desktop: false }, { elevated: true }, { homePresent: true }, { runnerId: 17968 }, { computer: "replica" }, { accountSid: "S-1-5-21-100-200-300-1002" }, { desktopOwnerSids: [] }, { desktopOwnerSids: "invalid" }, { desktopOwnerSids: undefined }]) {
    assert.throws(() => verifyWindowsSession({ ...session, ...change }, input, "host"), { message: "desktop-session" });
  }
  for (const name of ["runnerId", "computer", "session", "accountSid", "account"] as const) {
    assert.throws(() => parseWindowsReplicaInputs({ ...input, [name]: undefined }), new RegExp(`Windows replica ${name}`, "u"));
    assert.throws(() => verifyWindowsSession({ ...session, [name]: undefined }, input, "host"), { message: "desktop-session" });
  }
  for (const value of [null, {}, { ...input, answersFile: "relative" }, { ...input, cloudflareTokenFile: "relative" }, { ...input, account: "" }, { ...input, browserOrigin: "http://localhost" },
    ...[0, -1, 1.5, "24567"].flatMap(value => [{ ...input, runnerId: value }, { ...input, session: value }]),
    ...["", " "].map(value => ({ ...input, computer: value })), ...["", "invalid"].map(value => ({ ...input, accountSid: value }))]) {
    assert.throws(() => parseWindowsReplicaInputs(value));
  }
});

void test("Windows results label only the current attempt's observed edition", async context => {
  const folder = await mkdtemp(join(tmpdir(), "windows-edition-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  for (const [observation, edition] of [["17-2:3", "Windows Server"], ["17-2:11", "Windows 11"], ["17-1:3", "edition unavailable"], ["17-2:0xB", "edition unavailable"], ["17-2:011", "edition unavailable"], ["17-2:unknown", "edition unavailable"], ["", "edition unavailable"]]) {
    const directory = await mkdtemp(join(folder, "result-")), summary = join(directory, "summary"), result = join(directory, "result.json");
    const env = { GITHUB_RUN_ID: "17", GITHUB_RUN_ATTEMPT: "2", INSTALL_PLATFORM: "windows", INSTALL_WINDOWS_EDITION: observation,
      INSTALL_BUILD: "a".repeat(40), INSTALL_RECEIPT_DOWNLOAD: "success", GITHUB_OUTPUT: join(directory, "output"), GITHUB_STEP_SUMMARY: summary };
    await assert.rejects(promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../../ci/install-stage-result.mts", import.meta.url)), directory, result], { env }), { code: 1 });
    assert.equal((JSON.parse(await readFile(result, "utf8")) as { edition?: unknown }).edition, edition);
    assert.equal(await readFile(summary, "utf8"), `${edition === "edition unavailable" ? "Windows (edition unavailable)" : edition}: not tested (machine-ready)\n`);
  }
});
import { redactStageError } from "../support/install-download.mts";
import { attachBootstrapFailure, recordInstallStages, bootstrapEnvironment, installBootstrapArguments, clearStaleReplicaState, replicaRunDirectory, checkReplicaSocketPaths, clearReplicaState, journeyFailure, keepMachineCheck, oneComputerMachineCheck, reportBrowserCases, runBrowserCases, verifyExcludedSignIns, parseReplicaInputs, privateBootstrap, restoreBalancerSignIns, saveBalancerSignIns, EVIDENCE, missingEvidence, recordStage, writeRunEvidence } from "../support/install-macos.mts";
import { installErrorSummary } from "../support/install-macos-error-line.mts";

for (const scenario of [
  { name: "5xx then success", statuses: [503, 200], attempts: 2, pauses: [1_000] },
  { name: "5xx budget exhausted", statuses: [503, 500, 502, 503], attempts: 4, pauses: [1_000, 2_000, 4_000], error: "ACCESS_SCOPE_TOKENS_GET_503 (4 attempts)" },
  { name: "4xx fails immediately", statuses: [403], attempts: 1, pauses: [], error: "ACCESS_SCOPE_TOKENS_GET_403" },
  { name: "network then success", statuses: [0, 200], attempts: 2, pauses: [1_000] },
  { name: "broken 5xx body then success", statuses: [-1, 200], attempts: 2, pauses: [1_000] },
  { name: "network budget exhausted", statuses: [0, 0, 0, 0], attempts: 4, pauses: [1_000, 2_000, 4_000], error: "ACCESS_API_UNAVAILABLE (4 attempts)" },
  { name: "POST is not retried", statuses: [503], attempts: 1, pauses: [], method: "POST", error: "ACCESS_SCOPE_TOKENS_POST_503" },
  { name: "DELETE is not retried", statuses: [0], attempts: 1, pauses: [], method: "DELETE", error: "ACCESS_API_UNAVAILABLE" },
]) {
  void test(`Access API retry: ${scenario.name}`, async () => {
    let attempts = 0; const pauses: number[] = [];
    const api = new AccessApi("fixture-token", () => {
      const status = scenario.statuses[attempts++];
      assert.ok(status !== undefined, "request exceeded its budget");
      if (status === 0) throw new TypeError("private transport diagnostic");
      if (status === -1) return Promise.resolve(new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("broken body")); } }), { status: 503 }));
      return Promise.resolve(Response.json({ success: true, result: { id: "fixture" } }, { status }));
    }, milliseconds => { pauses.push(milliseconds); return Promise.resolve(); });
    const request = api.request(`/accounts/${"a".repeat(32)}/access/service_tokens`, scenario.method);
    if (scenario.error) await assert.rejects(request, error => {
      assert.ok(error instanceof Error); assert.equal(error.message, scenario.error);
      assert.equal(safeAccessError(error), scenario.error.replace(/ \([0-9]+ attempts\)$/u, "")); return true;
    });
    else assert.deepEqual(await request, { success: true, result: { id: "fixture" } });
    assert.equal(attempts, scenario.attempts); assert.deepEqual(pauses, scenario.pauses);
  });
}

void test("Access private reads refuse unsafe files and preserve reusable bytes", async context => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "access-private-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "reusable");
  await writeFile(path, "fake-service-secret", { mode: 0o600 });
  assert.equal((await privateAccessFile(path)).bytes.toString(), "fake-service-secret");
  await chmod(path, 0o644); await assert.rejects(privateAccessFile(path), /ACCESS_PRIVATE_FILE/u); await chmod(path, 0o600);
  await link(path, join(directory, "hardlink")); await assert.rejects(privateAccessFile(path), /ACCESS_PRIVATE_FILE/u); await rm(join(directory, "hardlink"));
  await symlink(path, join(directory, "symlink")); await assert.rejects(privateAccessFile(join(directory, "symlink")), /ACCESS_PRIVATE_FILE/u);
  await assert.rejects(privateAccessFile(join(directory, "missing")), /ACCESS_PRIVATE_FILE/u);
  await chmod(directory, 0o750); await assert.rejects(privateAccessFile(path), /ACCESS_PRIVATE_FILE/u);
  assert.equal((await privateAccessFile(path, false)).bytes.toString(), "fake-service-secret"); await chmod(directory, 0o700);
  await chmod(path, 0o400); assert.equal((await privateAccessFile(path, false)).bytes.toString(), "fake-service-secret"); await chmod(path, 0o600);
  assert.equal(await readFile(path, "utf8"), "fake-service-secret");
});

void test("Access ownership and policy recovery use independent remote identities", async context => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "access-api-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const accountId = "a".repeat(32), appId = "b".repeat(32), tokenId = "c".repeat(32), otpId = "d".repeat(32), policyId = "e".repeat(32);
  const zone = `${basename(directory).toLowerCase()}.localhost`, host = `browser.${zone}`;
  const record: AccessRecord = { run: "123-1", replica: "macos", accountId, tokenId, clientId: "fake-client", origin: `https://${host}`,
    hosts: [host, `uplink.${zone}`], credentialIdentity: "fake", policyName: "cairn-nightly-macos-123-1" };
  const app = { id: appId, name: `Cairn (${host})`, type: "self_hosted", domain: record.hosts[0], aud: "f".repeat(64), allowed_idps: ["f".repeat(32)], created_at: "2026-11-05T20:00:01.000Z" };
  const otp = { id: otpId, name: "email-otp", decision: "allow", include: [{ email: { email: "fixture@invalid" } }], exclude: [], require: [], precedence: 1 };
  const originalOtp = structuredClone(otp), path = join(directory, "intent.json");
  const remote = { apps: [{ ...app, id: "1".repeat(32), domain: `unrelated.${zone}`, name: "unrelated" }, { id: "3".repeat(32), name: "private network", type: "warp", destinations: [{ type: "private", hostname: "fixture" }] }, app], policies: [otp as Record<string, unknown>] }, writes: string[] = [];
  const accessFetcher: typeof fetch = (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : input), route = url.pathname.replace("/client/v4", ""), method = options.method ?? "GET";
    let result: unknown;
    if (route.endsWith(`/service_tokens/${tokenId}`)) result = { id: tokenId, client_id: record.clientId };
    else if (route.endsWith("/apps") && method === "GET") {
      const page = Number(url.searchParams.get("page"));
      return Promise.resolve(Response.json({ success: true, result: remote.apps.slice(page - 1, page), result_info: { page, total_pages: remote.apps.length, total_count: remote.apps.length } }));
    } else if (route.endsWith(`/apps/${appId}`) && method === "GET") {
      if (!remote.apps.some(current => current.id === appId)) return Promise.resolve(Response.json({ success: false }, { status: 404 })); result = app;
    } else if (route.endsWith("/policies") && method === "GET") return Promise.resolve(Response.json({ success: true, result: remote.policies, result_info: { page: 1, total_pages: 1, total_count: remote.policies.length } }));
    else if (route.endsWith("/policies") && method === "POST") { assert.ok(typeof options.body === "string"); result = { ...JSON.parse(options.body) as Record<string, unknown>, id: policyId }; remote.policies.push(result as Record<string, unknown>); writes.push("create policy"); }
    else if (route.endsWith(`/policies/${otpId}`)) result = { ...otp, updated_at: "independent metadata" };
    else if (route.endsWith(`/policies/${policyId}`) && method === "GET") result = remote.policies.find(policy => policy.id === policyId);
    else if (route.endsWith(`/policies/${policyId}`) && method === "DELETE") { remote.policies = remote.policies.filter(policy => policy.id !== policyId); writes.push("delete policy"); result = { id: policyId }; }
    else throw new Error("Unexpected external API route");
    return Promise.resolve(Response.json({ success: true, result }));
  };
  await writeAccessFile(path, record, false);
  const api = new AccessApi("fake-api-token", accessFetcher); let gap = true;
  const save = async (value: AccessRecord) => { if (value.policyId && gap) { gap = false; throw new Error("synthetic record gap"); } await writeAccessFile(path, value, true); };
  const run = new AccessRun(record, api, save), config = { sidecar: { allowedOrigins: [record.origin], access: { audienceTag: app.aud, teamDomain: ["fixture", "cloudflareaccess", "com"].join(".") } }, tunnel: { browserHostname: app.domain! } };
  await run.bind(config); await assert.rejects(run.attach(), /synthetic record gap/u); assert.equal(remote.policies.length, 2);
  const durable = JSON.parse((await privateAccessFile(path)).bytes.toString()) as AccessRecord; assert.equal(durable.policyId, undefined);
  const recovered = new AccessRun(durable, api, value => writeAccessFile(path, value, true)); await recovered.recover();
  assert.deepEqual(remote.policies, [originalOtp]); assert.deepEqual(writes, ["create policy", "delete policy"]);
  remote.apps.push({ ...app, id: "2".repeat(32), domain: `*.${zone}` });
  assert.equal((await accessCensus(api, record)).length, 2); await assert.rejects(recovered.recover(), /ACCESS_APP_OWNERSHIP/u);
  assert.deepEqual(writes, ["create policy", "delete policy"]); remote.apps.pop();
  const kept = [originalOtp, { ...otp, name: record.policyName, id: "4".repeat(32) },
    { ...otp, decision: "non_identity", name: "cairn-nightly-windows-123-1", id: "5".repeat(32) },
    { ...otp, decision: "non_identity", name: "cairn-nightly-macosx-123-1", id: "6".repeat(32) }];
  const stale = { ...otp, decision: "non_identity", name: "cairn-nightly-macos-earlier", id: policyId };
  remote.policies = [...kept, stale];
  remote.apps.push({ ...app, id: "2".repeat(32), domain: `*.${zone}` });
  await assert.rejects(removeStaleAccessPolicies(api, record), /ACCESS_APP_OWNERSHIP/u);
  assert.deepEqual(remote.policies, [...kept, stale]); remote.apps.pop();
  await removeStaleAccessPolicies(api, record);
  await removeStaleAccessPolicies(api, record);
  assert.deepEqual(remote.policies, kept);
  assert.deepEqual(writes, ["create policy", "delete policy", "delete policy"]);
});

void test("Access service headers stay on the exact allowed origin and never follow redirects", async () => {
  const host = `${randomUUID()}.localhost`, origin = `https://${host}`;
  assert.equal(exactAccessOrigin(origin, [origin], host), origin);
  for (const rejected of [`http://${host}`, `${origin}/`, `${origin}?query`, `https://user@${host}`, `https://other.${host}`]) assert.throws(() => exactAccessOrigin(rejected, [rejected], host), /ACCESS_ORIGIN/u);
  const requests: { url: string; options: { maxRedirects: number; headers?: Record<string, string> } }[] = [];
  let pauses = 0;
  const context = { cookies: () => Promise.resolve([]), request: { get: (url: string, options: { maxRedirects: number; headers?: Record<string, string> }) => {
    requests.push({ url, options }); const code = [403, 302, 404][requests.length - 1]; return Promise.resolve({ status: () => code, headers: () => ({}) });
  } } } as unknown as BrowserContext;
  await assert.rejects(bootstrapInstalledAccess(context, {} as Page, { origin, hosts: [host] } as AccessRecord,
    { replica: "macos", accountId: "fake", tokenId: "fake", clientId: "fake.access", clientSecret: "fake-secret" }, "fake-passphrase", () => { pauses += 1; return Promise.resolve(); }), (error: Error) => error.message === "ACCESS_COOKIE_STATUS_404");
  assert.equal(pauses, 1);
  assert.deepEqual(requests.map(request => [request.url, request.options.maxRedirects]), [[origin, 0], [origin, 0], [origin, 0]]);
  const service = { "CF-Access-Client-Id": "fake.access", "CF-Access-Client-Secret": "fake-secret" };
  assert.deepEqual(requests.map(request => request.options.headers), [undefined, service, service]);
  let cookieReads = 0;
  const issued = { name: "CF_Authorization", value: "fake-cookie", secure: true, httpOnly: true, domain: host, path: "/" };
  const issuing = { cookies: () => Promise.resolve(++cookieReads > 2 ? [issued] : []), request: { get: (_url: string, options: { headers?: Record<string, string> }) => Promise.resolve(options.headers
    ? { status: (): number => 200, url: (): string => origin, headersArray: () => [{ name: "Set-Cookie", value: "CF_Authorization=fake-cookie" }] } : { status: (): number => 403 }) } } as unknown as BrowserContext;
  const login = { goto: () => Promise.resolve({}), url: () => `https://${["fake-team", "cloudflareaccess", "com"].join(".")}/cdn-cgi/access/login` } as unknown as Page;
  await assert.rejects(bootstrapInstalledAccess(issuing, login, { origin, hosts: [host] } as AccessRecord,
    { replica: "macos", accountId: "fake", tokenId: "fake", clientId: "fake.access", clientSecret: "fake-secret" }, "fake-passphrase"), (error: Error) => error.message === "ACCESS_NAVIGATION_FAILED");
});

void test("a navigation failure in the Access check names the browser's error code and host and nothing secret", async () => {
  const host = `${randomUUID()}.localhost`, origin = `https://${host}`;
  let cookieReads = 0;
  const issued = { name: "CF_Authorization", value: "fake-cookie", secure: true, httpOnly: true, domain: host, path: "/" };
  const issuing = { cookies: () => Promise.resolve(++cookieReads > 2 ? [issued] : []), request: { get: (_url: string, options: { headers?: Record<string, string> }) => Promise.resolve(options.headers
    ? { status: (): number => 200, url: (): string => origin, headersArray: () => [{ name: "Set-Cookie", value: "CF_Authorization=fake-cookie" }] } : { status: (): number => 403 }) } } as unknown as BrowserContext;
  const unresolved = { goto: () => Promise.reject(new Error(`navigation: net::ERR_NAME_NOT_RESOLVED at ${origin}/?token=fake-secret\nCall log:\n  - navigating to "${origin}/?token=fake-secret"`)), url: () => "about:blank" } as unknown as Page;
  const failure: unknown = await bootstrapInstalledAccess(issuing, unresolved, { origin, hosts: [host] } as AccessRecord,
    { replica: "macos", accountId: "fake", tokenId: "fake", clientId: "fake.access", clientSecret: "fake-secret" }, "fake-passphrase").then(() => undefined, (error: unknown) => error);
  const line = accessBrowserFailureLine(failure);
  assert.equal(line, `Access browser failed: ACCESS_NAVIGATION_FAILED (Error net::ERR_NAME_NOT_RESOLVED host=${host})`);
  assert.doesNotMatch(line, /fake|token|https:/u);
});

void test("a failed installed CLI journey keeps its checked output in a private log and says its own words with JOURNEY_FAILED", async context => {
  const directory = await mkdtemp(join(tmpdir(), "journey-log-")), log = join(directory, "spawn", "journey-41-1.log");
  context.after(() => rm(directory, { recursive: true, force: true }));
  const failing = (text: string) => installedBrowserCommand(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(text)}); process.exitCode = 1`], directory, ["FAKE-SIDECAR-SENTINEL"]).then(() => new Error("journey passed"), (error: unknown) => journeyFailure(error, log, ["FAKE-SIDECAR-SENTINEL"]));
  assert.equal((await failing("lane stopped early\n")).message, "JOURNEY_FAILED; private output kept\nlane stopped early");
  assert.deepEqual([await readFile(log, "utf8"), (await lstat(log)).mode & 0o777], ["lane stopped early\n", 0o600]);
  await rm(log); assert.equal((await failing("FAKE-SIDECAR-SENTINEL")).message, "ACCESS_OUTPUT_REFUSED");
  await assert.rejects(readFile(log), { code: "ENOENT" });
});

void test("a journey that fails after the machine check keeps a log of its own, and its error says the journey's words", async context => {
  const directory = await mkdtemp(join(tmpdir(), "journey-after-check-")), spawnDirectory = join(directory, "spawn");
  context.after(() => rm(directory, { recursive: true, force: true }));
  context.mock.method(console, "log", () => undefined);
  const [check, journey] = [machineCheckLogName("41", "1"), journeyLogName("41", "1")].map(name => join(spawnDirectory, name));
  await keepMachineCheck("machine-check", { code: 0, output: "checked\n" }, check!);
  const failure = await journeyFailure(Object.assign(new AccessFailure("ACCESS_BROWSER_FAILED"), { privateOutput: "Error: lane not stopped\n" }), journey!, ["FAKE"]);
  assert.equal(failure.message, "JOURNEY_FAILED; private output kept\nError: lane not stopped");
  assert.deepEqual([await readFile(check!, "utf8"), await readFile(journey!, "utf8")], ["machine-check exit 0\nchecked\n\n", "Error: lane not stopped\n"]);
});

void test("a journey's words keep its last step and its errors, refusals included, and never a passphrase, a key or a sign-in", () => {
  const passphrase = "correct-horse-battery", key = ["gh", "p_", "a1B2".repeat(9)].join(""), session = `${["ey", "J"].join("")}hbGciOi.${"x".repeat(40)}`;
  const output = ["Running 2 tests", "INSTALLED step=command started", "INSTALLED step=plane shows the agent's session", `cloning with ${key}`,
    "  1) installed spawn: claude", '    \u001b[31mError: Installed lane stop failed: {"type":"error","code":"unauthorized","message":"Operator sign-in required"}\u001b[39m',
    `    opened http://127.0.0.1:8420/?token=${passphrase}`, `    with ${passphrase} and ${Buffer.from(passphrase).toString("base64url")}`, `    key ${key}`, `    ${session}`,
    "    password: short", `    ${FIXTURE_EMAIL}`, "      112 |   source line", "        at stopInstalledLane (/work/installed-spawn.test.mts:114:14)", "  2 failed"].join("\n");
  assert.deepEqual(journeyWords(output, [passphrase]).split("\n"), ["INSTALLED step=plane shows the agent's session",
    'Error: Installed lane stop failed: {"type":"error","code":"unauthorized","message":"Operator sign-in required"}',
    "opened http://127.0.0.1:8420", "with [redacted] and [redacted]", "[line withheld]", "[line withheld]", "[REDACTED credential line]", "[email removed]"]);
  assert.equal(journeyWords("", [passphrase]), "");
  assert.equal(journeyWords(Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n"), [passphrase]).split("\n")[0], "line 30");
  assert.equal(journeyWords(`Error: ${"long words ".repeat(400)}`, [passphrase]).length, 1_500);
});

void test("the installed browser failure line carries the page's send outcome through the safe-line filter", async context => {
  const texts = new Map([["[data-send-outcome-line]", ["Send not  started yet"]]]);
  const page = { url: () => "http://127.0.0.1/agents/one", locator: (selector: string) => ({ all: () => Promise.resolve(selector === "[data-agent-status]" ? [{ getAttribute: () => Promise.resolve("idle") }] : []), allTextContents: () => Promise.resolve(texts.get(selector) ?? []) }) } as unknown as Page;
  const record = `INSTALLED_BROWSER_FAILURE ${JSON.stringify({ kind: "claude", stage: "reply streamed", error: `locator.waitFor: browser has been closed; ${await spawnPageSnapshot(page, "agent reply")}` })}`;
  const printed = context.mock.method(console, "error", () => undefined);
  await assert.rejects(installedBrowserCommand(process.execPath, ["-e", `console.log(${JSON.stringify(record)}); process.exitCode = 1`], tmpdir(), ["synthetic-sign-in-token"], { ...process.env, CAIRN_INSTALLED_BROWSER: "1" }));
  assert.equal(String(printed.mock.calls[0]?.arguments[0]), "Installed browser claude failed at reply streamed: locator.waitFor: browser has been closed; pending wait: agent reply; path: /agents/one; status: idle; send: Send not started yet; alert: none");
});

void test("CAI-4514 a failed Claude browser case keeps its own error while the Codex case still reports its pass", async context => {
  const directory = await mkdtemp(join(tmpdir(), "browser-cases-")), summary = join(directory, "summary");
  context.after(() => rm(directory, { recursive: true, force: true }));
  const printed = context.mock.method(console, "error", () => undefined);
  const environment = { GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY, CAIRN_INSTALLED_AGENT: process.env.CAIRN_INSTALLED_AGENT };
  context.after(() => { for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.GITHUB_STEP_SUMMARY = summary; delete process.env.CAIRN_INSTALLED_AGENT;
  const lines = [`INSTALLED_BROWSER_FAILURE ${JSON.stringify({ kind: "claude", stage: "reply streamed", error: "expect(received).toBe(expected)" })}`,
    "INSTALLED browser=codex running=observed reply=observed stopped=confirmed", "BROWSER_PANE_READ_FAILED panes-browser-claude.log"];
  const failure = await installedBrowserCommand(process.execPath, ["-e", `console.log(${JSON.stringify(lines.join("\n"))}); process.exitCode = 1`], directory, ["synthetic-sign-in-token"], { ...process.env, CAIRN_INSTALLED_BROWSER: "1" })
    .then(() => assert.fail("journey passed"), (error: unknown) => error as Error & { privateOutput?: string });
  await assert.rejects(reportBrowserCases(failure.privateOutput ?? "", failure), error => error === failure);
  assert.deepEqual(printed.mock.calls.map(call => String(call.arguments[0])), ["Installed browser claude failed at reply streamed: expect(received).toBe(expected)", lines[2]]);
  await assert.rejects(reportBrowserCases(lines[1]!, undefined), { message: "Installed browser journey did not pass: claude no result" });
  assert.equal(await readFile(summary, "utf8"), "Installed browser claude: failed at reply streamed\nInstalled browser codex: passed\nInstalled browser claude: no result\nInstalled browser codex: passed\n");
  assert.deepEqual([...browserCaseResults(browserFailureLine("installed browser: start a codex lane and read its fresh reply @smoke", "test", new Error("fixture setup failed")), ["claude", "codex"])], [["claude", "no result"], ["codex", "failed at test"]]);
});

void test("CAI-4514 a swap check that fails after a failed browser run keeps both agent lines and the browser error, and a missing summary keeps the browser error", async context => {
  const directory = await mkdtemp(join(tmpdir(), "browser-swap-")), summary = join(directory, "summary");
  const environment = { GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY, CAIRN_INSTALLED_AGENT: process.env.CAIRN_INSTALLED_AGENT };
  context.after(async () => { await rm(directory, { recursive: true, force: true }); for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.GITHUB_STEP_SUMMARY = summary; delete process.env.CAIRN_INSTALLED_AGENT;
  const browser = Object.assign(new Error("browser run failed"), { privateOutput: `${browserFailureLine("installed browser: start a claude lane", "spawn form", new Error("refused"))}\nINSTALLED browser=codex running=observed reply=observed stopped=confirmed\n` });
  // Like the swap, a body failure is rethrown, and the post-checks run only after a body that returned.
  const swapThenDrift = <Value,>(work: (command: () => Promise<string>) => Promise<Value>) => work(() => Promise.reject(browser)).then(() => { throw new Error("Sidecar swap failed: config drift"); });
  await assert.rejects(runBrowserCases(swapThenDrift), error => error === browser);
  assert.equal(await readFile(summary, "utf8"), "Installed browser claude: failed at spawn form\nInstalled browser codex: passed\n");
  delete process.env.GITHUB_STEP_SUMMARY;
  await assert.rejects(runBrowserCases(swapThenDrift), error => error === browser);
});

void test("the installed browser failure line names the machine's refusal from the send line's title", async () => {
  const sendLine = { getAttribute: (name: string) => Promise.resolve(name === "title" ? "Remote agent.prompt settled as refused for machine node-a: budget-expired" : null) };
  const page = { url: () => "http://127.0.0.1/agents/one", locator: (selector: string) => ({ all: () => Promise.resolve(selector === "[data-send-outcome-line]" ? [sendLine] : []), allTextContents: () => Promise.resolve(selector === "[data-send-outcome-line]" ? ["Send failed"] : []) }) } as unknown as Page;
  assert.match(await spawnPageSnapshot(page, "agent reply"), /; send: Send failed \(Remote agent\.prompt settled as refused for machine node-a: budget-expired\); alert: none$/u);
});

void test("CAI-3918 a failed machine check fails its stage and keeps its output and saved check file in the private log only", async context => {
  const directory = await mkdtemp(join(tmpdir(), "machine-check-")), log = join(directory, "spawn", "journey-41-1.log"), saved = join(directory, "check.json");
  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(saved, '{"output":"pane text"}');
  const output = `{"ok":false}\nhost codex start: Codex is not signed in on host; run codex login\nCheck output: ${saved}\n`;
  const printed = context.mock.method(console, "log", () => undefined);
  await assert.rejects(keepMachineCheck("machine-check", { code: 1, output }, log), { message: `machine-check exited 1; private output: ${log}` });
  assert.deepEqual([printed.mock.calls.map(call => String(call.arguments[0])), await readFile(log, "utf8")],
    [["host codex start: Codex is not signed in on host; run codex login", `Check output: ${saved}`], `machine-check exit 1\n${output}\n{"output":"pane text"}`]);
  await keepMachineCheck("machine-check-reinstall", { code: 0, output: `{"ok":true}\nCheck output: ${saved}\n` }, log);
});

async function autoDefaultFixture(context: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "auto-default-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  context.mock.method(console, "log", () => undefined);
  await mkdir(join(home, ".claude"));
  await writeFile(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, before: "kept" }));
  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "default" } }));
  const saved = join(home, "check.json"), log = join(home, "private.log");
  const failure = { machine: "host", kind: "claude", stage: "brief", reason: "A person-only question", fault: "outside", code: "claude-auto-default" };
  const report = { verification: { plane: { version: 1, ok: false, machines: [{ nodeId: "host", kinds: ["claude"] }],
    results: [{ ...failure, ok: false, cleanup: "gone", evidence: [] }], failure } } };
  return { home, saved, log, report };
}

void test("CAI-8262 named question retries after preserving Claude state", async context => {
  const { home, saved, log, report } = await autoDefaultFixture(context);
  const previousProduct = process.env.CAIRN_PRODUCT_BROWSER_FAILURE, previousAgent = process.env.CAIRN_INSTALLED_AGENT;
  process.env.CAIRN_PRODUCT_BROWSER_FAILURE = "off"; process.env.CAIRN_INSTALLED_AGENT = "claude";
  context.after(() => {
    if (previousProduct === undefined) delete process.env.CAIRN_PRODUCT_BROWSER_FAILURE; else process.env.CAIRN_PRODUCT_BROWSER_FAILURE = previousProduct;
    if (previousAgent === undefined) delete process.env.CAIRN_INSTALLED_AGENT; else process.env.CAIRN_INSTALLED_AGENT = previousAgent;
  });
  let calls = 0;
  const outcome = await oneComputerMachineCheck("machine-check", log, home, true, "claude", async () => {
    calls += 1;
    if (calls === 1) {
      assert.equal((JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as { hasSeenAutoDefaultNudge?: unknown }).hasSeenAutoDefaultNudge, undefined);
      await writeFile(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, after: "kept" }));
      await writeFile(saved, JSON.stringify(report));
      return { code: 1, output: `Check output: ${saved}\n` };
    }
    assert.deepEqual(JSON.parse(await readFile(join(home, ".claude.json"), "utf8")), { hasCompletedOnboarding: true, after: "kept", hasSeenAutoDefaultNudge: true });
    const plane = { version: 1, ok: true, machines: [{ nodeId: "host", kinds: ["claude"] }],
      results: [{ machine: "host", kind: "claude", ok: true, stage: "gone", cleanup: "gone", evidence: [{}] }] };
    await writeFile(saved, JSON.stringify({ verification: { plane } }));
    return { code: 0, output: `Check output: ${saved}\n` };
  });
  assert.equal(outcome, "asked and named");
  assert.equal(calls, 2);
  assert.match(await readFile(log, "utf8"), /machine-check exit 1[\s\S]*machine-check exit 0/u);
});

void test("CAI-8262 a passing first check says not asked", async context => {
  const { home, log } = await autoDefaultFixture(context);
  let calls = 0;
  assert.equal(await oneComputerMachineCheck("machine-check", log, home, true, "claude", () => { calls += 1; return Promise.resolve({ code: 0, output: "ok" }); }), "not asked");
  assert.equal(calls, 1);
  assert.equal((JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as { hasSeenAutoDefaultNudge?: unknown }).hasSeenAutoDefaultNudge, undefined);
});

void test("CAI-8262 another failure or unconfirmed cleanup never retries", async context => {
  const { home, saved, log, report } = await autoDefaultFixture(context);
  for (const scenario of ["other", "cleanup"] as const) {
    const current = structuredClone(report);
    if (scenario === "other") {
      current.verification.plane.failure.code = "folder-trust";
      current.verification.plane.results[0]!.code = "folder-trust";
    }
    else current.verification.plane.results[0]!.cleanup = "unconfirmed";
    await writeFile(saved, JSON.stringify(current));
    let calls = 0;
    await assert.rejects(oneComputerMachineCheck("machine-check", log, home, true, "claude", () => { calls += 1; return Promise.resolve({ code: 1, output: `Check output: ${saved}\n` }); }), /machine-check exited 1/u);
    assert.equal(calls, 1);
    assert.equal((JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as { hasSeenAutoDefaultNudge?: unknown }).hasSeenAutoDefaultNudge, undefined);
  }
});

void test("CAI-8262 the question on the second check fails machine-check", async context => {
  const { home, saved, log, report } = await autoDefaultFixture(context);
  await writeFile(saved, JSON.stringify(report));
  for (const settings of ["valid", "missing"] as const) {
    await writeFile(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
    if (settings === "missing") await rm(join(home, ".claude", "settings.json"));
    let calls = 0;
    await assert.rejects(oneComputerMachineCheck("machine-check", log, home, true, "claude", () => { calls += 1; return Promise.resolve({ code: 1, output: `Check output: ${saved}\n` }); }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /machine-check exited 1/u);
      assert.match(error.message, /machine-check: question asked and named, retry failed/u);
      return true;
    }, settings);
    assert.equal(calls, 2);
  }
});

void test("CAI-8262 only the Claude Mac guest machine check retries", async context => {
  const { home, saved, log, report } = await autoDefaultFixture(context);
  await writeFile(saved, JSON.stringify(report));
  for (const [stage, guest, account] of [["machine-check-reinstall", true, "claude"], ["machine-check", false, "claude"], ["machine-check", true, "codex"], ["machine-check", true, undefined]] as const) {
    let calls = 0;
    await assert.rejects(oneComputerMachineCheck(stage, log, home, guest, account, () => { calls += 1; return Promise.resolve({ code: 1, output: `Check output: ${saved}\n` }); }), new RegExp(`${stage} exited 1`, "u"));
    assert.equal(calls, 1);
  }
  assert.equal((JSON.parse(await readFile(join(home, ".claude.json"), "utf8")) as { hasSeenAutoDefaultNudge?: unknown }).hasSeenAutoDefaultNudge, undefined);
});

void test("CAI-8262 missing or non-object Claude state fails machine-check", async context => {
  const { home, saved, log, report } = await autoDefaultFixture(context);
  await writeFile(saved, JSON.stringify(report));
  for (const content of [undefined, "[]", "null", "{"] as const) {
    const path = join(home, ".claude.json");
    if (content === undefined) await rm(path); else await writeFile(path, content);
    let calls = 0;
    await assert.rejects(oneComputerMachineCheck("machine-check", log, home, true, "claude", () => { calls += 1; return Promise.resolve({ code: 1, output: `Check output: ${saved}\n` }); }), /machine-check: .*Claude state/u);
    assert.equal(calls, 1);
  }
});

void test("CAI-8262 a changed permission mode fails after the second check", async context => {
  const { home, saved, log, report } = await autoDefaultFixture(context);
  await writeFile(saved, JSON.stringify(report));
  let calls = 0;
  await assert.rejects(oneComputerMachineCheck("machine-check", log, home, true, "claude", async () => {
    calls += 1;
    if (calls === 1) return { code: 1, output: `Check output: ${saved}\n` };
    await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "auto" } }));
    return { code: 0, output: "ok" };
  }), /machine-check: Claude permission mode is not Manual/u);
  assert.equal(calls, 2);
});

void test("Access publication refuses split child sentinels on success and failure and writes only safe results", async context => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "access-output-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "output.mts"), summary = join(directory, "summary"), sentinel = "FAKE-ACCESS-SENTINEL";
  await writeFile(script, "process.stdout.write('FAKE-'); setImmediate(() => { process.stderr.write('ACCESS-SENTINEL'); process.exitCode=Number(process.argv[2]); });");
  for (const code of [0, 7]) {
    await assert.rejects(installedBrowserCommand(process.execPath, [script, String(code)], directory, [sentinel]), /ACCESS_OUTPUT_REFUSED/u);
    await publishAccessResult({ stage: "browser", status: "failure" }, [sentinel], bytes => appendFile(summary, bytes));
  }
  assert.deepEqual(["Error: ACCESS_COOKIE_SCOPE\n", "Error: ACCESS_INVENTED_CODE\n"].map(browserFailure), ["ACCESS_COOKIE_SCOPE", "ACCESS_BROWSER_FAILED"]);
  assert.deepEqual(browserEnvironment({ CAIRN_REPLICA_ACCESS_RECORD: "/fake/record.json", DEBUG: "pw:api", PATH: "/fake" }), { PATH: "/fake" });
  await publishAccessResult({ stage: "browser", status: "success" }, [sentinel], bytes => appendFile(summary, bytes));
  await assert.rejects(publishAccessResult({ stage: "browser", status: "success", private: sentinel } as { stage: "browser"; status: "success" }, [], bytes => appendFile(summary, bytes)), /ACCESS_OUTPUT_REFUSED/u);
  assert.equal(await readFile(summary, "utf8"), "ACCESS browser=failure\nACCESS browser=failure\nACCESS browser=success\n");
  assert.equal(safeAccessError(new Error(sentinel)), "ACCESS_FAILED");
});

void test("replica inputs require local paths and a supported agent", () => {
  const input = { answersFile: join(tmpdir(), "answers.json"), spawnDirectory: tmpdir(), agent: "claude" };
  assert.deepEqual(parseReplicaInputs(input), input);
  for (const value of [null, [], {}, { ...input, answersFile: "relative" }, { ...input, spawnDirectory: "relative" }, { ...input, agent: "other" }]) assert.throws(() => parseReplicaInputs(value));
});

void test("Windows balancer backup needs Docker only when a gateway is selected", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-windows-balancers-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const answersFile = join(directory, "answers.json"), commands: string[][] = [];
  const run = (program: string, args: string[]): Promise<string> => { commands.push([program, ...args]); return Promise.reject(new Error("Docker unavailable")); };
  await writeFile(answersFile, JSON.stringify({ answers: { gatewayKinds: [] } }));
  const archives = await saveWindowsBalancerSignIns(answersFile, directory, run);
  assert.deepEqual(archives, []);
  await restoreBalancerSignIns(directory, archives, run, true);
  assert.deepEqual(commands, []);
  await writeFile(answersFile, JSON.stringify({ answers: { gatewayKinds: ["claude"] } }));
  await assert.rejects(saveWindowsBalancerSignIns(answersFile, directory, run), /Docker unavailable/u);
  assert.deepEqual(commands, [["docker", "volume", "ls", "--format", "{{.Name}}"]]);
});

void test("absent balancer volumes save no sign-ins and change nothing", async () => {
  const commands: string[][] = [];
  const archives = await saveBalancerSignIns(tmpdir(), (program, args) => { assert.equal(program, "docker"); assert.deepEqual(args, ["volume", "ls", "--format", "{{.Name}}"]); commands.push(args); return Promise.resolve("unrelated-data\n"); });
  assert.deepEqual(archives, []);
  assert.deepEqual(commands, [["volume", "ls", "--format", "{{.Name}}"]]);
});

void test("balancer archives contain exactly three files and restore with readback", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-balancers-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const restored = new Set<string>();
  let populated = false, generation = "original";
  const run = async (program: string, args: string[]): Promise<string> => {
    assert.equal(program, "docker");
    if (args[0] === "volume" && args[1] === "ls") return "teamclaude-data\ncodex-lb-data\n";
    if (args.includes("-A")) return populated ? "refreshed-token" : "";
    const archive = args.find(argument => argument.startsWith("/backup/"));
    if (archive !== undefined) {
      const name = archive.slice("/backup/".length);
      const volume = name.startsWith("teamclaude") ? "teamclaude-data" : "codex-lb-data";
      if (args.includes("-tf")) return volume === "teamclaude-data" ? "teamclaude.json\n" : "store.db\nencryption.key\n";
      if (args.includes("-xf")) restored.add(volume);
      if (args.includes("-cf")) await writeFile(join(directory, name), `archive:${volume}:${generation}`);
    }
    return "";
  };
  const archives = await saveBalancerSignIns(directory, run);
  assert.deepEqual(archives.map(({ volume, files }) => ({ volume, files })), [
    { volume: "teamclaude-data", files: ["teamclaude.json"] }, { volume: "codex-lb-data", files: ["store.db", "encryption.key"] },
  ]);
  await restoreBalancerSignIns(directory, archives, run);
  assert.deepEqual([...restored].sort(), ["codex-lb-data", "teamclaude-data"]);
  assert.equal((await readFile(join(directory, "teamclaude-data.tar"), "utf8")), "archive:teamclaude-data:original");
  populated = true;
  restored.clear();
  await restoreBalancerSignIns(directory, archives, run, true);
  assert.deepEqual([...restored], []);
  populated = false;
  generation = "refreshed";
  const refreshed = await saveBalancerSignIns(directory, run);
  await restoreBalancerSignIns(directory, refreshed, run, true);
  assert.equal(await readFile(join(directory, "teamclaude-data.tar"), "utf8"), "archive:teamclaude-data:refreshed");
  assert.notEqual(refreshed[0]!.sha256, archives[0]!.sha256);
  await writeFile(join(directory, "teamclaude-data.tar"), "damaged archive");
  await assert.rejects(restoreBalancerSignIns(directory, archives, run), /archive changed/u);
});

void test("bootstrap output stays in a private runner file through cleanup", async context => {
  const home = await mkdtemp(join(tmpdir(), "cairn-private-bootstrap-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, ".local/state/cairn-nightly-macos");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const summary = join(home, "summary.md");
  const script = join(home, "synthetic-installer.mts");
  await writeFile(script, 'console.log("synthetic stdout"); console.error("synthetic stderr"); console.log("[timing] 2026-11-08T21:00:00.000Z exit=0 ms=1500 gh auth\\n[timing] 2026-11-08T21:00:01.000Z exit=0 ms=900 setup tool-gh"); process.exitCode = 7;');
  const messages: unknown[][] = [];
  context.mock.method(console, "log", (...args: unknown[]) => { messages.push(args); });
  let failure = "";
  try { await privateBootstrap(process.execPath, [script], directory, home, summary); }
  catch (error) { failure = (error as Error).message; }
  const logs = (await readdir(directory)).filter(name => name.startsWith("bootstrap-") && name.endsWith(".log"));
  assert.equal(logs.length, 1);
  const path = join(directory, logs[0]!);
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.equal((await lstat(directory)).mode & 0o777, 0o700);
  assert.equal(await readFile(path, "utf8"), "synthetic stdout\nsynthetic stderr\n[timing] 2026-11-08T21:00:00.000Z exit=0 ms=1500 gh auth\n[timing] 2026-11-08T21:00:01.000Z exit=0 ms=900 setup tool-gh\n");
  assert.match(failure, /exit code: 7/u);
  const table = await readFile(summary, "utf8");
  assert.match(table, /\| gh auth \| 0 \| 1\.5 \| 2026-11-08T21:00:00\.000Z \|\n/u);
  assert.match(table, /\| harness before bootstrap \| 0 \| \d+\.\d \| \S+Z \|\n/u);
  assert.match(table, /\| Total of 2 rows \| \| \d+\.\d \| \|\n[^]*\| Setup step \|[^]*\| setup tool-gh \| 0 \| 0\.9 \| 2026-11-08T21:00:01\.000Z \|\n\| Total of 1 setup steps \| \| 0\.9 \| \|/u);
  for (const text of [JSON.stringify(messages), failure, await readFile(summary, "utf8")]) {
    assert.ok(text.includes(path));
    assert.doesNotMatch(text, /synthetic stdout|synthetic stderr/u);
  }
  await writeFile(join(directory, "state.json"), "synthetic state");
  await clearReplicaState(directory, []);
  assert.deepEqual(await readdir(directory), logs);
});

void test("Windows bootstrap refuses a lost Mac hold or expired release before spawning", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-pair-spawn-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md"), started = join(directory, "started"), launched = join(directory, "launched");
  const installer = 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], "started"); fs.readFileSync(process.argv[2]);';
  let now = 100;
  context.mock.method(Date, "now", () => now);
  for (const mode of ["lost hold", "expired during write", "expired during hold read", "unpaired missing executable", "held"]) {
    now = 100;
    const unpaired = mode === "unpaired missing executable";
    const program = unpaired ? join(directory, "absent-shell") : process.execPath, args = ["-e", installer, launched, started];
    const readHold: typeof import("../support/install-pair.mts").readPairStep = (job, step) => {
      assert.deepEqual([job, step], [PAIR_JOBS.member, PAIR_STEPS.memberHeld]);
      if (mode === "expired during hold read") now = 110;
      return Promise.resolve(mode === "lost hold" && existsSync(started) ? "refused" : "ready");
    };
    let cleared = false;
    const marker = {
      write: async () => { await writeFile(started, mode); if (mode === "expired during write") now = 110; },
      clear: async () => { assert.equal(await readFile(started, "utf8"), mode); await rm(started); cleared = true; },
    };
    const install = launchWindowsBootstrap(unpaired ? undefined : { deadline: 110, readHold }, program, args, directory, directory, summary, { marker });
    if (mode === "held") await install;
    else await assert.rejects(install, mode === "lost hold" ? /lost the paired hold/u : unpaired
      ? (error: Error) => error.message === "Installer did not start" && (error.cause as NodeJS.ErrnoException)?.code === "ENOENT"
      : /release deadline passed/u, mode);
    assert.deepEqual([existsSync(started), existsSync(launched), cleared], [mode === "held", mode === "held", mode !== "held"], mode);
  }
});

void test("unreadable paired readiness fails before exporting a refusal", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-pair-readiness-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output"), summary = join(directory, "summary");
  await writeFile(output, "");
  const driver = fileURLToPath(new URL("../support/install-windows.mts", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [driver, "pair-decision"], {
    env: { ...process.env, CAIRN_PAIR_STARTED: "invalid", CAIRN_HOST_READY: "true", CAIRN_PAIR_CONTROL: "none", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    windowsHide: true,
  }), /Invalid paired install start time/u);
  assert.equal(await readFile(output, "utf8"), "");
  let now = 99;
  await assert.rejects(waitForPairStep(PAIR_JOBS.member, PAIR_STEPS.memberReady, 100, {
    now: () => now,
    read: () => { now = 100; return Promise.resolve("ready"); },
  }), /evidence arrived after the deadline/u);
});

void test("unattended setup fails every exit 3 stop and accepts exit 0", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-marker-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "install.mts"), summary = join(directory, "summary.md");
  await writeFile(script, "console.log('private output'); console.log(process.argv[2]); process.exitCode=Number(process.argv[3]);");
  const messages: unknown[][] = [];
  context.mock.method(console, "log", (...args: unknown[]) => { messages.push(args); });
  const invoke = (message: string, code = 3) => privateBootstrap(process.execPath, [script, message, String(code)], directory, directory, summary);
  for (const message of ["host-stage-publication-marker: Promote Setup check 2026-11-02-d3fa85ab-336d-4add-9948-77408642187e in Corpus Inbox.", "setup-gateway: Sign in to the model gateway in a terminal.", "", "not a step"]) await assert.rejects(invoke(message), /exit code: 3;/u);
  await assert.rejects(invoke("setup-gateway: Sign in to the model gateway in a terminal."), /Sign in to the model gateway/u);
  await assert.rejects(invoke("not a step", 2), /exit code: 2/u);
  assert.ok((await invoke("setup-final-check: Checked", 0)).includes("Checked"));
  assert.doesNotMatch(JSON.stringify(messages), /private output/u);
});

void test("excluded sign-in files must survive uninstall verification", () => {
  const saved = { files: { ".cloudflared/cert.pem": "original" }, jobs: [], keys: [] };
  verifyExcludedSignIns(saved, { ...saved, files: { ".cloudflared/cert.pem": "refreshed" } });
  verifyExcludedSignIns({ ...saved, keys: ["Claude Code-credentials:old"] }, { ...saved, keys: ["Claude Code-credentials:new"] });
  assert.throws(() => verifyExcludedSignIns({ ...saved, keys: ["Claude Code-credentials:hash"] }, saved), /Missing excluded keychain sign-in/u);
  assert.throws(() => verifyExcludedSignIns(saved, { ...saved, files: {} }), /Missing excluded sign-in file: \.cloudflared\/cert\.pem/u);
});

void test("stage errors preserve leftover paths and redact only the known sidecar token", () => {
  const message = "Uninstall inventory differs: Added files: .local/state/cairn-nightly-macos/r41966768778-1/config/cairn/config.json token=known-value";
  assert.equal(redactStageError(message, "known-value"), message.replace("known-value", "[REDACTED]"));
  assert.equal(redactStageError("Infrastructure skip: missing NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE"), "Infrastructure skip: missing NIGHTLY_M1_CLOUDFLARE_TOKEN_FILE");
});

void test("replica socket preflight rejects the long M1 run path before install", () => {
  const accountHome = "/replica/runner01", run = "42070529776-1";
  const previous = join(accountHome, ".local/state/cairn-nightly-macos/runs", `nightly-${run}`);
  assert.throws(() => checkReplicaSocketPaths(previous), /socket path.*104.*shorter/iu);
  const directory = replicaRunDirectory(accountHome, run);
  assert.equal(directory, join(accountHome, ".local/state/cairn-nightly-macos", `r${BigInt("42070529776").toString(36)}-1`));
  assert.doesNotThrow(() => checkReplicaSocketPaths(directory));
  assert.throws(() => checkReplicaSocketPaths(directory + "x"), /104/iu);
});

void test("Windows installed lifecycle invokes Playwright and requires both installed lane confirmations", async context => {
  const directory = await mkdtemp(join(tmpdir(), "windows-installed-lifecycle-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "checkout"), spawnDirectory = join(directory, "lanes"), nodeId = "windows-replica";
  const confirmation = (kind: string) => `INSTALLED journey=installed-spawn node=${nodeId} agent=${kind} brief=submitted stopped=confirmed`;
  let calls = 0;
  await runWindowsInstalledJourney(nodeId, spawnDirectory, workspace, (program, args, env, ceiling) => {
    calls += 1;
    assert.equal(ceiling, WINDOWS_INSTALL_CEILING_MS);
    assert.equal(program, process.execPath);
    assert.deepEqual(args, [join(workspace, "packages/journeys/node_modules/@playwright/test/cli.js"), "test", "--config", join(workspace, "packages/journeys/playwright.config.ts"), "--workers=1"]);
    assert.equal(env?.CAIRN_REPLICA_NODE, nodeId);
    assert.equal(env?.CAIRN_REPLICA_SPAWN_DIRECTORY, spawnDirectory);
    assert.equal(env?.CAIRN_INSTALLED_JOURNEY, "1");
    return Promise.resolve([confirmation("claude"), confirmation("codex")].join("\n"));
  });
  assert.equal(calls, 1);
  for (const output of ["", confirmation("claude"), confirmation("codex"), confirmation("claude").replace(nodeId, "other-node")]) {
    await assert.rejects(runWindowsInstalledJourney(nodeId, spawnDirectory, workspace, () => Promise.resolve(output)), /did not confirm/u);
  }
  process.env.CAIRN_INSTALLED_AGENT = "claude";
  context.after(() => { delete process.env.CAIRN_INSTALLED_AGENT; });
  await runWindowsInstalledJourney(nodeId, spawnDirectory, workspace, () => Promise.resolve(confirmation("claude")));
  await assert.rejects(runWindowsInstalledJourney(nodeId, spawnDirectory, workspace, () => Promise.resolve(confirmation("codex"))), /did not confirm the claude lane/u);
  delete process.env.CAIRN_INSTALLED_AGENT;
  const settings = join(directory, "config.json");
  await assert.rejects(runWindowsInstalledJourney(nodeId, spawnDirectory, workspace, () => Promise.reject(Object.assign(new Error("CLI process failed"), { privateOutput: "private journey diagnostic" })), settings), /private output: .*\nIts words are withheld: settings unreadable \(ENOENT\)$/u);
  const logs = await readdir(spawnDirectory);
  assert.ok((await Promise.all(logs.map(name => readFile(join(spawnDirectory, name), "utf8")))).includes("private journey diagnostic"));
  const cli = join(workspace, "packages/journeys/node_modules/@playwright/test/cli.js");
  await mkdir(dirname(cli), { recursive: true });
  await writeFile(cli, 'process.stderr.write("real child failure diagnostic"); process.exitCode = 1;');
  await writeFile(settings, JSON.stringify({ sidecar: { authToken: "child" } }));
  await assert.rejects(runWindowsInstalledJourney(nodeId, spawnDirectory, workspace, undefined, settings), /private output: .*\nreal \[redacted\] failure diagnostic$/u);
  assert.ok((await Promise.all((await readdir(spawnDirectory)).map(name => readFile(join(spawnDirectory, name), "utf8")))).includes("real child failure diagnostic"));
});

void test("Windows proof refuses occupied inventory and unconfirmed or failed uninstall", () => {
  assert.equal(WINDOWS_UNINSTALL_CEILING_MS, 900_000);
  requireCleanWindowsInventory([]);
  assert.throws(() => requireCleanWindowsInventory(["Cairn task still registered: \\cairn-connector"]), /Infrastructure skip:.*[\s\S]*cairn-connector/u);
  for (const result of [{ code: 1, output: "Cairn uninstall completed." }, { code: 0, output: "" }]) assert.throws(() => requireWindowsUninstallConfirmation(result), /did not confirm/u);
  requireWindowsUninstallConfirmation({ code: 0, output: "Cairn uninstall completed.\n" });
  assert.equal(windowsRunCompleted({ verify: "success", restore: "success", uninstall: "failure" }), false);
  assert.equal(windowsRunCompleted({ verify: "success", restore: "success", uninstall: "success" }), true);
});

void test("uninstall evidence keeps a failed exit and its output, withholds a secret and names an uncaptured exit", async (context: TestContext) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-uninstall-evidence-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const secret = "uninstall-sentinel-value", log = join(folder, "uninstall.log"), collect = (state: Parameters<typeof collectUninstallEvidence>[0], name: string) => collectUninstallEvidence(state, true, join(folder, `${name}-staging`), join(folder, name), [secret], name);
  const commands = join(folder, "commands.jsonl"), output = `connector refused to stop\nCommand log: ${commands}\n`;
  await writeFile(commands, '{"tool":"schtasks","limit":{},"exitCode":1}\n');
  await writeFile(log, output);
  const failed = { run: "7-2", started: true, outcomes: { "product-uninstall": "failure" }, uninstallCode: 1, uninstallLog: log };
  assert.deepEqual(await collect(failed, "kept"), { problems: [], line: "Product uninstall exit: 1; evidence artifact kept: collection-errors.txt, step-times.md, uninstall-commands.jsonl, uninstall-output.log, uninstall-result.json" });
  assert.equal((JSON.parse(await readFile(join(folder, "kept", "uninstall-result.json"), "utf8")) as { productExit: unknown }).productExit, 1);
  assert.equal(await readFile(join(folder, "kept", "uninstall-output.log"), "utf8"), output);
  assert.equal(await readFile(join(folder, "kept", "uninstall-commands.jsonl"), "utf8"), await readFile(commands, "utf8"));
  // The temp folder is not canonical on macOS, so a read that skipped canonicalizing the profile would be unexpected-file.
  const capture = join(folder, "capture.jsonl"), live = join(folder, "profile", ".local", "state", "cairn", "logs", "sidecar.log");
  // A withheld file is never written, so the read fails if the export leaks the secret.
  const published = (name: string) => collectUninstallEvidence(failed, true, join(folder, `${name}-staging`), join(folder, name), [secret], name, capture)
    .then(() => readFile(join(folder, name, "sidecar-revoke.jsonl"), "utf8"));
  const captured = async (state: { started: boolean } | undefined, member: string | undefined) => {
    await captureRevokeEvidence(state, join(folder, "profile"), member, capture);
    return JSON.parse((await published(`capture-${randomUUID()}`)).split("\n")[0]!) as unknown;
  };
  assert.deepEqual(JSON.parse(await published("not-captured")), { scan: "unavailable", reason: "not-captured" });
  assert.deepEqual(await captured({ started: true }, "nightly-member"), { scan: "unavailable", reason: "missing" });
  await mkdir(dirname(live), { recursive: true });
  await writeFile(live, "");
  assert.deepEqual(await captured({ started: true }, "nightly-member"), { scan: "unavailable", reason: "empty-file" });
  await writeFile(live, `${JSON.stringify({ action: "self-revoke", nodeId: "nightly-member", legId: "deadbeef", sent: false, requestId: "fake-request",
    outcome: "committed", generation: 3, elapsedMs: 32_412, budgetMs: 30_000, queuedMs: 4, commitElapsedMs: 32_410, receiptStored: false, secret })}\n`);
  assert.deepEqual(await captured(undefined, "nightly-member"), { scan: "unavailable", reason: "no-current-attempt" });
  assert.deepEqual(await captured({ started: true }, undefined), { scan: "unavailable", reason: "member-unset" });
  await captureRevokeEvidence({ started: true }, join(folder, "profile"), "nightly-member", capture);
  assert.deepEqual(JSON.parse((await published("timed-revoke")).split("\n")[1]!), { line: 1, action: "self-revoke", leg: 1, sent: false, elapsedMs: 32_412,
    budgetMs: 30_000, queuedMs: 4, commitElapsedMs: 32_410, receiptStored: false, outcome: "committed", generation: 3 });
  const build = "a".repeat(40);
  const env = { CAIRN_PRODUCT_PAIR: "windows-host", CAIRN_PAIR_APPROVAL: "success", GITHUB_OUTPUT: join(folder, "output"),
    GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1", CAIRN_INSTALL_BUILD: build };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, env);
    const checkRevoke = () => captureRevokeEvidence({ started: true }, join(folder, "profile"), "nightly-member", capture);
    await assert.rejects(checkRevoke(), { message: "Member revoke unconfirmed" });
    const revoke = await readFile(live, "utf8");
    await writeFile(live, `${JSON.stringify({ action: "control-admit", nodeId: "nightly-member", legId: "deadbeef" })}\n${revoke}`);
    await checkRevoke();
    const rows = (await readFile(env.GITHUB_OUTPUT, "utf8")).trimEnd().split("\n").map(row => JSON.parse(row.replace(/^member-revoke=/u, "")) as unknown);
    assert.deepEqual(rows, ["failed", "passed"].map(detail => ({ run: "7", attempt: "1", build, detail })));
  } finally {
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  // Windows chmod only toggles writability and root reads a 0o000 file, so only unprivileged POSIX can deny the read.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await chmod(live, 0o000);
    assert.deepEqual(await captured({ started: true }, "nightly-member"), { scan: "unavailable", reason: "access-denied" });
  }
  await writeFile(log, `refused with ${secret}\nCommand log: ${commands}\n`);
  await writeFile(commands, `${JSON.stringify({ tool: "schtasks", stderrTail: secret })}\n`);
  assert.deepEqual((await collect(failed, "leaked")).problems, ["uninstall-commands.jsonl was withheld: it contains a secret value", "uninstall-output.log was withheld: it contains a secret value"]);
  assert.deepEqual((await readdir(join(folder, "leaked"))).sort(), ["collection-errors.txt", "step-times.md", "uninstall-result.json"]);
  assert.deepEqual((await collect({ run: failed.run, started: false, outcomes: {} }, "skipped")).problems, []);
  for (const [state, name] of [[{ run: failed.run, started: true, outcomes: {} }, "lost"], [undefined, "unreadable"]] as const) {
    assert.deepEqual((await collect(state, name)).problems, ["the product uninstall exit was not captured", "uninstall-output.log is missing", "uninstall-commands.jsonl is missing"]);
    assert.match(await readFile(join(folder, name, "collection-errors.txt"), "utf8"), /uninstall-output\.log: not captured/u);
  }
});

void test("a missing installed launcher fails the health check", async () => {
  const localAppData = join(tmpdir(), randomUUID());
  await assert.rejects(checkWindowsInstalledCairn(localAppData), { message: `Installed Cairn launcher is missing: ${join(localAppData, "Cairn", "bin", "cairn.cmd")}` });
});

void test("a Windows uninstall stopped at its ceiling keeps the partial output in both evidence files", async (context: TestContext) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-uninstall-stopped-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  assert.deepEqual(installedCairnResult("Cairn uninstall completed.\r\nHarness exit code: 3"), { code: 3, output: "Cairn uninstall completed.\r\n" });
  assert.deepEqual(installedCairnResult("Harness exit code: 0"), { code: 0, output: "" });
  assert.throws(() => installedCairnResult("Harness exit code: "), /exit code missing/u);
  assert.throws(() => stoppedAtCeiling(Object.assign(new Error("powershell.exe exited 1"), { privateOutput: "" }), 1), /exited 1/u);
  const aborted = Object.assign(new Error("The operation was aborted"), { name: "AbortError", privateOutput: "Disabling task cairn-connector\r\nStopping task cairn-connector\r\n" });
  const { output, stoppedMs } = stoppedAtCeiling(aborted, WINDOWS_UNINSTALL_CEILING_MS), log = join(folder, "uninstall.log");
  await writeFile(log, output);
  const state = { run: "7-3", started: true, outcomes: { "product-uninstall": "failure" }, uninstallStoppedMs: stoppedMs, uninstallLog: log };
  assert.deepEqual(await collectUninstallEvidence(state, true, join(folder, "staging"), join(folder, "kept"), ["uninstall-sentinel-value"], "kept"), { problems: [],
    line: "Product uninstall exit: stopped at 900000 ms ceiling; evidence artifact kept: collection-errors.txt, step-times.md, uninstall-commands.jsonl, uninstall-output.log, uninstall-result.json" });
  assert.equal(await readFile(join(folder, "kept", "uninstall-output.log"), "utf8"),
    "Disabling task cairn-connector\r\nStopping task cairn-connector\nHarness: product uninstall stopped at its 900000 ms ceiling\n");
  assert.deepEqual(JSON.parse(await readFile(join(folder, "kept", "uninstall-commands.jsonl"), "utf8")), { source: "harness", stoppedAtCeilingMs: 900_000, lastOutputLine: "Stopping task cairn-connector" });
});

void test("Windows verification observes after-exit removal and names an unremoved launcher", async context => {
  const directory = await mkdtemp(join(tmpdir(), "windows-after-exit-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const launcher = join(directory, "cairn.cmd");
  await writeFile(launcher, "installed");
  await assert.rejects(waitForWindowsRemoval(directory, [launcher], AbortSignal.abort()), /after-exit cleanup incomplete:.*cairn.cmd/u);
  const removed = waitForWindowsRemoval(directory, [launcher]);
  await rm(launcher);
  await removed;
  await waitForWindowsRemoval(directory, [launcher]);
  await waitForWindowsRemoval(directory, [launcher], AbortSignal.abort());
});

void test("public bootstrap plans carry no GitHub token, and previous-release mode installs only the chosen release", async context => {
  const environment = { CAIRN_INSTALL_BUILD: "a".repeat(40), CAIRN_INSTALL_DOWNLOADS: "https://localhost/downloads", GH_TOKEN: "fake-token", GITHUB_TOKEN: "fake-token", gh_token: "fake-token", GH_ENTERPRISE_TOKEN: "fake-token", GITHUB_ENTERPRISE_TOKEN: "fake-token", CAIRN_BOOTSTRAP_TOKEN: "fake-token", PATH: "tools" };
  const args = installBootstrapArguments(environment), child = bootstrapEnvironment(args, environment);
  assert.deepEqual(args, ["--ref", environment.CAIRN_INSTALL_BUILD, "--downloads", environment.CAIRN_INSTALL_DOWNLOADS]);
  assert.deepEqual(child, { CAIRN_INSTALL_BUILD: environment.CAIRN_INSTALL_BUILD, CAIRN_INSTALL_DOWNLOADS: environment.CAIRN_INSTALL_DOWNLOADS, PATH: "tools" });
  assert.equal(environment.GH_TOKEN, "fake-token");
  const originalEnvironment = process.env; process.env = { ...originalEnvironment, ...environment }; context.after(() => { process.env = originalEnvironment; });
  const directory = await mkdtemp(join(tmpdir(), "public-bootstrap-child-")); context.after(() => rm(directory, { recursive: true, force: true }));
  const probe = 'if (Object.keys(process.env).some(name => ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "CAIRN_BOOTSTRAP_TOKEN"].includes(name.toUpperCase()))) process.exitCode = 1; console.log("token-free");';
  assert.match(await privateBootstrap(process.execPath, ["-e", probe, "--", ...args], directory, directory, join(directory, "summary.md")), /^token-free\r?\n$/u);
  for (const change of [{ CAIRN_INSTALL_BUILD: "" }, { CAIRN_INSTALL_BUILD: "main" }, { CAIRN_INSTALL_DOWNLOADS: "" }]) assert.throws(() => installBootstrapArguments({ ...environment, ...change }), /missing|invalid/u);
  const previousMode = { ...environment, CAIRN_INSTALL_MODE: "previous-release" }, release = { tag: "v0.26.2", commit: "b".repeat(40), digest: "d".repeat(64), passedOver: [] };
  assert.throws(() => installBootstrapArguments(previousMode), /Previous release is not chosen/u);
  assert.deepEqual(installBootstrapArguments(previousMode, { release, head: environment.CAIRN_INSTALL_BUILD }), ["--ref", release.commit, "--downloads", environment.CAIRN_INSTALL_DOWNLOADS]);
});

void test("Windows Claude status requires an explicit signed-in response", async () => {
  await requireWindowsClaudeSignIn(() => Promise.resolve({ exitCode: 0, stdout: '{"loggedIn":true}', stderr: "" }));
  for (const output of ['{"loggedIn":false}', '{}', '', 'invalid JSON', 'null']) {
    await assert.rejects(requireWindowsClaudeSignIn(() => Promise.resolve({ exitCode: 0, stdout: output, stderr: "" })), /Claude sign-in unconfirmed/u);
  }
  await assert.rejects(requireWindowsClaudeSignIn(() => Promise.reject(new Error("private provider output"))), { message: "Claude sign-in unconfirmed; saved credentials kept" });
});

void test("Windows restore preserves newer live sign-ins and restores missing or older files", async context => {
  const directory = await mkdtemp(join(tmpdir(), "windows-restore-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "live"), copy = join(directory, "saved");
  await writeFile(copy, "saved fixture"); await writeFile(path, "newer fixture");
  const saved = [{ path, copy, sha256: createHash("sha256").update("saved fixture").digest("hex"), modifiedMs: 2000 }];
  await utimes(path, 3, 3);
  await restoreWindowsSavedSignIns(saved);
  assert.equal(await readFile(path, "utf8"), "newer fixture");
  await utimes(path, 1, 1); await restoreWindowsSavedSignIns(saved);
  assert.equal(await readFile(path, "utf8"), "saved fixture");
  await rm(path); await restoreWindowsSavedSignIns(saved);
  assert.equal(await readFile(path, "utf8"), "saved fixture");
  await rm(path);
  const broken = { path: join(directory, "broken"), copy, sha256: "wrong hash" };
  await assert.rejects(restoreWindowsSavedSignIns([broken, ...saved]), /Saved sign-in changed/u);
  assert.equal(await readFile(path, "utf8"), "saved fixture");
});

void test("Windows private cleanup preserves failed evidence and baseline sign-in bytes", async context => {
  const home = await mkdtemp(join(tmpdir(), "windows-private-cleanup-")), privateDirectory = join(home, "private");
  context.after(() => rm(home, { recursive: true, force: true }));
  const gh = windowsSignInPaths(home, { APPDATA: join(home, "AppData/Roaming") })[0]!;
  assert.equal(gh, join(home, "AppData/Roaming/GitHub CLI/hosts.yml"));
  assert.equal(windowsSignInPaths(home, { GH_CONFIG_DIR: join(home, "override") })[0], join(home, "override/hosts.yml"));
  assert.equal(windowsSignInPaths(home, { XDG_CONFIG_HOME: join(home, "xdg") })[0], join(home, "xdg/gh/hosts.yml"));
  await mkdir(dirname(gh), { recursive: true }); await mkdir(privateDirectory);
  const copy = join(privateDirectory, "signin-0"), log = join(privateDirectory, "failure.log"), bootstrapDirectory = join(privateDirectory, "bootstrap-source-fixture");
  const answersFile = join(privateDirectory, "answers.json");
  const archive = join(privateDirectory, "codex-fixture.tar"), readback = join(privateDirectory, "codex-fixture.readback.tar");
  for (const path of [gh, copy, log, `${bootstrapDirectory}.zip`, answersFile, archive, readback]) await writeFile(path, "private fixture");
  await mkdir(bootstrapDirectory);
  const signIns = [{ path: gh, copy, sha256: createHash("sha256").update("private fixture").digest("hex") }];
  await verifyWindowsSavedBytes(signIns);
  await writeFile(gh, "mutated"); await assert.rejects(verifyWindowsSavedBytes(signIns), /changed a saved sign-in/u);
  await refreshWindowsSavedSignIns(signIns); await verifyWindowsSavedBytes(signIns);
  assert.equal(await readFile(copy, "utf8"), "mutated");
  await writeFile(gh, ""); await assert.rejects(refreshWindowsSavedSignIns(signIns), /not a non-empty regular file/u);
  assert.equal(await readFile(copy, "utf8"), "mutated");
  assert.deepEqual((await readdir(privateDirectory)).filter(name => name.endsWith(".tmp")), []);
  await writeFile(gh, "private fixture"); await refreshWindowsSavedSignIns(signIns);
  const attempted: string[] = [];
  const failures = await collectFailures([() => { attempted.push("keys"); return Promise.reject(new Error("Retained key changed")); }, () => { attempted.push("signins"); return Promise.resolve(); }]);
  assert.deepEqual([attempted, failures.map(error => (error as Error).message)], [["keys", "signins"], ["Retained key changed"]]);
  const state = { outcomes: { uninstall: "success", verify: "failure", restore: "success" }, signIns, archives: [{ volume: "codex-fixture", files: ["auth.json"], sha256: "unused", bytes: 15, image: "fixture" }], bootstrapDirectory, runAnswersFile: answersFile };
  await assert.rejects(disposeWindowsRun(state, privateDirectory), /incomplete/u);
  assert.equal(await readFile(copy, "utf8"), "private fixture");
  state.outcomes.verify = "success";
  await disposeWindowsRun(state, privateDirectory);
  for (const path of [copy, bootstrapDirectory, `${bootstrapDirectory}.zip`, answersFile, archive, readback]) await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.equal(await readFile(log, "utf8"), "private fixture");
  assert.equal(await readFile(gh, "utf8"), "private fixture");
});

async function staleReplicaCase(context: TestContext, scenario: "gone" | "archives", expected?: RegExp): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "stale-macos-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previousRunner = process.env.RUNNER_NAME;
  process.env.RUNNER_NAME = "fixture-runner";
  context.after(() => { if (previousRunner === undefined) delete process.env.RUNNER_NAME; else process.env.RUNNER_NAME = previousRunner; });
  const messages: string[] = [], reads: string[] = [];
  const state = { run: "123-1", runner: "fixture-runner", home: homedir(), uid: userInfo().uid,
    archives: scenario === "archives" ? [{ volume: "teamclaude-data", files: ["teamclaude.json"], sha256: "fixture", bytes: 5, image: "fixture" }] : [] };
  if (scenario === "archives") await writeFile(join(directory, "teamclaude-data.tar"), "saved");
  await writeFile(join(directory, "state.json"), JSON.stringify(state));
  await mkdir(join(directory, "access"));
  await writeFile(join(directory, "access", "intent.json"), JSON.stringify({ run: state.run, replica: "macos", accountId: "a".repeat(32), hosts: [`${basename(directory).toLowerCase()}.localhost`], app: { id: "b".repeat(32) } }));
  const api = new AccessApi("fixture-token", (input, options) => {
    assert.equal(options?.method, "GET"); reads.push(input instanceof Request ? input.url : input.toString());
    return Promise.resolve(Response.json({ success: true, result: [], result_info: { page: 1, total_pages: 1, total_count: 0 } }));
  });
  const clearing = clearStaleReplicaState(directory, "456-1", () => Promise.resolve(api), message => { messages.push(message); return Promise.resolve(); });
  if (expected !== undefined) {
    await assert.rejects(clearing, expected);
    assert.deepEqual(JSON.parse(await readFile(join(directory, "state.json"), "utf8")), state);
    assert.equal(reads.length, 0);
    if (scenario === "archives") assert.equal(await readFile(join(directory, "teamclaude-data.tar"), "utf8"), "saved");
  } else {
    await clearing;
    await assert.rejects(readFile(join(directory, "state.json")), { code: "ENOENT" });
    await assert.rejects(readFile(join(directory, "access", "intent.json")), { code: "ENOENT" });
    assert.match(messages.join("\n"), /Checked stale Access app:.*Cleared stale replica state: 123-1/su);
    assert.equal(reads.length, 1);
  }
}

void test("stale macOS state without a repository clears after the Access app is gone", context => staleReplicaCase(context, "gone"));
void test("stale macOS state preserves sign-in archives before restore", context => staleReplicaCase(context, "archives", /Stale sign-in archive needs restore: teamclaude-data/u));

void test("stale cleanup refuses malformed, foreign and current records before deleting anything", async context => {
  const directory = await mkdtemp(join(tmpdir(), "stale-refused-")), path = join(directory, "state.json");
  context.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.env.RUNNER_NAME; process.env.RUNNER_NAME = "fixture-runner";
  context.after(() => { if (previous === undefined) delete process.env.RUNNER_NAME; else process.env.RUNNER_NAME = previous; });
  const state = { run: "123-1", runner: "fixture-runner", home: homedir(), uid: userInfo().uid, archives: [] };
  const untouched = () => { throw new Error("Cleanup crossed a boundary before ownership was checked"); };
  for (const [record, expected] of [
    [null, /Malformed stale replica record/u], [{ ...state, archives: [{}] }, /Malformed stale replica record/u],
    [{ ...state, run: "invalid" }, /Malformed stale replica record/u], [{ ...state, runner: "foreign" }, /does not belong/u],
    [{ ...state, home: join(directory, "foreign") }, /does not belong/u], [{ ...state, uid: state.uid + 1 }, /does not belong/u],
    [{ ...state, run: "456-1" }, /incomplete replica cleanup/u],
  ] as const) {
    const bytes = JSON.stringify(record); await writeFile(path, bytes);
    await assert.rejects(clearStaleReplicaState(directory, "456-1", untouched, untouched), expected);
    assert.equal(await readFile(path, "utf8"), bytes);
  }
  await writeFile(path, "{"); await assert.rejects(clearStaleReplicaState(directory, "456-1", untouched, untouched), SyntaxError);
  assert.equal(await readFile(path, "utf8"), "{");
  await rm(path); await assert.rejects(clearStaleReplicaState(directory, "456-1", untouched, untouched), { code: "ENOENT" });
});

void test("a recorded install window is reported and enforcement names the window", () => {
  const observation: WindowObservation = {
    roots: [{ pid: 10, started: "100", kind: "install" }], missingRoots: 0,
    windows: [{ handle: "5", title: "Visible scratch console", pid: 12, chain: [{ pid: 12, started: "120" }, { pid: 10, started: "100" }], complete: false }],
  };
  const reporting = windowsWindowReport(observation);
  assert.equal(reporting.count, 1);
  assert.equal(reporting.failure, undefined);
  assert.match(reporting.log, /"pid":12.*"chain":.*"pid":10/u);
  assert.match(reporting.log, /Visible child windows: 1; unattributed: 0; enforcement: off/u);
  assert.match(windowsWindowReport(observation, true).failure!, /Visible scratch console/u);
  const missing = windowsWindowReport({ ...observation, roots: [], missingRoots: 1 });
  assert.equal(missing.count, 0);
  assert.equal(missing.unattributed, 2);
  assert.equal(missing.failure, undefined);
  assert.match(missing.log, /"attribution":"unattributed"/u);
  assert.match(windowsWindowReport({ ...observation, roots: [], missingRoots: 1 }, true).failure!, /could not identify an install root/u);
  assert.match(windowsWindowReport({ roots: [], windows: [], missingRoots: 0 }, true).failure!, /could not identify an install root/u);
  assert.match(windowsWindowReport({ roots: [{ pid: 20, started: "200", kind: "browser" }], windows: [], missingRoots: 0 }, true).failure!, /could not identify an install root/u);
});

void test("no install window passes enforcement and excludes browser roots and reused process IDs", () => {
  const empty = windowsWindowReport({ roots: [{ pid: 10, started: "100", kind: "install" }], windows: [], missingRoots: 0 }, true);
  assert.equal(empty.count, 0);
  assert.equal(empty.failure, undefined);
  assert.match(empty.log, /Visible child windows: 0; unattributed: 0; enforcement: on/u);
  const report = windowsWindowReport({
    roots: [{ pid: 10, started: "100", kind: "install" }, { pid: 20, started: "200", kind: "browser" }], missingRoots: 0,
    windows: [
      { handle: "6", title: "Journey browser", pid: 22, chain: [{ pid: 22, started: "220" }, { pid: 20, started: "200" }, { pid: 10, started: "100" }], complete: false },
      { handle: "7", title: "Other step shell", pid: 10, chain: [{ pid: 10, started: "300" }], complete: true },
    ],
  }, true);
  assert.equal(report.count, 0);
  assert.equal(report.unattributed, 0);
  assert.equal(report.failure, undefined);
  assert.match(report.log, /"attribution":"browser"/u);
  assert.match(report.log, /"attribution":"other"/u);
});

void test("the Windows herdr capture uses the installed herdr's config home and refuses a capture from a server that is not running", () => {
  const pipeUrl = (directory: string) => `unix:///${encodeURIComponent(`//./pipe/${directory}/herdr.sock`.slice(1))}`;
  assert.equal(installedHerdrConfigHome(pipeUrl("D:/cairn-config/herdr")), "D:\\cairn-config");
  assert.throws(() => installedHerdrConfigHome(pipeUrl("D:/cairn-config/other")), /not in a herdr folder/u);
  const refused = "HERDR_CAPTURE herdr agent list exit=1\nerror: server_not_running at D:\\elsewhere\\herdr\\herdr.sock\n";
  assert.match(herdrCaptureProblem(refused) ?? "", /^error: server_not_running at /u);
  assert.equal(herdrCaptureProblem("HERDR_CAPTURE herdr agent list exit=0\nw1:p1 claude\n"), undefined);
});

void test("the install evidence bundle is accepted complete and rejected when empty or without the setup log", () => {
  assert.deepEqual(EVIDENCE, { setupLog: "install-bootstrap.log", reinstallLog: "reinstall-bootstrap.log", stepTimes: "step-times.md", services: "services.txt", processes: "processes.txt", errors: "collection-errors.txt", defender: "defender.txt" });
  const complete = ["install-bootstrap.log", "reinstall-bootstrap.log", "step-times.md", "services.txt", "processes.txt", "collection-errors.txt", "defender.txt"];
  for (const [names, problems] of [[complete, []], [complete.filter(name => name !== "install-bootstrap.log"), ["install-bootstrap.log is missing"]], [[], ["the evidence bundle is empty"]]] as const) assert.deepEqual(missingEvidence(names, true), problems);
  assert.deepEqual(missingEvidence(["step-times.md", "collection-errors.txt"], false), []);
});

void test("a Windows browser stage that began and did not pass names this attempt's diagnostics, and any other outcome names none", () => {
  const folder = join("C:", "nightly"), logs = join("C:", "Users", "person", ".local", "state", "cairn", "logs"), herdrHome = join("C:", "Users", "person", ".local", "state", "cairn");
  const failed = Object.fromEntries([["connector.log", join(logs, "connector.log")], ["sidecar.log", join(logs, "sidecar.log")], ["herdr.log", join(logs, "herdr.log")], ["herdr-server.log", join(herdrHome, "herdr", "herdr-server.log")],
    ["stand-in-browser.log", join(folder, "stand-in-43288475230-2-browser.log")]]);
  for (const [outcomes, expected] of [[{ access: "success", browser: "failure" }, failed], [{ access: "success" }, {}], [{ access: "success", browser: "success" }, {}], [{ access: "failure" }, {}], [undefined, {}]] as const) {
    assert.deepEqual(windowsBrowserEvidence(outcomes && { run: "43288475230-2", outcomes }, folder, join("C:", "Users", "person"), herdrHome), expected, JSON.stringify(outcomes));
  }
});

void test("browser pane capture keeps ANSI by pane ID and refuses missing or failed reads", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-browser-panes-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "herdr-fixture"));
  const env = { CAIRN_INSTALLED_HERDR_TOOLS: root, CAIRN_INSTALLED_HERDR_CONFIG_HOME: root, CAIRN_INSTALLED_PANES_LOG: join(root, "panes-browser-41-2.log") };
  const claude = { name: "claude-fixture", kind: "claude" as const, paneId: "w33:pG" };
  const screen = "\x1b[32mready\x1b[0m", capture = join(root, "panes-browser-41-2-claude.log");
  for (const read of [undefined, { code: 1, output: screen }, { code: 0, output: "\x1b[0m  " }]) {
    await assert.rejects(captureBrowserPane(env, claude, () => Promise.resolve(read)), { message: "BROWSER_PANE_READ_FAILED" });
    await assert.rejects(readFile(capture), { code: "ENOENT" });
  }
  await captureBrowserPane(env, { ...claude, paneId: undefined }, (_program, args) => {
    if (args[0] === "agent") return Promise.resolve({ code: 0, output: JSON.stringify({ result: { agents: [{ name: claude.name, pane_id: claude.paneId }] } }) });
    if (args[1] === "process-info") {
      assert.deepEqual(args, ["pane", "process-info", "--pane", claude.paneId]);
      return Promise.resolve({ code: 0, output: "process fixture" });
    }
    assert.deepEqual(args, ["pane", "read", claude.paneId, "--source", "visible", "--format", "ansi", "--raw"]);
    return Promise.resolve({ code: 0, output: screen });
  });
  assert.equal(await readFile(capture, "utf8"), `${screen}\n\nHerdr process-info:\nprocess fixture\n`);
});

void test("one-computer pane capture removes the run's keys before saving", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-day-pane-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "herdr-fixture"));
  const env = { CAIRN_INSTALLED_HERDR_TOOLS: root, CAIRN_INSTALLED_HERDR_CONFIG_HOME: root, CAIRN_INSTALLED_PANES_LOG: join(root, "panes-day.log") };
  await captureBrowserPane(env, { name: "day-fixture", kind: "claude", paneId: "w33:pG" }, (_program, args) =>
    Promise.resolve({ code: 0, output: args[1] === "process-info" ? "process fixture" : "waiting made-up-day-key" }), ["made-up-day-key"]);
  const screen = await readFile(join(root, "panes-day-claude.log"), "utf8");
  assert.match(screen, /waiting \[REDACTED\]/u);
  assert.doesNotMatch(screen, /made-up-day-key/u);
  const wrappedEnv = { ...env, CAIRN_INSTALLED_PANES_LOG: join(root, "wrapped.log") };
  await captureBrowserPane(wrappedEnv, { name: "day-fixture", kind: "claude", paneId: "w33:pG" }, (_program, args) =>
    Promise.resolve({ code: 0, output: args[1] === "process-info" ? "process fixture" : "waiting made-up-\n  day-key" }), ["made-up-day-key"]);
  const wrapped = await readFile(join(root, "wrapped-claude.log"), "utf8");
  assert.match(wrapped, /waiting \[REDACTED\]/u);
  assert.doesNotMatch(wrapped.replaceAll("\n", ""), /made-up-day-key/u);
});

void test("a failed browser and one-computer day each keep an encrypted agent screen", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-day-screens-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const browserBase = join(root, "browser.log"), dayBase = join(root, "panes-one-computer.log"), upload = join(root, "upload");
  await writeFile(join(root, "browser-claude.log"), "browser screen");
  await writeFile(join(root, "panes-one-computer-claude.log"), "day screen");
  assert.deepEqual(await publishMacScreens(upload, browserBase, dayBase, ["claude"], readFile, rm), []);
  const browserScreen = await readFile(join(upload, "panes-browser-claude.enc"));
  const dayScreen = await readFile(join(upload, "one-computer", "panes-browser-claude.enc"));
  assert.notEqual(browserScreen.toString("utf8"), "browser screen");
  assert.notEqual(dayScreen.toString("utf8"), "day screen");
  assert.notDeepEqual(browserScreen, dayScreen);
  assert.deepEqual(await publishMacScreens(upload, undefined, dayBase, ["claude"], readFile, rm), ["BROWSER_PANE_READ_FAILED panes-one-computer-claude.log"]);
});

void test("a failed browser stage's diagnostics reach the upload folder, a log holding a secret is withheld, and a missing one is named", async (context: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-browser-evidence-")), logs = join(root, ".local", "state", "cairn", "logs"), staging = join(root, "staging"), upload = join(root, "upload");
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(logs, { recursive: true }).then(() => Promise.all([writeFile(join(logs, "connector.log"), "agent.prompt received\n"), writeFile(join(logs, "sidecar.log"), "token=sidecar-secret-value\n"), writeFile(join(root, "stand-in-41-2-browser.log"), "STAND_IN_REQUEST claude\n")]));
  await writeFile(join(root, "panes-browser-41-2-claude.log"), "\x1b[32mprivate pane");
  await writeRunEvidence(staging, { stageTimes: {} }, {}, windowsBrowserEvidence({ run: "41-2", outcomes: { access: "success", browser: "failure" } }, root, root, join(root, "config")));
  assert.ok((await readdir(staging)).every(name => !name.startsWith("panes-browser")));
  assert.deepEqual(await publish(staging, upload, ["sidecar-secret-value"]), ["sidecar.log"]);
  assert.deepEqual((await readdir(upload)).sort(), ["collection-errors.txt", "connector.log", "stand-in-browser.log", "step-times.md"]);
  assert.equal(await readFile(join(upload, "connector.log"), "utf8"), "agent.prompt received\n");
  assert.deepEqual((await readFile(join(upload, "collection-errors.txt"), "utf8")).split("\n").map(line => line.split(":")[0]), ["herdr.log", "herdr-server.log", ""]);
});

void test("a failed setup step's record keeps the output printed before its own sub-steps", async (context: TestContext) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-evidence-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, "bootstrap.log"), ["[timing] 2026-11-11T23:59:16.824Z exit=0 ms=3355 setup corpus-first-fetch", "[timing] 2026-11-11T23:59:20.179Z exit=0 ms=1 setup corpus-sync-init: check",
    "corpus sync refused: known-hosts-invalid", "[timing] 2026-11-11T23:59:20.180Z exit=0 ms=0 setup corpus-sync-init: read-back", "[timing] 2026-11-11T23:59:20.179Z exit=1 ms=30818 setup corpus-sync-init"].join("\n"));
  await writeRunEvidence(join(folder, "bundle"), { stageTimes: {}, bootstrapLogs: { install: join(folder, "bootstrap.log") } }, {});
  const failed = (await readFile(join(folder, "bundle", "step-times.md"), "utf8")).split("### Non-zero exit: setup corpus-sync-init (exit 1, 30.8 s)")[1] ?? "";
  assert.match(failed, /corpus sync refused: known-hosts-invalid/u);
});

void test("a reinstall that failed before its bootstrap records no reinstall log", () => {
  const state = { bootstrapLog: "bootstrap-install.log", bootstrapLogs: { install: "bootstrap-install.log" } };
  recordStage(state, "reinstall", Date.now(), { error: new Error("access recovery failed") });
  assert.deepEqual(state.bootstrapLogs, { install: "bootstrap-install.log" });
});

const clixml = (message: string) => `#< CLIXML\r\n<Objs><S S="Error">${message}_x000D__x000A_</S><S S="Error">At line:1 char:1_x000D__x000A_</S></Objs>`;

void test("a failed Windows helper reports its exit code, ceiling, elapsed time and the first stderr line", () => {
  const path = ["D:", "replica", "access", "intent.json"].join("\\");
  const line = helperFailureLine({ operation: "write", fileClass: "record", code: 1, signal: null, ceilingHit: false, elapsedMs: 100_312.4,
    stderr: clixml(`Exception calling &quot;Inspect&quot; with &quot;2&quot; argument(s): &quot;PRIVATE_OPEN ${path}&quot;`), paths: [path] });
  assert.match(line, / Helper failed: operation=write file=record exit=1 signal=none ceiling=not hit elapsedMs=100312 stderr=Exception calling "Inspect" with "2" argument\(s\): "PRIVATE_OPEN \[path\]"$/u);
});

void test("a failed Windows helper's stderr line withholds the written bytes and the credentials path", () => {
  const written = Buffer.from(JSON.stringify({ clientSecret: "FAKE-HELPER-SENTINEL" })).toString("base64"), path = String.raw`D:\private\access-file.json`;
  const line = helperFailureLine({ operation: "write", fileClass: "credentials", code: null, signal: "SIGTERM", ceilingHit: true, elapsedMs: 120_000,
    stderr: `Invalid JSON primitive: ${written} at ${path}\r\nsecond line`, paths: [path], secrets: [written] });
  assert.match(line, /operation=write file=credentials exit=none signal=SIGTERM ceiling=hit elapsedMs=120000 stderr=Invalid JSON primitive: \[redacted\] at \[path\]$/u);
  assert.doesNotMatch(line, new RegExp(`${written}|access-file|second line`, "u"));
});

void test("Windows install prepares Access beside the current run even when an earlier intent remains", async context => {
  const accountHome = await realpath(await mkdtemp(join(tmpdir(), "windows-access-run-")));
  context.after(() => rm(accountHome, { recursive: true, force: true }));
  const privateDirectory = join(accountHome, ".local", "state", "cairn-nightly-windows");
  const previousAccess = join(privateDirectory, "access");
  const previousIntent = join(previousAccess, "intent.json");
  const prior = JSON.stringify({ run: "41-1" });
  const answersFile = join(accountHome, "answers.json");
  const currentRun = "42-1";
  const currentDirectory = join(accountHome, `.cairn-nightly-windows-${currentRun}`);
  await mkdir(previousAccess, { recursive: true });
  await writeFile(previousIntent, prior);
  await mkdir(currentDirectory);
  await writeFile(answersFile, JSON.stringify({ answers: { destination: {} } }));
  const accessFile = process.env.CAIRN_REPLICA_ACCESS_FILE;
  delete process.env.CAIRN_REPLICA_ACCESS_FILE;
  context.after(() => { if (accessFile !== undefined) process.env.CAIRN_REPLICA_ACCESS_FILE = accessFile; });
  const inputs = { answersFile, cloudflareTokenFile: join(accountHome, "unused"), account: "test", accountSid: "S-1-5-21-1", computer: "replica", runnerId: 1, session: 1 };
  await assert.rejects(prepareWindowsRunAccess({ run: currentRun, inputs }, accountHome, privateDirectory), { message: "ACCESS_CREDENTIAL_LOCATION" });
  assert.equal((await lstat(join(currentDirectory, "access"))).isDirectory(), true);
  assert.equal(await readFile(previousIntent, "utf8"), prior);
});

void test("the excerpt preserves event order and link correlation while withholding unapproved data", () => {
  const stepsMs = {
    initialConfigRead: 1, secureLockDirectory: 0, takeLock: 3, protectLock: 4, lockedConfigRead: 5,
    admissionsRead: 6, credentialRead: 7, preWriteConfigRead: 8, configWrite: 27, publishedConfigRead: 10,
    resolveRows: 11, registryRead: 12, registryValidate: 13, registryCommit: 14,
  };
  const powerShell = { requests: 20, starts: 1, longestWaitMilliseconds: 2 };
  const text = [
    'unrelated raw text with C:\\private\\sidecar.log',
    '{"action":"control-admit","nodeId":"cairn-mac-member","legId":"deadbeef","secret":"fake-token"}',
    String.raw`2026-11-21T13:42:00.123Z {"action":"control-close","nodeId":"cairn-mac-member","legId":"deadbeef","code":4403,"initiator":"host","reason":"C:\\path"}`,
    JSON.stringify({ action: "self-revoke", nodeId: "cairn-mac-member", legId: "deadbeef", currentLegId: "01234567", sent: false,
      outcome: "committed", generation: 3, requestId: "fake-request", stepsMs: { ...stepsMs, "fake-token": "fake-token" },
      powerShell: { ...powerShell, detail: "fake-token" } }),
    '{"action":"self-revoke-receipt","lookup":"miss","check":"request-id","admission":"revoked","secret":"fake-token"}',
    'runner prefix {"action":"self-revoke-receipt","lookup":"hit","header":"fake-token"}',
    '{"action":"control-close","nodeId":"cairn-mac-member","legId":"deadbeef","code":4403,"initiator":"fake-token"}',
    '{"action":"self-revoke","nodeId":"cairn-mac-member","legId":"deadbeef","sent":false,"outcome":"refused","reason":"fake-token"}',
    '{"action":"control-admit","nodeId":"other","legId":"deadbeef"}',
    '{"action":"control-admit","nodeId":"cairn-mac-member","legId":"not-a-leg"}',
    '{"action":"self-revoke","nodeId":"cairn-mac-member","legId":"deadbeef","currentLegId":"fake-token","sent":true,"outcome":"unconfirmed"}',
    '{"action":"self-revoke","nodeId":"cairn-mac-member","legId":"deadbeef","sent":false,"outcome":"unconfirmed","elapsedMs":-1}',
    '{"action":"self-revoke","nodeId":"cairn-mac-member","legId":"deadbeef","sent":false,"outcome":"unconfirmed","receiptStored":"yes"}',
    '{"action":"self-revoke-receipt","lookup":"miss","check":"fake-token"}',
    ...[null, [], { configWrite: "fake-token" }, { registryCommit: -1 }].map(stepsMs => JSON.stringify({
      action: "self-revoke", nodeId: "cairn-mac-member", legId: "deadbeef", sent: false, outcome: "unconfirmed", stepsMs,
    })),
    ...[null, [], {}, { ...powerShell, starts: 21 }, { ...powerShell, requests: 1.5 },
      { ...powerShell, longestWaitMilliseconds: -1 }].map(powerShell => JSON.stringify({
      action: "self-revoke", nodeId: "cairn-mac-member", legId: "deadbeef", sent: false, outcome: "unconfirmed", powerShell,
    })),
  ].join("\r\n");
  assert.deepEqual(excerpt(text, "cairn-mac-member").trimEnd().split("\n").map(line => JSON.parse(line) as unknown), [
    { scan: "incomplete", lines: 24, matchedEvents: 3, unattributedEvents: 2, malformedRows: 0, rejectedRows: 16, unattributedRejectedRows: 1, foreignRows: 1, truncated: false },
    { line: 2, action: "control-admit", leg: 1 },
    { line: 3, at: "2026-11-21T13:42:00.123Z", action: "control-close", leg: 1, code: 4403, initiator: "host" },
    { line: 4, action: "self-revoke", leg: 1, sent: false, currentLeg: 2, outcome: "committed", generation: 3, stepsMs, powerShell },
    { line: 5, unattributed: true, action: "self-revoke-receipt", lookup: "miss", check: "request-id", admission: "revoked" },
    { line: 6, unattributed: true, action: "self-revoke-receipt", lookup: "hit" },
  ]);
});

void test("host pair revoke requires the admitted member's later committed revoke", () => {
  const member = "windows-test-member", identity = { nodeId: member, legId: "deadbeef" };
  const admit = { action: "control-admit", ...identity };
  const revoke = { action: "self-revoke", ...identity, sent: false, outcome: "committed", generation: 3 };
  for (const [rows, expected] of [[[admit, { ...revoke, nodeId: "other" }], false], [[revoke, admit], false], [[admit, revoke], true]] as const) {
    assert.equal(pairRevokeConfirmed(excerpt(rows.map(row => JSON.stringify(row)).join("\n"), member)), expected);
  }
});

void test("the receipt distinguishes zero matches from a truncated excerpt", () => {
  const counts = { matchedEvents: 0, unattributedEvents: 0, malformedRows: 0, rejectedRows: 0, unattributedRejectedRows: 0, foreignRows: 0 };
  assert.deepEqual(JSON.parse(excerpt("unrelated line", "m").trim()), { scan: "no-events", lines: 1, ...counts, truncated: false });
  assert.deepEqual(JSON.parse(excerpt('runner prefix {"action":"self-revoke",', "m").trim()), { scan: "incomplete", lines: 1, ...counts, malformedRows: 1, truncated: false });
  const lines = excerpt(Array(201).fill('{"action":"self-revoke-receipt","lookup":"hit"}').join("\n"), "m").trimEnd().split("\n");
  assert.equal(lines.length, 201);
  assert.deepEqual(JSON.parse(lines[0]!), { scan: "incomplete", lines: 201, ...counts, unattributedEvents: 201, truncated: true });
});

const commit = "0123456789abcdef0123456789abcdef01234567";
// Built from pieces so the config guard does not read fixtures as real machine values.
const tester = ["", "Users", "tester"].join("/"), host = ["downloads", "example", "test"].join("."), site = `https://${host}`;
const stamp = "2026-11-08T21:00:00.000Z";
const row = (step: string, exit: number | string) => `[timing] ${stamp} exit=${exit} ms=12 setup ${step}`;
const evidence = { log: "install-bootstrap.log", attempt: "2" };
const script = await readFile(new URL("../../../install.sh", import.meta.url), "utf8");
const processRow = (exit: number | string) => `[timing] ${stamp} exit=${exit} ms=900 node --disable-warning=ExperimentalWarning`;
const preamble = [`Bootstrap log: ${tester}/.local/share/cairn/logs/bootstrap-1.log`, `[timing] ${stamp} exit=0 ms=80 node startup`, `${stamp} Tools ready.`];
// The three places a log can end: before setup's process, inside its steps, and in its own output.
const beforeSetup = (...lines: string[]) => lines.join("\n");
const installLog = (...lines: string[]) => [...preamble, processRow(0), "cairn: checking prerequisites", "cairn: checking prerequisites: done", "tool-gh: Checked", row("tool-gh", 0), ...lines,
  processRow(1), "To remove this partial install, run:", `'${tester}/node' --disable-warning=ExperimentalWarning '${tester}/bin.js' uninstall`].join("\n");
const failed = (exit: number, log: string | undefined) => ({ exit, ...(log === undefined ? {} : { read: { log, secrets: [], script } }) });

void test("a failed Mac install's summary line shows the first error the installer printed", () => {
  const cases: [string, string, string][] = [
    ["setup step", installLog(row("host-config", 1), `host-config: Cannot write \`<file>\` in ${tester}/.config/cairn.`, "host-config: a second error"), `host-config: Cannot write '<file>' in ${tester}/.config/cairn.`],
    ["generic reason", installLog("cairn: Checking corpus home", "cairn corpus init refused: CORPUS_PATH_EXISTS", `[timing] ${stamp} exit=0 ms=1 setup corpus-init: read-back`, row("corpus-init", 1),
      `corpus-init: Step action failed. Log: ${tester}/.config/cairn/logs/setup-commands.jsonl`), "cairn corpus init refused: CORPUS_PATH_EXISTS; corpus-init: Step action failed."],
    ["generic reason with no earlier cause", installLog(row("corpus-init", 1), "corpus-init: Step action failed."), "corpus-init: Step action failed."],
    ["step that threw", installLog(row("corpus-init", "error"), "Cannot run setup."), "Cannot run setup."],
    ["refusal with no step", installLog("setup: No setup steps apply."), "setup: No setup steps apply."],
    ["bare setup message", installLog("cairn: checking docker (3s)", "Setup is already running."), "Setup is already running."],
    ["bare lock message", installLog("Cannot lock setup: the lock folder is a link."), "Cannot lock setup: the lock folder is a link."],
    ["prerequisite", installLog("Install these prerequisites, then rerun:", "  - Docker Desktop: start it", "  - Git"), "Install these prerequisites, then rerun: - Docker Desktop: start it"],
    ["shell message", beforeSetup("Cannot take bootstrap lock: /private/tools/bootstrap.lock"), "Cannot take bootstrap lock: /private/tools/bootstrap.lock"],
    ["shell message with a value", beforeSetup(`Wrong Node version in ${tester}/node`), `Wrong Node version in ${tester}/node`],
    ["curl", beforeSetup("curl: (22) The requested URL returned error: 503"), "curl: (22) The requested URL returned error: 503"],
    ["missing archive", beforeSetup(...preamble, `cairn: No Cairn archive for this commit: ${site}/cairn/cairn-${commit}.tar.gz.sha256`), `cairn: No Cairn archive for this commit: ${site}`],
    ["any bootstrap error", beforeSetup(...preamble, "cairn: Malformed build record."), "cairn: Malformed build record."],
    ["network", beforeSetup(...preamble, `cairn: Cannot download ${site}/a: fetch failed (getaddrinfo ENOTFOUND ${host})`), `cairn: Cannot download ${site} fetch failed (getaddrinfo ENOTFOUND ${host})`],
    ["setup --help", beforeSetup(...preamble, processRow(1), `cairn: Cannot run setup from ${tester}/.local/share/cairn/tools/releases/cairn-${commit}.`), `cairn: Cannot run setup from ${tester}/.local/share/cairn/tools/releases/cairn-${commit}.`],
    ["after setup", beforeSetup(...preamble, processRow(0), "cairn: checking services", processRow(0), "cairn: Conflicting launcher ownership file."), "cairn: Conflicting launcher ownership file."],
    ["unknown long value", installLog(`setup: id Zm9vYmFy/Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFy for a@${host}`), "setup: id [redacted] for [email removed]"],
  ];
  for (const [name, log, shown] of cases) {
    const failure = Object.assign(new Error("Bootstrap output: private; exit code: 1"), { bootstrap: failed(1, log) });
    assert.equal(installErrorSummary("install", failure, [], evidence), `\nMac install error (bootstrap exit 1): \`${shown}\`\n`, name);
  }
});

void test("a Mac install error line that cannot be shown is withheld and no later line replaces it", () => {
  const pointer = "; see install-bootstrap.log in macos-guest-evidence-2\n";
  const show = (log: string | undefined) => installErrorSummary("install", Object.assign(new AccessFailure("ACCESS_INSTALL_FAILED"), { bootstrap: failed(3, log) }), [], evidence);
  const summary = (...lines: string[]) => show(installLog(...lines));
  assert.equal(summary(row("cloudflare-token", 3), `cloudflare-token: Paste ${["gh", "p_"].join("")}abc123`, "cloudflare-token: safe second line"), `\nMac install error (bootstrap exit 3): [withheld]${pointer}`);
  assert.equal(show(beforeSetup("some unknown output")), `\nMac install error (bootstrap exit 3): No error line${pointer}`);
  assert.equal(show(undefined), `\nMac install error (bootstrap exit 3): Error line unavailable${pointer}`);
  assert.equal(summary(row("host-config", 1), "curl: (7) later"), `\nMac install error (bootstrap exit 3): No error line${pointer}`);
});

void test("a Mac failure with no bootstrap log shows its cleaned message or safe code", () => {
  assert.equal(installErrorSummary("install", new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }), [], evidence), "\nMac install error: `fetch failed: connect ECONNREFUSED`\n");
  assert.equal(installErrorSummary("health", new Error(`Installed build: ${commit}. Selected build: ${commit}`), [], evidence),
    `\nMac health error: \`Installed build: ${commit}. Selected build: ${commit}\`\n`);
  assert.equal(installErrorSummary("health", new AccessFailure("ACCESS_HEALTH_UNAVAILABLE"), [], evidence), "\nMac health error: `ACCESS_HEALTH_UNAVAILABLE`\n");
});

void test("a failed bootstrap carries its log to the summary line without changing its error or receipts", async context => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-error-line-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const token = join(directory, "token"), installer = join(directory, "install.mts"), shell = join(directory, "install.sh");
  await writeFile(shell, "");
  await writeFile(token, "cloudflare-private-value\n");
  await writeFile(installer, "console.log('cairn: refused cloudflare-private-value'); process.exitCode=Number(process.argv[2]);");
  context.mock.method(console, "error", () => {});
  for (const code of [1, 3]) {
    let path = "", exit = 0;
    const error = await privateBootstrap(process.execPath, [installer, String(code)], directory, directory, undefined, { protectedOutput: true, recordLog: log => { path = log; }, recordExit: value => { exit = value!; } })
      .then(() => assert.fail("bootstrap passed"), (thrown: unknown) => thrown as Error);
    const kind = error.constructor, message = error.message;
    for (const [log, tokenFile] of [[join(directory, "absent.log"), token], [path, join(directory, "absent.token")]] as const) {
      await attachBootstrapFailure(error, exit, log, tokenFile, shell);
      assert.equal(installErrorSummary("install", error, [], evidence), `\nMac install error (bootstrap exit ${code}): Error line unavailable; see install-bootstrap.log in macos-guest-evidence-2\n`);
    }
    await attachBootstrapFailure(error, exit, path, token, shell);
    assert.deepEqual([error.constructor, error.message, kind === AccessFailure], [kind, message, code === 3]);
    assert.equal(installErrorSummary("install", error, [], evidence), `\nMac install error (bootstrap exit ${code}): \`cairn: refused [redacted]\`\n`);
    const stages: unknown[] = [];
    await recordInstallStages(stage => { stages.push(stage); return Promise.resolve(); }, [], path, commit, { error }, () => Promise.resolve([]));
    assert.equal(stages.length, 1);
    assert.doesNotMatch(JSON.stringify(stages), /refused|cloudflare-private/u);
  }
});
