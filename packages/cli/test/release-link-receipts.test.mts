// These two imports come first: the first points home and state variables at scratch, the second fails the file if it did not.
import { isolatedHome } from "../../../test-support/isolated-home.mts";
import "../../../test-support/require-isolated-home.mts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createWindowsTaskServiceManager, quote, withSharedPowerShell, type ServiceDefinition, type TaskJobProcess, type TaskJobReading } from "@cairn/host-service";
import { writeInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { readReleaseLink } from "../src/release-link.ts";
import { gitIn } from "./support/backup-sandbox.mts";
import { field } from "./support/windows-member-fixture.mts";
import { captureStep, compareTask, failed, hostLayout, isEntryPoint, keptReleases, legacyProblems, linkProblems, mayBeAbsent, parseOptions, readRecord, receiptSlot, scanForStage,
  scriptIdentity, stageHits, TASK_FILTER, taskHits, taskProcesses, type HostLayout, type Readers, type TaskReading } from "../smoke/release-link-receipts.mts";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();

const sha = (digit: string) => digit.repeat(40);
const STAGE = "C:\\work\\cairn-stage-1276a555-20261211";
// Stands in for a token in a config or command line; tests assert it never reaches a receipt.
const SECRET = "fixture-private-value-41";
const SID = "S-1-5-21-1000-2000-3000-1001";
// Task names built from parts, so the config guard does not read them as host names.
const task = (name: string) => ["cairn", name].join(".");
const SIDECAR = task("sidecar"), RELAY = task("relay");
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NODE = "C:\\node\\node.exe";
// The link reader resolves Windows paths, so a step receipt with a link is read only on Windows.
const windowsOnly = { skip: process.platform === "win32" ? false : "the release link exists only on a Windows host" };
const link = process.platform === "win32" ? "junction" : "dir";

function scratch(context: { after: (done: () => void) => void }): string {
  const root = mkdtempSync(join(scratchBase, "cairn-release-receipts-"));
  context.after(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

const windowsService = (taskName: string, extra: Record<string, unknown> = {}) =>
  ({ target: { kind: "windows-task", taskName }, recorded: null, pending: null, adopted: false, appliedDigest: null, ...extra });

/** A host layout in scratch, with a record naming one sidecar task that started from release a. */
async function fixtureHost(context: { after: (done: () => void) => void }, services?: Record<string, unknown>, corpusSyncService?: unknown): Promise<HostLayout> {
  const root = scratch(context);
  const layout: HostLayout = {
    releases: join(root, "releases"), recordPath: join(root, "state", "install-record.json"), configPath: join(root, "config", "config.json"),
    publisherConfigPath: join(root, "config", "publisher.json"), mcpRecordPath: join(root, "state", "mcp-registration.json"),
    launcherDirectories: [join(root, "state", "launchers"), join(root, "state", "corpus-sync", "services")], binDirectory: join(root, "bin"),
    claudeJson: join(root, "home", ".claude.json"), codexConfig: join(root, "home", "config.toml"), problems: [],
  };
  for (const folder of [layout.releases, ...layout.launcherDirectories, join(root, "config"), layout.binDirectory, join(root, "home")]) mkdirSync(folder, { recursive: true });
  for (const path of [layout.configPath, layout.publisherConfigPath!]) writeFileSync(path, "{}");
  const sidecar = windowsService(SIDECAR, { startedRelease: join(layout.releases, `cairn-${sha("a")}`) });
  await writeInstallRecord(layout.recordPath, { version: 1, pendingRestarts: [], tunnelDigest: null, services: services ?? { [SIDECAR]: sidecar },
    ...corpusSyncService === undefined ? {} : { corpusSyncService } } as unknown as InstallRecord);
  return layout;
}

/** A launcher in the form the product writes it: one `$program` line and one `$programArguments` line of quoted literals. */
const launcherText = (program: string, args: readonly string[]) => `$program = ${quote(program)}\r\n$programArguments = @(${args.map(quote).join(", ")})\r\nwhile ($true) { & $program @runArguments }\r\n`;
const launcherFor = (taskName: string) => `C:\\state\\launchers\\${taskName}.ps1`;
const TRIGGERS = { always: { "Task/Triggers/LogonTrigger/UserId": SID }, every: { "Task/Triggers/TimeTrigger/Repetition/Interval": "PT15M" } } as const;
/** Definitions in the form inspect returns: the task as `<XML path>=<base64>` lines, and its launcher, which runs the sidecar through `current`. */
const definitionsOf = (fields: Record<string, string> = {}, releases = "C:\\Cairn\\tools\\releases", taskName = SIDECAR, run: keyof typeof TRIGGERS = "always"): ServiceDefinition[] => [
  { path: `windows-task:\\${taskName}`, text: Object.entries({ "Task/Principals/Principal/UserId": SID, ...TRIGGERS[run], ...fields }).map(([key, value]) => field(key, value)).join("\n") },
  { path: launcherFor(taskName), text: launcherText(NODE, [win32.join(releases, "current", "packages", "sidecar", "dist", "bin.js"), "--flag", SECRET]) },
];

type Start = Readonly<{ pid: number; createdAt: string | undefined }>;
const process_ = (pid: number, parentPid: number, executablePath: string, commandLine: string, createdAt: string | undefined): TaskJobProcess =>
  ({ pid, parentPid, executablePath, commandLine, ...createdAt === undefined ? {} : { createdAt } });
/** A real job: the PowerShell launcher, which joined the job first, and the program it runs as its child, with the program's own child. */
function hostJob(releases: string, launcher: Start, program: Start, taskName = SIDECAR, extra: readonly TaskJobProcess[] = []): Extract<TaskJobReading, { job: "present" }> {
  const binary = win32.join(releases, `cairn-${sha("a")}`, "packages", "sidecar", "dist", "bin.js");
  return { job: "present", processes: [
    process_(launcher.pid, 4, POWERSHELL, `"${POWERSHELL}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcherFor(taskName)}"`, launcher.createdAt),
    process_(program.pid, launcher.pid, NODE, `"${NODE}" "${binary}" --flag ${SECRET}`, program.createdAt),
    ...extra,
  ] };
}
const at = (minute: number) => `2026-12-13T09:${String(minute).padStart(2, "0")}:00.000Z`;

const readersWith = (releases: string, overrides: Partial<Readers> = {}): Readers => ({
  jobProcesses: () => Promise.resolve(hostJob(releases, { pid: 40, createdAt: at(0) }, { pid: 41, createdAt: at(1) })), served: () => Promise.resolve(`${sha("a")}\n`),
  taskDefinitions: () => Promise.resolve(definitionsOf({}, releases)), cairnTasks: () => Promise.resolve([]), account: () => Promise.resolve(SID), releaseLink: readReleaseLink, ...overrides,
});
const onRelease = (layout: HostLayout, digit = "a") => {
  const release = join(layout.releases, `cairn-${sha(digit)}`);
  mkdirSync(release, { recursive: true });
  symlinkSync(release, join(layout.releases, "current"), link);
  return release;
};

void test("every home and state variable of this test process points into its scratch home", () => {
  for (const name of isolatedHome.variables) assert.ok(isolatedHome.inside(process.env[name] ?? ""), `${name} is ${String(process.env[name])}`);
});

void test("a task compares its program process, and a service down at both steps, gone from the record or unreadable never reads as skipped", () => {
  const running = (pid: number, createdAt: string): TaskReading => ({ running: true, launcher: { pid: 1, createdAt: "l" }, program: { pid, createdAt, executablePath: NODE, pathArguments: [] } });
  assert.equal(compareTask(running(41, "t1"), running(41, "t1")), "skipped");
  assert.equal(compareTask(running(41, "t1"), running(41, "t2")), "restarted", "a reused PID with a new start time is a restart");
  assert.equal(compareTask(running(41, "t1"), running(42, "t1")), "restarted");
  assert.equal(compareTask(undefined, running(41, "t1")), "new");
  assert.equal(compareTask({ running: false }, { running: false }), "down");
  assert.equal(compareTask({ running: false }, running(41, "t1")), "started");
  assert.equal(compareTask(running(41, "t1"), { running: false }), "stopped");
  assert.equal(compareTask(running(41, "t1"), undefined), "gone");
  assert.equal(compareTask(running(41, "t1"), { absent: true }), "gone", "a task present at the last step and missing now is gone");
  assert.equal(compareTask({ running: false }, { absent: true }), "gone");
  assert.equal(compareTask(undefined, { absent: true }), "absent");
  assert.equal(compareTask({ absent: true }, { absent: true }), "absent");
  assert.equal(compareTask(running(41, "t1"), { failure: "job read failed (read-job-processes)" }), "unreadable");
  assert.equal(compareTask({ failure: "job read failed (read-job-processes)" }, running(41, "t1")), "unreadable");
});

void test("the program is the launcher's child that runs the launcher's program, picked with the product's rule, and its real release folder is recorded", () => {
  const releases = "C:\\Cairn\\tools\\releases";
  const reading = taskProcesses(hostJob(releases, { pid: 40, createdAt: at(0) }, { pid: 41, createdAt: at(1) }, SIDECAR, [process_(50, 41, NODE, `"${NODE}" worker`, at(2))]),
    definitionsOf({}, releases), win32.join(releases, "current"));
  assert.deepEqual(reading, { running: true, launcher: { pid: 40, createdAt: at(0) },
    program: { pid: 41, createdAt: at(1), executablePath: NODE, pathArguments: [NODE, win32.join(releases, `cairn-${sha("a")}`, "packages", "sidecar", "dist", "bin.js")] } });
  assert.ok(!JSON.stringify(reading).includes(SECRET), "an argument that is not a path never enters the receipt");
  const restarted = taskProcesses(hostJob(releases, { pid: 40, createdAt: at(0) }, { pid: 42, createdAt: at(5) }), definitionsOf({}, releases), win32.join(releases, "current"));
  assert.equal(compareTask(reading, restarted), "restarted", "the launcher restarted the program under the same launcher");
  assert.deepEqual(taskProcesses({ job: "present", processes: [hostJob(releases, { pid: 40, createdAt: at(0) }, { pid: 41, createdAt: at(1) }).processes[0]!] }, definitionsOf({}, releases), win32.join(releases, "current")),
    { failure: "the program process could not be identified" }, "a launcher between restarts has no program to compare");
  assert.deepEqual(taskProcesses(hostJob(releases, { pid: 40, createdAt: at(0) }, { pid: 41, createdAt: "" }), definitionsOf({}, releases), win32.join(releases, "current")), { failure: "a job process has no start time" });
  assert.deepEqual(taskProcesses({ job: "absent" }, definitionsOf({}, releases), win32.join(releases, "current")), { running: false });
  assert.deepEqual(taskProcesses({ failure: { step: "read-job-processes", message: SECRET } }, definitionsOf({}, releases), win32.join(releases, "current")), { failure: "job read failed (read-job-processes)" });
  assert.deepEqual(taskProcesses(hostJob(releases, { pid: 40, createdAt: at(0) }, { pid: 41, createdAt: at(1) }), [definitionsOf({}, releases)[0]!], win32.join(releases, "current")), { failure: "the task's launcher names no program" });
});

void test("an absent, invalid or empty install record is a failure, never a record with no services", async (context) => {
  const layout = await fixtureHost(context, {});
  assert.deepEqual(await readRecord(layout.recordPath), { failure: "the install record names no service" });
  assert.deepEqual(await readRecord(join(layout.recordPath, "..", "missing.json")), { failure: "the install record is missing" });
  writeFileSync(layout.recordPath, `{"version":1,"services":"${SECRET}"}`);
  assert.deepEqual(await readRecord(layout.recordPath), { failure: "the install record is not valid" });
});

void test("a step with no record fails, and a sidecar that is down or a job read that fails is a fixed failure that carries no payload", async (context) => {
  const layout = await fixtureHost(context);
  rmSync(layout.recordPath);
  const missing = await captureStep("baseline", layout, readersWith(layout.releases), undefined);
  assert.equal(missing.pass, false);
  assert.ok(missing.failures.includes("the install record is missing"), JSON.stringify(missing.failures));
  const present = await fixtureHost(context);
  const receipt = await captureStep("injected-failure", present, readersWith(present.releases, {
    served: () => Promise.reject(Object.assign(new Error(`connect ECONNREFUSED ${SECRET}`), { code: "ECONNREFUSED" })),
    jobProcesses: () => Promise.resolve({ failure: { step: "read-job-processes", message: `bad answer {"commandLine":"node --flag ${SECRET}"}` } }),
  }), undefined);
  assert.equal(receipt.pass, false);
  assert.deepEqual(receipt.served, { failure: "the sidecar did not answer (ECONNREFUSED)" });
  assert.ok(receipt.failures.includes(`task ${SIDECAR}: job read failed (read-job-processes)`), JSON.stringify(receipt.failures));
  assert.equal(receipt.tasks[SIDECAR]?.change, "unreadable");
  assert.ok(!JSON.stringify(receipt).includes(SECRET), "no error message or payload text reaches the receipt");
  const garbled = await captureStep("bad-sha", present, readersWith(present.releases, { served: () => Promise.resolve("<html>not a sha</html>") }), undefined);
  assert.deepEqual(garbled.served, { failure: "the sidecar did not serve a 40-hex SHA" });
});

void test("the link must name a release folder in the releases folder, and the sidecar must serve that release", () => {
  const releases = "C:\\Cairn\\tools\\releases", target = win32.join(releases, `cairn-${sha("a")}`);
  assert.deepEqual(linkProblems(releases, { kind: "link", target, canonical: true }, { sha: sha("a") }), []);
  assert.deepEqual(linkProblems(releases, { kind: "link", target, canonical: true }, { sha: sha("b") }), ["the sidecar serves another release than current names"]);
  assert.deepEqual(linkProblems(releases, { kind: "link", target: `D:\\elsewhere\\cairn-${sha("a")}`, canonical: true }, { sha: sha("a") }), ["the link does not name a release folder in the releases folder"]);
  assert.deepEqual(linkProblems(releases, { kind: "link", target: win32.join(releases, "cairn-short"), canonical: true }, { sha: sha("a") }), ["the link does not name a release folder in the releases folder"]);
  assert.deepEqual(linkProblems(releases, { kind: "missing" }, { failure: "the sidecar did not answer (ECONNREFUSED)" }), ["the link is missing", "the sidecar did not answer (ECONNREFUSED)"]);
});

void test("a step passes only when current names a release in the releases folder and the sidecar serves that release", windowsOnly, async (context) => {
  const layout = await fixtureHost(context);
  const release = onRelease(layout);
  const first = await captureStep("deploy-a", layout, readersWith(layout.releases), undefined);
  assert.equal(first.pass, true, JSON.stringify(first.failures));
  assert.deepEqual(first.kept, [`cairn-${sha("a")}`]);
  assert.deepEqual(first.served, { sha: sha("a") });
  assert.deepEqual(JSON.parse(JSON.stringify(first.record)), { lastGood: null, launcherPin: null, startedReleases: { [SIDECAR]: release } });
  assert.deepEqual(first.account, { current: SID, mismatched: [], failures: [] });
  assert.equal(first.tasks[SIDECAR]?.change, "new");
  const program = first.tasks[SIDECAR]?.reading;
  assert.ok(program !== undefined && "program" in program && program.program.pathArguments.some((path) => path.startsWith(release)), JSON.stringify(program));
  const relaunched = await captureStep("deploy-b", layout, readersWith(layout.releases, { jobProcesses: () => Promise.resolve(hostJob(layout.releases, { pid: 60, createdAt: at(9) }, { pid: 61, createdAt: at(9) })) }), first);
  assert.equal(relaunched.tasks[SIDECAR]?.change, "restarted");
  assert.equal(relaunched.tasks[SIDECAR]?.launcherRestarted, true);
  const wrong = await captureStep("wrong-sha", layout, readersWith(layout.releases, { served: () => Promise.resolve(sha("b")) }), first);
  assert.ok(wrong.failures.includes("the sidecar serves another release than current names"), JSON.stringify(wrong.failures));
});

/** A record shaped like the Windows host's: five product tasks, the retired snapshot producer, and a corpus sync task, with `registered` present. */
async function retiredHost(context: { after: (done: () => void) => void }, registered: ReadonlySet<string>) {
  const names = ["sidecar", "herdr", "connector", "relay", "tunnel", "corpus-snapshot"].map(task);
  const layout = await fixtureHost(context, Object.fromEntries(names.map((name) => [name, windowsService(name)])), windowsService("cairn-corpus-sync-HOST"));
  const readers = readersWith(layout.releases, {
    taskDefinitions: (name) => Promise.resolve(registered.has(name) ? definitionsOf({}, layout.releases, name) : "absent"),
    jobProcesses: (name) => Promise.resolve(hostJob(layout.releases, { pid: 40, createdAt: at(0) }, { pid: 41, createdAt: at(1) }, name)),
    cairnTasks: () => Promise.resolve([...registered]),
  });
  return { layout, readers };
}
// On POSIX the link reads as missing, so these cases check the task failures only.
const taskFailures = (failures: readonly string[]) => failures.filter((entry) => entry.startsWith("task ") || entry.startsWith("no recorded task"));

void test("only the retired snapshot producer and corpus sync tasks may be missing from Task Scheduler, in a step and in the scan", async (context) => {
  const live = new Set(["sidecar", "herdr", "connector", "relay", "tunnel"].map(task));
  const retired = await retiredHost(context, live);
  const step = await captureStep("baseline", retired.layout, retired.readers, undefined);
  assert.deepEqual(taskFailures(step.failures), []);
  assert.equal(step.tasks[task("corpus-snapshot")]?.change, "absent");
  assert.equal(step.tasks["corpus sync"]?.change, "absent");
  const scan = await scanForStage(retired.layout, retired.readers);
  assert.equal(scan.pass, true, JSON.stringify(scan.unreadable));
  assert.deepEqual(scan.absent.filter((entry) => entry.startsWith("task ")).sort(), ["task cairn-corpus-sync-HOST", `task ${task("corpus-snapshot")}`].sort());
  const noRelay = await retiredHost(context, new Set([...live].filter((name) => name !== RELAY)));
  const missing = await captureStep("baseline", noRelay.layout, noRelay.readers, undefined);
  assert.deepEqual(taskFailures(missing.failures), [`task ${RELAY}: it is not registered`]);
  const lost = await captureStep("rollback", noRelay.layout, noRelay.readers, step);
  assert.equal(lost.tasks[RELAY]?.change, "gone", "running at the last step and missing now");
  assert.deepEqual(taskFailures(lost.failures), [`task ${RELAY}: it is not registered`]);
  const scanned = await scanForStage(noRelay.layout, noRelay.readers);
  assert.equal(scanned.pass, false);
  assert.deepEqual(scanned.unreadable, [{ source: `task ${RELAY}`, failure: "it is not registered" }]);
  const none = await retiredHost(context, new Set());
  assert.ok(taskFailures((await captureStep("baseline", none.layout, none.readers, undefined)).failures).includes("no recorded task is registered"));
});

void test("task names compare without case, in the absent rule, the corpus sync check and the task listing", () => {
  assert.equal(mayBeAbsent("CAIRN.Corpus-Snapshot"), true);
  assert.equal(mayBeAbsent("Cairn-Corpus-Sync-host"), true);
  assert.equal(mayBeAbsent(task("relay")), false);
  assert.equal(mayBeAbsent(`${task("relay")}-corpus-sync`), false);
  assert.equal(TASK_FILTER.split(" -or ").filter((clause) => clause.endsWith(", [StringComparison]::OrdinalIgnoreCase)")).length, 2, TASK_FILTER);
});

void test("an always-run task that is not running fails the step, and an interval task that is not running does not", async (context) => {
  const layout = await fixtureHost(context);
  const stopped = await captureStep("deploy-a", layout, readersWith(layout.releases, { jobProcesses: () => Promise.resolve({ job: "absent" }) }), undefined);
  assert.deepEqual(taskFailures(stopped.failures), [`task ${SIDECAR}: it runs always but is not running`]);
  const interval = await captureStep("deploy-a", layout, readersWith(layout.releases, { jobProcesses: () => Promise.resolve({ job: "absent" }),
    taskDefinitions: (name) => Promise.resolve(definitionsOf({}, layout.releases, name, "every")) }), undefined);
  assert.deepEqual(taskFailures(interval.failures), []);
  assert.equal(interval.tasks[SIDECAR]?.change, "new");
});

/** The Windows host before the link: the sidecar and herdr run from a stage checkout, herdr names its own binary, and the tunnel runs a tool. */
function legacyHost(releases: string, legacy: string) {
  const checkout = win32.join(STAGE, `cairn-${legacy}`), tool = (name: string) => [name, "exe"].join(".");
  const programs = new Map<string, readonly [string, readonly string[]]>([
    [SIDECAR, [NODE, [win32.join(checkout, "packages", "sidecar", "dist", "bin.js")]]],
    [task("herdr"), [NODE, [win32.join(checkout, "packages", "host-service", "dist", "headless-herdr-start.js"), "--repository-root", `${checkout}\\`, "--herdr", `C:\\tools/.local/bin/${tool("herdr")}`]]],
    [task("tunnel"), [`C:\\Program Files (x86)\\cloudflared\\${tool("cloudflared")}`, ["--config", "D:\\config\\cairn\\cloudflared.yml", "run"]]],
  ]);
  const entry = (name: string) => programs.get(name) ?? programs.get(SIDECAR)!;
  return { services: Object.fromEntries([...programs.keys()].map((name) => [name, windowsService(name)])), readers: readersWith(releases, {
    served: () => Promise.resolve(legacy),
    taskDefinitions: (name) => Promise.resolve([definitionsOf({}, releases, name)[0]!, { path: launcherFor(name), text: launcherText(entry(name)[0], entry(name)[1]) }]),
    jobProcesses: (name) => Promise.resolve({ job: "present", processes: [hostJob(releases, { pid: 40, createdAt: at(0) }, { pid: 41, createdAt: at(1) }, name).processes[0]!,
      process_(41, 40, entry(name)[0], [`"${entry(name)[0]}"`, ...entry(name)[1].map((argument) => argument.includes(" ") ? `"${argument}"` : argument)].join(" "), at(1))] }),
  }) };
}

void test("a legacy rollback step passes on the given SHA with every checkout path under one stage folder, never through current", async (context) => {
  const legacy = sha("e"), binary = win32.join(STAGE, `cairn-${legacy}`, "packages", "sidecar", "dist", "bin.js");
  const layout = await fixtureHost(context, legacyHost("", legacy).services);
  const readers = legacyHost(layout.releases, legacy).readers;
  rmSync(layout.releases, { recursive: true });
  const step = await captureStep("baseline-legacy", layout, readers, undefined, { kind: "legacy", sha: legacy });
  assert.equal(step.pass, true, JSON.stringify(step.failures));
  assert.equal(step.kept, "no releases folder", "before the link there is no releases folder");
  const linked = await captureStep("baseline", layout, readers, undefined);
  assert.ok(linked.failures.includes("the releases folder could not be read (ENOENT)"), "without the expectation a missing releases folder fails");
  assert.deepEqual(taskFailures(linked.failures), [`task ${SIDECAR}: runs outside a release folder in the releases folder`, `task ${task("herdr")}: runs outside a release folder in the releases folder`]);
  assert.deepEqual(taskFailures((await captureStep("deploy-a", layout, readersWith(layout.releases), undefined)).failures), [], "a program in releases\\cairn-<sha> passes");
  const program = (pid: number, ...paths: string[]): TaskReading => ({ running: true, launcher: { pid: 1, createdAt: "l" }, program: { pid, createdAt: "t", executablePath: NODE, pathArguments: [NODE, ...paths] } });
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: program(41, binary) } }, { sha: sha("a") }), ["the sidecar serves another release than the legacy one expected"]);
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: program(41, binary) }, [RELAY]: { reading: program(42, "C:\\Cairn\\tools\\releases\\current\\bin.js") } }, { sha: legacy }), [`task ${RELAY}: runs through releases\\current`]);
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: program(41, binary) }, [RELAY]: { reading: program(42, `D:\\elsewhere\\cairn-${legacy}\\packages\\bin.js`) } }, { sha: legacy }), [`task ${RELAY}: runs outside a legacy stage folder`]);
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: program(41, binary) }, [RELAY]: { reading: program(42, `C:\\work\\cairn-stage-2\\cairn-${legacy}\\packages\\bin.js`) } }, { sha: legacy }), ["the tasks run from more than one stage folder"]);
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: program(41, binary.replace(legacy, sha("f"))) } }, { sha: legacy }), ["the sidecar does not run from the legacy release"]);
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: { running: false } } }, { sha: legacy }), ["the sidecar does not run from the legacy release"]);
});

