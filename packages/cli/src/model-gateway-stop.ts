import { probeBalancerPort } from "@cairn/connector";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_STOP_SECONDS } from "@cairn/contract/fleet";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installWait, type InstallProgress } from "./install-progress.ts";
import { confirmLogin, dockerAvailable, TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS, terminalLoginPrompt } from "./model-gateway-install.ts";
import { GATEWAY_MOVE_OPEN, openGatewayMove, type ModelGatewayContainerRecord, type ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { docker, limited, MoveProblem, reason, survivingSignals, whileInterruptible, withGatewayRecord, type GatewayUpdateContext } from "./model-gateway-update.ts";

const STOP = "cairn model-gateway stop";
const START = "cairn model-gateway start";
const NOTHING_STOPPED = "Nothing was stopped. Do not stop WSL.";
const POLL_MILLISECONDS = 1_000;

type AnswerProbe = (kind: ModelBalancerId, port: number, timeoutMilliseconds: number) => Promise<boolean>;
export type GatewayStopContext = Pick<GatewayUpdateContext, "environment" | "print" | "adapter" | "stdinIsTerminal" | "loginPrompt" | "clock" | "progress">
  & Readonly<{ probe?: AnswerProbe }>;

type ServerState = Readonly<{ id: string; name: string; restart: string; status: string; exitCode: number; outOfMemory: boolean; volumes: readonly string[] }>;
type Server = Readonly<{ kind: ModelBalancerId; port: number; state: ServerState }>;
type StoppedServer = Readonly<{ server: Server; state: ServerState | undefined }>;
type StopRun = Readonly<{
  context: GatewayStopContext;
  gateway: ModelGatewayInstallRecord;
  /** Each call has a limit, and one that Ctrl+C ended is made again. */
  adapter: ModelGatewayDockerAdapter;
  clock: AdmissionClock;
  progress: InstallProgress;
  elapsed: true;
  signals: { count: number };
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
  let stopSent = false;
  try {
    return await withGatewayRecord(context, stopping ? STOP : START, async ({ record, clock, progress }) => {
      if (record.modelGateway === undefined) throw new MoveProblem("No gateway is installed here.");
      if (openGatewayMove(record.modelGateway)) throw new MoveProblem(GATEWAY_MOVE_OPEN);
      const adapter = survivingSignals({ context: { adapter: limited(context.adapter, clock) }, signals });
      const run: StopRun = { context, gateway: record.modelGateway, adapter, clock, progress, elapsed: true, signals };
      return stopping ? await stop(run, agreed, () => { stopSent = true; }) : await start(run);
    });
  } catch (error) {
    context.print(reason(error, `The gateway ${stopping ? "stop" : "start"} failed.`));
    if (stopping) context.print(stopSent ? `Do not stop WSL. Run: ${START}` : NOTHING_STOPPED);
    return 1;
  }
}

const names = (servers: readonly Server[]) => servers.map((server) => server.state.name).join(", ");
const isUp = (state: ServerState) => ["running", "paused", "restarting", "removing"].includes(state.status);
const endedBadly = (state: ServerState) => state.outOfMemory || state.exitCode !== 0;

async function stop(run: StopRun, agreed: boolean, sent: () => void): Promise<number> {
  const { print } = run.context;
  const { servers, helpers } = await readServers(run);
  await refuseForeignContainers(run, [...servers.map((server) => server.state), ...helpers]);
  const looping = servers.filter((server) => server.state.status === "restarting");
  const ran = servers.filter((server) => isUp(server.state) && !looping.includes(server));
  const up = [...ran, ...looping];
  if (up.length > 0 && !agreed) await consent(run.context, up);
  return whileInterruptible(run, async () => {
    for (const helper of helpers.filter(isUp)) {
      await docker(run.adapter, ["container", "stop", helper.id, "--time", "0"], "Docker could not stop the TeamClaude sign-in helper.");
    }
    if (run.signals.count > 0) throw new MoveProblem("Interrupted.");
    for (const { state } of servers) if (!isUp(state) && endedBadly(state)) print(`${state.name} was already down (exit code ${state.exitCode}).`);
    if (up.length === 0) return finish(run, [], { ended: [], closing: [] });
    print(`If this is interrupted, run: ${START}`);
    sent();
    const stopped = await stopAll(run, up);
    if (looping.length > 0) print(`Kept restarting, not checked: ${names(looping)}.`);
    return finish(run, ran, stopped);
  });
}

async function consent({ print, stdinIsTerminal, loginPrompt }: GatewayStopContext, up: readonly Server[]): Promise<void> {
  if (!(stdinIsTerminal ?? process.stdin.isTTY === true)) throw new MoveProblem("Add --yes to run without a terminal.");
  print("Requests through the gateways fail until they run again.");
  if (!await confirmLogin(`Stop ${names(up)}? [y/N] `, loginPrompt ?? terminalLoginPrompt, undefined, false)) throw new MoveProblem("Not confirmed.");
}

type Stopped = Readonly<{ ended: readonly StoppedServer[]; closing: readonly Server[] }>;

/** One stop for all of them. Never a second: another SIGTERM can end TeamClaude at once, with code 0. */
async function stopAll(run: StopRun, up: readonly Server[]): Promise<Stopped> {
  const limit = Math.max(...up.map((server) => MODEL_GATEWAY_STOP_SECONDS[server.kind])) * 1000;
  return installWait(run, `closing ${names(up)}`, run.clock, async () => {
    const deadline = run.clock.now() + limit;
    // With no time limit Docker never kills a server, and it finishes the stop after its client is gone.
    const confirmed = (await docker(limited(run.context.adapter, run.clock, limit), ["container", "stop", "--time", "-1", ...up.map((server) => server.state.id)], undefined)).exitCode === 0;
    while (true) {
      const read = await Promise.all(up.map(async (server) => ({ server, state: await readState(run.adapter, server.state.id, true) })));
      if (run.clock.now() >= deadline || read.every(({ state }) => typeof state === "object" && !isUp(state))) {
        const now = read.map(({ server, state }) => ({ server, state: typeof state === "object" ? state : undefined }));
        const closing = now.filter(({ state }) => state === undefined ? !confirmed : isUp(state));
        return { ended: now.filter((entry) => !closing.includes(entry)), closing: closing.map(({ server }) => server) };
      }
      await run.clock.wait(POLL_MILLISECONDS, new AbortController().signal);
    }
  });
}

/** Says whether every server closed cleanly; if not, starts again those that ran and have ended. */
async function finish(run: StopRun, ran: readonly Server[], { ended, closing }: Stopped): Promise<number> {
  const { print } = run.context;
  const judged = ended.filter(({ server }) => ran.includes(server));
  const problems = judged.flatMap(({ server: { state: { name } }, state }) => state === undefined ? [`${name} could not be checked.`]
    : state.outOfMemory ? [`${name} ran out of memory.`]
    : state.exitCode !== 0 || state.status !== "exited" ? [`${name} did not close cleanly (exit code ${state.exitCode}).`] : []);
  if (problems.length === 0 && closing.length === 0 && run.signals.count === 0) {
    const synced = await installWait(run, "saving files", run.clock, async () => run.adapter.syncWsl?.())
      .catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: String(error) }));
    const interrupted = run.signals.count > 0;
    if (!interrupted && synced === undefined) {
      print("Gateways stopped.");
      print(`Start them with: ${START}`);
      return 0;
    }
    if (!interrupted && synced?.exitCode === 0) {
      print("You can stop WSL now.");
      const staysDown = ran.filter((server) => server.state.restart !== "always");
      if (staysDown.length > 0) print(`${names(staysDown)}: run ${START} when WSL is back.`);
      return 0;
    }
    if (!interrupted) problems.push("WSL could not save its files.");
  }
  if (run.signals.count > 0) print("Interrupted.");
  for (const problem of problems) print(problem);
  if (closing.length > 0) print(`${names(closing)}: Still closing. Do not stop WSL. Run ${START} once it has ended.`);
  const damaged = judged.filter(({ state }) => state !== undefined && endedBadly(state)).map(({ server }) => server);
  const again = judged.map(({ server }) => server);
  const silent = again.length === 0 ? [] : await startAndWait(run, again, again);
  const answering = again.filter((server) => !silent.includes(server));
  if (answering.length > 0) print(`Running again: ${names(answering)}.`);
  if (silent.length > 0) {
    print(`Did not come back: ${names(silent)}.`);
    for (const server of silent) {
      const state = await readState(run.adapter, server.state.id, true);
      if (typeof state === "object" && endedBadly(state) && !damaged.includes(server)) damaged.push(server);
    }
  } else if (closing.length === 0) print(`Run again: ${STOP}`);
  if (damaged.length > 0) print(`Data may be damaged: ${names(damaged)}.`);
  return 1;
}

