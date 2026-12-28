#!/usr/bin/env node
import { spawn } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { macosTestPackages } from "./macos-test-packages.mts";
import { touchedNightlyPackageLaunches } from "./ci-nightly-selection.mts";
import { readPackages } from "./ci-package-selection.mts";
import { formatTestShard, macosNightlyShards, reportsEmptyShard, shardProblems, type TestShard } from "./ci-test-shard.mts";
import { TOUCHED_NIGHTLY_PROGRESS_SCOPE } from "./test-file-progress.mts";
import { isMainModule } from "./main-module.mts";

/**
 * Runs packages with individual ceilings (--task, optionally also under one shared budget) or one shared budget (--touched-nightly-only) and
 * writes a per-package results table. CI's Windows job uses it so a hung suite costs one row
 * instead of the whole report (CAI-1982).
 *
 *   node scripts/package-task-report.mts --task test --selection <turbo --dry=json> --ceiling-minutes 15 [--budget-minutes 20] [--exclude <package> | --only <package>]... [--allow-empty]
 *   node scripts/package-task-report.mts --touched-nightly-only --budget-minutes 44
 *
 * Exits 1 when a package fails, times out, misses the shared deadline, counts no tests in test mode,
 * or has parts that did not finish every test file exactly once.
 * An empty selection also exits 1 unless --allow-empty applies. Usage and selection errors exit 2.
 */

/** A count the output never printed stays undefined rather than reading as zero. */
export type TestCounts = Readonly<{ tests: number; pass: number | undefined; fail: number | undefined; cancelled: number | undefined; skipped: number | undefined }>;
export type PackageOutcome = "passed" | "empty shard" | "failed" | "timed out" | "no tests" | "not started" | "incomplete parts";
export type PackageResult = Readonly<{
  packageName: string;
  outcome: PackageOutcome;
  exitCode: number | null;
  seconds: number;
  counts: TestCounts | undefined;
  parts?: readonly PackageResult[];
}>;
export type RunOutput = Readonly<{
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  counts?: TestCounts | undefined;
  finishedFiles?: readonly string[];
  parts?: readonly PackageResult[];
  partProblems?: readonly string[];
}>;
export type RunPackage = (packageName: string, started: number) => Promise<RunOutput | undefined>;

const NONEXISTENT_COMMAND = "<NONEXISTENT>";
const OUTPUT_TAIL_CHARACTERS = 65_536;

/** Packages with a real command for the task in turbo's --dry=json selection, sorted. A name in `only` that is not one of them throws. */
export function packagesFromSelection(selectionJson: string, task: string, excluded: ReadonlySet<string>, only: ReadonlySet<string> = new Set()): readonly string[] {
  const selection = JSON.parse(selectionJson) as { tasks?: unknown };
  if (!Array.isArray(selection.tasks)) throw new Error("the selection has no tasks list");
  const packages = new Set<string>();
  for (const entry of selection.tasks as { task?: unknown; package?: unknown; command?: unknown }[]) {
    if (typeof entry.task !== "string" || typeof entry.package !== "string" || typeof entry.command !== "string") {
      throw new Error("the selection has a task without task, package and command strings");
    }
    if (entry.task === task && entry.command !== NONEXISTENT_COMMAND && !excluded.has(entry.package)) packages.add(entry.package);
  }
  const missing = [...only].filter(name => !packages.has(name));
  if (missing.length > 0) throw new Error(`--only names no ${task} task in the selection: ${missing.join(", ")}`);
  return [...(only.size > 0 ? only : packages)].sort();
}

