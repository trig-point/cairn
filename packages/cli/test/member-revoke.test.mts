import assert from "node:assert/strict";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseExistingConfig } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { withSharedPowerShell } from "@cairn/host-service";
import { parseMachineCredential } from "@cairn/contract/fleet";
import type { AdmissionProbeInputs, AdmissionResult } from "../src/admission-probe.ts";
import type { UninstallContext } from "../src/uninstall.ts";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { once } from "node:events";
import { SELF_REVOKE_DEADLINE_MS, SELF_REVOKE_WAIT_MS } from "@cairn/contract/fleet";
import { installedMember as memberIdentity, requestMemberRevoke } from "../src/member-revoke.ts";
import test from "node:test";
import { memberHandoffPath } from "../src/member-handoff-guard.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { runRevokeCommand } from "../src/revoke-command.ts";
import { runMemberInstall, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { memberFixture, memberRequest, memberUninstallContext, replyPeer, signedReply } from "./member-install-fixture.mts";
import { recordLauncherFiles } from "./support/windows-member-fixture.mts";

async function installedMember(platform?: NodeJS.Platform) {
  const fixture = await memberFixture(platform);
  try {
    fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId!, modelGateway: { mode: "own-logins" } };
    const result = await runMemberInstall(memberRequest, fixture.context);
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    if (fixture.windows !== undefined) await recordLauncherFiles(fixture.paths, fixture.windows.scheduler);
    fixture.output.length = 0;
    return fixture;
  } catch (error) { await fixture.close(); throw error; }
}

void test("member revoke without a target reports an unreachable connector", async () => {
  const fixture = await installedMember();
  try {
    assert.equal(await runRevokeCommand([], fixture.context), 1);
    assert.ok(fixture.output.includes("Registry unconfirmed: member-node"));
    assert.ok(fixture.output.some((line) => line.includes("cairn revoke member-node")));
  } finally { await fixture.close(); }
});

void test("member self-revoke refuses a held install lock and a pending handoff", async () => {
  const fixture = await installedMember();
  try {
    const attempt = await tryTakeRunLock(fixture.paths.lockPath);
    assert.equal(attempt.kind, "held");
    try {
      assert.equal(await runRevokeCommand([], fixture.context), 1);
      assert.equal(fixture.output.at(-1), "Install is already running.");
    } finally { attempt.lock.release(); }
    await writeFile(memberHandoffPath(fixture.context.environment), "{}");
    assert.equal(await runRevokeCommand([], fixture.context), 1);
    assert.equal(fixture.output.at(-1), "Recover the connector handoff first.");
  } finally { await fixture.close(); }
});

void test("revoke refuses an unreadable record and leaves a missing install untouched", async () => {
  const fixture = await installedMember();
  try {
    await rm(fixture.paths.recordPath);
    await rm(fixture.paths.lockPath);
    assert.equal(await runRevokeCommand([], fixture.context), 2);
    await assert.rejects(access(fixture.paths.lockPath), { code: "ENOENT" });
    await mkdir(fixture.paths.recordPath);
    for (const args of [[], ["another-member"]]) {
      assert.equal(await runRevokeCommand(args, fixture.context), 1);
      assert.equal(fixture.output.at(-1), "Cannot read the install record.");
    }
  } finally { await fixture.close(); }
});

for (const mode of ["committed", "refused", "unconfirmed", "malformed", "wrong-id", "empty"] as const) void test(`member local request ${mode} preserves the evidence contract`, async () => {
  const fixture = await installedMember();
  let sent = 0;
  const server = await replyPeer(fixture, (socket, requestId, secret, deadline) => {
    sent += 1;
    assert.equal(fixture.launchctl.loaded.size, 2);
    if (sent === 1) assert.equal(deadline, SELF_REVOKE_DEADLINE_MS);
    else fixture.clock.step(2_100);
    if (mode === "empty") { socket.end(); return; }
    socket.end(mode === "malformed" ? "{\n" : `${JSON.stringify(signedReply(mode === "wrong-id" ? "wrong" : requestId,
      mode === "refused" ? { kind: "refused", reason: "gateway-role" } : { kind: mode === "unconfirmed" ? mode : "committed", generation: 2 }, secret))}\n`);
  });
  try {
    const member = await memberIdentity(fixture.context.environment); assert.ok(member);
    const result = await requestMemberRevoke(member, { now: () => 0, schedule: (_callback, delay) => { assert.equal(delay, SELF_REVOKE_WAIT_MS); return () => undefined; } });
    assert.equal(result.kind, mode === "committed" || mode === "refused" ? mode : "unconfirmed");
    assert.equal(sent, 1);
    const progress: string[] = [];
    assert.equal(await runRevokeCommand([], { ...fixture.context, hostAdmission: { clock: fixture.clock },
      progress: { isTerminal: true, write: text => progress.push(text) } }), mode === "committed" ? 0 : 1);
    assert.match(progress.join(""), /revoking member \(2s\)/u);
    assert.equal(fixture.clock.pendingTimers(), 0);
    assert.equal(sent, 2);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await fixture.close(); }
});