async function start(run: StopRun): Promise<number> {
  const { servers, gone } = await readServers(run);
  const silent = await startAndWait(run, servers.filter((server) => !isUp(server.state)), servers);
  run.context.print(silent.length > 0 ? `No answer from: ${names(silent)}.` : `Running: ${names(servers)}.`);
  return silent.length > 0 || gone ? 1 : 0;
}

/** The servers that do not answer on their port in time. */
async function startAndWait(run: StopRun, down: readonly Server[], expected: readonly Server[]): Promise<readonly Server[]> {
  return installWait(run, `starting ${names(expected)}`, run.clock, async () => {
    // A server that Docker cannot start does not answer, so the probe names it.
    if (down.length > 0) await docker(run.adapter, ["container", "start", ...down.map((server) => server.state.id)], undefined);
    const deadline = run.clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
    const answers = async (server: Server) => {
      while (true) {
        if (await (run.context.probe ?? answersOnPort)(server.kind, server.port, Math.max(1, deadline - run.clock.now()))) return true;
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

/** Every recorded server that is still there, whether or not Cairn made it or still selects its kind. */
async function readServers(run: StopRun): Promise<Readonly<{ servers: readonly Server[]; helpers: readonly ServerState[]; gone: boolean }>> {
  const { adapter, gateway, context } = run;
  if (!await installWait(run, "checking Docker", run.clock, () => dockerAvailable(adapter))) throw new MoveProblem(adapter.unavailableReason ?? "Docker did not answer.");
  const servers: Server[] = [];
  const helpers: ServerState[] = [];
  let gone = false;
  for (const entry of gateway.resources) {
    if (entry.kind !== "container") continue;
    const helper = entry.created && entry.name.endsWith("-login");
    const byId = entry.created && entry.containerId !== undefined;
    const state = await readState(adapter, byId ? entry.containerId : entry.name, byId);
    if (state === undefined) throw new MoveProblem(`Docker could not read ${entry.name}.`);
    if (state === "gone" || !state.volumes.includes(entry.volume)) {
      if (helper) continue;
      context.print(`${entry.name} is gone.`);
      gone = true;
    } else if (helper) helpers.push(state);
    else servers.push({ kind: kindOf(entry), port: entry.ports[0]!, state });
  }
  if (servers.length === 0) throw new MoveProblem("No gateway server is here.");
  return { servers, helpers, gone };
}

/** A recorded image can be a pin this release no longer lists, so its repository decides. */
function kindOf(entry: ModelGatewayContainerRecord): ModelBalancerId {
  const repository = (image: string) => image.split(/[:@]/u)[0];
  const kind = MODEL_BALANCER_IDS.find((balancer) => repository(MODEL_GATEWAY_IMAGES[balancer].reference) === repository(entry.image));
  if (kind === undefined || entry.ports.length === 0) throw new MoveProblem(`${entry.name} is not a gateway Cairn knows.`);
  return kind;
}

async function refuseForeignContainers({ adapter, gateway }: StopRun, known: readonly ServerState[]): Promise<void> {
  const volumes = new Set(gateway.resources.map((entry) => entry.kind === "volume" ? entry.name : entry.volume));
  for (const volume of volumes) {
    const listed = await docker(adapter, ["container", "ls", "--filter", `volume=${volume}`, "--format", "{{.Names}}"], "Docker could not be read.");
    const foreign = listed.stdout.split(/\s+/u).find((name) => name !== "" && !known.some((state) => state.name === name));
    if (foreign !== undefined) throw new MoveProblem(`${foreign} uses the gateway volume ${volume}. Stop it first.`);
  }
}

const STATE_FORMAT = "{{.Id}}|{{.Name}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{range .Mounts}}{{.Name}} {{end}}";

/** `gone` only when Docker itself lists no such container; undefined when it could not be read. */
async function readState(adapter: ModelGatewayDockerAdapter, reference: string, byId: boolean): Promise<ServerState | "gone" | undefined> {
  const inspected = await docker(adapter, ["container", "inspect", "--format", STATE_FORMAT, reference], undefined);
  if (inspected.exitCode !== 0) {
    const listed = await docker(adapter, ["container", "ls", "--all", "--filter", byId ? `id=${reference}` : `name=^/${reference}$`, "--format", "{{.Names}}"], undefined);
    return listed.exitCode === 0 && listed.stdout.trim() === "" ? "gone" : undefined;
  }
  const [id, name, restart, status, exitCode, outOfMemory, volumes] = inspected.stdout.trim().split("|");
  if (!id || !name || restart === undefined || !status || !/^-?\d+$/u.test(exitCode ?? "") || outOfMemory === undefined || volumes === undefined) return undefined;
  return { id, name: name.replace(/^\//u, ""), restart, status, exitCode: Number(exitCode), outOfMemory: outOfMemory === "true", volumes: volumes.split(" ") };
}
