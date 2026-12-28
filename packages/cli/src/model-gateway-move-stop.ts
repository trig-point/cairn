import type { ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_STOP_SECONDS } from "@cairn/contract/fleet";
import { installWait } from "./install-progress.ts";
import { GATEWAY_MOVE_OPEN, openGatewayMove } from "./model-gateway-record.ts";
import { answers, findForeign, isUp, names, problemOf, readServers, readState, saveStoppedFiles, startAndWait, stopAll, waitForClosing,
  type Server, type ServerState, type StopRun } from "./model-gateway-stop.ts";
import { docker, MoveProblem } from "./model-gateway-update.ts";

/** A gateway container as it was before a move blocked it. The caller keeps the list: release and removal need it. */
export type HeldGateway = Readonly<{
  id: string;
  name: string;
  /** As `docker update --restart` takes it. */
  restart: string;
  volume: string;
  /** False for a container its owner made. */
  created: boolean;
  /** It was down in the run that began at `startedAt`. A newer run drops this: release brings back what ran at the last stop. */
  wasDown?: Readonly<{ exitCode: number; startedAt: string }>;
  /** Absent on the sign-in helper. */
  server?: Readonly<{ kind: ModelBalancerId; port: number }>;
  /** When the run that was sent a stop signal began. That run never gets a second one. */
  stopping?: string;
  /** When the last run began, set once the stop is clean. Removal needs the list that has it. */
  startedAt?: string;
}>;

/** A held container has this name, so a start by name finds nothing. */
const heldGatewayName = (name: string): string => `${name}-moving`;

type Held = Readonly<{ entry: HeldGateway; state: ServerState; startedAt: string; retries: string }>;
type Stoppable = Readonly<{ entry: HeldGateway; server: Server; startedAt: string }>;
type StopResult = Readonly<{ held: readonly HeldGateway[]; problems: readonly string[] }>;

/**
 * Blocks every gateway container and stops them together. It never starts one.
 * `save` is called twice: with the list before the first Docker change, and with the `stopping` marks before the stop signal.
 * It must have made the list durable when it resolves; if it rejects, nothing after it happens.
 * The clean list is only returned, never passed to `save`: the caller stores it too, because removal needs it.
 * After the first call, a throw or a `problems` entry leaves that list to release. Pass the newest one as `saved` when this runs again.
 */
export async function stopGatewaysForMove(run: StopRun, save: (held: readonly HeldGateway[]) => Promise<void>,
  saved?: readonly HeldGateway[]): Promise<StopResult> {
  refuseOpenUpdate(run);
  const found = saved === undefined ? await findToHold(run) : await readHeld(run, saved);
  const foreign = await readForeign(run, found, true);
  if (foreign !== undefined) throw new MoveProblem(`${foreign.name} uses the gateway volume ${foreign.volume}. Remove it first.`);
  await refuseTakenNames(run, found);
  const held = found.map(asItRuns);
  await save(held);
  await installWait(run, "blocking the gateways", run.clock, async () => {
    for (const { entry, state } of found) {
      await docker(run.adapter, ["container", "update", "--restart", "no", entry.id], `Docker could not block ${entry.name}.`);
      const blocked = heldGatewayName(entry.name);
      if (state.name !== blocked) await docker(run.adapter, ["container", "rename", entry.id, blocked], `Docker could not rename ${entry.name}.`);
    }
  });
  const now = await readHeld(run, held);
  for (const { entry, state } of now) if (state.restart !== "no") throw new MoveProblem(`Docker could not block ${entry.name}.`);
  if (run.signals.count > 0) return { held, problems: ["Interrupted."] };
  for (const { entry, state } of now) {
    if (entry.server === undefined && isUp(state)) await docker(run.adapter, ["container", "stop", entry.id, "--time", "0"], "Docker could not stop the TeamClaude sign-in helper.");
  }
  const up = now.flatMap(({ entry, state, startedAt }) => entry.server !== undefined && isUp(state) ? [{ entry, startedAt, server: { ...entry.server, state } }] : []);
  const toStop = await waitForEarlierStops(run, up);
  // A mark without a signal would make the next call wait for nothing.
  if (run.signals.count > 0) return { held, problems: ["Interrupted."] };
  const marked = held.map((entry) => {
    const next = toStop.find((candidate) => candidate.entry.id === entry.id);
    return next === undefined ? entry : { ...entry, stopping: next.startedAt };
  });
  await save(marked);
  if (run.signals.count > 0) return { held: marked, problems: ["Interrupted."] };
  if (toStop.length > 0) await stopAll(run, toStop.map(({ server }) => server));
  return judgeStop(run, marked);
}

