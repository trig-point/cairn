#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const selection = JSON.parse(process.env.CI_SELECTION ?? "null") as { mode: string; packages: string[] };
if (!selection || !Array.isArray(selection.packages) || selection.packages.length === 0 || !selection.packages.every((name) => /^@cairn\/[a-z0-9-]+$/u.test(name))) throw new Error("Invalid package selection");
const filters = selection.packages.map((name) => `--filter=${name}`);
function run(arguments_: string[], capture = false) {
  const result = spawnSync("pnpm", ["turbo", "run", ...arguments_], { encoding: "utf8", stdio: capture ? "pipe" : "inherit", maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Turbo failed: ${result.status}, ${result.signal}, ${result.stderr ?? ""}`);
  return result.stdout;
}
if (process.argv.includes("--run")) {
  const started = Date.now();
  run(["test", ...filters, "--filter=!@cairn/web", "--filter=!@cairn/journeys", "--log-order=stream"]);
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
