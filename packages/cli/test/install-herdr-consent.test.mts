import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST, parseExistingConfig, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { loadSpawnRelayKey, startSpawnRelayListener } from "@cairn/connector";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { serviceName, withSharedPowerShell, type ServiceDefinition, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import type { InstallContext } from "./support/isolated-install-commands.mts";
import { prepareHostFixture, SOCKET_FIXTURE_PARENT, treeBytes } from "./host-install-fixture.mts";
import { memberFixture, memberRequest, SteppedAdmissionClock } from "./member-install-fixture.mts";
import { windowsMember } from "./support/windows-member-fixture.mts";
import type { HerdrResumeIssue, InstallOutcome } from "../src/install-shared-types.ts";
import type { HostInstallRequest } from "../src/install-host.ts";
import { memberHerdrRestore } from "../src/member-herdr-restore.ts";
import { installCommandResult } from "../src/install-command-result.ts";
import { readInstallRecord, type InstallRecord } from "../src/host-install-record.ts";
import type { MemberInstallRecord } from "../src/install-shared-types.ts";

// The host cases drive the Task Scheduler fake on every platform; a POSIX fixture cannot satisfy the Windows drive-path guard.
const pathModule = new URL("../src/windows-host-config.ts", import.meta.url).href;
const sourceDirectory = new URL("../src/", import.meta.url).href;
const hooks = process.platform === "win32" ? undefined : registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  return resolved.url.startsWith(sourceDirectory) && !resolved.url.includes("?") ? { ...resolved, url: `${resolved.url}?windows-fixture` } : resolved;
}, load(url, context, nextLoad) {
  return url === `${pathModule}?windows-fixture` ? { format: "module", shortCircuit: true,
    source: `export { windowsHostConfig } from ${JSON.stringify(`${pathModule}?original`)}; export function windowsHostPathProblem() { return undefined; }` } : nextLoad(url, context);
} });
const commands = await import("./support/isolated-install-commands.mts");
hooks?.deregister();
const { runMemberInstall } = commands;

// Off Windows, a looked-up program path is joined with Windows separators, so host runs name the fixture's programs directly.
let hostPrograms: Pick<HostInstallRequest, "herdr" | "cloudflared"> = {};
const withPrograms = <Input extends Parameters<typeof commands.runInstall>[0]>(input: Input): Input => input.role === "host" ? { ...hostPrograms, ...input } : input;
const runInstall = (input: Parameters<typeof commands.runInstall>[0], context: Parameters<typeof commands.runInstall>[1]) => commands.runInstall(withPrograms(input), context);
const runHostInstall = (input: HostInstallRequest, context: Parameters<typeof commands.runHostInstall>[1], stage: "configuration" | "services") =>
  commands.runHostInstall(withPrograms(input), context, stage);

