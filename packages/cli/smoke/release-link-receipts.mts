#!/usr/bin/env node
// Requirement 13 proof for the Windows host release link (CAI-5787, CAI-5985), run by the operator, never by CI or a lane.
// Run it as the account every cairn.* task uses, from Windows PowerShell 5.1, after each runbook step:
//   node packages/cli/smoke/release-link-receipts.mts --step <label> --out <folder> [--expect legacy <40-hex SHA>]
//   node packages/cli/smoke/release-link-receipts.mts --scan --out <folder>
// It only reads the host: it never registers, starts, stops or removes a task. It writes the receipt into --out and, while
// it reads tasks, the temporary PowerShell script and Add-Type files in %TEMP%, which are deleted.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseExistingConfig, resolveConfigFilePath, resolveCorpusSyncPaths, SOURCE_REVISION_URL_PATH, type ConfigEnvironment } from "@cairn/contract/config";
import { settleWindowsHome } from "@cairn/contract/corpus-home-policy";
import { HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths, SNAPSHOT_PRODUCER_LABEL } from "@cairn/contract/install-config";
import { createWindowsTaskServiceManager, launcherLineValue, readTaskJobProcesses, recordedProgramArguments, runWindowsServiceTool, taskProgramProcessId,
  windowsCommandLineArguments, windowsTaskFields, type ServiceDefinition, type TaskJobReading } from "@cairn/host-service";
import { readInstallRecord } from "../src/host-install-record.ts";
import type { InstallRecord } from "../src/install-shared-types.ts";
import { readReleaseLink } from "../src/release-link.ts";
import { configFile } from "../src/mcp-registration-record.ts";
import { CORPUS_SYNC_WINDOWS_PREFIX, createCorpusSyncWindowsServiceManager } from "../src/uninstall-legacy-corpus.ts";

const RELEASE_NAME = /^cairn-[0-9a-f]{40}$/u;
const STAGE_ROOT_PATTERN = (process.env.CAIRN_DEPLOY_STAGING_ROOT || "C:\\work")
  .replace(/[\\/]+$/u, "")
  .split(/[\\/]+/u)
  .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
  .join("[\\\\/]+");
