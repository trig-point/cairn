#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "./main-module.mts";

export type SourceListTest = Readonly<{ file: string; runner: "node" | "vitest" }>;

/**
 * Source-only list tests that need no build and run once in CI's route job.
 * Package and quick runners exclude these in PR CI so they never run twice, while local and nightly runs keep them.
 */
export const SOURCE_LIST_TESTS: readonly SourceListTest[] = [
  { file: "packages/cli/test/browser-opener-choke-point.test.mts", runner: "node" },
  { file: "packages/corpus-core/src/corpus-mutator-inventory.test.ts", runner: "vitest" },
  { file: "packages/corpus-core/src/inbox/inbox-browser-safe.test.ts", runner: "vitest" },
  { file: "packages/sidecar/test/input-send-census.test.mts", runner: "node" },
];

export const SOURCE_LIST_TEST_FILES: ReadonlySet<string> = new Set(SOURCE_LIST_TESTS.map(({ file }) => file));
export const SOURCE_LIST_CHECK_COMMAND = "pnpm check:source-lists";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const vitestEntry = resolve(repositoryRoot, "packages/corpus-core/node_modules/vitest/vitest.mjs");

/** Leaves out source-list tests in PR CI, where route has already run them; local and nightly runs keep them. */
export function excludeSourceListTests(files: readonly string[], selection: string | undefined): string[] {
  if (selection !== "pr") return [...files];
  return files.filter((file) => !SOURCE_LIST_TEST_FILES.has(file));
}

export function readTestTimeout(source = readFileSync(new URL("../ci/targets.json", import.meta.url), "utf8"), key: "testTimeoutMs" | "hangCeilingMs" = "testTimeoutMs"): number {
  const timeout: unknown = (JSON.parse(source) as Record<string, unknown>)[key];
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0) throw new Error(`ci/targets.json needs a positive ${key}`);
  if (key === "hangCeilingMs" && timeout >= readTestTimeout(source)) throw new Error("hangCeilingMs must be below testTimeoutMs");
  return timeout;
}

function runCommand(command: string, args: readonly string[]): number {
  const result = spawnSync(command, args, { cwd: repositoryRoot, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Source list tests terminated by ${result.signal}`);
  return result.status ?? 1;
}

export function runSourceListTests(tests: readonly SourceListTest[] = SOURCE_LIST_TESTS): number {
  for (const { file } of tests) {
    if (!existsSync(resolve(repositoryRoot, file))) throw new Error(`Missing source list test: ${file}`);
  }
  const timeout = readTestTimeout();
  const nodeFiles = tests.filter(({ runner }) => runner === "node").map(({ file }) => file);
  const vitestFiles = tests.filter(({ runner }) => runner === "vitest").map(({ file }) => file);
  let exitCode = 0;
  if (nodeFiles.length > 0) {
    const status = runCommand(process.execPath, ["--test", `--test-timeout=${timeout}`, ...nodeFiles]);
    if (status !== 0) exitCode = status;
  }
  if (vitestFiles.length > 0) {
    // Run from the repository root so corpus-core's vitest.setup.ts (which imports built workspace packages) is not loaded.
    const status = runCommand(process.execPath, [vitestEntry, "run", "--environment", "node", `--testTimeout=${timeout}`, ...vitestFiles]);
    if (status !== 0) exitCode = status;
  }
  return exitCode;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    process.exitCode = runSourceListTests();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
  await emitHelperRun("source-list-tests.mts", started, Number(process.exitCode ?? 0), process.env);
}
