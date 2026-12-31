import { occurrenceLeaseKey, type AgentKillAckMessage, type AgentKillMessage, type AgentKillReportMessage, type AgentKillStalledMessage, type ServerMessage } from "@cairn/contract";
import { readFleetRoster, type FleetRoster } from "@cairn/contract/fleet";
import { awaitFeedSnapshot, type PlaneConnection } from "./plane-snapshot.ts";

export const LANE_STOP_MILLISECONDS = 60_000;
const REPORT_MARGIN_MILLISECONDS = 5_000;
export const OFFLINE_CODES: ReadonlySet<string> = new Set(["machine-not-connected", "feed-unavailable"]);

type FleetAgent = FleetRoster["agents"][number];

export class LaneLookupError extends Error {
  readonly offline: boolean;

  constructor(message: string, offline: boolean) {
    super(message);
    this.offline = offline;
  }
}

/** Wait for the initial roster and refuse a missing or unfinished feed before selecting a target. */
export async function readLaneSnapshot(plane: PlaneConnection, options: Parameters<typeof awaitFeedSnapshot>[1]) {
  await awaitFeedSnapshot(plane, { ...options, onFeedError: message => new LaneLookupError(
    `refused (${message.code}): ${message.message}`, OFFLINE_CODES.has(message.code)) });
  const history = plane.history();
  const reported = [...new Set(history.flatMap(message => message.type === "agent.feed.status" && message.nodeId !== undefined
    ? [message.nodeId] : []))].sort();
  return { roster: readFleetRoster(history, options.nodeId), reported };
}

export function findLane({ roster, reported }: Awaited<ReturnType<typeof readLaneSnapshot>>, name: string, machine: string | undefined,
  machineHint: string, action: string): FleetAgent {
  if (reported.length === 0) throw new LaneLookupError("the fleet agent list has not arrived; retry", true);
  const searched = machine === undefined ? reported : [machine];
  const down = searched.filter(node => roster.feed(node) === "down");
  if (down.length > 0) throw new LaneLookupError(machine !== undefined ? `${machine} is offline`
    : `${down.join(", ")} ${down.length === 1 ? "is" : "are"} offline; add ${machineHint} to ${action} elsewhere`, true);
  const pending = searched.filter(node => roster.feed(node) === "pending");
  if (pending.length > 0) throw new LaneLookupError(`${pending.join(", ")}'s agent list has not arrived; retry`, true);
  if (machine !== undefined && !reported.includes(machine)) throw new LaneLookupError(`agent list unavailable: ${machine}`, true);
  const named = roster.agents.filter(agent => agent.name === name && (machine === undefined || agent.nodeId === machine));
  const [lane] = named;
  if (lane === undefined) throw new LaneLookupError(`unknown agent ${name}${machine === undefined ? "" : ` on ${machine}`}`, false);
  if (named.length > 1) throw new LaneLookupError(new Set(named.map(agent => agent.nodeId)).size > 1
    ? `${name} is on several machines; add ${machineHint}` : `${name} is ambiguous on ${lane.nodeId}`, false);
  return lane;
}

export function laneKill(lane: FleetAgent, requestId: string, options: Pick<AgentKillMessage, "callerPaneId" | "callerScope" | "withLanesLeft">): AgentKillMessage {
  return { type: "agent.kill", requestId, nodeId: lane.nodeId, agentId: lane.agentId,
    sessionId: lane.sessionId ?? occurrenceLeaseKey(lane.nodeId, lane.occurrenceId).sessionId,
    occurrenceId: lane.occurrenceId, paneId: lane.paneId, epoch: 1, takeover: true, ...options };
}

type HostError = Extract<ServerMessage, { type: "error" }>;
type Outcome =
  | { kind: "closed" | "joined" | "survivors" | "uncertain-report" | "unconfirmed"; text: string }
  | { kind: "refused" | "offline"; error: HostError };
type KillAnswer = Outcome & { evidence: string[] };
type KillReply = AgentKillAckMessage | AgentKillStalledMessage | AgentKillReportMessage;

function matches(reply: KillReply, kill: AgentKillMessage): boolean {
  return reply.requestId === kill.requestId && reply.nodeId === kill.nodeId && reply.agentId === kill.agentId
    && reply.occurrenceId === kill.occurrenceId && reply.sessionId === kill.sessionId && reply.paneId === kill.paneId;
}

