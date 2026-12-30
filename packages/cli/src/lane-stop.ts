import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { isValidAgentName, type AgentKillMessage } from "@cairn/contract";
import { installProgressClock, installWait } from "./install-progress.ts";
import { callerIsLane, isUnpanedLane, LANE_EXIT, LaneRefusal, runOnLane, type LaneCommandRuntime, type LaneRequest, type LaneTarget } from "./lane-target.ts";
import { CALLER_PANE_REFUSALS, callerPane, closeLaneAndReport, createPaneCheck, laneKill, LANE_STOP_MILLISECONDS, PANE_CHECK_MILLISECONDS, type PaneCheck } from "@cairn/host-service/plane-client";

export const LANE_STOP_USAGE = "  cairn lane stop <agent> [--machine <node>] [--with-lanes-left]\n"
  + "  Closes a lane's pane on any machine. Only its parent orchestrator, the director or the operator may.\n"
  + "  The named director can stop agents in crews it directs. --with-lanes-left leaves an orchestrator's lanes running.\n"
  + "  --machine picks the agent's machine when its name is on several.\n"
  + "  Exit: 0 closed, 3 processes survived, 4 not confirmed, 5 machine offline, 1 refused, 2 usage.";

const COMMAND = { name: "stop", action: "stop a lane", budgetMilliseconds: LANE_STOP_MILLISECONDS, includeOrchestrators: true };
const LANES_REFUSED = "stop refused: lanes do not stop lanes";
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

async function stop({ plane, lane, caller, role, directorStop: directorCaller, needsCrewRole }: LaneTarget,
  withLanesLeft: boolean, signal: AbortSignal, runtime: LaneStopRuntime): Promise<number> {
  const crewStop = role !== "orchestrator" && directorCaller;
  if (!crewStop && callerIsLane(caller, runtime.environment)) throw new LaneRefusal(role === "lane" ? LANES_REFUSED
    : "stop refused: only the named director can stop an orchestrator");
  if (withLanesLeft && role !== "orchestrator" && !(crewStop && needsCrewRole)) {
    throw new LaneRefusal("stop refused: --with-lanes-left requires an orchestrator");
  }
  let directorStop: Pick<AgentKillMessage, "callerPaneId" | "callerScope" | "withLanesLeft"> = {};
  if (role === "orchestrator" || crewStop) {
    const pane = callerPane(runtime.environment);
    if ("refusal" in pane) throw new LaneRefusal(`stop refused: ${CALLER_PANE_REFUSALS[pane.refusal]}`);
    const check = runtime.checkPane ?? createPaneCheck(runtime.environment,
      { limit: () => AbortSignal.any([signal, AbortSignal.timeout(PANE_CHECK_MILLISECONDS)]) });
    const failure = await installWait({ ...runtime, elapsed: true }, "checking the pane", installProgressClock,
      () => check(pane.paneId));
    if (failure !== undefined) throw new LaneRefusal(`stop refused: ${CALLER_PANE_REFUSALS[failure.refusal]}${"cause" in failure ? ` (${failure.cause})` : ""}`);
    directorStop = { callerPaneId: pane.paneId, ...(crewStop ? { callerScope: "crew" } : {}),
      ...(withLanesLeft ? { withLanesLeft } : {}) };
  }
  signal.throwIfAborted();
  const kill = laneKill(lane, `lane-stop-${randomUUID()}`, directorStop);
  return await installWait({ ...runtime, elapsed: true }, `stopping ${lane.name} on ${lane.nodeId}`, installProgressClock, async () => {
    const outcome = await closeLaneAndReport(plane, kill, lane.name, signal, runtime.reportMarginMilliseconds);
    for (const evidence of outcome.evidence) runtime.print(evidence);
    if ("error" in outcome) {
      if (outcome.kind === "offline") throw new LaneRefusal(`${kill.nodeId} is offline (${outcome.error.code})`, EXIT.offline);
      throw new LaneRefusal(`stop refused (${outcome.error.code}): ${outcome.error.message}`);
    }
    if (outcome.kind === "unconfirmed") throw new LaneRefusal(outcome.text, EXIT.unconfirmed);
    for (const line of outcome.text.split("\n")) runtime.print(line);
    if (outcome.kind === "survivors") return EXIT.survivors;
    return outcome.kind === "uncertain-report" ? EXIT.unconfirmed : EXIT.closed;
  });
}
