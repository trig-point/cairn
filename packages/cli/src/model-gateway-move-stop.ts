import type { ModelBalancerId } from "@cairn/contract/config";
import { installWait } from "./install-progress.ts";
import { findForeign, isUp, names, problemOf, readServers, readState, saveStoppedFiles, startAndWait, stopAll, waitForClosing,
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
  /** It was already down before the stop, so its end isn't judged and release leaves it down. */
  wasDown?: Readonly<{ exitCode: number }>;
  /** Absent on the sign-in helper. */
  server?: Readonly<{ kind: ModelBalancerId; port: number }>;
  /** When its last run began, set once the stop is clean. */
  startedAt?: string;
}>;

/** A held container has this name, so a start by name finds nothing. */
export const heldGatewayName = (name: string): string => `${name}-moving`;

type Held = Readonly<{ entry: HeldGateway; state: ServerState }>;

/**
 * Blocks every gateway container and stops them together. It never starts one.
 * `save` must have made the list durable when it resolves: no Docker change comes before that, and none if it rejects.
 * After it, a throw or a `problems` entry leaves that list to release. Pass it as `saved` when this runs again.
 */
export async function stopGatewaysForMove(run: StopRun, save: (held: readonly HeldGateway[]) => Promise<void>,
  saved?: readonly HeldGateway[]): Promise<Readonly<{ held: readonly HeldGateway[]; problems: readonly string[] }>> {
  const found = saved === undefined ? await findToHold(run) : await readHeld(run, saved);
  const foreign = await findForeign(run, found.map(({ state }) => state), true);
  if (foreign !== undefined) throw new MoveProblem(`${foreign.name} uses the gateway volume ${foreign.volume}. Remove it first.`);
  await refuseTakenNames(run, found);
  const held = found.map(({ entry }) => entry);
  await save(held);
  await installWait(run, "blocking the gateways", run.clock, async () => {
    for (const { entry, state } of found) {
      await docker(run.adapter, ["container", "update", "--restart", "no", entry.id], `Docker could not block ${entry.name}.`);
      const blocked = heldGatewayName(entry.name);
      if (state.name !== blocked) await docker(run.adapter, ["container", "rename", entry.id, blocked], `Docker could not rename ${entry.name}.`);
    }
  });
  const now = await readHeld(run, held);
  for (const { entry, state } of now) {
    if (entry.server === undefined && isUp(state)) await docker(run.adapter, ["container", "stop", entry.id, "--time", "0"], "Docker could not stop the TeamClaude sign-in helper.");
  }
  const up = now.flatMap(({ entry, state }) => entry.server !== undefined && isUp(state) ? [{ ...entry.server, state }] : []);
  if (up.length > 0) await stopAll(run, up);
  return judgeStop(run, held);
}

async function judgeStop(run: StopRun, held: readonly HeldGateway[]): Promise<Readonly<{ held: readonly HeldGateway[]; problems: readonly string[] }>> {
  const ended = await readHeld(run, held);
  const problems = ended.flatMap(({ entry, state }) => {
    if (isUp(state)) return [`${state.name} is still running.`];
    return entry.server === undefined || entry.wasDown !== undefined ? [] : problemOf({ server: { ...entry.server, state }, state });
  });
  if (run.signals.count > 0) problems.push("Interrupted.");
  if (problems.length > 0) return { held, problems };
  const flushed = await saveStoppedFiles(run, ended);
  if (run.signals.count > 0) return { held, problems: ["Interrupted."] };
  if (flushed.problems !== undefined) return { held, problems: flushed.problems };
  // Saving can take a minute, so the volumes are checked after it.
  const foreign = await findForeign(run, ended.map(({ state }) => state), true);
  if (foreign !== undefined) return { held, problems: [`${foreign.name} uses the gateway volume ${foreign.volume}.`] };
  return { held: await Promise.all(held.map(async (entry) => ({ ...entry, startedAt: (await readRun(run, entry.id)).startedAt }))), problems: [] };
}

