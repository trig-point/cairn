#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { readNightlyEntries, repositoryRoot, selectTestFiles } from "./ci-nightly-selection.mts";
import { emptyShardLine, formatTestShard, readTestShard, selectShardFiles } from "./ci-test-shard.mts";
import { excludeSourceListTests } from "./source-list-tests.mts";
import { NOT_MEASURED_SUFFIX, recordEmptyShard, TEST_FILE_PLAN_VARIABLE, TEST_VERDICT_FILE_VARIABLE, writeTestFilePlan } from "./test-file-progress.mts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "./main-module.mts";
import { withTestReport } from "./test-file-junit.mts";
import { GUARD_FAILURE_VARIABLE, guardFailureSign, removeRunDirectory } from "../test-support/test-run-temp.mts";

export function readTestTimeout(source = readFileSync(new URL("../ci/targets.json", import.meta.url), "utf8"), key: "testTimeoutMs" | "hangCeilingMs" = "testTimeoutMs"): number {
  const timeout: unknown = (JSON.parse(source) as Record<string, unknown>)[key];
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0) throw new Error(`ci/targets.json needs a positive ${key}`);
  if (key === "hangCeilingMs" && timeout >= readTestTimeout(source)) throw new Error("hangCeilingMs must be below testTimeoutMs");
  return timeout;
}

/** At most `cap`, and never above Node's and Vitest's own default of one less than the CPU count, so a cap cannot raise concurrency on a small machine. */
export function defaultTestConcurrency(cap = 4, parallelism = availableParallelism()): number {
  return Math.max(1, Math.min(cap, parallelism - 1));
}

/**
 * How many package test tasks CI runs at once and how many files each takes, keeping their product at the CPU count.
 * Otherwise, CPU-bound files near the per-file limit share each core with a dozen others and time out on a slow runner (CAI-6334).
 * A lone package keeps the per-package default, since no other task shares the runner.
 * When CAIRN_TEST_CONCURRENCY is set, its files-per-package count is kept and the package count adjusts around it.
 */
export function ciTestBudget(parallelism = availableParallelism(), environment: NodeJS.ProcessEnv = process.env, packageCount = Infinity): { packages: number; filesPerPackage: number } {
  const usual = defaultTestConcurrency(undefined, parallelism);
  const shared = packageCount <= 1 ? usual : Math.min(usual, Math.max(1, Math.floor(parallelism / 2)));
  const filesPerPackage = readTestConcurrency(environment, ["CAIRN_TEST_CONCURRENCY"], shared);
  return { packages: Math.max(1, Math.min(packageCount, Math.floor(parallelism / filesPerPackage))), filesPerPackage };
}

/** The first set variable wins; a malformed value refuses rather than running uncapped. */
export function readTestConcurrency(environment: NodeJS.ProcessEnv = process.env, variables = ["CAIRN_TEST_CONCURRENCY"], fallback = defaultTestConcurrency()): number {
  for (const variable of variables) {
    const value = environment[variable];
    if (value === undefined || value === "") continue;
    if (!/^[1-9]\d*$/u.test(value)) throw new Error(`${variable} must be a positive integer, got "${value}"`);
    return Number(value);
  }
  return fallback;
}

/** A caller's own --test-concurrency wins, so journeys and nightly keep their 1. */
export function withTestConcurrency(options: string[], concurrency: number): string[] {
  const explicit = options.some((option) => option === "--test-concurrency" || option.startsWith("--test-concurrency="));
  return explicit ? options : [...options, `--test-concurrency=${concurrency}`];
}

export function packageTestOptions(options: string[], timeout = readTestTimeout(), concurrency = readTestConcurrency()): string[] {
  return withTestConcurrency([...options, `--test-timeout=${timeout}`], concurrency);
}

