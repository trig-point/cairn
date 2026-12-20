import { exec, execFile, execFileSync as run, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const inherited: NodeJS.ProcessEnv = {};
const hidden = { windowsHide: true } as const;

spawn("node", ["--version"], { stdio: "ignore", windowsHide: true });
run("node", ["--version"], { encoding: "utf8", windowsHide: true });
execFile("node", ["--version"], { ...inherited, windowsHide: true }, () => undefined);
void promisify(execFile)("node", ["--version"], { timeout: 1000, windowsHide: true });
spawnSync("node", ["--version"], hidden);
exec("node --version", { windowsHide: true }, () => undefined);
