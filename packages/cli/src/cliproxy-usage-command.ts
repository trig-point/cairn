import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { emitCommandRun } from "./command-telemetry.ts";
import { openInstalledGeminiPool } from "./cliproxy-install.ts";
import { assertCliproxyDebugSafe, cliproxyReadFailure } from "@cairn/host-service/cliproxy-management";
import type { Cooldown, GeminiReading } from "@cairn/host-service/cliproxy-gemini-usage";
import type { GeminiAccountUsage } from "@cairn/contract/fleet";
import { readInstallRecord } from "./host-install-record.ts";
import { installProgressClock, installWait, type InstallProgress } from "./install-progress.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

type CommandContext = Readonly<{
  environment: NodeJS.ProcessEnv;
  adapter: ModelGatewayDockerAdapter;
  signal?: AbortSignal;
  name?: string;
  progress?: InstallProgress;
  print: (line: string) => void;
  warn: (line: string) => void;
}>;

export async function runGeminiUsageCommand(context: CommandContext): Promise<number> {
  try { assertCliproxyDebugSafe(context.environment); }
  catch {
    context.warn("Gemini usage unavailable with Node transport debugging.");
    return 1;
  }
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await showUsage(context);
    return exitCode;
  } finally {
    await emitCommandRun("cliproxy-usage-command.ts", started, exitCode, context.environment);
  }
}

async function showUsage(context: CommandContext): Promise<number> {
  const usage = await installWait({ progress: context.progress, heartbeat: true, signal: context.signal }, "reading Gemini gateway usage",
    installProgressClock, () => readUsage(context));
  if (typeof usage === "string") {
    context.warn(`Gemini usage unavailable (${usage}).`);
    return 1;
  }
  const { accounts, keys } = usage;
  if (keys.rows === null && (accounts.rows === null || accounts.rows.length === 0)) {
    context.warn(`Gemini usage unavailable (${keys.failure}).`);
    return 1;
  }
  if (accounts.rows?.length === 0 && keys.rows?.length === 0) {
    context.print("No Gemini accounts or keys.");
    return 0;
  }
  showAccounts(context, accounts.rows ?? []);
  const keysComplete = showKeys(context, keys, accounts.failure === null);
  if (accounts.failure !== null) context.warn(`Accounts and key states not read (${accounts.failure}).`);
  return keysComplete && accounts.failure === null ? 0 : 1;
}

const accountStateText: Record<GeminiAccountUsage["state"], string> = {
  active: "Active", paused: "Paused by its quota", "sign-in-required": "Needs a new sign-in",
  refused: "Blocked by Google", off: "Turned off", unknown: "State unknown",
};

function formatCounts(counts: GeminiAccountUsage["counts"]): string {
  return counts === null ? "No usage reading"
    : `${counts.success} succeeded, ${counts.failed} failed (last 20 ten-minute buckets: ${counts.recent.success} succeeded, ${counts.recent.failed} failed)`;
}

function showAccounts(context: CommandContext, rows: readonly GeminiAccountUsage[]): void {
  if (rows.length === 0) return;
  context.print("Totals per Google account since CLIProxyAPI started.");
  rows.forEach((row, index) => {
    context.print(`Google account${rows.length > 1 ? ` ${index + 1}` : ""}  ${formatCounts(row.counts)}`);
    context.print(`  Status: ${accountStateText[row.state]}${row.pausedUntil === null ? "" : ` until ${row.pausedUntil}`}.`);
  });
}

/** False when a key's counts or the keys themselves were not read. */
function showKeys(context: CommandContext, keys: GeminiReading["keys"], statesRead: boolean): boolean {
  if (keys.rows === null) {
    context.warn(`Keys not read (${keys.failure}).`);
    return false;
  }
  if (keys.rows.length === 0) {
    context.print("No Gemini keys in the pool.");
    return true;
  }
  context.print("Totals per upstream key since CLIProxyAPI started or the key was recreated.");
  for (const row of keys.rows) {
    context.print(`${row.fingerprint}  ${formatCounts(row.counts)}`);
    const credential = row.credential;
    if (credential !== null) context.print(`  Status: ${credential.status}. Cooldown: ${formatCooldown(credential.cooldown)}.`);
  }
  if (statesRead && keys.rows.every(row => row.credential === null)) context.print("Status and cooldown: not reported for API keys.");
  if (keys.rows.every(row => row.counts !== null)) return true;
  context.warn("Gemini usage missing for configured keys.");
  return false;
}

function formatCooldown(cooldown: Cooldown | null): string {
  if (cooldown === null) return "unavailable";
  if (cooldown.credentialSeconds === 0 && cooldown.modelSeconds === 0) return "none";
  return `credential ${cooldown.credentialSeconds}s, longest model ${cooldown.modelSeconds}s`;
}

/** The reading, or why the balancer was not opened. */
async function readUsage(context: CommandContext): Promise<GeminiReading | string> {
  const { recordPath } = resolveHostInstallPaths(context.environment, "");
  const problems: string[] = [];
  const record = await readInstallRecord(recordPath, problems).catch(() => undefined);
  if (record === undefined || problems.length > 0) return "install-record-unavailable";
  if (!record.modelGateway?.balancers?.includes("gemini")) return "not-installed";
  try {
    const pool = await openInstalledGeminiPool(context.adapter, record.modelGateway, context.signal, context.name);
    return await pool.usage(context.signal);
  } catch (error) {
    return cliproxyReadFailure(error);
  }
}