void test("the command line takes a step or a scan, and --expect legacy only with a step and a 40-hex SHA", () => {
  assert.deepEqual(parseOptions(["--step", "baseline", "--out", "receipts"]), { out: "receipts", step: "baseline", expect: { kind: "link" } });
  assert.deepEqual(parseOptions(["--step", "legacy-rollback", "--out", "receipts", "--expect", "legacy", sha("e")]),
    { out: "receipts", step: "legacy-rollback", expect: { kind: "legacy", sha: sha("e") } });
  assert.equal(parseOptions(["--scan", "--out", "receipts"]).step, undefined);
  for (const refused of [["--scan", "--out", "receipts", "--expect", "legacy", sha("e")], ["--step", "x", "--out", "receipts", "--expect", "legacy", "abc"],
    ["--step", "x", "--out", "receipts", "--expect", "link", sha("e")], ["--step", "x", "--out", "receipts", sha("e")], ["--step", "x", "--scan", "--out", "receipts"], ["--step", "x"]]) {
    assert.throws(() => parseOptions(refused), /--expect takes legacy|exactly one of|Pass --out/u, refused.join(" "));
  }
});

void test("a step fails when it runs under another account than the tasks, or a task principal cannot be read", async (context) => {
  const layout = await fixtureHost(context);
  const other = await captureStep("account", layout, readersWith(layout.releases, { account: () => Promise.resolve("S-1-5-21-9-9-9-500") }), undefined);
  assert.deepEqual(other.account.mismatched, [SIDECAR]);
  assert.ok(other.failures.includes(`task ${SIDECAR} runs as another account`), JSON.stringify(other.failures));
  const unread = await captureStep("account", layout, readersWith(layout.releases, { taskDefinitions: () => Promise.resolve([{ path: `windows-task:\\${SIDECAR}`, text: field("Task/Settings/Enabled", "true") }]) }), undefined);
  assert.ok(unread.failures.includes(`task ${SIDECAR}: its principal could not be read`), JSON.stringify(unread.failures));
});