/** Waits for the servers that are closing already, and answers with those still to be told to stop. */
async function waitForEarlierStops(run: StopRun, up: readonly Stoppable[]): Promise<readonly Stoppable[]> {
  const signalled = up.filter(({ entry, startedAt }) => entry.stopping === startedAt);
  const others = up.filter((candidate) => !signalled.includes(candidate));
  // One that doesn't answer on its port may be closing after a stop by hand.
  const ended = await waitForClosing(run, others.map(({ server }) => server));
  if (signalled.length > 0) {
    await installWait(run, `waiting for ${names(signalled.map(({ server }) => server))} to close`, run.clock, async () => {
      const deadline = run.clock.now() + Math.max(...signalled.map(({ server }) => MODEL_GATEWAY_STOP_SECONDS[server.kind])) * 1000;
      while (run.clock.now() < deadline) {
        const states = await Promise.all(signalled.map(({ entry }) => readState(run.adapter, entry.id, true)));
        if (states.every((state) => typeof state === "object" && !isUp(state))) return;
        await run.clock.wait(1_000, new AbortController().signal);
      }
    });
  }
  return installWait(run, "checking the ports", run.clock, async () => {
    const live = others.filter(({ server }) => !ended.includes(server));
    const answering = await Promise.all(live.map(({ server }) => answers(run, server)));
    return live.filter((_candidate, index) => answering[index]);
  });
}

async function judgeStop(run: StopRun, held: readonly HeldGateway[]): Promise<StopResult> {
  const ended = await readHeld(run, held);
  const judged = ended.map(asItRuns);
  const problems = ended.flatMap(({ entry, state, startedAt }, index) => {
    if (entry.stopping !== undefined && entry.stopping !== startedAt) return [`${state.name} was started during the stop.`];
    if (isUp(state)) return [`${state.name} is still ${entry.server === undefined ? "running" : "closing"}.`];
    return entry.server === undefined || judged[index]!.wasDown !== undefined ? [] : problemOf({ server: { ...entry.server, state }, state });
  });
  if (run.signals.count > 0) problems.push("Interrupted.");
  if (problems.length > 0) return { held: judged, problems };
  const flushed = await saveStoppedFiles(run, ended);
  if (run.signals.count > 0) return { held: judged, problems: ["Interrupted."] };
  if (flushed.problems !== undefined) return { held: judged, problems: flushed.problems };
  // Saving can take a minute, so the volumes are checked after it.
  const foreign = await readForeign(run, ended, true);
  // One can have started and ended while the files were saved.
  const later = await readHeld(run, held);
  const rerun = later.flatMap(({ state, startedAt }, index) => startedAt === ended[index]!.startedAt ? [] : [`${state.name} was started during the stop.`]);
  if (run.signals.count > 0) return { held: judged, problems: ["Interrupted."] };
  if (foreign !== undefined) return { held: judged, problems: [`${foreign.name} uses the gateway volume ${foreign.volume}.`] };
  if (rerun.length > 0) return { held: judged, problems: rerun };
  // The runs that were judged, so removal refuses one that began later.
  return { held: judged.map((entry, index) => ({ ...entry, startedAt: ended[index]!.startedAt })), problems: [] };
}

