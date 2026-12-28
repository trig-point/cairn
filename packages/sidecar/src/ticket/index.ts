import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import type { AgentTicketSetMessage, AgentTicketSetResultMessage, ErrorMessage, ServerMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { withCurrentFenceReadiness, type FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { AuthorityOutcome, MachineAuthorityRegistry } from "../connector-uplink/machine-authority.ts";
import type { FeedConsumer } from "../feed/index.ts";
import { refusalCode } from "../rename/index.ts";

export type AgentTicketHandlerOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  feed: Pick<FeedConsumer, "getRoster" | "lookupKillTarget">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[] | undefined;
  isConnectedFor: (nodeId: string) => boolean;
  callDeadlineMs: number;
  /** Hears a change the machine confirmed. */
  onConfirmed?: ((agent: ReturnType<FeedConsumer["getRoster"]>[number], ticket: string | undefined) => void) | undefined;
  /** Hears a change sent whose result never came. */
  onUnconfirmed?: ((agent: ReturnType<FeedConsumer["getRoster"]>[number]) => void) | undefined;
  clock?: MonotonicClock | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;
type Ready = Readonly<{ reply: ServerMessage }> | Readonly<{ dispatched: AuthorityOutcome<"agent.ticket.set"> }>;

/** Changes the ticket on a lane's record. It writes no pane, so it takes no lease and works while someone has the lane open. */
export class AgentTicketHandler {
  private readonly options: AgentTicketHandlerOptions;
  public constructor(options: AgentTicketHandlerOptions) { this.options = options; }

  public async handle(message: AgentTicketSetMessage, ownerId: string, current: () => boolean): Promise<ServerMessage> {
    const { requestId, nodeId, agentId, occurrenceId, ticket } = message;
    const result = (outcome: AgentTicketSetResultMessage["outcome"]): ServerMessage =>
      ({ type: "agent.ticket.set.result", requestId, nodeId, agentId, occurrenceId, outcome });
    const error = (code: ErrorMessage["code"], reason: string): ServerMessage => ({ type: "error", requestId, code, message: reason });
    const offline = () => error("machine-not-connected", `${nodeId} is not connected`);
    if (!this.options.isConnectedFor(nodeId)) return offline();
    const deadline = Deadline.after(this.options.callDeadlineMs, this.options.clock ?? monotonicNowMs);
    let changed: ReturnType<FeedConsumer["getRoster"]>[number] | undefined;
    const ready = await withCurrentFenceReadiness<Ready>({ authority: this.options.authority, nodeId, deadline,
      timer: this.options.timer ?? ((callback, delay) => { const handle = setTimeout(callback, delay); return () => clearTimeout(handle); }),
      runReady: () => {
        if (!current()) return { reply: error("unauthorized", "Operator sign-in required") };
        // Until the fence is acknowledged the machine lists no mutation, so support is read here.
        if (this.options.capabilitiesFor(nodeId)?.includes("agent.ticket.set") !== true) return { reply: result("unsupported") };
        const target = this.options.feed.lookupKillTarget(nodeId, agentId);
        changed = this.options.feed.getRoster().find(row => row.nodeId === nodeId && row.message.agentId === agentId);
        const lane = changed?.message;
        if (target?.occurrenceId !== occurrenceId || lane === undefined) return { reply: error("target-not-found", "The lane has changed") };
        if (lane.role !== undefined && lane.role !== "lane") return { reply: result("not-lane") };
        if (lane.cairnAgentIdStatus !== "bound") return { reply: result("unbound") };
        return { dispatched: this.options.authority.dispatch(nodeId,
          { sessionKey: { nodeId, sessionId: `ticket:${ownerId}:${requestId}` }, ownerId, epoch: 0 }, "agent.ticket.set",
          { paneId: target.paneId, occupant: { terminalId: target.terminalId, sessionId: target.sessionId ?? null }, ticket }, { deadline, mutation: true }) };
      }, onTimedOut: () => ({ reply: offline() }), onWaitRejected: () => ({ reply: error("internal", "The machine is not ready") }) });
    if ("reply" in ready) return ready.reply;
    if (ready.dispatched.kind === "refused") {
      return ready.dispatched.reason === "not-connected" ? offline() : error("internal", `Not sent: ${ready.dispatched.reason}`);
    }
    const { settlement } = await ready.dispatched.settled;
    if (settlement.outcome === "ok") {
      if (changed !== undefined) this.options.onConfirmed?.(changed, ticket);
      return result("updated");
    }
    if (settlement.outcome === "unsupported") return result("unsupported");
    if (settlement.outcome === "unknown" && changed !== undefined) this.options.onUnconfirmed?.(changed);
    if (settlement.outcome === "unknown") return error("delivery-unconfirmed", "The machine did not confirm the change");
    const code = settlement.outcome === "refused" ? refusalCode(settlement.reason) : settlement.outcome;
    return code === "not-found" ? error("target-not-found", "The lane has changed") : error("internal", `The machine refused: ${code}`);
  }
}