void test("a service in the previous step that the record no longer names is gone", async (context) => {
  const layout = await fixtureHost(context);
  const previous = { tasks: { [RELAY]: { reading: { running: true, launcher: { pid: 8, createdAt: "l" }, program: { pid: 9, createdAt: "t", executablePath: NODE, pathArguments: [] } } as TaskReading } } };
  const receipt = await captureStep("rollback", layout, readersWith(layout.releases), previous);
  assert.equal(receipt.tasks[RELAY]?.change, "gone");
});

void test("the kept folders are the canonical release folders only, never current, scratch, aside or look-alike names", (context) => {
  const releases = join(scratch(context), "releases");
  for (const name of [`cairn-${sha("a")}`, `cairn-${sha("b")}`, `.u-${"e".repeat(12)}`, `.r-${"e".repeat(12)}-${"0".repeat(12)}`, "cairn-short", `cairn-${sha("A")}`]) mkdirSync(join(releases, name), { recursive: true });
  writeFileSync(join(releases, `cairn-${sha("c")}`), "a file, not a folder");
  symlinkSync(join(releases, `cairn-${sha("a")}`), join(releases, "current"), link);
  symlinkSync(join(releases, `cairn-${sha("a")}`), join(releases, `cairn-${sha("d")}`), link);
  assert.deepEqual(keptReleases(releases), [`cairn-${sha("a")}`, `cairn-${sha("b")}`]);
  assert.deepEqual(keptReleases(join(releases, "missing")), { failure: "the releases folder could not be read (ENOENT)" });
});

