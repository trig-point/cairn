import { paneProbeFields } from "../../../test-support/codex-version-probe.mts";
import assert from "node:assert/strict";
import { appendFile, chmod, cp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { ActionExecutor, ConnectorFence, deleteAgentIdentity, loadSpawnRelayKey, readAgentIdentities, recordAgentIdentity,
  relaunchAgentIdentity, startSpawnRelayListener, UnwrittenResumeFenceError } from "@cairn/connector";
import { configSchema, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { HerdrDaemonClient } from "@cairn/herdr-client";
import { setImmediate } from "node:timers";
import type WebSocket from "ws";
import { CONNECTOR_PROTOCOL_VERSION, type ConnectorJoinFrame, connectorJoinSchema, defaultMachineName, decodeMachineSubprotocol, FLEET_REFUSAL_HEADER, JOIN_CLOSE, JOIN_LABEL_SUBPROTOCOL } from "@cairn/contract/fleet";
import { runMachineRenameCommand } from "../src/machine-rename.ts";
import { joinComparisonValue } from "@cairn/contract/fleet-revocation";
import { MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS } from "@cairn/contract/install-config";
import type { AdmissionSocketFactory } from "../src/admission-probe.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";
import { runInstall, runInstallCommand, runMemberInstall, runUninstallCommand, memberAdmitLine } from "./support/isolated-install-commands.mts";
import { installCommandResult } from "../src/install-command-result.ts";
import type { RegistrationRecord } from "../src/mcp-registration-record.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { setupAdmissionWaiting } from "../src/member-handoff-guard.ts";
import { withOwnCommandGroup } from "../src/member-herdr-take-over.ts";
import { checkSetupMember } from "../src/setup-member-runtime.ts";
import { checkMemberPaths } from "../src/member-install-materials.ts";
import { agentDesk, memberFixture, memberRequest, memberUninstallContext, treeBytes } from "./member-install-fixture.mts";
import { deadSocket, filesNamingOldRelease, fixtureCliResolver, liveSocket, SOCKET_FIXTURE_PARENT } from "./host-install-fixture.mts";
import type { MemberInstallContext } from "../src/member-install-types.ts";
import type { InstallOutcome, InstallRecord, MemberHerdrRead } from "../src/install-shared-types.ts";
import { digest, readInstallRecord } from "../src/host-install-record.ts";
import { parseEffectiveMemberConfigText } from "../src/member-config-render.ts";
import { assertPrivateFixture } from "../../../test-support/private-directory.mts";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { receiptPath } from "@cairn/contract/install-receipt";
import type { ConfigEnvironment } from "@cairn/contract/config";

const posixModes = { skip: process.platform === "win32" ? "Windows ACLs do not implement POSIX permission bits" : false };
const launchdOnly = { skip: process.platform === "win32" ? "This case inspects macOS launchd service definitions" : false };

type Fixture = Awaited<ReturnType<typeof memberFixture>>;
async function sandbox(body: (fixture: Fixture) => Promise<void>, parent?: string): Promise<void> { const fixture = await memberFixture(undefined, parent); try { await body(fixture); } finally { await fixture.close(); } }
function refusalReason(outcome: InstallOutcome): string {
  assert.equal(outcome.status, "refused");
  return outcome.reason;
}
async function installed(fixture: Fixture, printAdmitLine = false) {
  assert.match(refusalReason(await runMemberInstall({ ...memberRequest, printAdmitLine }, fixture.context)), /not admitted/u);
}
async function admitted(fixture: Fixture) {
  fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
  const result = await runMemberInstall(memberRequest, fixture.context);
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
}
async function assertTreeUnchanged(fixture: Fixture, before: Record<string, string>): Promise<void> { assert.equal(JSON.stringify(await treeBytes(fixture.root)) === JSON.stringify(before), true, "member tree changed"); }
async function config(fixture: Fixture) { return JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as import("@cairn/contract/config").CairnConfigInput; }
const rerun = { role: "member" as const, overwrite: false };
const restoreSession = "a9ff883d-d037-4789-b9b9-c03cd5decfd5";

function attachedAgent(name: string, paneId: string, kind: string, cwd: string, sessionId = restoreSession) {
  return { name, pane_id: paneId, terminal_id: "before-" + paneId, cwd, workspace_id: "w1", agent_status: "idle", agent: kind,
    agent_session: { source: `herdr:${kind}`, agent: kind, kind: "id", value: sessionId } };
}

async function nextMemberRelease(fixture: Fixture, directory = "next-release"): Promise<string> {
  const repositoryRoot = join(fixture.root, directory);
  await cp(fixture.context.repositoryRoot, repositoryRoot, { recursive: true });
  return repositoryRoot;
}

/** A rerun naming another pinned Herdr binary, one of the changes that restarts Herdr's service. */
/** A rerun that moves Herdr to another program, so it replaces Herdr and carries the consent that needs. */
async function herdrUpgrade(fixture: Fixture, directory = "herdr-next"): Promise<typeof rerun & { herdr: string; restartHerdr: true }> {
  const herdr = join(fixture.root, directory, process.platform === "win32" ? "herdr.exe" : "herdr");
  await mkdir(dirname(herdr), { recursive: true });
  await writeFile(herdr, "", { mode: 0o755 });
  // Test contract corrected because: replacing Herdr now needs --restart-herdr consent (CAI-5864).
  return { ...rerun, herdr, restartHerdr: true };
}

void test("member install runs the model registry helper in merge mode", async () => sandbox(async (fixture) => {
  const helper = join(fixture.paths.home, ".claude", "bin", "install-models-env.mts");
  const receipt = join(fixture.paths.home, "registry-helper-receipt.json");
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
      arguments: process.argv.slice(2),
      home: process.env.HOME,
      configHome: process.env.XDG_CONFIG_HOME,
    }));
  `);
  fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
  const result = await runMemberInstall(memberRequest, fixture.context);
  assert.equal(result.status, "written");
  assert.equal(result.modelRegistry, "installed");
  assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), {
    arguments: [],
    home: fixture.paths.home,
    configHome: fixture.context.environment.XDG_CONFIG_HOME,
  });
}));

void test("member install reports a skipped registry when agent-config is absent", async () => sandbox(async (fixture) => {
  fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
  const result = await runMemberInstall(memberRequest, fixture.context);
  assert.equal(result.status, "written");
  assert.equal(result.modelRegistry, "skipped");
  assert.equal((await readInstallRecord(fixture.paths.recordPath, [])).modelRegistry, "skipped");
  assert.deepEqual(fixture.warnings.filter(line => line.startsWith("Model registry")), [
    "Model registry not installed: agent-config helper is missing",
  ]);
  const before = await treeBytes(fixture.root);
  const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: async (source: string, destination: string) => {
    assert.notEqual(destination, fixture.paths.recordPath, "a steady skipped rerun must not republish the record");
    await nodeConfigWriteOperations.commitReplacing(source, destination);
  } };
  const rerunResult = await runMemberInstall(rerun, { ...fixture.context, writeOperations });
  assert.equal(rerunResult.status, "written", rerunResult.status === "refused" ? rerunResult.reason : "");
  await assertTreeUnchanged(fixture, before);
}));

void test("member install refuses when the model registry helper fails", async () => sandbox(async (fixture) => {
  const helper = join(fixture.paths.home, ".claude", "bin", "install-models-env.mts");
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, "process.exitCode = 7;\n");
  fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
  const result = await runMemberInstall(memberRequest, fixture.context);
  assert.match(refusalReason(result), /^Model registry install failed: install-models-env\.mts exited 7\. Log: /u);
}));

void test("terminal member refresh names the connector and retry after startup expires", launchdOnly, async (context) => {
  const fixture = await memberFixture("darwin");
  context.after(fixture.close);
  await admitted(fixture);
  const initial = fixture.clock.now();
  let replaced = false;
  let immediateReads = 0;
  fixture.launchctl.control.afterBootstrap = (name) => {
    if (name === "cairn.connector") replaced = true;
    return Promise.resolve();
  };
  await writeFile(join(fixture.context.repositoryRoot, "packages", "connector", "dist", "bin.js"), "replacement connector\n");
  const result = await runMemberInstall(rerun, { ...fixture.context, progress: { isTerminal: true, write: () => undefined }, member: {
    ...fixture.context.member, manager: { ...fixture.launchctl.manager, inspect: async (target) => {
      const state = await fixture.launchctl.manager.inspect(target);
      if (!replaced || state.name !== "cairn.connector" || state.status !== "present") return state;
      // End a wait using the wrong clock without making the fixture wait for that clock's ceiling.
      const wrongClock = fixture.clock.now() === initial && ++immediateReads > 2;
      return { ...state, running: wrongClock };
    } },
  } });
  assert.equal(fixture.clock.now() - initial, MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS);
  assert.match(refusalReason(result), /member-services-unconfirmed: cairn\.connector did not start \(present-loaded\).*same member install rerun/u);
});

function terminalWaitStart(mode: string, now: number, approvalStarted: number, browserWait: { started: number; ended: number }): number {
  if (mode === "ack") Object.assign(browserWait, { started: approvalStarted, ended: now });
  if (mode !== "fallback") return approvalStarted;
  assert.deepEqual([browserWait.ended > 0, now], [true, browserWait.ended], "The fallback shares the browser deadline.");
  return browserWait.started;
}

function assertJoinRefusal(outcome: Awaited<ReturnType<typeof runMemberInstall>>, stopped: boolean, mode: string): void {
  if (outcome.status !== "refused") return;
  assert.doesNotMatch(outcome.reason, /denied/iu);
  if (stopped) assert.equal(outcome.admissionKind, "join-stopped", mode);
}

void test("member join keeps the acknowledged code through retries and stops at admission, cancellation or the shared deadline", async () => {
  const browserOrigin = `https://${(JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as { dns: { name: string } }).dns.name}`;
  for (const [osHostname, expected] of [["build-box", "build-box"], ["  Lab 🐈 Box  .local", "Lab  Box"], ["🐈.local", "member-node"], ["", "member-node"], ["a".repeat(65), "member-node"]]) assert.equal(defaultMachineName(osHostname!, "member-node"), expected);
  const browserWait = { started: -1, ended: -1 };
  for (const mode of ["approval-redial", "ack", "fallback", "approved", "lost-ack", "join-too-soon", "join-queue-full", "503", "mismatch", "malformed", "empty", "old-host", "join-refused", "silent", "cancel", "admitted", "join-error", "fallback-stopped", "already-admitted", "denied-later", "expired-later", "identity-change"] as const) await sandbox(async (fixture) => {
    const abort = new AbortController();
    const dials: number[] = []; const submissions: ConnectorJoinFrame[] = []; const pending = new Set<string>(); const events: string[] = [];
    let active = 0; let polls = 0; let comparisonValue = ""; let approvalStarted = 0; let consumed = false;
    const socket: AdmissionSocketFactory = (url, protocols) => {
      const joining = new URL(url).pathname === "/join";
      if (joining) dials.push(fixture.clock.now()); else { polls++; if (polls === 1) fixture.clock.step(1_000); }
      const peer = new EventEmitter() as EventEmitter & { send(text: string): void; terminate(): void };
      active++; Object.assign(peer, { protocol: JOIN_LABEL_SUBPROTOCOL, terminate: () => { active--; } });
      const subscribe = peer.on.bind(peer);
      if (joining && mode === "join-error") peer.on = () => { peer.on = subscribe; throw new Error("join transport setup failed"); };
      const secret = decodeMachineSubprotocol(protocols[1]!)!;
      comparisonValue = joinComparisonValue(secret);
      peer.send = (text) => {
        if (!joining) { queueMicrotask(() => peer.emit("message", Buffer.from(JSON.stringify({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "member-node", fence: 1 })))); return; }
        submissions.push(connectorJoinSchema.parse(JSON.parse(text))); pending.add(secret);
        queueMicrotask(() => {
          if (mode === "cancel") { abort.abort(); return; }
          if (mode === "already-admitted" || (mode === "approval-redial" && dials.length > 1)) { consumed = true; peer.emit("close", JOIN_CLOSE["already-admitted"].code); return; }
          if (mode === "fallback-stopped" || (["denied-later", "expired-later"].includes(mode) && dials.length > 1)) { peer.emit("close", JOIN_CLOSE["join-refused"].code); return; }
          if (mode === "silent" || mode === "admitted") return;
          if (mode === "lost-ack" && dials.length === 1) { peer.emit("close", 1006); return; }
          if ((mode === "join-too-soon" || mode === "join-queue-full") && dials.length === 1) { peer.emit("close", JOIN_CLOSE[mode].code); return; }
          const frame = { type: "connector.join.pending", requestId: (mode === "identity-change" && dials.length > 1 ? "2" : "1").repeat(32), comparisonValue: mode === "mismatch" ? "0000-0000-0000-0000" : comparisonValue };
          peer.emit("message", Buffer.from(mode === "malformed" ? "{" : mode === "empty" ? "" : JSON.stringify(frame)));
          peer.emit("message", Buffer.from(JSON.stringify(frame)));
        });
      };
      (mode === "join-error" && !joining ? setImmediate : queueMicrotask)(() => {
        if ((!joining && (!consumed && (!["admitted", "approved"].includes(mode) || submissions.length === 0))) || mode === "old-host" || (mode === "503" && dials.length === 1)) peer.emit("unexpected-response", {}, { statusCode: joining && mode === "503" ? 503 : 403, headers: { [FLEET_REFUSAL_HEADER]: "denied" }, resume() {} });
        else if (mode === "join-refused") peer.emit("close", JOIN_CLOSE[mode].code);
        else peer.emit("open");
      });
      return peer as unknown as WebSocket;
    };
    const member = { ...fixture.context.member }; delete member.admission;
    if (mode === "ack") assert.equal(await runMachineRenameCommand(["rename", "Quiet Workshop"], { environment: fixture.context.environment, print: () => undefined, warn: assert.fail }), 0);
    const outcome = await runMemberInstall({ ...memberRequest, printAdmitLine: ["fallback", "fallback-stopped"].includes(mode), ...(mode === "ack" ? { browserOrigin } : {}) }, { ...fixture.context, print: line => { fixture.output.push(line); events.push(line); approvalStarted = line.startsWith("Code:") ? fixture.clock.now() : approvalStarted; },
      progress: { isTerminal: true, write: text => events.push(text) }, member: { ...member, socket, signal: abort.signal } });
    const browserLines = ["ack", "approved", "lost-ack", "join-too-soon", "join-queue-full", "503", "approval-redial", "denied-later", "expired-later", "identity-change"].includes(mode);
    const stopped = ["mismatch", "malformed", "empty", "old-host", "join-refused", "join-error", "denied-later", "expired-later", "identity-change"].includes(mode);
    assert.deepEqual(fixture.output.filter(line => line.includes("Code:")), browserLines ? [`Code: ${comparisonValue}`] : [], mode);
    assert.deepEqual(fixture.output.filter(line => line.startsWith("Approve this machine")), browserLines ? [mode === "ack" ? `Approve this machine at ${browserOrigin}` : "Approve this machine in the host's Cairn web app."] : [], mode);
    approvalStarted = terminalWaitStart(mode, fixture.clock.now(), approvalStarted, browserWait);
    assert.ok(dials.length >= (["lost-ack", "join-too-soon", "join-queue-full", "503", "approval-redial", "denied-later", "expired-later", "identity-change"].includes(mode) ? 2 : 1), mode); assert.ok(fixture.clock.now() <= approvalStarted + 600_000 && dials.every((at, index) => at < approvalStarted + 600_000 && (index === 0 || at - dials[index - 1]! > 2_000)), mode);
    assert.deepEqual(submissions, submissions.map(() => ({ ...submissions[0], machineName: defaultMachineName(hostname(), memberRequest.nodeId!) })), mode);
    assert.deepEqual([pending.size, submissions[0]?.machineLabel], [submissions.length > 0 ? 1 : 0, mode === "ack" ? "Quiet Workshop" : undefined], mode);
    assert.deepEqual([fixture.output.some(line => line.startsWith("cairn admit ")), fixture.output.some(line => line.includes([...pending][0] ?? "missing-credential"))], [["fallback", "fallback-stopped"].includes(mode), ["fallback", "fallback-stopped"].includes(mode)], mode);
    assert.equal(outcome.status, ["admitted", "approved", "already-admitted", "approval-redial"].includes(mode) ? "written" : "refused", mode);
    assert.deepEqual(fixture.output.filter(line => line.includes("Rerun with --print-admit-line")), stopped ? ["Rerun with --print-admit-line for terminal approval."] : [], mode);
    if (stopped) assert.ok(fixture.clock.now() < 60_000, mode);
    if (!["cancel", "admitted", "approved", "already-admitted", "approval-redial"].includes(mode) && !stopped) { assert.equal(fixture.clock.now(), ["fallback-stopped", "silent"].includes(mode) ? 60_000 : approvalStarted + 600_000, mode); assert.ok(polls > 1, mode); }
    assertJoinRefusal(outcome, stopped, mode);
    if (browserLines) assert.equal(events[events.indexOf(`Code: ${comparisonValue}`) - 2], "\n", mode);
    assert.equal(active, 0, mode); assert.equal(fixture.clock.pendingTimers(), 0, mode);
  });
});

