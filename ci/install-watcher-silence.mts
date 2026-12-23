#!/usr/bin/env node
import { emitCommandRun } from "../packages/cli/src/command-telemetry.ts";
import { BACKUP_GITHUB_HTTPS_ORIGIN, notificationConfigSchema } from "../packages/contract/src/config.ts";
import { publishNtfy } from "../packages/notify/src/delivery.ts";
import type { NotificationPublish } from "../packages/notify/src/event.ts";
import { findInstallRun, runRepository, workflow } from "./install-watch-evidence.mts";
import { github } from "./install-watcher.mts";
import { outside, record, type Command } from "./outside-read.mts";

const eastern = { timeZone: "America/New_York" };
const easternDate = new Intl.DateTimeFormat("en-CA", eastern);
const easternHour = new Intl.DateTimeFormat("en-US", { ...eastern, hour: "numeric", hourCycle: "h23" });
type SendAlert = (payload: NotificationPublish) => Promise<boolean>;
type SilenceResult = "passed" | "failed" | "unfinished" | "silent" | "unreadable";
const endings = new Map([["failure", "failed"], ["cancelled", "was cancelled"], ["timed_out", "timed out"]]);

function expectedSlot(now: number): string {
  const date = easternDate.format(now);
  if (Number(easternHour.format(now)) >= 2) return date;
  const previous = new Date(`${date}T00:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

async function readEnding(command: Command, id: string): Promise<{ status: string; conclusion: string } | undefined> {
  const run: unknown = JSON.parse(await command(["api", `repos/${runRepository}/actions/runs/${id}`]));
  if (!record(run) || typeof run.status !== "string") return undefined;
  if (run.status !== "completed") return { status: run.status, conclusion: "" };
  return typeof run.conclusion === "string" ? { status: run.status, conclusion: run.conclusion } : undefined;
}

export async function checkWatcherSilence(command: Command, sendAlert: SendAlert, clock = Date.now, date = ""): Promise<SilenceResult> {
  if (date && !/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error("INSTALL_WATCH_SILENCE_DATE_INVALID");
  const slot = date || expectedSlot(clock());
  const actions = `${BACKUP_GITHUB_HTTPS_ORIGIN}/${runRepository}/actions`;
  async function alert(message: string, page: string, result: SilenceResult): Promise<SilenceResult> {
    if (!await sendAlert({ title: "Install runs", message, click: `${actions}/${page}` })) throw new Error("INSTALL_WATCH_SILENCE_ALERT_NOT_SENT");
    return result;
  }
  const list = `workflows/${workflow}`;
  const found = await outside(() => findInstallRun(command, slot, Infinity, { createdSince: slot }));
  if (found.kind === "absent") return alert(`No Install run for ${slot}`, list, "silent");
  if (found.kind !== "found") return alert("Could not read the Install run list", list, "unreadable");
  const page = `runs/${found.value.id}`;
  const ending = await outside(() => readEnding(command, found.value.id));
  if (ending.kind !== "found") return alert(`Could not read the Install run for ${slot}`, page, "unreadable");
  const { status, conclusion } = ending.value;
  if (status !== "completed") return alert(`Install run for ${slot} is not finished`, page, "unfinished");
  if (conclusion === "success") return "passed";
  return alert(`Install run for ${slot} ${endings.get(conclusion) ?? `ended as ${conclusion}`}`, page, "failed");
}

function alertSettings() {
  const { CAIRN_INSTALL_SILENCE_NTFY_URL: serverUrl, CAIRN_INSTALL_SILENCE_NTFY_TOPIC: topic,
    CAIRN_INSTALL_SILENCE_NTFY_TOKEN: token } = process.env;
  const settings = notificationConfigSchema.shape.ntfy.safeParse({ serverUrl, topic, token });
  if (!settings.success) throw new Error("INSTALL_WATCH_SILENCE_ALERT_CONFIG_INVALID");
  return settings.data;
}

export async function silenceExitCode(check: () => Promise<SilenceResult>): Promise<0 | 1> {
  try {
    const result = await check();
    console.log(result === "passed" ? "Install run passed" : `Install run alert sent: ${result}`);
    return result === "passed" ? 0 : 1;
  } catch (error: unknown) {
    console.error(error instanceof Error && /^INSTALL_WATCH_SILENCE_[A-Z_]+$/u.test(error.message)
      ? error.message : "INSTALL_WATCH_SILENCE_CHECK_FAILED");
    return 1;
  }
}

if (import.meta.main) {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let step = "Read Install run list";
  const progress = setInterval(() => {
    console.error(`${step} (${(process.hrtime.bigint() - started) / 1_000_000_000n}s)`);
  }, 2_000).unref();
  try {
    exitCode = await silenceExitCode(async () => {
      const settings = alertSettings();
      const hostname = new URL(BACKUP_GITHUB_HTTPS_ORIGIN).hostname;
      return checkWatcherSilence(([command = "api", ...args]) => github([command, "--hostname", hostname, ...args]), async payload => {
        step = "Send Install run alert";
        return (await publishNtfy(settings, payload, AbortSignal.timeout(30_000))).accepted;
      }, Date.now, process.env.CAIRN_INSTALL_SILENCE_DATE);
    });
  } finally {
    clearInterval(progress);
    await emitCommandRun("install-watcher-silence.mts", started, exitCode, process.env);
    process.exitCode = exitCode;
  }
}