/** Gives each container its name and restart policy back, then starts those that ran. Safe to run again. */
export async function releaseGateways(run: StopRun, held: readonly HeldGateway[]): Promise<readonly string[]> {
  refuseOpenUpdate(run);
  const { found, gone } = await readPresent(run, held);
  const foreign = await readForeign(run, found, false);
  if (foreign !== undefined) throw new MoveProblem(`${foreign.name} uses the gateway volume ${foreign.volume}. Stop it first.`);
  const failed = new Map<string, string>();
  await installWait(run, "releasing the gateways", run.clock, async () => {
    for (const { entry, state } of found) {
      try {
        if (state.name !== entry.name) await docker(run.adapter, ["container", "rename", entry.id, entry.name], `Docker could not rename ${state.name}.`);
        await docker(run.adapter, ["container", "update", "--restart", entry.restart, entry.id], `Docker could not release ${entry.name}.`);
      } catch (error) {
        if (!(error instanceof MoveProblem)) throw error;
        failed.set(entry.id, error.message);
      }
    }
  });
  const released = found.flatMap(({ entry }) => failed.has(entry.id) ? [] : [entry]);
  const servers: Server[] = (await readPresent(run, released)).found.flatMap((read) => {
    const { server, wasDown } = asItRuns(read);
    return server !== undefined && wasDown === undefined ? [{ ...server, state: read.state }] : [];
  });
  const problems = [...gone.map((name) => `${name} is gone.`), ...failed.values()];
  if (servers.length === 0) return problems;
  // A stop that hit its limit can still be closing a server that Docker calls running.
  const ended = await waitForClosing(run, servers.filter((server) => isUp(server.state)));
  const silent = await startAndWait(run, servers.filter((server) => !isUp(server.state) || ended.includes(server)), servers);
  return silent.length > 0 ? [...problems, `No answer from: ${names(silent)}.`] : problems;
}

/**
 * Removes the held containers Cairn made, and an owner's only when `alsoRemove` has its name. Volumes stay.
 * One that has run since the stop refuses them all, and one that no longer has its held name stays.
 */
export async function removeHeldGateways(run: StopRun, held: readonly HeldGateway[], alsoRemove: readonly string[] = []): Promise<Readonly<{ left: readonly string[] }>> {
  refuseOpenUpdate(run);
  return installWait(run, "removing the old gateways", run.clock, async () => {
    const { present } = await readStillStopped(run, held, "Nothing was removed.");
    const removed = present.filter(({ entry, state }) => (entry.created || alsoRemove.includes(entry.name)) && state.name === heldGatewayName(entry.name));
    // Without --force Docker refuses one that started since the check, and without --volumes it keeps the data.
    for (const { entry, state } of removed) await docker(run.adapter, ["container", "rm", entry.id], `Docker could not remove ${state.name}.`);
    return { left: present.filter((candidate) => !removed.includes(candidate)).map(({ state }) => state.name) };
  });
}

/** Reads only. Throws unless every held container that is still there is down, in the run that was stopped. */
export async function readStillStopped(run: StopRun, held: readonly HeldGateway[], consequence: string):
  Promise<Readonly<{ present: readonly Readonly<{ entry: HeldGateway; state: ServerState }>[]; gone: readonly string[] }>> {
  const present: Readonly<{ entry: HeldGateway; state: ServerState }>[] = [];
  const gone: string[] = [];
  for (const entry of held) {
    const state = await readState(run.adapter, entry.id, true);
    if (state === "gone") { gone.push(entry.name); continue; }
    if (state === undefined) throw new MoveProblem(`${entry.name} could not be checked.`);
    if (entry.startedAt === undefined) throw new MoveProblem(`The stop was not finished. ${consequence}`);
    if (isUp(state) || (await readRun(run, entry.id)).startedAt !== entry.startedAt) throw new MoveProblem(`${state.name} has run since the stop. ${consequence}`);
    present.push({ entry, state });
  }
  return { present, gone };
}

function refuseOpenUpdate(run: StopRun): void {
  if (openGatewayMove(run.gateway)) throw new MoveProblem(GATEWAY_MOVE_OPEN);
}