const DOMAIN = ["example", "test"].join(".");
const MEMBER_HERDR = ["cairn", "herdr"].join(".");
const request: HostInstallRequest = { role: "host", nodeId: "host-node", browserOrigin: `https://browser.${DOMAIN}`, uplinkHostname: `uplink.${DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node", overwrite: false };
const rerun: HostInstallRequest = { role: "host", nodeId: request.nodeId, overwrite: false };
const schedulerOnly = {};

type HostFixture = Awaited<ReturnType<typeof prepareHostFixture>> & { root: string; recordPath: string; herdr: string; connector: string; scheduler: NonNullable<Awaited<ReturnType<typeof prepareHostFixture>>["scheduler"]> };

const hostSandbox = (body: (fixture: HostFixture) => Promise<void>, temporaryDirectory = tmpdir()): Promise<void> => withSharedPowerShell(async () => {
  // macOS keeps tmpdir under the /var symlink, which the Windows path guard refuses as ambiguous.
  const root = await realpath(await privateTempDirectory(join(temporaryDirectory, "cairn-herdr-consent-")));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await mkdir(join(root, "home"));
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const environment = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), LOCALAPPDATA: join(root, "local-app-data") };
    const servicePrefix = `cairn-sandbox-${randomUUID().slice(0, 8)}.`;
    // Off Windows, the real private-folder ACL step is replaced; ownership, planning and the gate are unchanged.
    const host = { servicePrefix, ...(process.platform === "win32" ? {} : { privatePublication: () => Promise.resolve() }) };
    const context: InstallContext = { docker: ABSENT_DOCKER, platform: "win32", repositoryRoot, runningNodeVersion: "v22.23.4", environment, host };
    const fixture = await prepareHostFixture(context);
    if (fixture.scheduler === undefined) throw new Error("the host cases need the Task Scheduler fake");
    if (process.platform !== "win32") {
      const tools = join(repositoryRoot, "fixture-tools");
      const program = (name: string) => join(tools, `${name}.exe`);
      hostPrograms = { herdr: program("herdr"), cloudflared: program("cloudflared") };
      for (const program of Object.values(hostPrograms)) await chmod(program, 0o755);
    }
    await body({ ...fixture, scheduler: fixture.scheduler, root, recordPath: resolveHostInstallPaths(environment, request.nodeId).recordPath,
      herdr: `${servicePrefix}herdr`.toLowerCase(), connector: `${servicePrefix}connector`.toLowerCase() });
  } finally { await rm(root, { recursive: true, force: true }); }
});

function written(outcome: InstallOutcome): void {
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
}

async function installGatewayHost(fixture: HostFixture): Promise<void> {
  const relayRoot = join(fixture.context.repositoryRoot, "packages", "model-relay");
  await mkdir(join(relayRoot, "dist"), { recursive: true });
  await writeFile(join(relayRoot, "package.json"), JSON.stringify({ name: "@cairn/model-relay", bin: { "cairn-model-relay": "dist/bin.js" } }));
  await writeFile(join(relayRoot, "dist", "bin.js"), "model relay fixture\n");
  written(await runInstall({ ...request, modelGatewayMachine: "gateway-machine", relayHostname: `relay.${DOMAIN}`,
    modelGatewayKinds: ["claude"] }, fixture.context));
}

function consentCause(outcome: InstallOutcome): string | undefined {
  if (outcome.status !== "refused") return undefined;
  if (outcome.reasonCode !== undefined) assert.match(outcome.reason, /Herdr would restart \([^)]+\), which ends its panes\. Rerun the same command with --restart-herdr\./u);
  return outcome.reasonCode?.cause;
}

async function editRecord<Record extends InstallRecord>(path: string, change: (record: Record) => void): Promise<void> {
  const record = JSON.parse(await readFile(path, "utf8")) as Record;
  change(record);
  await writeFile(path, JSON.stringify(record));
}

/** Runs one unflagged install that must refuse with the consent code, changing no byte and calling no mutating supervisor method. */
async function refusedWithoutWrites(root: string, operations: readonly string[], run: () => Promise<InstallOutcome>): Promise<string | undefined> {
  const before = await treeBytes(root);
  const calls = operations.length;
  const outcome = await run();
  assert.deepEqual(await treeBytes(root), before, "a consent refusal writes nothing");
  assert.deepEqual(operations.slice(calls), [], "a consent refusal calls no mutating supervisor method");
  return consentCause(outcome);
}

void test("an unflagged host install refuses each named cause and the catch-all before any write or supervisor call", schedulerOnly, () => hostSandbox(async (fixture) => {
  await installGatewayHost(fixture);
  const other = join(fixture.root, "other-tools", "herdr.exe");
  await mkdir(join(fixture.root, "other-tools"));
  await writeFile(other, "", { mode: 0o755 });
  const operations = fixture.scheduler.operations;
  assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runInstall({ ...rerun, herdr: other }, fixture.context)), "definition-changed");
  for (const [cause, change] of [
    ["task-host-changed", (record: InstallRecord) => { record.pendingRestarts.push(fixture.herdr); record.taskHostRestarts = [fixture.herdr]; }],
    ["pending-restart", (record: InstallRecord) => { record.taskHostRestarts = []; }],
  ] as const) {
    await editRecord(fixture.recordPath, change);
    assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runInstall(rerun, fixture.context)), cause);
  }
  // An installer running in a pane of the live Herdr it would restart gets the code, not a dead pane.
  assert.equal(fixture.scheduler.stopped.has(fixture.herdr), false, "Herdr is live");
  const inPane = { ...fixture.context, environment: { ...fixture.context.environment, HERDR_PANE_ID: "pane-1", HERDR_SOCKET_PATH: "//./pipe/herdr" } };
  assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runInstall(rerun, inPane)), "pending-restart");
  await editRecord(fixture.recordPath, (record) => { record.pendingRestarts = []; delete record.taskHostRestarts; });
  fixture.scheduler.stopped.add(fixture.herdr);
  fixture.scheduler.held.add(fixture.herdr);
  assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runInstall(rerun, fixture.context)), "not-running", "a held job is never started");
  // The configuration stage refuses on the planned config too.
  assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runHostInstall(rerun, fixture.context, "configuration")), "not-running");
  const flagged = await runInstall({ ...rerun, restartHerdr: true }, fixture.context);
  written(flagged);
  assert.deepEqual(operations.slice(-1), [`replace ${fixture.herdr}`]);
}));

// An unloaded Windows Herdr is refused earlier by the Herdr principal check; the supervisor tests cover an unloaded start.
void test("a stopped host Herdr is started, not replaced, and a failed start keeps its pending restart and is retried as a start", schedulerOnly, () => hostSandbox(async (fixture) => {
  written(await runInstall(request, fixture.context));
  const operations = fixture.scheduler.operations;
  const receipt = async () => (await treeBytes(fixture.root));
  fixture.scheduler.stopped.add(fixture.herdr);
  let calls = operations.length;
  written(await runInstall(rerun, fixture.context));
  assert.deepEqual(operations.slice(calls), [`start ${fixture.herdr}`], "a loaded, stopped Herdr is started");
  assert.equal(fixture.scheduler.stopped.has(fixture.herdr), false);

  fixture.scheduler.stopped.add(fixture.herdr);
  await editRecord(fixture.recordPath, (record) => { record.pendingRestarts.push(fixture.herdr); });
  fixture.scheduler.failingStarts.add(fixture.herdr);
  const definitions = fixture.scheduler.tasks.get(fixture.herdr);
  calls = operations.length;
  const failed = await runInstall(rerun, fixture.context);
  assert.equal(failed.status, "refused");
  if (failed.status === "refused") assert.doesNotMatch(failed.reason, /--restart-herdr/u, "a start needs no flag to recover");
  assert.deepEqual(operations.slice(calls), [`start ${fixture.herdr}`], "a failed start never falls back to a replace");
  assert.deepEqual(fixture.scheduler.tasks.get(fixture.herdr), definitions);
  assert.ok((JSON.parse(await readFile(fixture.recordPath, "utf8")) as InstallRecord).pendingRestarts.includes(fixture.herdr), "a failed start keeps the pending restart");
  calls = operations.length;
  const before = await receipt();
  written(await runInstall(rerun, fixture.context));
  assert.deepEqual(operations.slice(calls), [`start ${fixture.herdr}`], "the retry plans a start again");
  assert.equal((JSON.parse(await readFile(fixture.recordPath, "utf8")) as InstallRecord).pendingRestarts.includes(fixture.herdr), false);
  const added = Object.keys(await receipt()).filter((path) => !(path in before));
  assert.deepEqual(added, [], "a start writes no new file");
}));

void test("a host start that finds Herdr already started by its supervisor succeeds without acting", schedulerOnly, () => hostSandbox(async (fixture) => {
  written(await runInstall(request, fixture.context));
  const inner = fixture.scheduler.manager;
  const manager: ServiceManager = { ...inner, start: (target: ServiceTarget, expected: readonly ServiceDefinition[]) => {
    fixture.scheduler.stopped.delete(serviceName(target));
    return inner.start(target, expected);
  } };
  fixture.scheduler.stopped.add(fixture.herdr);
  const calls = fixture.scheduler.operations.length;
  written(await runInstall(rerun, { ...fixture.context, host: { ...fixture.context.host, manager } }));
  assert.deepEqual(fixture.scheduler.operations.slice(calls), [`start ${fixture.herdr}`], "the plan was a start and nothing was replaced");
  assert.equal(fixture.scheduler.stopped.has(fixture.herdr), false);
}));

void test("--restart-herdr is consent only: an unchanged running Herdr is skipped, an absent one registered, a stopped one started", schedulerOnly, () => hostSandbox(async (fixture) => {
  const operations = fixture.scheduler.operations;
  written(await runInstall({ ...request, restartHerdr: true }, fixture.context));
  assert.ok(operations.includes(`register ${fixture.herdr}`));
  let calls = operations.length;
  written(await runInstall({ ...rerun, restartHerdr: true }, fixture.context));
  assert.deepEqual(operations.slice(calls), [], "an unchanged running Herdr is skipped");
  fixture.scheduler.stopped.add(fixture.herdr);
  calls = operations.length;
  written(await runInstall({ ...rerun, restartHerdr: true }, fixture.context));
  assert.deepEqual(operations.slice(calls), [`start ${fixture.herdr}`]);
}));

void test("a flagged host run that replaced Herdr and then failed elsewhere reruns unflagged with Herdr skipped", schedulerOnly, () => hostSandbox(async (fixture) => {
  await installGatewayHost(fixture);
  const operations = fixture.scheduler.operations;
  await editRecord(fixture.recordPath, (record) => { record.pendingRestarts.push(fixture.herdr, fixture.connector); });
  fixture.launchctl.bootstrapFailureLabels.add(fixture.connector);
  let calls = operations.length;
  const failed = await runInstall({ ...rerun, restartHerdr: true }, fixture.context);
  assert.equal(failed.status, "refused");
  if (failed.status === "refused") assert.match(failed.reason, /; rerun to recover from /u, "Herdr finished, so the rerun needs no flag");
  assert.deepEqual(operations.slice(calls), [`replace ${fixture.herdr}`, `replace ${fixture.connector}`]);
  fixture.launchctl.bootstrapFailureLabels.delete(fixture.connector);
  calls = operations.length;
  written(await runInstall(rerun, fixture.context));
  assert.deepEqual(operations.slice(calls), [`replace ${fixture.connector}`]);
}));

const nativeRestoreConfig = "# keep this comment\n[session]\nresume_agents_on_restore = true\n";
const claudeSession = { agent: "claude", source: "herdr:claude", kind: "id", value: "11111111-1111-4111-8111-111111111111" };

void test("a managed host resumes after readiness and prints manual recovery only for verified panes on readiness failure", () => hostSandbox(async fixture => {
  await installGatewayHost(fixture);
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  const connector = parseExistingConfig(await readFile(paths.configPath, "utf8"), paths.configPath).connector!;
  assert.ok(connector.modelGateway?.claude);
  const herdrConfig = join(paths.herdr, "config.toml");
  await mkdir(paths.herdr, { recursive: true });
  await writeFile(herdrConfig, nativeRestoreConfig);
  const agent = { name: "worker", agent: "claude", pane_id: "w1:p1", workspace_id: "w1", terminal_id: "before", cwd: paths.home,
    agent_session: claudeSession, agent_status: "idle" };
  const otherAgent = { ...agent, name: "other", pane_id: "w1:p2", terminal_id: "other-before",
    agent_session: { ...claudeSession, value: "22222222-2222-4222-8222-222222222222" } };
  let ready = false;
  let capturedAgents = [agent];
  let heldAtBoot: string | undefined;
  const attempts: Parameters<NonNullable<Parameters<typeof startSpawnRelayListener>[0]["resumeInPane"]>>[0][] = [];
  fixture.launchctl.control.afterBootstrap = async name => {
    if (name === fixture.herdr) heldAtBoot = await readFile(herdrConfig, "utf8");
  };
  const socketPath = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
  await mkdir(connector.paths.stateRoot, { mode: 0o700, recursive: true });
  const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot);
  const listener = await startSpawnRelayListener({ socketPath, key, relay: () => assert.fail("Unexpected spawn"),
    privateWindowsPipe: {},
    resumeReady: () => ready, resumeInPane: target => {
      attempts.push(target);
      return Promise.resolve("bypass-denied");
    } });
  try {
    await editRecord(fixture.recordPath, record => { record.pendingRestarts.push(fixture.herdr); });
    const context: InstallContext = { ...fixture.context, host: { ...fixture.context.host,
      readiness: () => { ready = true; return Promise.resolve({ ready: true }); },
      herdrRead: (method, paneId) => {
        if (method === "agent.list") return Promise.resolve({ type: "agent_list", agents: heldAtBoot === undefined ? capturedAgents : [] });
        if (method === "pane.list") return Promise.resolve({ type: "pane_list", panes: capturedAgents });
        if (method === "pane.process_info") return Promise.resolve({ process_info: { pane_id: agent.pane_id,
          foreground_process_group_id: process.pid, foreground_processes: [{ pid: process.pid }] } });
        assert.ok(heldAtBoot);
        return Promise.resolve({ pane: paneId === agent.pane_id ? { ...agent, agent: null, terminal_id: "after" }
          : { ...otherAgent, agent: null, terminal_id: "other-after", agent_session: claudeSession } });
      } } };
    const result = await runInstall({ ...rerun, restartHerdr: true }, context);
    written(result);
    assert.match(heldAtBoot ?? "", /resume_agents_on_restore = false/u);
    assert.deepEqual(attempts.map(attempt => Object.fromEntries(Object.entries(attempt).filter(([key]) => key !== "priorProcess"))), [{
      type: "session.resume", name: agent.name, kind: "claude", paneId: agent.pane_id, cwd: agent.cwd,
      terminalId: "after", priorTerminalId: agent.terminal_id, sessionId: claudeSession.value, duringUpgrade: true,
    }], fixture.output.filter(line => line.startsWith("Resume")).join("\n"));
    if (process.platform === "win32") {
      assert.equal(attempts[0]?.priorProcess?.pid, process.pid);
      assert.ok((attempts[0]?.priorProcess?.startedAtMs ?? 0) > 0);
    }
    const command = installCommandResult(result);
    assert.equal(command.exitCode, 5);
    assert.equal(command.stderr, "herdr-resume-defaulted (w1:p1): worker: bypass-denied\n");
    assert.equal(await readFile(herdrConfig, "utf8"), nativeRestoreConfig);

    ready = false;
    heldAtBoot = undefined;
    capturedAgents = [agent, otherAgent];
    fixture.output.length = 0;
    await editRecord(fixture.recordPath, record => { record.pendingRestarts.push(fixture.herdr); });
    const failed = await runInstall({ ...rerun, restartHerdr: true }, { ...context, host: {
      ...context.host, readiness: () => Promise.resolve({ ready: false, reason: "fixture connector unavailable" }),
    } });
    assert.equal(failed.status, "refused");
    assert.equal(attempts.length, 1);
    const failure = installCommandResult(failed);
    assert.equal(failure.exitCode, 1);
    assert.deepEqual(failure.stderr.trimEnd().split("\n").slice(-3), [
      "herdr-resume-unconfirmed (w1:p1): worker: Host services did not start",
      "herdr-resume-unconfirmed (w1:p2): other: Host services did not start",
      "2 agents need a manual resume.",
    ]);
    const cwdArgument = /^[\w@%+=:,./\\-]+$/u.test(agent.cwd) ? agent.cwd : `'${agent.cwd.replaceAll("'", "''")}'`;
    assert.deepEqual(fixture.output.filter(line => line.startsWith("cairn lane resume ")), [
      `cairn lane resume worker --kind claude --pane w1:p1 --terminal after --cwd ${cwdArgument} --session ${claudeSession.value}`,
    ]);
    assert.ok(fixture.output.includes("No in-place resume command available."));
    assert.equal(await readFile(herdrConfig, "utf8"), nativeRestoreConfig);
    await assert.rejects(readFile(join(paths.herdr, "config.toml.cairn-member-restore.json")), { code: "ENOENT" });

    heldAtBoot = undefined;
    capturedAgents = [agent];
    await editRecord(fixture.recordPath, record => { record.pendingRestarts.push(fixture.herdr); });
    const recovery = installCommandResult(await runInstall({ ...rerun, restartHerdr: true }, { ...context, writeOperations: {
      ...nodeConfigWriteOperations,
      async commitReplacing(temporary, target) {
        if (target === herdrConfig && await readFile(temporary, "utf8") === nativeRestoreConfig) throw new Error("Fixture recovery failure");
        await nodeConfigWriteOperations.commitReplacing(temporary, target);
      },
    } }));
    assert.equal(recovery.exitCode, 1);
    assert.match(recovery.stderr, /Herdr config restore failed/u);
    assert.match(recovery.stderr, /^herdr-resume-defaulted \(w1:p1\): worker: bypass-denied$/mu);
  } finally {
    await listener.close();
    key.fill(0);
  }
}, SOCKET_FIXTURE_PARENT));

