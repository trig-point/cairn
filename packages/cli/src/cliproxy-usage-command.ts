import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { emitCommandRun } from "./command-telemetry.ts";
import { openInstalledGeminiPool } from "./cliproxy-install.ts";
import { assertCliproxyDebugSafe, cliproxyReadFailure } from "@cairn/host-service/cliproxy-management";
import type { Cooldown, GeminiUsage } from "./cliproxy-usage.ts";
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
  if (usage.status === "unavailable") {
    context.warn(`Gemini usage unavailable (${usage.reason}).`);
    return 1;
  }
  if (usage.rows.length === 0) {
    context.print("No Gemini credentials in the pool.");
    return 0;
  }
  context.print("Totals per upstream key since CLIProxyAPI started or the key was recreated.");
  for (const row of usage.rows) {
    const counts = row.counts;
    const current = counts === null ? "No usage reading"
      : `${counts.success} succeeded, ${counts.failed} failed (last 20 ten-minute buckets: ${counts.recent.success} succeeded, ${counts.recent.failed} failed)`;
    context.print(`${row.fingerprint}  ${current}`);
    const credential = row.credential;
    if (credential === null) continue;
    context.print(`  Status: ${credential.status}. Cooldown: ${formatCooldown(credential.cooldown)}.`);
  }
  if (usage.credentialFailure !== null) {
    context.warn(`Credential status read failed (${usage.credentialFailure}).`);
  } else if (usage.rows.every(row => row.credential === null)) {
    context.print("Status and cooldown: not reported for API keys.");
  }
  if (usage.rows.every(row => row.counts !== null)) return 0;
  context.warn("Gemini usage missing for configured keys.");
  return 1;
}

function formatCooldown(cooldown: Cooldown | null): string {
  if (cooldown === null) return "unavailable";
  if (cooldown.credentialSeconds === 0 && cooldown.modelSeconds === 0) return "none";
  return `credential ${cooldown.credentialSeconds}s, longest model ${cooldown.modelSeconds}s`;
}

async function readUsage(context: CommandContext): Promise<GeminiUsage> {
  const { recordPath } = resolveHostInstallPaths(context.environment, "");
  const problems: string[] = [];
  const record = await readInstallRecord(recordPath, problems).catch(() => undefined);
  if (record === undefined || problems.length > 0) return { status: "unavailable", reason: "install-record-unavailable" };
  if (!record.modelGateway?.balancers?.includes("gemini")) return { status: "unavailable", reason: "not-installed" };
  try {
    const pool = await openInstalledGeminiPool(context.adapter, record.modelGateway, context.signal, context.name);
    return await pool.usage(context.signal);
  } catch (error) {
    return { status: "unavailable", reason: cliproxyReadFailure(error) };
  }
}