void test("a named target on a member sends nothing", async () => {
  const fixture = await installedMember();
  let connections = 0;
  const server = await replyPeer(fixture, (socket, requestId, secret) => socket.end(`${JSON.stringify(signedReply(requestId, { kind: "unconfirmed" }, secret))}\n`));
  server.on("connection", () => { connections++; });
  try {
    const progress: string[] = [];
    assert.equal(await runRevokeCommand(["other-node"], { ...fixture.context,
      progress: { isTerminal: true, write: text => progress.push(text) } }), 2);
    assert.deepEqual(progress, []);
    const barrier = connect(server.address() as string); barrier.on("error", () => undefined);
    await once(barrier, "connect"); barrier.resume(); barrier.end('{"requestId":"barrier"}\n');
    await once(barrier, "close");
    assert.equal(connections, 1);
    barrier.destroy();
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await fixture.close(); }
});

for (const mode of ["missing", "malformed", "wrong-secret", "tampered-result", "tampered-source"] as const) void test(`a forged ${mode} committed reply stays unconfirmed`, () => withSharedPowerShell(async () => {
  const fixture = await installedMember();
  const server = await replyPeer(fixture, (socket, requestId, secret) => {
    const reply: Record<string, unknown> = signedReply(requestId, { kind: "committed", generation: 2 }, mode === "wrong-secret" ? randomBytes(32).toString("hex") : secret);
    if (mode === "missing") delete reply.proof;
    if (mode === "malformed") reply.proof = "invalid";
    if (mode === "tampered-result") reply.result = { kind: "committed", generation: 3 };
    if (mode === "tampered-source") reply.source = "local";
    socket.end(`${JSON.stringify(reply)}\n`);
  });
  try {
    assert.equal(await runRevokeCommand([], fixture.context), 1);
    assert.ok(fixture.output.includes("Registry unconfirmed: member-node"));
    assert.ok(fixture.output.includes("On the host: cairn revoke member-node"));
    if (mode === "missing") {
      assert.equal(await runUninstallCommand(["--yes"], memberUninstallContext(fixture)), 1);
      assert.equal(fixture.launchctl.loaded.size, 0);
      await assert.rejects(access(fixture.paths.configPath));
    }
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await fixture.close(); }
}));

for (const [kind, elapsed, status] of [
  ["committed", 0, "revoked"], ["committed", 32_000, "revoked"], ["committed", 90_001, "unconfirmed"],
  ["refused", 0, "refused"], ["refused", 30_000, "unconfirmed"], ["unconfirmed", 0, "unconfirmed"],
] as const) void test(`member uninstall reports Registry ${status} for ${kind} at ${elapsed} ms`, (testContext) => withSharedPowerShell(async () => {
  const fixture = await installedMember(kind === "committed" && elapsed === 0 ? "win32" : undefined);
  let now = Date.now();
  testContext.mock.method(Date, "now", () => now);
  const progress: string[] = [];
  let calls = 0;
  let loadedAtRevoke = 0;
  const server = await replyPeer(fixture, (socket, requestId, secret) => {
    calls += 1;
    loadedAtRevoke = fixture.launchctl.loaded.size;
    now += elapsed;
    fixture.clock.step(elapsed);
    socket.end(`${JSON.stringify(signedReply(requestId,
      kind === "committed" ? { kind, generation: 2 } : kind === "refused" ? { kind, reason: "gateway-role" } : { kind }, secret))}\n`);
  });
  const context = { ...memberUninstallContext(fixture), clock: fixture.clock,
    progress: { isTerminal: true, write: (line: string) => progress.push(line) } };
  try {
    assert.equal(await runUninstallCommand([], context), 1);
    assert.equal(await runUninstallCommand(["--yes"], context), status === "revoked" ? 0 : 1);
    assert.equal(calls, 1);
    assert.equal(loadedAtRevoke, 2);
    assert.equal(fixture.launchctl.loaded.size, 0);
    await assert.rejects(access(fixture.paths.configPath));
    assert.ok(fixture.output.includes(`Registry ${status}: member-node`));
    assert.ok(fixture.output.includes(`On the host: cairn revoke member-node${status === "revoked" ? " --restart-sidecar" : ""}`));
    assert.match(progress.join(""), new RegExp(`Revoking member \\(${Math.floor(elapsed / 1_000)}s\\)`, "u"));
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); await fixture.close(); }
}));