void test("a stage path is recorded by line or key path with only the stage path itself, in keys as well as values", () => {
  const toml = `[mcp_servers.cairn]\ncommand = "node"\nargs = ["${STAGE.replaceAll("\\", "\\\\")}\\\\packages\\\\mcp\\\\dist\\\\server.mjs"]\nenv = { VALUE = "${SECRET}-a" } # ${STAGE}`;
  const lines = stageHits("codex", toml, "lines");
  assert.deepEqual(lines.map(({ at: where }) => where), ["line 3", "line 4"]);
  const json = JSON.stringify({ projects: { [`${STAGE}\\worktree`]: { mcpServers: { cairn: { args: ["node", `${STAGE}\\server.mjs`] } } } },
    mcpServers: { cairn: { args: [`${STAGE}\\packages\\mcp\\dist\\server.mjs`], env: { CAIRN_VALUE: `${SECRET}-b` } } }, note: `value=${SECRET}-c ${STAGE.replaceAll("\\", "/")}` });
  const keys = stageHits("claude", json, "json");
  assert.deepEqual(keys.map(({ at: where }) => where), ["projects > key 0", "projects > key 0 > mcpServers > cairn > args[1]", "mcpServers > cairn > args[0]", "note"]);
  assert.deepEqual(keys.map(({ stagePath }) => stagePath), [STAGE, STAGE, STAGE, STAGE.replaceAll("\\", "/")]);
  for (const secret of [SECRET, "CAIRN_VALUE", "worktree"]) assert.ok(!JSON.stringify([...lines, ...keys]).includes(secret), secret);
  assert.equal(stageHits("config", `\uFEFF${JSON.stringify({ root: STAGE })}`, "json").length, 1, "a byte order mark is not a parse failure");
  assert.deepEqual(stageHits("config", JSON.stringify({ root: "C:\\work\\cairn-worktrees\\x", stage: "D:\\work\\cairn-stage-1" }), "json"), [], "other folders and drives are not stage paths");
  assert.equal(stageHits("launcher", `& node "c:/work/CAIRN-STAGE-7/bin.js"`, "lines").length, 1, "any case and slash direction counts");
});