void test("member admission refusals retain their structured kind", async () => {
  for (const kind of ["denied", "unconfirmed", "unavailable", "revoked"] as const) await sandbox(async (fixture) => {
    fixture.control.admission = kind === "unconfirmed" ? { kind, reason: "timeout" } : { kind };
    const outcome = await runMemberInstall(memberRequest, fixture.context);
    assert.equal(outcome.status, "refused");
    assert.equal(outcome.status === "refused" ? outcome.admissionKind : undefined, kind);
  });
});

for (const present of ["claude", "codex", "neither"]) void test(`macOS member installs with ${present} agent CLI`, launchdOnly, async () => sandbox(async (fixture) => {
  fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
  const before = await treeBytes(fixture.root);
  fixture.launchctl.control.resolveCli = (command) => command === "agy" ? fixtureCliResolver(command) : Promise.resolve(["claude", "codex"].includes(command) && command !== present
    ? { found: false, command, detail: "not installed" }
    : { found: true, command, directory: dirname(process.execPath) });
  const result = await runMemberInstall(memberRequest, { ...fixture.context, member: { ...fixture.context.member,
    resolveCli: fixture.launchctl.control.resolveCli,
  } });
  if (present === "neither") {
    assert.match(refusalReason(result), /Claude Code or Codex is required/u);
    await assertTreeUnchanged(fixture, before);
    assert.equal(fixture.launchctl.loaded.size, 0);
  } else {
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    assert.deepEqual((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).agentKinds, [present]);
    fixture.launchctl.control.resolveCli = fixtureCliResolver;
    const both = { ...fixture.context, member: { ...fixture.context.member, resolveCli: fixture.launchctl.control.resolveCli } };
    // Test contract corrected because: an agent CLI added in a folder Herdr already has renders the same definition, so it is no Herdr change (CAI-5889).
    assert.equal((await runMemberInstall(rerun, both)).status, "written");
    assert.deepEqual((JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).agentKinds, ["claude", "codex"]);
  }
}));

void test("member refusal names every unsafe secret directory and mode without changing materials or services", posixModes, async () => sandbox(async (fixture) => {
  const directories = [fixture.paths.cairnState, dirname(fixture.paths.credentialPath)];
  for (const [index, path] of directories.entries()) {
    await mkdir(path, { recursive: true });
    await chmod(path, index === 1 ? 0o750 : 0o755);
  }
  const before = await treeBytes(fixture.root);
  const reason = refusalReason(await runMemberInstall(memberRequest, fixture.context));
  for (const [index, path] of directories.entries()) {
    const mode = index === 1 ? "0750" : "0755";
    assert.ok(reason.includes(`${path}: mode ${mode}, run chmod 700 '${path}'`), reason);
    assert.equal((await stat(path)).mode & 0o777, index === 1 ? 0o750 : 0o755);
  }
  assert.match(reason, /no material or service changes were made/u);
  await assertTreeUnchanged(fixture, before);
  assert.equal(fixture.keyCalls.length, 0);
  assert.equal(fixture.launchctl.calls.length, 0);
}));

void test("Windows member path checks ignore POSIX directory permission bits", async () => sandbox(async (fixture) => {
  for (const path of [fixture.paths.cairnState, dirname(fixture.paths.credentialPath)]) {
    await mkdir(path, { recursive: true });
    await chmod(path, 0o755);
  }
  const problems: string[] = [];
  await checkMemberPaths(fixture.paths, "win32", problems);
  assert.deepEqual(problems, []);
}));

void test("member mints one durable local credential and exactly herdr then connector without a corpus task", async () => sandbox(async (fixture) => {
  await installed(fixture, true);
  const credential = JSON.parse(await readFile(fixture.paths.credentialPath, "utf8")) as { nodeId: string; secret: string };
  assert.equal(credential.nodeId, memberRequest.nodeId);
  assert.match(credential.secret, /^[A-Za-z0-9_-]{43}$/u);
  await assertPrivateFixture(fixture.paths.credentialPath, "file");
  await assertPrivateFixture(dirname(fixture.paths.credentialPath), "directory");
  await assertPrivateFixture(fixture.paths.recordPath, "file");
  assert.equal(fixture.keyCalls.length, 0);
  const raw = await config(fixture);
  assert.equal(raw.sidecar.fleet, undefined);
  assert.equal(raw.connector?.uplink.credentialPath, fixture.paths.credentialPath);
  assert.equal(raw.connector?.corpusMcpHost?.serverPath, join(fixture.context.repositoryRoot, "packages/mcp/dist/server.mjs"));
  if (fixture.windows !== undefined) assert.deepEqual(fixture.windows.scheduler.operations, ["register cairn.herdr", "register cairn.connector"]);
  else {
    const bootstraps = fixture.launchctl.calls.filter((call) => call[1] === "bootstrap").map((call) => call[3]?.split("/").at(-1));
    assert.deepEqual(bootstraps, ["cairn.herdr.plist", "cairn.connector.plist"]);
  }
  assert.deepEqual([...fixture.launchctl.loaded].sort(), ["cairn.connector", "cairn.herdr"]);
  const command = fixture.output.filter((line) => line.startsWith("cairn admit "));
  assert.equal(command.length, 1);
  assert.equal(command[0] === memberAdmitLine("research-node", "member-node", credential.secret), true, "host transfer command differs from the flag-safe form");
  assert.doesNotMatch(fixture.output.join("\n"), /Add this deploy key|Allow write access/u);
  assert.match(fixture.warnings.join("\n"), /stdout is not a terminal/u);
  assert.ok(fixture.output.includes("The admit line contains a machine credential. Keep it private."));
  assert.doesNotMatch(fixture.output.join("\n"), /single.use|expir/iu);
  assert.equal(Object.values(await treeBytes(fixture.root)).filter((text) => Buffer.from(text, "base64").includes(credential.secret)).length, 1);
  assert.equal(fixture.output.filter((line) => line.includes(credential.secret)).length, 1);
}));

void test("recorded rerun keeps credential and stored review choice; admitted rerun omits transfer and changes no jobs", async () => sandbox(async (fixture) => {
  const browserOrigin = `https://${["browser", "example", "test"].join(".")}`;
  assert.match(refusalReason(await runMemberInstall({ ...memberRequest, browserOrigin }, fixture.context)), /not admitted/u);
  assert.equal((await config(fixture)).connector?.uplink.browserOrigin, browserOrigin);
  const originalCredential = await readFile(fixture.paths.credentialPath, "utf8");
  const operations = fixture.windows?.scheduler.operations.length
    ?? fixture.launchctl.calls.filter((call) => ["bootstrap", "bootout"].includes(call[1]!)).length;
  fixture.output.length = 0;
  fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
  const result = await runMemberInstall(rerun, fixture.context);
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.equal((await config(fixture)).connector?.uplink.browserOrigin, browserOrigin);
  assert.equal(await readFile(fixture.paths.credentialPath, "utf8") === originalCredential, true, "durable credential changed");
  assert.equal(fixture.windows?.scheduler.operations.length
    ?? fixture.launchctl.calls.filter((call) => ["bootstrap", "bootout"].includes(call[1]!)).length, operations);
  assert.equal(fixture.output.filter((line) => line.startsWith("cairn admit ")).length, 0);
  assert.match(fixture.output.join("\n"), /research-node/u);
}));