/** The entry without `wasDown` once the container is up or has begun another run. */
function asItRuns({ entry, state, startedAt }: Held): HeldGateway {
  const { wasDown, ...rest } = entry;
  return wasDown !== undefined && (isUp(state) || wasDown.startedAt !== startedAt) ? rest : entry;
}

const readForeign = (run: StopRun, found: readonly Held[], stoppedToo: boolean) =>
  installWait(run, "checking the gateway volumes", run.clock, () => findForeign(run, found.map(({ state }) => state), stoppedToo));

async function findToHold(run: StopRun): Promise<readonly Held[]> {
  const { servers, helpers, gone } = await readServers(run);
  if (gone.length > 0) throw new MoveProblem(`${gone.join(", ")} is gone. Nothing was stopped.`);
  const states = [...helpers.map((state) => ({ state, server: undefined })), ...servers.map(({ state, kind, port }) => ({ state, server: { kind, port } }))];
  return installWait(run, "reading the gateways", run.clock, () => Promise.all(states.map(async ({ state, server }) => {
    // Without the saved list its own name and restart policy are lost.
    if (state.name.endsWith(heldGatewayName(""))) throw new MoveProblem(`${state.name} is still held by an earlier move.`);
    const { retries, startedAt } = await readRun(run, state.id);
    const restart = state.restart === "on-failure" && retries !== "0" ? `${state.restart}:${retries}` : state.restart || "no";
    const recorded = run.gateway.resources.flatMap((resource) => resource.kind === "container" ? [resource] : []);
    const own = recorded.find((resource) => resource.created && resource.containerId === state.id);
    const volume = (own ?? recorded.find((resource) => resource.name === state.name))!.volume;
    const entry = { id: state.id, name: state.name, restart, volume, created: own !== undefined,
      ...!isUp(state) && { wasDown: { exitCode: state.exitCode, startedAt } }, ...server && { server } };
    return { state, startedAt, retries, entry };
  })));
}

async function refuseTakenNames(run: StopRun, found: readonly Held[]): Promise<void> {
  await installWait(run, "checking the names", run.clock, async () => {
    for (const { entry, state } of found) {
      const blocked = heldGatewayName(entry.name);
      if (state.name === blocked) continue;
      const listed = await docker(run.adapter, ["container", "ls", "--all", "--filter", `name=^/${blocked}$`, "--format", "{{.Names}}"], "Docker could not be read.");
      if (listed.stdout.trim() !== "") throw new MoveProblem(`A container named ${blocked} is already there. Remove it first.`);
    }
  });
}

async function readPresent(run: StopRun, held: readonly HeldGateway[]): Promise<Readonly<{ found: readonly Held[]; gone: readonly string[] }>> {
  return installWait(run, "reading the gateways", run.clock, async () => {
    const read = await Promise.all(held.map(async (entry) => {
      const state = await readState(run.adapter, entry.id, true);
      if (state === undefined) throw new MoveProblem(`${entry.name} could not be checked.`);
      return state === "gone" ? entry.name : { entry, state, ...await readRun(run, entry.id) };
    }));
    return { found: read.filter((item) => typeof item !== "string"), gone: read.filter((item) => typeof item === "string") };
  });
}

async function readHeld(run: StopRun, held: readonly HeldGateway[]): Promise<readonly Held[]> {
  const { found, gone } = await readPresent(run, held);
  if (gone.length > 0) throw new MoveProblem(`${gone.join(", ")} is gone.`);
  return found;
}

async function readRun(run: StopRun, id: string): Promise<Readonly<{ retries: string; startedAt: string }>> {
  const read = await docker(run.adapter, ["container", "inspect", "--format", "{{.HostConfig.RestartPolicy.MaximumRetryCount}}|{{.State.StartedAt}}", id], "Docker could not be read.");
  const [retries, startedAt] = read.stdout.trim().split("|");
  if (!retries || !startedAt) throw new MoveProblem("Docker could not be read.");
  return { retries, startedAt };
}
