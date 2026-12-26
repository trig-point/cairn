#!/usr/bin/env node
import { appendFileSync, globSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { TestEvent } from "node:test/reporters";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { isMainModule } from "./main-module.mts";

export const TEST_FILE_PROGRESS_DIRECTORY = "test-file-progress";
export const TEST_FILE_DURATIONS_DIRECTORY = "test-file-durations";
/** Names a JSON list of the files this run was given, so a run cut off midway can name the ones it never started. */
export const TEST_FILE_PLAN_VARIABLE = "CAIRN_TEST_FILE_PLAN";
export const TOUCHED_NIGHTLY_PROGRESS_SCOPE = "touched-nightly";
/** Names the file the reporter writes its runner's verdict to, for a caller that must tell test failures from other exits. */
export const TEST_VERDICT_FILE_VARIABLE = "CAIRN_TEST_VERDICT_FILE";
/** The file that stands in for an lcov report whose coverage could not be measured; it holds the reason. */
export const NOT_MEASURED_SUFFIX = ".not-measured";

/**
 * Green only with the run's final summary and no failure in any event. The counts alone are not enough, since a failed
 * suite hook counts no test. The final summary's own success is ignored: a coverage error clears it.
 */
function testVerdict(): { observe: (event: TestEvent) => void; green: () => boolean } {
  let failed = false;
  let summed = false;
  return {
    observe(event) {
      if (event.type === "test:fail" && !event.data.todo && !event.data.skip) failed = true;
      if (event.type !== "test:summary") return;
      const { file, success } = event.data;
      // The runtime sends a failed count that Node's types leave out; a missing one is not green.
      const counts = event.data.counts as typeof event.data.counts & { failed?: number };
      if (file === undefined) summed = true;
      if (counts.failed !== 0 || counts.cancelled !== 0 || (file !== undefined && !success)) failed = true;
    },
    green: () => summed && !failed,
  };
}

function writeVerdict(path: string | undefined, green: boolean): string | undefined {
  if (path === undefined) return undefined;
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, green }));
    return undefined;
  } catch (error) {
    return `TEST_VERDICT_UNAVAILABLE ${errorCode(error)}\n`;
  }
}

function progressDirectory(runnerTemp: string, touchedNightly: boolean): string {
  const directory = join(runnerTemp, TEST_FILE_PROGRESS_DIRECTORY);
  return touchedNightly ? join(directory, TOUCHED_NIGHTLY_PROGRESS_SCOPE) : directory;
}

/**
 * Appends a finished file-level event for the end-of-job Grafana send (scripts/test-file-telemetry.mts).
 * Never throws, since timing must not change a test result; returns a line for the caller to print
 * when the row could not be written, because the send step cannot know a row is missing.
 */
export function recordTestFileEvent(runnerTemp: string | undefined, event: TestEvent): string | undefined {
  if (runnerTemp === undefined || event.type !== "test:complete" || event.data.file === undefined) return undefined;
  try {
    const directory = join(runnerTemp, TEST_FILE_DURATIONS_DIRECTORY);
    mkdirSync(directory, { recursive: true });
    const { passed, duration_ms: durationMilliseconds } = event.data.details;
    const row = { file: resolve(event.data.file), durationMs: Math.round(durationMilliseconds), outcome: passed ? "passed" : "failed" };
    appendFileSync(join(directory, `node-test-${String(process.pid)}.jsonl`), `${JSON.stringify(row)}\n`);
    return undefined;
  } catch (error) {
    return `TEST_FILE_DURATION_UNRECORDED ${relative(process.cwd(), event.data.file)} ${errorCode(error)}\n`;
  }
}

export type TestFileProgress = Readonly<{
  package: string;
  complete: boolean;
  started: number;
  unfinishedOrFailed: readonly string[];
  /** Planned files the run has not started; empty when it was given no plan. */
  notStarted?: readonly string[];
  /** Set only when the package's CI shard held none of its files ("index/total"). */
  emptyShard?: string;
}>;

function progressFileName(packageName: string): string {
  return `${packageName.replace(/[^A-Za-z0-9._-]/gu, "_")}-${String(process.pid)}.json`;
}