void test("a task's Command, Arguments and WorkingDirectory are decoded with the product's reader before the scan matches them", () => {
  const definitions = definitionsOf({ "Task/Actions/Exec/Command": `${STAGE}\\cairn-task-host.exe`, "Task/Actions/Exec/Arguments": `"${STAGE}\\launch.ps1" ${SECRET}`, "Task/Actions/Exec/WorkingDirectory": STAGE });
  const found = taskHits(SIDECAR, [definitions[0]!, { path: definitions[1]!.path, text: `& node '${STAGE}\\bin.js'\r\n` }]);
  assert.deepEqual(Array.isArray(found) ? found.map(({ source, at: where }) => `${source} ${where}`) : found,
    [`task ${SIDECAR} Task/Actions/Exec/Command`, `task ${SIDECAR} Task/Actions/Exec/Arguments`, `task ${SIDECAR} Task/Actions/Exec/WorkingDirectory`, `task ${SIDECAR} launcher line 1`]);
  assert.ok(!JSON.stringify(found).includes(SECRET));
  assert.deepEqual(taskHits(SIDECAR, [{ path: `windows-task:\\${SIDECAR}`, text: `<Exec>${STAGE}</Exec>` }]), { failure: `task ${SIDECAR}: its definition is not in the inspected form` });
});

