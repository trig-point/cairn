// DIAGNOSTIC ONLY (CAI-6379): logs how long every child start and file copy takes; removed before the fix.
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const logPath = process.env.DIAG_6379_LOG;
const write = (kind: string, started: number, command: unknown, args: unknown): void => {
  if (logPath === undefined) return;
  const list = Array.isArray(args) ? args.map(String).join(" ") : "";
  try { appendFileSync(logPath, `${String(Math.round(performance.now() - started)).padStart(6)} ms ${kind} pid=${String(process.pid)} ${basename(String(command))} ${list.slice(0, 140)}\n`); } catch { /* diagnostic only */ }
};
const watch = (kind: string, child: { once: (event: string, listener: () => void) => unknown } | undefined, started: number, command: unknown, args: unknown): void => {
  let done = false;
  const finish = (): void => { if (!done) { done = true; write(kind, started, command, args); } };
  child?.once("exit", finish);
  child?.once("error", finish);
};
for (const name of ["spawn", "execFile"] as const) {
  const original = childProcess[name];
  const wrapped = function (this: unknown, ...input: unknown[]) {
    const started = performance.now();
    const child = original.apply(this, input);
    watch(name, child, started, input[0], Array.isArray(input[1]) ? input[1] : []);
    return child;
  };
  const custom = (original as Record<symbol, unknown>)[promisify.custom];
  if (typeof custom === "function") {
    (wrapped as unknown as Record<symbol, unknown>)[promisify.custom] = (...input: unknown[]) => {
      const started = performance.now();
      const promise = (custom as (...values: unknown[]) => Promise<unknown>)(...input);
      const finish = (): void => write(`${name}(promise)`, started, input[0], Array.isArray(input[1]) ? input[1] : []);
      promise.then(finish, finish);
      return promise;
    };
  }
  childProcess[name] = wrapped;
}
for (const name of ["spawnSync", "execFileSync"] as const) {
  const original = childProcess[name];
  childProcess[name] = function (this: unknown, ...input: unknown[]) {
    const started = performance.now();
    try { return original.apply(this, input); } finally { write(name, started, input[0], Array.isArray(input[1]) ? input[1] : []); }
  };
}
const originalCopy = fsPromises.copyFile;
fsPromises.copyFile = async (...input: unknown[]) => {
  const started = performance.now();
  try { return await originalCopy(...input); } finally { write("copyFile", started, input[0], [String(input[1])]); }
};
const originalCopySync = fs.copyFileSync;
fs.copyFileSync = (...input: unknown[]) => {
  const started = performance.now();
  try { return originalCopySync(...input); } finally { write("copyFileSync", started, input[0], [String(input[1])]); }
};
syncBuiltinESMExports();
