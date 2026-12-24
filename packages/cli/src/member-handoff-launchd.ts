import type { readCurrentProcessRecord } from "@cairn/connector";
import { darwinOwnerAlive, darwinProcessGone, runDarwinLaunchctl, verifyQualifiedHerdr, type QualifiedDarwinConnector,
  type createLaunchdServiceManager, type ToolRunner } from "@cairn/host-service";
import { readFileIdentity, type HandoffServices } from "./member-handoff-transaction.ts";
import { waitForHandoff } from "./member-handoff-readiness.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { admissionClock } from "./admission-probe.ts";

type RetiredJob = Readonly<{ label: string; plistPath: string; plistDigest: string; pid?: number | undefined; birth?: string | undefined }>;

/** Whether `launchctl disable` holds this job; throws when launchctl gives no readable answer. */
export async function launchdJobDisabled(run: (args: readonly string[]) => ReturnType<ToolRunner>, domain: string, label: string, title: string): Promise<boolean> {
  const reading = await run(["print-disabled", domain]);
  if (reading.exitCode !== 0 || reading.stderr !== "" || !reading.stdout.trimEnd().endsWith("}")) throw Error("Cannot read disabled jobs.");
  const entries = reading.stdout.split("\n").filter(line => line.trimStart().startsWith(`"${label}"`));
  const value = /^"[^"]+"\s*=>\s*(enabled|disabled|true|false)\s*$/u.exec(entries[0]?.trim() ?? "")?.[1];
  if (entries.length === 1 && value === undefined) throw Error(`Cannot read ${title.toLowerCase()} job state.`);
  if (entries.length > 1) throw Error(`Ambiguous ${title.toLowerCase()} job state.`);
  return value === "disabled" || value === "true";
}

/** Disables and unloads one launch job, keeping its plist, so restore can put the same job back. */
export function launchdJobRetirement(job: RetiredJob, domain: string, manager: ReturnType<typeof createLaunchdServiceManager>,
  name: Readonly<{ title: string; noun: string }>, progress: ProgressContext, invoke: ToolRunner = (_program, args) => runDarwinLaunchctl(args),
  processRunner?: ToolRunner, clock = admissionClock) {
  const what = `${name.title.toLowerCase()} ${name.noun}`;
  const recovering = { ...progress, signal: undefined };
  const target = { kind: "launchd" as const, label: job.label };
  const run = (args: readonly string[]) => invoke("/bin/launchctl", args);
  const fence = () => { if (progress.signal?.aborted === true) throw Error("Handoff time limit reached."); };
  const command = async (...args: string[]) => {
    const result = await run(args);
    if (result.exitCode !== 0) throw Error(`launchctl ${args[0]} failed.`);
  };
  const read = async () => {
    const state = await manager.inspect(target);
    if (state.status !== "present" || (await readFileIdentity(job.plistPath))?.identity.digest !== job.plistDigest) throw Error(`${name.title} job changed.`);
    return state;
  };
  const disabled = () => launchdJobDisabled(run, domain, job.label, name.title);
  const processGone = async () => job.pid === undefined || darwinProcessGone(job.pid, job.birth, processRunner);
  const gone = async () => await disabled() && !(await read()).loaded && await processGone();
  return {
    disabled,
    gone,
    processGone,
    async verifyRunning() {
      const current = await read();
      if (!current.running || current.pid !== job.pid || await processGone() || await disabled()) throw Error(`${name.title} job changed.`);
    },
    async stop() {
      fence();
      await command("disable", `${domain}/${job.label}`);
      await installWait(progress, `Waiting for ${what} exit`, clock, async () => {
        fence();
        await manager.unload(job.label);
        await waitForHandoff(gone, `Waiting for ${what} exit`, `The ${what} still runs.`, { signal: progress.signal }, clock);
      });
    },
    async restore(checkFiles: () => Promise<void>, verifyRoute?: () => Promise<void>) {
      const current = await read();
      if (!current.loaded) {
        await waitForHandoff(processGone, `Waiting for ${what} exit`, `The ${what} still runs.`, recovering, clock);
        await checkFiles();
        if (await disabled()) await command("enable", `${domain}/${job.label}`);
        await checkFiles();
        await command("bootstrap", domain, job.plistPath);
      } else if (await disabled()) {
        await checkFiles();
        await command("enable", `${domain}/${job.label}`);
      }
      // A job without RunAtLoad loads idle; kickstart without -k leaves a running one alone.
      await command("kickstart", `${domain}/${job.label}`);
      await waitForHandoff(async () => {
        const actual = await read();
        return actual.running && actual.pid !== undefined && !await disabled();
      }, `Restarting the ${what}`, `${name.title} ${name.noun} restart unconfirmed.`, recovering, clock);
      await verifyRoute?.();
      await checkFiles();
    },
  };
}