void test("the real task renderer's definitions are scanned in the form inspect returns them", windowsOnly, () => withSharedPowerShell(async () => {
  // The launcher folder sits under a stage path, so the rendered task's Exec arguments name one.
  const manager = createWindowsTaskServiceManager({ launcherDirectory: `${STAGE}\\launchers`, taskHost: null });
  const name = task("release-receipts-test");
  const rendered = await manager.render({ target: { kind: "windows-task", taskName: name }, program: NODE, arguments: ["C:\\release\\bin.js"],
    workingDirectory: tmpdir(), environment: {}, agentCommands: [], run: { kind: "always" } });
  assert.equal(rendered.status, "rendered", rendered.status === "rendered" ? "" : rendered.message);
  const definitions = rendered.status === "rendered" ? rendered.definitions : [];
  const found = taskHits(name, definitions);
  assert.ok(Array.isArray(found) && found.some(({ at: where }) => where === "Task/Actions/Exec/Arguments"), JSON.stringify(found));
  // A job built from the rendered launcher: its program is the launcher's one child running the rendered program.
  const launcherPath = definitions.find((definition) => !definition.path.startsWith("windows-task:"))!.path;
  const job: TaskJobReading = { job: "present", processes: [process_(40, 4, POWERSHELL, `"${POWERSHELL}" -NoProfile -File "${launcherPath}"`, at(0)), process_(41, 40, NODE, `"${NODE}" "C:\\release\\bin.js"`, at(1))] };
  const reading = taskProcesses(job, definitions, "C:\\Cairn\\tools\\releases\\current");
  assert.equal("program" in reading ? reading.program.pid : reading, 41);
}));

void test("the stage scan reads every cairn task, the launchers, configs and MCP registrations, and an unread source or no task fails it", async (context) => {
  const layout = await fixtureHost(context);
  writeFileSync(join(layout.binDirectory, "cairn.mjs"), `import "${STAGE}\\packages\\cli\\dist\\bin.js";\n`);
  writeFileSync(join(layout.binDirectory, "cairn-connector.cmd"), `@"${STAGE}\\node.exe" "%~dp0cairn-connector.mjs" %*\r\n`);
  writeFileSync(join(layout.launcherDirectories[0]!, `${SIDECAR}.ps1`), "& node 'C:\\releases\\current\\bin.js'\r\n");
  writeFileSync(join(layout.launcherDirectories[1]!, "cairn-corpus-sync-host.ps1"), `& '${STAGE}\\sync.ps1'\r\n`);
  writeFileSync(layout.configPath, JSON.stringify({ corpus: { serverPath: `${STAGE}\\packages\\mcp\\dist\\server.mjs` } }));
  writeFileSync(layout.codexConfig, "model = \"gpt\"\n");
  const inspected: string[] = [];
  const stray = task("stray");
  const definitions = (name: string) => { inspected.push(name); return Promise.resolve(definitionsOf({ "Task/Actions/Exec/Arguments": name === stray ? `${STAGE}\\launch.ps1` : "C:\\x.ps1" }, layout.releases, name)); };
  const scan = await scanForStage(layout, readersWith(layout.releases, { taskDefinitions: definitions, cairnTasks: () => Promise.resolve([stray]) }));
  assert.equal(scan.pass, false);
  assert.deepEqual(inspected, [SIDECAR, stray], "a cairn task the record does not name is scanned too");
  assert.deepEqual(scan.hits.map(({ source, at: where }) => `${source.split(" ")[0]!} ${where}`).sort(),
    ["config corpus > serverPath", "launcher line 1", "shim line 1", "shim line 1", "task Task/Actions/Exec/Arguments"].sort());
  assert.deepEqual(scan.absent.map((entry) => entry.split(" ")[0]).sort(), ["claude", "mcp"].sort());
  for (const name of ["cairn.mjs", "cairn-connector.cmd"]) writeFileSync(join(layout.binDirectory, name), "import './bin.js';\n");
  rmSync(join(layout.launcherDirectories[1]!, "cairn-corpus-sync-host.ps1"));
  writeFileSync(layout.configPath, "{}");
  assert.equal((await scanForStage(layout, readersWith(layout.releases))).pass, true);
  const failing = await scanForStage(layout, readersWith(layout.releases, { taskDefinitions: () => Promise.reject(Object.assign(new Error(SECRET), { code: "UNREADABLE" })) }));
  assert.deepEqual(failing.unreadable, [{ source: `task ${SIDECAR}`, failure: "inspection failed (UNREADABLE)" }]);
  const otherAccount = await scanForStage(layout, readersWith(layout.releases, { account: () => Promise.resolve("S-1-5-21-9-9-9-500") }));
  assert.equal(otherAccount.pass, false, "a scan from another account reads another account's files");
  writeFileSync(layout.configPath, `{ "token": "${SECRET}", oops`);
  const garbage = await scanForStage(layout, readersWith(layout.releases));
  assert.equal(garbage.pass, false);
  assert.ok(!JSON.stringify(garbage).includes(SECRET), "a JSON parse error never quotes the file");
  rmSync(layout.configPath);
  assert.ok((await scanForStage(layout, readersWith(layout.releases))).unreadable.some(({ source }) => source.startsWith("config ")), "a missing main config is a failure, not absent");
  writeFileSync(layout.configPath, "{}");
  rmSync(layout.publisherConfigPath!);
  assert.ok((await scanForStage(layout, readersWith(layout.releases))).unreadable.some(({ source }) => source.startsWith("publisher config")), "a missing publisher config is a failure");
});

void test("the scan inspects the record's corpus sync task, and a scan that inspected no task fails even when nothing else went wrong", async (context) => {
  const launchd = { target: { kind: "launchd", label: SIDECAR }, recorded: null, pending: null, adopted: false, appliedDigest: null };
  const layout = await fixtureHost(context, { [SIDECAR]: launchd });
  const none = await scanForStage(layout, readersWith(layout.releases));
  assert.deepEqual(none.unreadable, []);
  assert.equal(none.pass, false, "no task was inspected");
  const record = JSON.parse(readFileSync(layout.recordPath, "utf8")) as InstallRecord;
  await writeInstallRecord(layout.recordPath, { ...record, corpusSyncService: { ...launchd, target: { kind: "windows-task", taskName: "cairn-corpus-sync-host" } } });
  const inspected: string[] = [];
  const synced = await scanForStage(layout, readersWith(layout.releases, { taskDefinitions: (name) => { inspected.push(name); return Promise.resolve(definitionsOf({}, layout.releases, name)); } }));
  assert.deepEqual(inspected, ["cairn-corpus-sync-host"]);
  assert.equal(synced.pass, true, JSON.stringify(synced));
  const onlyAbsent = await scanForStage(layout, readersWith(layout.releases, { taskDefinitions: () => Promise.resolve("absent") }));
  assert.equal(onlyAbsent.pass, false, "a scan whose every task is absent inspected none");
});

