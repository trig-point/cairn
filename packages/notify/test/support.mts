import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { notificationConfigSchema, type NotificationConfig } from "@cairn/contract/config";
import type { NotificationEvent } from "../src/event.ts";
import type { DeliveryClock } from "../src/delivery.ts";

export const NOTIFICATION_TEST_HANG_CEILING = 20_000;

export function event(changes: Partial<NotificationEvent> = {}): NotificationEvent {
  return { source: "email", account: "primary", sender: "sender", senderIsVip: false, kind: "dm", channel: "inbox",
    title: "private title", body: "private body", receivedAt: "2026-10-04T12:00:00Z", sourceId: "message-1", ...changes };
}

export function config(root: string): NotificationConfig {
  const parsed = notificationConfigSchema.parse({
    hostNodeId: "notification-host", bindHost: "10.0.0.177", port: 8791,
    ntfy: { serverUrl: "https://ntfy.example.test", topic: "glasses", token: randomBytes(32).toString("hex") },
    sources: { email: randomBytes(32).toString("hex"), slack: randomBytes(32).toString("hex") },
    stateDirectory: root,
  });
  return { ...parsed, bindHost: "127.0.0.1", port: 0 };
}

/** A standalone file's contents, written by hand rather than derived from the plane block. */
export function standaloneInput(root: string): Record<string, unknown> {
  return { bindHost: "10.0.0.177", port: 8791,
    ntfy: { serverUrl: "https://ntfy.example.test", topic: "glasses", token: randomBytes(32).toString("hex") },
    sources: { email: randomBytes(32).toString("hex") }, stateDirectory: join(root, "notifications") };
}

export async function sandbox(run: (root: string) => void | Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-notify-test-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

/** Windows reports 0o666 for every writable file, so an owner-only mode can only be asserted on POSIX. */
export function assertOwnerOnlyMode(context: TestContext, path: string): Promise<void> {
  return context.test("the file is owner-only", { skip: process.platform === "win32" ? "Windows has no POSIX owner-only file mode" : false }, async () => {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });
}

export function steppedClock(): DeliveryClock & { step: (milliseconds: number) => Promise<void> } {
  let now = 0;
  const scheduled = new Map<object, Readonly<{ at: number; callback: () => void }>>();
  return {
    now: () => now,
    schedule(callback, milliseconds) {
      const key = {};
      scheduled.set(key, { at: now + milliseconds, callback });
      return () => { scheduled.delete(key); };
    },
    async step(milliseconds) {
      now += milliseconds;
      const due = [...scheduled.entries()].filter(([, item]) => item.at <= now);
      for (const [key, item] of due) { scheduled.delete(key); item.callback(); }
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}
