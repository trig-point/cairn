import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";

function findBash(): string {
  if (process.platform !== "win32") return "bash";
  const gitExecPath = execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }).trim();
  const executable = resolve(gitExecPath, "../../..", "usr/bin/bash.exe");
  assert.ok(existsSync(executable), `Git Bash was not found at ${executable}`);
  return executable;
}

// Git Bash shares the native Node and fixture environment; the WSL launcher does not.
export const bashExecutable = findBash();

/** Keeps fixture commands ahead of Git's tools while providing Bash's POSIX utilities. */
export function bashEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return environment;
  const path = environment.PATH ?? environment.Path;
  assert.ok(path, "the Bash fixture needs a native PATH");
  return { ...environment, PATH: [path, dirname(bashExecutable), resolve(dirname(bashExecutable), "../../mingw64/bin")].join(delimiter) };
}
