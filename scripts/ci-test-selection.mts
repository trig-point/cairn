#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism } from "node:os";
import { ciTestBudget } from "./run-package-tests.mts";

const selection = JSON.parse(process.env.CI_SELECTION ?? "null") as { mode: string; packages: string[] };
if (!selection || !Array.isArray(selection.packages) || selection.packages.length === 0 || !selection.packages.every((name) => /^@cairn\/[a-z0-9-]+$/u.test(name))) throw new Error("Invalid package selection");
const filters = selection.packages.map((name) => `--filter=${name}`);
function run(arguments_: string[], capture = false, env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync("pnpm", ["turbo", "run", ...arguments_], { encoding: "utf8", stdio: capture ? "pipe" : "inherit", maxBuffer: 64 * 1024 * 1024, env, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Turbo failed: ${result.status}, ${result.signal}, ${result.stderr ?? ""}`);
  return result.stdout;
}
if (process.argv.includes("--run")) {
  const started = Date.now();
  const cpus = availableParallelism();
  const tested = selection.packages.filter((name) => name !== "@cairn/web" && name !== "@cairn/journeys").length;
  const budget = ciTestBudget(cpus, process.env, tested);
  process.stdout.write(`Test budget: ${budget.packages} package ${budget.packages === 1 ? "task" : "tasks"} x ${budget.filesPerPackage} test files on ${cpus} CPUs\n`);
  run(["test", ...filters, "--filter=!@cairn/web", "--filter=!@cairn/journeys", "--log-order=stream", `--concurrency=${budget.packages}`], false,
    { ...process.env, CAIRN_TEST_CONCURRENCY: String(budget.filesPerPackage) });
  run(["typecheck", ...filters]);
  // The Actions API marks this step finished only after the next step starts, so coverage-reports.mts reads this file.
  try {
    if (process.env.RUNNER_TEMP) writeFileSync(join(process.env.RUNNER_TEMP, "test-step-seconds"), String((Date.now() - started) / 1000));
  } catch (error) { process.stderr.write(`Test step time not recorded: ${String(error)}\n`); }
} else {
  if (!process.env.RUNNER_TEMP || !process.env.GITHUB_OUTPUT) throw new Error("Missing runner output paths");
  writeFileSync(join(process.env.RUNNER_TEMP, "turbo-test-selection.json"), run(["test", "typecheck", ...filters, "--dry=json"], true));
  appendFileSync(process.env.GITHUB_OUTPUT, `mode=${selection.mode}\natomic_assets=${selection.packages.includes("@cairn/host-service")}\n`);
}
