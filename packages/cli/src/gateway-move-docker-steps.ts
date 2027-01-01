import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { withSystemHome } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { GatewayMoveState, GatewayMoveStateIdentity } from "@cairn/contract/gateway-move-state";
import { configuredNodeId, isSameMove, readRecordEntries, resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { journalMatchesMove, roleMoveHeldSource, roleMoveStarted, type ProgramRun } from "@cairn/contract/program-run";
import { admissionClock } from "./admission-probe.ts";
import type { GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { confirmGatewayPackStop, packGateway, type PackGatewayInputs } from "./gateway-move-pack.ts";
import { gatewayMoveOwnership, removeOwnedContainer, stageGatewayContainers } from "./gateway-move-plan.ts";
import { approvedGatewayDigest, dockerText, readGatewayEngine, readHeldGatewayLaunch } from "./gateway-move-source.ts";
import { readWithImageRecovery, removeTriedCodexImage } from "./gateway-move-images.ts";
import { clearGatewayMoveState, readGatewayMoveState, saveGatewayMoveState } from "./gateway-move-state.ts";
import { removeUnpacked, type unpackGateway, type UnpackGatewayInputs } from "./gateway-move-unpack.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { teamClaudeCaPath } from "./model-gateway-install.ts";
import { readStillStopped, releaseGateways, removeHeldGateways, stopGatewaysForMove, type HeldGateway } from "./model-gateway-move-stop.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { answers, isUp, readServers, stopRun, type GatewayStopContext } from "./model-gateway-stop.ts";
import { limited, withGatewayRecord, type OpenedRecord } from "./model-gateway-update.ts";

type StepContext = Omit<GatewayStopContext, "adapter"> & Readonly<{
  entry: HostRecordEntry;
  approvedImageId?: string | undefined;
  dockerHost: GatewayMoveStateIdentity["dockerHost"];
  dockerAt(host: string | undefined): ModelGatewayDockerAdapter;
  operations: ConfigWriteOperations;
  /** Reads the authoritative, durable host entry when the source is a member. */
  readHostStarted?: () => Promise<HostRecordEntry>;
  /** Reads from the source Docker check or the host's confirmed journal for this move. */
  readSourceDisposition?: (entry: HostRecordEntry) => Promise<SourceDisposition | undefined>;
}>;

/** Produced by a source check or a durable read on the authoritative host. */
type SourceDisposition = Readonly<{ entry: HostRecordEntry }> &
  (Readonly<{ kind: "removed" }> | Readonly<{ kind: "owed"; journal: ProgramRun }>);

type PackSourceInputs = Pick<PackGatewayInputs, "connector" | "connectorStateRoot" | "signal">;

async function verifyHoldImage(adapter: ModelGatewayDockerAdapter, codex: HeldGateway | undefined,
  approved: string | undefined, signal?: AbortSignal): Promise<void> {
  if (approved === undefined && codex === undefined) return;
  const inspectImage = (args: string[]) => dockerText(adapter, args, "inspect codex-lb's image", signal).catch((cause: unknown) => {
    if (signal?.aborted) throw cause;
    throw Object.assign(new Error("Docker could not inspect codex-lb's image.", { cause }), { code: "GATEWAY_IMAGE_INSPECT" });
  });
  const [id, reference] = codex === undefined ? [] : (await inspectImage(["container", "inspect", "--format", "{{.Image}}|{{.Config.Image}}", codex.id])).split("|");
  if (id !== undefined && reference !== undefined && (approved === undefined || id === approved)) {
    const digests = await inspectImage(["image", "inspect", "--format", "{{join .RepoDigests \" \"}}", id]);
    const pinned = approvedGatewayDigest("codex", reference, digests.split(" ")) !== undefined;
    if (pinned === (approved === undefined)) return;
  }
  throw Object.assign(new Error("codex-lb does not run a tried and approved image."), { code: "GATEWAY_TRIED_IMAGE" });
}

export function gatewayMoveDockerSteps({ entry, approvedImageId, environment: supplied, dockerHost, dockerAt, operations, readHostStarted, readSourceDisposition, ...context }: StepContext) {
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

  async function requireTransferPhase(side: "old" | "new"): Promise<void> {
    if ((await requirePhase(side, "open")).receiverKey !== entry.receiverKey) {
      throw new Error("The gateway move receiver changed.");
    }
  }

  function runFor(record: InstallRecord, opened: Pick<OpenedRecord, "paths" | "clock" | "progress">, moved = false) {
    const resources = moved ? record.movedGateways?.find(saved => saved.dockerHost === (dockerHost ?? undefined))?.resources : undefined;
    const gateway = record.modelGateway ?? (resources === undefined ? undefined : { resources, publicCaPath: teamClaudeCaPath(opened.paths.cairnState) });
    if (gateway === undefined) throw new Error("No install record for the gateways on this Docker endpoint.");
    return { ...stopRun({ ...context, environment, adapter: adapter() }, { ...opened, gateway }, { count: 0 }), byId: true as const };
  }

  async function requireSourceCommitted(): Promise<HostRecordEntry> {
    const local = await requirePhase("old", "open", "started", "done");
    const authority = local.outcome === "open" ? await readHostStarted?.() : local;
    if (authority === undefined || !isSameMove(authority, entry) || (authority.outcome !== "started" && authority.outcome !== "done")) {
      throw new Error("Source removal requires a durably started move.");
    }
    return authority;
  }

  async function clearPackHelper(docker: ModelGatewayDockerAdapter, saved: GatewayMoveState | undefined, keep = false): Promise<void> {
    if (saved?.packHelper === undefined) return;
    const { name, sourceId } = saved.packHelper;
    const stays: GatewayMoveRefusal[] = [];
    await removeOwnedContainer(docker, name, sourceId, stays, true);
    if (stays.length > 0) throw Object.assign(new Error(stays.map(({ message }) => message).join(" ")), { code: "GATEWAY_LEFTOVER" });
    if ((await gatewayMoveOwnership(docker, "container", name, sourceId)).kind !== "missing") {
      throw Object.assign(new Error(`Could not confirm removal of container ${name}.`), { code: "GATEWAY_LEFTOVER" });
    }
    if (!keep) await saveGatewayMoveState(site, { ...saved, packHelper: undefined });
  }

  return {
    holdSource: (signal?: AbortSignal) => lock(async (opened) => {
      await requirePhase("old", "open");
      const saved = await readWithImageRecovery(site, adapter());
      const run = { ...runFor(opened.record, opened), signals: { get count() { return signal?.aborted ? 1 : 0; } } };
      signal?.throwIfAborted();
      await clearPackHelper(run.adapter, saved, true);
      let originalHeld = saved?.held;
      const save = (held: readonly HeldGateway[]) => {
        originalHeld ??= held;
        return saveGatewayMoveState(site, { ...saved, held: held.map(item => {
          const original = originalHeld?.find(prior => prior.id === item.id)?.wasDown;
          return original === undefined ? item : { ...item, wasDown: original };
        }) });
      };
      const result = await stopGatewaysForMove(run, save, saved?.held,
        codex => verifyHoldImage(run.adapter, codex, approvedImageId, signal));
      if (result.problems.length > 0) throw new Error(result.problems.join(" "));
      await save(result.held);
    }),
    // The consumer must finish reading before the install lock can be released.
    packSource: <Result>(inputs: PackSourceInputs, consume: (stream: Readable) => Promise<Result>) => lock(async (opened) => {
      await requireTransferPhase("old");
      const saved = await read();
      if (saved?.held === undefined || saved.held.length === 0) throw Object.assign(new Error("The durable source hold is missing."), { code: "GATEWAY_HOLD" });
      const { held } = saved;
      const run = runFor(opened.record, opened);
      let packHelper = saved.packHelper;
      const clean = (keep = false) => clearPackHelper(run.adapter, { ...saved, packHelper }, keep);
      await readGatewayEngine(run.adapter, inputs.signal);
      await clean(true);
      await confirmGatewayPackStop({ run, held, signal: inputs.signal });
      const stateDirectory = opened.paths.cairnState;
      const containers = await readHeldGatewayLaunch({ adapter: run.adapter, gateway: run.gateway, stateDirectory,
        signal: inputs.signal, codexGatewayImage: approvedImageId ?? inputs.connector?.codexGatewayImage }, held);
      const confirmOpen = async () => {
        await clean(true);
        await requireTransferPhase("old");
      };
      const stop = new AbortController();
      const signal = AbortSignal.any([inputs.signal, stop.signal]);
      const stream = new PassThrough();
      stream.once("close", () => { if (!stream.readableEnded) stop.abort(); });
      const sourceId = packHelper?.sourceId ?? containers[0]!.id;
      let pumping: Promise<void> | undefined;
      try {
        const packed = await packGateway({ ...inputs, approvedImageId, signal, run, volumeAdapter: run.context.adapter, held, containers, stateDirectory,
          claudeCaPath: run.gateway.publicCaPath, confirmOpen, includeLaunch: true, progress: line => opened.progress.write(`${line}\n`),
          journal: () => ({ sourceId, save: async name => {
            await clean(true);
            packHelper ??= { name, sourceId };
            await saveGatewayMoveState(site, { ...saved, packHelper });
            return packHelper.name;
          } }) });
        pumping = pipeline(packed, stream);
        const [result] = await Promise.all([consume(stream).then(result => {
          if (!stream.readableEnded) throw new Error("The gateway pack stream was not read to the end.");
          return result;
        }), pumping]);
        inputs.signal.throwIfAborted();
        return result;
      } catch (error) {
        stop.abort();
        stream.destroy();
        await Promise.allSettled([pumping]);
        await clean(true).catch((cleanup: unknown) => {
          const first = error instanceof Error ? error.message : String(error);
          const leftover = cleanup instanceof Error ? cleanup.message : String(cleanup);
          throw Object.assign(new Error(`${first} ${leftover}`, { cause: error }), { code: "GATEWAY_LEFTOVER" });
        });
        throw error;
      }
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
      if (saved?.packHelper !== undefined) await clearPackHelper(adapter(), saved, true);
      if (saved?.held === undefined) return finishSourceRelease();
      const paths = resolveHostInstallPaths(environment, entry.previousMachine!);
      const problems: string[] = [];
      const record = await readInstallRecord(paths.recordPath, problems);
      if (problems.length > 0) throw new Error(problems.join(" "));
      const released = await releaseGateways(runFor(record, { paths, clock: context.clock ?? admissionClock,
        progress: context.progress ?? bindInstallProgress() }), saved.held);
      for (const name of released.gone) context.print(`${name} is gone.`);
      if (released.problems.length > 0) throw new Error(released.problems.join(" "));
      await finishSourceRelease();

      async function finishSourceRelease() {
        if (saved?.packHelper !== undefined) await clearPackHelper(adapter(), saved, true);
        await clearGatewayMoveState(site);
      }
    },
    removeSource: (alsoRemove?: readonly string[]) => lock(async (opened) => {
      await requireSourceCommitted();
      const held = (await read())?.held;
      if (held === undefined) throw new Error("The durable source hold is missing.");
      return removeHeldGateways(runFor(opened.record, opened, true), held, alsoRemove);
    }),
    readSourceRemoval: () => lock(async (opened): Promise<SourceDisposition | undefined> => {
      const committed = await requireSourceCommitted();
      const held = (await read())?.held;
      if (held === undefined) return undefined;
      const { present } = await readStillStopped(runFor(opened.record, opened, true), held, "Source removal is unverified.");
      return present.some(({ entry: item }) => item.created) ? undefined : { kind: "removed", entry: committed };
    }),
    unpackStopped: (inputs: Omit<UnpackGatewayInputs, "adapter" | "save" | "leftovers" | "source" | "images" | "stateDirectory">,
      apply: typeof unpackGateway) => lock(async ({ paths, clock, progress }) => {
      await requireTransferPhase("new");
      const docker = adapter();
      const engine = await readGatewayEngine(limited(docker, clock), inputs.signal);
      let saved = await readWithImageRecovery(site, docker);
      if (approvedImageId !== undefined && (saved?.triedImage?.id !== approvedImageId
        || saved.triedImage.engine !== engine)) {
        throw new Error("The approved codex-lb image trial is missing on this Docker engine.");
      }
      if (saved?.containers !== undefined && saved.unpacked?.complete !== true) throw new Error("The saved containers have no completed unpack. Go back to clean up.");
      const persist = async (changes: Pick<GatewayMoveState, "unpacked" | "containers">) => {
        const next = { ...saved, ...changes };
        await saveGatewayMoveState(site, next);
        saved = { ...next, ...move, version: 1 };
      };
      const { values } = await installWait({ progress, heartbeat: true }, "unpacking and staging gateways", clock, () => apply({ ...inputs, approvedImageId, stateDirectory: paths.cairnState, adapter: docker, images: new Map(),
        ...(saved?.unpacked === undefined ? {} : { leftovers: saved.unpacked }), save: async unpacked => {
          if (unpacked.complete) await requireTransferPhase("new");
          await persist({ unpacked });
        } },
      async (plans, unpacked) => {
        await requireTransferPhase("new");
        await stageGatewayContainers(limited(docker, clock), plans, unpacked, saved?.containers ?? [], containers => persist({ containers }), inputs.signal);
        inputs.signal.throwIfAborted();
      }));
      return values;
    }),
    undoDestination: () => lock(async ({ clock, progress }) => {
      await requirePhase("new", "open", "went-back");
      const saved = await readWithImageRecovery(site, adapter(), id => context.print(`Could not remove trial image ${id}.`));
      let imageRemains = false;
      await installWait({ progress, heartbeat: true }, "undoing destination gateway changes", clock, async () => {
        const docker = limited(adapter(), clock);
        const stays: GatewayMoveRefusal[] = [];
        for (const container of saved?.containers ?? []) await removeOwnedContainer(docker, container.name, container.sourceId, stays);
        if (stays.length === 0 && saved?.unpacked !== undefined) stays.push(...await removeUnpacked(docker, saved.unpacked));
        if (stays.length > 0) throw new Error(stays.map(({ message }) => message).join(" "));
        await removeTriedCodexImage(docker, saved).catch((error: unknown) => {
          if (saved?.triedImage === undefined) throw error;
          imageRemains = true;
          context.print(`Could not remove trial image ${saved.triedImage.id}.`);
        });
      });
      if (imageRemains) await saveGatewayMoveState(site, { triedImage: saved?.triedImage });
      else await clearGatewayMoveState(site);
    }),
    startDestination: <Result>(start: (docker: ModelGatewayDockerAdapter) => Promise<Result>) => lock(async () => {
      await requirePhase("new", "started", "done");
      const source = await readSourceDisposition?.(entry);
      if (source === undefined || !isSameMove(source.entry, entry) || (source.entry.outcome !== "started" && source.entry.outcome !== "done") ||
        (source.kind === "owed" && (source.journal.recordAt !== entry.at ||
        source.journal.direction !== "forward" || !journalMatchesMove(source.journal, entry) || !roleMoveStarted(source.journal) || source.journal.summary?.oldCopyKept !== true ||
        !roleMoveHeldSource(source.journal)))) {
        throw new Error("Source removal has neither been verified nor recorded as owed.");
      }
      return start(adapter());
    }),
    clearCompleted: (side: "old" | "new", alsoRemove: readonly string[] = []) => lock(async (opened) => {
      await requirePhase(side, "done");
      const held = (await read())?.held;
      if (side === "old" && held !== undefined && held.length > 0) {
        const { present } = await readStillStopped(runFor(opened.record, opened, true), held, "Recovery state stays.");
        if (present.some(({ entry: item }) => item.created || alsoRemove.includes(item.name))) {
          throw new Error("Source containers still need removal.");
        }
        for (const { entry: item, state } of present) {
          const rename = state.name === item.name ? "" : `rename it to ${item.name}, then `;
          context.print(`Kept ${state.name} stopped. To restore its original Docker settings, ${rename}restore restart policy ${item.restart}.`);
        }
      }
      if (side === "old") await clearPackHelper(adapter(), await read());
      await clearGatewayMoveState(site);
    }),
  };
}
