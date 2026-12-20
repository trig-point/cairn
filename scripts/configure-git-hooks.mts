#!/usr/bin/env node
import { constants, accessSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

function runGit(argumentsList: string[]): string {
  const gitRun = spawnSync("git", argumentsList, { encoding: "utf8", windowsHide: true });
  if (gitRun.error) {
    throw gitRun.error;
  }
  if (gitRun.status !== 0) {
    throw new Error(`git ${argumentsList.join(" ")} failed: ${gitRun.stderr.trim()}`);
  }
  return gitRun.stdout.trim();
}

try {
  const repositoryRoot = runGit(["rev-parse", "--show-toplevel"]);
  accessSync(resolve(repositoryRoot, ".githooks/pre-push"), constants.X_OK);
  runGit(["config", "--local", "core.hooksPath", ".githooks"]);
  const configuredPath = runGit(["config", "--local", "--get", "core.hooksPath"]);
  if (configuredPath !== ".githooks") {
    throw new Error(`core.hooksPath read back as ${configuredPath}`);
  }
  process.stdout.write("Configured core.hooksPath=.githooks\n");
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