/** Vitest coverage for one suite, enabled only when CI sets CAIRN_COVERAGE_DIR; scripts/coverage-reports.mts checks the file. */
export function vitestCoverage(suite: string, roots = ["src"], directory = process.env.CAIRN_COVERAGE_DIR) {
  if (!directory) return { enabled: false };
  const reporter: ["lcovonly", { file: string }] = ["lcovonly", { file: `vitest-${suite}.lcov` }];
  // Vitest excludes only the running suite's own test files, so another suite's tests would count as source.
  return { enabled: true, provider: "v8" as const, include: roots.map((root) => `${root}/**/*.{ts,mts,cts,tsx,js,mjs,cjs}`), exclude: ["**/*.test.*"],
    reporter: [reporter], reportsDirectory: join(directory, relative(repositoryRoot, process.cwd()), `vitest-${suite}`) };
}

/**
 * A Vitest suite's `include` for this CI shard, split the same way as node:test files; unsharded runs keep the patterns
 * unless PR CI leaves out source-list tests that already ran in route.
 * Patterns that match no file are passed through, so Vitest still fails a suite that is empty.
 */
export function vitestShard(include: string[], environment: NodeJS.ProcessEnv = process.env, directory = process.cwd()): { include: string[]; passWithNoTests?: boolean } {
  const shard = readTestShard(environment);
  const prSelection = environment.CAIRN_TEST_SELECTION === "pr";
  if (shard === undefined && !prSelection) return { include };
  const files = globSync(include, { cwd: directory }).map((file) => file.replaceAll("\\", "/"));
  if (files.length === 0) return { include };
  const repoFiles = files.map((file) => relative(repositoryRoot, resolve(directory, file)).replaceAll("\\", "/"));
  const kept = new Set(excludeSourceListTests(repoFiles, environment.CAIRN_TEST_SELECTION));
  const filtered = files.filter((_file, index) => kept.has(repoFiles[index]!));
  if (shard === undefined) {
    if (filtered.length === files.length) return { include };
    return filtered.length > 0 ? { include: filtered } : { include: [], passWithNoTests: true };
  }
  const selected = selectShardFiles(filtered, shard);
  if (selected.length > 0) return { include: selected };
  process.stdout.write(`${emptyShardLine(shard)}\n`);
  return { include: [], passWithNoTests: true };
}

function nodeCoverageReport(directory: string | undefined, name: string): string | undefined {
  if (!directory) return undefined;
  const report = join(directory, relative(repositoryRoot, process.cwd()), name);
  mkdirSync(dirname(report), { recursive: true });
  return report;
}

/** Windows CI keeps test temp files on the workspace drive: on the system drive the SQLite-heavy files ran many times slower (CAI-6437). */
export function testEnvironment(environment: NodeJS.ProcessEnv = process.env, platform = process.platform): NodeJS.ProcessEnv {
  const temporary = environment.RUNNER_TEMP;
  return platform === "win32" && environment.CI && temporary ? { ...environment, TEMP: temporary, TMP: temporary } : environment;
}

/** Why Node could not report coverage: the first V8 coverage file that is not whole JSON, if any. */
function cutOffCoverageFile(directory: string): string | undefined {
  for (const name of readdirSync(directory).filter((entry) => /^coverage-.*\.json$/u.test(entry)).sort()) {
    try { JSON.parse(readFileSync(join(directory, name), "utf8")); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return `the V8 coverage file ${name} was cut off (${error.message})`;
    }
  }
  return undefined;
}

/** A missing or unreadable verdict, or one another runner wrote, is not green. */
export function testsWereGreen(path: string, runner: number): boolean {
  if (!existsSync(path)) return false;
  const verdict = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; green?: unknown };
  return verdict.pid === runner && verdict.green === true;
}

