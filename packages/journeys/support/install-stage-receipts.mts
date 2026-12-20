import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isWindowsReadinessCode, type WindowsReadinessCode } from "../../../ci/windows-install-evidence.mts";
import { INSTALL_NOT_STARTED, isSafeAccessCode } from "./install-helper-diagnostic.mts";

export const installStages = [
  "install", "machine-ready", "setup", "health", "product-uninstall",
  "nothing-running", "keys-removed", "owned-files-unchanged",
] as const;

export type InstallPlatform = "macos" | "windows";
export type InstallStage = typeof installStages[number];
export type InstallMachine = { platform: InstallPlatform; run: string; attempt: string; image: string; instance: string; build: string };
export type ReadyCheck = "fresh-clone" | "guest-boot" | "desktop-session" | "guest-preparation" | "security-state";
export type StageResult =
  | { stage: InstallStage; outcome: "passed" }
  | { stage: Exclude<InstallStage, "machine-ready">; outcome: "failed"; errorCode?: string }
  | { stage: "machine-ready"; outcome: "blocked"; check: ReadyCheck; errorCode?: WindowsReadinessCode };
export type StageReceipt = InstallMachine & StageResult;
type InstallResult = { platform: InstallPlatform; outcome: "passed" | "failed" | "not tested"; stage?: InstallStage; check?: ReadyCheck | "producer-completion"; errorCode?: string };

const machineFields = ["platform", "run", "attempt", "image", "instance", "build"] as const;
const readyChecks: readonly ReadyCheck[] = ["fresh-clone", "guest-boot", "desktop-session", "guest-preparation", "security-state"];
export const isReadyCheck = (value: unknown): value is ReadyCheck => readyChecks.some(check => check === value);
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const numericId = (value: unknown) => typeof value === "string" && /^[1-9][0-9]*$/u.test(value);
const label = (value: unknown) => typeof value === "string" && /^[\w][\w./:@-]{0,255}$/u.test(value);
export const sameInstallMachine = (machine: InstallMachine, expected: InstallMachine) =>
  machineFields.every(field => machine[field] === expected[field]);

export function isInstallMachine(value: unknown): value is InstallMachine & Record<string, unknown> {
  return record(value) && (value.platform === "macos" || value.platform === "windows")
    && numericId(value.run) && numericId(value.attempt) && label(value.image) && label(value.instance)
    && typeof value.build === "string" && /^[0-9a-f]{40}$/u.test(value.build);
}

export function parseStageReceipt(value: unknown): StageReceipt | undefined {
  if (!record(value) || !isInstallMachine(value) || !installStages.some(stage => stage === value.stage)) return undefined;
  const blocked = value.stage === "machine-ready" && value.outcome === "blocked";
  const hasError = Object.hasOwn(value, "errorCode");
  if (hasError && !(blocked
    ? value.platform === "windows" && isWindowsReadinessCode(value.check, value.errorCode)
    : value.outcome === "failed" && (isSafeAccessCode(value.errorCode) && (value.platform === "macos" || value.stage === "health")
      || (value.platform === "macos" && value.stage === "install" && value.errorCode === INSTALL_NOT_STARTED)))) return undefined;
  const fields: readonly string[] = [...machineFields, "stage", "outcome", ...(blocked ? ["check"] : []), ...(hasError ? ["errorCode"] : [])];
  if (Object.keys(value).some(field => !fields.includes(field))) return undefined;
  if (blocked ? !isReadyCheck(value.check)
    : value.outcome !== "passed" && (value.stage === "machine-ready" || value.outcome !== "failed")) return undefined;
  return value as StageReceipt;
}
export function parseReceiptJson(text: string): unknown {
  if (Buffer.byteLength(text) > 4096) return undefined;
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}
export const writeReceiptFile: (directory: string, name: string, value: InstallMachine | StageReceipt) => Promise<void> = writeInstallJson;

export async function writeInstallJson(directory: string, name: string, value: unknown, { flush = false, createOnly = false } = {}): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600, flush });
    await (createOnly ? link : rename)(temporary, join(directory, name));
  } finally { await rm(temporary, { force: true }); }
}
export async function readReceiptFile(path: string): Promise<unknown> {
  try {
    const file = await lstat(path);
    return file.isFile() && file.size <= 4096 ? parseReceiptJson(await readFile(path, "utf8")) : undefined;
  } catch { return undefined; }
}

export async function readInstallBundle(directory: string, selection: InstallMachine) {
  const machine = await readReceiptFile(join(directory, "machine.json"));
  if (!isInstallMachine(machine) || Object.keys(machine).length !== machineFields.length || !sameInstallMachine(machine, selection)) return undefined;
  const receipts = await Promise.all(installStages.map(async stage => {
    const receipt = parseStageReceipt(await readReceiptFile(join(directory, `${stage}.json`)));
    return receipt?.stage === stage && sameInstallMachine(receipt, selection) ? receipt : undefined;
  }));
  return { machine, receipts };
}

export function reduceInstall(selection: InstallMachine, bundles: readonly NonNullable<Awaited<ReturnType<typeof readInstallBundle>>>[], complete: boolean): InstallResult {
  const { platform } = selection;
  const bundle = bundles.length === 1 ? bundles[0] : undefined;
  const valid = bundle && sameInstallMachine(bundle.machine, selection)
    ? bundle.receipts.filter((receipt): receipt is StageReceipt => receipt !== undefined && sameInstallMachine(receipt, selection)) : [];
  const ready = valid.find(receipt => receipt.stage === "machine-ready" && receipt.outcome === "blocked");
  if (ready?.outcome === "blocked") return { platform, outcome: "not tested", stage: ready.stage, check: ready.check };
  for (const stage of installStages) {
    const failed = valid.find(receipt => receipt.stage === stage && receipt.outcome === "failed");
    if (failed?.outcome === "failed") return { platform, outcome: "failed", stage, ...(failed.errorCode ? { errorCode: failed.errorCode } : {}) };
  }
  const missing = platform === "windows" && !valid.some(receipt => receipt.stage === "machine-ready") ? "machine-ready"
    : installStages.find(stage => valid.filter(receipt => receipt.stage === stage).length !== 1);
  if (missing) return { platform, outcome: "not tested", stage: missing };
  return complete ? { platform, outcome: "passed" } : { platform, outcome: "not tested", check: "producer-completion" };
}

export function installResultLines({ platform, outcome, stage, check, errorCode }: InstallResult, attempt: string, receipts: readonly (StageReceipt | undefined)[] = [], windowsName = "Windows"): string[] {
  const detail = outcome === "failed" ? errorCode ?? (platform === "macos" ? "detail unavailable" : undefined) : undefined;
  const artifact = platform === "macos" && detail && (stage === "setup" || (stage === "install" && errorCode === "ACCESS_INSTALL_FAILED")) ? `macos-guest-evidence-${attempt}` : undefined;
  const status = [stage, check, detail, artifact].filter(Boolean).join(", ");
  const lines = [`${platform === "macos" ? "macOS" : windowsName}: ${outcome}${status ? ` (${status})` : ""}`];
  if (platform === "macos") for (const cleanup of installStages.slice(4)) {
    lines.push(`${cleanup}: ${receipts.find(receipt => receipt?.stage === cleanup)?.outcome ?? "not tested"}`);
  }
  return lines;
}