void test("a member install with a review data host writes only the data host node, and the config validates", async () => sandbox(async (fixture) => {
  assert.match(refusalReason(await runMemberInstall({ ...memberRequest, reviewDataHost: "review-data-node" }, fixture.context)), /not admitted/u);
  const raw = await config(fixture);
  assert.deepEqual(raw.reviewHistory, { dataHostNodeId: "review-data-node" });
  assert.equal(configSchema.safeParse(raw).success, true);
  assert.equal(fixture.output.some((line) => line.startsWith("Review history not set up")), false);
}));

void test("a member upgrade keeps a hand-written review history section byte-identical and refuses a silent data host change", async () => sandbox(async (fixture) => {
  await admitted(fixture);
  const judge = join(fixture.root, "judge");
  const section = { dataHostNodeId: "review-data-node", subscriptionJudge: { command: join(judge, "claude"), fingerprint: "a".repeat(64), profile: join(judge, "profile"), registryPath: join(judge, "registry.json") } };
  const handWritten = JSON.stringify({ ...await config(fixture), reviewHistory: section }, null, 2) + "\n";
  await writeFile(fixture.paths.configPath, handWritten);
  const block = /"reviewHistory": \{[\s\S]*?\n {2}\}/u.exec(handWritten)![0];
  const upgradedContext = { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture) };
  fixture.output.length = 0;
  const upgraded = await runMemberInstall(rerun, upgradedContext);
  assert.equal(upgraded.status, "written", upgraded.status === "refused" ? upgraded.reason : "");
  assert.equal(fixture.output.some((line) => line.startsWith("Review history not set up")), false);
  const after = await readFile(fixture.paths.configPath, "utf8");
  assert.equal(after.includes(block), true, "reviewHistory section changed");
  assert.deepEqual((await config(fixture)).reviewHistory, section);
  assert.match(refusalReason(await runMemberInstall({ ...rerun, reviewDataHost: "other-data-node" }, upgradedContext)),
    /reviewHistory\.dataHostNodeId requires --overwrite/u);
  assert.equal(await readFile(fixture.paths.configPath, "utf8"), after);
}));

void test("an overwrite that moves the review data host keeps the Codex judge setting", async () => sandbox(async (fixture) => {
  await admitted(fixture);
  const codexJudge = { command: join(fixture.root, "codex"), registryPath: join(fixture.root, "models.env") };
  await writeFile(fixture.paths.configPath, JSON.stringify({ ...await config(fixture),
    reviewHistory: { dataHostNodeId: "review-data-node", codexJudge } }));
  const moved = await runMemberInstall({ ...rerun, reviewDataHost: "other-data-node", overwrite: true }, fixture.context);
  assert.equal(moved.status, "written", moved.status === "refused" ? moved.reason : "");
  assert.deepEqual((await config(fixture)).reviewHistory, { dataHostNodeId: "other-data-node", codexJudge });
}));

void test("an overwrite that moves the review data host keeps the Claude judge setting", async () => sandbox(async (fixture) => {
  await admitted(fixture);
  const claudeJudge = { command: join(fixture.root, "claude"), registryPath: join(fixture.root, "models.env") };
  await writeFile(fixture.paths.configPath, JSON.stringify({ ...await config(fixture),
    reviewHistory: { dataHostNodeId: "review-data-node", claudeJudge } }));
  const moved = await runMemberInstall({ ...rerun, reviewDataHost: "other-data-node", overwrite: true }, fixture.context);
  assert.equal(moved.status, "written", moved.status === "refused" ? moved.reason : "");
  assert.deepEqual((await config(fixture)).reviewHistory, { dataHostNodeId: "other-data-node", claudeJudge });
}));

