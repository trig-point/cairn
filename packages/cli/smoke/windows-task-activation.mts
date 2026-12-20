#!/usr/bin/env node
// Native proof of the host action on real Task Scheduler tasks (CAI-3087): a fresh install, an in-place upgrade
// from the previous release, and the shared host file's lifecycle. Every task and file is scratch and removed.
// Run on Windows x64 after `pnpm build`, under the load lock, with the second worktree for the upgrade:
//   node packages/cli/smoke/windows-task-activation.mts --previous <previous worktree>/packages/host-service/src/index.ts
// Each RECEIPT line below is the evidence; the run exits non-zero when any assertion fails.
// Expected receipts: fresh-action (host action exactly), fresh-runs (5+ interval runs, host in the parent chain, exit 7 read back),
// fresh-logon (the always task's program pid found), fresh-removed (no process left), windows (0 attributed to our tasks),
// legacy-control (the previous form flashes on a Windows Terminal default), upgrade (replace, host action, ok health, next run clean),
// holder (Update WSL holder, then done-and-ours), siblings-reuse (no host write, siblings' pids unchanged), repeated-install,
// changed-bytes (new name, old name kept, siblings undisturbed), injected-failure (previous restored, new host removed),
// altered-file (renamed aside, right bytes written, siblings' pids unchanged, siblings marked for restart), image-lock (overwrite refused),
// host-cleanup (a removal keeps the host a sibling still runs, the last removal deletes it), space-path.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  createWindowsTaskServiceManager, packagedTaskHost, readTaskJobProcesses, serviceName, taskHostFiles, taskProgramProcessId, windowsTaskHostPath,
  type ServiceDefinition, type ServiceManager, type ServiceSpec, type ToolRun, type ToolRunner,
} from "@cairn/host-service";
import { applyServicePlan, digest, planService, type InstallRecord } from "../src/host-install-record.ts";
import { createWslHolderRuntime } from "../src/setup-readiness-runtime.ts";
import { windowWatchScript } from "./windows-task-activation-watch.mts";

const { values: flags } = parseArgs({ options: { previous: { type: "string" } } });
assert.ok(process.platform === "win32" && process.arch === "x64", "Windows x64 only");
// The previous release is the positive control: without a window for its form, a zero count for the host form proves nothing.
const previousRelease = flags.previous;
assert.ok(previousRelease !== undefined, "--previous <previous worktree>/packages/host-service/src/index.ts is required");
const token = randomBytes(3).toString("hex");
const scratch = join(tmpdir(), `cairn-activation-${token}`);
const launchers = join(scratch, "launchers");
const spaced = join(scratch, "launcher dir with space");
const created: { manager: ServiceManager; spec: ServiceSpec }[] = [];
const receipt = (name: string, data: unknown): void => console.log(`RECEIPT ${name} ${JSON.stringify(data)}`);
const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const nodeProgram = process.execPath;

const packaged = packagedTaskHost();
const hostPath = windowsTaskHostPath(packaged.digest, launchers);
const probe = join(scratch, "probe.mjs");
const markers = (name: string): string => join(scratch, `${name}.jsonl`);
mkdirSync(scratch, { recursive: true });

function run(command: string, args: readonly string[]): Promise<string> {
  return new Promise((settle, fail) => execFile(command, [...args], { encoding: "utf8", windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout) => (error === null ? settle(stdout) : fail(new Error(error.message)))));
}
async function powershell(script: string): Promise<string> {
  return await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]);
}
const lastResult = async (name: string): Promise<number> => Number((await powershell(`(Get-ScheduledTaskInfo -TaskName '${name}').LastTaskResult`)).trim());

function lines(name: string): { pid: number; chain: { pid: number; name: string }[] }[] {
  return existsSync(markers(name)) ? readFileSync(markers(name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; chain: { pid: number; name: string }[] }) : [];
}
async function until<T>(what: string, seconds: number, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(2000);
  }
}