void test("a failed Herdr replace whose fresh plan still replaces names the flag, and an unflagged rerun refuses", schedulerOnly, () => hostSandbox(async (fixture) => {
  await installGatewayHost(fixture);
  await editRecord(fixture.recordPath, (record) => { record.pendingRestarts.push(fixture.herdr); });
  fixture.launchctl.bootstrapFailureLabels.add(fixture.herdr);
  const failed = await runInstall({ ...rerun, restartHerdr: true }, fixture.context);
  assert.equal(failed.status, "refused");
  if (failed.status === "refused") assert.match(failed.reason, /; rerun with --restart-herdr to recover from /u);
  fixture.launchctl.bootstrapFailureLabels.delete(fixture.herdr);
  assert.equal(await refusedWithoutWrites(fixture.root, fixture.scheduler.operations, () => runInstall(rerun, fixture.context)), "pending-restart");
}));

/** admit and revoke refuse unless the record's bytes parse to exactly the record a reader returns. */
async function recordReadsBackExactly(path: string): Promise<InstallRecord> {
  const problems: string[] = [];
  const read = await readInstallRecord(path, problems);
  assert.deepEqual(problems, []);
  assert.equal(JSON.stringify(JSON.parse(await readFile(path, "utf8"))), JSON.stringify(read), "the record bytes match what admit and revoke read");
  return read;
}

