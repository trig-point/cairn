import { closeSync, existsSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { NOTIFICATION_LIMITS } from "./limits.ts";
import type { NotificationSource } from "./event.ts";

export type NotificationLog = Readonly<{
  source?: NotificationSource;
  decision: string;
  reason?: "invalid-payload" | "missing-message-id";
  attempt: number;
  status: string | number;
}>;
export type LogNotification = (entry: NotificationLog) => void;

export function createNotificationLog(path: string): LogNotification {
  let reported = false;
  return (entry) => {
    const line = JSON.stringify({
      ...(entry.source === undefined ? {} : { source: entry.source }),
      decision: entry.decision,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      attempt: entry.attempt,
      status: entry.status,
    }) + "\n";
    try {
      if (existsSync(path) && statSync(path).size + Buffer.byteLength(line) > NOTIFICATION_LIMITS.logBytes) {
        renameSync(path, `${path}.1`);
      }
      const file = openSync(path, "a", 0o600);
      try { writeSync(file, line); } finally { closeSync(file); }
    } catch {
      if (!reported) {
        reported = true;
        process.stderr.write('{"decision":"log-unavailable","attempt":0,"status":"degraded"}\n');
      }
    }
  };
}
