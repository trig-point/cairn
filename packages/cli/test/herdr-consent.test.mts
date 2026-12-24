import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { AGY_PATH_KEY, serviceName, type ServiceDefinition, type ServiceInspection, type ServiceManager } from "@cairn/host-service";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import { runInstall } from "./support/isolated-install-commands.mts";
import { applyServicePlan, digest, HostServiceFailure, markApplicationPending, planService, readInstallRecord, type InstallRecord, type ServicePlan } from "../src/host-install-record.ts";
import { herdrConsentRefusal, herdrDirectoryOfDefinition, herdrRerunHint, herdrRestartCheck } from "../src/install-herdr-lanes.ts";
import { installCommandResult } from "../src/install-command-result.ts";
import { hostGatewayRerunCommand, hostTunnelRerunCommand, memberGatewayRerunCommand, memberStatusRerunCommand } from "../src/install-command.ts";
import { parseInstallArguments } from "../src/cli-main.ts";
import { fixtureLaunchctl, prepareHostFixture, treeBytes } from "./host-install-fixture.mts";
import { fakeTaskScheduler, field } from "./support/windows-member-fixture.mts";
import { SetupInstallRefused, setupInstallFailure } from "../src/setup-types.ts";
import { receiptLocation, recordServicePlan, receiptSite } from "../src/install-receipt-writes.ts";

const DOMAIN = ["example", "test"].join(".");
const target = { kind: "launchd", label: "cairn.herdr" } as const;
const spec: ServicePlan["spec"] = { target, program: "/fixture/herdr", arguments: ["server"], workingDirectory: "/fixture", environment: {}, agentCommands: [], run: { kind: "always" } };
const rendered: readonly ServiceDefinition[] = [{ path: "/agents/cairn.herdr.plist", text: "herdr definition" }];
const changed: readonly ServiceDefinition[] = [{ path: "/agents/cairn.herdr.plist", text: "earlier herdr definition" }];
const configDigest = digest("herdr spec");