void test("a sibling task host rename marks Herdr only with restart consent", schedulerOnly, () => hostSandbox(async (fixture) => {
  written(await runInstall(request, fixture.context));
  const operations = fixture.scheduler.operations;
  const notReady = { ...fixture.context, host: { ...fixture.context.host, readiness: () => Promise.resolve({ ready: false as const, reason: "services did not start" }) } };
  await editRecord(fixture.recordPath, (record) => { record.pendingRestarts.push(fixture.connector); });
  fixture.scheduler.alteredHosts.add(fixture.connector);
  const unflaggedCalls = operations.length;
  assert.equal((await runInstall(rerun, notReady)).status, "refused");
  const unmarked = await recordReadsBackExactly(fixture.recordPath);
  assert.deepEqual([unmarked.pendingRestarts.includes(fixture.herdr), unmarked.taskHostRestarts?.includes(fixture.herdr) ?? false], [false, false]);
  assert.deepEqual(operations.slice(unflaggedCalls), [`replace ${fixture.connector}`]);

  await editRecord(fixture.recordPath, (record) => { record.pendingRestarts = [fixture.connector]; delete record.taskHostRestarts; });
  fixture.scheduler.alteredHosts.add(fixture.connector);
  assert.equal((await runInstall({ ...rerun, restartHerdr: true }, notReady)).status, "refused");
  const marked = await recordReadsBackExactly(fixture.recordPath);
  assert.ok(marked.pendingRestarts.includes(fixture.herdr) && marked.taskHostRestarts?.includes(fixture.herdr) === true, "the rename-aside marks Herdr");
  assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runInstall(rerun, fixture.context)), "task-host-changed");

  await editRecord(fixture.recordPath, (record) => { record.pendingRestarts = [fixture.connector]; delete record.taskHostRestarts; });
  fixture.scheduler.alteredHosts.add(fixture.connector);
  let calls = operations.length;
  written(await runInstall(rerun, fixture.context));
  assert.deepEqual(operations.slice(calls), [`replace ${fixture.connector}`]);
  const cleared = await recordReadsBackExactly(fixture.recordPath);
  assert.deepEqual([cleared.pendingRestarts.includes(fixture.herdr), cleared.taskHostRestarts], [false, undefined], "readiness clears the mark and the advisory field");
  calls = operations.length;
  written(await runInstall(rerun, fixture.context));
  assert.deepEqual(operations.slice(calls), [], "an unflagged rerun after readiness skips Herdr");
}));