/** Records that a shard selected no file of this package, so the summary can tell it from a run that never started. */
export function recordEmptyShard(runnerTemp: string | undefined, packageName: string, shard: string): string | undefined {
  if (runnerTemp === undefined) return undefined;
  const directory = progressDirectory(runnerTemp, process.env.CAIRN_TEST_FILE_PROGRESS_SCOPE === TOUCHED_NIGHTLY_PROGRESS_SCOPE);
  const progress: TestFileProgress = { package: packageName, complete: true, started: 0, unfinishedOrFailed: [], emptyShard: shard };
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, progressFileName(packageName)), `${JSON.stringify(progress)}\n`);
    return undefined;
  } catch (error) {
    return `TEST_FILE_PROGRESS_UNAVAILABLE ${errorCode(error)}\n`;
  }
}

/** Writes the plan for one run and returns its path; undefined when there is nowhere to write it. */
export function writeTestFilePlan(runnerTemp: string | undefined, files: readonly string[]): string | undefined {
  if (runnerTemp === undefined) return undefined;
  try {
    const directory = join(runnerTemp, "test-file-plan");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `${String(process.pid)}.json`);
    writeFileSync(path, JSON.stringify(files));
    return path;
  } catch (error) {
    process.stderr.write(`TEST_FILE_PLAN_UNAVAILABLE ${errorCode(error)}\n`);
    return undefined;
  }
}

/** Packages that recorded an empty shard in this job. */
export function emptyShardPackages(runnerTemp: string | undefined): ReadonlySet<string> {
  const names = new Set<string>();
  if (runnerTemp === undefined) return names;
  const directory = progressDirectory(runnerTemp, false);
  for (const entry of globSync("*.json", { cwd: directory })) {
    const progress = readRecord(join(directory, entry));
    if (typeof progress !== "string" && progress.emptyShard !== undefined) names.add(progress.package);
  }
  return names;
}

export type TestFileProgressSummary = Readonly<{
  exitCode: 0 | 1;
  text: string;
}>;

/**
 * Node test reporter for CI. Turbo prints a package's log only when its task ends, so a hung
 * file used to leave no trace; this prints each file as it starts and finishes and keeps the
 * files that have not passed on disk under RUNNER_TEMP for the report step. A file killed by a
 * timeout's signal completes as failed, so failed files stay listed. A no-op without RUNNER_TEMP.
 * Its own I/O failures never change a test result: it says so once and stops recording.
 */
export default async function* reportTestFileProgress(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const runnerTemp = process.env.RUNNER_TEMP;
  const progress = runnerTemp === undefined ? undefined : new ProgressRecord(runnerTemp, process.env.npm_package_name ?? basename(process.cwd()));
  let failuresFile = process.env.CAIRN_NIGHTLY_FAILURES_FILE;
  const collectionErrors = new Map<string, string>();
  const opened = progress?.takeUnavailableLine();
  if (opened !== undefined) yield opened;
  const verdict = testVerdict();
  for await (const event of source) {
    verdict.observe(event);
    if (failuresFile !== undefined) {
      try { recordNightlyFailure(event, failuresFile, collectionErrors); }
      catch (error) { yield `TEST_FAILURE_REPORT_UNAVAILABLE ${errorCode(error)}\n`; failuresFile = undefined; }
    }
    if (progress === undefined) continue;
    const line = progress.observe(event);
    if (line !== undefined) yield line;
    const unavailable = progress.takeUnavailableLine();
    if (unavailable !== undefined) yield unavailable;
  }
  const unwritten = writeVerdict(process.env[TEST_VERDICT_FILE_VARIABLE], verdict.green());
  if (unwritten !== undefined) yield unwritten;
  progress?.finish();
  const finished = progress?.takeUnavailableLine();
  if (finished !== undefined) yield finished;
}

function recordNightlyFailure(event: TestEvent, output: string, collectionErrors: Map<string, string>): void {
  if (event.type !== "test:stderr" && event.type !== "test:fail") return;
  if (event.data.file === undefined) return;
  const absolute = resolve(event.data.file);
  if (event.type === "test:stderr") {
    if (collectionErrors.has(absolute)) return;
    const error = stripVTControlCharacters(event.data.message).split(/\r?\n/u)
      .find(line => /^(?:\w*Error|\w*Exception)(?: \[\w+\])?: .+/u.test(line));
    if (error !== undefined) collectionErrors.set(absolute, error);
    return;
  }
  const { name, details } = event.data;
  const error = details.error as Error & { failureType?: string };
  if (event.data.todo || event.data.skip || error.failureType === "subtestsFailed") return;
  const synthetic = resolve(name) === absolute;
  const collection = synthetic && error.failureType !== "hookFailed";
  const cause = error.cause;
  const testError = cause instanceof Error ? cause.message || cause.name : typeof cause === "string" ? cause : error.message;
  const message = collection ? collectionErrors.get(absolute) : testError;
  if (!message?.trim()) return;
  const file = relative(fileURLToPath(new URL("..", import.meta.url)), absolute).replaceAll("\\", "/");
  appendFileSync(output, JSON.stringify({ file, test: collection ? undefined : synthetic ? "hook" : name, error: message }) + "\n");
}

