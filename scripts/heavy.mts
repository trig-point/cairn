#!/usr/bin/env node
// usage, from a package folder: node <path>/scripts/heavy.mts <name> [arguments]
// Runs the package's `<name>:direct` script, in the machine's line for heavy work when `task-ledger` is installed.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { resolveCommandLaunch } from "../packages/movement/src/command-launch.mts";
import { installedTaskLedger } from "../packages/movement/src/ledger-workload.mts";

const [name, ...argumentsList] = process.argv.slice(2);
if (name === undefined) {
  process.stderr.write("usage: heavy.mts <script name> [arguments]\n");
  process.exit(2);
}

// The package manager that runs this script also runs the inner one.
const manager = process.env.npm_execpath?.trim() || "pnpm";
const inner = [...(/\.[cm]?js$/iu.test(manager) ? [process.execPath, manager] : [manager]), "run", `${name}:direct`, ...argumentsList];

function taskLedger(): string | undefined {
  const found = installedTaskLedger(process.env, process.cwd())
    ?? installedTaskLedger({ PATH: join(homedir(), ".local", "bin"), PATHEXT: process.env.PATHEXT }, process.cwd());
  if (found === undefined) process.stderr.write("heavy: task-ledger not installed; running without a place\n");
  return found;
}

const ledger = process.env.GITHUB_ACTIONS === "true" ? undefined : taskLedger();
let workload = inner;
if (ledger !== undefined) {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { name: string };
  workload = [ledger, "run", "--kind", "heavy", "--label", `${manifest.name}#${name}`, "--", ...inner];
}

const launch = resolveCommandLaunch(workload[0]!, workload.slice(1));
const child = spawn(launch.command, launch.args, { shell: launch.shell, stdio: "inherit", windowsHide: true });
const stay = (): void => undefined;
const forward = (signal: NodeJS.Signals): void => { child.kill(signal); };
process.on("SIGINT", stay).on("SIGTERM", forward).on("SIGHUP", forward);
child.once("error", (error) => {
  process.stderr.write(`heavy: ${error.message}; the command did not start\n`);
  process.exitCode = 75;
});
child.once("close", (status, signal) => {
  process.removeListener("SIGINT", stay).removeListener("SIGTERM", forward).removeListener("SIGHUP", forward);
  // Die of the same signal, so the caller sees what it saw without this script.
  if (signal !== null) process.kill(process.pid, signal);
  process.exitCode ??= status ?? 1;
});