/** Gives each container its name and restart policy back, then starts those that ran. Safe to run again. */
export async function releaseGateways(run: StopRun, held: readonly HeldGateway[]): Promise<readonly string[]> {
  const found = await readHeld(run, held);
  const foreign = await findForeign(run, found.map(({ state }) => state));
  if (foreign !== undefined) throw new MoveProblem(`${foreign.name} uses the gateway volume ${foreign.volume}. Stop it first.`);
  await installWait(run, "releasing the gateways", run.clock, async () => {
    for (const { entry, state } of found) {
      if (state.name !== entry.name) await docker(run.adapter, ["container", "rename", entry.id, entry.name], `Docker could not rename ${state.name}.`);
      await docker(run.adapter, ["container", "update", "--restart", entry.restart, entry.id], `Docker could not release ${entry.name}.`);
    }
  });
  const servers: Server[] = (await readHeld(run, held)).flatMap(({ entry, state }) => entry.server !== undefined && entry.wasDown === undefined ? [{ ...entry.server, state }] : []);
  if (servers.length === 0) return [];
  // A stop that hit its limit can still be closing a server that Docker calls running.
  const ended = await waitForClosing(run, servers.filter((server) => isUp(server.state)));
  const silent = await startAndWait(run, servers.filter((server) => !isUp(server.state) || ended.includes(server)), servers);
  return silent.length > 0 ? [`No answer from: ${names(silent)}.`] : [];
}

/**
 * Removes the held containers Cairn made, and an owner's only when `alsoRemove` has its name. Volumes stay.
 * One that has run since the stop refuses them all.
 */
export async function removeHeldGateways(run: StopRun, held: readonly HeldGateway[], alsoRemove: readonly string[] = []): Promise<Readonly<{ left: readonly string[] }>> {
  const removable = ({ created, name }: HeldGateway) => created || alsoRemove.includes(name);
  return installWait(run, "removing the old gateways", run.clock, async () => {
    const present: HeldGateway[] = [];
    for (const entry of held.filter(removable)) {
      const state = await readState(run.adapter, entry.id, true);
      if (state === "gone") continue;
      if (state === undefined) throw new MoveProblem(`${entry.name} could not be checked.`);
      if (entry.startedAt === undefined || isUp(state) || (await readRun(run, entry.id)).startedAt !== entry.startedAt) {
        throw new MoveProblem(`${state.name} has run since the stop. Nothing was removed.`);
      }
      present.push(entry);
    }
    // Without --force Docker refuses one that started since the check, and without --volumes it keeps the data.
    for (const entry of present) await docker(run.adapter, ["container", "rm", entry.id], `Docker could not remove ${heldGatewayName(entry.name)}.`);
    return { left: held.filter((entry) => !removable(entry)).map(({ name }) => heldGatewayName(name)) };
  });
}

async function findToHold(run: StopRun): Promise<readonly Held[]> {
  const { servers, helpers, gone } = await readServers(run);
  if (gone.length > 0) throw new MoveProblem(`${gone.join(", ")} is gone. Nothing was stopped.`);
  const states = [...helpers.map((state) => ({ state, server: undefined })), ...servers.map(({ state, kind, port }) => ({ state, server: { kind, port } }))];
  return Promise.all(states.map(async ({ state, server }) => {
    // Without the saved list its own name and restart policy are lost.
    if (state.name.endsWith(heldGatewayName(""))) throw new MoveProblem(`${state.name} is still held by an earlier move.`);
    const { retries } = await readRun(run, state.id);
    const restart = state.restart === "on-failure" && retries !== "0" ? `${state.restart}:${retries}` : state.restart || "no";
    const created = run.gateway.resources.some((resource) => resource.kind === "container" && resource.created && resource.containerId === state.id);
    return { state, entry: { id: state.id, name: state.name, restart, volume: state.volumes[0]!, created, ...!isUp(state) && { wasDown: { exitCode: state.exitCode } }, ...server && { server } } };
  }));
}

async function refuseTakenNames(run: StopRun, found: readonly Held[]): Promise<void> {
  for (const { entry, state } of found) {
    const blocked = heldGatewayName(entry.name);
    if (state.name === blocked) continue;
    const listed = await docker(run.adapter, ["container", "ls", "--all", "--filter", `name=^/${blocked}$`, "--format", "{{.Names}}"], "Docker could not be read.");
    if (listed.stdout.trim() !== "") throw new MoveProblem(`A container named ${blocked} is already there. Remove it first.`);
  }
}

async function readHeld(run: StopRun, held: readonly HeldGateway[]): Promise<readonly Held[]> {
  return Promise.all(held.map(async (entry) => {
    const state = await readState(run.adapter, entry.id, true);
    if (typeof state !== "object") throw new MoveProblem(state === "gone" ? `${entry.name} is gone.` : `${entry.name} could not be checked.`);
    return { entry, state };
  }));
}

async function readRun(run: StopRun, id: string): Promise<Readonly<{ retries: string; startedAt: string }>> {
  const read = await docker(run.adapter, ["container", "inspect", "--format", "{{.HostConfig.RestartPolicy.MaximumRetryCount}}|{{.State.StartedAt}}", id], "Docker could not be read.");
  const [retries, startedAt] = read.stdout.trim().split("|");
  if (!retries || !startedAt) throw new MoveProblem("Docker could not be read.");
  return { retries, startedAt };
}