void test("a disabled, stopped host Herdr with no pending restart is started, not replaced or refused", schedulerOnly, () => hostSandbox(async (fixture) => {
  written(await runInstall(request, fixture.context));
  fixture.scheduler.stopped.add(fixture.herdr);
  fixture.scheduler.disabled.add(fixture.herdr);
  assert.equal((await recordReadsBackExactly(fixture.recordPath)).pendingRestarts.includes(fixture.herdr), false);
  const calls = fixture.scheduler.operations.length;
  written(await runInstall(rerun, fixture.context));
  assert.deepEqual(fixture.scheduler.operations.slice(calls), [`start ${fixture.herdr}`]);
  assert.equal(fixture.scheduler.disabled.has(fixture.herdr) || fixture.scheduler.stopped.has(fixture.herdr), false);
}));

type MemberFixture = Awaited<ReturnType<typeof memberFixture>>;

async function memberSandbox(body: (fixture: MemberFixture, windows: Awaited<ReturnType<typeof windowsMember>>) => Promise<void>): Promise<void> {
  await withSharedPowerShell(async () => {
    const fixture = await memberFixture("darwin");
    try {
      const windows = await windowsMember(fixture);
      fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
      written(await runMemberInstall(memberRequest, windows.context));
      await body(fixture, windows);
    } finally { await fixture.close(); }
  });
}