export async function closeLaneAndReport(plane: PlaneConnection, kill: AgentKillMessage, name: string, signal: AbortSignal,
  reportMarginMilliseconds = REPORT_MARGIN_MILLISECONDS): Promise<KillAnswer> {
  const where = `${name} on ${kill.nodeId}`;
  const start = plane.history().length;
  signal.throwIfAborted();
  let outcome: Outcome;
  try {
    plane.send(kill);
    outcome = await readOutcome(plane, kill, where, start, signal, reportMarginMilliseconds);
  } catch (error) {
    outcome = { kind: "unconfirmed", text: `${where}: the close is not confirmed (${error instanceof Error ? error.message : String(error)})` };
  }
  const evidence = plane.history().slice(start).flatMap(message => message.type === "agent.kill.stalled" && matches(message, kill)
    ? [`${where}: pane departure not seen after ${String(message.waitedMs)} ms (${message.evidence})`] : []);
  return { ...outcome, evidence };
}

async function readOutcome(plane: PlaneConnection, kill: AgentKillMessage, where: string, start: number, signal: AbortSignal,
  margin: number): Promise<Outcome> {
  const answer = await plane.waitFor(message => (message.type === "error" && message.requestId === kill.requestId)
    || (message.type === "agent.kill.ack" && matches(message, kill)) ? message : undefined, signal, start);
  if (answer.type === "error") {
    if (answer.code === "internal") return { kind: "unconfirmed", text: `${where}: the close is not confirmed (internal: ${answer.message})` };
    return { kind: OFFLINE_CODES.has(answer.code) ? "offline" : "refused", error: answer };
  }
  if (answer.daemonResult !== "accepted") return { kind: "unconfirmed", text: `${where}: the machine did not confirm the close` };
  let outcome: Outcome = { kind: "joined", text: `${where}: close accepted, no process report; gone from the roster` };
  if (answer.reportDueMs !== undefined) {
    const report = await boundedWait(plane, message => message.type === "agent.kill.report" && message.revision === 1 && matches(message, kill)
      ? message : undefined, start, signal, answer.reportDueMs + margin);
    if (report === undefined) return { kind: "unconfirmed", text: `${where}: no process report arrived; the close is not confirmed` };
    outcome = reportOutcome(where, report);
    if (outcome.kind !== "closed") return outcome;
  }
  const gone = await boundedWait(plane, message => message.type === "agent.gone" && (message.nodeId ?? kill.nodeId) === kill.nodeId
    && message.occurrenceId === kill.occurrenceId ? true : undefined, start, signal, margin);
  if (gone === true) return outcome;
  const listed = answer.reportDueMs === undefined ? "close accepted, no process report; still listed in the roster"
    : "the pane closed but is still listed in the roster";
  return { kind: "unconfirmed", text: `${where}: ${listed}` };
}

function reportOutcome(where: string, report: AgentKillReportMessage): Outcome {
  const departed = report.departure !== "not-confirmed";
  const head = departed ? `${where}: pane closed (${report.departure})` : `${where}: pane close not confirmed (${report.departureReason ?? "unknown"})`;
  const count = report.survivors.length;
  const survivors = count > 0 || report.verdict === "survivors";
  if (departed && report.fullyRemoved && !survivors && report.zombies.length === 0
    && report.coverage === "complete" && report.verdict === "none-running") {
    return { kind: "closed", text: `${head}; nothing left running; gone from the roster` };
  }
  const summary = survivors ? `${String(count)} ${count === 1 ? "process" : "processes"} survived`
    : report.verdict === "none-running" ? "process removal not confirmed" : report.verdict.replaceAll("-", " ");
  const unobserved = report.coverage === "partial" ? `; ${String(report.unobservedCount)} processes unobserved` : "";
  const details = [
    `${head}; ${summary}${unobserved}`,
    ...report.survivors.map(entry => `  pid ${String(entry.pid)} ${entry.basename} (${entry.label})`),
    ...report.zombies.map(entry => `  zombie pid ${String(entry.pid)} ${entry.basename} (${entry.label})`),
  ];
  return { kind: survivors ? "survivors" : "uncertain-report", text: details.join("\n") };
}

/** Keep the process alive while waiting; AbortSignal.timeout alone does not hold it open. */
async function boundedWait<Value>(plane: PlaneConnection, match: (message: ServerMessage) => Value | undefined,
  start: number, signal: AbortSignal, milliseconds: number): Promise<Value | undefined> {
  const due = new AbortController();
  const timer = setTimeout(() => { due.abort(); }, milliseconds);
  try { return await plane.waitFor(match, AbortSignal.any([signal, due.signal]), start); }
  catch (error) {
    if (!due.signal.aborted || signal.aborted) throw error;
    return undefined;
  } finally { clearTimeout(timer); }
}
