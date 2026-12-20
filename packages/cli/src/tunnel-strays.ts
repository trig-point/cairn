import type { CairnConfig } from "@cairn/contract/config";
import { sweepTunnelStrays, tunnelProgramArguments, type ServiceDefinition, type ServiceTarget, type TunnelStrayInput, type TunnelStraySweep } from "@cairn/host-service";

export type TunnelStraySweeper = (input: TunnelStrayInput) => Promise<TunnelStraySweep>;

/** A stray tunnel process was found and left running; the message names each by PID and start time. */
export class TunnelStrayRefusal extends Error {}

/** No tunnel task runs without a tunnel ID, so a config without one has no tunnel to protect. */
function tunnelIdentifiers(config: Pick<CairnConfig, "tunnel"> | undefined): string[] {
  return config?.tunnel.id === undefined ? [] : [config.tunnel.id, config.tunnel.name];
}

/** The parts of an install record that name tunnel launchers; structural so this module need not import the record's type. */
type LauncherRecord = {
  services: Readonly<Record<string, Readonly<{ recorded: readonly ServiceDefinition[] | null; pending: readonly ServiceDefinition[] | null }>>>;
  tunnelStrayEvidence?: ServiceDefinition[];
};

function tunnelLauncherDefinitions(services: LauncherRecord["services"]): ServiceDefinition[] {
  return Object.entries(services).filter(([name]) => name.endsWith(".tunnel"))
    .flatMap(([, saved]) => [...(saved.recorded ?? []), ...(saved.pending ?? [])])
    .filter((definition) => !definition.path.startsWith("windows-task:"));
}

/** Launcher texts that name a cloudflared Cairn ran for the tunnel: the task's recorded and pending ones, and any kept evidence. */
export function recordedTunnelLaunchers(record: Readonly<LauncherRecord>): string[] {
  return [...tunnelLauncherDefinitions(record.services), ...(record.tunnelStrayEvidence ?? [])].map((definition) => definition.text);
}

/**
 * Runs `apply` (service registration) between two record writes: before it, the tunnel's current
 * launchers join the record's evidence; after a stray check succeeds, the evidence is dropped. A
 * refused or interrupted check therefore retries with the launcher an earlier install replaced.
 */
export async function applyThenClearTunnelStrays(apply: () => Promise<void>, options: Readonly<{
  platform: NodeJS.Platform; config: Pick<CairnConfig, "tunnel"> | undefined; tunnelConfigPath: string; programs: readonly string[];
  targets: () => Iterable<ServiceTarget>; record: LauncherRecord; persist: () => Promise<void>;
  sweep?: TunnelStraySweeper; print: (line: string) => void; checking?: () => void;
}>): Promise<void> {
  const checked = options.platform === "win32" && tunnelIdentifiers(options.config).length > 0;
  if (checked) {
    const kept = options.record.tunnelStrayEvidence ?? [];
    const added = tunnelLauncherDefinitions(options.record.services).filter((definition) => !kept.some((known) => known.path === definition.path && known.text === definition.text));
    if (added.length > 0) {
      options.record.tunnelStrayEvidence = [...kept, ...added];
      await options.persist();
    }
  }
  await apply();
  if (!checked) return;
  options.checking?.();
  await clearTunnelStrays({ ...options, targets: options.targets(), launchers: recordedTunnelLaunchers(options.record) });
  if (options.record.tunnelStrayEvidence !== undefined) {
    delete options.record.tunnelStrayEvidence;
    await options.persist();
  }
}

/**
 * On Windows, ends every process outside the Cairn task jobs that runs exactly the tunnel launcher's
 * command (CAI-2777), printing each by PID and start time, and lists any other command that names the
 * tunnel. Throws after printing when one is left running.
 */
export async function clearTunnelStrays(options: Readonly<{
  platform: NodeJS.Platform; config: Pick<CairnConfig, "tunnel"> | undefined; tunnelConfigPath: string;
  programs: readonly string[]; launchers: readonly string[]; targets: Iterable<ServiceTarget>;
  sweep?: TunnelStraySweeper; print: (line: string) => void;
}>): Promise<void> {
  const identifiers = tunnelIdentifiers(options.config);
  if (options.platform !== "win32" || identifiers.length === 0) return;
  const names = [...new Set([...options.targets].flatMap((target) => target.kind === "windows-task" ? [target.taskName] : []))];
  const tunnelFirst = [...names.filter((name) => name.endsWith(".tunnel")), ...names.filter((name) => !name.endsWith(".tunnel"))];
  const command = { arguments: tunnelProgramArguments(options.tunnelConfigPath, identifiers[0]!), programs: options.programs, launchers: options.launchers };
  const result = await (options.sweep ?? sweepTunnelStrays)({ tunnelIdentifiers: identifiers, taskNames: tunnelFirst, command });
  for (const { process, outcome } of result.outcomes) {
    options.print(outcome === "ended"
      ? `Ended stray tunnel process ${String(process.pid)} (started ${process.createdAt}).`
      : `Stray tunnel process ${String(process.pid)} (started ${process.createdAt}) exited before it was ended.`);
  }
  for (const process of result.reported) options.print(`Left tunnel process ${String(process.pid)} (started ${process.createdAt}): not the command Cairn runs.`);
  if (result.refusal !== undefined) throw new TunnelStrayRefusal(result.refusal);
}
