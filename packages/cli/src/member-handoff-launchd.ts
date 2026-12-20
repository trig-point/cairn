import type { readCurrentProcessRecord } from "@cairn/connector";
import { darwinOwnerAlive, darwinProcessGone, runDarwinLaunchctl, verifyQualifiedHerdr, type QualifiedDarwinConnector,
  type createLaunchdServiceManager, type ToolRunner } from "@cairn/host-service";
import { readFileIdentity, type HandoffServices } from "./member-handoff-transaction.ts";
import { waitForHandoff } from "./member-handoff-readiness.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { admissionClock } from "./admission-probe.ts";

export function handoffLaunchd(saved: QualifiedDarwinConnector, managedLabel: string, manager: ReturnType<typeof createLaunchdServiceManager>,
  managedOwner: () => ReturnType<typeof readCurrentProcessRecord>,
  progress: ProgressContext, definitionDigest?: string, verifyRoute?: () => Promise<void>,
  invoke: ToolRunner = (_program, args) => runDarwinLaunchctl(args), processRunner?: ToolRunner, clock = admissionClock): Omit<HandoffServices, "ready" | "confirmManaged"> & { verifyLegacy(): Promise<void> } {
  const { connector, domain } = saved;
  const recovering = { ...progress, signal: undefined };
  const legacyTarget = { kind: "launchd" as const, label: connector.label };
  const managedTarget = { kind: "launchd" as const, label: managedLabel };
  const run = (args: readonly string[]) => invoke("/bin/launchctl", args);
  const fence = () => { if (progress.signal?.aborted === true) throw Error("Handoff time limit reached."); };
  const command = async (...args: string[]) => {
    const result = await run(args);
    if (result.exitCode !== 0) throw Error(`launchctl ${args[0]} failed.`);
  };
  const legacy = async () => {
    const state = await manager.inspect(legacyTarget);
    if (state.status !== "present" || (await readFileIdentity(connector.plistPath))?.identity.digest !== connector.plistDigest) throw Error("Legacy job changed.");
    return state;
  };
  const disabled = async () => {
    const reading = await run(["print-disabled", domain]);
    if (reading.exitCode !== 0 || reading.stderr !== "" || !reading.stdout.trimEnd().endsWith("}")) throw Error("Cannot read disabled jobs.");
    const entries = reading.stdout.split("\n").filter(line => line.trimStart().startsWith(`"${connector.label}"`));
    const value = /^"[^"]+"\s*=>\s*(enabled|disabled|true|false)\s*$/u.exec(entries[0]?.trim() ?? "")?.[1];
    if (entries.length === 1 && value === undefined) throw Error("Cannot read legacy job state.");
    if (entries.length > 1) throw Error("Ambiguous legacy job state.");
    return value === "disabled" || value === "true";
  };
  const oldProcessGone = () => darwinProcessGone(connector.pid, connector.birth, processRunner);
  const gone = async () => await disabled() && !(await legacy()).loaded && await oldProcessGone();
  const verifyLegacy = async () => {
    const current = await legacy();
    if (!current.running || current.pid !== connector.pid || await oldProcessGone()
      || await disabled()) throw Error("Legacy job changed.");
  };
  return {
    verifyLegacy,
    async stopLegacy() {
      fence();
      await command("disable", `${domain}/${connector.label}`);
      await installWait(progress, "Waiting for legacy connector exit", clock, async () => {
        fence();
        await manager.unload(connector.label);
        await waitForHandoff(gone, "Waiting for legacy connector exit", "The legacy connector still runs.", { signal: progress.signal }, clock);
      });
    },
    legacyGone: gone,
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
    async restoreLegacy(checkFiles) {
      const current = await legacy();
      if (!current.loaded) {
        await waitForHandoff(oldProcessGone, "Waiting for legacy connector exit", "The legacy connector still runs.", recovering, clock);
        await checkFiles();
        if (await disabled()) await command("enable", `${domain}/${connector.label}`);
        await checkFiles();
        await command("bootstrap", domain, connector.plistPath);
      } else if (await disabled()) {
        await checkFiles();
        await command("enable", `${domain}/${connector.label}`);
      }
      // A legacy job without RunAtLoad loads idle; kickstart without -k leaves a running one alone.
      await command("kickstart", `${domain}/${connector.label}`);
      await waitForHandoff(async () => {
        const actual = await legacy();
        return actual.running && actual.pid !== undefined && !await disabled();
      }, "Restarting the legacy connector", "Legacy connector restart unconfirmed.", recovering, clock);
      await verifyRoute?.();
      await checkFiles();
    },
    verifyHerdr: (recovery = false) => verifyQualifiedHerdr(saved, manager, recovery, processRunner),
  };
}