// The program every task runs: it records its process chain, then exits with the chosen code or sleeps.
writeFileSync(probe, `import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const [marker, code, sleep] = process.argv.slice(2);
const chain = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", \`$rows = @(); $id = \${process.pid}; for ($depth = 0; $depth -lt 6; $depth++) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"; if ($null -eq $p) { break }; $rows += [pscustomobject]@{ pid = $p.ProcessId; name = $p.Name }; $id = $p.ParentProcessId }; ConvertTo-Json -InputObject @($rows) -Compress\`], { encoding: "utf8", windowsHide: true }));
appendFileSync(marker, JSON.stringify({ pid: process.pid, at: Date.now(), chain }) + "\\n");
if (Number(sleep) > 0) await new Promise((settle) => setTimeout(settle, Number(sleep) * 1000));
process.exit(Number(code));
`);

function spec(name: string, kind: "every" | "always", code = 0, sleep = 0): ServiceSpec {
  return { target: { kind: "windows-task", taskName: name }, program: nodeProgram, arguments: [probe, markers(name), String(code), String(sleep)], workingDirectory: scratch,
    environment: { HOME: scratch }, agentCommands: [], run: kind === "every" ? { kind, intervalSeconds: 60 } : { kind }, logPath: join(scratch, `${name}.log`) };
}
const names = (suffix: string): string => `cai3087-act-${token}-${suffix}`;
function manager(directory = launchers, extra: Partial<Parameters<typeof createWindowsTaskServiceManager>[0]> = {}): ServiceManager {
  return createWindowsTaskServiceManager({ launcherDirectory: directory, ...extra });
}
async function register(subject: ServiceManager, value: ServiceSpec): Promise<void> {
  const result = await subject.register(value);
  assert.equal(result.outcome, "registered", JSON.stringify(result));
  created.push({ manager: subject, spec: value });
}
const actionOf = (definitions: readonly ServiceDefinition[]): string => {
  const fields = new Map(definitions[0]!.text.split("\n").map((line) => [line.slice(0, line.indexOf("=")), Buffer.from(line.slice(line.indexOf("=") + 1), "base64").toString("utf8")]));
  return `${fields.get("Task/Actions/Exec/Command")} ${fields.get("Task/Actions/Exec/Arguments")}`;
};
async function programPid(value: ServiceSpec, directory = launchers): Promise<number | undefined> {
  const reading = await readTaskJobProcesses(serviceName(value.target));
  return taskProgramProcessId(reading, { launcherPath: join(directory, `${serviceName(value.target)}.ps1`), program: value.program, arguments: value.arguments });
}

// The window recorder: any console or Windows Terminal window opened while it runs, with the process chain behind it.
const watchLog = join(scratch, "window-watch.log");
function startRecorder(seconds: number): number {
  const script = windowWatchScript(seconds, watchLog);
  const file = join(scratch, "window-watch.ps1");
  writeFileSync(file, `\uFEFF${script}`);
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { stdio: "ignore", windowsHide: true });
  return child.pid!;
}
// The recorder stamps local wall-clock time; the previous form's period is [legacyStart, hostEraStart), when a flash is the expected control.
let legacyStart = Number.POSITIVE_INFINITY;
let hostEraStart = 0;
const epochOf = (entry: string): number => {
  const parts = /^(\d\d):(\d\d):(\d\d)\.(\d+) /u.exec(entry);
  const moment = new Date();
  moment.setHours(Number(parts?.[1]), Number(parts?.[2]), Number(parts?.[3]), Number(parts?.[4]?.slice(0, 3)));
  return moment.getTime();
};
const windowsAttributedTo = (pids: Set<number>, within: (epoch: number) => boolean = () => true): string[] => readFileSync(watchLog, "utf8").split(/\r?\n(?=\d\d:\d\d:\d\d\.\d+ )/u).filter((entry) => within(epochOf(entry)))
  .filter((entry) => /ConsoleWindowClass|CASCADIA_HOSTING_WINDOW_CLASS/u.test(entry) && (/cairn-task-host-[0-9a-f]{64}/u.test(entry) || [...pids].some((pid) => entry.includes(`(${String(pid)})`))));

