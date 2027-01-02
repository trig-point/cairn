import { probeBalancerPort } from "@cairn/connector";
import { MODEL_BALANCER_IDS, resolveConfigFilePath, type ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_STOP_SECONDS } from "@cairn/contract/fleet";
import { readGatewayMoveRefusal, readGatewayStanding, readGatewayUnreadable, UnreadableHostFile } from "@cairn/contract/host-record";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installWait, type InstallProgress } from "./install-progress.ts";
import { readGatewayStopMarkers } from "./gateway-move-state.ts";
import { configuredGatewayDockerEndpoint } from "./gateway-docker-endpoint.ts";
import { confirmLogin, createModelGatewayDockerAdapter, dockerAvailable, teamClaudeCaPath, TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS, terminalLoginPrompt } from "./model-gateway-install.ts";
import { gatewayMoveKind, gatewayMoveOpen, openGatewayMove, type GatewayMove, type ModelGatewayContainerRecord, type ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { ownAddress, recordedGateway } from "./uninstall-gateway.ts";
import { docker, limited, MoveProblem, reason, survivingSignals, whileInterruptible, withGatewayRecord, type GatewayUpdateContext, type OpenedRecord } from "./model-gateway-update.ts";

const STOP = "cairn model-gateway stop";
const START = "cairn model-gateway start";
class NotAgreed extends MoveProblem {}
class OpenGatewayUpdate extends MoveProblem {
  public readonly command: string;
  public constructor(move: GatewayMove) {
    const { command, message } = gatewayMoveOpen(move);
    super(message);
    this.command = command;
  }
}
/** No recorded server was found. `removed` when Docker lists none of them any more. */
class NoServers extends MoveProblem {
  public readonly removed: readonly string[] | undefined;
  public constructor(removed: readonly string[] | undefined) {
    super("No gateway server is here.");
    this.removed = removed;
  }
}
const PORT_CHECK_MILLISECONDS = 3_000;
const NOTHING_STOPPED = "Nothing was stopped. Do not stop WSL.";
const NO_GATEWAY_STOPPED = "No gateway was stopped. Do not stop WSL.";
const STOP_UNKNOWN = "Do not stop WSL.";
const POLL_MILLISECONDS = 1_000;

type AnswerProbe = (kind: ModelBalancerId, port: number, timeoutMilliseconds: number) => Promise<boolean>;
export type GatewayStopContext = Pick<GatewayUpdateContext, "environment" | "print" | "adapter" | "stdinIsTerminal" | "loginPrompt" | "clock" | "progress">
  & Readonly<{ probe?: AnswerProbe; dockerAt?: (host: string | undefined) => ModelGatewayDockerAdapter }>;

export type ServerState = Readonly<{ id: string; name: string; restart: string; status: string; exitCode: number; outOfMemory: boolean; volumes: readonly string[] }>;
export type Server = Readonly<{ kind: ModelBalancerId; port: number; state: ServerState; owners?: true }>;
type StoppedServer = Readonly<{ server: Server; state: ServerState | undefined }>;
export type StopRun = Readonly<{
  context: GatewayStopContext;
  gateway: ModelGatewayInstallRecord;
  /** Each call has a limit, and one that Ctrl+C ended is made again. */
  adapter: ModelGatewayDockerAdapter;
  clock: AdmissionClock;
  progress: InstallProgress;
  elapsed: true;
  signals: { count: number };
  /** What a failed stop says last, as far as it has got. */
  failed: { line: string };
  /** A move renames containers, so a recorded ID finds one Cairn didn't make too. */
  byId?: true;
  /** Set with more than one Docker: the go-ahead waits here until every one has closed. */
  goAhead?: { inWsl: boolean };
}>;

export async function runModelGatewayStopCommand(argumentsList: readonly string[], context: GatewayStopContext): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await stopOrStart(argumentsList, context);
    return exitCode;
  } finally {
    await emitCommandRun("model-gateway-stop.ts", started, exitCode, context.environment);
  }
}

