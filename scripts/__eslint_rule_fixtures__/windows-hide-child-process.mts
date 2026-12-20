import { exec, execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const inherited: NodeJS.ProcessEnv = {};

spawn("node", ["--version"]);
spawnSync("node", ["--version"], { encoding: "utf8" });
execFile("node", ["--version"], { windowsHide: false }, () => undefined);
void promisify(execFile)("node", ["--version"], { timeout: 1000 });
spawn("node", ["--version"], { windowsHide: true, ...inherited });
exec("node --version");
const alias = spawn;
void alias;
void (await import("node:child_process"));
