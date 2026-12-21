// DIAGNOSTIC ONLY (CAI-6382): logs each PowerShell start with its test file and whether PSModuleAnalysisCachePath reached it.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const testFile = basename(process.argv[1] ?? "unknown");
const isPowerShell = (command: unknown): boolean => /^(powershell|pwsh)(\.exe)?$/iu.test(basename(String(command)));
const cacheState = (input: unknown[]): string => {
  const options = (Array.isArray(input[1]) ? input[2] : input[1]) as { env?: NodeJS.ProcessEnv } | undefined;
  if (options?.env === undefined) return process.env.PSModuleAnalysisCachePath ? "inherited-with" : "inherited-without";
  return options.env.PSModuleAnalysisCachePath ? "env-with" : "env-without";
};
const report = (started: number, input: unknown[], state: string): void => {
  const args = Array.isArray(input[1]) ? input[1].map(String).join(" ") : "";
  process.stderr.write(`DIAG82 ps ${String(Math.round(performance.now() - started))} ms ${state} file=${testFile} ${args.slice(0, 120)}\n`);
};
for (const name of ["spawn", "execFile"] as const) {
  const original = childProcess[name];
  const wrapped = function (this: unknown, ...input: unknown[]) {
    if (!isPowerShell(input[0])) return original.apply(this, input);
    const started = performance.now();
    const state = cacheState(input);
    const child = original.apply(this, input);
    let done = false;
    const finish = (): void => { if (!done) { done = true; report(started, input, state); } };
    child?.once?.("exit", finish);
    child?.once?.("error", finish);
    return child;
  };
  const custom = (original as Record<symbol, unknown>)[promisify.custom];
  if (typeof custom === "function") (wrapped as unknown as Record<symbol, unknown>)[promisify.custom] = custom;
  childProcess[name] = wrapped;
}
for (const name of ["spawnSync", "execFileSync"] as const) {
  const original = childProcess[name];
  childProcess[name] = function (this: unknown, ...input: unknown[]) {
    if (!isPowerShell(input[0])) return original.apply(this, input);
    const started = performance.now();
    const state = cacheState(input);
    try { return original.apply(this, input); } finally { report(started, input, state); }
  };
}
syncBuiltinESMExports();