const STAGE_PATH = new RegExp(`${STAGE_ROOT_PATTERN}[\\\\/]+cairn-stage-[a-z0-9._-]*`, "giu");
const PRINCIPAL = "Task/Principals/Principal/UserId";
const SCAN_LABEL = "stage-scan";
/** The task name prefixes the product owns; the listing reads every task under them. */
export const TASK_PREFIXES = [HOST_INSTALL_SERVICE_PREFIX, CORPUS_SYNC_WINDOWS_PREFIX] as const;
/** Task names compare without case, as Task Scheduler and the product (OrdinalIgnoreCase) compare them. */
export const hasTaskPrefix = (taskName: string, prefix: string) => taskName.toLowerCase().startsWith(prefix.toLowerCase());
/** The listing's filter: every task under a product prefix, in any case. */
export const TASK_FILTER = TASK_PREFIXES.map((prefix) => `$_.TaskName.StartsWith('${prefix}', [StringComparison]::OrdinalIgnoreCase)`).join(" -or ");
/** The only recorded tasks that may be missing from Task Scheduler: the retired snapshot producer and corpus sync tasks. */
export const mayBeAbsent = (taskName: string) => taskName.toLowerCase() === SNAPSHOT_PRODUCER_LABEL.toLowerCase() || hasTaskPrefix(taskName, CORPUS_SYNC_WINDOWS_PREFIX);
const ALWAYS_RUN_TRIGGER = "Task/Triggers/LogonTrigger/UserId";
const CURRENT_ARGUMENT = /[\\/]releases[\\/]+current(?:[\\/]|$)/iu;
const STAGE_FOLDER = new RegExp(`^${STAGE_ROOT_PATTERN}[\\\\/]+(cairn-stage-[a-z0-9._-]*)[\\\\/]`, "iu");
/** A path into a Cairn checkout: a release folder, or a packages folder under a cairn folder. Tool and config paths are not. */
const CHECKOUT_PATH = /[\\/]cairn-[0-9a-f]{40}(?:[\\/]|$)|[\\/]cairn[^\\/]*[\\/](?:[^\\/]+[\\/])*packages[\\/]/iu;
const SIDECAR_TASK = `${HOST_INSTALL_SERVICE_PREFIX}sidecar`;
/** A Claude project key or a Codex `[projects.*]` table header: a folder the user trusted, which no install writes or removes. */
const CODEX_PROJECT_HEADER = /^\s*\[\s*projects\s*\./u;

/** A refusal this script wrote itself, so its message is safe to print; any other error prints only its code. */
export class Refused extends Error {}

/** Where the host keeps everything the proof reads; `problems` names what could not be located, never a guessed folder. */
export type HostLayout = Readonly<{
  releases: string; recordPath: string; configPath: string; publisherConfigPath?: string; mcpRecordPath: string;
  launcherDirectories: readonly string[]; binDirectory: string; claudeJson: string; codexConfig: string; problems: readonly string[];
}>;

/** Every read that leaves this process, so a test can stand in for the host. */
export type Readers = Readonly<{
  jobProcesses: (taskName: string) => Promise<TaskJobReading>;
  /** The body the sidecar named in the config at `configPath` serves at its source revision path. */
  served: (configPath: string) => Promise<string>;
  taskDefinitions: (taskName: string) => Promise<readonly ServiceDefinition[] | "absent">;
  cairnTasks: () => Promise<readonly string[]>;
  /** The SID this process runs as. */
  account: () => Promise<string>;
  releaseLink: typeof readReleaseLink;
}>;

type Failure = Readonly<{ failure: string }>;
type ProcessStart = Readonly<{ pid: number; createdAt: string }>;
type Program = ProcessStart & Readonly<{ executablePath: string; pathArguments: readonly string[] }>;
/** A task that is not registered, one registered but not running, or its launcher and the program the launcher runs. */
export type TaskReading = Readonly<{ absent: true }> | Readonly<{ running: false }> | Readonly<{ running: true; launcher: ProcessStart; program: Program }> | Failure;
export type TaskChange = "new" | "gone" | "absent" | "down" | "started" | "stopped" | "restarted" | "skipped" | "unreadable";
export type StageHit = Readonly<{ source: string; at: string; stagePath: string; trust?: true }>;

/** A failure names what failed and an error code or class, never an error message, which can quote a file or a payload. */
export function failed(what: string, error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : error instanceof Error ? error.name : "error";
  return `${what} (${code})`;
}

/** The release this script runs from and the code that produced the receipt, so an output ties back to a commit. */
export function scriptIdentity(scriptPath: string): Record<string, string | boolean | null> {
  const root = join(dirname(scriptPath), "..", "..", "..");
  const text = (path: string) => { try { return readFileSync(path, "utf8").trim(); } catch { return null; } };
  const git = (args: readonly string[]) => {
    try { return execFileSync("git", ["--no-optional-locks", "-C", root, ...args], { encoding: "utf8", windowsHide: true }); } catch { return null; }
  };
  const checkout = existsSync(join(root, ".git"));
  const status = checkout ? git(["status", "--porcelain"]) : null;
  return { releaseRoot: realpathSync.native(root), sourceSha: text(join(root, "SOURCE_SHA.txt")) ?? text(join(root, "apps", "web", "dist", "source-sha.txt")),
    gitHead: checkout ? git(["rev-parse", "HEAD"])?.trim() ?? null : null, dirty: status === null ? null : status.trim() !== "",
    scriptSha256: createHash("sha256").update(readFileSync(scriptPath)).digest("hex") };
}

/**
 * The launcher and the program it runs, picked with the product's own rule (taskProgramProcessId): the launcher is the
 * PowerShell job member given `-File <launcher>`, and the program is its one child running the launcher's program with
 * its arguments. Only the program's absolute path arguments are kept.
 */
export function taskProcesses(reading: TaskJobReading, definitions: readonly ServiceDefinition[], releaseLink: string): TaskReading {
  if ("failure" in reading) return { failure: `job read failed (${reading.failure.step})` };
  if (reading.job !== "present" || reading.processes.length === 0) return { running: false };
  const launcher = definitions.find((definition) => !definition.path.startsWith("windows-task:"));
  const program = launcher === undefined ? undefined : launcherLineValue(launcher.text, "$program = ");
  const args = recordedProgramArguments(definitions, "windows-task");
  if (launcher === undefined || program === undefined || args === undefined) return { failure: "the task's launcher names no program" };
  const pid = taskProgramProcessId(reading, { launcherPath: launcher.path, program, arguments: args, releaseLink });
  const child = reading.processes.find((process) => process.pid === pid);
  const parent = child === undefined ? undefined : reading.processes.find((process) => process.pid === child.parentPid);
  if (child === undefined || parent === undefined) return { failure: "the program process could not be identified" };
  if (!child.createdAt || !parent.createdAt) return { failure: "a job process has no start time" };
  const paths = windowsCommandLineArguments(child.commandLine).filter((argument) => /^[A-Za-z]:\\/u.test(argument));
  return { running: true, launcher: { pid: parent.pid, createdAt: parent.createdAt },
    program: { pid: child.pid, createdAt: child.createdAt, executablePath: child.executablePath, pathArguments: paths } };
}

/** `previous` is undefined when the last step had no such service, `current` when the record no longer has it. */
export function compareTask(previous: TaskReading | undefined, current: TaskReading | undefined): TaskChange {
  if (current === undefined) return "gone";
  if ("absent" in current) return previous === undefined || "absent" in previous || "failure" in previous ? "absent" : "gone";
  if ("failure" in current || (previous !== undefined && "failure" in previous)) return "unreadable";
  if (previous === undefined) return "new";
  if ("absent" in previous || !previous.running) return current.running ? "started" : "down";
  if (!current.running) return "stopped";
  return previous.program.pid === current.program.pid && previous.program.createdAt === current.program.createdAt ? "skipped" : "restarted";
}

/** Whether the launcher itself changed between two running readings; undefined when either is not running. */
function launcherRestarted(previous: TaskReading | undefined, current: TaskReading): boolean | undefined {
  if (previous === undefined || !("running" in previous) || !previous.running || !("running" in current) || !current.running) return undefined;
  return previous.launcher.pid !== current.launcher.pid || previous.launcher.createdAt !== current.launcher.createdAt;
}

/** The canonical release folders that are real folders; `current`, scratch and aside folders are not releases. */
export function keptReleases(releases: string): readonly string[] | Failure {
  try {
    return readdirSync(releases).filter((name) => RELEASE_NAME.test(name) && (() => { const entry = lstatSync(join(releases, name)); return entry.isDirectory() && !entry.isSymbolicLink(); })()).sort();
  } catch (error) { return { failure: failed("the releases folder could not be read", error) }; }
}

/** The record, or a failure when it is missing, unreadable or names no service: an empty record proves nothing. */
export async function readRecord(path: string): Promise<InstallRecord | Failure> {
  if (!existsSync(path)) return { failure: "the install record is missing" };
  const problems: string[] = [];
  const record = await readInstallRecord(path, problems).catch(() => undefined);
  if (record === undefined || problems.length > 0) return { failure: "the install record is not valid" };
  return Object.keys(record.services).length === 0 ? { failure: "the install record names no service" } : record;
}

/** Each task the record owns, by service name, the corpus sync task included. */
function recordedTasks(record: InstallRecord): Map<string, string> {
  const services = { ...record.services, ...(record.corpusSyncService === undefined ? {} : { "corpus sync": record.corpusSyncService }) };
  return new Map(Object.entries(services).flatMap(([name, service]) => service.target.kind === "windows-task" ? [[name, service.target.taskName] as const] : []));
}

/** Whether this process runs as each present task's principal; a task whose principal cannot be read fails the check. */
async function accountCheck(readers: Readers, present: ReadonlyMap<string, readonly ServiceDefinition[]>) {
  let current: string;
  try { current = (await readers.account()).trim(); } catch (error) { return { current: null, mismatched: [], failures: [failed("the current account could not be read", error)] }; }
  const mismatched: string[] = [], failures: string[] = [];
  for (const [task, definitions] of present) {
    const principals = definitions.map((definition) => windowsTaskFields(definition)?.get(PRINCIPAL)).filter((sid) => sid !== undefined);
    if (principals.length !== 1) failures.push(`task ${task}: its principal could not be read`);
    else if (principals[0]!.toUpperCase() !== current.toUpperCase()) mismatched.push(task);
  }
  return { current, mismatched, failures: [...failures, ...mismatched.map((task) => `task ${task} runs as another account`)] };
}

/** Each task's live definitions, or "absent", or the failure that stopped the read. */
async function inspectTasks(readers: Readers, taskNames: Iterable<string>) {
  const read = new Map<string, readonly ServiceDefinition[] | "absent" | Failure>();
  for (const task of taskNames) {
    try { read.set(task, await readers.taskDefinitions(task)); } catch (error) { read.set(task, { failure: failed("inspection failed", error) }); }
  }
  const present = new Map([...read].flatMap(([task, value]) => Array.isArray(value) ? [[task, value as readonly ServiceDefinition[]] as const] : []));
  return { read, present };
}

/** The pass rule for the link and the served SHA: current names a release folder in `releases`, and the sidecar serves it. */
export function linkProblems(releases: string, link: Readonly<{ kind: string; target?: string; canonical?: boolean }>, served: Readonly<{ sha: string }> | Failure): string[] {
  const name = link.kind === "link" && link.canonical === true && link.target !== undefined ? win32.basename(link.target) : "";
  const inReleases = link.target !== undefined && win32.dirname(link.target).toLowerCase() === win32.resolve(releases).toLowerCase();
  const sha = RELEASE_NAME.test(name) && inReleases ? name.slice("cairn-".length) : undefined;
  return [...sha !== undefined ? [] : [link.kind === "link" ? "the link does not name a release folder in the releases folder" : `the link is ${link.kind}`],
    ..."failure" in served ? [served.failure] : sha !== undefined && served.sha !== sha ? ["the sidecar serves another release than current names"] : []];
}

type Tasks = Readonly<Record<string, { reading: TaskReading; change?: TaskChange }>>;
/** A gone service keeps its last reading in the receipt, but nothing runs it now, so it is never judged. */
const runningPrograms = (tasks: Tasks) => Object.entries(tasks).flatMap(([name, { reading, change }]) => change !== "gone" && "running" in reading && reading.running ? [[name, reading.program] as const] : []);

/** Every running task: no argument under releases\current, and every checkout path inside a folder `folderOf` names. */
function placeProblems(tasks: Tasks, folderOf: (path: string) => string | undefined, outside: string): string[] {
  return runningPrograms(tasks).flatMap(([name, { pathArguments }]) => pathArguments.some((path) => CURRENT_ARGUMENT.test(path)) ? [`task ${name}: runs through releases\\current`]
    : pathArguments.some((path) => CHECKOUT_PATH.test(path) && folderOf(path) === undefined) ? [`task ${name}: runs ${outside}`] : []);
}
/** In link mode a checkout path must sit in a `cairn-<40 hex>` folder of the releases folder, by real path. */
const releaseFolderOf = (releases: string) => (path: string) => {
  const [first, ...rest] = win32.relative(releases, path).split("\\");
  return first !== undefined && rest.length > 0 && RELEASE_NAME.test(first) ? first : undefined;
};
/**
 * The pass rule for a rollback through a legacy installer, which serves its release by real path: the sidecar serves `sha`
 * and runs from `cairn-<sha>` in a stage folder, and every checkout path sits under that one stage folder, never releases\current.
 */
export function legacyProblems(sha: string, tasks: Tasks, served: Readonly<{ sha: string }> | Failure): string[] {
  const problems = "failure" in served ? [served.failure] : served.sha === sha ? [] : ["the sidecar serves another release than the legacy one expected"];
  const stageOf = (path: string) => STAGE_FOLDER.exec(path)?.[1]?.toLowerCase();
  const folders = new Set(runningPrograms(tasks).flatMap(([, program]) => program.pathArguments.flatMap((path) => CHECKOUT_PATH.test(path) ? stageOf(path) ?? [] : [])));
  const release = new RegExp(`[\\\\/]cairn-${sha}(?:[\\\\/]|$)`, "iu");
  const sidecar = runningPrograms(tasks).find(([name]) => name === SIDECAR_TASK)?.[1];
  if (sidecar?.pathArguments.some((path) => stageOf(path) !== undefined && release.test(path)) !== true) problems.push("the sidecar does not run from the legacy release");
  return [...problems, ...placeProblems(tasks, stageOf, "outside a legacy stage folder"), ...folders.size > 1 ? ["the tasks run from more than one stage folder"] : []];
}

type PreviousStep = Readonly<{ tasks?: Record<string, { reading: TaskReading }> }>;

/** What a step must show: `releases\current` served by the sidecar, or a legacy installer's release by real path. */
export type Expectation = Readonly<{ kind: "link" }> | Readonly<{ kind: "legacy"; sha: string }>;

/** The failure a read task adds: unreadable, missing when it may not be, or an always-run task that is not running. */
function taskProblem(taskName: string, reading: TaskReading, definitions: readonly ServiceDefinition[] | undefined): string | undefined {
  if ("failure" in reading) return reading.failure;
  if ("absent" in reading) return mayBeAbsent(taskName) ? undefined : "it is not registered";
  const alwaysRun = definitions?.some((definition) => windowsTaskFields(definition)?.has(ALWAYS_RUN_TRIGGER) === true) === true;
  return alwaysRun && !reading.running ? "it runs always but is not running" : undefined;
}

/** Each recorded task compared with the previous step, plus every service the previous step had that the record lost. */
async function readTasks(readers: Readers, taskNames: ReadonlyMap<string, string>, inspected: Awaited<ReturnType<typeof inspectTasks>>["read"], link: string,
  previous: PreviousStep | undefined, failures: string[]) {
  const tasks = Object.create(null) as Record<string, { reading: TaskReading; change: TaskChange; launcherRestarted?: boolean }>;
  for (const [name, taskName] of taskNames) {
    const definitions = inspected.get(taskName);
    let reading: TaskReading, live: readonly ServiceDefinition[] | undefined;
    if (definitions === "absent") reading = { absent: true };
    else if (definitions === undefined || "failure" in definitions) reading = { failure: definitions?.failure ?? "inspection failed" };
    else {
      live = definitions;
      try { reading = taskProcesses(await readers.jobProcesses(taskName), definitions, link); } catch (error) { reading = { failure: failed("job read failed", error) }; }
    }
    const before = previous?.tasks?.[name]?.reading;
    const restarted = launcherRestarted(before, reading);
    tasks[name] = { reading, change: compareTask(before, reading), ...restarted === undefined ? {} : { launcherRestarted: restarted } };
    const problem = taskProblem(taskName, reading, live);
    if (problem !== undefined) failures.push(`task ${name}: ${problem}`);
  }
  for (const [name, entry] of Object.entries(previous?.tasks ?? {})) if (!(name in tasks)) tasks[name] = { reading: entry.reading, change: compareTask(entry.reading, undefined) };
  return tasks;
}

/** A legacy host's kept releases; only a missing releases folder is "no releases folder", and any other error fails. */
function legacyKept(releases: string): "no releases folder" | readonly string[] | Failure {
  try { if (lstatSync(releases, { throwIfNoEntry: false }) === undefined) return "no releases folder"; }
  catch (error) { return { failure: failed("the releases folder could not be read", error) }; }
  return keptReleases(releases);
}

/** The 40-hex SHA the sidecar serves; anything else, or no answer, is a failure. */
async function servedSha(readers: Readers, configPath: string): Promise<Readonly<{ sha: string }> | Failure> {
  try {
    const body = (await readers.served(configPath)).trim();
    return /^[0-9a-f]{40}$/u.test(body) ? { sha: body } : { failure: "the sidecar did not serve a 40-hex SHA" };
  } catch (error) { return { failure: failed("the sidecar did not answer", error) }; }
}

/** One step's receipt; it passes only when every recorded task was read and the sidecar serves the release `expect` names. */
export async function captureStep(label: string, layout: HostLayout, readers: Readers, previous: PreviousStep | undefined, expect: Expectation = { kind: "link" }) {
  const failures = [...layout.problems];
  const readLink = (what: string) => { try { return readers.releaseLink(layout.releases); } catch (error) { return { kind: "failed", failure: failed(what, error) }; } };
  const link = readLink("the link could not be read");
  const recorded = await readRecord(layout.recordPath);
  if ("failure" in recorded) failures.push(recorded.failure);
  const record = "failure" in recorded ? undefined : recorded;
  const taskNames = record === undefined ? new Map<string, string>() : recordedTasks(record);
  const inspected = await inspectTasks(readers, taskNames.values());
  const tasks = await readTasks(readers, taskNames, inspected.read, win32.join(layout.releases, "current"), previous, failures);
  if (record !== undefined && inspected.present.size === 0) failures.push("no recorded task is registered");
  const account = await accountCheck(readers, inspected.present);
  failures.push(...account.failures);
  // Before the link a legacy host has no releases folder, which is no failure there.
  const kept = expect.kind === "legacy" ? legacyKept(layout.releases) : keptReleases(layout.releases);
  if (typeof kept !== "string" && "failure" in kept) failures.push(kept.failure);
  const served = await servedSha(readers, layout.configPath);
  if (expect.kind === "link") {
    const again = readLink("the link could not be read again");
    if ("failure" in again) failures.push(again.failure);
    else if (JSON.stringify(again) !== JSON.stringify(link)) failures.push("the link changed during the step");
  }
  failures.push(...expect.kind === "legacy" ? legacyProblems(expect.sha, tasks, served) : [...linkProblems(layout.releases, link, served), ...placeProblems(tasks, releaseFolderOf(layout.releases), "outside a release folder in the releases folder")]);
  const startedReleases = Object.create(null) as Record<string, string | null>;
  for (const [name, service] of Object.entries(record?.services ?? {})) startedReleases[name] = service.startedRelease ?? null;
  return { step: label, expect, pass: failures.length === 0, failures, link, record: record === undefined ? recorded
    : { lastGood: record.releaseLink?.lastGood ?? null, launcherPin: record.releaseLink?.launcherPin ?? null, startedReleases }, account, tasks, kept, served };
}

/** A JSON key is printed only when it cannot be a path; any other key is printed by its position, so a path never enters. */
const keyLabel = (key: string, index: number) => /^[A-Za-z_][\w-]*$/u.test(key) ? key : `key ${String(index)}`;

/**
 * Every place a stage path appears, by line or JSON key path, recording only the stage path itself: these sources can
 * hold tokens, so no surrounding text or whole value ever enters a receipt. JSON object keys are checked as well as values.
 */
export function stageHits(source: string, text: string, kind: "lines" | "json" | "codex" | "claude"): StageHit[] {
  const matches = (value: string) => [...value.matchAll(STAGE_PATH)].map((match) => match[0]);
  if (kind === "lines" || kind === "codex") return text.split(/\r?\n/u).flatMap((line, index) => matches(line).map((stagePath) => ({ source, at: `line ${String(index + 1)}`, stagePath,
    ...kind === "codex" && CODEX_PROJECT_HEADER.test(line) ? { trust: true as const } : {} })));
  const hits: StageHit[] = [];
  const at = (segments: readonly string[]) => segments.join(" > ") || "(root)";
  const visit = (value: unknown, segments: readonly string[]): void => {
    if (typeof value === "string") hits.push(...matches(value).map((stagePath) => ({ source, at: at(segments), stagePath })));
    else if (Array.isArray(value)) value.forEach((entry, index) => { visit(entry, [...segments.slice(0, -1), `${segments.at(-1) ?? ""}[${String(index)}]`]); });
    else if (typeof value === "object" && value !== null) {
      Object.entries(value).forEach(([key, entry], index) => {
        const trust = kind === "claude" && segments.length === 1 && segments[0] === "projects" ? { trust: true as const } : {};
        hits.push(...matches(key).map((stagePath) => ({ source, at: at([...segments, `key ${String(index)}`]), stagePath, ...trust })));
        visit(entry, [...segments, keyLabel(key, index)]);
      });
    }
  };
  visit(JSON.parse(text.replace(/^\uFEFF/u, "")), []);
  return hits;
}

/** A task's definitions: task fields by XML path, decoded with the product's own reader, and the launcher by line. */
export function taskHits(task: string, definitions: readonly ServiceDefinition[]): StageHit[] | Failure {
  const hits: StageHit[] = [];
  for (const definition of definitions) {
    if (!definition.path.startsWith("windows-task:\\")) { hits.push(...stageHits(`task ${task} launcher`, definition.text, "lines")); continue; }
    const fields = windowsTaskFields(definition);
    if (fields === undefined) return { failure: `task ${task}: its definition is not in the inspected form` };
    for (const [field, value] of fields) hits.push(...[...value.matchAll(STAGE_PATH)].map((match) => ({ source: `task ${task}`, at: field, stagePath: match[0] })));
  }
  return hits;
}

type Unread = { source: string; failure: string };

/** Reads one file source into `hits`; a missing required file, or any unreadable file, is a failure, and a missing optional file is absent. */
function scanFile(source: string, path: string | undefined, kind: Parameters<typeof stageHits>[2], required: boolean, found: { hits: StageHit[]; trust: StageHit[]; unreadable: Unread[]; absent: string[]; scanned: string[] }) {
  if (path === undefined) return;
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !required) found.absent.push(`${source} ${path}`);
    else found.unreadable.push({ source: `${source} ${path}`, failure: failed("not read", error) });
    return;
  }
  try { for (const hit of stageHits(`${source} ${path}`, text, kind)) (hit.trust === true ? found.trust : found.hits).push(hit); found.scanned.push(`${source} ${path}`); }
  catch (error) { found.unreadable.push({ source: `${source} ${path}`, failure: failed("not valid JSON", error) }); }
}