void test("an unflagged member install refuses each named cause and the catch-all before any write or supervisor call", () => memberSandbox(async (fixture, windows) => {
  const operations = windows.scheduler.operations;
  const rerunMember = { role: "member", overwrite: false } as const;
  for (const [cause, change] of [
    ["task-host-changed", (record: InstallRecord) => { record.pendingRestarts.push(MEMBER_HERDR); record.taskHostRestarts = [MEMBER_HERDR]; }],
    ["pending-restart", (record: InstallRecord) => { record.taskHostRestarts = []; }],
  ] as const) {
    await editRecord(fixture.paths.recordPath, change);
    assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runMemberInstall(rerunMember, windows.context)), cause);
  }
  await editRecord(fixture.paths.recordPath, (record) => { record.pendingRestarts = []; delete record.taskHostRestarts; });
  windows.scheduler.stopped.add("cairn.herdr");
  windows.scheduler.held.add("cairn.herdr");
  assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runMemberInstall(rerunMember, windows.context)), "not-running");
  windows.scheduler.held.delete("cairn.herdr");
  const calls = operations.length;
  written(await runMemberInstall(rerunMember, windows.context));
  assert.deepEqual(operations.slice(calls), ["start cairn.herdr"], "an unheld stopped Herdr is started without the flag");
}));

void test("a member removes an old Herdr service only with consent, and keeps one that turns up at removal time", () => memberSandbox(async (fixture, windows) => {
  const old = "cairn-old.herdr";
  const definitions = [{ path: `windows-task:\\${old}`, text: "old herdr task" }, { path: `launchers\\${old}.ps1`, text: "old herdr launcher" }];
  await editRecord<MemberInstallRecord>(fixture.paths.recordPath, (record) => {
    record.services[old] = { target: { kind: "windows-task", taskName: old }, recorded: definitions, pending: null, adopted: false, appliedDigest: null };
    record.memberApplication = { ...record.memberApplication!, pendingCleanup: [old] };
  });
  windows.scheduler.tasks.set(old, definitions);
  const operations = windows.scheduler.operations;
  const rerunMember = { role: "member", overwrite: true } as const;
  assert.equal(await refusedWithoutWrites(fixture.root, operations, () => runMemberInstall(rerunMember, windows.context)), "legacy-removal", "--overwrite never stands in for consent");

  // Gone at planning, back at removal: it stays, stays pending, and is reported.
  windows.scheduler.tasks.delete(old);
  const member = windows.context.member!;
  const context = { ...windows.context, member: { ...member, readiness: () => { windows.scheduler.tasks.set(old, definitions); return Promise.resolve(true); } } };
  fixture.output.length = 0;
  written(await runMemberInstall(rerunMember, context));
  assert.ok(fixture.output.includes(`Kept old Herdr service ${old}. Rerun with --restart-herdr to remove it.`), fixture.output.join("\n"));
  const kept = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as MemberInstallRecord;
  assert.deepEqual(kept.memberApplication?.pendingCleanup, [old]);
  assert.ok(old in kept.services);
  assert.equal(operations.includes(`remove ${old}`), false);

  written(await runMemberInstall({ ...rerunMember, restartHerdr: true }, windows.context));
  assert.ok(operations.includes(`remove ${old}`));
  const removed = JSON.parse(await readFile(fixture.paths.recordPath, "utf8")) as MemberInstallRecord;
  assert.equal(old in removed.services, false);
  assert.deepEqual(removed.memberApplication?.pendingCleanup, []);
}));

void test("a member follow-up pass checks consent before it writes the pending fleet-mode record, and the code survives the pass wrappers", () => memberSandbox(async (fixture, windows) => {
  const member = windows.context.member!;
  const fleetMode = join(fixture.paths.cairnState, "connector", "fleet-mode.json");
  const modeBefore = await readFile(fleetMode).catch(() => undefined);
  // A gateway fleet's follow-up pass would first record the member as pending, so a late check would leave that record behind.
  fixture.control.admission = { kind: "admitted", nodeId: "member-node",
    modelGateway: { mode: "gateway", relayUrl: `wss://relay.${DOMAIN}`, gatewayNodeId: "gateway-node", balancers: ["codex"] } };
  // The first pass has settled when admission is asked; a Herdr whose job then holds processes makes the follow-up pass a replace.
  const admission: NonNullable<typeof member.admission> = async (inputs) => {
    windows.scheduler.stopped.add("cairn.herdr");
    windows.scheduler.held.add("cairn.herdr");
    return member.admission!(inputs);
  };
  const operations = windows.scheduler.operations;
  const calls = operations.length;
  const outcome = await runMemberInstall({ role: "member", overwrite: false, scheduledReviewRepository: "tester/reviews" }, { ...windows.context, member: { ...member, admission } });
  assert.equal(outcome.status, "refused");
  if (outcome.status !== "refused") return;
  assert.deepEqual(outcome.reasonCode, { code: "herdr-change-needs-herdr-track", cause: "not-running" });
  assert.match(outcome.reason, /^follow-up pass refused after the first pass applied its config and services, which stay: Herdr would restart/u);
  assert.match(outcome.reason, /\(previous config saved: [^)]+\)$/u);
  assert.equal(operations.slice(calls).some((operation) => operation.endsWith("cairn.herdr")), false);
  assert.deepEqual(await readFile(fleetMode).catch(() => undefined), modeBefore);
}));

