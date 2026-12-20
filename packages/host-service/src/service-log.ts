import { basename } from "node:path";
import type { ServiceSpec } from "./service.ts";

export const SERVICE_LOG_BYTES = 10 * 1024 * 1024;
export const SERVICE_LOG_ARCHIVES = 3;
const RUNNER_ARGUMENT = "cairn-service-log";

// The inline runner keeps jobs for pinned tools independent of the Cairn release directory.
const runner = `
import { spawn } from "node:child_process";
import { appendFileSync, renameSync, rmSync, statSync } from "node:fs";
import { constants } from "node:os";

const [limit, count, logPath, errorPath, program, ...args] = process.argv.slice(2);
const maxBytes = Number(limit);
const archives = Number(count);

function logWriter(path) {
  let initialized = false;
  let warned = false;
  const numbered = (index) => index === 0 ? path : path + "." + index;
  function initialize() {
    for (let index = 0; index <= archives; index += 1) {
      const file = numbered(index);
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) rmSync(file, { force: true });
    }
    initialized = true;
  }
  function write(chunk) {
    try {
      if (!initialized) initialize();
      if (chunk === undefined) return;
      const bytes = chunk.subarray(-maxBytes);
      const active = statSync(path, { throwIfNoEntry: false });
      if (active !== undefined && active.size + bytes.length > maxBytes) {
        rmSync(numbered(archives), { force: true });
        for (let index = archives - 1; index >= 0; index -= 1) {
          const from = numbered(index);
          if (statSync(from, { throwIfNoEntry: false }) !== undefined) renameSync(from, numbered(index + 1));
        }
      }
      appendFileSync(path, bytes, { mode: 0o600 });
      warned = false;
    } catch (error) {
      if (!warned) process.stderr.write("Cairn service log unavailable: " + path + ": " + error.message + "\\n");
      warned = true;
    }
  }
  write();
  return write;
}

const stdout = logWriter(logPath);
const stderr = errorPath === "" ? stdout : logWriter(errorPath);
const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.on("data", stdout);
child.stderr.on("data", stderr);
child.on("error", (error) => {
  stderr(Buffer.from("Cairn service could not start: " + error.message + "\\n"));
});
child.on("exit", () => {
  setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 1000).unref();
});
const forwardedSignals = ["SIGTERM", "SIGINT", "SIGHUP"];
for (const signal of forwardedSignals) process.on(signal, () => child.kill(signal));
child.on("close", (code, signal) => {
  process.exitCode = code ?? (signal === null ? 1 : 128 + constants.signals[signal]);
  if (forwardedSignals.includes(signal)) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  }
});
`.split("\n").map((line) => line.trim()).join(" ").trim();

export function serviceLogCommand(node: string, path: string, args: readonly string[], errorPath = ""): readonly string[] {
  return [node, "--input-type=module", "--eval", runner, "--", RUNNER_ARGUMENT, String(SERVICE_LOG_BYTES), String(SERVICE_LOG_ARCHIVES), path, errorPath, ...args];
}

export function serviceCommand(spec: ServiceSpec): readonly string[] {
  const args = [spec.program, ...spec.arguments];
  if (spec.logPath === undefined) return args;
  const node = spec.logNode ?? (basename(spec.program) === "node" ? spec.program : process.execPath);
  return serviceLogCommand(node, spec.logPath, args);
}

export function serviceProgramArguments(words: readonly string[] | undefined): readonly string[] | undefined {
  if (words?.[1] === "--input-type=module" && words[2] === "--eval" && words[4] === "--" && words[5] === RUNNER_ARGUMENT) {
    return words[3] === runner && words.length > 10 ? words.slice(10) : undefined;
  }
  return words;
}