void test("an admitted member install that runs a second pass says review history is not set up once", async () => sandbox(async (fixture) => {
  const helper = join(fixture.paths.home, ".claude", "bin", "install-models-env.mts");
  const calls = join(fixture.paths.home, "registry-calls");
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(calls)}, "ran\\n");`);
  fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "host-node" };
  const result = await runMemberInstall(memberRequest, fixture.context);
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.equal((await config(fixture)).corpus?.canonicalNodeId, "host-node");
  const record = await readInstallRecord(fixture.paths.recordPath, []);
  const configText = parseEffectiveMemberConfigText(await readFile(fixture.paths.configPath, "utf8"), fixture.paths.configPath);
  assert.equal(record.memberApplication?.configDigest, digest(configText));
  assert.equal(await readFile(calls, "utf8"), "ran\n");
  assert.equal(record.modelRegistry, "installed");
  assert.equal(fixture.output.filter((line) => line === "Review history not set up: no --review-data-host given.").length, 1);
}));

void test("a member install with no review data host leaves the section absent and says so", async () => sandbox(async (fixture) => {
  await installed(fixture);
  assert.equal((await config(fixture)).reviewHistory, undefined);
  assert.equal(fixture.output.filter((line) => line === "Review history not set up: no --review-data-host given.").length, 1);
}));

void test("admission excludes a competing standalone install and rejects a stale guided result", async () => {
  for (const mode of ["standalone", "changed", "helper"] as const) await sandbox(async fixture => {
    const guidedSetup = mode !== "standalone";
    const registryHelper = join(fixture.paths.home, ".claude", "bin", "install-models-env.mts");
    if (mode === "changed") {
      await mkdir(dirname(registryHelper), { recursive: true });
      await writeFile(registryHelper, "process.exitCode = 6;");
    }
    let held: { release(): void } | undefined;
    const clock = Object.assign(fixture.clock, { wait: (milliseconds: number, signal: AbortSignal) => {
      held?.release();
      if (!signal.aborted) fixture.clock.step(milliseconds);
      return Promise.resolve();
    } });
    let observed: string | undefined;
    let wait: Parameters<typeof setupAdmissionWaiting>[1] | undefined;
    const result = await runMemberInstall(memberRequest, { ...fixture.context, member: {
      ...fixture.context.member, clock, guidedSetup, admission: async ({ deadline, nodeId, url, secret }) => {
        wait = [nodeId, url, memberRequest.reviewResearchHost!, secret];
        assert.equal(await setupAdmissionWaiting(fixture.context.environment, wait), guidedSetup && deadline !== undefined);
        if (guidedSetup && deadline === undefined) return { kind: "denied" };
        const attempt = await tryTakeRunLock(fixture.paths.lockPath);
        observed = attempt.kind;
        if (attempt.kind === "held" && mode === "helper") held = attempt.lock;
        else if (attempt.kind === "held") {
          try {
            const raw = await readFile(fixture.paths.recordPath, "utf8");
            await writeFile(fixture.paths.recordPath, raw + "\n");
          } finally { attempt.lock.release(); }
        }
        return { kind: "admitted", nodeId: "member-node" };
      },
    } });
    held?.release();
    assert.equal(observed, guidedSetup ? "held" : "busy");
    assert.ok(wait);
    assert.equal(await setupAdmissionWaiting(fixture.context.environment, wait), false);
    if (mode === "changed") {
      assert.match(refusalReason(result), /changed during admission/u);
      assert.equal(Object.hasOwn(await readInstallRecord(fixture.paths.recordPath, []), "modelRegistry"), false);
    } else assert.equal(result.status, "written");
  });
});

void test("standalone install holds exclusion through corpus registration", async () => sandbox(async fixture => {
  const attempts: string[] = [];
  const probe = async () => {
    const result = await tryTakeRunLock(fixture.paths.lockPath);
    attempts.push(result.kind);
    if (result.kind === "held") result.lock.release();
  };
  fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
  const result = await runInstall({ ...memberRequest, registerClaudeCorpus: true }, {
    ...fixture.context,
    repointAgentCorpus: async () => { await probe(); return []; },
    claudeCorpus: { read: () => Promise.resolve(undefined), run: async () => { await probe(); return 0; } },
  });
  assert.equal(result.status, "written");
  assert.deepEqual(attempts, ["busy", "busy"]);
}));

void test("immutable host changes refuse before secret-free or authenticated dial and any writes", async () => sandbox(async (fixture) => {
  await installed(fixture);
  const before = await treeBytes(fixture.root);
  let dials = 0;
  const context = { ...fixture.context, member: { ...fixture.context.member, preflight: () => { dials += 1; return Promise.resolve(true); } } };
  for (const url of ["wss://[::1]:8422/connector", "ws://127.0.0.1:9999/connector", "wss://127.0.0.1:8422/connector", "ws://127.0.0.1:8422/other"]) {
    const outcome = await runMemberInstall({ ...rerun, uplinkUrl: url, overwrite: true }, context);
    assert.equal(outcome.status, "refused");
    await assertTreeUnchanged(fixture, before);
  }
  assert.equal(dials, 0);
}));

void test("first-run missing identity, review host, endpoint, wrong Node and unavailable endpoint write nothing", async () => sandbox(async (fixture) => {
  const before = await treeBytes(fixture.root);
  for (const request of [{ ...memberRequest, browserOrigin: "" }, { ...memberRequest, browserOrigin: "https://browser/path" }, rerun, { role: "member" as const, overwrite: false, uplinkUrl: memberRequest.uplinkUrl!, reviewResearchHost: memberRequest.reviewResearchHost! }, { role: "member" as const, overwrite: false, nodeId: memberRequest.nodeId!, uplinkUrl: memberRequest.uplinkUrl! }, { role: "member" as const, overwrite: false, nodeId: memberRequest.nodeId!, reviewResearchHost: memberRequest.reviewResearchHost! }]) {
    assert.equal((await runMemberInstall(request, fixture.context)).status, "refused");
    await assertTreeUnchanged(fixture, before);
  }
  assert.equal((await runMemberInstall(memberRequest, { ...fixture.context, runningNodeVersion: "v24.0.0" })).status, "refused");
  fixture.control.preflight = false;
  assert.equal((await runMemberInstall(memberRequest, fixture.context)).status, "refused");
  await assertTreeUnchanged(fixture, before);
}));

for (const text of ["", "{", JSON.stringify({ nodeId: "other", secret: Buffer.from("runtime-invalid-secret").toString("base64url") })]) void test("existing empty, malformed or mismatched credential is never rotated", async () => sandbox(async (fixture) => {
  await mkdir(dirname(fixture.paths.credentialPath), { recursive: true, mode: 0o700 });
  await writeFile(fixture.paths.credentialPath, text, { mode: 0o600 });
  const before = await treeBytes(fixture.root);
  assert.equal((await runMemberInstall(memberRequest, fixture.context)).status, "refused");
  await assertTreeUnchanged(fixture, before);
}));

void test("unsafe mode, symlink and control-character credential refuse before writes with repair guidance", async (context) => sandbox(async (fixture) => {
  await installed(fixture);
  const original = await readFile(fixture.paths.credentialPath, "utf8");
  await context.test("POSIX mode", posixModes, async () => {
    await chmod(fixture.paths.credentialPath, 0o644);
    const before = await treeBytes(fixture.root);
    assert.equal((await runMemberInstall(rerun, fixture.context)).status, "refused");
    await assertTreeUnchanged(fixture, before);
    await chmod(fixture.paths.credentialPath, 0o600);
  });
  await context.test("file symlink", { skip: fileSymlinkSkip }, async () => {
    await rm(fixture.paths.credentialPath);
    const target = join(fixture.root, "foreign.json");
    await writeFile(target, original, { mode: 0o600 });
    await symlink(target, fixture.paths.credentialPath);
    const before = await treeBytes(fixture.root);
    assert.equal((await runMemberInstall(rerun, fixture.context)).status, "refused");
    await assertTreeUnchanged(fixture, before);
  });
}));

void test("a member rerun from a new release folder moves the saved MCP host bundle to it and leaves Herdr running", async () => sandbox(async (fixture) => {
  await admitted(fixture);
  const repositoryRoot = await nextMemberRelease(fixture);
  const stopCount = () => fixture.windows?.scheduler.operations.filter((operation) => operation === "replace cairn.herdr").length
    ?? fixture.launchctl.calls.filter((call) => call[1] === "bootout" && call[2]?.endsWith("/cairn.herdr")).length;
  const stopsBefore = stopCount();
  const second = await runMemberInstall(rerun, { ...fixture.context, repositoryRoot });
  assert.equal(stopCount(), stopsBefore, "Herdr's definition names no release folder, so a release-only rerun leaves it running");
  assert.equal(second.status, "written", second.status === "refused" ? second.reason : "");
  const moved = join(repositoryRoot, "packages", "mcp", "dist", "server.mjs");
  assert.equal((await config(fixture)).connector?.corpusMcpHost?.serverPath, moved);
  assert.ok(fixture.output.some((line) => line.includes("connector.corpusMcpHost.serverPath") && line.includes(moved)), fixture.output.join("\n"));
  assert.deepEqual(await filesNamingOldRelease(fixture.root, fixture.context.repositoryRoot, repositoryRoot), []);
}));

void test("a member refuses to move a running Herdr session before stopping it", launchdOnly, async () => sandbox(async (fixture) => {
  await admitted(fixture);
  const helper = join(fixture.paths.home, ".claude", "bin", "install-models-env.mts");
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, "process.exitCode = 6;");
  const before = await treeBytes(fixture.root);
  const operations = [...fixture.launchctl.calls.filter((call) => call[1] === "bootout")];
  assert.match(refusalReason(await runMemberInstall({ ...rerun, session: "next-session", overwrite: true }, fixture.context)), /Herdr would restart/u);
  await assertTreeUnchanged(fixture, before);
  // Test contract corrected because: a session change needs --restart-herdr first; the flagged path keeps the session guard (CAI-5864).
  const moved = await runMemberInstall({ ...rerun, session: "next-session", overwrite: true, restartHerdr: true }, fixture.context);
  assert.deepEqual(moved, { status: "refused", reason: "Herdr session or config home would change. Stop Herdr and retry." });
  await assertTreeUnchanged(fixture, before);
  assert.deepEqual(fixture.launchctl.calls.filter((call) => call[1] === "bootout"), operations);
}));

void test("CAI-6033: a dead Herdr socket from an earlier member does not block a fresh install, and a live listener still refuses", launchdOnly, async () => {
  await sandbox(async (fixture) => {
    const socket = join(fixture.paths.herdr, "herdr.sock");
    await deadSocket(socket);
    await admitted(fixture);
    assert.equal(decodeURIComponent(new URL(configSchema.parse(await config(fixture)).daemon.stateFeedUrl).pathname), socket);
  }, SOCKET_FIXTURE_PARENT);
  await sandbox(async (fixture) => {
    const socket = join(fixture.paths.herdr, "herdr.sock");
    const server = await liveSocket(socket);
    try {
      fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
      assert.match(refusalReason(await runMemberInstall(memberRequest, fixture.context)), /member-herdr-socket-owned-by-another-server/u);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  }, SOCKET_FIXTURE_PARENT);
});

async function startRestoreRelay(context: test.TestContext, fixture: Fixture,
  handlers: Pick<Parameters<typeof startSpawnRelayListener>[0], "resumeInPane" | "resumeReady">) {
  const saved = configSchema.parse(await config(fixture)).connector!;
  await mkdir(saved.paths.stateRoot, { mode: 0o700, recursive: true });
  const key = await loadSpawnRelayKey(saved.uplink.credentialPath, saved.paths.stateRoot);
  const listener = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(saved.paths.stateRoot), key,
    relay: () => assert.fail("unexpected spawn"), privateWindowsPipe: {}, ...handlers });
  context.after(async () => { await listener.close(); key.fill(0); });
}

function restoredHerdr(agents: readonly ReturnType<typeof attachedAgent>[], argv?: readonly string[]): MemberHerdrRead {
  return (method, paneId) => {
    const agent = agents.find(agent => agent.pane_id === paneId);
    if (method === "pane.process_info") return Promise.resolve({ process_info: {
      pane_id: paneId, shell_pid: 4242, foreground_process_group_id: 5150, foreground_processes: [{ pid: 5150, argv }],
    } });
    if (method === "pane.list") return Promise.resolve({ type: "pane_list", panes: agents });
    return Promise.resolve(method === "agent.list" ? { type: "agent_list", agents }
      : { type: "pane_info", pane: { pane_id: paneId, terminal_id: `after-${paneId}`, cwd: agent?.cwd, agent_session: agent?.agent_session } });
  };
}

void test("member replacement resumes saved sessions through the connector without claiming an answer", launchdOnly, async (context) => {
  const fixture = await memberFixture("darwin", "/tmp");
  context.after(fixture.close);
  await admitted(fixture);
  const cwd = join(fixture.paths.home, "lane work");
  const herdrConfig = join(fixture.paths.herdr, "config.toml");
  await mkdir(fixture.paths.herdr, { recursive: true });
  await writeFile(herdrConfig, "# user settings\n");
  const starts: { paneId: string }[] = [];
  const attempts = new Map<string, number>();
  const worker = attachedAgent("worker", "w1:p1", "claude", cwd);
  const retrying = attachedAgent("codex-worker", "w1:p2", "codex", cwd);
  const noAnswer = attachedAgent("no-answer", "w1:p3", "codex", cwd, "22222222-2222-4222-8222-222222222222");
  const refused = attachedAgent("refused", "w1:p4", "codex", cwd, "33333333-3333-4333-8333-333333333333");
  const exhausted = attachedAgent("exhausted", "w1:p5", "codex", cwd, "44444444-4444-4444-8444-444444444444");
  const expired = attachedAgent("expired", "w1:p6", "codex", cwd, "55555555-5555-4555-8555-555555555555");
  const exhaustionReported = Promise.withResolvers<void>();
  let readinessChecks = 0;
  await startRestoreRelay(context, fixture, { resumeReady: () => ++readinessChecks > 1, resumeInPane: async (target) => {
    assert.ok(readinessChecks > 1);
    const attempt = (attempts.get(target.name) ?? 0) + 1;
    attempts.set(target.name, attempt);
    if (target.name === expired.name) {
      await exhaustionReported.promise;
      fixture.clock.step(15_000);
      throw new UnwrittenResumeFenceError();
    }
    if (target.name === worker.name || target.name === exhausted.name || target.name === retrying.name && attempt <= 2) throw new UnwrittenResumeFenceError();
    if (target.name === refused.name) throw new Error("Session resume refused (stale-fence).");
    starts.push(target);
    if (target.name === noAnswer.name) throw new Error("Session resume is unconfirmed.");
    return "launch-settings-unavailable";
  } });
  fixture.launchctl.control.afterBootstrap = async name => {
    if (name === "cairn.herdr") assert.match(await readFile(herdrConfig, "utf8"), /resume_agents_on_restore\s*=\s*false/u);
  };
  const rerunContext: Fixture["context"] = { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture),
    print: line => {
      fixture.context.print?.(line);
      if (line.startsWith(`cairn lane resume ${exhausted.name} `)) exhaustionReported.resolve();
    },
    member: { ...fixture.context.member, herdrRead: restoredHerdr([worker, retrying, noAnswer, refused, exhausted, expired]) },
  };
  const result = await runMemberInstall(await herdrUpgrade(fixture), rerunContext);
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.deepEqual(starts.sort((left, right) => left.paneId.localeCompare(right.paneId)), [retrying, noAnswer].map(agent => ({
    type: "session.resume", kind: agent.agent, name: agent.name, paneId: agent.pane_id, terminalId: "after-" + agent.pane_id,
    cwd, sessionId: agent.agent_session.value, duringUpgrade: true, priorTerminalId: agent.terminal_id,
  })));
  assert.deepEqual(Object.fromEntries(attempts), { worker: 1, "codex-worker": 3, "no-answer": 1, refused: 1, exhausted: 3, expired: 1 });
  assert.equal(await readFile(herdrConfig, "utf8"), "# user settings\n");
  assert.deepEqual(fixture.output.filter(line => /^(Resume |cairn lane resume )/u.test(line)).sort(),
    [worker, noAnswer, refused, exhausted, expired].map(agent =>
      `cairn lane resume ${agent.name} --kind ${agent.agent} --pane ${agent.pane_id} --terminal after-${agent.pane_id} --cwd '${cwd}' --session ${agent.agent_session.value}`).sort());
  const command = installCommandResult(result);
  assert.equal(command.exitCode, 5);
  const printed = command.stderr.trimEnd().split("\n");
  assert.equal(printed.pop(), "5 agents need a manual resume.");
  assert.deepEqual(printed.sort(), [
    `herdr-resume-defaulted (${retrying.pane_id}): ${retrying.name}: launch-settings-unavailable`,
    ...[worker, noAnswer, refused, exhausted, expired].map(agent =>
      `herdr-resume-unconfirmed (${agent.pane_id}): ${agent.name}: ${agent === noAnswer ? "Session resume is unconfirmed"
        : agent === expired ? "Connector fence did not settle" : "Session resume refused (stale-fence)"}`),
  ].sort());

  noAnswer.agent_session.value = "invalid session reference";
  assert.match(refusalReason(await runMemberInstall(await herdrUpgrade(fixture, "another-herdr"), rerunContext)), /Cannot safely resume no-answer/u);
  assert.equal(attempts.get(noAnswer.name), 1);
  assert.equal(await readFile(herdrConfig, "utf8"), "# user settings\n");
});

void test("member replacement resumes a gemini lane with its bypass evidence instead of refusing the restart", launchdOnly, async (context) => {
  const fixture = await memberFixture("darwin", "/tmp");
  context.after(fixture.close);
  await admitted(fixture);
  const cwd = fixture.paths.home;
  const agent = attachedAgent("gemini-worker", "w1:p1", "agy", cwd);
  agent.agent_session.source = "herdr:antigravity_cli";
  const sent: unknown[] = [];
  await startRestoreRelay(context, fixture, { resumeReady: () => true, resumeInPane: target => { sent.push(target); return Promise.resolve(); } });
  const argv = ["/opt/agy/bin/agy", "--model", "gemini-4-neon", "--dangerously-skip-permissions", "--conversation", restoreSession];
  const result = await runMemberInstall(await herdrUpgrade(fixture), { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture),
    member: { ...fixture.context.member, herdrRead: restoredHerdr([agent], argv) } });
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.partialDeepStrictEqual(sent, [{ type: "session.resume", kind: "gemini", name: agent.name, paneId: agent.pane_id,
    terminalId: "after-w1:p1", cwd, sessionId: restoreSession, duringUpgrade: true, priorTerminalId: agent.terminal_id,
    legacySettings: { permissionMode: "bypass" } }]);
  assert.deepEqual(fixture.output.filter(line => /^Resume (sent|unconfirmed)/u.test(line)), [`Resume sent to ${agent.name}.`]);
});

void test("member replacement removes its temporary Herdr config when readiness fails",launchdOnly, async () => sandbox(async fixture => {
  await admitted(fixture);
  const herdrConfig = join(fixture.paths.herdr, "config.toml");
  let configAtBoot: string | undefined;
  fixture.launchctl.control.afterBootstrap = async name => {
    if (name === "cairn.herdr") configAtBoot = await readFile(herdrConfig, "utf8");
  };
  const agents = [attachedAgent("worker", "w1:p1", "claude", fixture.paths.home)];
  const outcome = await runMemberInstall(await herdrUpgrade(fixture), { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture),
    member: { ...fixture.context.member, readiness: () => Promise.resolve(false), herdrRead: restoredHerdr(agents) } });
  assert.equal(outcome.status, "refused");
  assert.match(configAtBoot ?? "", /resume_agents_on_restore\s*=\s*false/u);
  await assert.rejects(readFile(herdrConfig), { code: "ENOENT" });
}));

void test("a failed POSIX Herdr replace names --restart-herdr only while Herdr stays pending", launchdOnly, async () => {
  await sandbox(async fixture => {
    await admitted(fixture);
    fixture.launchctl.bootstrapFailureLabels.add("cairn.herdr");
    const reason = refusalReason(await runMemberInstall(await herdrUpgrade(fixture), { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture) }));
    assert.match(reason, /step=bootstrap; .*; rerun the same member install with --restart-herdr to recover/u);
  });
  await sandbox(async fixture => {
    await admitted(fixture);
    fixture.launchctl.bootstrapFailureLabels.add("cairn.connector");
    const reason = refusalReason(await runMemberInstall(rerun, { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture) }));
    assert.match(reason, /step=bootstrap/u, "the connector's replace failed");
    assert.doesNotMatch(reason, /rerun the same member install|--restart-herdr/u, "no Herdr is pending, so the message carries no hint");
  });
});

void test("member restore names each lane when the connector fence never settles", launchdOnly, async (context) => {
  const fixture = await memberFixture("darwin", "/tmp");
  context.after(fixture.close);
  await admitted(fixture);
  const cwd = fixture.paths.home;
  const agents = [attachedAgent("fence-pending", "w1:p1", "codex", cwd), attachedAgent("claude-pending", "w1:p2", "claude", cwd)];
  let attempts = 0;
  const samples: number[] = [];
  await startRestoreRelay(context, fixture, { resumeInPane: () => { attempts++; return Promise.resolve(); },
    resumeReady: () => { samples.push(fixture.clock.now()); return false; },
  });
  const result = await runMemberInstall(await herdrUpgrade(fixture), { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture), member: {
    ...fixture.context.member, herdrRead: restoredHerdr(agents),
  } });
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.equal(attempts, 0, "a never-ready connector received no resume requests");
  assert.ok(samples.length > 1);
  assert.equal(fixture.clock.now() - samples[0]!, 15_000);
  const command = installCommandResult(result);
  assert.equal(command.exitCode, 5);
  assert.deepEqual(command.stderr.trimEnd().split("\n"), [...agents.map(agent =>
    `herdr-resume-unconfirmed (${agent.pane_id}): ${agent.name}: Connector fence did not settle`), "2 agents need a manual resume."]);
});

void test("member restore retries after the fence rises at the Herdr launch write", launchdOnly, async (context) => {
  const fixture = await memberFixture("darwin", "/tmp");
  context.after(fixture.close);
  await admitted(fixture);
  const cwd = fixture.paths.home;
  const agent = attachedAgent("fenced-worker", "w1:p1", "codex", cwd);
  const legacyFlags = ["-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=high"];
  const pane = { pane_id: agent.pane_id, terminal_id: `after-${agent.pane_id}`, cwd };
  const identityPath = join(fixture.root, "identities.json");
  const socketPath = join(fixture.root, "daemon.sock");
  const steps: string[] = [];
  const launches: unknown[] = [];
  const unexpected = () => assert.fail("Unexpected member restore operation");
  async function reply(method: string, params: Readonly<Record<string, unknown>>) {
    if (method === "ping") return { type: "pong", protocol: 20, version: "fixture", capabilities: {} };
    if (method === "pane.get") return { type: "pane_info", pane };
    if (method === "agent.list") return { type: "agent_list", agents: [] };
    if (method === "pane.process_info") return { type: "pane_process_info", process_info: {
      shell_pid: 4242, foreground_process_group_id: 4242, foreground_processes: [{ pid: 4242, name: "bash" }],
    } };
    if (method === "pane.send_input") {
      const output = / > '([^']+[\\/]path)'/u.exec(String(params.text))?.[1] ?? assert.fail("Missing Codex probe path");
      await writeFile(output, paneProbeFields(process.execPath, cwd, { shellPath: "/usr/bin" }).join("\0"));
      return { type: "ok" };
    }
    assert.equal(method, "agent.start");
    steps.push("launch");
    launches.push([params.pane_id, params.args]);
    return { type: "agent_started", agent: { ...pane, agent_session: agent.agent_session } };
  }
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    createInterface({ input: socket }).once("line", (line: string) => {
      const { id, method, params } = JSON.parse(line) as { id: string; method: string; params: Readonly<Record<string, unknown>> };
      void reply(method, params).then(result => socket.end(`${JSON.stringify({ id, result })}\n`),
        (error: unknown) => socket.destroy(error instanceof Error ? error : new Error(String(error))));
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error === undefined ? resolve() : reject(error))));
  const nodeId = memberRequest.nodeId!;
  const daemon = new HerdrDaemonClient({ nodeId, stateFeedUrl: `unix://${socketPath}`, callDeadlineMs: BACKUP_TEST_HANG_CEILING_MILLISECONDS, maxReplyFrameBytes: 65_536 });
  daemon.setFeedGeneration(1);
  const link = { send: unexpected };
  const executor = new ActionExecutor({ nodeId, isCurrentLink: candidate => candidate === link,
    currentLaunchConnection: () => ({ link, generation: 1 }), maxBudgetMilliseconds: 60_000, maxOutstandingActions: 4,
    allowBypass: true, agentCliPresence: () => ({ codex: "present" }), seedTrust: () => Promise.resolve("already-trusted"),
    launchRoute: () => ({ accepted: true, managedRoute: { label: "Fixture", revision: "fixture" }, flags: [] }),
    sessionLister: { list: unexpected, find: () => Promise.resolve(true) },
    identities: { herdrSession: "default", read: () => readAgentIdentities(identityPath),
      record: (record, listed) => recordAgentIdentity(identityPath, record, listed), relaunch: request => relaunchAgentIdentity(identityPath, request),
      forget: async (id, launchId) => {
        assert.ok(launchId);
        assert.equal(await deleteAgentIdentity(identityPath, id, launchId), true);
        steps.push("cleanup");
        return true;
      },
      codexHookTrust: () => Promise.resolve({ flags: [], message: "Hooks trusted", reviewNotNeeded: true }),
      newClaudeSessionId: unexpected, openCodexThread: unexpected, openMuseSession: unexpected, archiveCodexThread: unexpected },
    client: { request: (node, method, params, expected, options) => daemon.request(node, method, params, expected, method !== "agent.start" ? options : {
      ...options, beforeWrite: async () => {
        await options?.beforeWrite?.();
        if (fence.readyFence === 1) {
          steps.push("fence rose before launch");
          fence.fenceReceived(link, { type: "connector.fence", nodeId, fence: 2 });
        }
      },
    }) },
  });
  context.after(() => executor.stop());
  const fence = new ConnectorFence({ outstanding: executor.fenceOutstandingSet, currentLink: () => link, sendAck: () => true, legId: () => "member" });
  executor.setFence(fence);
  fence.daemonGenerationChanged(1);
  fence.fenceReceived(link, { type: "connector.fence", nodeId, fence: 1 });
  await startRestoreRelay(context, fixture, { resumeReady: () => fence.readyFence !== undefined, resumeInPane: target => {
    const current = fence.readyFence ?? assert.fail("No fresh fence");
    steps.push(`resume at ${current}`);
    return executor.resumeInPane(target, current);
  } });
  const result = await runMemberInstall(await herdrUpgrade(fixture), { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture),
    member: { ...fixture.context.member, herdrRead: restoredHerdr([agent], ["node", "/npm/@openai/codex/bin/codex.js", "resume", agent.agent_session.value, ...legacyFlags, "--dangerously-bypass-approvals-and-sandbox", "-c", "unrelated=true"]) },
  });
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.deepEqual(steps, ["resume at 1", "fence rose before launch", "cleanup", "resume at 2", "launch"]);
  assert.deepEqual(launches, [[pane.pane_id, ["resume", agent.agent_session.value, "-c", "check_for_update_on_startup=false", "-c", "features.plugins=false", ...legacyFlags]]]);
  assert.equal(installCommandResult(result).stderr, `herdr-resume-defaulted (${agent.pane_id}): ${agent.name}: permission-defaulted\n`);
});

