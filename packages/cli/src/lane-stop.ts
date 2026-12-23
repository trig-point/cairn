import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { isValidAgentName, type AgentKillMessage, type AgentKillReportMessage } from "@cairn/contract";
import { fleetParentRefFromWire, resolveFleetParentRef } from "@cairn/contract/fleet";
import { occurrenceLeaseKey } from "@cairn/sidecar";
import { installProgressClock, installWait, type ProgressContext } from "./install-progress.ts";
import { readFleetRoster, type FleetAgent, type FleetRoster } from "./managed-lane-start.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";
import type { PlaneConnection } from "@cairn/host-service/plane-client";

export const LANE_STOP_USAGE = "  cairn lane stop <lane> [--machine <node>]\n"
  + "  Closes a lane's pane on any machine. Only its parent orchestrator, the director or the operator may.\n"
  + "  --machine picks the lane's machine when its name is on several.\n"
  + "  Exit: 0 closed, 3 processes survived, 4 not confirmed, 5 machine offline, 1 refused, 2 usage.";

const COMMAND_BUDGET_MILLISECONDS = 60_000;
/** Past the report's due time, how long the command still waits for it. */
const REPORT_MARGIN_MILLISECONDS = 5_000;
const EXIT = { closed: 0, refused: 1, usage: 2, survivors: 3, unconfirmed: 4, offline: 5 } as const;
const OFFLINE_CODES = new Set(["machine-not-connected", "feed-unavailable"]);

type Request = Readonly<{ lane: string; machine: string | undefined }>;
export type LaneStopRuntime = ProgressContext & Readonly<{
  print(line: string): void;
  warn(line: string): void;
  environment: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  /** Opens the plane; report receives each connect wait line. */
  connect(signal: AbortSignal, report: (line: string) => void): Promise<Readonly<{ plane: PlaneConnection; nodeId: string }>>;
  reportMarginMilliseconds?: number;
}>;

/** A refusal the user acts on, shown as its own line, with the exit code it ends in. */
class Refusal extends Error {
  public readonly exitCode: number;
  public constructor(message: string, exitCode: number = EXIT.refused) { super(message); this.exitCode = exitCode; }
}

function parseRequest(args: readonly string[]): Request | undefined {
  let parsed;
  try { parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true, options: { machine: { type: "string" } } }); }
  catch { return undefined; }
  const [lane] = parsed.positionals;
  if (parsed.positionals.length !== 1 || lane === undefined || !isValidAgentName(lane)) return undefined;
  if (parsed.values.machine !== undefined && parsed.values.machine.trim().length === 0) return undefined;
  return { lane, machine: parsed.values.machine };
}