void test("a launchd Herdr upgrade names changed plist fields before any write or restart", async () => {
  const root = await darwinPrivateTempDirectory(join(tmpdir(), "cairn-herdr-fields-"));
  try {
    const repositoryRoot = join(root, "release");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const { context, launchctl } = await prepareHostFixture({ docker: ABSENT_DOCKER, platform: "darwin", repositoryRoot,
      runningNodeVersion: "v22.23.4", environment: { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } });
    const request = { role: "host", nodeId: "host-node", overwrite: false, browserOrigin: `https://browser.${DOMAIN}`,
      uplinkHostname: `uplink.${DOMAIN}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/corpus.git`, reviewResearchHost: "research-node" } as const;
    const initial = await runInstall(request, context);
    assert.equal(initial.status, "written", initial.status === "refused" ? initial.reason : "");
    const plist = join(repositoryRoot, "agents", "cairn.herdr.plist");
    const live = await readFile(plist, "utf8");
    assert.match(live, /<key>PATH<\/key><string>[^<]+<\/string>/u);
    const liveProgram = /<key>ProgramArguments<\/key><array>(<string>[^<]+<\/string>)/u.exec(live)?.[1];
    assert.ok(liveProgram);
    await writeFile(plist, live.replace("<key>Label</key>", `<key>Program</key>${liveProgram}<key>UnknownFixtureField</key><string>private-live-value</string><key>Label</key>`)
      .replace("<key>PATH</key>", "<key>UNKNOWN_FIXTURE_ENV</key><string>private-env-value</string><key>PATH</key>"));
    const manager: ServiceManager = { ...launchctl.manager, render: spec => launchctl.manager.render(serviceName(spec.target) === "cairn.herdr"
      ? { ...spec, pathLead: "/fixture-new-shim", environment: { ...spec.environment, PROCESS_LAUNCHED_BY_Q: "private-fixture-value" } } : spec) };
    const before = await treeBytes(root);
    const calls = launchctl.calls.length;
    const outcome = await runInstall({ role: "host", nodeId: request.nodeId, overwrite: false }, { ...context, host: { ...context.host, manager } });
    assert.deepEqual(await treeBytes(root), before);
    assert.deepEqual(launchctl.calls.slice(calls).filter((call) => ["bootstrap", "bootout", "kickstart"].includes(call[1] ?? "")), []);
    assert.deepEqual(outcome, { status: "refused",
      reasonCode: { code: "herdr-change-needs-herdr-track", cause: "definition-changed" },
      reason: "Herdr would restart (definition changed: EnvironmentVariables.PATH, EnvironmentVariables.PROCESS_LAUNCHED_BY_Q, Program, other launchd fields), which ends its panes. Rerun the same command with --restart-herdr.",
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

function record(overrides: Partial<InstallRecord> = {}, recorded = rendered, appliedDigest = configDigest): InstallRecord {
  return { version: 1, services: { "cairn.herdr": { target, recorded, pending: null, adopted: false, appliedDigest } }, pendingRestarts: [], tunnelDigest: null, ...overrides };
}

function present(overrides: Partial<Extract<ServiceInspection, { status: "present" }>> = {}, definitions = rendered): ServiceInspection {
  return { status: "present", name: "cairn.herdr", definitions, loaded: true, running: true, ...overrides };
}

const unexpected = (method: string) => () => assert.fail(`unexpected ${method}`);

function planner(inspection: ServiceInspection): ServiceManager {
  return { render: () => Promise.resolve({ status: "rendered", name: "cairn.herdr", definitions: rendered }), inspect: () => Promise.resolve(inspection),
    register: unexpected("register"), replace: unexpected("replace"), remove: unexpected("remove"), start: unexpected("start") };
}

async function plan(inspection: ServiceInspection, saved: InstallRecord, overwrite = false): Promise<ServicePlan> {
  const problems: string[] = [];
  const planned = await planService(planner(inspection), spec, configDigest, saved, overwrite, problems);
  assert.deepEqual(problems, []);
  return planned!;
}

void test("LaunchDaemon planning requires ownership and Herdr restart consent for migration", async () => {
  const system = [{ path: "/Library/LaunchDaemons/cairn.herdr.plist", text: "Herdr daemon definition" }];
  const render: ServiceManager["render"] = () => Promise.resolve({ status: "rendered", name: target.label, definitions: system, requiresOwnedPrior: true });
  const manager = { ...planner(present()), render };
  const problems: string[] = [];
  const migrating = await planService(manager, spec, configDigest, record(), false, problems);
  assert.deepEqual(problems, []);
  assert.equal(migrating?.operation, "replace");
  assert.deepEqual(migrating.apply?.expectedDefinitions, rendered);
  assert.match(herdrConsentRefusal([migrating], [], false)?.reason ?? "", /--restart-herdr/u);
  assert.equal(herdrConsentRefusal([migrating], [], true), undefined);
  const unchanged = await planService({ ...planner(present({}, system)), render }, spec, configDigest, record({}, system), false, problems);
  assert.equal(unchanged?.operation, "skip");
  const unowned = await planService(manager, spec, configDigest, record({ services: {} }), true, problems);
  assert.equal(unowned, undefined);
  assert.match(problems.join("\n"), /recorded, owned service definition/u);
});

void test("a Herdr replace names its cause in fixed precedence: definition, task host, pending restart, then the observed condition", async () => {
  const pending = { pendingRestarts: ["cairn.herdr"] };
  const marked = { ...pending, taskHostRestarts: [target.label] };
  const cases: readonly (readonly [string, ServiceInspection, InstallRecord, boolean?])[] = [
    ["definition-changed", present({}, changed), record(marked, changed)],
    ["definition-changed", present(), record(marked, rendered, digest("older spec"))],
    ["task-host-changed", present(), record(marked)],
    ["pending-restart", present(), record(pending)],
    ["pending-restart", present(), record({ ...pending, taskHostRestarts: [] })],
    ["not-owned", present({}, changed), { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }, true],
    ["not-running", present({ running: false, jobHoldsProcesses: true }), record()],
    ["not-loaded", present({ loaded: false }), record()],
  ];
  for (const [cause, inspection, saved, overwrite] of cases) {
    const planned = await plan(inspection, saved, overwrite);
    assert.equal(planned.operation, "replace", cause);
    assert.equal(planned.herdrCause, cause);
    const refusal = herdrConsentRefusal([planned], [], false);
    assert.equal(refusal?.reasonCode.cause, cause);
    assert.equal(refusal?.reason, `Herdr would restart (${cause.replaceAll("-", " ")}), which ends its panes. Rerun the same command with --restart-herdr.`);
  }
  const plist = (path: string): readonly ServiceDefinition[] => [{ path: rendered[0]!.path,
    text: `<plist version="1.0"><dict><key>ProgramArguments</key><array><string>/fixture/herdr</string></array><key>EnvironmentVariables</key><dict><key>PATH</key><string>${path}</string></dict></dict></plist>` }];
  const saved = plist("/fixture/recorded");
  const live = plist("/fixture/live");
  const manager: ServiceManager = { ...planner(present({}, live)),
    render: () => Promise.resolve({ status: "rendered", name: target.label, definitions: saved }) };
  const problems: string[] = [];
  const drift = await planService(manager, spec, configDigest, record({}, saved), false, problems);
  assert.deepEqual(problems, []);
  assert.ok(drift);
  assert.deepEqual(drift.changed, ["EnvironmentVariables.PATH"]);
  assert.equal(herdrConsentRefusal([drift], [], false)?.reason,
    "Herdr would restart (definition changed: EnvironmentVariables.PATH), which ends its panes. Rerun the same command with --restart-herdr.");
});

void test("a stopped Herdr whose every definition matches is started, loaded or not, and a pending restart does not block it", async () => {
  for (const [inspection, saved] of [
    [present({ running: false }), record()],
    [present({ running: false, loaded: false }), record()],
    [present({ running: false }), record({ pendingRestarts: ["cairn.herdr"] })],
  ] as const) {
    const planned = await plan(inspection, saved);
    assert.equal(planned.operation, "start");
    assert.equal(planned.herdrCause, undefined);
    assert.equal(herdrConsentRefusal([planned], [], false), undefined, "a start needs no consent");
  }
  assert.equal((await plan(present(), record())).operation, "skip");
  assert.equal((await plan(present({ running: false, jobHoldsProcesses: true }), record())).operation, "replace", "a held job is never started");
});

void test("Windows Herdr consent names live and rendered fields and a changed appliedDigest", async () => {
  const scheduler = fakeTaskScheduler();
  const task = { kind: "windows-task", taskName: "cairn.herdr" } as const;
  const current = { ...spec, target: task, program: "C:/fixture/herdr.exe", workingDirectory: "C:/fixture" };
  const changed = { ...current, arguments: ["server", "--session", "private-rendered-value"], environment: { HERDR_SOCKET_PATH: "private-socket-value" } };
  const existing = await scheduler.manager.render(current);
  assert.equal(existing.status, "rendered");
  const priority = "Task/Settings/Priority";
  const recorded = existing.definitions.map(definition => definition.path.startsWith("windows-task:") ? {
    ...definition, text: `${definition.text}\n${field(priority, "7")}`,
  } : definition);
  scheduler.tasks.set(task.taskName, recorded.map(definition => ({ ...definition,
    text: definition.text.replace(field(priority, "7"), `${field(priority, "4")}\n${field("private-field-name", "private-live-value")}`),
  })));
  const manager: ServiceManager = { ...scheduler.manager, render: async (service) => {
    const next = await scheduler.manager.render(service);
    return next.status === "rendered" ? { ...next, definitions: next.definitions.map(definition => definition.path.startsWith("windows-task:")
      ? { ...definition, text: `${definition.text}\n${field(priority, "7")}` } : definition) } : next;
  } };
  const saved = record({ services: { [task.taskName]: { target: task, recorded, pending: null, adopted: false, appliedDigest: configDigest } } });
  const problems: string[] = [];
  const planned = await planService(manager, changed, digest("next config"), saved, false, problems);
  assert.deepEqual(problems, []);
  assert.ok(planned);
  const refusal = herdrConsentRefusal([planned], [], false);
  assert.equal(refusal?.reasonCode.cause, "definition-changed");
  assert.match(refusal?.reason ?? "", /live Task\/Settings\/Priority/u);
  assert.match(refusal?.reason ?? "", /rendered Launcher\.ProgramArguments/u);
  assert.match(refusal?.reason ?? "", /rendered Launcher\.EnvironmentVariables\.HERDR_SOCKET_PATH/u);
  assert.match(refusal?.reason ?? "", /appliedDigest/u);
  assert.doesNotMatch(refusal?.reason ?? "", /private-/u);
});

void test("a Herdr plan with a guarded apply stays a replace instead of a start", async () => {
  const paired: readonly ServiceDefinition[] = [{ path: "/agents/cairn.herdr.plist", text: `herdr definition <key>${AGY_PATH_KEY}</key>` }];
  const manager: ServiceManager = { ...planner(present({ running: false }, paired)), render: () => Promise.resolve({ status: "rendered", name: "cairn.herdr", definitions: paired }) };
  const problems: string[] = [];
  const planned = await planService(manager, spec, configDigest, record({}, paired), false, problems);
  assert.deepEqual(problems, []);
  assert.equal(planned?.apply !== undefined, true, "the prior Antigravity definition makes the apply guarded");
  assert.equal(planned?.operation, "replace");
  assert.equal(planned?.herdrCause, "not-running");
});

void test("markApplicationPending never owes a restart for a start, and a start records no receipt entry", async () => {
  const saved = record();
  const started: ServicePlan = { spec, definitions: rendered, operation: "start", digest: configDigest, adopted: false };
  markApplicationPending(saved, [started]);
  assert.deepEqual(saved.pendingRestarts, []);
  const directory = await mkdtemp(join(tmpdir(), "cairn-start-receipt-"));
  try {
    const site = receiptSite({ HOME: directory }, "darwin", "install-host");
    await recordServicePlan(site, started);
    await assert.rejects(readFile(receiptLocation(site)), { code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("the consent gate leaves an external-Herdr member alone unless an old Herdr service is present, and --overwrite never stands in", () => {
  const connector: ServicePlan = { spec: { ...spec, target: { kind: "launchd", label: "cairn.connector" } }, definitions: rendered, operation: "replace", digest: configDigest, adopted: false };
  assert.equal(herdrConsentRefusal([connector], [], false), undefined);
  assert.equal(herdrConsentRefusal([connector], [{ name: "old.herdr", present: false }, { name: "old.connector", present: true }], false), undefined);
  const refusal = herdrConsentRefusal([connector], [{ name: "old.herdr", present: true }], false);
  assert.deepEqual(refusal?.reasonCode, { code: "herdr-change-needs-herdr-track", cause: "legacy-removal" });
  assert.equal(herdrConsentRefusal([connector], [{ name: "old.herdr", present: true }], true), undefined);
});

void test("the Herdr stop recheck refuses without consent before it reads the session", async () => {
  let inspected = 0;
  const manager = { inspect: () => { inspected += 1; return Promise.resolve(present()); } } as unknown as ServiceManager;
  const replace: ServicePlan = { spec, definitions: rendered, operation: "replace", digest: configDigest, adopted: false, herdrCause: "pending-restart" };
  const refusal = await herdrRestartCheck(manager, false, () => assert.fail("the prepare hook never runs without consent"))([replace], true);
  assert.match(refusal ?? "", /^Herdr would restart \(pending restart\), which ends its panes\. Rerun the same command with --restart-herdr\.$/u);
  assert.equal(inspected, 0);
});

void test("the rerun hint names the flag for a pending Herdr replace and for a Herdr a sibling's rename-aside marked, never for a failed start", () => {
  const plans = (operation: ServicePlan["operation"]): ServicePlan[] => [{ spec, definitions: rendered, operation, digest: configDigest, adopted: false }];
  const flag = " with --restart-herdr";
  const marked = [target.label];
  assert.equal(herdrRerunHint(plans("replace"), { pendingRestarts: marked }), flag);
  assert.equal(herdrRerunHint(plans("replace"), { pendingRestarts: [] }), "");
  assert.equal(herdrRerunHint(plans("skip"), { pendingRestarts: marked, taskHostRestarts: marked }), flag, "a marked Herdr is replaced on rerun");
  assert.equal(herdrRerunHint(plans("start"), { pendingRestarts: marked, taskHostRestarts: marked }), flag);
  assert.equal(herdrRerunHint(plans("skip"), { pendingRestarts: [], taskHostRestarts: marked }), "", "a stale marker without its pending entry counts for nothing");
  assert.equal(herdrRerunHint(plans("start"), { pendingRestarts: marked }), "", "a failed start retries as a start");
});

void test("the advisory task-host field never rejects a record: malformed or stale values are dropped on read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-task-host-"));
  try {
    const path = join(directory, "record.json");
    const base = record({ pendingRestarts: ["cairn.herdr"] });
    for (const [value, expected] of [[["cairn.herdr", "cairn.gone"], ["cairn.herdr"]], ["not a list", undefined], [["cairn.connector"], undefined], [[7], undefined]] as const) {
      await writeFile(path, JSON.stringify({ ...base, taskHostRestarts: value }));
      const problems: string[] = [];
      const read = await readInstallRecord(path, problems);
      assert.deepEqual(problems, []);
      assert.deepEqual(read.taskHostRestarts, expected);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("a failed start never falls back to a replace and keeps the pending restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-start-failure-"));
  try {
    const path = join(directory, "record.json");
    const saved = record({ pendingRestarts: ["cairn.herdr"] });
    const started: ServicePlan = { spec, definitions: rendered, operation: "start", digest: configDigest, adopted: false };
    const manager: ServiceManager = { ...planner(present({ running: false })), start: () => Promise.resolve({ outcome: "failed", name: "cairn.herdr", step: "kickstart", message: "fixture" }) };
    await assert.rejects(applyServicePlan(manager, started, saved, path), (error: unknown) => error instanceof HostServiceFailure && error.operation === "start" && /at kickstart/u.test(error.message));
    assert.deepEqual(saved.pendingRestarts, ["cairn.herdr"]);
    assert.deepEqual(saved.services["cairn.herdr"]?.pending, null, "a start writes no pending definition");
    await assert.rejects(readFile(path), { code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

void test("--restart-herdr parses for host and member, and no printed rerun command carries it", () => {
  const host = parseInstallArguments(["install", "--role", "host", "--restart-herdr"], "node");
  const member = parseInstallArguments(["install", "--role", "member", "--restart-herdr"], "node");
  assert.equal(host.restartHerdr, true);
  assert.equal(member.restartHerdr, true);
  assert.equal(parseInstallArguments(["install", "--role", "member"], "node").restartHerdr, undefined);
  for (const command of [memberStatusRerunCommand("node", { printAdmitLine: true, browserOrigin: `https://browser.${DOMAIN}` }), memberGatewayRerunCommand("node"),
    hostGatewayRerunCommand("node", `relay.${DOMAIN}`), hostTunnelRerunCommand()]) assert.equal(command.includes("restart-herdr"), false, command);
});

void test("CAI-4909: --take-over-herdr parses for a member only, and --check needs it there", () => {
  const member = parseInstallArguments(["install", "--role", "member", "--take-over-herdr", "--check"], "node");
  assert.deepEqual(member.role === "member" && [member.takeOverHerdr, member.check], [true, true]);
  assert.equal(parseInstallArguments(["install", "--role", "member"], "node").role === "member" && "takeOverHerdr" in parseInstallArguments(["install", "--role", "member"], "node"), false);
  assert.throws(() => parseInstallArguments(["install", "--role", "member", "--check"], "node"), /--check requires --role host or --take-over-herdr/u);
  assert.throws(() => parseInstallArguments(["install", "--role", "host", "--take-over-herdr"], "node"), /--take-over-herdr requires --role member/u);
});

void test("the coded refusal leads the CLI line and survives the setup wrapper, which names setup's own consent", () => {
  const refusal = herdrConsentRefusal([{ spec, definitions: rendered, operation: "replace", digest: configDigest, adopted: false,
    herdrCause: "definition-changed", herdrChangedFields: ["EnvironmentVariables.PATH"] }], [], false)!;
  const wrapped = { ...refusal, reason: `follow-up pass refused after the first pass applied its config and services, which stay: ${refusal.reason} (previous config saved: x)` };
  assert.match(installCommandResult(wrapped).stderr, /^herdr-change-needs-herdr-track \(definition-changed\): cairn: follow-up pass refused/u);
  const failure = setupInstallFailure(wrapped);
  assert.ok(failure instanceof SetupInstallRefused);
  assert.deepEqual(failure.reasonCode, refusal.reasonCode);
  assert.equal(failure.message, "herdr-change-needs-herdr-track (definition-changed): follow-up pass refused after the first pass applied its config and services, which stay: "
    + "Herdr would restart (definition changed: EnvironmentVariables.PATH), which ends its panes. Rerun cairn setup with --restart-herdr. (previous config saved: x)", "setup keeps the install's own context");
  assert.equal(setupInstallFailure({ reason: "other" }) instanceof SetupInstallRefused, false);
});

void test("the host deploy runner reads the code and cause from install's real refusal output", async () => {
  const { installRefusal } = await import("../../../scripts/host-deploy-runner.mts");
  const refusal = herdrConsentRefusal([{ spec, definitions: rendered, operation: "replace", digest: configDigest, adopted: false,
    herdrCause: "definition-changed", herdrChangedFields: ["EnvironmentVariables.PATH"] }], [], false)!;
  const { stderr } = installCommandResult(refusal);
  assert.deepEqual(installRefusal(stderr), { code: "herdr-change-needs-herdr-track", cause: "definition-changed", line: stderr.split("\n")[0] });
  assert.equal(installRefusal(installCommandResult({ status: "refused", reason: refusal.reason }).stderr), undefined, "an uncoded refusal carries no code");
});

void test("the host deploy runner names what install's exits 3 and 4 mean", async () => {
  const { installExitReason } = await import("../../../scripts/host-deploy-runner.mts");
  const written = { status: "written", configPath: "config.json", role: "host", nodeId: "host-a" } as const;
  const retry = { notificationRetry: { operation: "application", recordPath: "retry.json" } } as const;
  const cases: [string, Parameters<typeof installCommandResult>[0], RegExp][] = [
    ["notifications unconfirmed", { ...written, ...retry }, /notifications are unconfirmed/iu],
    ["Claude registration failed with a retry record", { ...written, ...retry, claudeRegistrationFailed: true }, /notifications are unconfirmed/iu],
    ["corpus registration failed", { ...written, claudeRegistrationFailed: true }, /corpus registration failed/iu],
  ];
  for (const [name, outcome, meaning] of cases) {
    const result = installCommandResult(outcome);
    assert.match(installExitReason(result.exitCode), meaning, name);
    assert.match(result.stderr.replace("Notifications unconfirmed", "notifications are unconfirmed"), meaning, `${name}: install's own text says the same`);
  }
});

void test("install exits 5 with one coded line per unconfirmed or defaulted Herdr pane", () => {
  const written = { status: "written", configPath: "config.json", role: "host", nodeId: "host-a" } as const;
  const herdrResume = [
    { status: "unconfirmed", paneId: "w1:p1", name: "worker-one", reason: "Restored shell unconfirmed" },
    { status: "defaulted", paneId: "w1:p2", name: "worker-two", reason: "launch-settings-unavailable" },
  ] as const;
  const outcome = { ...written, herdrResume };
  const result = installCommandResult(outcome);
  assert.equal(result.exitCode, 5);
  assert.match(result.stdout, /^wrote the host config/u);
  assert.deepEqual(result.stderr.trimEnd().split("\n"), [
    "herdr-resume-unconfirmed (w1:p1): worker-one: Restored shell unconfirmed",
    "herdr-resume-defaulted (w1:p2): worker-two: launch-settings-unavailable",
    "1 agent needs a manual resume.",
  ]);
  assert.equal(installCommandResult(written).exitCode, 0);
});

void test("Herdr resume diagnostics keep install failure exits 3 and 4", () => {
  const written = { status: "written", configPath: "config.json", role: "member", nodeId: "member-a",
    herdrResume: [{ status: "unconfirmed", paneId: "w1:p1", name: "worker-one", reason: "Restored shell unconfirmed" }] } as const;
  const retry = { notificationRetry: { operation: "application", recordPath: "retry.json" } } as const;
  const cases = [
    [3, { ...written, ...retry }],
    [3, { ...written, ...retry, claudeRegistrationFailed: true }],
    [4, { ...written, claudeRegistrationFailed: true }],
  ] as const;
  for (const [exit, outcome] of cases) {
    const result = installCommandResult(outcome);
    assert.equal(result.exitCode, exit);
    assert.match(result.stderr, /^herdr-resume-unconfirmed \(w1:p1\): worker-one: Restored shell unconfirmed$/mu);
  }
});

void test("CAI-6033: a Herdr definition's folder is read only from an unescaped config home, so an escaped value never names a different folder", () => {
  const plist = (configHome: string) => [{ path: "/agents/cairn.herdr.plist", text: `<dict><key>EnvironmentVariables</key><dict><key>HOME</key><string>/fixture/user</string><key>XDG_CONFIG_HOME</key><string>${configHome}</string></dict></dict>` }];
  const unit = (configHome: string) => [{ path: "/units/cairn.herdr.service", text: `[Service]\nEnvironment="HOME=/fixture/user"\nEnvironment="XDG_CONFIG_HOME=${configHome}"\n` }];
  const task = [{ path: "herdr.ps1", text: "$env:HOME = '/fixture/user'\r\n$env:XDG_CONFIG_HOME = '/fixture/user/config'\r\n" }];
  assert.equal(herdrDirectoryOfDefinition(plist("/fixture/user/config"), "launchd"), "/fixture/user/config/herdr");
  assert.equal(herdrDirectoryOfDefinition(unit("/fixture/user/config"), "systemd-user"), "/fixture/user/config/herdr");
  assert.equal(herdrDirectoryOfDefinition(task, "windows-task"), "/fixture/user/config/herdr");
  assert.equal(herdrDirectoryOfDefinition([{ path: "/agents/cairn.herdr.plist", text: "<key>HOME</key><string>/fixture/user</string>" }], "launchd"), "/fixture/user/.config/herdr");
  for (const [definitions, kind] of [[plist("/fixture/a&amp;b"), "launchd"], [unit("/fixture/a%%b"), "systemd-user"], [unit("/fixture/a\\\\b"), "systemd-user"],
    [[...plist("/fixture/one"), ...plist("/fixture/two")], "launchd"], [plist("relative"), "launchd"],
    [plist("/fixture/user/../config"), "launchd"], [plist("/fixture/./config"), "launchd"], [unit("/fixture/user/../config"), "systemd-user"]] as const) {
    assert.equal(herdrDirectoryOfDefinition(definitions, kind), undefined, definitions.map(({ text }) => text).join("\n"));
  }
});

void test("CAI-6033: a config home the launchd writer escapes never reads as the literal folder its escaped text spells", { skip: process.platform === "win32" ? "launchd rendering" : false }, async () => {
  const target = { kind: "launchd" as const, label: "cairn.herdr" };
  const spec = { target, program: process.execPath, arguments: ["server"], workingDirectory: "/x", environment: { HOME: "/x", XDG_CONFIG_HOME: "/x/a&b" },
    agentCommands: [], run: { kind: "always" as const } };
  const rendered = await fixtureLaunchctl(join(tmpdir(), "cai-6033-unused-agents")).manager.render(spec);
  assert.equal(rendered.status, "rendered");
  assert.ok(rendered.status === "rendered" && rendered.definitions.some(({ text }) => text.includes("<string>/x/a&amp;b</string>")), "the writer escaped the config home");
  assert.equal(herdrDirectoryOfDefinition(rendered.status === "rendered" ? rendered.definitions : [], "launchd"), undefined);
});