mkdirSync(launchers, { recursive: true });
mkdirSync(spaced, { recursive: true });
const recorder = startRecorder(40 * 60);
await until("the window recorder to start", 30, () => (existsSync(watchLog) && readFileSync(watchLog, "utf8").includes("hook=True") ? true : undefined));
const ourPids = new Set<number>();
// The program, its launcher and (host form) the host: deeper links are Task Scheduler's own service host, shared with everything.
const remember = (name: string, depth: number): void => { for (const row of lines(name)) for (const link of row.chain.slice(0, depth)) ourPids.add(link.pid); };
try {
  // (a) fresh install, default activation
  const fresh = manager();
  const every = spec(names("every"), "every", 7);
  await register(fresh, every);
  const live = await fresh.inspect(every.target);
  assert.equal(live.status, "present");
  if (live.status === "present") {
    assert.equal(actionOf(live.definitions), `${hostPath} "${join(launchers, `${names("every")}.ps1`)}"`);
    assert.deepEqual(live.assetHealth, { host: "ok" });
    receipt("fresh-action", { action: actionOf(live.definitions), health: live.assetHealth, fileDigest: sha(hostPath), pinned: packaged.digest });
  }
  assert.equal(sha(hostPath), packaged.digest);
  const sleeper = spec(names("always"), "always", 0, 600);
  await register(fresh, sleeper);
  const pid = await until("the always task's program", 90, async () => programPid(sleeper));
  receipt("fresh-logon", { programPid: pid, marker: lines(names("always"))[0]?.pid });
  const runs = await until("five interval runs", 8 * 60, () => (lines(names("every")).length >= 5 ? lines(names("every")) : undefined));
  assert.ok(runs.every((row) => row.chain.some((link) => link.name.toLowerCase() === `cairn-task-host-${packaged.digest}.exe`)), "the host is in every run's parent chain");
  assert.equal(await lastResult(names("every")), 7);
  receipt("fresh-runs", { runs: runs.length, exit: 7, hostInChain: true });
  remember(names("every"), 3); remember(names("always"), 3);
  for (const subject of [every, sleeper]) assert.equal((await fresh.remove(subject.target)).outcome, "removed");
  const stillRunning = (await powershell(`@(Get-Process -Id ${String(pid)} -ErrorAction SilentlyContinue).Count; exit 0`)).trim() !== "0";
  const afterRemoval = await readTaskJobProcesses(names("always"));
  receipt("fresh-removed", { jobAfter: "job" in afterRemoval ? afterRemoval.job : "unread", programStillRunning: stillRunning });
  assert.equal(stillRunning, false, "the always task's program is gone after removal");
  created.length = 0;

  // (b) upgrade from the previous release's manager
  {
    const old = (await import(pathToFileURL(previousRelease).href)) as { createWindowsTaskServiceManager: typeof createWindowsTaskServiceManager };
    const previous = old.createWindowsTaskServiceManager({ launcherDirectory: launchers });
    const upgraded = spec(names("upgrade"), "every", 0);
    const holderSpec = spec(names("holder"), "always", 0, 600);
    legacyStart = Date.now();
    await register(previous, upgraded);
    await register(previous, holderSpec);
    await until("a previous-form run", 150, () => (lines(names("upgrade")).length >= 1 ? true : undefined));
    const legacyPids = new Set(lines(names("upgrade")).flatMap((row) => row.chain.slice(0, 2).map((link) => link.pid)));
    await pause(2500);
    receipt("legacy-control", { windowsForThePreviousForm: windowsAttributedTo(legacyPids).length });
    assert.ok(windowsAttributedTo(legacyPids).length > 0, "the recorder saw no window for the previous form, so a zero count would prove nothing");
    const before = await fresh.inspect(upgraded.target);
    assert.ok(before.status === "present" && actionOf(before.definitions).startsWith("powershell.exe"), "registered by the previous release");
    if (before.status !== "present") throw new Error("unreachable");
    const record: InstallRecord = { version: 1, services: { [serviceName(upgraded.target)]: { target: upgraded.target, recorded: before.definitions, pending: null, adopted: false, appliedDigest: null } }, pendingRestarts: [], tunnelDigest: null };
    const plan = await planService(fresh, upgraded, digest("upgrade"), record, false, []);
    assert.equal(plan?.operation, "replace");
    await applyServicePlan(fresh, plan, record, join(scratch, "record.json"));
    const holder = createWslHolderRuntime(fresh, holderSpec);
    const first = await holder.holder();
    await holder.installHolder();
    hostEraStart = Date.now();
    const after = await fresh.inspect(upgraded.target);
    assert.ok(after.status === "present" && actionOf(after.definitions).startsWith(hostPath) && after.assetHealth?.host === "ok");
    const countAfter = lines(names("upgrade")).length;
    await until("a run after the replace", 150, () => (lines(names("upgrade")).length > countAfter ? true : undefined));
    for (const row of lines(names("upgrade")).slice(countAfter)) for (const link of row.chain.slice(0, 3)) ourPids.add(link.pid);
    receipt("upgrade", { operation: plan?.operation, action: after.status === "present" ? actionOf(after.definitions) : null, runsAfter: lines(names("upgrade")).length - countAfter });
    receipt("holder", { before: first, after: (await holder.holder()).state });
    for (const subject of [upgraded, holderSpec]) await fresh.remove(subject.target);
    created.length = 0;
  }

  // (c) the shared host file: siblings, repeated install, changed bytes, injected failure, altered file
  const shared = manager();
  const [one, two, three] = ["s1", "s2", "s3"].map((suffix) => spec(names(suffix), "always", 0, 900)) as [ServiceSpec, ServiceSpec, ServiceSpec];
  await register(shared, one); await register(shared, two);
  const siblingPids = async (): Promise<[number | undefined, number | undefined]> => [await programPid(one), await programPid(two)];
  const pids = await until("both siblings running", 90, async () => { const found = await siblingPids(); return found[0] !== undefined && found[1] !== undefined ? found : undefined; });
  const mtime = statSync(hostPath).mtimeMs;
  const directoryBefore = readdirSync(launchers).filter((name) => name.endsWith(".exe")).sort();
  await register(shared, three);
  assert.equal(statSync(hostPath).mtimeMs, mtime);
  assert.deepEqual(readdirSync(launchers).filter((name) => name.endsWith(".exe")).sort(), directoryBefore);
  assert.deepEqual(await siblingPids(), pids);
  receipt("siblings-reuse", { hostFiles: directoryBefore.length, written: false, siblingPids: pids });
  assert.equal((await shared.replace(three)).outcome, "replaced");
  assert.equal(statSync(hostPath).mtimeMs, mtime);
  receipt("repeated-install", { written: false });
  let refusal: NodeJS.ErrnoException | undefined;
  try { writeFileSync(hostPath, "overwrite"); } catch (error) { refusal = error as NodeJS.ErrnoException; }
  assert.ok(refusal !== undefined, "a running image was overwritten");
  receipt("image-lock", { overwrite: "refused", code: refusal.code });

  const bytes = readFileSync(hostPath);
  const variant = (extra: number) => { const content = Buffer.concat([bytes, Buffer.alloc(extra, 0)]); const value = createHash("sha256").update(content).digest("hex"); return { digest: value, files: taskHostFiles(value, () => Promise.resolve(content)) }; };
  const changed = variant(1);
  assert.equal((await manager(launchers, { taskHost: changed }).replace(three)).outcome, "replaced");
  const changedPath = windowsTaskHostPath(changed.digest, launchers);
  assert.ok(existsSync(changedPath) && existsSync(hostPath));
  assert.deepEqual(await siblingPids(), pids);
  receipt("changed-bytes", { newName: changedPath, oldKept: existsSync(hostPath), siblingPids: await siblingPids() });

  const doomed = variant(2);
  const failing: ToolRunner = async (executable, argumentList) => {
    const script = readFileSync(argumentList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
    if (!script.includes("# cairn-operation: replace-install")) return await realRun(executable, argumentList);
    return { exitCode: 1, stdout: `cairn-task-result:${JSON.stringify({ status: "failed", step: "register", message: "injected" })}\r\n`, stderr: "" };
  };
  const injected = await manager(launchers, { taskHost: doomed, runTool: failing }).replace(three);
  const restored = await shared.inspect(three.target);
  assert.ok(injected.outcome === "failed" && injected.previousJob === "restored", JSON.stringify(injected));
  assert.ok(restored.status === "present" && actionOf(restored.definitions).startsWith(changedPath));
  assert.ok(!existsSync(windowsTaskHostPath(doomed.digest, launchers)) && existsSync(changedPath));
  assert.deepEqual(await siblingPids(), pids);
  receipt("injected-failure", { outcome: injected.outcome, previousJob: injected.outcome === "failed" ? injected.previousJob : null, newHostRemoved: true, previousHostPresent: true, siblingPids: pids });

  // A restore put the wrong bytes at the running host's name; siblings keep their image, the repair renames it aside.
  renameSync(hostPath, `${hostPath}.quarantine`);
  writeFileSync(hostPath, "restored wrong");
  const liveThree = await shared.inspect(three.target);
  assert.equal(liveThree.status, "present");
  const record: InstallRecord = { version: 1, pendingRestarts: [], tunnelDigest: null, services: Object.fromEntries([one, two, three].map((value) => [serviceName(value.target),
    { target: value.target, recorded: value === three && liveThree.status === "present" ? liveThree.definitions : null, pending: null, adopted: false, appliedDigest: null }])) };
  const repair = await planService(shared, three, digest("repair"), record, false, []);
  assert.equal(repair?.operation, "replace");
  await applyServicePlan(shared, repair, record, join(scratch, "repair.json"));
  const asideFiles = readdirSync(launchers).filter((name) => name.includes(".altered-"));
  assert.equal(sha(hostPath), packaged.digest);
  assert.equal(readFileSync(join(launchers, asideFiles[0]!), "utf8"), "restored wrong");
  assert.deepEqual(await siblingPids(), pids);
  assert.deepEqual([...record.pendingRestarts].sort(), [serviceName(one.target), serviceName(two.target)].sort());
  receipt("altered-file", { repaired: true, alteredKept: asideFiles.length, siblingPids: pids, pendingRestarts: record.pendingRestarts });

  // Removal deletes a host file nothing names and keeps one a sibling still runs; the last removal leaves none.
  remember(names("s1"), 3); remember(names("s2"), 3); remember(names("s3"), 3);
  const hostFiles = (): string[] => readdirSync(launchers).filter((entry) => /^cairn-task-host-[0-9a-f]{64}\.exe$/u.test(entry));
  const removals = [];
  for (const value of [one, two, three]) removals.push(await shared.remove(value.target));
  assert.ok(removals.every((result) => result.outcome === "removed"), JSON.stringify(removals));
  const firstKept = removals[0]!.outcome === "removed" ? removals[0]!.hostCleanup?.kept.map((entry) => entry.path) : undefined;
  assert.ok(firstKept?.includes(hostPath), "the first removal keeps the host its siblings still run");
  assert.deepEqual(hostFiles(), []);
  receipt("host-cleanup", { firstRemovalKept: firstKept, lastRemovalRemoved: removals[2]!.outcome === "removed" ? removals[2]!.hostCleanup?.removed : null, hostFilesLeft: hostFiles() });
  created.length = 0;

  // (d) a launcher directory with a space
  const spacey = manager(spaced);
  const roomy = spec(names("space"), "every", 0);
  await register(spacey, roomy);
  const spaceRuns = await until("a run from the spaced directory", 150, () => (lines(names("space")).length >= 1 ? lines(names("space")) : undefined));
  receipt("space-path", { ran: spaceRuns.length, hostInChain: spaceRuns[0]!.chain.some((link) => link.name.startsWith("cairn-task-host-")), exit: await lastResult(names("space")) });
  remember(names("space"), 3);

  assert.ok(!readFileSync(watchLog, "utf8").includes("watch ended"), "the recorder stopped before the run ended");
  const flashes = windowsAttributedTo(ourPids, (epoch) => epoch < legacyStart || epoch >= hostEraStart);
  receipt("windows", { attributedToOurTasks: flashes.length, entries: flashes.slice(0, 3) });
  assert.equal(flashes.length, 0, "no window opened for a host-form task");
} finally {
  for (const { manager: subject, spec: value } of created.splice(0)) await subject.remove(value.target).catch(() => undefined);
  await run("taskkill", ["/PID", String(recorder), "/T", "/F"]).catch(() => undefined);
  await pause(1500);
  rmSync(scratch, { recursive: true, force: true });
}

function realRun(executable: string, argumentList: readonly string[]): Promise<ToolRun> {
  return new Promise((settle) => execFile(executable, [...argumentList], { encoding: "utf8", windowsHide: true, maxBuffer: 16 << 20 }, (error, stdout, stderr) => settle({ exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr })));
}