export async function runLaneStopCommand(args: readonly string[], runtime: LaneStopRuntime): Promise<number> {
  const request = parseRequest(args);
  if (request === undefined) {
    runtime.warn(`cairn: invalid lane stop command\n${LANE_STOP_USAGE}`);
    return EXIT.usage;
  }
  if (runtime.environment.CAIRN_AGENT_KIND === "lane") {
    runtime.warn("cairn: stop refused: lanes do not stop lanes");
    return EXIT.refused;
  }
  const budget = AbortSignal.timeout(COMMAND_BUDGET_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  let opened;
  try { opened = await runtime.connect(signal, line => { runtime.warn(line); }); }
  catch (error) { runtime.warn(`cairn: plane unavailable: ${messageOf(error)}`); return EXIT.refused; }
  try {
    const code = await stop(opened.plane, opened.nodeId, request, signal, runtime);
    return code;
  } catch (error) {
    runtime.warn(error instanceof Refusal ? `cairn: ${error.message}` : `cairn: stop failed: ${messageOf(error)}`);
    return error instanceof Refusal ? error.exitCode : EXIT.refused;
  } finally { opened.plane.close(); }
}

async function stop(plane: PlaneConnection, localNode: string, request: Request, signal: AbortSignal, runtime: LaneStopRuntime): Promise<number> {
  const feedId = `lane-stop-feed-${randomUUID()}`;
  await awaitFeedSnapshot(plane, { feedId, fenceId: `lane-stop-fence-${randomUUID()}`, nodeId: localNode, signal,
    onFeedError: message => new Refusal(`refused (${message.code})`) });
  const roster = readFleetRoster(plane.history(), localNode);
  // A machine whose feed recovered before the fence is up; only its latest status counts, as in the roster.
  const reported = plane.history().flatMap(message => message.type === "agent.feed.status" && message.nodeId !== undefined ? [message.nodeId] : []);
  const lane = findLane(roster, request, [...new Set(reported)].sort());
  checkCaller(roster, lane, localNode, runtime.environment.HERDR_PANE_ID);
  const kill: AgentKillMessage = { type: "agent.kill", requestId: `lane-stop-${randomUUID()}`, nodeId: lane.nodeId,
    sessionId: lane.sessionId ?? occurrenceLeaseKey(lane.nodeId, lane.occurrenceId).sessionId, agentId: lane.agentId,
    // The schema needs epoch >= 1; with takeover the plane uses the epoch it claims instead.
    occurrenceId: lane.occurrenceId, paneId: lane.paneId, epoch: 1, takeover: true };
  const where = `${lane.name} on ${lane.nodeId}`;
  return await installWait({ ...runtime, elapsed: true }, `stopping ${where}`, installProgressClock,
    async () => await closeAndReport(plane, kill, where, signal, runtime));
}

/** A down or pending machine may hide rows, so without --machine, any such machine could hold the lane. */
function findLane(roster: FleetRoster, request: Request, reported: readonly string[]): FleetAgent {
  const searched = request.machine === undefined ? reported : [request.machine];
  const down = searched.filter(node => roster.feed(node) === "down");
  if (down.length > 0) {
    throw new Refusal(request.machine !== undefined ? `${request.machine} is offline`
      : `${down.join(", ")} ${down.length === 1 ? "is" : "are"} offline; add --machine to stop a lane elsewhere`, EXIT.offline);
  }
  const pending = searched.filter(node => roster.feed(node) === "pending");
  if (pending.length > 0) {
    throw new Refusal(`${pending.join(", ")}'s agent list has not arrived; retry`, EXIT.offline);
  }
  const named = roster.agents.filter(agent => agent.name === request.lane && (request.machine === undefined || agent.nodeId === request.machine));
  const [lane] = named;
  if (lane === undefined) throw new Refusal(`unknown agent ${request.lane}${request.machine === undefined ? "" : ` on ${request.machine}`}`);
  if (named.length > 1) {
    throw new Refusal(new Set(named.map(agent => agent.nodeId)).size > 1
      ? `${request.lane} is on several machines; add --machine` : `${request.lane} is ambiguous on ${lane.nodeId}`);
  }
  if (lane.role !== undefined && lane.role !== "lane") throw new Refusal(`stop refused: ${lane.name} is ${lane.role === "orchestrator" ? "an" : "a"} ${lane.role}, not a lane`);
  return lane;
}

/**
 * A guard against stopping another crew's lane by mistake, not an access control: the plane accepts
 * agent.kill from any machine credential. The caller is the agent in this pane; none there is the operator.
 */
function checkCaller(roster: FleetRoster, lane: FleetAgent, localNode: string, pane: string | undefined): void {
  if (pane === undefined || pane === "") return;
  if (roster.feed(localNode) !== "available") throw new Refusal("this machine's feed is unavailable; retry");
  const caller = roster.agents.find(agent => agent.nodeId === localNode && agent.paneId === pane);
  if (caller === undefined || caller.role === "director") return;
  // Unreadable parent links can leave a stale reference, so it is not trusted for this check.
  if (lane.parentLinksUnavailable === true) throw new Refusal(`${lane.name}'s parent links are unavailable; retry`);
  const parent = parentOf(roster.agents, lane);
  if (parent !== undefined && parent.nodeId === caller.nodeId && parent.agentId === caller.agentId) return;
  throw new Refusal(`stop refused: ${caller.name} is not ${lane.name}'s parent (${parent?.name ?? lane.parentLabel ?? "none"}), the director, or the operator`);
}

function parentOf(agents: readonly FleetAgent[], lane: FleetAgent): FleetAgent | undefined {
  if (lane.parentRef !== undefined) return resolveFleetParentRef(agents, fleetParentRefFromWire(lane.parentRef));
  // A legacy parentAgentId names an agent on the lane's own machine.
  return lane.parentAgentId === null ? undefined : agents.find(agent => agent.nodeId === lane.nodeId && agent.agentId === lane.parentAgentId);
}

async function closeAndReport(plane: PlaneConnection, kill: AgentKillMessage, where: string, signal: AbortSignal, runtime: LaneStopRuntime): Promise<number> {
  const start = plane.history().length;
  plane.send(kill);
  // Once the kill is sent, the pane may already be closed, so a lost socket, an abort, or the budget is not a refusal.
  try { return await readOutcome(plane, kill, where, start, signal, runtime); }
  catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal(`${where}: the close is not confirmed (${messageOf(error)})`, EXIT.unconfirmed);
  }
}

