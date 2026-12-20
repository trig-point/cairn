import assert from "node:assert/strict";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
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

for (const mode of ["missing", "malformed", "wrong-secret", "tampered-result", "tampered-source"] as const) void test(`a forged ${mode} committed reply stays unconfirmed`, async () => {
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
});

for (const [kind, elapsed, status] of [
  ["committed", 0, "revoked"], ["committed", 32_000, "revoked"], ["committed", 90_001, "unconfirmed"],
  ["refused", 0, "refused"], ["refused", 30_000, "unconfirmed"], ["unconfirmed", 0, "unconfirmed"],
] as const) void test(`member uninstall reports Registry ${status} for ${kind} at ${elapsed} ms`, async (testContext) => {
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
});
