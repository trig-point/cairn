#!/usr/bin/env node

import { fork } from "node:child_process";
import { once } from "node:events";
import { writeSync } from "node:fs";

import { DEFAULT_BUDGET_MS, emitEvent, elapsedMilliseconds, monotonicNowNanoseconds, type ComponentRunEvent, type EmitResult } from "../../claude/bin/cairn-emit.mts";
import { createReviewAdapter, STOP_MILLISECONDS, STOP_TIMEOUT } from "./adapter.ts";
import { serviceLoginAlert } from "./login-alert.ts";
import { readAdapterConfig } from "./adapter-config.ts";
import { GATEWAY_UNAVAILABLE, type Clock } from "./request-policy.ts";
import { SERVICE_HOME } from "./yo-credential.ts";

const SERVICE_UID = 501;
const CONFIG_PATH = `${SERVICE_HOME}/.config/cairn/review/adapter.json`;

type ServiceAdapter = Pick<ReturnType<typeof createReviewAdapter>, "start" | "stop">;

const stopClock: Clock = {
  after(milliseconds, run) {
    const timer = setTimeout(run, milliseconds);
    return () => clearTimeout(timer);
  },
};

function tryWrite(fd: number, line: string): boolean {
  try { return writeSync(fd, line) === Buffer.byteLength(line); }
  catch { return false; }
}

function writeStatus(status: string): boolean {
  const line = `review-adapter: ${status}\n`;
  return tryWrite(1, line) || tryWrite(2, line);
}

function emitInChild(event: ComponentRunEvent, signal: AbortSignal): Promise<Pick<EmitResult, "kind">> {
  return new Promise((resolve, reject) => {
    const child = fork(import.meta.filename, ["--emit"], {
      execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"], signal, killSignal: "SIGKILL",
    });
    child.once("message", (kind: EmitResult["kind"]) => resolve({ kind }));
    child.once("error", reject);
    child.once("close", () => resolve({ kind: "dropped" }));
    child.send(event);
  });
}

export async function serve(loadAdapter: () => ServiceAdapter, { clock = stopClock, emit = emitInChild } = {}) {
  const startedAt = monotonicNowNanoseconds();
  const telemetry = new AbortController();
  let adapter: ServiceAdapter;
  let stopping = false;

  function exitAtDeadline(exitCode: number) {
    telemetry.abort();
    writeStatus("telemetry-deadline");
    process.exit(exitCode);
  }

  async function report(status: string, exitCode: number) {
    writeStatus(status);
    const emitted = await (async () => emit({
      eventName: "cairn.component_run", componentKind: "helper", componentName: "service.mts",
      durationMs: elapsedMilliseconds(startedAt), exitCode, body: `Review adapter: ${status}`,
    }, telemetry.signal))().catch(() => ({ kind: "dropped" } as const));
    if (emitted.kind === "dropped") writeStatus("telemetry-failed");
  }

  async function stop() {
    if (stopping) return;
    stopping = true;
    let exitCode: number | undefined;
    const cancel = clock.after(STOP_MILLISECONDS, () => {
      if (exitCode === undefined) writeStatus(STOP_TIMEOUT.message);
      exitAtDeadline(exitCode ?? 1);
    });
    let status = "stopped";
    try {
      await adapter.stop();
      exitCode = 0;
    } catch (error) {
      status = error === STOP_TIMEOUT ? STOP_TIMEOUT.message : "adapter-stop-failed";
      exitCode = 1;
    }
    await report(status, exitCode);
    cancel();
    process.exit(exitCode);
  }

  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    adapter = loadAdapter();
    await adapter.start();
  } catch (error) {
    if (stopping) return;
    stopping = true;
    const unavailable = error === GATEWAY_UNAVAILABLE;
    const exitCode = unavailable ? 69 : 1;
    const cancel = clock.after(DEFAULT_BUDGET_MS, () => exitAtDeadline(exitCode));
    await report(unavailable ? GATEWAY_UNAVAILABLE.message : "startup-failed", exitCode);
    cancel();
    process.exit(exitCode);
  }
  if (!stopping) writeStatus("listening");
}

if (import.meta.main && process.argv[2] === "--emit" && process.send) {
  const [event] = await once(process, "message");
  const result = await emitEvent(event).catch(() => ({ kind: "dropped" } as const));
  process.send(result.kind);
  process.disconnect?.();
} else if (import.meta.main) {
  await serve(() => {
    if (process.platform !== "darwin" || process.getuid?.() !== SERVICE_UID) throw new Error("invalid service identity");
    return createReviewAdapter(readAdapterConfig(CONFIG_PATH, SERVICE_UID), {
      loginAlert: serviceLoginAlert({ cliPath: `${SERVICE_HOME}/.local/bin/cairn` }),
    });
  });
}