async function readOutcome(plane: PlaneConnection, kill: AgentKillMessage, where: string, start: number, signal: AbortSignal,
  runtime: LaneStopRuntime): Promise<number> {
  const answer = await plane.waitFor(message => message.type === "error" || message.type === "agent.kill.ack"
    ? (message.requestId === kill.requestId ? message : undefined) : undefined, signal, start);
  if (answer.type === "error") {
    if (OFFLINE_CODES.has(answer.code)) throw new Refusal(`${kill.nodeId} is offline (${answer.code})`, EXIT.offline);
    throw new Refusal(`stop refused (${answer.code}): ${answer.message}`);
  }
  if (answer.daemonResult !== "accepted") throw new Refusal(`${where}: the machine did not confirm the close`, EXIT.unconfirmed);
  if (answer.reportDueMs === undefined) {
    // A retry that joins a kill already in flight gets no report, so the roster alone confirms the close.
    await awaitGone(plane, kill, where, start, signal, runtime);
    runtime.print(`${where}: close accepted, no process report; gone from the roster`);
    return EXIT.closed;
  }
  const due = deadline(answer.reportDueMs + (runtime.reportMarginMilliseconds ?? REPORT_MARGIN_MILLISECONDS));
  let report: AgentKillReportMessage;
  try {
    report = await plane.waitFor(message => message.type === "agent.kill.report" && message.requestId === kill.requestId && message.revision === 1
      ? message : undefined, AbortSignal.any([signal, due.signal]), start);
  } catch (error) {
    if (!due.signal.aborted) throw error;
    throw new Refusal(`${where}: no process report arrived; the close is not confirmed`, EXIT.unconfirmed);
  } finally { due.clear(); }
  for (const message of plane.history().slice(start)) {
    if (message.type === "agent.kill.stalled" && message.requestId === kill.requestId) {
      runtime.print(`${where}: pane departure not seen after ${String(message.waitedMs)} ms (${message.evidence})`);
    }
  }
  const code = printReport(where, report, runtime);
  if (code !== EXIT.closed) return code;
  await awaitGone(plane, kill, where, start, signal, runtime);
  runtime.print(`${where}: pane closed (${report.departure}); nothing left running; gone from the roster`);
  return EXIT.closed;
}

async function awaitGone(plane: PlaneConnection, kill: AgentKillMessage, where: string, start: number, signal: AbortSignal,
  runtime: LaneStopRuntime): Promise<void> {
  // The feed's agent.gone can trail the report, so it gets the same margin the report had.
  const margin = deadline(runtime.reportMarginMilliseconds ?? REPORT_MARGIN_MILLISECONDS);
  try {
    await plane.waitFor(message => message.type === "agent.gone" && message.occurrenceId === kill.occurrenceId
      && (message.nodeId ?? kill.nodeId) === kill.nodeId ? true : undefined, AbortSignal.any([signal, margin.signal]), start);
  } catch (error) {
    if (!margin.signal.aborted) throw error;
    throw new Refusal(`${where}: the pane closed but is still listed in the roster`, EXIT.unconfirmed);
  } finally { margin.clear(); }
}

/** Prints a report that is not a clean close and returns its exit; a clean close returns 0 and prints nothing yet. */
function printReport(where: string, report: AgentKillReportMessage, runtime: LaneStopRuntime): number {
  const departed = report.departure !== "not-confirmed";
  const head = departed ? `${where}: pane closed (${report.departure})` : `${where}: pane close not confirmed (${report.departureReason ?? "unknown"})`;
  if (report.survivors.length > 0 || report.verdict === "survivors") {
    const count = report.survivors.length;
    runtime.print(`${head}; ${String(count)} ${count === 1 ? "process" : "processes"} survived`);
    for (const entry of report.survivors) runtime.print(`  pid ${String(entry.pid)} ${entry.basename} (${entry.label})`);
    for (const entry of report.zombies) runtime.print(`  zombie pid ${String(entry.pid)} ${entry.basename} (${entry.label})`);
    return EXIT.survivors;
  }
  if (!departed || report.verdict !== "none-running") {
    const unobserved = report.coverage === "partial" ? `; ${String(report.unobservedCount)} processes unobserved` : "";
    runtime.print(`${head}; ${report.verdict.replaceAll("-", " ")}${unobserved}`);
    return EXIT.unconfirmed;
  }
  return EXIT.closed;
}

/** AbortSignal.timeout's timer does not hold the process open, so a pending wait could end the command silently. */
function deadline(milliseconds: number): Readonly<{ signal: AbortSignal; clear: () => void }> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, milliseconds);
  return { signal: controller.signal, clear: () => { clearTimeout(timer); } };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