async function stopOrStart([verb, ...flags]: readonly string[], context: GatewayStopContext): Promise<number> {
  const stopping = verb === "stop";
  const agreed = stopping && flags[0] === "--yes";
  if (flags.length > (agreed ? 1 : 0)) {
    context.print(`Usage: ${stopping ? `${STOP} [--yes]` : START}`);
    return 2;
  }
  const signals = { count: 0 };
  const failed = { line: NOTHING_STOPPED };
  try {
    return await withGatewayRecord(context, stopping ? STOP : START, async ({ record, paths, clock, progress }) => {
      if (stopping && await closedHere(context)) return await stopEverywhere(context, record, { paths, clock, progress }, agreed, signals, failed);
      if (record.modelGateway === undefined) throw new MoveProblem("No gateway is installed here.");
      const open = openGatewayMove(record.modelGateway);
      if (open !== undefined) throw new OpenGatewayUpdate(open);
      const run = stopRun(context, { gateway: record.modelGateway, clock, progress }, signals, failed);
      return stopping ? await stop(run, agreed) : await start(run);
    }, stopping ? "stop" : "change");
  } catch (error) {
    return printFailure(error, stopping, failed, context);
  }
}

/** Where another machine carries the gateways, the ones a move left here are stopped too, each through its own Docker. */
async function stopEverywhere(context: GatewayStopContext, record: InstallRecord, { paths, clock, progress }: Omit<OpenedRecord, "record">,
  agreed: boolean, signals: StopRun["signals"], failed: StopRun["failed"]): Promise<number> {
  const dockerAt = context.dockerAt ?? ((host) => createModelGatewayDockerAdapter(process.platform, undefined, undefined, undefined, undefined, () => host));
  const presentHost = presentDockerHost(context.environment);
  const { gateway, keptGateways } = recordedGateway(record, teamClaudeCaPath(paths.cairnState), presentHost, dockerAt);
  const targets = [...gateway === undefined ? [] : [{ gateway: withUpdateContainers(gateway), docker: context.adapter }], ...keptGateways]
    .filter((target) => target.gateway.resources.some((resource) => resource.kind === "container"));
  if (targets.length === 0) throw new MoveProblem("No gateway is installed here.");
  const goAhead = targets.length > 1 ? { inWsl: false } : undefined;
  let exitCode = 0;
  for (const [index, target] of targets.entries()) {
    failed.line = NOTHING_STOPPED;
    const run: StopRun = { ...stopRun({ ...context, adapter: target.docker }, { gateway: target.gateway, clock, progress }, signals, failed), byId: true, ...goAhead === undefined ? {} : { goAhead } };
    exitCode = Math.max(exitCode, await stopOne(run, agreed, { only: targets.length === 1, first: index === 0 }));
    if (signals.count > 0) break;
  }
  if (goAhead !== undefined) exitCode = await printGoAhead(context, goAhead.inWsl, exitCode !== 0 || signals.count > 0);
  return signals.count > 0 ? 1 : exitCode;
}