class ProgressRecord {
  private readonly notPassed = new Set<string>();
  private readonly notStarted = new Set<string>();
  private started = 0;
  private complete = false;
  private progressFile: string | undefined;
  private unavailableLine: string | undefined;
  private readonly packageName: string;

  constructor(runnerTemp: string, packageName: string) {
    this.packageName = packageName;
    const directory = progressDirectory(runnerTemp, process.env.CAIRN_TEST_FILE_PROGRESS_SCOPE === TOUCHED_NIGHTLY_PROGRESS_SCOPE);
    try {
      mkdirSync(directory, { recursive: true });
    } catch (error) {
      this.unavailableLine = `TEST_FILE_PROGRESS_UNAVAILABLE ${errorCode(error)}\n`;
      return;
    }
    this.progressFile = join(directory, progressFileName(packageName));
    const plan = process.env[TEST_FILE_PLAN_VARIABLE];
    if (plan !== undefined) {
      try {
        for (const file of JSON.parse(readFileSync(plan, "utf8")) as string[]) this.notStarted.add(relative(process.cwd(), file));
      } catch (error) {
        this.unavailableLine = `TEST_FILE_PLAN_UNAVAILABLE ${errorCode(error)}\n`;
      }
    }
    this.write();
  }

  observe(event: TestEvent): string | undefined {
    if (event.type !== "test:dequeue" && event.type !== "test:complete") return undefined;
    const { file, name } = event.data;
    // Only the file-level entry carries the file path as its name; individual tests do not.
    if (file === undefined || resolve(name) !== resolve(file)) return undefined;
    const displayPath = relative(process.cwd(), file);
    if (event.type === "test:dequeue") {
      this.started += 1;
      this.notStarted.delete(displayPath);
      this.notPassed.add(displayPath);
      this.write();
      return `TEST_FILE_STARTED ${displayPath}\n`;
    }
    const { passed, duration_ms: durationMilliseconds } = event.data.details;
    if (passed) this.notPassed.delete(displayPath);
    const unrecorded = recordTestFileEvent(process.env.RUNNER_TEMP, event) ?? "";
    this.write();
    return `TEST_FILE_FINISHED ${displayPath} ${passed ? "passed" : "failed"} ms=${String(Math.round(durationMilliseconds))}\n${unrecorded}`;
  }

  // A record left incomplete (killed run, failed write) reads as not checked, never as passed.
  finish(): void {
    this.complete = true;
    this.write();
  }

  takeUnavailableLine(): string | undefined {
    const line = this.unavailableLine;
    this.unavailableLine = undefined;
    return line;
  }

  private write(): void {
    if (this.progressFile === undefined) return;
    const progress: TestFileProgress = {
      package: this.packageName, complete: this.complete, started: this.started, unfinishedOrFailed: [...this.notPassed].sort(),
      ...(this.notStarted.size > 0 ? { notStarted: [...this.notStarted].sort() } : {}),
    };
    try {
      writeFileSync(this.progressFile, `${JSON.stringify(progress)}\n`);
    } catch (error) {
      this.progressFile = undefined;
      this.unavailableLine = `TEST_FILE_PROGRESS_UNAVAILABLE ${errorCode(error)}\n`;
    }
  }
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "UNKNOWN";
}

function readRecord(path: string): TestFileProgress | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return `unreadable progress record ${basename(path)}`;
  }
  const candidate = parsed as Partial<TestFileProgress> | null;
  if (typeof candidate?.package !== "string" || typeof candidate.complete !== "boolean"
    || typeof candidate.started !== "number"
    || !Array.isArray(candidate.unfinishedOrFailed)
    || !candidate.unfinishedOrFailed.every((entry) => typeof entry === "string")
    || (candidate.emptyShard !== undefined && typeof candidate.emptyShard !== "string")) {
    return `malformed progress record ${basename(path)}`;
  }
  return candidate as TestFileProgress;
}