/** The files in `folder` whose names match, sorted; a folder that cannot be read is a failure, and a missing one is absent. */
function filesIn(folder: string, pattern: RegExp, found: { unreadable: Unread[]; absent: string[] }): string[] {
  try { return readdirSync(folder).filter((name) => pattern.test(name)).sort().map((name) => join(folder, name)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") found.absent.push(`folder ${folder}`);
    else found.unreadable.push({ source: `folder ${folder}`, failure: failed("not read", error) });
    return [];
  }
}

/** Scans every product task and the record's tasks, the launchers, shims, configs and MCP registrations; an unread source fails it. */
export async function scanForStage(layout: HostLayout, readers: Readers) {
  const found = { hits: [] as StageHit[], trust: [] as StageHit[], unreadable: layout.problems.map((problem) => ({ source: "layout", failure: problem })), absent: [] as string[], scanned: [] as string[] };
  const recorded = await readRecord(layout.recordPath);
  if ("failure" in recorded) found.unreadable.push({ source: `install record ${layout.recordPath}`, failure: recorded.failure });
  const names = new Set("failure" in recorded ? [] : recordedTasks(recorded).values());
  try { for (const name of await readers.cairnTasks()) names.add(name); }
  catch (error) { found.unreadable.push({ source: "task list", failure: failed("the product tasks could not be listed", error) }); }
  const inspected = await inspectTasks(readers, [...names].sort());
  for (const [task, read] of inspected.read) {
    const value = read === "absent" && !mayBeAbsent(task) ? { failure: "it is not registered" } : read;
    if (value === "absent") { found.absent.push(`task ${task}`); continue; }
    if ("failure" in value) { found.unreadable.push({ source: `task ${task}`, failure: value.failure }); continue; }
    const hits = taskHits(task, value);
    if ("failure" in hits) found.unreadable.push({ source: `task ${task}`, failure: hits.failure });
    else { found.hits.push(...hits); found.scanned.push(`task ${task}`); }
  }
  const account = await accountCheck(readers, inspected.present);
  found.unreadable.push(...account.failures.map((failure) => ({ source: "account", failure })));
  for (const path of filesIn(layout.binDirectory, /\.(?:mjs|cmd)$/iu, found)) scanFile("shim", path, "lines", false, found);
  for (const folder of layout.launcherDirectories) for (const path of filesIn(folder, /\.ps1$/iu, found)) scanFile("launcher", path, "lines", false, found);
  scanFile("config", layout.configPath, "json", true, found);
  scanFile("publisher config", layout.publisherConfigPath, "json", true, found);
  scanFile("mcp registration", layout.mcpRecordPath, "json", false, found);
  scanFile("claude", layout.claudeJson, "claude", false, found);
  scanFile("codex", layout.codexConfig, "codex", false, found);
  // A scan that read no task proves nothing about the tasks, whatever else it read.
  const pass = found.hits.length === 0 && found.unreadable.length === 0 && found.scanned.some((source) => source.startsWith("task "));
  return { step: SCAN_LABEL, pass, account, ...found };
}

/** The next receipt's path and, for a step, the newest step receipt in `out`; a scan is compared with no receipt. */
export function receiptSlot(out: string, label: string, scan: boolean): Readonly<{ path: string; previous: string | undefined }> {
  if (!scan && (!/^[a-z0-9][a-z0-9-]*$/u.test(label) || label === SCAN_LABEL)) throw new Refused(`The step label must be lowercase letters, digits and dashes, and not ${SCAN_LABEL}: ${label}`);
  const numbered = readdirSync(out).map((name) => /^(\d+)-([a-z0-9-]+)\.json$/u.exec(name)).filter((match) => match !== null)
    .map((match) => ({ index: Number(match[1]), name: match[0], scan: match[2] === SCAN_LABEL })).sort((left, right) => left.index - right.index);
  const next = (numbered.at(-1)?.index ?? 0) + 1;
  const step = numbered.filter((entry) => !entry.scan).at(-1);
  return { path: join(out, `${String(next).padStart(2, "0")}-${scan ? SCAN_LABEL : label}.json`), previous: step === undefined || scan ? undefined : join(out, step.name) };
}

/** The host layout from the environment, with HOME settled as the cli settles it; refuses anywhere but Windows. */
export async function hostLayout(supplied: ConfigEnvironment & Readonly<{ LOCALAPPDATA?: string; USERPROFILE?: string }>, platform: NodeJS.Platform): Promise<HostLayout> {
  if (platform !== "win32") throw new Refused("The release link proof runs only on the Windows host.");
  const environment = { ...supplied } as NodeJS.ProcessEnv;
  await settleWindowsHome(environment, platform);
  const localAppData = environment.LOCALAPPDATA, home = environment.HOME;
  if (localAppData === undefined || !win32.isAbsolute(localAppData) || home === undefined || !win32.isAbsolute(home)) throw new Refused("LOCALAPPDATA and HOME (or USERPROFILE) must be absolute paths.");
  const problems: string[] = [];
  const configPath = resolveConfigFilePath(environment);
  let nodeId: string | undefined;
  try { nodeId = parseExistingConfig(readFileSync(configPath, "utf8"), configPath).daemon.nodeId; }
  catch (error) { problems.push(failed(`the Cairn config ${configPath} could not be read`, error)); }
  // The record, publisher and MCP paths do not depend on the node id; only the credential paths, never read here, do.
  const paths = resolveHostInstallPaths(environment, nodeId ?? "unread");
  return { releases: win32.join(localAppData, "Cairn", "tools", "releases"), recordPath: paths.recordPath, configPath, publisherConfigPath: paths.publisherConfigPath,
    mcpRecordPath: win32.join(paths.cairnState, "mcp-registration.json"),
    launcherDirectories: [win32.join(paths.cairnState, "launchers"), win32.join(resolveCorpusSyncPaths(environment).stateDirectory, "services")],
    binDirectory: win32.join(localAppData, "Cairn", "bin"), claudeJson: configFile("claude", environment, home), codexConfig: configFile("codex", environment, home), problems };
}

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/** The live readers: one job read and one read-only inspection per task, one task listing, one whoami and one short GET. */
function liveReaders(layout: HostLayout, environment: NodeJS.ProcessEnv): Readers {
  const hostTasks = createWindowsTaskServiceManager({ launcherDirectory: layout.launcherDirectories[0]!, taskHost: null });
  const corpusTasks = createCorpusSyncWindowsServiceManager(environment, { taskHost: null });
  return {
    jobProcesses: (taskName) => readTaskJobProcesses(taskName),
    served: async (configPath) => {
      const config = parseExistingConfig(readFileSync(configPath, "utf8"), configPath);
      const reply = await fetch(`http://${config.sidecar.bindHost}:${String(config.sidecar.port)}${SOURCE_REVISION_URL_PATH}`, { signal: AbortSignal.timeout(5_000) });
      if (reply.status !== 200) throw Object.assign(new Error("not 200"), { code: `HTTP_${String(reply.status)}` });
      return reply.text();
    },
    taskDefinitions: async (taskName) => {
      const manager = hasTaskPrefix(taskName, CORPUS_SYNC_WINDOWS_PREFIX) ? corpusTasks : hostTasks;
      const inspection = await manager.inspect({ kind: "windows-task", taskName });
      if (inspection.status === "absent") return "absent";
      if (inspection.status !== "present") throw Object.assign(new Error("not readable"), { code: inspection.status.toUpperCase() });
      return inspection.definitions;
    },
    cairnTasks: async () => {
      const listed = await runWindowsServiceTool(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command",
        `Get-ScheduledTask -TaskPath '\\' -ErrorAction Stop | Where-Object { ${TASK_FILTER} } | ForEach-Object { $_.TaskName }`]);
      if (listed.exitCode !== 0) throw Object.assign(new Error("listing failed"), { code: `EXIT_${String(listed.exitCode)}` });
      return listed.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
    },
    releaseLink: readReleaseLink,
    account: () => Promise.resolve(execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).trim().split(",").at(-1)!.replaceAll("\"", "")),
  };
}