function presentDockerHost(environment: GatewayStopContext["environment"]): string | undefined {
  try { return configuredGatewayDockerEndpoint(environment); }
  catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    throw new MoveProblem(`Can't read ${resolveConfigFilePath(environment)}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/** One of several Dockers: its failure is named and the others go on. */
async function stopOne(run: StopRun, agreed: boolean, { only, first }: Readonly<{ only: boolean; first: boolean }>): Promise<number> {
  try { return await stop(run, agreed); }
  catch (error) {
    if (only || error instanceof NotAgreed && first) throw error;
    if (error instanceof NoServers && error.removed !== undefined && await findForeign(run, []) === undefined) {
      for (const name of error.removed) run.context.print(`${name} is gone.`);
      return 0;
    }
    run.context.print(`Docker at ${ownAddress(run.context.adapter) ?? "this computer"}: ${reason(error, "The gateway stop failed.")}`);
    return 1;
  }
}

async function printGoAhead(context: GatewayStopContext, inWsl: boolean, failed: boolean): Promise<number> {
  const unread = await readGatewayUnreadable(context.environment);
  if (unread !== undefined) context.print(unread);
  if (failed || unread !== undefined) {
    context.print(STOP_UNKNOWN);
    return 1;
  }
  const refusal = await readGatewayMoveRefusal(context.environment);
  if (refusal !== undefined) context.print(refusal);
  context.print(inWsl ? "You can stop WSL now." : "Gateways stopped.");
  return 0;
}

/** An unfinished update no longer matters where nothing starts again: both its containers are stopped, and the record keeps it. */
function withUpdateContainers(gateway: ModelGatewayInstallRecord): ModelGatewayInstallRecord {
  const move = openGatewayMove(gateway);
  if (move === undefined) return gateway;
  const kind = gatewayMoveKind(move);
  const ids = [move.oldId, ...move.newId === undefined ? [] : [move.newId]];
  const server = gateway.resources.find((entry) => entry.kind === "container" && ids.includes(entry.containerId ?? ""))
    ?? gateway.resources.find((entry) => entry.kind === "container" && entry.name === MODEL_GATEWAY_CONTAINER_NAMES[kind]);
  if (server?.kind !== "container") return gateway;
  return { ...gateway, resources: [...gateway.resources.filter((entry) => entry !== server), ...ids.map((containerId) => ({ ...server, containerId }))] };
}

async function printFailure(error: unknown, stopping: boolean, failed: StopRun["failed"], context: GatewayStopContext): Promise<number> {
  const problem = reason(error, `The gateway ${stopping ? "stop" : "start"} failed.`);
  const refusal = stopping ? await readGatewayMoveRefusal(context.environment) : undefined;
  // The gate refuses the update that an unfinished one names, so the move comes first.
  if (refusal !== undefined && error instanceof OpenGatewayUpdate) {
    context.print(refusal);
    context.print(`Then run: ${error.command}`);
  } else {
    context.print(problem);
    if (refusal !== undefined) context.print(refusal);
  }
  if (stopping) context.print(failed.line === STOP_UNKNOWN && refusal === undefined ? `${STOP_UNKNOWN} Run: ${START}` : failed.line);
  return 1;
}

/** The caller holds the run lock, and counts Ctrl+C in `signals`. */
export function stopRun(context: GatewayStopContext, { gateway, clock, progress }: Pick<StopRun, "gateway" | "clock" | "progress">,
  signals: StopRun["signals"], failed: StopRun["failed"] = { line: NOTHING_STOPPED }): StopRun {
  const adapter = survivingSignals({ context: { adapter: limited(context.adapter, clock) }, signals });
  return { context, gateway, adapter, clock, progress, elapsed: true, signals, failed };
}

export const names = (servers: readonly Server[]) => servers.map((server) => server.state.name).join(", ");
export const isUp = (state: ServerState) => ["running", "paused", "restarting", "removing"].includes(state.status);
const endedBadly = (state: ServerState) => state.outOfMemory || state.exitCode !== 0;
/** Read each time: a move can open while the question waits. During one, or with an unreadable record, nothing is started. */
const staysDown = async ({ environment }: GatewayStopContext) => await readGatewayMoveRefusal(environment) !== undefined;

const closedHere = async ({ environment }: GatewayStopContext) => (await readGatewayStanding(environment)).kind === "closed";

/** Docker starts an `always` container again after a restart of the computer, even a stopped one. */
export async function blockRestart(run: StopRun, { id, name }: Readonly<{ id: string; name: string }>): Promise<void> {
  await docker(run.adapter, ["container", "update", "--restart", "no", id], `Docker could not block ${name}.`);
}

async function stop(run: StopRun, agreed: boolean): Promise<number> {
  const { print } = run.context;
  const first = await readServers(run);
  await refuseForeignContainers(run, first);
  for (const name of first.gone) print(`${name} is gone.`);
  const asked = first.servers.filter((server) => isUp(server.state));
  if (asked.length > 0 && !agreed) await consent(run.context, asked);
  return whileInterruptible(run, async () => {
    const helpers = first.helpers.filter(isUp);
    if (helpers.length > 0) {
      run.failed.line = NO_GATEWAY_STOPPED;
      await installWait(run, "stopping the sign-in helper", run.clock, async () => {
        for (const { id } of helpers) await docker(run.adapter, ["container", "stop", id, "--time", "0"], "Docker could not stop the TeamClaude sign-in helper.");
      });
    }
    // The question can wait for long, so what runs is read again. With nothing up nobody was asked, and nothing is stopped.
    const now = asked.length === 0 ? first : await readServers(run);
    if (now !== first) await refuseForeignContainers(run, now);
    if (run.signals.count > 0) throw new MoveProblem("Interrupted.");
    const { servers } = now;
    // Another machine carries the gateways, so these must not come back with the computer.
    if (await closedHere(run.context)) for (const { state, owners } of servers) {
      await blockRestart(run, state);
      // Cairn sets its own containers back at the next start; an owner's is theirs to set back.
      if (owners && state.restart !== "no") print(`To restore its restart policy: ${run.context.adapter.commandPrefix ?? "docker"} update --restart ${state.restart} ${state.name}`);
    }
    const looping = servers.filter((server) => server.state.status === "restarting");
    const ran = servers.filter((server) => isUp(server.state) && !looping.includes(server));
    const up = [...ran, ...looping];
    for (const { state } of servers) if (!isUp(state) && endedBadly(state)) print(`${state.name} was already down (exit code ${state.exitCode}).`);
    if (up.length === 0) return finish(run, [], servers, { ended: [], closing: [] });
    if (!await staysDown(run.context)) print(`If this is interrupted, run: ${START}`);
    const signalled = await closingFromMove(run, up);
    if (run.signals.count > 0) throw new MoveProblem("Interrupted.");
    run.failed.line = STOP_UNKNOWN;
    const stopped = await stopAll(run, up, signalled);
    if (looping.length > 0) print(`Kept restarting, not checked: ${names(looping)}.`);
    return finish(run, ran, servers, stopped);
  });
}

async function consent({ print, stdinIsTerminal, loginPrompt }: GatewayStopContext, up: readonly Server[]): Promise<void> {
  if (!(stdinIsTerminal ?? process.stdin.isTTY === true)) throw new NotAgreed("Add --yes to run without a terminal.");
  print("Requests through the gateways fail until they run again.");
  if (!await confirmLogin(`Stop ${names(up)}? [y/N] `, loginPrompt ?? terminalLoginPrompt, undefined, false)) throw new NotAgreed("Not confirmed.");
}

async function closingFromMove(run: StopRun, servers: readonly Server[]): Promise<ReadonlySet<string>> {
  const marks = await readGatewayStopMarkers(run.context.environment, ownAddress(run.context.adapter) ?? null).catch((error: unknown) => {
    if (error instanceof UnreadableHostFile) throw new MoveProblem(error.message, { cause: error });
    throw error;
  });
  if (marks.size === 0) return new Set();
  const closing = await installWait(run, "checking saved stop signals", run.clock, () =>
    Promise.all(servers.map(async ({ state: { id } }) => marks.has(id) && marks.get(id) === (await readContainerRun(run, id)).startedAt ? [id] : [])));
  return new Set(closing.flat());
}
export async function readContainerRun(run: StopRun, id: string): Promise<Readonly<{ retries: string; startedAt: string }>> {
  const read = await docker(run.adapter, ["container", "inspect", "--format", "{{.HostConfig.RestartPolicy.MaximumRetryCount}}|{{.State.StartedAt}}", id], "Docker could not be read.");
  const [retries, startedAt] = read.stdout.trim().split("|");
  if (!retries || !startedAt) throw new MoveProblem("Docker could not be read.");
  return { retries, startedAt };
}
type Stopped = Readonly<{ ended: readonly StoppedServer[]; closing: readonly Server[] }>;

/** One stop for all of them. Never a second in one run: another SIGTERM can end TeamClaude at once, with code 0. codex-lb goes on closing. */
export async function stopAll(run: StopRun, up: readonly Server[], signalled?: ReadonlySet<string>): Promise<Stopped> {
  const limit = Math.max(...up.map((server) => MODEL_GATEWAY_STOP_SECONDS[server.kind])) * 1000;
  return installWait(run, `closing ${names(up)}`, run.clock, async () => {
    const deadline = run.clock.now() + limit;
    // With no time limit Docker never kills a server, and it finishes the stop after its client is gone.
    const pending = up.map(({ state }) => state.id).filter(id => !signalled?.has(id));
    const confirmed = pending.length > 0 && (await docker(limited(run.context.adapter, run.clock, limit),
      ["container", "stop", "--time", "-1", ...pending], undefined)).exitCode === 0;
    while (true) {
      const read = await Promise.all(up.map(async (server) => ({ server, state: await readState(run.adapter, server.state.id, true) })));
      if (run.clock.now() >= deadline || read.every(({ state }) => typeof state === "object" && !isUp(state))) {
        const now = read.map(({ server, state }) => ({ server, state: typeof state === "object" ? state : undefined }));
        const closing = now.filter(({ state, server }) => state === undefined ? !confirmed || signalled?.has(server.state.id) : isUp(state));
        return { ended: now.filter((entry) => !closing.includes(entry)), closing: closing.map(({ server }) => server) };
      }
      await run.clock.wait(POLL_MILLISECONDS, new AbortController().signal);
    }
  });
}

/** Says whether every server closed cleanly; if not, starts again those that ran and have ended. */
async function finish(run: StopRun, ran: readonly Server[], servers: readonly Server[], { ended, closing }: Stopped): Promise<number> {
  const { print } = run.context;
  const judged = ended.filter(({ server }) => ran.includes(server));
  const problems = judged.flatMap(problemOf);
  if (problems.length === 0 && closing.length === 0 && run.signals.count === 0) {
    const unsaved = await allowStoppingWsl(run, servers);
    if (unsaved === "unread") return 1;
    if (unsaved === undefined) return 0;
    problems.push(...unsaved);
  }
  if (run.signals.count > 0) print("Interrupted.");
  for (const problem of problems) print(problem);
  const refusal = await readGatewayMoveRefusal(run.context.environment);
  const startHint = refusal === undefined ? ` Run ${START} once it has ended.` : "";
  if (closing.length > 0) print(`${names(closing)}: Still closing. Do not stop WSL.${startHint}`);
  const damaged = refusal === undefined ? await startAgain(run, judged, closing.length === 0) : await leaveDown(run, judged, refusal);
  if (damaged.length > 0) print(`Data may be damaged: ${names(damaged)}.`);
  return 1;
}

export function problemOf({ server: { state: { name } }, state }: StoppedServer): readonly string[] {
  if (state === undefined) return [`${name} could not be checked.`];
  if (state.outOfMemory) return [`${name} ran out of memory.`];
  return state.exitCode !== 0 || state.status !== "exited" ? [`${name} did not close cleanly (exit code ${state.exitCode}).`] : [];
}

/** Every server closed cleanly: saves WSL's files and gives the go-ahead. Otherwise the problems; an interruption is said by the caller. */
async function allowStoppingWsl(run: StopRun, servers: readonly Server[]): Promise<readonly string[] | "unread" | undefined> {
  const { print } = run.context;
  const { problems, inWsl } = await saveStoppedFiles(run, servers);
  if (problems !== undefined) return problems;
  if (run.goAhead !== undefined) {
    run.goAhead.inWsl ||= inWsl;
    return undefined;
  }
  const unread = await readGatewayUnreadable(run.context.environment);
  if (unread !== undefined) {
    print(unread);
    print(STOP_UNKNOWN);
    return "unread";
  }
  const refusal = await readGatewayMoveRefusal(run.context.environment);
  const held = refusal !== undefined;
  if (held) print(refusal);
  if (!inWsl) {
    print("Gateways stopped.");
    if (!held) print(`Start them with: ${START}`);
    return undefined;
  }
  print("You can stop WSL now.");
  const notRestarted = servers.filter((server) => server.state.restart !== "always");
  if (!held && notRestarted.length > 0) print(`${names(notRestarted)}: run ${START} when WSL is back.`);
  return undefined;
}

/** Flushes WSL where Docker runs in it, then reads the stopped servers again. No `problems` means both passed. */
export async function saveStoppedFiles(run: StopRun, servers: readonly Pick<Server, "state">[]): Promise<Readonly<{ problems?: readonly string[]; inWsl: boolean }>> {
  const synced = await installWait(run, "saving files", run.clock, async () => run.adapter.syncWsl?.())
    .catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: String(error) }));
  const inWsl = synced !== undefined;
  if (synced !== undefined && synced.exitCode !== 0 && run.signals.count === 0) return { inWsl, problems: ["WSL could not save its files."] };
  // Saving can take a minute, and something else can start a server meanwhile.
  const states = await installWait(run, "reading the gateways", run.clock, () => Promise.all(servers.map((server) => readState(run.adapter, server.state.id, true))));
  if (run.signals.count > 0) return { inWsl, problems: [] };
  const problems = servers.flatMap(({ state: { name } }, index) => {
    const state = states[index];
    if (typeof state !== "object") return [`${name} could not be checked.`];
    return isUp(state) ? [`${name} was started during the stop.`] : [];
  });
  return problems.length > 0 ? { inWsl, problems } : { inWsl };
}

const badlyEnded = (judged: readonly StoppedServer[]) => judged.filter(({ state }) => state !== undefined && endedBadly(state)).map(({ server }) => server);

/** Names as stopped only what has ended: a server can still be closing, or be up again. */
async function leaveDown(run: StopRun, judged: readonly StoppedServer[], refusal: string): Promise<readonly Server[]> {
  const states = await installWait(run, "reading the gateways", run.clock, () => Promise.all(judged.map(({ server }) => readState(run.adapter, server.state.id, true))));
  const down = judged.map(({ server }) => server).filter((_server, index) => {
    const state = states[index];
    return typeof state === "object" && !isUp(state);
  });
  if (down.length > 0) run.context.print(`Left stopped: ${names(down)}.`);
  run.context.print(refusal);
  run.context.print(`Run again: ${STOP}`);
  return badlyEnded(judged);
}

/** The servers whose data the end or the new start gives a reason to doubt. */
async function startAgain(run: StopRun, judged: readonly StoppedServer[], allEnded: boolean): Promise<readonly Server[]> {
  const { print } = run.context;
  const servers = judged.map(({ server }) => server);
  const silent = servers.length === 0 ? [] : await startAndWait(run, servers, servers);
  const answering = servers.filter((server) => !silent.includes(server));
  if (answering.length > 0) print(`Running again: ${names(answering)}.`);
  const damaged = badlyEnded(judged);
  if (silent.length === 0) {
    if (allEnded) print(`Run again: ${STOP}`);
    return damaged;
  }
  print(`Did not come back: ${names(silent)}.`);
  const states = await installWait(run, "reading the gateways", run.clock, () => Promise.all(silent.map((server) => readState(run.adapter, server.state.id, true))));
  return [...damaged, ...silent.filter((server, index) => typeof states[index] === "object" && endedBadly(states[index]) && !damaged.includes(server))];
}

async function start(run: StopRun): Promise<number> {
  const { servers, gone } = await readServers(run);
  for (const name of gone) run.context.print(`${name} is gone.`);
  // `stop` set `no` while another machine carried the gateways; a start is only let through once that is over.
  for (const { state, owners } of servers) {
    if (!owners && state.restart === "no") await docker(run.adapter, ["container", "update", "--restart", "always", state.id], `Docker could not release ${state.name}.`);
  }
  const ended = await waitForClosing(run, servers.filter((server) => isUp(server.state)));
  const silent = await startAndWait(run, servers.filter((server) => !isUp(server.state) || ended.includes(server)), servers);
  run.context.print(silent.length > 0 ? `No answer from: ${names(silent)}.` : `Running: ${names(servers)}.`);
  return silent.length + gone.length > 0 ? 1 : 0;
}

export const answers = (run: StopRun, server: Server) => (run.context.probe ?? answersOnPort)(server.kind, server.port, PORT_CHECK_MILLISECONDS);

/** The servers that ended meanwhile: a stop whose window was closed can still be ending one that Docker calls running. */
export async function waitForClosing(run: StopRun, up: readonly Server[], signalled?: ReadonlySet<string>, gone?: Set<string>): Promise<readonly Server[]> {
  const answering = await installWait(run, "checking the ports", run.clock, () => Promise.all(up.map(async (server) => !signalled?.has(server.state.id) && await answers(run, server))));
  const silent = up.filter((_server, index) => !answering[index]);
  if (silent.length === 0) return [];
  return installWait(run, `waiting for ${names(silent)} to close or answer`, run.clock, async () => {
    const begun = run.clock.now();
    const ended = await Promise.all(silent.map(async (server) => {
      const deadline = begun + MODEL_GATEWAY_STOP_SECONDS[server.kind] * 1000;
      while (true) {
        const state = await readState(run.adapter, server.state.id, true);
        if (state === "gone" && gone !== undefined) { gone.add(server.state.id); return true; }
        if (typeof state === "object" && !isUp(state)) return true;
        if (run.clock.now() >= deadline || !signalled?.has(server.state.id) && await answers(run, server)) return false;
        await run.clock.wait(POLL_MILLISECONDS, new AbortController().signal);
      }
    }));
    return silent.filter((_server, index) => ended[index]);
  });
}

/** The servers that are not up, or do not answer on their port in time. A port alone proves nothing: another program can hold it. */
export async function startAndWait(run: StopRun, down: readonly Server[], expected: readonly Server[]): Promise<readonly Server[]> {
  return installWait(run, `starting ${names(expected)}`, run.clock, async () => {
    const isRunning = async (server: Server) => {
      const state = await readState(run.adapter, server.state.id, true);
      return typeof state === "object" && state.status === "running";
    };
    const refused = await Promise.all(down.map(async (server) => {
      const { exitCode } = await docker(run.adapter, ["container", "start", server.state.id], undefined);
      if (exitCode === 0 || await isRunning(server)) return undefined;
      run.context.print(`Docker could not start ${server.state.name}.`);
      return server;
    }));
    const deadline = run.clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
    const answers = async (server: Server) => {
      if (refused.includes(server)) return false;
      while (true) {
        if (await (run.context.probe ?? answersOnPort)(server.kind, server.port, Math.max(1, deadline - run.clock.now())) && await isRunning(server)) return true;
        if (run.clock.now() >= deadline) return false;
        await run.clock.wait(POLL_MILLISECONDS, new AbortController().signal);
      }
    };
    const answered = await Promise.all(expected.map(answers));
    return expected.filter((_server, index) => !answered[index]);
  });
}

const answersOnPort: AnswerProbe = async (kind, port, timeoutMilliseconds) => (await probeBalancerPort(kind, port, {
  now: () => admissionClock.now(), setTimeout: (callback, delay) => admissionClock.schedule(callback, delay), clearTimeout: (cancel) => { (cancel as () => void)(); },
}, timeoutMilliseconds)).reachable;

type Servers = Readonly<{ servers: readonly Server[]; helpers: readonly ServerState[]; gone: readonly string[] }>;

export const readServers = (run: StopRun): Promise<Servers> => installWait(run, "reading the gateways", run.clock, () => findServers(run));

async function readRecorded(adapter: ModelGatewayDockerAdapter, entry: ModelGatewayContainerRecord, moved: boolean): Promise<ServerState | "gone" | undefined> {
  const byId = (entry.created || moved) && entry.containerId !== undefined;
  const state = await readState(adapter, byId ? entry.containerId : entry.name, byId);
  // An owner may have replaced their container under the same name.
  return state === "gone" && byId && !entry.created ? readState(adapter, entry.name, false) : state;
}

/** Every recorded server that is still there, whether or not Cairn made it or still selects its kind. */
async function findServers({ adapter, gateway, byId: moved }: StopRun): Promise<Servers> {
  if (!await dockerAvailable(adapter)) throw new MoveProblem(adapter.unavailableReason ?? "Docker did not answer.");
  const servers: Server[] = [];
  const helpers: ServerState[] = [];
  const gone: string[] = [];
  const present = new Set<string>();
  let unremoved = false;
  for (const entry of gateway.resources) {
    if (entry.kind !== "container") continue;
    const helper = entry.created && entry.name.endsWith("-login");
    const state = await readRecorded(adapter, entry, moved === true);
    if (state === undefined) throw new MoveProblem(`Docker could not read ${entry.name}.`);
    if (state === "gone" || !state.volumes.includes(entry.volume)) {
      if (!helper) {
        gone.push(entry.name);
        unremoved ||= state !== "gone";
      }
    } else if (helper) helpers.push(state);
    else {
      present.add(entry.name);
      servers.push({ kind: kindOf(entry), port: entry.ports[0]!, state, ...entry.created ? {} : { owners: true } });
    }
  }
  // An unfinished update records two containers under one name, and one of them may be gone.
  const missing = [...new Set(gone.filter((name) => !present.has(name)))];
  if (servers.length === 0) throw new NoServers(unremoved ? undefined : missing);
  return { servers, helpers, gone: missing };
}

/** A recorded image can be a pin this release no longer lists, so its repository decides; an image its owner named by ID has none, so the name does. */
function kindOf(entry: ModelGatewayContainerRecord): ModelBalancerId {
  const repository = (image: string) => image.split(/[:@]/u)[0];
  const kind = MODEL_BALANCER_IDS.find((balancer) => repository(MODEL_GATEWAY_IMAGES[balancer].reference) === repository(entry.image))
    ?? MODEL_BALANCER_IDS.find((balancer) => MODEL_GATEWAY_CONTAINER_NAMES[balancer] === entry.name);
  if (kind === undefined || entry.ports.length === 0) throw new MoveProblem(`${entry.name} is not a gateway Cairn knows.`);
  return kind;
}

async function refuseForeignContainers(run: StopRun, found: Servers): Promise<void> {
  const known = [...found.servers.map((server) => server.state), ...found.helpers];
  const foreign = await installWait(run, "checking the gateway volumes", run.clock, () => findForeign(run, known));
  if (foreign !== undefined) throw new MoveProblem(`${foreign.name} uses the gateway volume ${foreign.volume}. Stop it first.`);
}

export async function findForeign({ adapter, gateway }: StopRun, known: readonly ServerState[], stoppedToo = false): Promise<Readonly<{ name: string; volume: string }> | undefined> {
  const volumes = new Set(gateway.resources.map((entry) => entry.kind === "volume" ? entry.name : entry.volume));
  for (const volume of volumes) {
    const listed = await docker(adapter, ["container", "ls", ...stoppedToo ? ["--all"] : [], "--filter", `volume=${volume}`, "--format", "{{.Names}}"], "Docker could not be read.");
    const name = listed.stdout.split(/\s+/u).find((candidate) => candidate !== "" && !known.some((state) => state.name === candidate));
    if (name !== undefined) return { name, volume };
  }
  return undefined;
}

const STATE_FORMAT = "{{.Id}}|{{.Name}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{range .Mounts}}{{.Name}} {{end}}";

/** `gone` only when Docker itself lists no such container; undefined when it could not be read. */
export async function readState(adapter: ModelGatewayDockerAdapter, reference: string, byId: boolean): Promise<ServerState | "gone" | undefined> {
  const inspected = await docker(adapter, ["container", "inspect", "--format", STATE_FORMAT, reference], undefined);
  if (inspected.exitCode !== 0) {
    const listed = await docker(adapter, ["container", "ls", "--all", "--filter", byId ? `id=${reference}` : `name=^/${reference}$`, "--format", "{{.Names}}"], undefined);
    return listed.exitCode === 0 && listed.stdout.trim() === "" ? "gone" : undefined;
  }
  const [id, name, restart, status, exitCode, outOfMemory, volumes] = inspected.stdout.trim().split("|");
  if (!id || !name || restart === undefined || !status || !/^-?\d+$/u.test(exitCode ?? "") || outOfMemory === undefined || volumes === undefined) return undefined;
  return { id, name: name.replace(/^\//u, ""), restart, status, exitCode: Number(exitCode), outOfMemory: outOfMemory === "true", volumes: volumes.split(" ") };
}
