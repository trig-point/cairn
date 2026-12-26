#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism } from "node:os";
import { isMainModule } from "./main-module.mts";
import { SHARDED_MARKER } from "./ci-test-shard.mts";
import { ciTestBudget } from "./run-package-tests.mts";

/** The legs of build-test-cli and build-test-rest; ci.yml's matrices must list the same two. */
export const REST_PARTS = ["test", "typecheck"] as const;
type Part = (typeof REST_PARTS)[number];
/** How many runners share the test files of each of those two jobs; ci.yml's matrices must match. */
export const REST_TEST_SHARDS = 2;
type TurboRun = { arguments_: string[]; env: Record<string, string> };

/** An unknown part is refused: running nothing would pass the step. */
export function requestedParts(argv: readonly string[]): readonly Part[] {
  const only = argv.find((argument) => argument.startsWith("--only="));
  if (only === undefined) return REST_PARTS;
  const part = REST_PARTS.find((name) => `--only=${name}` === only);
  if (part === undefined) throw new Error(`Unknown part: ${only}`);
  return [part];
}

export function turboRuns(packages: readonly string[], parts: readonly Part[], budget: { packages: number; filesPerPackage: number }): TurboRun[] {
  const filters = packages.map((name) => `--filter=${name}`);
  return parts.map((part) => part === "typecheck"
    ? { arguments_: ["typecheck", ...filters], env: {} }
    : { arguments_: ["test", ...filters, "--filter=!@cairn/web", "--filter=!@cairn/journeys", "--log-order=stream", `--concurrency=${budget.packages}`],
      env: { CAIRN_TEST_CONCURRENCY: String(budget.filesPerPackage) } });
}

export function markShardedRun(environment: NodeJS.ProcessEnv): void {
  const { CAIRN_TEST_SHARD: shard, CAIRN_COVERAGE_DIR: directory } = environment;
  if (!shard || !directory) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, SHARDED_MARKER), `${shard}\n`);
}

function turbo(arguments_: string[], capture = false, env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync("pnpm", ["turbo", "run", ...arguments_], { encoding: "utf8", stdio: capture ? "pipe" : "inherit", maxBuffer: 64 * 1024 * 1024, env, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Turbo failed: ${result.status}, ${result.signal}, ${result.stderr ?? ""}`);
  return result.stdout;
}

function main(): void {
  const selection = JSON.parse(process.env.CI_SELECTION ?? "null") as { mode: string; packages: string[] };
  if (!selection || !Array.isArray(selection.packages) || selection.packages.length === 0 || !selection.packages.every((name) => /^@cairn\/[a-z0-9-]+$/u.test(name))) throw new Error("Invalid package selection");
  if (process.argv.includes("--run")) {
    const parts = requestedParts(process.argv);
    const started = Date.now();
    const cpus = availableParallelism();
    const tested = selection.packages.filter((name) => name !== "@cairn/web" && name !== "@cairn/journeys").length;
    const budget = ciTestBudget(cpus, process.env, tested);
    if (parts.includes("test")) process.stdout.write(`Test budget: ${budget.packages} package ${budget.packages === 1 ? "task" : "tasks"} x ${budget.filesPerPackage} test files on ${cpus} CPUs\n`);
    if (parts.includes("test")) markShardedRun(process.env);
    for (const { arguments_, env } of turboRuns(selection.packages, parts, budget)) turbo(arguments_, false, { ...process.env, ...env });
    if (!parts.includes("test")) return;
    // The Actions API marks this step finished only after the next step starts, so coverage-reports.mts reads this file.
    try {
      if (process.env.RUNNER_TEMP) writeFileSync(join(process.env.RUNNER_TEMP, "test-step-seconds"), String((Date.now() - started) / 1000));
    } catch (error) { process.stderr.write(`Test step time not recorded: ${String(error)}\n`); }
  } else {
    if (!process.env.RUNNER_TEMP || !process.env.GITHUB_OUTPUT) throw new Error("Missing runner output paths");
    const filters = selection.packages.map((name) => `--filter=${name}`);
    writeFileSync(join(process.env.RUNNER_TEMP, "turbo-test-selection.json"), turbo(["test", "typecheck", ...filters, "--dry=json"], true));
    appendFileSync(process.env.GITHUB_OUTPUT, `mode=${selection.mode}\natomic_assets=${selection.packages.includes("@cairn/host-service")}\n`);
  }
}

if (isMainModule(process.argv[1], import.meta.url)) main();