export function handoffLaunchd(saved: QualifiedDarwinConnector, managedLabel: string, manager: ReturnType<typeof createLaunchdServiceManager>,
  managedOwner: () => ReturnType<typeof readCurrentProcessRecord>,
  progress: ProgressContext, definitionDigest?: string, verifyRoute?: () => Promise<void>,
  invoke: ToolRunner = (_program, args) => runDarwinLaunchctl(args), processRunner?: ToolRunner, clock = admissionClock): Omit<HandoffServices, "ready" | "confirmManaged"> & { verifyLegacy(): Promise<void> } {
  const { connector, domain } = saved;
  const recovering = { ...progress, signal: undefined };
  const managedTarget = { kind: "launchd" as const, label: managedLabel };
  const run = (args: readonly string[]) => invoke("/bin/launchctl", args);
  const fence = () => { if (progress.signal?.aborted === true) throw Error("Handoff time limit reached."); };
  const command = async (...args: string[]) => {
    const result = await run(args);
    if (result.exitCode !== 0) throw Error(`launchctl ${args[0]} failed.`);
  };
  const legacy = launchdJobRetirement(connector, domain, manager, { title: "Legacy", noun: "connector" }, progress, invoke, processRunner, clock);
  return {
    verifyLegacy: () => legacy.verifyRunning(),
    stopLegacy: () => legacy.stop(),
    legacyGone: () => legacy.gone(),
    async startManaged() {
      const current = await manager.inspect(managedTarget);
      if (current.status !== "present" || current.loaded || current.definitions.length !== 1
        || definitionDigest === undefined || (await readFileIdentity(current.definitions[0]!.path))?.identity.digest !== definitionDigest) throw Error("Managed job changed.");
      fence();
      await command("bootstrap", domain, current.definitions[0]!.path);
    },
    async stopManaged(ownsDefinition) {
      const current = await manager.inspect(managedTarget);
      if (current.status === "unreadable") throw Error("Managed job ownership changed.");
      const owner = await managedOwner();
      if (current.status === "present" && current.loaded) {
        if (!ownsDefinition || current.running && current.pid === undefined) throw Error("Managed job ownership changed.");
        await installWait(recovering, "Waiting for managed connector exit", clock, () => manager.unload(managedLabel));
      }
      // unload already waited out launchd's own PIDs; owner records are matched by start second, entrypoint and user.
      await waitForHandoff(async () => {
        const state = await manager.inspect(managedTarget);
        if (state.status !== "absent" && (state.status !== "present" || state.loaded)) return false;
        for (const record of [owner, await managedOwner()]) if (record !== undefined && await darwinOwnerAlive(record, processRunner)) return false;
        return true;
      }, "Confirming managed connector exit", "The managed connector still runs.", recovering, clock);
    },
    restoreLegacy: checkFiles => legacy.restore(checkFiles, verifyRoute),
    verifyHerdr: (recovery = false) => verifyQualifiedHerdr(saved, manager, recovery, processRunner),
  };
}