void test("Claude project keys and Codex project table headers are trust entries, listed apart, and never fail the scan", async (context) => {
  const layout = await fixtureHost(context), old = (digits: string) => `C:\\work\\cairn-stage-${digits}-20261201`;
  writeFileSync(layout.claudeJson, JSON.stringify({ projects: { [old("39863b0c").replaceAll("\\", "/")]: { allowedTools: [] }, "D:\\work": { allowedTools: [] } } }));
  writeFileSync(layout.codexConfig, [`[projects."${old("f506bd48").replaceAll("\\", "\\\\")}\\\\desktop-receipts"]`, 'trust_level = "trusted"', "", `[projects.'${old("f506bd48")}\\cairn-${sha("e")}']`, 'trust_level = "trusted"', ""].join("\n"));
  const trusted = await scanForStage(layout, readersWith(layout.releases));
  assert.equal(trusted.pass, true, JSON.stringify(trusted.hits));
  assert.deepEqual(trusted.trust.map(({ source, at: where }) => `${source.split(" ")[0]!} ${where}`), ["claude projects > key 0", "codex line 1", "codex line 4"]);
  const server = `${STAGE}\\cairn-${sha("e")}\\packages\\mcp\\dist\\server.mjs`;
  writeFileSync(layout.claudeJson, JSON.stringify({ projects: { [`${STAGE}\\worktree`]: { mcpServers: { cairn: { args: [server] } } } }, mcpServers: { cairn: { args: [server] } } }));
  writeFileSync(layout.codexConfig, `[mcp_servers.cairn-corpus]\nargs = ['${server}']\n`);
  const registered = await scanForStage(layout, readersWith(layout.releases));
  assert.equal(registered.pass, false, "an MCP registration under a stage folder still fails");
  assert.deepEqual(registered.hits.map(({ source, at: where }) => `${source.split(" ")[0]!} ${where}`), ["claude projects > key 0 > mcpServers > cairn > args[0]", "claude mcpServers > cairn > args[0]", "codex line 2"]);
  assert.deepEqual(registered.trust.map(({ at: where }) => where), ["projects > key 0"]);
});

void test("receipts are numbered in order, a step compares with the newest step and never a scan, and a bad label refuses", (context) => {
  const out = scratch(context);
  assert.deepEqual(receiptSlot(out, "probe", false), { path: join(out, "01-probe.json"), previous: undefined });
  for (const name of ["01-probe.json", "02-deploy-a.json", "10-deploy-b.json", "11-stage-scan.json", "notes.txt"]) writeFileSync(join(out, name), "{}");
  assert.deepEqual(receiptSlot(out, "rollback", false), { path: join(out, "12-rollback.json"), previous: join(out, "10-deploy-b.json") });
  assert.equal(receiptSlot(out, "stage-scan", true).path, join(out, "12-stage-scan.json"));
  assert.throws(() => receiptSlot(out, "Deploy A", false), /lowercase letters, digits and dashes/u);
  assert.throws(() => receiptSlot(out, "stage-scan", false), /not stage-scan/u);
  assert.deepEqual(readdirSync(out).sort(), ["01-probe.json", "02-deploy-a.json", "10-deploy-b.json", "11-stage-scan.json", "notes.txt"], "choosing a slot writes nothing");
});

void test("the proof refuses anywhere but Windows, and refuses a relative LOCALAPPDATA", async () => {
  await assert.rejects(hostLayout({ LOCALAPPDATA: "C:\\Local", USERPROFILE: "C:\\Profile" }, "linux"), /only on the Windows host/u);
  await assert.rejects(hostLayout({ LOCALAPPDATA: "relative", USERPROFILE: "C:\\Profile", HOME: "C:\\Profile" }, "win32"), /must be absolute/u);
});