const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*m`, "gu");
const VITEST_TESTS = /^\s*Tests\s+(.+?)\s+\((\d+)\)\r?$/u;
const FINISHED_FILE = /TEST_FILE_FINISHED (\S.*) (?:passed|failed) ms=\d+\r?$/u;
const NODE_COUNT_LINE = /^\S* ?(?:tests|pass|fail|cancelled|skipped) \d+\r?$/u;

function testSummaries(output: string): TestCounts[] {
  const plain = output.replaceAll(ANSI_COLOR, "");
  const sources: TestCounts[] = [];
  const nodeSummaries = [...plain.matchAll(/^\S* ?tests (\d+)\r?$/gmu)];
  for (const [index, summary] of nodeSummaries.entries()) {
    const section = plain.slice(summary.index + summary[0].length, nodeSummaries[index + 1]?.index);
    const count = (name: string): number | undefined => {
      const value = new RegExp(`^\\S* ?${name} (\\d+)\\r?$`, "mu").exec(section)?.[1];
      return value === undefined ? undefined : Number(value);
    };
    sources.push({ tests: Number(summary[1]), pass: count("pass"), fail: count("fail"), cancelled: count("cancelled"), skipped: count("skipped") });
  }
  for (const match of plain.matchAll(new RegExp(VITEST_TESTS, "gmu"))) {
    // Vitest omits zero counts, so "30 passed (30)" means nothing failed or was skipped.
    const part = (name: string): number => Number(new RegExp(`(\\d+) ${name}`, "u").exec(match[1] ?? "")?.[1] ?? 0);
    sources.push({ tests: Number(match[2]), pass: part("passed"), fail: part("failed"), cancelled: undefined, skipped: part("skipped") });
  }
  return sources;
}

function sumTestCounts(sources: TestCounts[]): TestCounts | undefined {
  if (sources.length === 0) return undefined;
  const sum = (field: "pass" | "fail" | "cancelled" | "skipped"): number | undefined => {
    const values = sources.map((source) => source[field]).filter((value) => value !== undefined);
    return values.length === 0 ? undefined : values.reduce((total, value) => total + value, 0);
  };
  return {
    tests: sources.reduce((total, source) => total + source.tests, 0),
    pass: sum("pass"),
    fail: sum("fail"),
    cancelled: sum("cancelled"),
    skipped: sum("skipped"),
  };
}

/** Sums the closing counts of each node:test spec or Vitest run in a package's output. */
export function parseTestCounts(output: string): TestCounts | undefined {
  return sumTestCounts(testSummaries(output));
}

function outcomeOf(run: RunOutput, counts: TestCounts | undefined, requireTests: boolean): PackageOutcome {
  if (run.timedOut) return "timed out";
  // Before "failed": the Nightly reads a failed row as fully explained by its failed files.
  if (run.partProblems !== undefined && run.partProblems.length > 0) return "incomplete parts";
  if (run.exitCode !== 0) return "failed";
  // A package whose other runner counted tests (vitest beside an empty node share) keeps its normal outcome.
  if (reportsEmptyShard(run.output) && (counts === undefined || counts.tests === 0)) return "empty shard";
  // An exit 0 that ran nothing (a glob that matched no files, a script that skipped its runner) is not a pass.
  if (requireTests && (counts === undefined || counts.tests === 0)) return "no tests";
  return "passed";
}

export type RunOptions = Readonly<{ requireTests: boolean; onResult?: (result: PackageResult) => Promise<void>; clock?: () => number }>;

export async function runPackages(packages: readonly string[], runPackage: RunPackage, options: RunOptions): Promise<PackageResult[]> {
  const clock = options.clock ?? Date.now;
  const results: PackageResult[] = [];
  for (const packageName of packages) {
    const started = clock();
    const run = await runPackage(packageName, started);
    const counts = run === undefined ? undefined : "counts" in run ? run.counts : parseTestCounts(run.output);
    const result: PackageResult = run === undefined ? {
      packageName, outcome: "not started", exitCode: null, seconds: 0, counts,
    } : {
      packageName,
      outcome: outcomeOf(run, counts, options.requireTests),
      exitCode: run.exitCode,
      seconds: Math.round((clock() - started) / 1000),
      counts,
      ...(run.parts === undefined ? {} : { parts: run.parts }),
    };
    results.push(result);
    await options.onResult?.(result);
  }
  return results;
}

export function renderEmpty(task: string): string {
  return `### ${task} by package\n\nNo package has a ${task} task in the selection.\n`;
}