/** The text a test task really runs: Turbo names only the wrapper for a package that waits in line. */
function testText(command: string, directory: unknown): string {
  const waited = /scripts\/heavy\.mts (\S+)/u.exec(command)?.[1];
  if (waited === undefined) return command;
  if (typeof directory !== "string") throw new Error(`a task that runs ${command} names no package directory`);
  const manifest = new URL(`../${directory.replaceAll("\\", "/")}/package.json`, import.meta.url);
  const text = (JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: Record<string, string> }).scripts?.[`${waited}:direct`];
  if (text === undefined) throw new Error(`${directory} has no ${waited}:direct script`);
  return text;
}

// The runners that never attach the reporter, so a selection of only these expects nothing.
const REPORTERLESS = /^(?:vitest run\b|node test\/support\/run-web-test-suite\.mts)/u;

/** Packages whose selected test task attaches this reporter, read from turbo's --dry=json selection. */
export function expectedPackagesFromSelection(selectionFile: string, excluded: ReadonlySet<string> = new Set(), only: ReadonlySet<string> = new Set()): readonly string[] {
  const selection = JSON.parse(readFileSync(selectionFile, "utf8")) as { tasks?: unknown };
  if (!Array.isArray(selection.tasks)) throw new Error(`${selectionFile} has no tasks list`);
  const packages = new Set<string>();
  const tested = new Set<string>();
  const owing: string[] = [];
  for (const task of selection.tasks as { task?: unknown; package?: unknown; command?: unknown; directory?: unknown }[]) {
    if (typeof task.task !== "string" || typeof task.package !== "string" || typeof task.command !== "string") {
      throw new Error(`${selectionFile} has a task without task, package and command strings`);
    }
    if (task.task !== "test" || task.command === "<NONEXISTENT>") continue;
    tested.add(task.package);
    if (excluded.has(task.package) || (only.size > 0 && !only.has(task.package))) continue;
    const text = testText(task.command, task.directory);
    if (text.includes("scripts/test-file-progress.mts")) packages.add(task.package);
    else if (!REPORTERLESS.test(text)) owing.push(task.package);
  }
  const missing = [...only].filter(name => !tested.has(name));
  if (missing.length > 0) throw new Error(`--only names no test task in ${selectionFile}: ${missing.join(", ")}`);
  // A package left off the list passes the check whatever is missing, so its runner has to explain it.
  if (owing.length > 0) {
    throw new Error(`no test task in ${selectionFile} attaches the progress reporter for: ${owing.sort().join(", ")}`);
  }
  return [...packages].sort();
}

function recordProblem(progress: TestFileProgress, entry: string): string | undefined {
  if (!progress.complete) return `${progress.package} progress record stopped before its run ended (${entry})`;
  // Node can close its reporter cleanly on a signal, so a complete record can still have unstarted files.
  if ((progress.notStarted ?? []).length > 0) return `${progress.package} ended with planned test files unstarted (${entry})`;
  if (progress.started === 0 && progress.emptyShard === undefined) return `${progress.package} ran the progress reporter but started no test files (${entry})`;
  return undefined;
}

export function summarizeTestFileProgress(runnerTemp: string, expectedPackages: readonly string[], touchedNightly = false): TestFileProgressSummary {
  const directory = progressDirectory(runnerTemp, touchedNightly);
  let progressFiles: string[] = [];
  try {
    // Windows reports ENOENT for a child of a file, which would otherwise look like an empty run.
    if (!statSync(runnerTemp).isDirectory()) {
      return { exitCode: 1, text: `Test file progress could not be read: ENOTDIR on ${directory}\n` };
    }
    progressFiles = readdirSync(directory).filter((entry) => entry.endsWith(".json")).sort();
  } catch (error) {
    const code = errorCode(error);
    if (code !== "ENOENT") return { exitCode: 1, text: `Test file progress could not be read: ${code} on ${directory}\n` };
  }
  const problems: string[] = [];
  const unfinishedLines: string[] = [];
  const recordedPackages = new Set<string>();
  const notReached: string[] = [];
  for (const entry of progressFiles) {
    const progress = readRecord(join(directory, entry));
    if (typeof progress === "string") {
      problems.push(progress);
      continue;
    }
    recordedPackages.add(progress.package);
    unfinishedLines.push(...progress.unfinishedOrFailed.map((file) => `${progress.package}: ${file}`));
    notReached.push(...(progress.notStarted ?? []).map((file) => `${progress.package}: ${file}`));
    const problem = recordProblem(progress, entry);
    if (problem !== undefined) problems.push(problem);
  }
  // A package whose reporter never wrote a record would otherwise vanish from the summary.
  for (const packageName of expectedPackages) {
    if (!recordedPackages.has(packageName)) {
      unfinishedLines.push(`${packageName}: no progress record`);
      problems.push(`${packageName} was selected but wrote no progress record`);
    }
  }
  // An affected run can select no package; no record at all is that case, not a failure.
  if (progressFiles.length === 0 && problems.length === 0) return { exitCode: 0, text: "No package test files started.\n" };
  const sections: string[] = [];
  if (unfinishedLines.length > 0) sections.push(`Package test files that did not finish or failed:\n${unfinishedLines.join("\n")}\n`);
  if (notReached.length > 0) sections.push(`Cut off before these package test files started:\n${notReached.join("\n")}\n`);
  if (problems.length > 0) sections.push(`Test file progress is incomplete:\n${problems.join("\n")}\n`);
  if (sections.length === 0) {
    return { exitCode: 0, text: `Every started package test file passed (${String(progressFiles.length)} test runs).\n` };
  }
  return { exitCode: problems.length > 0 ? 1 : 0, text: sections.join("") };
}

