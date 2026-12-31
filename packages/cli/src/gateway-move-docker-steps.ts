import { withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { GatewayMoveStateIdentity } from "@cairn/contract/gateway-move-state";
import { configuredNodeId, isSameMove, readRecordEntries, resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { journalMatchesMove, roleMoveStarted, type ProgramRun } from "@cairn/contract/program-run";
import { admissionClock } from "./admission-probe.ts";
import type { GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { removeOwnedContainer, stageGatewayContainers, type GatewayMovePlannedContainer } from "./gateway-move-plan.ts";
import { clearGatewayMoveState, readGatewayMoveState, saveGatewayMoveState } from "./gateway-move-state.ts";
import { removeUnpacked, type UnpackGatewayInputs } from "./gateway-move-unpack.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { bindInstallProgress } from "./install-progress.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { readStillStopped, releaseGateways, removeHeldGateways, stopGatewaysForMove, type HeldGateway } from "./model-gateway-move-stop.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { answers, isUp, readServers, stopRun, type GatewayStopContext } from "./model-gateway-stop.ts";
import { withGatewayRecord, type OpenedRecord } from "./model-gateway-update.ts";

type StepContext = Omit<GatewayStopContext, "adapter"> & Readonly<{
  entry: HostRecordEntry;
  dockerHost: GatewayMoveStateIdentity["dockerHost"];
  dockerAt(host: string | undefined): ModelGatewayDockerAdapter;
  operations: ConfigWriteOperations;
  /** Reads the authoritative, durable host entry when the source is a member. */
  readHostStarted?: () => Promise<HostRecordEntry>;
}>;

/** The host supplies this after removal has answered or after saving and confirming the removal debt. */
type SourceDisposition = Readonly<{ entry: HostRecordEntry }> &
  (Readonly<{ kind: "removed" }> | Readonly<{ kind: "owed"; journal: ProgramRun }>);

export function gatewayMoveDockerSteps({ entry, environment: supplied, dockerHost, dockerAt, operations, readHostStarted, ...context }: StepContext) {
  const environment = withSystemHome(supplied);
  const move = { role: "gateways", number: entry.number, recordAt: entry.at, dockerHost } as const;
  const site = { environment, move, operations };
  const read = () => readGatewayMoveState(site);
  const lock = <Result>(work: (opened: OpenedRecord) => Promise<Result>) =>
    withGatewayRecord({ ...context, environment }, "cairn role-move gateways", work, "stop");
  const adapter = () => dockerAt(dockerHost ?? undefined);

  async function requirePhase(side: "old" | "new", ...outcomes: HostRecordEntry["outcome"][]): Promise<HostRecordEntry> {
    const current = async () => (await readRecordEntries(environment)).findLast(record => record.role === "gateways");
    const before = await current();
    if (before?.role !== entry.role || entry.role !== "gateways" || !isSameMove(before, entry) || !outcomes.includes(before.outcome)
      || await configuredNodeId(environment) !== (side === "old" ? entry.previousMachine : entry.machine)) {
      throw new Error("The local gateway record does not permit this move step.");
    }
    await confirmConfigFileSurvives(resolveHostRecordPaths(environment).recordPath, operations);
    const after = await current();
    if (after === undefined || !isSameMove(before, after) || before.outcome !== after.outcome) throw new Error("The gateway move changed during confirmation.");
    return after;
  }

  function runFor(record: InstallRecord, opened: Pick<OpenedRecord, "paths" | "clock" | "progress">, moved = false) {
    const resources = record.movedGateways?.find(saved => saved.dockerHost === (dockerHost ?? undefined))?.resources;
    const gateway = moved ? resources && { resources, publicCaPath: teamClaudeCaPath(opened.paths.cairnState) } : record.modelGateway;
    if (gateway === undefined) throw new Error("No install record for the gateways on this Docker endpoint.");
    return { ...stopRun({ ...context, environment, adapter: adapter() }, { ...opened, gateway }, { count: 0 }), byId: true as const };
  }

  return {
    holdSource: () => lock(async (opened) => {
      await requirePhase("old", "open");
      const saved = await read();
      const save = (held: readonly HeldGateway[]) => saveGatewayMoveState(site, { ...saved, held: held.map(item => {
        const original = saved?.held?.find(prior => prior.id === item.id)?.wasDown;
        return original === undefined ? item : { ...item, wasDown: original };
      }) });
      const result = await stopGatewaysForMove(runFor(opened.record, opened), save, saved?.held);
      if (result.problems.length > 0) throw new Error(result.problems.join(" "));
      await save(result.held);
    }),
    isOldRunning: () => lock(async (opened) => {
      if ((await read())?.held !== undefined) return false;
      const run = runFor(opened.record, opened);
      const { servers, gone } = await readServers(run);
      return gone.length === 0 && (await Promise.all(servers.map(async server => isUp(server.state) && await answers(run, server)))).every(Boolean);
    }),
    // The shared runner already holds setup and install locks for this callback.
    releaseSourceUnderRestartLocks: async () => {
      await requirePhase("old", "went-back");
      const saved = await read();
      if (saved?.held === undefined) return clearGatewayMoveState(site);
      const paths = resolveHostInstallPaths(environment, entry.previousMachine!);
      const problems: string[] = [];
      const record = await readInstallRecord(paths.recordPath, problems);
      if (problems.length > 0) throw new Error(problems.join(" "));
      const refusals = await releaseGateways(runFor(record, { paths, clock: context.clock ?? admissionClock,
        progress: context.progress ?? bindInstallProgress() }), saved.held);
      if (refusals.length > 0) throw new Error(refusals.join(" "));
      await clearGatewayMoveState(site);
    },
    removeSource: (alsoRemove?: readonly string[]) => lock(async (opened) => {
      const local = await requirePhase("old", "open", "started", "done");
      const authority = local.outcome === "open" ? await readHostStarted?.() : local;
      if (authority === undefined || !isSameMove(authority, entry) || !["started", "done"].includes(authority.outcome)) {
        throw new Error("Source removal requires a durably started move.");
      }
      const held = (await read())?.held;
      if (held === undefined) throw new Error("The durable source hold is missing.");
      return removeHeldGateways(runFor(opened.record, opened, true), held, alsoRemove);
    }),
    unpack: <Result>(inputs: Omit<UnpackGatewayInputs, "adapter" | "save" | "leftovers">, unpackGateway: (input: UnpackGatewayInputs) => Promise<Result>) => lock(async () => {
      await requirePhase("new", "open");
      const saved = await read();
      if (saved?.containers !== undefined) throw new Error("The destination containers are already staged.");
      return unpackGateway({ ...inputs, adapter: adapter(), ...(saved?.unpacked === undefined ? {} : { leftovers: saved.unpacked }),
        save: unpacked => saveGatewayMoveState(site, { ...saved, unpacked }) });
    }),
    stage: (plans: readonly GatewayMovePlannedContainer[]) => lock(async () => {
      await requirePhase("new", "open");
      const saved = await read();
      if (saved?.unpacked === undefined) throw new Error("The durable destination unpack is missing.");
      return stageGatewayContainers(adapter(), plans, saved.containers ?? [], containers => saveGatewayMoveState(site, { ...saved, containers }));
    }),
    undoDestination: () => lock(async () => {
      await requirePhase("new", "open", "went-back");
      const saved = await read();
      const docker = adapter();
      const stays: GatewayMoveRefusal[] = [];
      for (const container of saved?.containers ?? []) await removeOwnedContainer(docker, container.name, container.sourceId, stays);
      if (stays.length === 0 && saved?.unpacked !== undefined) stays.push(...await removeUnpacked(docker, saved.unpacked));
      if (stays.length > 0) throw new Error(stays.map(({ message }) => message).join(" "));
      await clearGatewayMoveState(site);
    }),
    startDestination: <Result>(source: SourceDisposition, start: (docker: ModelGatewayDockerAdapter) => Promise<Result>) => lock(async () => {
      await requirePhase("new", "started", "done");
      if (!isSameMove(source.entry, entry) || (source.kind === "owed" &&
        (source.journal.direction !== "forward" || !journalMatchesMove(source.journal, entry) || !roleMoveStarted(source.journal) || source.journal.summary?.oldCopyKept !== true))) {
        throw new Error("Source removal has neither been verified nor recorded as owed.");
      }
      return start(adapter());
    }),
    clearCompleted: (side: "old" | "new") => lock(async (opened) => {
      await requirePhase(side, "done");
      const held = side === "old" ? (await read())?.held : undefined;
      if (held !== undefined && (await readStillStopped(runFor(opened.record, opened, true), held, "Recovery state stays.")).present.length > 0) {
        throw new Error("Source containers still need removal.");
      }
      await clearGatewayMoveState(site);
    }),
  };
}
