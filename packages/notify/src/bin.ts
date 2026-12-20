#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "@cairn/contract/config";
import { createNotificationLog } from "./log.ts";
import { STANDALONE_FAILURES, checkStandalonePlacement, readStandaloneNotificationConfig, startStandaloneNotificationWorker } from "./standalone.ts";
import { localNotificationConfig, startNotificationWorker } from "./worker.ts";

function argumentAfter(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const startupPath = argumentAfter("--startup-log");
  const startupLog = startupPath === undefined ? undefined : createNotificationLog(startupPath);
  let close: (() => Promise<void>) | undefined;
  let stopping = false;
  const shutdown = (): void => {
    stopping = true;
    void close?.().catch(() => { process.exitCode = 1; });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    if (startupPath !== undefined) mkdirSync(dirname(startupPath), { recursive: true, mode: 0o700 });
    const onFailure = (): void => { process.exitCode = 1; };
    let worker: Awaited<ReturnType<typeof startNotificationWorker>>;
    if (process.argv.includes("--standalone-config")) {
      const settings = readStandaloneNotificationConfig(argumentAfter("--standalone-config"));
      checkStandalonePlacement(settings, argumentAfter("--state-root"));
      worker = await startStandaloneNotificationWorker(settings, { onFailure });
      process.stdout.write(JSON.stringify({ decision: "listening", attempt: 0, status: worker.port }) + "\n");
    } else {
      worker = await startNotificationWorker(localNotificationConfig(await loadConfig()), { onFailure });
    }
    close = worker.close;
    process.send?.({ status: "listening", port: worker.port });
    if (stopping) shutdown();
  } catch (error) {
    const known = new Set(["notifications-not-configured", "invalid-notification-config", "notification-host-mismatch",
      "notification-port-conflict", "notification-state-path-conflict", "notification-already-running", ...STANDALONE_FAILURES]);
    const reason = error instanceof Error && known.has(error.message) ? error.message : "notification-startup-unavailable";
    const entry = { decision: reason, attempt: 0, status: "failed" };
    startupLog?.(entry);
    process.stderr.write(JSON.stringify(entry) + "\n");
    process.exitCode = 1;
  }
}

void main();