void test("member retry recovers the Herdr restore setting and keeps edits made during restart", launchdOnly, async () => sandbox(async fixture => {
  await admitted(fixture);
  const herdrConfig = join(fixture.paths.herdr, "config.toml");
  const original = "[session]\nresume_agents_on_restore = true\n";
  const userEdit = "\n# another setting\n[terminal]\ndefault_shell = '/bin/bash'\n";
  await mkdir(fixture.paths.herdr, { recursive: true });
  await writeFile(herdrConfig, original, { mode: 0o640 });
  fixture.launchctl.control.afterBootstrap = async name => {
    if (name === "cairn.herdr") await appendFile(herdrConfig, userEdit);
  };
  const agents = [attachedAgent("worker", "w1:p1", "claude", fixture.paths.home)];
  const repositoryRoot = await nextMemberRelease(fixture);
  const upgrade = await herdrUpgrade(fixture);
  const outcome = await runMemberInstall(upgrade, { ...fixture.context, repositoryRoot, writeOperations: { ...nodeConfigWriteOperations,
    commitReplacing: async (temporary, target) => {
      if (target === herdrConfig && (await readFile(temporary, "utf8")).includes("resume_agents_on_restore = true")) throw new Error("fixture cleanup failure");
      await nodeConfigWriteOperations.commitReplacing(temporary, target);
    } }, member: { ...fixture.context.member, readiness: () => Promise.resolve(false), herdrRead: restoredHerdr(agents) } });
  assert.match(refusalReason(outcome), /Herdr config restore failed/u);
  assert.match(await readFile(herdrConfig, "utf8"), /resume_agents_on_restore = false/u);
  const stops = fixture.launchctl.calls.filter(call => call[1] === "bootout").length;
  assert.equal((await runMemberInstall(upgrade, { ...fixture.context, repositoryRoot })).status, "written");
  assert.equal(fixture.launchctl.calls.filter(call => call[1] === "bootout").length, stops);
  assert.equal(await readFile(herdrConfig, "utf8"), original + userEdit);
  assert.equal((await stat(herdrConfig)).mode & 0o777, 0o640);
}));

void test("member upgrade of stopped Herdr reports and keeps the configured restore setting", launchdOnly, async () => sandbox(async fixture => {
  await admitted(fixture);
  const herdrConfig = join(fixture.paths.herdr, "config.toml");
  const original = "[session]\nresume_agents_on_restore = true\n";
  await mkdir(fixture.paths.herdr, { recursive: true });
  await writeFile(herdrConfig, original);
  fixture.launchctl.loaded.delete("cairn.herdr");
  let configAtBoot: string | undefined;
  fixture.launchctl.control.afterBootstrap = async name => {
    if (name === "cairn.herdr") configAtBoot = await readFile(herdrConfig, "utf8");
  };
  const outcome = await runMemberInstall(rerun, { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture) });
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal(configAtBoot, original);
  assert.ok(fixture.output.includes("Herdr was stopped. Its restore setting applies."));
}));

void test("Windows member replacement names Codex sessions whose hook trust cannot be verified", async context => {
  const fixture = await memberFixture("win32");
  context.after(fixture.close);
  await admitted(fixture);
  const agents = [attachedAgent("worker", "w1:p1", "codex", fixture.paths.home)];
  const outcome = await runMemberInstall({ ...await herdrUpgrade(fixture), overwrite: true }, { ...fixture.context, repositoryRoot: await nextMemberRelease(fixture),
    member: { ...fixture.context.member, herdrRead: () => Promise.resolve({ type: "agent_list", agents }) } });
  assert.match(refusalReason(outcome), /Windows Codex hook trust unverified in w1:p1 \(worker\)/u);
  assert.ok(fixture.windows!.scheduler.loaded.has("cairn.herdr"));
  assert.ok(!fixture.windows!.scheduler.operations.includes("replace cairn.herdr"));
  assert.ok(!fixture.output.some(line => line.startsWith("Resume sent")));
});