/** What a run with no package to launch says, and whether that passes. */
export function emptyRun(task: string, unchanged: boolean, allowEmpty: boolean): Readonly<{ stdout: string; summary: string; code: number }> {
  if (!unchanged) return { stdout: renderEmpty(task), summary: `${renderEmpty(task)}\n`, code: allowEmpty ? 0 : 1 };
  // The job can start on a file whose package has no test task; a warning annotation keeps that green run from reading as tested.
  const notice = "No package this pull request changed has a test task, so macOS ran no tests.";
  return { stdout: `::warning::${notice}\n`, summary: `### ${task} by package\n\n${notice}\n\n`, code: 0 };
}

export function renderHeader(task: string): string {
  return [`### ${task} by package`, "", "| Package | Result | Tests | Pass | Fail | Cancelled | Skipped | Seconds |", "| --- | --- | --- | --- | --- | --- | --- | --- |", ""].join("\n");
}

/** A split package keeps one row of its own with the sums, because the Nightly's second try reads one row per package. */
export function renderRow(result: PackageResult): string {
  const cell = (value: number | undefined): string => (value === undefined ? "" : String(value));
  const counts = result.counts;
  const outcome = result.outcome === "failed" ? `failed (exit ${String(result.exitCode)})` : result.outcome;
  return `| ${result.packageName} | ${outcome} | ${cell(counts?.tests)} | ${cell(counts?.pass)} | ${cell(counts?.fail)} | ${cell(counts?.cancelled)} | ${cell(counts?.skipped)} | ${String(result.seconds)} |\n${(result.parts ?? []).map(renderRow).join("")}`;
}

function succeeded(result: PackageResult): boolean {
  return result.outcome === "passed" || result.outcome === "empty shard";
}

export function renderClosing(results: readonly PackageResult[]): string {
  const passed = results.filter(succeeded).length;
  return `\n${String(passed)} of ${String(results.length)} passed.\n`;
}

/** Runs a package's test files in sequential shards, each with its own ceiling. `files` is every file they must finish. */
type Split = Readonly<{ shards: readonly TestShard[]; files: readonly string[] }>;
export type Launch = Readonly<{ command: string; args: readonly string[]; shell: boolean; cwd?: string; env?: NodeJS.ProcessEnv; split?: Split }>;
export type Ceiling = (expire: () => void) => () => void;

function readLines(accept: (line: string) => void): (chunk: string) => void {
  let partial: string | undefined = "";
  return (chunk) => {
    const lines = chunk.split("\n");
    const remainder = lines.pop()!;
    for (const line of lines) {
      if (partial !== undefined && partial.length + line.length <= OUTPUT_TAIL_CHARACTERS) accept(partial + line);
      partial = "";
    }
    if (partial !== undefined) {
      partial = partial.length + remainder.length <= OUTPUT_TAIL_CHARACTERS ? partial + remainder : undefined;
    }
  };
}

function captureSummaries() {
  const summaries: string[] = [];
  const finishedFiles: string[] = [];
  const read = readLines(line => {
    const plain = line.replaceAll(ANSI_COLOR, "");
    if (NODE_COUNT_LINE.test(plain) || VITEST_TESTS.test(plain)) summaries.push(plain);
    const file = FINISHED_FILE.exec(plain)?.[1];
    if (file !== undefined) finishedFiles.push(file.replaceAll("\\", "/"));
  });
  return { read, finishedFiles, finish: () => { read("\n"); return testSummaries(summaries.join("\n")); } };
}

