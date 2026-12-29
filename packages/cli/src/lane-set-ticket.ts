import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { isValidAgentName } from "@cairn/contract";
import { isLaneTicketKey } from "@cairn/contract/fleet";
import { installProgressClock, installWait } from "./install-progress.ts";
import { callerIsLane, isUnpanedLane, LANE_EXIT, LaneRefusal, messageOf, OFFLINE_CODES, runOnLane, type LaneCommandRuntime, type LaneRequest, type LaneTarget } from "./lane-target.ts";
import { checkLane } from "./managed-lane-start.ts";

export const LANE_SET_TICKET_USAGE = "  cairn lane set-ticket <lane> <KEY> [--machine <node>]\n"
  + "  Shows a running lane on the approved ticket it continues with. Only its parent orchestrator, the director or the operator may.\n"
  + "  Reopening the lane without a ticket may lose the change.\n"
  + "  --machine picks the lane's machine when its name is on several.\n"
  + "  Exit: 0 changed, 4 not confirmed, 5 machine offline, 1 refused, 2 usage.";
const COMMAND = { name: "set-ticket", action: "change a lane", budgetMilliseconds: 30_000 };
const LANES_REFUSED = "set-ticket refused: lanes do not change tickets";

function parseRequest(args: readonly string[]): LaneRequest & Readonly<{ ticket: string }> {
  const { positionals: [lane, ticket, ...rest], values: { machine } } =
    parseArgs({ args: [...args], allowPositionals: true, strict: true, options: { machine: { type: "string" } } });
  if (rest.length > 0 || lane === undefined || !isValidAgentName(lane) || !isLaneTicketKey(ticket) || machine?.trim() === "") {
    throw new Error("invalid lane set-ticket command");
  }
  return { lane, ticket, machine };
}

export async function runLaneSetTicketCommand(args: readonly string[], runtime: LaneCommandRuntime): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    runtime.print(LANE_SET_TICKET_USAGE);
    return LANE_EXIT.done;
  }
  let request;
  try { request = parseRequest(args); }
  catch (error) {
    runtime.warn(`cairn: ${messageOf(error)}\n${LANE_SET_TICKET_USAGE}`);
    return LANE_EXIT.usage;
  }
  if (isUnpanedLane(runtime.environment)) {
    runtime.warn(`cairn: ${LANES_REFUSED}`);
    return LANE_EXIT.refused;
  }
  const { ticket } = request;
  const progress = { ...runtime, elapsed: true };
  try {
    await installWait(progress, `checking ${ticket}`, installProgressClock, endLine =>
      checkLane({ ticket }, runtime.environment, runtime.signal, note => { endLine(); runtime.warn(`cairn: lane check: ${note}`); }));
  } catch (error) {
    runtime.warn(`cairn: lane check: ${messageOf(error)}`);
    return LANE_EXIT.refused;
  }
  return await runOnLane(COMMAND, request, runtime, (target, signal) =>
    installWait(progress, `setting ${ticket}`, installProgressClock, () => setTicket(target, ticket, signal, runtime)));
}

async function setTicket({ plane, lane, caller }: LaneTarget, ticket: string, signal: AbortSignal, runtime: LaneCommandRuntime): Promise<number> {
  if (callerIsLane(caller, runtime.environment)) throw new LaneRefusal(LANES_REFUSED);
  const { nodeId, agentId, occurrenceId, name } = lane;
  const requestId = `lane-set-ticket-${randomUUID()}`;
  const start = plane.history().length;
  const unconfirmed = () => new LaneRefusal(`${name} on ${nodeId}: ${ticket} may be saved; check the lane in Tracked work`, LANE_EXIT.unconfirmed);
  plane.send({ type: "agent.ticket.set", requestId, nodeId, agentId, occurrenceId, ticket });
  const reply = await plane.waitFor(message => (message.type === "error" || message.type === "agent.ticket.set.result") && message.requestId === requestId
    ? message : undefined, signal, start).catch((error: unknown) => {
    runtime.warn(`cairn: ${messageOf(error)}`);
    throw unconfirmed();
  });
  if (reply.type === "error") {
    if (reply.code === "delivery-unconfirmed") throw unconfirmed();
    if (OFFLINE_CODES.has(reply.code)) throw new LaneRefusal(`${nodeId} is offline (${reply.code})`, LANE_EXIT.offline);
    throw new LaneRefusal(`set-ticket refused (${reply.code}): ${reply.message}`);
  }
  switch (reply.outcome) {
    case "updated": runtime.print(`${name} on ${nodeId} now on ${ticket}`); return LANE_EXIT.done;
    case "not-lane": throw new LaneRefusal(`set-ticket refused: ${name} is not a lane`);
    case "unbound": throw new LaneRefusal(`set-ticket refused: ${name} has no Cairn agent ID`);
    case "unsupported": throw new LaneRefusal(`set-ticket refused: ${nodeId} cannot change a lane's ticket`);
  }
}