/** The command line: --out, exactly one of --step or --scan, and for a step an optional `--expect legacy <40-hex SHA>`. */
export function parseOptions(args: readonly string[]) {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true,
    options: { step: { type: "string" }, scan: { type: "boolean" }, out: { type: "string" }, expect: { type: "string" } } });
  if (values.out === undefined) throw new Refused("Pass --out <an existing folder>.");
  if ((values.step === undefined) === (values.scan !== true)) throw new Refused("Pass exactly one of --step <label> or --scan.");
  if (values.expect === undefined && positionals.length === 0) return { out: values.out, step: values.step, expect: { kind: "link" } as Expectation };
  const legacySha = positionals[0] ?? "";
  if (values.expect !== "legacy" || values.step === undefined || positionals.length !== 1 || !/^[0-9a-f]{40}$/u.test(legacySha)) {
    throw new Refused("--expect takes legacy and the legacy release's 40-hex SHA, and only with --step.");
  }
  return { out: values.out, step: values.step, expect: { kind: "legacy", sha: legacySha } as Expectation };
}

async function main(): Promise<number> {
  const values = parseOptions(process.argv.slice(2));
  if (!lstatSync(values.out, { throwIfNoEntry: false })?.isDirectory()) throw new Refused("Pass --out <an existing folder>.");
  const environment = { ...process.env };
  await settleWindowsHome(environment, process.platform);
  const layout = await hostLayout(environment, process.platform);
  const slot = receiptSlot(values.out, values.step ?? SCAN_LABEL, values.step === undefined);
  const previous = slot.previous === undefined ? undefined : JSON.parse(readFileSync(slot.previous, "utf8")) as PreviousStep;
  const readers = liveReaders(layout, environment);
  const body = values.step === undefined ? await scanForStage(layout, readers) : await captureStep(values.step, layout, readers, previous, values.expect);
  writeFileSync(slot.path, `${JSON.stringify({ at: new Date().toISOString(), identity: scriptIdentity(fileURLToPath(import.meta.url)), comparedWith: slot.previous ?? null, ...body }, null, 2)}\n`, { flag: "wx" });
  process.stdout.write(`RECEIPT ${slot.path}\n`);
  return body.pass ? 0 : 1;
}

/** Whether `entry` (process.argv[1]) is the file at `moduleUrl`, so importing the proof runs nothing. */
export function isEntryPoint(entry: string | undefined, moduleUrl: string): boolean {
  if (entry === undefined) return false;
  try { return realpathSync.native(entry) === realpathSync.native(fileURLToPath(moduleUrl)); } catch { return false; }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  process.exitCode = await main().catch((error: unknown) => {
    process.stderr.write(`release link receipts: ${error instanceof Refused ? error.message : failed("refused", error)}\n`);
    return 2;
  });
}