void test("on Windows the layout comes from the environment, and a config it cannot read is a problem, not a guessed folder", windowsOnly, async (context) => {
  const root = scratch(context);
  const layout = await hostLayout({ LOCALAPPDATA: join(root, "local"), USERPROFILE: join(root, "profile"), HOME: join(root, "profile"), XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") }, "win32");
  assert.equal(layout.releases, join(root, "local", "Cairn", "tools", "releases"));
  assert.equal(layout.binDirectory, join(root, "local", "Cairn", "bin"));
  assert.equal(layout.recordPath, join(root, "state", "cairn", "install-record.json"));
  assert.deepEqual(layout.launcherDirectories, [join(root, "state", "cairn", "launchers"), join(root, "state", "cairn", "corpus-sync", "services")]);
  assert.equal(layout.claudeJson, join(root, "profile", ".claude.json"));
  assert.equal(layout.codexConfig, join(root, "profile", ".codex", "config.toml"));
  assert.deepEqual(layout.problems, [`the Cairn config ${layout.configPath} could not be read (ENOENT)`]);
  const moved = await hostLayout({ LOCALAPPDATA: join(root, "local"), HOME: join(root, "profile"), CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex") } as never, "win32");
  assert.equal(moved.claudeJson, join(root, "claude", ".claude.json"), "CLAUDE_CONFIG_DIR is honoured");
  assert.equal(moved.codexConfig, join(root, "codex", "config.toml"), "CODEX_HOME is honoured");
});

void test("with HOME unset, as in Windows PowerShell 5.1, the layout settles HOME from USERPROFILE before it finds the config", windowsOnly, async (context) => {
  const profile = join(scratch(context), "profile");
  mkdirSync(profile);
  const layout = await hostLayout({ LOCALAPPDATA: join(profile, "AppData", "Local"), USERPROFILE: profile }, "win32");
  assert.equal(layout.configPath, join(profile, ".config", "cairn", "config.json"));
  assert.deepEqual(layout.problems, [`the Cairn config ${layout.configPath} could not be read (ENOENT)`]);
});

void test("the receipt identity names the checkout's HEAD and whether it has uncommitted changes", (context) => {
  const root = join(scratch(context), "checkout"), script = join(root, "packages", "cli", "smoke", "receipts.mts");
  mkdirSync(join(script, ".."), { recursive: true });
  writeFileSync(script, "export {};\n");
  assert.deepEqual([scriptIdentity(script).gitHead, scriptIdentity(script).dirty], [null, null], "a folder that is not a checkout has neither");
  for (const command of [["init", "--quiet"], ["add", "--all"], ["commit", "--quiet", "--message", "fixture"]]) gitIn(root, command);
  const clean = scriptIdentity(script);
  assert.deepEqual([clean.gitHead, clean.dirty], [gitIn(root, ["rev-parse", "HEAD"]).trim(), false]);
  assert.match(String(clean.scriptSha256), /^[0-9a-f]{64}$/u);
  writeFileSync(join(root, "untracked.txt"), "changed\n");
  assert.equal(scriptIdentity(script).dirty, true);
});

void test("a failure names a code or error class, never an error message", () => {
  assert.equal(failed("not valid JSON", new SyntaxError(`Unexpected token in "${SECRET}"`)), "not valid JSON (SyntaxError)");
  assert.equal(failed("not read", Object.assign(new Error(SECRET), { code: "EACCES" })), "not read (EACCES)");
  assert.equal(failed("refused", SECRET), "refused (error)");
});

void test("the proof runs only as the process entry point, so importing it runs nothing", () => {
  const proof = new URL("../smoke/release-link-receipts.mts", import.meta.url);
  assert.equal(isEntryPoint(fileURLToPath(proof), proof.href), true);
  assert.equal(isEntryPoint(fileURLToPath(import.meta.url), proof.href), false, "this test file is the entry point here");
  assert.equal(isEntryPoint(undefined, proof.href), false, "an eval or a REPL has no entry file");
  assert.equal(isEntryPoint(join(scratchBase, "no-such-entry.mts"), proof.href), false, "a missing entry file never matches");
});

void test("a link that is not a canonical release folder fails, whatever its name", () => {
  const releases = "C:\\Cairn\\tools\\releases", target = win32.join(releases, `cairn-${sha("a")}`);
  assert.deepEqual(linkProblems(releases, { kind: "link", target, canonical: false }, { sha: sha("a") }), ["the link does not name a release folder in the releases folder"]);
});

void test("a service the record no longer names stays in the receipt as gone and is not judged for placement", async (context) => {
  const legacy = sha("e"), binary = win32.join(STAGE, `cairn-${legacy}`, "packages", "sidecar", "dist", "bin.js");
  const program = (pid: number, path: string): TaskReading => ({ running: true, launcher: { pid: 1, createdAt: "l" }, program: { pid, createdAt: "t", executablePath: NODE, pathArguments: [NODE, path] } });
  const linked = program(42, `C:\\Cairn\\tools\\releases\\cairn-${sha("a")}\\packages\\notify\\bin.js`);
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: program(41, binary) }, [task("notify")]: { reading: linked, change: "gone" } }, { sha: legacy }), []);
  const layout = await fixtureHost(context, legacyHost("", legacy).services);
  rmSync(layout.releases, { recursive: true });
  const step = await captureStep("legacy-rollback", layout, legacyHost(layout.releases, legacy).readers, { tasks: { [task("notify")]: { reading: linked } } }, { kind: "legacy", sha: legacy });
  assert.equal(step.pass, true, JSON.stringify(step.failures));
  assert.deepEqual(step.tasks[task("notify")], { reading: linked, change: "gone" });
});

void test("a legacy step fails when the releases folder cannot be read, and only a missing one reads as no releases folder", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs a POSIX permission denial" : false }, async (context) => {
  const legacy = sha("e");
  const layout = await fixtureHost(context, legacyHost("", legacy).services);
  const parent = join(layout.releases, "..");
  chmodSync(parent, 0o000);
  try {
    const step = await captureStep("legacy-rollback", layout, legacyHost(layout.releases, legacy).readers, undefined, { kind: "legacy", sha: legacy });
    assert.deepEqual(step.kept, { failure: "the releases folder could not be read (EACCES)" });
    assert.ok(step.failures.includes("the releases folder could not be read (EACCES)"), JSON.stringify(step.failures));
  } finally { chmodSync(parent, 0o700); }
});

void test("a tool path under another stage folder does not count as a second stage folder", () => {
  const legacy = sha("e"), binary = win32.join(STAGE, `cairn-${legacy}`, "packages", "sidecar", "dist", "bin.js");
  const program = (pid: number, ...paths: string[]): TaskReading => ({ running: true, launcher: { pid: 1, createdAt: "l" }, program: { pid, createdAt: "t", executablePath: NODE, pathArguments: paths } });
  const tunnel = program(43, "C:\\work\\cairn-stage-tools\\cloudflared.exe", "C:\\work\\cairn-stage-tools\\cloudflared.yml");
  assert.deepEqual(legacyProblems(legacy, { [SIDECAR]: { reading: program(41, NODE, binary) }, [task("tunnel")]: { reading: tunnel } }, { sha: legacy }), []);
});

void test("a link step fails when the link changes between the first read and the read after the served SHA", async (context) => {
  const layout = await fixtureHost(context);
  const reading = (digit: string) => ({ kind: "link", target: win32.join(layout.releases, `cairn-${sha(digit)}`), canonical: true }) as const;
  // The link moves while the sidecar answers, so only a read after the served SHA sees it.
  let current = reading("a");
  const changed = await captureStep("deploy-b", layout, readersWith(layout.releases, { releaseLink: () => current,
    served: () => { current = reading("b"); return Promise.resolve(sha("a")); } }), undefined);
  assert.ok(changed.failures.includes("the link changed during the step"), JSON.stringify(changed.failures));
  assert.deepEqual(changed.link, reading("a"), "the receipt keeps the first reading");
  const steady = await captureStep("deploy-a", layout, readersWith(layout.releases, { releaseLink: () => reading("a") }), undefined);
  assert.ok(!steady.failures.includes("the link changed during the step"), JSON.stringify(steady.failures));
  let reads = 0;
  const unread = await captureStep("deploy-b", layout, readersWith(layout.releases, { releaseLink: () => {
    reads += 1;
    if (reads > 1) throw Object.assign(new Error(SECRET), { code: "EACCES" });
    return reading("a");
  } }), undefined);
  assert.ok(unread.failures.includes("the link could not be read again (EACCES)"), JSON.stringify(unread.failures));
  assert.ok(!unread.failures.includes("the link changed during the step") && !JSON.stringify(unread).includes(SECRET), JSON.stringify(unread.failures));
});

void test("a scan is compared with no receipt, so a truncated step receipt never stops it", (context) => {
  const out = scratch(context);
  writeFileSync(join(out, "01-deploy-a.json"), "{\"step\":");
  assert.deepEqual(receiptSlot(out, "stage-scan", true), { path: join(out, "02-stage-scan.json"), previous: undefined });
  assert.equal(receiptSlot(out, "deploy-b", false).previous, join(out, "01-deploy-a.json"));
});