void test("a disabled, stopped member Herdr with no pending restart is started, not replaced or refused", () => memberSandbox(async (fixture, windows) => {
  windows.scheduler.stopped.add("cairn.herdr");
  windows.scheduler.disabled.add("cairn.herdr");
  const calls = windows.scheduler.operations.length;
  written(await runMemberInstall({ role: "member", overwrite: false }, windows.context));
  assert.deepEqual(windows.scheduler.operations.slice(calls), ["start cairn.herdr"]);
  assert.equal(windows.scheduler.disabled.has("cairn.herdr") || windows.scheduler.stopped.has("cairn.herdr"), false);
}));

/** Leaves the Herdr config as an install that stopped mid-restart does, and returns what recovery puts back. */
async function interruptedHerdrRestore(herdr: string) {
  const config = join(herdr, "config.toml");
  const backup = join(herdr, "config.toml.cairn-member-restore.json");
  const disabled = nativeRestoreConfig.replace("= true", "= false");
  await mkdir(herdr, { recursive: true });
  await writeFile(config, disabled, { mode: 0o600 });
  await writeFile(backup, JSON.stringify({ original: nativeRestoreConfig, disabled, mode: 0o600 }), { mode: 0o600 });
  return async () => {
    assert.equal(await readFile(config, "utf8"), nativeRestoreConfig);
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  };
}

void test("a host install refused at the Herdr question leaves an interrupted Herdr restore pending, and a yes recovers it", () => hostSandbox(async fixture => {
  await installGatewayHost(fixture);
  const recovered = await interruptedHerdrRestore(resolveHostInstallPaths(fixture.context.environment, request.nodeId).herdr);
  await editRecord(fixture.recordPath, record => { record.pendingRestarts.push(fixture.herdr); });
  const context: InstallContext = { ...fixture.context, host: { ...fixture.context.host,
    herdrRead: method => Promise.resolve(method === "agent.list" ? { type: "agent_list", agents: [] } : { type: "pane_list", panes: [] }) } };
  assert.equal(await refusedWithoutWrites(fixture.root, fixture.scheduler.operations, () => runInstall(rerun, context)), "pending-restart");
  written(await runInstall({ ...rerun, restartHerdr: true }, context));
  await recovered();
}));

void test("a member install refused at the Herdr question leaves an interrupted Herdr restore pending, and a yes recovers it", () => memberSandbox(async (fixture, windows) => {
  const recovered = await interruptedHerdrRestore(fixture.paths.herdr);
  await editRecord(fixture.paths.recordPath, record => { record.pendingRestarts.push(MEMBER_HERDR); });
  const member = windows.context.member!;
  const context = { ...windows.context, member: { ...member,
    herdrRead: () => Promise.resolve({ type: "agent_list", agents: [], panes: [] }) } };
  const rerunMember = { role: "member", overwrite: false } as const;
  assert.equal(await refusedWithoutWrites(fixture.root, windows.scheduler.operations, () => runMemberInstall(rerunMember, context)), "pending-restart");
  written(await runMemberInstall({ ...rerunMember, restartHerdr: true }, context));
  await recovered();
}));

async function resumeRelay(connector: NonNullable<ReturnType<typeof parseExistingConfig>["connector"]>, resumed: (name: string) => void) {
  await mkdir(connector.paths.stateRoot, { mode: 0o700, recursive: true });
  const key = await loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot);
  const listener = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(connector.paths.stateRoot), key,
    relay: () => assert.fail("Unexpected spawn"), privateWindowsPipe: {}, resumeReady: () => true,
    resumeInPane: target => { resumed(target.name); return Promise.resolve(); } });
  return async () => { await listener.close(); key.fill(0); };
}

/** A flagged host upgrade with two attached agents, whose restarted Herdr answers nothing for `restoreMilliseconds` on the test clock. */
async function upgradeSlowRestore(fixture: HostFixture, restoreMilliseconds: number) {
  await installGatewayHost(fixture);
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  const connector = parseExistingConfig(await readFile(paths.configPath, "utf8"), paths.configPath).connector!;
  await mkdir(paths.herdr, { recursive: true });
  const agents = ["worker", "other"].map((name, index) => ({ name, agent: "claude", pane_id: `w1:p${String(index + 1)}`, workspace_id: "w1",
    terminal_id: `before-${name}`, cwd: paths.home, agent_status: "idle",
    agent_session: { ...claudeSession, value: `${String(index + 1).repeat(8)}-1111-4111-8111-111111111111` } }));
  const clock = new SteppedAdmissionClock();
  let bootedAt: number | undefined;
  let readinessAt: number | undefined;
  const resumed: string[] = [];
  const leftOut: HerdrResumeIssue[] = [];
  fixture.launchctl.control.afterBootstrap = name => { if (name === fixture.herdr) bootedAt = clock.now(); return Promise.resolve(); };
  // A Herdr that never answers is left before the relay, so only a finite restore starts one.
  const relay = Number.isFinite(restoreMilliseconds) ? await resumeRelay(connector, target => resumed.push(target)) : undefined;
  try {
    await editRecord(fixture.recordPath, record => { record.pendingRestarts.push(fixture.herdr); });
    const outcome = await runInstall({ ...rerun, restartHerdr: true }, { ...fixture.context, host: { ...fixture.context.host, clock, herdrResume: leftOut,
      readiness: () => { readinessAt = clock.now(); return Promise.resolve({ ready: true }); },
      herdrRead: (method, paneId) => {
        if (bootedAt !== undefined && clock.now() - bootedAt < restoreMilliseconds) return Promise.reject(new Error("agent.list timed out"));
        if (method === "agent.list") return Promise.resolve({ type: "agent_list", agents: bootedAt === undefined ? agents : [] });
        if (method === "pane.list") return Promise.resolve({ type: "pane_list", panes: agents });
        if (method === "pane.process_info") return Promise.resolve({});
        const agent = agents.find(candidate => candidate.pane_id === paneId)!;
        return Promise.resolve({ pane: { ...agent, agent: null, terminal_id: `after-${agent.name}` } });
      } } });
    assert.ok(bootedAt !== undefined && readinessAt !== undefined);
    return { outcome, agents, resumed, leftOut, readinessWait: readinessAt - bootedAt };
  } finally { await relay?.(); }
}

