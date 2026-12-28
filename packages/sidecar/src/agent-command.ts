import { AGENT_COMMANDS, CLAUDE_MCP_START_TIMEOUT_MILLISECONDS, resolveFleetParentRef, roleForAgentName, type AgentCommandName,
  type AgentCommandRequestMessage, type AgentCommandResultMessage, type ErrorMessage, type PromptSender } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";

import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import { checkNamedDirector } from "./named-director.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { toGroupable, type AgentCommandOutcome, type SenderIdentityStore } from "./sender-identity.ts";

/** Past the connector's own wait, which is Claude's start limit for a server. */
const PROOF_DEADLINE_MILLISECONDS = CLAUDE_MCP_START_TIMEOUT_MILLISECONDS + 15_000;
const NOT_DIRECTED = "you do not direct this agent";
const TAKEN = "this send ID was used for something else";
const NO_OUTPUT = "no output in time; the text may still be in the input box, or went out with what the operator typed";
/** Router codes that are only ever answered before a key is sent; any other leaves the send unknown. */
export const NOTHING_TYPED: ReadonlySet<ErrorMessage["code"]> = new Set(["operator-session-required", "stale-owner", "no-lease",
  "not-found", "machine-not-connected", "input-overloaded", "unauthorized"]);

export type AgentCommandOptions = Readonly<{
  feed: Pick<FeedConsumer, "getRoster" | "rosterTargets">;
  identities: Pick<SenderIdentityStore, "resolvePromptSender" | "resolvePaneIdentity" | "readAgentCommand" | "beginAgentCommand" | "finishAgentCommand" | "trackAgentCommand">;
  asks: Parameters<typeof checkNamedDirector>[2]["asks"] & Readonly<{ readDirectedCrews(): string[] }>;
  leases: Pick<LeaseRegistry, "claim" | "release">;
  holderOf: MachineAuthorityRegistry["holderOf"];
  holdsOperatorView: (ownerId: string) => boolean;
  input: Pick<SessionInputHandler, "handleClientMessage">;
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnected: (nodeId: string) => boolean;
  diagnostics: (error: unknown) => void;
  clock?: MonotonicClock;
}>;

type Target = Readonly<{ nodeId: string; occurrenceId: string; sessionId: string; terminalId: string }>;

const refused = (reason: string): AgentCommandOutcome => ({ outcome: "refused", reason });

type RosterEntry = ReturnType<FeedConsumer["getRoster"]>[number];

const herdrName = ({ message }: RosterEntry) => message.agentName ?? message.restoredName;
/** The feed carries only a saved role. Orchestrators mostly have none and are known by their name, as `cairn lane` reads it. */
export const roleOf = (entry: RosterEntry) => entry.message.role ?? roleForAgentName(herdrName(entry) ?? "");

/**
 * Who may send: an orchestrator to the agents under it, or the named director to a crew the operator ticked and the
 * agents under it. Read again before the keys go, since either can end while the request waits.
 */
function mayCommand(options: AgentCommandOptions, context: RouterHandlerContext, message: AgentCommandRequestMessage, target: Target): boolean {
  if (message.senderRef.kind !== "pane") return false;
  const roster = options.feed.getRoster({ completedOnly: true });
  const agents = roster.map(toGroupable);
  const caller = roster.findIndex((entry) => entry.nodeId === context.laneNodeId && entry.message.paneId === message.senderRef.value);
  const at = roster.findIndex((entry) => entry.nodeId === target.nodeId && entry.message.occurrenceId === target.occurrenceId);
  // The target first, then each parent above it.
  const chain: number[] = [];
  for (let index = at; index >= 0 && !chain.includes(index);) {
    chain.push(index);
    // Unreadable parent links can leave a stale reference, so they are not followed (as `cairn lane` refuses on them).
    const parentRef = roster[index]!.message.parentLinksUnavailable === true ? undefined : agents[index]!.parentRef;
    const parent = parentRef === undefined ? undefined : resolveFleetParentRef(agents, parentRef);
    index = parent === undefined ? -1 : agents.indexOf(parent);
  }
  if (caller >= 0 && roleOf(roster[caller]!) === "orchestrator" && chain.indexOf(caller) > 0) return true;
  if ("refused" in checkNamedDirector(context, message.senderRef.value, options)) return false;
  // The asks page lists a crew by its orchestrator's Herdr name, as Tracked work does (`findOrchestrator`).
  const crews = new Set(options.asks.readDirectedCrews().flatMap((name) => {
    const named = roster.flatMap((entry, index) => (herdrName(entry) === name ? [index] : []));
    return named.length === 1 && roleOf(roster[named[0]!]!) === "orchestrator" ? named : [];
  }));
  return chain.some((index) => crews.has(index));
}