/** A Windows member run from the bootstrap's own Node, so a finished uninstall has folders to remove after it exits. */
function uninstallAfterSelfRevoke(selfRevoke: "unconfirmed" | "refused", answer: () => Promise<AdmissionResult>, gatewayKey = false) {
  // A real Windows uninstall starts PowerShell several times; one session per case keeps the file inside its allowance.
  return withSharedPowerShell(() => sharedUninstallAfterSelfRevoke(selfRevoke, answer, gatewayKey));
}

async function sharedUninstallAfterSelfRevoke(selfRevoke: "unconfirmed" | "refused", answer: () => Promise<AdmissionResult>, gatewayKey: boolean) {
  const fixture = await installedMember("win32");
  if (gatewayKey) {
    const folder = join(resolveHostInstallPaths(fixture.context.environment, "").cairnState, "model-gateway");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "client-key"), "fixture-key\n");
  }
  const tools = join(fixture.context.environment.LOCALAPPDATA!, "Cairn", "tools");
  const node = join(tools, "node-v22.23.4", "node.exe");
  await mkdir(join(tools, "node-v22.23.4"), { recursive: true });
  await writeFile(node, "bundled node");
  const config = parseExistingConfig(await readFile(fixture.paths.configPath, "utf8"), fixture.paths.configPath);
  const { secret } = parseMachineCredential(JSON.parse(await readFile(fixture.paths.credentialPath, "utf8")));
  const server = await replyPeer(fixture, (socket, requestId, key) => socket.end(`${JSON.stringify(signedReply(requestId,
    selfRevoke === "refused" ? { kind: "refused", reason: "gateway-role" } : { kind: "unconfirmed" }, key))}\n`));
  const probes: AdmissionProbeInputs[] = [];
  const scripts: string[] = [];
  const context: UninstallContext = { ...memberUninstallContext(fixture), clock: fixture.clock, runningProgram: node, runningProcess: { pid: 4321, parent: 99 },
    removeAfterExit: script => { scripts.push(script); return Promise.resolve(); }, admission: inputs => { probes.push(inputs); return answer(); } };
  try { return { code: await runUninstallCommand(["--yes"], context), output: fixture.output, probes, scripts, config, secret }; }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); await fixture.close(); }
}

void test("member uninstall finishes when the host does not recognize the credential", async () => {
  const run = await uninstallAfterSelfRevoke("unconfirmed", () => Promise.resolve({ kind: "denied" }));
  assert.equal(run.code, 0, run.output.join("\n"));
  const line = "Host does not recognize this credential. If it lists member-node, run there: cairn revoke member-node";
  assert.equal(run.output.filter(printed => printed === line).length, 1, run.output.join("\n"));
  assert.equal(run.output.some(printed => printed.startsWith("Registry ") || printed.includes("host cleanup unconfirmed")), false);
  assert.equal(run.scripts.length, 1);
  assert.equal(run.probes.length, 1);
  const { url, nodeId, secret, forkCommit, daemonProtocolVersion } = run.probes[0]!;
  assert.deepEqual({ url, nodeId, secret, forkCommit, daemonProtocolVersion }, { url: run.config.connector!.uplink.url, nodeId: "member-node", secret: run.secret,
    forkCommit: run.config.connector!.daemon.forkCommit, daemonProtocolVersion: run.config.connector!.daemon.protocolVersion });
});

void test("member uninstall with a gateway key says host cleanup is unconfirmed after a denial", async () => {
  const run = await uninstallAfterSelfRevoke("unconfirmed", () => Promise.resolve({ kind: "denied" }), true);
  assert.equal(run.code, 0, run.output.join("\n"));
  const line = "The host's balancers may still list this machine's gateway key: host cleanup unconfirmed.";
  assert.equal(run.output.filter(printed => printed === line).length, 1, run.output.join("\n"));
  assert.equal(run.scripts.length, 1);
});

for (const answer of ["admitted", "revoked", "unavailable", "unconfirmed", "thrown"] as const) void test(`member uninstall still refuses when the host probe is ${answer}`, async () => {
  const run = await uninstallAfterSelfRevoke("unconfirmed", () => answer === "thrown" ? Promise.reject(new Error("probe failed"))
    : Promise.resolve(answer === "admitted" ? { kind: answer, nodeId: "member-node" } : answer === "unconfirmed" ? { kind: answer, reason: "timeout" } : { kind: answer }));
  assert.equal(run.code, 1, run.output.join("\n"));
  assert.equal(run.probes.length, 1);
  assert.equal(run.scripts.length, 0);
  assert.ok(run.output.includes("Registry unconfirmed: member-node"), run.output.join("\n"));
});

void test("member uninstall never probes the host after a refused self-revoke", async () => {
  const run = await uninstallAfterSelfRevoke("refused", () => Promise.resolve({ kind: "denied" }));
  assert.equal(run.code, 1, run.output.join("\n"));
  assert.equal(run.probes.length, 0);
  assert.equal(run.scripts.length, 0);
  assert.ok(run.output.includes("Registry refused: member-node"), run.output.join("\n"));
});
