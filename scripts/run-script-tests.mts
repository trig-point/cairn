#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readNightlyEntries, selectTestFiles } from "./ci-nightly-selection.mts";
import { readTestConcurrency, readTestTimeout, withTestConcurrency } from "./run-package-tests.mts";
import { TEST_REPORT_OPTIONS } from "./test-file-junit.mts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = dirname(scriptsDirectory);
const scriptTestFilePattern = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

type ScriptTestDiscovery = {
  testFilePaths: string[];
  unsupportedTestFilePaths: string[];
};

function discoverScriptTests(directory: string): ScriptTestDiscovery {
  const testFilePaths: string[] = [];
  const unsupportedTestFilePaths: string[] = [];

  function visit(currentDirectory: string): void {
    const directoryEntries = readdirSync(currentDirectory, { withFileTypes: true });
    for (const directoryEntry of directoryEntries) {
      const entryPath = join(currentDirectory, directoryEntry.name);
      if (directoryEntry.isDirectory()) {
        visit(entryPath);
        continue;
      }
      if (!directoryEntry.isFile() || !scriptTestFilePattern.test(directoryEntry.name)) {
        continue;
      }

      const relativePath = relative(directory, entryPath);
      if (directoryEntry.name.endsWith(".test.mts")) {
        testFilePaths.push(entryPath);
      } else {
        unsupportedTestFilePaths.push(relativePath);
      }
    }
  }

  visit(directory);
  return {
    testFilePaths: testFilePaths.sort(),
    unsupportedTestFilePaths: unsupportedTestFilePaths.sort(),
  };
}

function main(): void {
  const scriptTestDiscovery = discoverScriptTests(scriptsDirectory);
  if (scriptTestDiscovery.unsupportedTestFilePaths.length > 0) {
    throw new Error(
      `script tests must use the .test.mts suffix: ${scriptTestDiscovery.unsupportedTestFilePaths.join(
        ", ",
      )}`,
    );
  }

  const testFilePaths = selectTestFiles(scriptTestDiscovery.testFilePaths.map((file) => relative(repositoryRoot, file).replaceAll("\\", "/")), readNightlyEntries(), process.env.CAIRN_TEST_SELECTION);
  if (testFilePaths.length === 0) {
    throw new Error("script test runner found no scripts/**/*.test.mts files");
  }

  const testRun = spawnSync(process.execPath, [...withTestConcurrency(["--import", pathToFileURL(join(scriptsDirectory, "test-process-guard.mts")).href, "--test", `--test-timeout=${readTestTimeout()}`], readTestConcurrency()), "--test-reporter=spec", "--test-reporter-destination=stdout", `--test-reporter=${pathToFileURL(join(scriptsDirectory, "test-file-progress.mts")).href}`, "--test-reporter-destination=stdout", ...TEST_REPORT_OPTIONS, ...testFilePaths], {
    cwd: repositoryRoot,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  if (testRun.error) {
    throw testRun.error;
  }
  if (testRun.signal !== null) {
    throw new Error(`script tests terminated by signal ${testRun.signal}`);
  }
  if (testRun.status !== 0) {
    process.exitCode = testRun.status ?? 1;
  }
}

const started = process.hrtime.bigint();
try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
await emitHelperRun("run-script-tests.mts", started, Number(process.exitCode ?? 0), process.env);