/** The record of who sent: the resolved name and machine, with the role the permission was read from. */
function senderOf(options: AgentCommandOptions, context: RouterHandlerContext, message: AgentCommandRequestMessage, target: Target): PromptSender | undefined {
  const roster = options.feed.getRoster({ completedOnly: true });
  const sender = options.identities.resolvePromptSender({ isOperator: false, laneNodeId: context.laneNodeId!,
    senderRef: message.senderRef, targetNodeId: target.nodeId, targetSessionId: target.sessionId, targetOccurrenceId: target.occurrenceId }, roster);
  const caller = roster.find((entry) => entry.nodeId === context.laneNodeId && entry.message.paneId === message.senderRef.value);
  return sender === undefined || caller === undefined ? undefined : { ...sender, kind: roleOf(caller), relation: "your" };
}

function findTarget(options: AgentCommandOptions, { nodeId, occurrenceId }: AgentCommandRequestMessage): Target | string {
  const entry = options.feed.getRoster({ completedOnly: true })
    .find((candidate) => candidate.nodeId === nodeId && candidate.message.occurrenceId === occurrenceId);
  if (entry === undefined) return "no such agent";
  const { agentKind, sessionId } = entry.message;
  const terminalId = options.feed.rosterTargets(nodeId)?.find((listed) => listed.occurrenceId === occurrenceId)?.terminalId;
  if (agentKind !== "claude") return `${agentKind} has no reconnect command; start a new session`;
  return sessionId === null || terminalId === undefined ? "the agent has no session yet" : { nodeId, occurrenceId, sessionId, terminalId };
}

/** Types under an input lease of its own, then reads what the command wrote. */
async function typeAndProve(options: AgentCommandOptions, context: RouterHandlerContext, message: AgentCommandRequestMessage,
  target: Target, sender: PromptSender): Promise<AgentCommandOutcome & { entryId?: string }> {
  const { nodeId, sessionId } = target;
  const key = { nodeId, sessionId };
  const ownerId = `agent.command.${message.requestId}`;
  const holder = options.holderOf(nodeId, sessionId);
  const operatorView = holder !== undefined && options.holdsOperatorView(holder.ownerId);
  if (holder !== undefined && !operatorView) return refused("another sender is typing to this agent");
  // One operator, one lease: a web view must not hold back the operator's own agents.
  const lease = options.leases.claim(key, ownerId, message.requestId, { takeover: operatorView });
  if (lease.type !== "lease.granted") return refused("another sender is typing to this agent");
  let mark: number | undefined;
  let directed = true;
  try {
    const answer = await options.input.handleClientMessage(
      { type: "session.prompt", requestId: message.requestId, nodeId, sessionId, occurrenceId: target.occurrenceId,
        epoch: lease.epoch, prompt: AGENT_COMMANDS[message.command as AgentCommandName].text },
      ownerId, undefined, undefined, undefined, "automation", undefined, undefined, undefined,
      { receiptOnly: true, sender, current: () => isCurrentLane(context),
        canDispatch: () => (directed = mayCommand(options, context, message, target)),
        expectedTerminalId: target.terminalId,
        idleEmpty: { claudeSessionId: sessionId, onMark: (transcriptMark) => { mark = transcriptMark; } } });
    if (!directed) return refused(NOT_DIRECTED);
    if (answer.type === "error") {
      return NOTHING_TYPED.has(answer.code) ? refused(answer.message) : { outcome: "not-confirmed", reason: answer.message };
    }
  } finally {
    options.leases.release(key, ownerId, lease.epoch, message.requestId);
  }
  if (mark === undefined) return { outcome: "not-confirmed", reason: NO_OUTPUT };
  return await prove(options, message, target, mark);
}