type ReportArguments = Readonly<{ selectionFile: string; excluded: ReadonlySet<string>; only: ReadonlySet<string> }>;

/** Undefined means the arguments are unusable. */
function parseReportArguments(argumentsList: readonly string[]): ReportArguments | undefined {
  let selectionFile: string | undefined;
  const excluded = new Set<string>();
  const only = new Set<string>();
  for (let index = 0; index < argumentsList.length; index += 2) {
    const flag = argumentsList[index];
    const value = argumentsList[index + 1];
    if (value === undefined || value.startsWith("--")) return undefined;
    if (flag === "--selection" && selectionFile === undefined) selectionFile = value;
    else if (flag === "--exclude") excluded.add(value);
    else if (flag === "--only") only.add(value);
    else return undefined;
  }
  if (selectionFile === undefined || (only.size > 0 && excluded.size > 0)) return undefined;
  return { selectionFile, excluded, only };
}

async function main(): Promise<number> {
  const runnerTemp = process.env.RUNNER_TEMP;
  const parsed = parseReportArguments(process.argv.slice(2));
  if (runnerTemp === undefined) {
    process.stderr.write("RUNNER_TEMP is not set; there is no test file progress to report.\n");
    return 1;
  }
  if (parsed === undefined) {
    process.stderr.write("Usage: test-file-progress.mts --selection <turbo --dry=json file> [--exclude <package> | --only <package>]...\n");
    return 64;
  }
  const { selectionFile, excluded, only } = parsed;
  let expectedPackages: readonly string[] = [];
  let selectionFailed = false;
  try {
    // A macOS pull request tests only the packages it changed, so only those owe a record.
    const { macosTestPackages } = await import("./macos-test-packages.mts");
    expectedPackages = macosTestPackages(expectedPackagesFromSelection(selectionFile, excluded, only), "test", process.env);
  } catch (error) {
    process.stdout.write(`Test package selection could not be read: ${error instanceof Error ? error.message : String(error)}\n`);
    selectionFailed = true;
  }
  process.stdout.write(`Packages expected to report: ${expectedPackages.join(", ") || "none"}\n`);
  const summary = summarizeTestFileProgress(runnerTemp, expectedPackages);
  process.stdout.write(summary.text);
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummary && /did not finish|Cut off|is incomplete|could not be read/u.test(summary.text)) appendFileSync(stepSummary, `### Unfinished test files\n\n\`\`\`\n${summary.text}\`\`\`\n`);
  let touchedFailed = false;
  const touched = process.env.CAIRN_TOUCHED_NIGHTLY_TESTS;
  if (touched) {
    const { touchedNightlyPackageLaunches } = await import("./ci-nightly-selection.mts");
    const packages = [...touchedNightlyPackageLaunches(touched).keys()];
    if (packages.length > 0) {
      const nightly = summarizeTestFileProgress(runnerTemp, packages, true);
      process.stdout.write(`Touched nightly-only test files:\n${nightly.text}`);
      touchedFailed = nightly.exitCode !== 0;
    }
  }
  return selectionFailed || touchedFailed ? 1 : summary.exitCode;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { process.exitCode = await main(); } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  const { emitHelperRun } = await import("../packages/cli/src/command-telemetry.ts");
  await emitHelperRun("test-file-progress.mts", started, Number(process.exitCode), process.env);
}