void test("member replacement accounts for saved sessions before holding native restore", async context => {
  const fixture = await memberFixture("win32", process.platform === "darwin" ? "/tmp" : undefined);
  context.after(fixture.close);
  await admitted(fixture);
  const worker = attachedAgent("worker", "w1:p1", "claude", fixture.paths.home);
  const saved = attachedAgent("saved", "w1:p2", "claude", fixture.paths.home);
  const read = restoredHerdr([worker]);
  const upgrade = await herdrUpgrade(fixture);
  const outcome = await runMemberInstall(upgrade, { ...fixture.context,
    member: { ...fixture.context.member, herdrRead: (method, paneId) => method === "pane.list"
      ? Promise.resolve({ type: "pane_list", panes: [worker, { ...saved, agent: null }] }) : read(method, paneId) } });
  assert.match(refusalReason(outcome), /Cannot safely resume claude session .* in w1:p2/u);
  assert.ok(!fixture.windows!.scheduler.operations.includes("replace cairn.herdr"));
  await assert.rejects(readFile(join(fixture.paths.herdr, "config.toml")), { code: "ENOENT" });

  const attempts: unknown[] = [];
  await startRestoreRelay(context, fixture, { resumeReady: () => true, resumeInPane: target => {
    attempts.push(target);
    return Promise.resolve("launch-settings-unavailable");
  } });
  const retried = await runMemberInstall(upgrade, { ...fixture.context,
    member: { ...fixture.context.member, herdrRead: read } });
  assert.equal(retried.status, "written", retried.status === "refused" ? retried.reason : "");
  assert.deepEqual(attempts, [{ type: "session.resume", kind: "claude", name: worker.name, paneId: worker.pane_id,
    terminalId: `after-${worker.pane_id}`, priorTerminalId: worker.terminal_id, cwd: worker.cwd, sessionId: restoreSession, duringUpgrade: true }],
    fixture.output.filter(line => line.startsWith("Resume")).join("\n"));
  const command = installCommandResult(retried);
  assert.equal(command.exitCode, 5);
  assert.equal(command.stderr, "herdr-resume-defaulted (w1:p1): worker: launch-settings-unavailable\n");
  await assert.rejects(readFile(join(fixture.paths.herdr, "config.toml")), { code: "ENOENT" });

  const failed = installCommandResult(await runMemberInstall(await herdrUpgrade(fixture, "herdr-after-resume"), {
    ...fixture.context, member: { ...fixture.context.member, herdrRead: read }, writeOperations: {
      ...nodeConfigWriteOperations,
      async commitReplacing(temporary, target) {
        if (target === fixture.paths.recordPath && attempts.length === 2) throw new Error("Fixture record write failure after resume");
        await nodeConfigWriteOperations.commitReplacing(temporary, target);
      },
    },
  }));
  assert.equal(attempts.length, 2);
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stderr, /^herdr-resume-defaulted \(w1:p1\): worker: launch-settings-unavailable$/mu);
});

void test("a member rerun leaves an earlier mcp-mux Claude record to the repoint and never runs cairn mcp install", async () => sandbox(async (fixture) => {
  await admitted(fixture);
  const runs: (readonly string[])[] = [];
  const owned = { registration: { command: "/usr/bin/env", args: ["-i", "--isolated", "/node", "/old/packages/mcp/dist/server.mjs"], env: {} } };
  const claudeCorpus = { read: () => Promise.resolve({ version: 1, owned } as unknown as RegistrationRecord),
    run: (argumentList: readonly string[]) => { runs.push(argumentList); return Promise.resolve(1); } };
  const outcome = await runInstall(rerun, { ...fixture.context, claudeCorpus, repointAgentCorpus: () => Promise.resolve(["claude"]) });
  assert.deepEqual([outcome.status, outcome.status === "written" ? outcome.claudeRegistrationFailed : "refused", runs], ["written", undefined, []]);
}));

void test("same-identity reruns preserve publisher, routes, capacity and non-owned session settings", async () => sandbox(async (fixture) => {
  await installed(fixture);
  const raw = await config(fixture);
  raw.connector!.corpusPublisher = { nodePath: process.execPath, serverPath: join(fixture.root, "custom-server.mjs") };
  raw.connector!.agentRoutes = { codex: { label: "custom", modelProvider: "chosen" } };
  raw.connector!.session.defaultGeometryWidth = 160;
  raw.connector!.reviewGateway = { role: "client", relayUrl: "wss://127.0.0.1", listenPort: 43187 };
  raw.machine = { capacity: { maxConcurrentTasks: 7 } };
  raw.connector!.reviewSeatsUsePool = true;
  raw.connector!.reviewPanelSlots = 4;
  raw.connector!.codexGatewayImage = `sha256:${"c".repeat(64)}`;
  await writeFile(fixture.paths.configPath, JSON.stringify(raw));
  await runMemberInstall(rerun, fixture.context);
  const next = await config(fixture);
  assert.deepEqual(next.connector?.corpusPublisher, raw.connector?.corpusPublisher);
  assert.deepEqual(next.connector?.agentRoutes, raw.connector?.agentRoutes);
  assert.equal(next.connector?.session.defaultGeometryWidth, 160);
  assert.deepEqual(next.connector?.reviewGateway, raw.connector!.reviewGateway);
  assert.deepEqual(next.machine, raw.machine);
  assert.equal(next.connector?.reviewSeatsUsePool, true);
  assert.equal(next.connector?.reviewPanelSlots, 4);
  assert.equal(next.connector?.codexGatewayImage, raw.connector!.codexGatewayImage);
}));

void test("host role, changed node and malformed config remain refusals", async () => sandbox(async (fixture) => {
  await installed(fixture);
  const original = await readFile(fixture.paths.configPath, "utf8");
  const variants = ["{", "{}"];
  const changedNode = JSON.parse(original) as import("@cairn/contract/config").CairnConfigInput;
  changedNode.daemon.nodeId = "different-node";
  variants.push(JSON.stringify(changedNode));
  const host = JSON.parse(original) as import("@cairn/contract/config").CairnConfigInput;
  host.sidecar.fleet = { machines: [], uplink: { bindHost: "127.0.0.1", port: 8422 } };
  variants.push(JSON.stringify(host));
  for (const variant of variants) {
    await writeFile(fixture.paths.configPath, variant);
    const before = await treeBytes(fixture.root);
    assert.equal((await runMemberInstall({ ...memberRequest, overwrite: true }, fixture.context)).status, "refused");
    await assertTreeUnchanged(fixture, before);
  }
}));

void test("review-host overwrite is explicit, while omitted review metadata preserves the recorded choice", async () => sandbox(async (fixture) => {
  await installed(fixture);
  const before = await treeBytes(fixture.root);
  assert.equal((await runMemberInstall({ ...rerun, reviewResearchHost: "new-research" }, fixture.context)).status, "refused");
  await assertTreeUnchanged(fixture, before);
  await runMemberInstall({ ...rerun, reviewResearchHost: "new-research", overwrite: true }, fixture.context);
  fixture.output.length = 0;
  await runMemberInstall(rerun, fixture.context);
  assert.ok(fixture.output.includes("Review host: new-research"));
}));

void test("symlinked XDG root and unsafe external homes refuse before minting", async () => sandbox(async (fixture) => {
  const outside = join(fixture.root, "outside");
  await mkdir(outside);
  const linked = join(fixture.context.environment.HOME!, "linked-config");
  await linkDirectory(outside, linked);
  const before = await treeBytes(fixture.root);
  for (const configHome of [linked, outside]) {
    const context = { ...fixture.context, environment: { ...fixture.context.environment, XDG_CONFIG_HOME: configHome } };
    assert.equal((await runMemberInstall(memberRequest, context)).status, "refused");
    await assertTreeUnchanged(fixture, before);
  }
}));

void test("member application record is saved before config publication and recovers an interrupted config commit", async () => sandbox(async (fixture) => {
  const operations = (await import("@cairn/contract/config-writer")).nodeConfigWriteOperations;
  let refuseConfig = true;
  const context = { ...fixture.context, writeOperations: { ...operations,
    commitWithoutReplacing: async (source: string, destination: string) => {
      if (destination === fixture.paths.configPath && refuseConfig) throw new Error("fixture interrupted config publication");
      await operations.commitWithoutReplacing(source, destination);
    },
  } };
  assert.equal((await runMemberInstall(memberRequest, context)).status, "refused");
  const credential = await readFile(fixture.paths.credentialPath, "utf8");
  const record = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as { member: { nodeId: string }; memberApplication: { pending: boolean } };
  assert.equal(record.member.nodeId, "member-node");
  assert.equal(record.memberApplication.pending, true);
  assert.deepEqual([...fixture.launchctl.loaded], []);
  refuseConfig = false;
  await runMemberInstall(rerun, context);
  assert.equal(await readFile(fixture.paths.credentialPath, "utf8") === credential, true, "durable credential changed");
  assert.deepEqual([...fixture.launchctl.loaded].sort(), ["cairn.connector", "cairn.herdr"]);
}));