/** Runs one launch, streaming its output, and kills its whole process tree when the ceiling expires. */
export function runLaunch(launch: Launch, ceiling: Ceiling, onOutput: (chunk: string) => void = (chunk) => process.stdout.write(chunk)): Promise<RunOutput> {
  return new Promise((resolve) => {
    const isWindows = process.platform === "win32";
    const child = spawn(launch.command, [...launch.args], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: launch.shell,
      cwd: launch.cwd,
      env: launch.env,
      detached: !isWindows,
      windowsHide: true,
    });
    let output = "";
    let timedOut = false;
    const capture = (read: (chunk: string) => void) => (chunk: string): void => {
      read(chunk);
      output = (output + chunk).slice(-OUTPUT_TAIL_CHARACTERS);
      onOutput(chunk);
    };
    const stdout = captureSummaries();
    const stderr = captureSummaries();
    child.stdout.setEncoding("utf8").on("data", capture(stdout.read));
    child.stderr.setEncoding("utf8").on("data", capture(stderr.read));
    const cancel = ceiling(() => {
      timedOut = true;
      if (child.pid === undefined) return;
      if (isWindows) {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group already exited between the ceiling firing and the kill.
        }
      }
    });
    let launchError: Error | undefined;
    child.on("error", (error) => { launchError = error; });
    child.on("close", (code) => {
      cancel();
      if (launchError !== undefined) output = `${output}\n${launchError.message}\n`.slice(-OUTPUT_TAIL_CHARACTERS);
      const counts = sumTestCounts([...stdout.finish(), ...stderr.finish()]);
      resolve({ exitCode: launchError === undefined ? code : null, timedOut, output, counts, finishedFiles: stdout.finishedFiles });
    });
  });
}

function timerCeiling(milliseconds: number): Ceiling {
  return (expire) => {
    const timer = setTimeout(expire, milliseconds);
    return () => clearTimeout(timer);
  };
}

/** A shared budget bounds the whole run, so a package cut off by it still gets a row before the step's own timeout. */
type Timing = Readonly<{ budgetMinutes: number } | { ceilingMinutes: number; budgetMinutes?: number | undefined }>;

type ReportOptions = RunOptions & Readonly<{
  ceilingFactory?: (milliseconds: number) => Ceiling;
  launch?: typeof runLaunch;
  write?: (text: string) => void;
  finish?: (text: string) => Promise<void>;
}>;

/** Undefined when tests ran but named no finished file: the reporter's lines are missing, not the files. */
function finishedFilesOf(run: RunOutput, counts: TestCounts | undefined): readonly string[] | undefined {
  const files = run.finishedFiles ?? [];
  return files.length === 0 && counts !== undefined && counts.tests > 0 ? undefined : files;
}

type RunLaunch = (packageName: string, launch: Launch, started: number) => Promise<RunOutput | undefined>;

async function runInParts(packageName: string, launch: Launch, split: Split, run: RunLaunch, options: RunOptions): Promise<RunOutput> {
  const shards = new Map(split.shards.map(shard => [`${packageName} part ${String(shard.index)} of ${String(shard.total)}`, shard]));
  const runs: RunOutput[] = [];
  const parts = await runPackages([...shards.keys()], async (part, started) => {
    const env = { ...(launch.env ?? process.env), CAIRN_TEST_SHARD: formatTestShard(shards.get(part)!) };
    const finished = await run(packageName, { ...launch, env }, started);
    runs.push(finished ?? { exitCode: null, timedOut: false, output: "" });
    return finished;
  }, options);
  const failed = runs.find(part => part.exitCode !== 0);
  const counts = parts.flatMap(part => part.counts !== undefined && part.counts.tests > 0 ? [part.counts] : []);
  return {
    exitCode: failed === undefined ? 0 : failed.exitCode,
    timedOut: runs.some(part => part.timedOut),
    output: "",
    // A sum without one part would pass for the whole package, including in the Nightly's second try.
    counts: counts.length === parts.length ? sumTestCounts(counts) : undefined,
    parts,
    partProblems: shardProblems(split.files, runs.map((part, position) => finishedFilesOf(part, parts[position]?.counts))),
  };
}