async function prove(options: AgentCommandOptions, message: AgentCommandRequestMessage, { nodeId, sessionId }: Target,
  from: number): Promise<AgentCommandOutcome & { entryId?: string }> {
  // A read holds no lease, so the caller carries no owner and never raises the fence.
  const caller: AuthorityCaller = { sessionKey: { nodeId, sessionId: "agent.command" }, ownerId: "agent.command", epoch: 0 };
  const outcome = options.authority.dispatch(nodeId, caller, "agent.command.proof",
    { claudeSessionId: sessionId, command: message.command, from },
    { deadline: Deadline.after(PROOF_DEADLINE_MILLISECONDS, options.clock ?? monotonicNowMs), mutation: false });
  if (outcome.kind !== "refused") {
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") {
      const { result } = settlement;
      if (result.state === "done") return { outcome: "done", entryId: result.entryId };
      return { outcome: "not-confirmed", reason: result.reason ?? NO_OUTPUT,
        ...(result.entryId === undefined ? {} : { entryId: result.entryId }) };
    }
    options.diagnostics(new Error("Agent command proof failed", { cause: settlement }));
  } else {
    options.diagnostics(new Error("Agent command proof was not sent", { cause: outcome }));
  }
  return { outcome: "not-confirmed", reason: NO_OUTPUT };
}

export function agentCommandDisposition(options: AgentCommandOptions): RouterDispositionTable["agent.command.request"] {
  async function run(message: AgentCommandRequestMessage, context: RouterHandlerContext): Promise<AgentCommandOutcome> {
    const { requestId, nodeId, occurrenceId, command, senderRef } = message;
    if (context.laneNodeId === undefined || !isCurrentLane(context) || senderRef.kind !== "pane") return refused("only an agent can send a command");
    const caller = { nodeId: context.laneNodeId, paneId: senderRef.value };
    // Before every live check: a repeat of a sent command must never read as refused because the fleet moved on.
    try {
      const known = options.identities.readAgentCommand({ requestId, command, nodeId, occurrenceId, caller: { ...caller, sender: { kind: "lane" } } });
      if (known === "taken") return refused(TAKEN);
      if (known !== undefined) return known;
    } catch (error: unknown) {
      options.diagnostics(error);
      return { outcome: "not-confirmed", reason: "the command record could not be read" };
    }
    const roster = options.feed.getRoster({ completedOnly: true });
    if (options.identities.resolvePaneIdentity(context.laneNodeId, senderRef.value, roster) === undefined) {
      return refused("your pane does not hold exactly one agent");
    }
    const target = findTarget(options, message);
    if (typeof target === "string") return refused(target);
    const sender = senderOf(options, context, message, target);
    if (sender === undefined || !mayCommand(options, context, message, target)) return refused(NOT_DIRECTED);
    if (!options.isConnected(nodeId)) return refused("that machine is not connected");
    if (!options.capabilitiesFor(nodeId).includes("agent.command.proof")) return refused("update Cairn on that machine");
    let saved: ReturnType<SenderIdentityStore["beginAgentCommand"]>;
    try {
      saved = options.identities.beginAgentCommand({ requestId, command, nodeId, occurrenceId,
        caller: { ...caller, sender } });
    } catch (error: unknown) {
      options.diagnostics(error);
      return refused("the command could not be recorded");
    }
    if (saved === "taken") return refused(TAKEN);
    if (saved !== "new") return saved;
    const settle = options.identities.trackAgentCommand(nodeId, target.sessionId);
    let result: AgentCommandOutcome & { entryId?: string };
    try {
      result = await typeAndProve(options, context, message, target, sender);
    } catch (error: unknown) {
      options.diagnostics(error);
      result = { outcome: "not-confirmed", reason: "the host failed while sending" };
    }
    const { entryId, ...answer } = result;
    try {
      options.identities.finishAgentCommand(requestId, answer, entryId, target);
    } catch (error: unknown) {
      options.diagnostics(error);
    } finally {
      settle();
    }
    return answer;
  }
  return { kind: "handler", async handle(message, context) {
    const answer = await run(message, context);
    context.send({ type: "agent.command.result", requestId: message.requestId, ...answer } satisfies AgentCommandResultMessage);
  } };
}
