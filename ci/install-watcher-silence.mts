#!/usr/bin/env node
import { emitCommandRun } from "../packages/cli/src/command-telemetry.ts";
import { BACKUP_GITHUB_HTTPS_ORIGIN, notificationConfigSchema } from "../packages/contract/src/config.ts";
import { publishNtfy } from "../packages/notify/src/delivery.ts";
import type { NotificationPublish } from "../packages/notify/src/event.ts";
import { findInstallRun, runRepository, workflow } from "./install-watch-evidence.mts";
import { github } from "./install-watcher.mts";
import { outside, type Command } from "./outside-read.mts";

const eastern = { timeZone: "America/New_York" };
const easternDate = new Intl.DateTimeFormat("en-CA", eastern);
const easternHour = new Intl.DateTimeFormat("en-US", { ...eastern, hour: "numeric", hourCycle: "h23" });
type SendAlert = (payload: NotificationPublish) => Promise<boolean>;

function expectedSlot(now: number): string {
  const date = easternDate.format(now);
  if (Number(easternHour.format(now)) >= 2) return date;
  const previous = new Date(`${date}T00:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

export async function checkWatcherSilence(command: Command, sendAlert: SendAlert, clock = Date.now): Promise<"found" | "silent" | "unreadable"> {
  const slot = expectedSlot(clock());
  const reading = await outside(() => findInstallRun(command, slot, Infinity, { createdSince: slot }));
  if (reading.kind === "found") return "found";
  const unreadable = reading.kind === "unknown";
  const accepted = await sendAlert({
    title: "Install runs",
    message: unreadable ? "Could not read the Install run list" : `No Install run for ${slot}`,
    click: `${BACKUP_GITHUB_HTTPS_ORIGIN}/${runRepository}/actions/workflows/${workflow}`,
  });
  if (!accepted) throw new Error("INSTALL_WATCH_SILENCE_ALERT_NOT_SENT");
  return unreadable ? "unreadable" : "silent";
}

function alertSettings() {
  const { CAIRN_INSTALL_SILENCE_NTFY_URL: serverUrl, CAIRN_INSTALL_SILENCE_NTFY_TOPIC: topic,
    CAIRN_INSTALL_SILENCE_NTFY_TOKEN: token } = process.env;
  const settings = notificationConfigSchema.shape.ntfy.safeParse({ serverUrl, topic, token });
  if (!settings.success) throw new Error("INSTALL_WATCH_SILENCE_ALERT_CONFIG_INVALID");
  return settings.data;
}

if (import.meta.main) {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let step = "Read Install run list";
  const progress = setInterval(() => {
    console.error(`${step} (${(process.hrtime.bigint() - started) / 1_000_000_000n}s)`);
  }, 2_000).unref();
  try {
    const settings = alertSettings();
    const hostname = new URL(BACKUP_GITHUB_HTTPS_ORIGIN).hostname;
    const result = await checkWatcherSilence(([command = "api", ...args]) => github([command, "--hostname", hostname, ...args]), async payload => {
      step = "Send Install run alert";
      return (await publishNtfy(settings, payload, AbortSignal.timeout(30_000))).accepted;
    });
    if (result === "unreadable") throw new Error("INSTALL_WATCH_SILENCE_RUN_LIST_UNREADABLE");
    console.log(result === "found" ? "Install run found for slot" : "Missing Install run alert sent");
    exitCode = 0;
  } catch (error: unknown) {
    console.error(error instanceof Error && /^INSTALL_WATCH_SILENCE_[A-Z_]+$/u.test(error.message)
      ? error.message : "INSTALL_WATCH_SILENCE_CHECK_FAILED");
  } finally {
    clearInterval(progress);
    await emitCommandRun("install-watcher-silence.mts", started, exitCode, process.env);
    process.exitCode = exitCode;
  }
}