export async function reportPackages(launches: ReadonlyMap<string, Launch>, task: string, timing: Timing, options: ReportOptions): Promise<number> {
  const clock = options.clock ?? (() => performance.now());
  const ceilingFactory = options.ceilingFactory ?? timerCeiling;
  const launch = options.launch ?? runLaunch;
  const write = options.write ?? ((text: string) => { process.stdout.write(text); });
  const ceiling = "ceilingMinutes" in timing ? timing.ceilingMinutes * 60_000 : undefined;
  const budgetMinutes = timing.budgetMinutes;
  const deadline = budgetMinutes === undefined ? undefined : clock() + budgetMinutes * 60_000;
  const budgetLabel = `shared ${String(budgetMinutes)}-minute budget`;
  const runOnce: RunLaunch = async (packageName, packageLaunch, started) => {
    const left = deadline === undefined ? undefined : deadline - started;
    if (left !== undefined && left <= 0) {
      write(`${packageName} ${task}: not started (${budgetLabel} expired)\n`);
      return undefined;
    }
    const budgetBinds = left !== undefined && (ceiling === undefined || left < ceiling);
    write(`::group::${packageName} ${task}\n`);
    const run = await launch(packageLaunch, ceilingFactory(budgetBinds ? left : ceiling!), write);
    const timeout = budgetBinds ? `timed out at the ${budgetLabel}` : `timed out after ${String(ceiling! / 60_000)} minutes`;
    const status = run.timedOut ? timeout : `exit ${String(run.exitCode)}`;
    write(`::endgroup::\n${packageName} ${task}: ${status}\n`);
    return run;
  };
  const runPackage: RunPackage = async (packageName, started) => {
    const { split, ...packageLaunch } = launches.get(packageName)!;
    if (split === undefined) return runOnce(packageName, packageLaunch, started);
    const run = await runInParts(packageName, packageLaunch, split, runOnce, { requireTests: options.requireTests, clock });
    write((run.partProblems ?? []).map(problem => `${packageName} parts: ${problem}\n`).join(""));
    return run;
  };
  const results = await runPackages([...launches.keys()], runPackage, { ...options, clock });
  write(`\n${renderHeader(task)}${results.map(renderRow).join("")}${renderClosing(results)}`);
  if (options.finish) await options.finish(renderClosing(results));
  return results.every(succeeded) ? 0 : 1;
}

type Arguments = Readonly<
  { touchedNightlyOnly: true; budgetMinutes: number }
  | { touchedNightlyOnly: false; ceilingMinutes: number; budgetMinutes: number | undefined; task: string; selection: string; excluded: ReadonlySet<string>; only: ReadonlySet<string>; allowEmpty: boolean }
>;

function assertOneFilter(only: ReadonlySet<string>, excluded: ReadonlySet<string>): void {
  if (only.size > 0 && excluded.size > 0) throw new Error("usage: --only and --exclude cannot be combined");
}