void test("CAI-6477: a host Herdr that lists its agents only after 30 seconds resumes every agent", () => hostSandbox(async fixture => {
  const { outcome, resumed, readinessWait } = await upgradeSlowRestore(fixture, 30_000);
  written(outcome);
  assert.deepEqual(resumed.sort(), ["other", "worker"]);
  assert.ok(readinessWait >= 30_000, "host readiness starts after the restore");
  assert.equal(installCommandResult(outcome).exitCode, 0);
}, SOCKET_FIXTURE_PARENT));

void test("CAI-6477: a host Herdr that never answers exits non-zero and prints a resume line for each pane", () => hostSandbox(async fixture => {
  const { outcome, agents, resumed, leftOut, readinessWait } = await upgradeSlowRestore(fixture, Number.POSITIVE_INFINITY);
  written(outcome);
  assert.deepEqual(resumed, []);
  assert.deepEqual(leftOut.map(issue => issue.paneId), ["w1:p1", "w1:p2"], "setup is told which agents to count");
  assert.equal(readinessWait, 300_000);
  const command = installCommandResult(outcome);
  assert.equal(command.exitCode, 5);
  assert.deepEqual(command.stderr.trimEnd().split("\n"), [
    ...agents.map(agent => `herdr-resume-unconfirmed (${agent.pane_id}): ${agent.name}: Herdr did not finish restoring in 300 s (agent.list timed out)`),
    "2 agents need a manual resume.",
  ]);
  for (const agent of agents) {
    assert.ok(fixture.output.some(printed => printed.includes("HERDR_SOCKET_PATH=") && printed.endsWith(`herdr pane get ${agent.pane_id}`)));
    const line = fixture.output.find(printed => printed.startsWith(`cairn lane resume ${agent.name} `));
    assert.match(line ?? "", new RegExp(`--kind claude --pane ${agent.pane_id} --terminal '<terminal ID>' --cwd .+ --session ${agent.agent_session.value}$`, "u"));
  }
}));

void test("CAI-6477: the printed pane command reaches the configured Herdr socket from any window", () => hostSandbox(async fixture => {
  await installGatewayHost(fixture);
  const paths = resolveHostInstallPaths(fixture.context.environment, request.nodeId);
  const installed = await readFile(paths.configPath, "utf8");
  const installedUrl = parseExistingConfig(installed, paths.configPath).daemon.stateFeedUrl;
  await mkdir(paths.herdr, { recursive: true });
  await writeFile(join(paths.herdr, "config.toml"), "[session]\nresume_agents_on_restore = false\n");
  const agent = { name: "worker", agent: "claude", pane_id: "w1:p1", workspace_id: "w1", terminal_id: "before", cwd: "/work",
    agent_session: claudeSession, agent_status: "idle" };
  for (const [platform, url, expected] of [
    ["win32", `unix:///${encodeURIComponent("/./pipe/C:/herdr dir/herdr.sock")}`, "$env:HERDR_SOCKET_PATH='C:\\herdr dir\\herdr.sock'; herdr pane get w1:p1"],
    ["linux", "unix:/srv/herdr%20dir/herdr.sock", "HERDR_SOCKET_PATH='/srv/herdr dir/herdr.sock' herdr pane get w1:p1"],
  ] as const) {
    const priorText = installed.replace(JSON.stringify(installedUrl), JSON.stringify(url));
    const config = parseExistingConfig(priorText, paths.configPath);
    assert.equal(config.daemon.stateFeedUrl, url);
    let answering = true;
    const lines: string[] = [];
    // herdrRead stands in for the Herdr socket.
    const restore = memberHerdrRestore({ paths, priorText }, config, { clock: new SteppedAdmissionClock(), environment: {}, platform,
      print: line => lines.push(line), herdrRead: method => !answering ? Promise.reject(new Error("agent.list timed out"))
        : Promise.resolve(method === "agent.list" ? { type: "agent_list", agents: [agent] } : {}) })!;
    assert.equal(await restore.prepare(true, true), undefined);
    answering = false;
    await restore.interrupted();
    assert.ok(lines.includes(expected), lines.join("\n"));
  }
}));