/** The receipt lines that name the setup check folder, as written; reading them back would merge a second record into the first. */
async function probeFolderRecords(environment: ConfigEnvironment, platform: NodeJS.Platform): Promise<unknown[]> {
  const lines = (await readFile(receiptPath(environment, platform)!, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { path?: string; ownership?: string });
  return lines.filter(line => line.path === join(environment.HOME!, ".cairn", "setup-check")).map(line => line.ownership);
}
void test("CAI-6740 a member install makes the setup check folder and records it once", async () => sandbox(async (fixture) => {
  const { environment, platform } = fixture.context;
  // Installed without the folder, then a rerun refused at the Herdr question: it writes nothing, so no folder and no receipt run.
  await installed(fixture);
  const asked = await runInstall({ ...await herdrUpgrade(fixture), restartHerdr: false }, fixture.context);
  assert.match(asked.status === "refused" ? asked.reason : asked.status, /Herdr would restart/u);
  await assert.rejects(stat(join(environment.HOME!, ".cairn")), { code: "ENOENT" });
  assert.deepEqual(await probeFolderRecords(environment, platform), []);
  for (const [admitted, status] of [[false, "refused"], [true, "written"]] as const) {
    if (admitted) fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
    const outcome = await runInstall(memberRequest, fixture.context);
    assert.equal(outcome.status, status, outcome.status === "refused" ? outcome.reason : "");
    assert.ok((await stat(join(environment.HOME!, ".cairn", "setup-check"))).isDirectory(), status);
    assert.deepEqual(fixture.warnings.filter(line => line.startsWith("Setup check")), []);
    assert.deepEqual(await probeFolderRecords(environment, platform), ["created"]);
  }
}));

const KEPT_LINE = "Rerun with --restart-herdr to add new agents to Herdr (ends its panes).";

/** A member installed with `before`, whose later runs read the agents the desk holds then. */
async function deskMember(fixture: Fixture, before: Readonly<Record<string, string>>) {
  const desk = agentDesk(fixture.root);
  await desk.install(before);
  fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
  fixture.launchctl.control.proveAntigravity = true;
  fixture.launchctl.control.resolveCli = desk.resolveCli;
  const context = { ...fixture.context, member: { ...fixture.context.member, resolveCli: desk.resolveCli } };
  const first = await runMemberInstall(memberRequest, context);
  assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
  const herdr = async () => {
    const saved = (JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as InstallRecord).services["cairn.herdr"]!;
    return { digest: saved.appliedDigest, text: await readFile(saved.recorded![0]!.path, "utf8"), recorded: saved.recorded![0]!.text };
  };
  const update = async (restartHerdr = false, overwrite = false, extra: Partial<typeof context> = {}) => {
    const [calls, lines] = [fixture.launchctl.calls.length, fixture.output.length];
    const outcome = await runMemberInstall({ ...rerun, overwrite, ...(restartHerdr ? { restartHerdr } : {}) }, { ...context, ...extra });
    const changed = (label: string) => fixture.launchctl.calls.slice(calls).filter(call => ["bootout", "bootstrap", "kickstart"].includes(call[1]!) && call.join(" ").includes(label)).map(call => call[1]!);
    return { outcome, herdr: changed("cairn.herdr"), connector: changed("cairn.connector"), kept: fixture.output.slice(lines).filter(line => line === KEPT_LINE).length };
  };
  const check = (restartHerdr: boolean) => checkSetupMember({ ...rerun, restartHerdr }, context, new AbortController().signal);
  return { desk, context, herdr, update, check };
}

const ADDITIONS = [
  { added: "agy", before: { claude: "a" }, after: { claude: "a", agy: "g" }, keptBack: 1 },
  { added: "Codex in a new folder", before: { claude: "a" }, after: { claude: "a", codex: "b" }, keptBack: 1 },
  { added: "Codex in Claude's folder", before: { claude: "a" }, after: { claude: "a", codex: "a" }, keptBack: 0 },
  { added: "Codex beside a paired agy", before: { claude: "a", agy: "g" }, after: { claude: "a", agy: "g", codex: "b" }, keptBack: 1 },
] as const;

for (const row of ADDITIONS) void test(`a member update after adding ${row.added} leaves Herdr as recorded until --restart-herdr`, launchdOnly, async () => sandbox(async (fixture) => {
  const member = await deskMember(fixture, row.before);
  const installed = await member.herdr();
  await member.desk.install(row.after);
  for (const pass of ["first", "second"]) {
    const run = await member.update();
    assert.equal(run.outcome.status, "written", run.outcome.status === "refused" ? run.outcome.reason : "");
    assert.deepEqual({ pass, herdr: run.herdr, kept: run.kept, definition: await member.herdr() }, { pass, herdr: [], kept: row.keptBack, definition: installed });
    assert.equal(run.connector.includes("bootstrap"), pass === "first", pass);
  }
  assert.equal((await member.check(false)).state, "done-and-ours");
  assert.equal((await member.check(true)).state === "done-and-ours", row.keptBack === 0);
  const consented = await member.update(true);
  assert.equal(consented.outcome.status, "written", consented.outcome.status === "refused" ? consented.outcome.reason : "");
  assert.deepEqual([consented.herdr.includes("bootstrap"), consented.kept, (await member.herdr()).text !== installed.text], [row.keptBack === 1, 0, row.keptBack === 1]);
}));

const LOSSES = [
  { lost: "a removed agent", before: { claude: "a", codex: "b" }, after: { claude: "a", agy: "g" } },
  { lost: "a moved agent", before: { claude: "a", codex: "b" }, after: { claude: "a", codex: "c" } },
  { lost: "an agent moved out of a shared folder", before: { claude: "a", codex: "a" }, after: { claude: "a", codex: "c" } },
] as const;

for (const row of LOSSES) void test(`a member update after ${row.lost} still refuses to restart Herdr`, launchdOnly, async () => sandbox(async (fixture) => {
  const member = await deskMember(fixture, row.before);
  const installed = await member.herdr();
  await member.desk.install(row.after);
  const run = await member.update();
  assert.equal(run.outcome.status === "refused" ? run.outcome.reasonCode?.cause : run.outcome.status, "definition-changed");
  assert.deepEqual([run.herdr, run.kept, await member.herdr()], [[], 0, installed]);
}));

void test("a changed Node folder beside an added agent still refuses and names the field", launchdOnly, async () => sandbox(async (fixture) => {
  const member = await deskMember(fixture, { claude: "a" });
  await member.desk.install({ claude: "a", codex: "b" });
  const next = join(fixture.root, "node-next");
  await mkdir(next);
  await symlink(process.execPath, join(next, "node"));
  Object.assign(member.context.member, { nodeProgram: join(next, "node") });
  assert.match(refusalReason((await member.update(false, true)).outcome), /EnvironmentVariables\.PATH/u);
}));

void test("a member update with a follow-up pass prints the kept-back line once, and not at all when the follow-up refuses", launchdOnly, async () => sandbox(async (fixture) => {
  const member = await deskMember(fixture, { claude: "a" });
  await member.desk.install({ claude: "a", agy: "g" });
  fixture.control.admission = { kind: "admitted", nodeId: "member-node", canonicalCorpusNodeId: "host-node" };
  // Only the follow-up pass changes the config, so refusing that write refuses after the first pass applied.
  const refused = await member.update(false, false, { writeOperations: { ...nodeConfigWriteOperations, commitReplacing: (from, to) =>
    to === fixture.paths.configPath ? Promise.reject(new Error("fixture config write refused")) : nodeConfigWriteOperations.commitReplacing(from, to) } });
  assert.deepEqual([refused.outcome.status, refused.kept], ["refused", 0]);
  const written = await member.update();
  assert.deepEqual([written.outcome.status, written.kept], ["written", 1]);
}));

for (const paired of [false, true]) void test(`a stopped Herdr with an added agent ${paired ? "and a recorded pair needs consent" : "starts from its recorded definition"}`, launchdOnly, async () => sandbox(async (fixture) => {
  const before = { claude: "a", ...(paired ? { agy: "g" } : {}) };
  const member = await deskMember(fixture, before);
  const installed = await member.herdr();
  await member.desk.install({ ...before, codex: "b" });
  fixture.launchctl.loaded.delete("cairn.herdr");
  const run = await member.update();
  if (paired) assert.equal(run.outcome.status === "refused" ? run.outcome.reasonCode?.cause : run.outcome.status, "definition-changed");
  else assert.deepEqual([run.outcome.status, run.herdr.includes("bootstrap"), run.herdr.includes("bootout"), run.kept], ["written", true, false, 1]);
  assert.deepEqual(await member.herdr(), installed);
}));

const oldHerdrLabel = "dev.herdr.server";

/** A member adopted from a legacy connector: an external Herdr job owns the sockets and Cairn's Herdr job does not exist. */
async function externalHerdrMember(context: test.TestContext) {
  const fixture = await memberFixture("darwin", SOCKET_FIXTURE_PARENT);
  context.after(fixture.close);
  await admitted(fixture);
  assert.equal((await fixture.launchctl.manager.remove({ kind: "launchd", label: "cairn.herdr" })).outcome, "removed");
  const program = await realpath(process.execPath);
  const agents = join(fixture.root, "agents");
  const plistPath = join(agents, `${oldHerdrLabel}.plist`);
  const definition = `<plist><dict><key>Label</key><string>${oldHerdrLabel}</string><key>ProgramArguments</key><array><string>${program}</string><string>server</string></array></dict></plist>`;
  await writeFile(plistPath, definition, { mode: 0o600 });
  const legacyPlist = join(agents, "legacy.connector.plist");
  await writeFile(legacyPlist, "retired", { mode: 0o600 });
  await fixture.launchctl.runTool("/bin/launchctl", ["bootstrap", "gui/501", plistPath]);
  const saved = configSchema.parse(await config(fixture));
  const sockets = [];
  for (const url of [saved.daemon.stateFeedUrl, saved.connector!.daemon.clientSocketUrl]) {
    const server = await liveSocket(decodeURIComponent(new URL(url).pathname));
    context.after(() => { server.close(); });
    const info = await stat(decodeURIComponent(new URL(url).pathname), { bigint: true });
    sockets.push({ url, device: String(info.dev), inode: String(info.ino) });
  }
  const record = await readInstallRecord(fixture.paths.recordPath, []);
  delete record.services["cairn.herdr"];
  record.member = { ...record.member!, adopted: true,
    retainedAdmission: { sourceCredentialPath: join(fixture.root, "legacy-credential.json"), preservedPaths: [],
      legacyConnector: { label: "legacy.connector", plistPath: legacyPlist } },
    externalHerdr: { label: oldHerdrLabel, plistPath, programPath: program, definitionDigest: digest(definition), sockets } };
  await writeFile(fixture.paths.recordPath, JSON.stringify(record));

  const disabled = new Set<string>();
  // A restarted job runs a new process, so the old PID reads as gone; `linger` delays that exit by some readings.
  const oldProcess = { restartsAsNew: false, replaced: false, linger: 0 };
  const answer = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
  const runTool = async (tool: string, args: readonly string[]) => {
    const [verb, operand] = args;
    const label = String(operand).split("/").at(-1)!;
    if (verb === "print-disabled") return answer(`disabled services = {\n${[...disabled].map(name => ` "${name}" => disabled\n`).join("")}}\n`);
    if (verb === "disable") { disabled.add(label); return answer(""); }
    if (verb === "enable") { disabled.delete(label); return answer(""); }
    if (verb === "kickstart") return answer("");
    if (verb === "bootstrap") {
      oldProcess.replaced = oldProcess.restartsAsNew && String(args[2]) === plistPath;
      return fixture.launchctl.runTool(tool, args);
    }
    // The socket-peer and process probes of the old job, which launchd reports as PID 22230.
    if (args.includes("-rsocket")) {
      const info = await stat(args.at(-1)!, { bigint: true });
      return answer(`22230 ${process.getuid!()} ${info.dev} ${info.ino}\n`);
    }
    const alive = oldProcess.linger > 0 || !oldProcess.replaced && fixture.launchctl.loaded.has(oldHerdrLabel);
    if (oldProcess.linger > 0) oldProcess.linger -= 1;
    return answer(`${alive ? "2" : "5"} 22230 ${process.getuid!()} 100 9\n${program}\n`);
  };
  const cwd = join(fixture.paths.home, "lane work");
  await mkdir(fixture.paths.herdr, { recursive: true });
  const worker = attachedAgent("worker", "w1:p1", "claude", cwd);
  const shell = attachedAgent("shell-worker", "w1:p2", "claude", cwd, "22222222-2222-4222-8222-222222222222");
  await startRestoreRelay(context, fixture, { resumeReady: () => true, resumeInPane: (target) => target.name === shell.name
    ? Promise.reject(new Error("Session resume refused.")) : Promise.resolve(undefined) });
  const install: Fixture["context"] = { ...fixture.context, member: { ...fixture.context.member, runTool,
    herdrRead: restoredHerdr([worker, shell]), runHerdrPlist: () => Promise.resolve(answer(JSON.stringify([program, "server"]))) } };
  fixture.launchctl.calls.length = 0;
  fixture.output.length = 0;
  return { oldProcess, fixture, install, disabled, plistPath, record: () => readFile(fixture.paths.recordPath, "utf8") };
}

const takeOver = { ...rerun, takeOverHerdr: true };

void test("CAI-4909: a rerun without --take-over-herdr leaves the external Herdr and its record alone", launchdOnly, async (context) => {
  const { fixture, install, disabled, record } = await externalHerdrMember(context);
  const external = (JSON.parse(await record()) as InstallRecord).member!;
  const result = await runMemberInstall(rerun, install);
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  assert.deepEqual((JSON.parse(await record()) as InstallRecord).member, external);
  // Setup's member step is unfinished only when the take-over is asked for.
  const check = (request: typeof rerun) => checkSetupMember(request, install, context.signal);
  assert.deepEqual([(await check(rerun)).state, (await check(takeOver)).state], ["done-and-ours", "absent"]);
  assert.deepEqual([[...disabled], fixture.launchctl.loaded.has(oldHerdrLabel), fixture.launchctl.loaded.has("cairn.herdr")], [[], true, false]);
});

void test("CAI-4909: the take-over plan names each change and agent, and changes nothing", launchdOnly, async (context) => {
  const { fixture, install, disabled, plistPath } = await externalHerdrMember(context);
  const before = await treeBytes(fixture.root);
  const result = await runInstallCommand({ ...takeOver, check: true }, install);
  assert.deepEqual(installCommandResult(result), { exitCode: 0, stdout: "Nothing was changed.\n", stderr: "" });
  const herdr = await fixtureCliResolver("herdr");
  assert.ok(herdr.found);
  assert.deepEqual(fixture.output.filter(line => !line.startsWith("checking") && !line.startsWith("waiting")), [
    "Take-over plan:",
    `Disable and unload launch job ${oldHerdrLabel}. Its file stays at ${plistPath}.`,
    `Install launch job cairn.herdr running ${join(herdr.directory, "herdr")}.`,
    `Record Herdr as managed by Cairn in ${fixture.paths.recordPath}.`,
    "Restart Herdr, which ends its panes.",
    "Agents to resume: worker, shell-worker.",
  ]);
  await assertTreeUnchanged(fixture, before);
  assert.deepEqual([...disabled], []);
});

void test("CAI-4909: a take-over records Herdr as managed, retires the old job and names each agent", launchdOnly, async (context) => {
  const { fixture, install, disabled, plistPath, record } = await externalHerdrMember(context);
  const result = await runMemberInstall(takeOver, install);
  assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
  const saved = JSON.parse(await record()) as InstallRecord;
  assert.equal(saved.member?.externalHerdr, undefined);
  assert.equal(saved.member?.retainedAdmission?.legacyConnector.label, "legacy.connector");
  assert.deepEqual(Object.keys(saved.services).sort(), ["cairn.connector", "cairn.herdr"]);
  assert.deepEqual([[...disabled], fixture.launchctl.loaded.has(oldHerdrLabel), fixture.launchctl.loaded.has("cairn.herdr")], [[oldHerdrLabel], false, true]);
  assert.match(await readFile(plistPath, "utf8"), /dev\.herdr\.server/u);
  assert.ok(fixture.output.includes("Agents to resume: worker, shell-worker."), fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Resume sent to worker."), fixture.output.join("\n"));
  assert.deepEqual(result.herdrResume?.map(issue => issue.name), ["shell-worker"]);
  const again = await runMemberInstall(rerun, install);
  assert.equal(again.status, "written", again.status === "refused" ? again.reason : "");
});

void test("CAI-4909: a take-over whose new job fails to start puts the old Herdr back and keeps the record", launchdOnly, async (context) => {
  const { fixture, install, disabled, record, oldProcess } = await externalHerdrMember(context);
  // The settled rerun first, so the bytes compared are the ones the take-over step starts from.
  assert.equal((await runMemberInstall(rerun, install)).status, "written");
  const before = await record();
  oldProcess.restartsAsNew = true;
  // The first install already recorded this job, so only the take-over can put it back.
  const receipt = receiptPath(fixture.context.environment, "darwin")!;
  await writeFile(receipt, (await readFile(receipt, "utf8")).split("\n").filter(line => !line.includes("cairn.herdr")).join("\n"));
  fixture.launchctl.bootstrapFailureLabels.add("cairn.herdr");
  // The receipt run stays open until the put-back is over.
  fixture.launchctl.control.afterBootstrap = async name => { if (name === oldHerdrLabel) assert.doesNotMatch((await readFile(receipt, "utf8")).trim().split("\n").at(-1)!, /"end"/u); };
  const result = await runMemberInstall(takeOver, install);
  assert.match(await readFile(receipt, "utf8"), /cairn\.herdr/u);
  assert.match(refusalReason(result), /^Take-over failed: .*The old Herdr is running again and the install record is unchanged\./u);
  assert.equal(await record(), before);
  assert.ok(fixture.output.includes("Resume sent to worker."), fixture.output.join("\n"));
  assert.deepEqual(result.herdrResume?.map(issue => issue.name), ["shell-worker"]);
  assert.deepEqual([[...disabled], fixture.launchctl.loaded.has(oldHerdrLabel), fixture.launchctl.loaded.has("cairn.herdr")], [[], true, false]);
  await assert.rejects(stat(join(fixture.root, "agents", "cairn.herdr.plist")), { code: "ENOENT" });
});

void test("CAI-4909: a cancel after the old Herdr stopped puts it back and resumes its agents", launchdOnly, async (context) => {
  const { fixture, install, disabled, record, oldProcess } = await externalHerdrMember(context);
  assert.equal((await runMemberInstall(rerun, install)).status, "written");
  const before = await record();
  oldProcess.restartsAsNew = true;
  const controller = new AbortController();
  const plain = install.member!.runTool!;
  fixture.launchctl.control.afterBootstrap = name => { if (name === "cairn.herdr") controller.abort(); return Promise.resolve(); };
  // Setup binds its runner to the cancel signal the same way.
  const result = await runMemberInstall(takeOver, { ...install, member: { ...install.member, signal: controller.signal, recoveryTool: plain,
    runTool: (tool, args) => controller.signal.aborted ? Promise.reject(new DOMException("Cancelled", "AbortError")) : plain(tool, args) } });
  assert.match(refusalReason(result), /^Take-over failed: cancelled\. The old Herdr is running again/u);
  assert.equal(await record(), before);
  assert.deepEqual([[...disabled], fixture.launchctl.loaded.has(oldHerdrLabel), fixture.launchctl.loaded.has("cairn.herdr")], [[], true, false]);
  assert.ok(fixture.output.includes("Resume sent to worker."), fixture.output.join("\n"));
});

const interrupted = "An earlier Herdr take-over was interrupted. Rerun with --take-over-herdr.";

void test("CAI-4909: an old Herdr that exits only during the put-back still has its agents resumed", launchdOnly, async (context) => {
  const { fixture, install, oldProcess } = await externalHerdrMember(context);
  assert.equal((await runMemberInstall(rerun, install)).status, "written");
  oldProcess.restartsAsNew = true;
  const controller = new AbortController();
  // The take-over is cancelled once the new job is in, while the old process is still on its way out.
  fixture.launchctl.control.afterBootstrap = name => { if (name === "cairn.herdr") { oldProcess.linger = 1; controller.abort(); } return Promise.resolve(); };
  const result = await runMemberInstall(takeOver, { ...install, member: { ...install.member, signal: controller.signal, recoveryTool: install.member!.runTool! } });
  assert.match(refusalReason(result), /The old Herdr is running again/u);
  assert.ok(fixture.output.includes("Resume sent to worker."), fixture.output.join("\n"));
});

void test("CAI-4909: a stopped old Herdr is named by rerun, and the flagged rerun restarts it with its own settings", launchdOnly, async (context) => {
  // A kill leaves the old job disabled; a failed bootstrap after the enable leaves it enabled.
  for (const leftDisabled of [true, false]) {
    const { fixture, install, disabled, record } = await externalHerdrMember(context);
    if (leftDisabled) disabled.add(oldHerdrLabel);
    fixture.launchctl.loaded.delete(oldHerdrLabel);
    const herdrConfig = join(fixture.paths.herdr, "config.toml");
    const original = "[session]\nresume_agents_on_restore = true\n";
    const held = "[session]\nresume_agents_on_restore = false\n";
    await writeFile(herdrConfig, held, { mode: 0o600 });
    await writeFile(join(fixture.paths.herdr, "config.toml.cairn-member-restore.json"), JSON.stringify({ original, disabled: held, mode: 0o600 }), { mode: 0o600 });
    const settings: string[] = [];
    fixture.launchctl.control.afterBootstrap = async name => { if (name === oldHerdrLabel) settings.push(await readFile(herdrConfig, "utf8")); };
    assert.deepEqual(await checkSetupMember(rerun, install, context.signal), { state: "conflicting", reason: interrupted });
    assert.equal(refusalReason(await runMemberInstall(rerun, install)), interrupted);
    const result = await runMemberInstall(takeOver, install);
    assert.equal(result.status, "written", result.status === "refused" ? result.reason : "");
    assert.deepEqual(settings, [original]);
    assert.ok(fixture.output.includes("Restarted the old Herdr that an interrupted take-over had stopped."));
    assert.equal((JSON.parse(await record()) as InstallRecord).member?.externalHerdr, undefined);
  }
});

void test("CAI-4909: uninstall refuses while a take-over holds the old job disabled, and goes on past a job that is only stopped", launchdOnly, async (context) => {
  for (const leftDisabled of [true, false]) {
    const { fixture, install, disabled } = await externalHerdrMember(context);
    if (leftDisabled) disabled.add(oldHerdrLabel);
    fixture.launchctl.loaded.delete(oldHerdrLabel);
    const uninstall = { ...memberUninstallContext(fixture), launchctl: (args: readonly string[]) => install.member!.runTool!("/bin/launchctl", args) };
    const before = await treeBytes(fixture.root);
    for (const args of [[], ["--yes"]]) {
      fixture.output.length = 0;
      const status = await runUninstallCommand(args, uninstall);
      const output = fixture.output.join("\n");
      assert.equal(output.includes(interrupted), leftDisabled, output);
      assert.equal(output.includes("take-over"), leftDisabled, output);
      if (leftDisabled) {
        assert.equal(status, 1, output);
        const after = await treeBytes(fixture.root);
        assert.deepEqual(Object.keys({ ...before, ...after }).filter(path => !path.endsWith("setup-lock.db") && before[path] !== after[path]), []);
      }
    }
    assert.equal(fixture.launchctl.loaded.has("cairn.connector"), leftDisabled);
  }
});

void test("CAI-4909: a take-over asked for inside the Herdr session changes nothing", launchdOnly, async (context) => {
  const { fixture, install, disabled } = await externalHerdrMember(context);
  disabled.add(oldHerdrLabel);
  fixture.launchctl.loaded.delete(oldHerdrLabel);
  const socket = decodeURIComponent(new URL(configSchema.parse(await config(fixture)).daemon.stateFeedUrl).pathname);
  const before = await treeBytes(fixture.root);
  const result = await runMemberInstall(takeOver, { ...install, environment: { ...install.environment, HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: socket } });
  assert.equal(refusalReason(result), "Run the take-over from a terminal outside this Herdr session.");
  await assertTreeUnchanged(fixture, before);
  assert.deepEqual([[...disabled], fixture.launchctl.loaded.has(oldHerdrLabel)], [[oldHerdrLabel], false]);
});

void test("CAI-4909: a take-over whose put-back also fails says the old Herdr is down and how to retry", launchdOnly, async (context) => {
  const { fixture, install } = await externalHerdrMember(context);
  for (const label of ["cairn.herdr", oldHerdrLabel]) fixture.launchctl.bootstrapFailureLabels.add(label);
  const result = await runMemberInstall(takeOver, install);
  assert.match(refusalReason(result), /^Take-over failed: .* The old Herdr could not be restarted: .* Rerun with --take-over-herdr\./u);
});

void test("CAI-4909: a signal during a take-over puts the old Herdr back, and a second one changes nothing", launchdOnly, async (context) => {
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const { fixture, install, disabled, record } = await externalHerdrMember(context);
    assert.equal((await runMemberInstall(rerun, install)).status, "written");
    const before = await record();
    const listening = process.listenerCount(name);
    // A real signal to this process; the test's own listener only marks its delivery.
    const signalSelf = async () => { const delivered = once(process, name); process.kill(process.pid, name); await delivered; };
    const handled: boolean[] = [];
    fixture.launchctl.control.afterBootstrap = async label => {
      if (label !== "cairn.herdr" && label !== oldHerdrLabel) return;
      handled.push(process.listenerCount(name) > listening);
      await signalSelf();
    };
    const result = await runMemberInstall(takeOver, install);
    assert.match(refusalReason(result), /^Take-over failed: cancelled\. The old Herdr is running again/u);
    // Once while the new job starts and once while the old one is put back.
    assert.deepEqual(handled, [true, true]);
    assert.equal(await record(), before);
    assert.deepEqual([[...disabled], fixture.launchctl.loaded.has(oldHerdrLabel), fixture.launchctl.loaded.has("cairn.herdr")], [[], true, false]);
    assert.equal(process.listenerCount(name), listening);
  }
});

void test("CAI-4909: a plain install runs a take-over's commands in a process group of their own", { skip: process.platform !== "darwin" }, async () => {
  await sandbox(async (fixture) => {
    const context: MemberInstallContext = { ...fixture.context, platform: "darwin", member: {} };
    const supplied = withOwnCommandGroup(takeOver, context);
    const result = await supplied.member!.recoveryTool!("/bin/sh", ["-c", 'echo "$$ $(ps -o pgid= -p $$)"']);
    const [pid, group] = result.stdout.trim().split(/\s+/u);
    assert.deepEqual([result.exitCode, group], [0, pid]);
    assert.equal(supplied.member!.runTool, supplied.member!.recoveryTool);
  });
});

void test("CAI-4909: a cancel during the recovery finishes it and stops before the take-over", launchdOnly, async (context) => {
  const { fixture, install, disabled, record } = await externalHerdrMember(context);
  assert.equal((await runMemberInstall(rerun, install)).status, "written");
  const before = await record();
  disabled.add(oldHerdrLabel);
  fixture.launchctl.loaded.delete(oldHerdrLabel);
  const controller = new AbortController();
  const registered: string[] = [];
  fixture.launchctl.control.afterBootstrap = name => { registered.push(name); controller.abort(); return Promise.resolve(); };
  const result = await runMemberInstall(takeOver, { ...install, member: { ...install.member, signal: controller.signal, recoveryTool: install.member!.runTool! } });
  assert.equal(refusalReason(result), "Cancelled. The old Herdr is running again.");
  assert.deepEqual([registered, [...disabled], fixture.launchctl.loaded.has(oldHerdrLabel), await record()], [[oldHerdrLabel], [], true, before]);
});

void test("CAI-4909: an uninstall that stopped early does not block the one after a take-over", launchdOnly, async (context) => {
  const { fixture, install } = await externalHerdrMember(context);
  assert.equal((await runMemberInstall(rerun, install)).status, "written");
  const uninstall = { ...memberUninstallContext(fixture), launchctl: (args: readonly string[]) => install.member!.runTool!("/bin/launchctl", args) };
  fixture.launchctl.removalFailureLabels.add("cairn.connector");
  assert.equal(await runUninstallCommand(["--yes"], uninstall), 1, fixture.output.join("\n"));
  const saved = join(fixture.paths.cairnState, "retained-member-ownership.json");
  assert.match(await readFile(saved, "utf8"), /externalHerdr/u);
  fixture.launchctl.removalFailureLabels.clear();
  assert.equal((await runMemberInstall(takeOver, install)).status, "written");
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], uninstall), 0, fixture.output.join("\n"));
  // Left as it was: a rewrite frees an inode the plan still protects.
  assert.match(await readFile(saved, "utf8"), /externalHerdr/u);
});