export function parseArguments(argv: readonly string[]): Arguments {
  let task: string | undefined;
  let selection: string | undefined;
  let ceilingMinutes: number | undefined;
  let budgetMinutes: number | undefined;
  let allowEmpty = false;
  let touchedNightlyOnly = false;
  const excluded = new Set<string>();
  const only = new Set<string>();
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index];
    switch (flag) {
      case "--allow-empty":
        allowEmpty = true;
        index += 1;
        continue;
      case "--touched-nightly-only":
        touchedNightlyOnly = true;
        index += 1;
        continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${String(flag)} needs a value`);
    if (flag === "--task") task = value;
    else if (flag === "--selection") selection = value;
    else if (flag === "--ceiling-minutes" && /^[1-9]\d*$/u.test(value)) ceilingMinutes = Number(value);
    else if (flag === "--budget-minutes" && /^[1-9]\d*$/u.test(value) && Number(value) * 60_000 <= 2_147_483_647) budgetMinutes = Number(value);
    else if (flag === "--exclude") excluded.add(value);
    else if (flag === "--only") only.add(value);
    else throw new Error(`unknown or malformed argument ${String(flag)} ${value}`);
    index += 2;
  }
  if (touchedNightlyOnly) {
    if (budgetMinutes === undefined || ceilingMinutes !== undefined || task !== undefined || selection !== undefined || allowEmpty || excluded.size > 0 || only.size > 0) {
      throw new Error("usage: --touched-nightly-only --budget-minutes <positive integer>");
    }
    return { touchedNightlyOnly, budgetMinutes };
  }
  if (task === undefined || selection === undefined || ceilingMinutes === undefined) {
    throw new Error("--task, --selection and --ceiling-minutes are required");
  }
  assertOneFilter(only, excluded);
  return { touchedNightlyOnly, task, selection, ceilingMinutes, budgetMinutes, excluded, only, allowEmpty };
}

/** Every file the package's own test script names, read from disk rather than from the shards checked against it. */
export function packageTestFiles(packageName: string, root = process.cwd()): string[] {
  const directory = readPackages(root).find(entry => entry.name === packageName)?.directory;
  if (directory === undefined) throw new Error(`${packageName} is not a workspace package`);
  const manifest = JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  const patterns = (manifest.scripts?.["test:direct"] ?? "").split(" ").filter(word => word.endsWith(".test.mts"));
  const files = globSync(patterns, { cwd: join(root, directory) }).map(file => file.replaceAll("\\", "/"));
  if (files.length === 0) throw new Error(`the test:direct script of ${packageName} names no test file, so its parts cannot be checked`);
  return files;
}

function splitFor(packageName: string, task: string): { split?: Split } {
  const shards = macosNightlyShards(packageName, task, process.env);
  return shards.length === 0 ? {} : { split: { shards, files: packageTestFiles(packageName) } };
}

async function packageLaunches(parsed: Arguments): Promise<{ launches: Map<string, Launch>; unchanged: boolean }> {
  if (parsed.touchedNightlyOnly) {
    const launches = touchedNightlyPackageLaunches(process.env.CAIRN_TOUCHED_NIGHTLY_TESTS);
    if (launches.size === 0) throw new Error("No touched nightly-only test files selected");
    return { unchanged: false, launches: new Map([...launches].map(([name, launch]) => [name, {
      ...launch, env: { ...launch.env, CAIRN_TEST_FILE_PROGRESS_SCOPE: TOUCHED_NIGHTLY_PROGRESS_SCOPE },
    }])) };
  }
  const selected = packagesFromSelection(await readFile(parsed.selection, "utf8"), parsed.task, parsed.excluded, parsed.only);
  const packages = macosTestPackages(selected, parsed.task, process.env);
  return { unchanged: selected.length > 0 && packages.length === 0, launches: new Map(packages.map(name => [name, {
    // pnpm is a .cmd shim on Windows, which Node starts only through a shell.
    command: "pnpm", args: ["--filter", name, "run", parsed.task], shell: process.platform === "win32", ...splitFor(name, parsed.task),
  }])) };
}

async function main(): Promise<number> {
  let parsed: Arguments;
  let launches: Map<string, Launch>;
  let unchanged: boolean;
  try {
    parsed = parseArguments(process.argv.slice(2));
    ({ launches, unchanged } = await packageLaunches(parsed));
  } catch (error) {
    process.stderr.write(`package-task-report: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const task = parsed.touchedNightlyOnly ? "Touched nightly-only tests" : parsed.task;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  const summarize = async (text: string): Promise<void> => {
    if (summaryPath !== undefined && summaryPath !== "") await appendFile(summaryPath, text);
  };
  if (launches.size === 0) {
    const empty = emptyRun(task, unchanged, !parsed.touchedNightlyOnly && parsed.allowEmpty);
    process.stdout.write(empty.stdout);
    await summarize(empty.summary);
    return empty.code;
  }
  await summarize(renderHeader(task));
  return reportPackages(launches, task, parsed, {
    requireTests: parsed.touchedNightlyOnly || task === "test",
    onResult: (result) => summarize(renderRow(result)),
    finish: (closing) => summarize(`${closing}\n`),
  });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { process.exitCode = await main(); } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("package-task-report.mts", started, Number(process.exitCode), process.env);
}
