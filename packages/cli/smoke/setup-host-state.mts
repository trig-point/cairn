#!/usr/bin/env node
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { execFileSync } from "node:child_process";
import { emitHelperRun } from "../src/command-telemetry.ts";

const started = process.hrtime.bigint();
let exitCode = 1;
async function inventory(path: string): Promise<unknown> {
  let metadata;
  try { metadata = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, absent: true }; throw error; }
  return { path, mode: metadata.mode, uid: metadata.uid, gid: metadata.gid, size: metadata.size, modified: metadata.mtimeMs,
    ...(metadata.isSymbolicLink() ? { target: await readlink(path) } : {}),
    ...(metadata.isDirectory() ? { children: await Promise.all((await readdir(path)).sort().map((name) => inventory(join(path, name)))) } : {}) };
}
try {
  if (process.platform !== "darwin") throw new Error("Run the state record on the M1.");
  const home = homedir();
  const agentsDirectory = join(home, "Library", "LaunchAgents");
  let agents: string[];
  try { agents = await readdir(agentsDirectory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; agents = []; }
  const related = /cairn|herdr|cloudflared/i;
  const services = execFileSync("launchctl", ["list"], { encoding: "utf8" }).split("\n").filter((line) => related.test(line)).sort();
  const ports = execFileSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-FpcLn"], { encoding: "utf8" }).trim().split("\n");
  const paths = [".config/cairn", ".local/state/cairn", "cairn", ".local/bin", ".local/share/cairn/tools", ".local/share/herdr", ".local/share/cloudflared", ".nvm"];
  const programs = execFileSync("/bin/zsh", ["-lc", "command -v node pnpm herdr cloudflared claude codex"], { encoding: "utf8" }).trim().split("\n");
  if (programs.length !== 6 || !programs.every(isAbsolute)) throw new Error("Cannot resolve the per-user tools.");
  const toolDirectories = [...new Set(await Promise.all(programs.map(async (program) => dirname(await realpath(program)))))].sort();
  const record = { home, services, agents: await Promise.all(agents.filter((name) => related.test(name)).sort().map((name) => inventory(join(agentsDirectory, name)))),
    paths: await Promise.all(paths.map((path) => inventory(join(home, path)))), tools: await Promise.all(toolDirectories.map(inventory)), ports };
  process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
  exitCode = 0;
} finally {
  await emitHelperRun("smoke/setup-host-state.mts", started, exitCode, process.env);
}
