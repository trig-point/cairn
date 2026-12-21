#!/usr/bin/env node
// Reduces the hosted install check's receipts to one row per stage and a job summary; only a failed stage fails the run.
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { isEntry } from "./driver-entry.mts";
import { isInstallMachine, parseReceiptJson, readReceiptFile, sameInstallMachine, type InstallMachine, type InstallPlatform } from "./install-stage-receipts.mts";

export const HOSTED_STAGES = ["fetch", "installer-refusal", "install", "setup", "health", "health-local",
  "product-uninstall", "nothing-running", "keys-removed", "owned-files-unchanged"] as const;
export type HostedStage = typeof HOSTED_STAGES[number];
export type HostedOutcome = "passed" | "failed" | "not tested";
export type HostedReceipt = InstallMachine & { stage: HostedStage; outcome: HostedOutcome; reason?: string };
export type HostedRow = { stage: HostedStage; outcome: HostedOutcome; reason: string };
export type HostedResult = { platform: InstallPlatform; outcome: "failed" | "not tested"; stages: HostedStage[]; rows: HostedRow[] };

/** The installer refusal is a Windows control only; macOS runs the real installer. */
export const platformStages = (platform: InstallPlatform): readonly HostedStage[] =>
  platform === "macos" ? HOSTED_STAGES.filter(stage => stage !== "installer-refusal") : HOSTED_STAGES;
export const TUNNEL_HEALTH = "no tunnel on hosted runners";
const receiptFields = ["platform", "run", "attempt", "image", "instance", "build", "stage", "outcome", "reason"];

export function parseHostedReceipt(value: unknown): HostedReceipt | undefined {
  if (!isInstallMachine(value) || Object.keys(value).some(field => !receiptFields.includes(field))) return undefined;
  if (!HOSTED_STAGES.some(stage => stage === value.stage) || !["passed", "failed", "not tested"].includes(value.outcome as string)) return undefined;
  if (value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > 300 || /[\r\n|]/u.test(value.reason))) return undefined;
  return value as HostedReceipt;
}

/** One line, short enough for a receipt and a table cell. */
export const oneLine = (text: string) => text.replace(/[\r\n|]+/gu, " ").trim().slice(0, 300);

/** Every planned stage needs a readable receipt from this attempt: a missing or foreign one fails, a skip the driver recorded reads not tested, and a platform never reads passed. */
export function reduceHosted(platform: InstallPlatform, expected: InstallMachine | undefined, receipts: Partial<Record<HostedStage, unknown>>): HostedResult {
  const rows = platformStages(platform).map((stage): HostedRow => {
    if (stage === "health") return { stage, outcome: "not tested", reason: TUNNEL_HEALTH };
    if (expected === undefined) return { stage, outcome: "failed", reason: "machine identity missing" };
    const raw = receipts[stage];
    if (raw === undefined) return { stage, outcome: "failed", reason: "receipt missing" };
    const receipt = parseHostedReceipt(raw);
    if (receipt === undefined || receipt.stage !== stage) return { stage, outcome: "failed", reason: "receipt unreadable" };
    if (!sameInstallMachine(receipt, expected)) return { stage, outcome: "failed", reason: "receipt from another machine" };
    return { stage, outcome: receipt.outcome, reason: receipt.reason ?? "" };
  });
  const failed = rows.filter(row => row.outcome === "failed");
  return failed.length > 0 ? { platform, outcome: "failed", stages: failed.map(row => row.stage), rows }
    : { platform, outcome: "not tested", stages: rows.filter(row => row.outcome === "not tested").map(row => row.stage), rows };
}

export const RERUN_NOTE = "To rerun, rerun all jobs: Re-run failed jobs leaves the other platform's receipts on the earlier attempt, so its stages read failed.";

export function hostedSummary(result: HostedResult): string {
  const name = result.platform === "macos" ? "macOS" : "Windows";
  const verdict = result.outcome === "failed" ? `failed (${result.stages.join(", ")})` : `no stage failed; not tested: ${result.stages.join(", ")}`;
  const label = (stage: HostedStage) => stage === "health-local" ? "health-local (loopback only)" : stage === "health" ? "health (tunnel)" : stage;
  return [`### ${name}: ${verdict}`, "", "| Stage | Outcome | Reason |", "|---|---|---|",
    ...result.rows.map(row => `| ${label(row.stage)} | ${row.outcome} | ${row.reason} |`), ""].join("\n");
}

/** Reads `<directory>/<platform>/` against the identity the platform's job reported; a machine.json that disagrees voids every stage. */
export async function readHostedResult(directory: string, platform: InstallPlatform, identity: string | undefined): Promise<HostedResult> {
  const parsed = identity ? parseReceiptJson(identity) : undefined;
  const folder = join(directory, platform);
  const machine = await readReceiptFile(join(folder, "machine.json"));
  const expected = isInstallMachine(parsed) && parsed.platform === platform && isInstallMachine(machine) && sameInstallMachine(machine, parsed) ? parsed : undefined;
  const receipts: Partial<Record<HostedStage, unknown>> = {};
  for (const stage of platformStages(platform)) receipts[stage] = await readReceiptFile(join(folder, `${stage}.json`));
  return reduceHosted(platform, expected, receipts);
}

if (isEntry(import.meta.url, "install-hosted-result")) {
  const directory = process.argv[2];
  if (!directory) throw new Error("Usage: install-hosted-result.mts <receipts directory>");
  const results = [await readHostedResult(directory, "macos", process.env.HOSTED_MACOS_MACHINE),
    await readHostedResult(directory, "windows", process.env.HOSTED_WINDOWS_MACHINE)];
  const summary = [...results.map(hostedSummary), RERUN_NOTE, ""].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  if (results.some(result => result.outcome === "failed")) process.exitCode = 1;
}
