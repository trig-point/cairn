import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { isValidAgentName, type AgentKillMessage, type AgentKillReportMessage } from "@cairn/contract";
import { occurrenceLeaseKey } from "@cairn/sidecar";
import { installProgressClock, installWait } from "./install-progress.ts";
import { callerIsLane, isUnpanedLane, LANE_EXIT, LaneRefusal, messageOf, OFFLINE_CODES, runOnLane, type LaneCommandRuntime, type LaneRequest, type LaneTarget } from "./lane-target.ts";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, PANE_CHECK_MILLISECONDS, type PaneCheck, type PlaneConnection } from "@cairn/host-service/plane-client";

export const LANE_STOP_USAGE = "  cairn lane stop <agent> [--machine <node>] [--with-lanes-left]\n"
  + "  Closes a lane's pane on any machine. Only its parent orchestrator, the director or the operator may.\n"
  + "  The named director can stop an orchestrator it directs. --with-lanes-left leaves its lanes running.\n"
  + "  --machine picks the agent's machine when its name is on several.\n"
  + "  Exit: 0 closed, 3 processes survived, 4 not confirmed, 5 machine offline, 1 refused, 2 usage.";

const COMMAND = { name: "stop", action: "stop a lane", budgetMilliseconds: 60_000, includeOrchestrators: true };
const LANES_REFUSED = "stop refused: lanes do not stop lanes";
/** Past the report's due time, how long the command still waits for it. */
const REPORT_MARGIN_MILLISECONDS = 5_000;
const EXIT = { ...LANE_EXIT, closed: LANE_EXIT.done, survivors: 3 } as const;

export type LaneStopRuntime = LaneCommandRuntime & Readonly<{ reportMarginMilliseconds?: number; checkPane?: PaneCheck | undefined }>;

export function parseLaneStopRequest(args: readonly string[]): (LaneRequest & Readonly<{ withLanesLeft: boolean }>) | undefined {
  let parsed;
  try { parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true,
    options: { machine: { type: "string" }, "with-lanes-left": { type: "boolean", default: false } } }); }
  catch { return undefined; }
  const [lane] = parsed.positionals;
  if (parsed.positionals.length !== 1 || lane === undefined || !isValidAgentName(lane)) return undefined;
  if (parsed.values.machine !== undefined && parsed.values.machine.trim().length === 0) return undefined;
  return { lane, machine: parsed.values.machine, withLanesLeft: parsed.values["with-lanes-left"] };
}

export async function runLaneStopCommand(args: readonly string[], runtime: LaneStopRuntime): Promise<number> {
  const request = parseLaneStopRequest(args);
  if (request === undefined) {
    runtime.warn(`cairn: invalid lane stop command\n${LANE_STOP_USAGE}`);
    return EXIT.usage;
  }
  if (isUnpanedLane(runtime.environment)) {
    runtime.warn(`cairn: ${LANES_REFUSED}`);
    return EXIT.refused;
  }
  return await runOnLane(COMMAND, request, runtime, (target, signal) => stop(target, request.withLanesLeft, signal, runtime));
}

async function stop({ plane, lane, caller, role }: LaneTarget, withLanesLeft: boolean, signal: AbortSignal, runtime: LaneStopRuntime): Promise<number> {
  if (callerIsLane(caller, runtime.environment)) throw new LaneRefusal(role === "lane" ? LANES_REFUSED
    : "stop refused: only the named director can stop an orchestrator");
  let directorStop: Pick<AgentKillMessage, "callerPaneId" | "withLanesLeft"> = {};
  if (role === "orchestrator") {
    const pane = callerPane(runtime.environment);
    if ("refusal" in pane) throw new LaneRefusal(`stop refused: ${CALLER_PANE_REFUSALS[pane.refusal]}`);
    const check = runtime.checkPane ?? createPaneCheck(runtime.environment,
      { limit: () => AbortSignal.any([signal, AbortSignal.timeout(PANE_CHECK_MILLISECONDS)]) });
    const failure = await installWait({ ...runtime, elapsed: true }, "checking the pane", installProgressClock,
      () => check(pane.paneId));
    if (failure !== undefined) throw new LaneRefusal(`stop refused: ${CALLER_PANE_REFUSALS[failure.refusal]}${"cause" in failure ? ` (${failure.cause})` : ""}`);
    directorStop = { callerPaneId: pane.paneId, ...(withLanesLeft ? { withLanesLeft } : {}) };
  } else if (withLanesLeft) throw new LaneRefusal("stop refused: --with-lanes-left requires an orchestrator");
  signal.throwIfAborted();
  const kill: AgentKillMessage = { type: "agent.kill", requestId: `lane-stop-${randomUUID()}`, nodeId: lane.nodeId,
    sessionId: lane.sessionId ?? occurrenceLeaseKey(lane.nodeId, lane.occurrenceId).sessionId, agentId: lane.agentId,
    // The schema needs epoch >= 1; with takeover the plane uses the epoch it claims instead.
    occurrenceId: lane.occurrenceId, paneId: lane.paneId, epoch: 1, takeover: true, ...directorStop };
  const where = `${lane.name} on ${lane.nodeId}`;
  return await installWait({ ...runtime, elapsed: true }, `stopping ${where}`, installProgressClock,
    async () => await closeAndReport(plane, kill, where, signal, runtime));
}

async function closeAndReport(plane: PlaneConnection, kill: AgentKillMessage, where: string, signal: AbortSignal, runtime: LaneStopRuntime): Promise<number> {
  const start = plane.history().length;
  plane.send(kill);
  // Once the kill is sent, the pane may already be closed, so a lost socket, an abort, or the budget is not a refusal.
  try { return await readOutcome(plane, kill, where, start, signal, runtime); }
  catch (error) {
    if (error instanceof LaneRefusal) throw error;
    throw new LaneRefusal(`${where}: the close is not confirmed (${messageOf(error)})`, EXIT.unconfirmed);
  }
}

async function readOutcome(plane: PlaneConnection, kill: AgentKillMessage, where: string, start: number, signal: AbortSignal,
  runtime: LaneStopRuntime): Promise<number> {
  const answer = await plane.waitFor(message => message.type === "error" || message.type === "agent.kill.ack"
    ? (message.requestId === kill.requestId ? message : undefined) : undefined, signal, start);
  if (answer.type === "error") {
    if (OFFLINE_CODES.has(answer.code)) throw new LaneRefusal(`${kill.nodeId} is offline (${answer.code})`, EXIT.offline);
    throw new LaneRefusal(`stop refused (${answer.code}): ${answer.message}`);
  }
  if (answer.daemonResult !== "accepted") throw new LaneRefusal(`${where}: the machine did not confirm the close`, EXIT.unconfirmed);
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
    throw new LaneRefusal(`${where}: no process report arrived; the close is not confirmed`, EXIT.unconfirmed);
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
    throw new LaneRefusal(`${where}: the pane closed but is still listed in the roster`, EXIT.unconfirmed);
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