function runBatch(options: string[], files: string[], coverageName: string): number {
  if (files.length === 0) return 0;
  const report = nodeCoverageReport(process.env.CAIRN_COVERAGE_DIR, coverageName);
  const coverage = report === undefined ? [] : ["--experimental-test-coverage", "--test-coverage-include=src/**", "--test-coverage-exclude=**/*.test.*", "--test-reporter=lcov", `--test-reporter-destination=${report}`];
  const paths = files.map((file) => resolve(repositoryRoot, file));
  const environment = testEnvironment();
  const plan = writeTestFilePlan(environment.RUNNER_TEMP, paths);
  const marker = report?.replace(/\.lcov$/u, NOT_MEASURED_SUFFIX);
  if (marker !== undefined) rmSync(marker, { force: true });
  // Node keeps a coverage folder it was given, so a cut-off file is still there to be seen after the run.
  const data = report === undefined ? undefined : mkdtempSync(join(environment.RUNNER_TEMP ?? tmpdir(), "cairn-v8-coverage-"));
  try {
    const verdict = data === undefined ? undefined : join(data, "verdict.json");
    const variables = { ...(plan === undefined ? {} : { [TEST_FILE_PLAN_VARIABLE]: plan }), ...(data === undefined ? {} : { NODE_V8_COVERAGE: data, [TEST_VERDICT_FILE_VARIABLE]: verdict, [GUARD_FAILURE_VARIABLE]: data }) };
    const result = spawnSync(process.execPath, [...withTestReport(packageTestOptions(options)), ...coverage, ...paths], { stdio: "inherit", env: { ...environment, ...variables }, windowsHide: true });
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`Package tests terminated by ${result.signal}`);
    if (result.status === 0 && report !== undefined && !existsSync(report)) throw new Error(`Package tests passed but wrote no lcov file at ${report}`);
    const unreported = report !== undefined && (!existsSync(report) || statSync(report).size === 0);
    if (result.status === 1 && unreported && testsWereGreen(verdict!, result.pid) && !existsSync(guardFailureSign(data!, result.pid))) {
      const reason = cutOffCoverageFile(data!);
      if (reason !== undefined) {
        writeFileSync(marker!, `${reason}\n`);
        rmSync(report, { force: true });
        process.stdout.write(`Coverage not measured: the tests passed, but ${reason}\n`);
        return 0;
      }
    }
    return result.status ?? 1;
  } finally {
    if (data !== undefined) removeRunDirectory(data);
  }
}

/** Runs this package's selected test files, or its shard of them; returns the exit code. */
export function main(arguments_: readonly string[] = process.argv.slice(2), environment: NodeJS.ProcessEnv = process.env): number {
  const firstFile = arguments_.findIndex((argument) => !argument.startsWith("--") && argument.endsWith(".test.mts"));
  if (firstFile < 0) throw new Error("Package test runner requires test file patterns");
  const options = [...arguments_.slice(0, firstFile)];
  const files = globSync(arguments_.slice(firstFile)).sort();
  if (files.length === 0) throw new Error("Package test patterns matched no files");
  const paths = files.map((file) => relative(repositoryRoot, resolve(file)).replaceAll("\\", "/"));
  const nightlySelected = selectTestFiles(paths, readNightlyEntries(), environment.CAIRN_TEST_SELECTION, process.platform, []);
  if (nightlySelected.length === 0) {
    process.stdout.write("All package test files are reserved for nightly.\n");
    return 0;
  }
  const selected = excludeSourceListTests(nightlySelected, environment.CAIRN_TEST_SELECTION);
  if (selected.length === 0) {
    process.stdout.write("All package test files already ran in route.\n");
    return 0;
  }
  const shard = readTestShard(environment);
  const sharded = shard === undefined ? selected : selectShardFiles(selected, shard);
  if (shard !== undefined && sharded.length === 0) {
    process.stdout.write(`${emptyShardLine(shard)}\n`);
    process.stdout.write(recordEmptyShard(environment.RUNNER_TEMP, environment.npm_package_name ?? basename(process.cwd()), formatTestShard(shard)) ?? "");
    return 0;
  }
  return runBatch(options, sharded, "node-test.lcov");
}
if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { process.exitCode = main(); } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("run-package-tests.mts", started, Number(process.exitCode ?? 0), process.env);
}
