import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { randomUUID } from "node:crypto";
import { AGENT_MESSAGE_ID_CONFLICT, FLEET_AGENTS_MAX_BYTES, UNRECORDED_LAUNCH_VALUE, checkAgentMessageText, fleetParentRefFromWire, fleetParentRefKey, fleetParentRefToWire, resolveFleetParentRef, resolveRelativeAgentSender,
  liveFaultSchema, stableAgentRef, type AgentMessageRequestMessage, type AgentMessageResultMessage, type AgentRole, type AgentStateMessage, type FleetAgentsResultMessage, type PromptSender, type UrgentPromptMark } from "@cairn/contract";
import { WAITING_FOR_BATCH_WORD } from "@cairn/contract/tracked-work";

import { listedAgents, mayBeAgent, messageRole, parentChain, parentWalk, roleOf, sameAgent, type ListedAgent } from "./agent-chain.ts";
import { agentMessageTargetKey, messageAgentRef as refOf, type AgentMessageDelivery, type HeldRoute, type MayWrite, type MessageAgent } from "./agent-message-delivery.ts";
import type { HarnessSuccessor } from "./harness-successors.ts";
import type { AgentMessageRequest, AgentMessageStore, NewAgentMessage, SavedAgentMessage } from "./agent-message-store.ts";
import { announceStored, DIRECTOR_MESSAGE_QUESTION_PREFIX, type directorInboxDisposition, type HostInboxSend } from "./director-inbox.ts";
import type { directorInboxWake } from "./director-inbox-wake.ts";
import { roleFaultAskId } from "./host-ask-id.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { isCurrentLane, type DirectorDesignation } from "./operator-asks.ts";
import { NOTICE_SENDER, type NoticeDelivery, type ReportAttemptSource, type ReportInbox } from "./router/report-prompts.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { toGroupable, type AgentRoleRef, type SenderIdentityStore } from "./sender-identity.ts";
import type { TerminalProtection, TerminalRecord } from "./terminal-record.ts";

type WireRef = ReturnType<typeof fleetParentRefToWire>;

type Answer = Omit<AgentMessageResultMessage, "type" | "requestId">;
type FleetAgent = Extract<FleetAgentsResultMessage["result"], { kind: "fleet" }>["agents"][number];
type FullFleetAgent = Extract<FleetAgent, { detail: "full" }>;

type Fleet = Readonly<{
  feed: Pick<FeedConsumer, "getRoster" | "absenceProvenFor" | "parentRosterUnread">;
  director: () => DirectorDesignation | null;
  /** A role somebody saved. The role on a listed row may be only what the agent's name says. */
  savedRole: (ref: AgentRoleRef) => AgentRole | undefined;
  savedCairnRefs?: () => readonly AgentRoleRef[];
  successor?: HarnessSuccessor;
  /** A plain terminal and what runs in it are the operator's: an agent never reaches one. Undefined while the host can't tell. */
  hidden: (nodeId: string, paneId: string, agentId: string) => boolean | undefined;
  machines: () => readonly string[];
}>;

/** An unreadable record hides every pane, which before typing would end every waiting message: it says "can't tell". */
export const hiddenPanes = (record: Pick<TerminalRecord, "rows">, protection: Pick<TerminalProtection, "hidesPane">): Fleet["hidden"] =>
  (nodeId, paneId, agentId) => record.rows(nodeId) === undefined ? undefined : protection.hidesPane(nodeId, paneId, agentId);

type AgentMessageOptions = Fleet & Readonly<{
  /** Undefined when the host could not open its saved messages. */
  messages: Readonly<{ store: AgentMessageStore; delivery: Pick<AgentMessageDelivery, "submit"> }> | undefined;
  inbox: Pick<ReturnType<typeof directorInboxDisposition>, "postMessage" | "findMessage" | "hostInbox">
    & Partial<Pick<ReturnType<typeof directorInboxDisposition>, "directorUrgentStatus">>;
  diagnostics: (error: unknown) => void;
  inboxAttempts?: ReportAttemptSource;
  tryUrgent?: ReturnType<typeof directorInboxWake>["tryUrgent"];
}>;

const refused = (reason: string): Answer => ({ outcome: "refused", reason });
const CONFLICTING_ID: Answer = { outcome: "not-confirmed", reason: AGENT_MESSAGE_ID_CONFLICT };
const URGENT_TARGET = "Urgent messages require a proven orchestrator or director";
const INBOX_UNAVAILABLE = "Host inbox unavailable";
const RECEIPT_UNREAD: Answer = { outcome: "not-confirmed", reason: "Inbox receipt unavailable. Retry with the same ID" };
const NOT_KEPT = "the host can't keep messages";
const UNREADABLE = "the host can't tell now who is under whom; try again";
const YOURSELF = "you can't send to yourself";
const CIRCLE = "the parent links form a circle";
const CANT_CHECK = "the host can't check that pane now";

const nameOf = (agent: ListedAgent): string => agent.herdrName ?? agent.name;

function unread(fleet: Fleet, machine?: string): string[] {
  const unreadParents = new Set(fleet.feed.getRoster({ completedOnly: true })
    .filter(({ nodeId, message }) => message.parentLinksUnavailable === true || fleet.feed.parentRosterUnread(nodeId, message.agentId))
    .map(({ nodeId }) => nodeId));
  return fleet.machines().filter(node => (machine === undefined || node === machine)
    && (!fleet.feed.absenceProvenFor(node) || unreadParents.has(node)));
}

const withUnread = (reason: string, unsearched: readonly string[]): string =>
  unsearched.length === 0 ? reason : `${reason}; not searched: ${unsearched.join(", ")}`;

const hiddenEntry = (fleet: Pick<Fleet, "hidden">, entry: ReturnType<FeedConsumer["getRoster"]>[number]): boolean | undefined =>
  fleet.hidden(entry.nodeId, entry.message.paneId, entry.message.agentId);

/** `nameless`: what a refusal says of a row that never had a Herdr name. No parent is read for it, so trying again can't help. */
type Row = ListedAgent & Readonly<{ hidden: boolean | undefined; roleUnread?: boolean; nameless?: string | undefined }>;

/** A lost name leaves the restored one behind, or an ID the connector couldn't settle. */
function neverNamed(fleet: Fleet, { nodeId, message }: ReturnType<FeedConsumer["getRoster"]>[number]): boolean {
  return message.agentName === undefined && message.restoredName === undefined && message.parentRef === undefined
    && (message.cairnAgentIdStatus === "none" || message.cairnAgentIdStatus === "bound")
    && message.parentLinksUnavailable !== true && !fleet.feed.parentRosterUnread(nodeId, message.agentId);
}

/** The rows as this command may trust them: what the feed doesn't know is marked here, not asked at each question. */
function readRows(fleet: Fleet, roster: ReturnType<FeedConsumer["getRoster"]>, diagnostics: (error: unknown) => void,
  uniqueSessions = false, extraAgents: readonly ListedAgent[] = [], sessionRosterKnown: (node: string) => boolean = () => true): Row[] {
  // The connector reads no parent for a row without a name, so none there says nothing.
  const agents = listedAgents(roster, (entry) => entry.message.agentName === undefined || fleet.feed.parentRosterUnread(entry.nodeId, entry.message.agentId));
  return agents.map((row, index) => {
    const entry = roster[index]!;
    const hidden = hiddenEntry(fleet, entry);
    const agent: { -readonly [Key in keyof Row]: Row[Key] } = { ...row, hidden };
    delete agent.role;
    if (hidden === true) {
      delete agent.parentRef;
      agent.linksUnreadable = false;
      return agent;
    }
    if (hidden === false && neverNamed(fleet, entry)) {
      agent.nameless = `the agent in pane ${entry.message.paneId} on ${entry.nodeId} has no name in Herdr`;
    }
    const refs = [stableAgentRef(agent), stableAgentRef({ ...agent, cairnAgentIdStatus: undefined })];
    try {
      const role = refs.reduce<AgentRole | undefined>((saved, ref) => saved ?? (ref && (!uniqueSessions || ref.kind !== "session"
        || (sessionRosterKnown(ref.node) && [...agents, ...extraAgents].filter(other => other.nodeId === ref.node
          && other.sessionId === agent.sessionId && (other.agentKind === undefined || other.agentKind === agent.agentKind)).length === 1))
        ? fleet.savedRole(ref) : undefined), undefined);
      if (role !== undefined) return { ...agent, role };
      const status = agent.cairnAgentIdStatus;
      return status === "unproven" || status === "store-unreadable" ? { ...agent, roleUnread: true } : agent;
    } catch (error: unknown) {
      diagnostics(error);
      return { ...agent, roleUnread: true };
    }
  });
}

/** The designation leads to no settled row, and this one may be it: nothing is typed to it or from it. */
function mayBeDirector(fleet: Fleet, agents: readonly ListedAgent[], at: number): boolean {
  const ref = fleet.director()?.ref;
  return ref?.kind === "cairn" && directorAt(fleet, agents) === -1 && agents[at]!.nodeId === ref.node
    && mayBeAgent({ node: ref.node, agentKind: "", sessionId: "", cairnAgentId: ref.value }, agents[at]!);
}

function directorAt(fleet: Fleet, agents: readonly ListedAgent[]): number {
  const named = fleet.director();
  const found = named === null ? undefined : resolveFleetParentRef(agents, fleetParentRefFromWire(named.ref));
  return found === undefined ? -1 : agents.indexOf(found);
}

function fleetAgentState(message: AgentStateMessage, role: AgentRole | "unknown"): FullFleetAgent["state"] {
  switch (message.state) {
    case "running": return message.background ? "background" : "working";
    case "waiting":
      if (message.activeRun) return "waiting on run";
      if (message.reviewPullRequest && role === "lane") return message.reviewQueueWaiting ? WAITING_FOR_BATCH_WORD : "in PR";
      return "idle";
    case "starting":
      if (message.hasWorked) return "running";
      return message.inputReady ? "idle" : "starting";
    case "unknown":
      switch (message.unknownReason) {
        case "screen-pending": return "checking the screen";
        case "not-observed": return "input unknown, screen not read";
        case "background-unread": return "activity unknown";
        default: return "input unknown";
      }
    case "blocked": return "blocked";
    case "question": return "question";
  }
}

export function fleetAgentsDisposition(options: Fleet & Readonly<{
  feed: Fleet["feed"] & Pick<FeedConsumer, "readFeedStatuses" | "getUnlistedAgents" | "unlistedAgentState" | "listedAgents">;
  identities: Pick<SenderIdentityStore, "resolvePaneIdentity" | "alternateRef">;
  inbox: Pick<ReturnType<typeof directorInboxDisposition>["hostInbox"], "unreadCount">;
  diagnostics: (error: unknown) => void;
}>): RouterDispositionTable["fleet-agents-request"] {
  return { kind: "handler", handle({ requestId, paneId }, context) {
    const answer = (): FleetAgentsResultMessage["result"] => {
      if (context.laneNodeId === undefined || !isCurrentLane(context)) return { kind: "error", detail: "Only an authenticated agent can list agents" };
      const published = options.feed.getRoster({ completedOnly: true });
      const unlisted = options.feed.getUnlistedAgents();
      const unlistedStates = unlisted.map(agent => ({ agent, message: options.feed.unlistedAgentState(agent) }));
      const roster = [...published, ...unlistedStates.flatMap(({ agent, message }) => message === undefined ? [] : [{ nodeId: agent.nodeId, message }])];
      const caller = options.identities.resolvePaneIdentity(context.laneNodeId, paneId, roster);
      const callerSession = roster.find(entry => entry.nodeId === context.laneNodeId && entry.message.paneId === paneId)?.message.sessionId;
      if (caller === undefined || (caller.ref.kind === "session" && callerSession != null && unlisted.some(agent => agent.nodeId === context.laneNodeId
        && agent.agentKind === undefined && agent.sessionId === callerSession))) return { kind: "error", detail: "Your pane does not hold exactly one known agent" };
      const agents = readRows(options, roster, options.diagnostics, true, unlistedStates.filter(({ message }) => message === undefined).map(({ agent }) => agent),
        node => options.feed.listedAgents(node) !== undefined && options.feed.absenceProvenFor(node));
      const from = agents.findIndex(agent => { const ref = stableAgentRef(agent); return ref !== undefined && caller.matches(ref); });
      if (from < 0 || agents[from]!.hidden !== false || agents[from]!.roleUnread) return { kind: "error", detail: "Your role could not be read" };
      const director = directorAt(options, agents);
      if (from !== director && agents[from]!.role === undefined && agents[from]!.herdrName === undefined) return { kind: "error", detail: "Your role could not be read" };
      if (agents[from]!.role === "director" && from !== director) return { kind: "error", detail: "Only the named director can use the director view" };
      const role = from === director ? "director" : roleOf(agents[from]!);
      const statuses = options.feed.readFeedStatuses();
      const visibleUnlisted = unlisted.filter(agent => options.hidden(agent.nodeId, agent.paneId, agent.agentId) !== true);
      const disconnected = role === "lane" ? [] : statuses.filter(row => row.message.status === "feed-unavailable").map(row => row.nodeId);
      const unknownMachines = role === "lane" ? [] : [...new Set([...options.machines(), ...visibleUnlisted.map(agent => agent.nodeId)])].filter(node => !statuses.some(row => row.nodeId === node)
        || statuses.some(row => row.nodeId === node && row.message.status === "feed-available"
          && (options.feed.listedAgents(node) === undefined || visibleUnlisted.some(agent => agent.nodeId === node))));
      const walks = agents.map((_, index) => parentWalk(agents, index));
      const roles = agents.map((agent, index) => index === director ? "director" as const
        : agent.hidden === undefined || agent.roleUnread || (agent.role === undefined && agent.herdrName === undefined)
          ? "unknown" as const : roleOf(agent));
      const unplaced = role === "lane" ? 0 : agents.filter((agent, index) => {
        if (agent.hidden === true || roles[index] === "orchestrator" || roles[index] === "director") return false;
        if (roles[index] === "unknown" || walks[index]!.end === "circle") return true;
        const boundary = walks[index]!.chain.slice(1).find(parent => agents[parent]!.hidden !== false || roles[parent] !== "lane");
        return boundary === undefined ? walks[index]!.end !== "top" : agents[boundary]!.hidden !== false || roles[boundary] === "unknown";
      }).length;
      const ownsLane = (index: number, owner: number) => {
        const chain = walks[index]!.chain;
        const position = chain.indexOf(owner);
        return roles[index] === "lane" && walks[index]!.end !== "circle" && position > 0
          && chain.slice(1, position).every(parent => agents[parent]!.hidden === false && roles[parent] === "lane");
      };
      const state = (index: number) => index >= published.length ? null : fleetAgentState(roster[index]!.message, index === from ? role : roles[index]!);
      const full = (index: number): FullFleetAgent => {
        const agent = agents[index]!, message = roster[index]!.message;
        const parent = walks[index]!.chain[1];
        const ref = stableAgentRef(agent);
        const alias = ref === undefined ? undefined : options.identities.alternateRef(ref, roster);
        const count = ref === undefined ? undefined : options.inbox.unreadCount({ ref, ...(alias === undefined ? {} : { provenAlias: alias }) });
        const changed = Date.parse(message.changedAt ?? ""), now = Date.parse(message.sidecarNow ?? "");
        const model = message.modelObservation?.source === "unconfirmed" ? undefined : message.modelObservation?.value ?? message.model;
        const word = state(index);
        let parentName: FullFleetAgent["parent"] = { kind: "unknown" };
        if (parent === undefined && walks[index]!.end === "top") parentName = { kind: "none" };
        else if (parent !== undefined && agents[parent]!.hidden === false && (role !== "orchestrator" || parent === from || roles[parent] === "director" || roles[parent] === "orchestrator"
          || (roles[parent] === "lane" && ownsLane(parent, from)))) parentName = { kind: "named", name: nameOf(agents[parent]!) };
        return { detail: "full", machine: agent.nodeId, name: nameOf(agent), role: index === from ? role : roles[index]!,
          parent: parentName, state: word,
          stateSeconds: (word === "working" || word === "idle" || word === "blocked" || word === "question")
            && Number.isFinite(changed) && Number.isFinite(now) ? Math.max(0, Math.floor((now - changed) / 1000)) : null,
          ticket: message.ticket?.status === "known" ? message.ticket.key : null, unread: count?.kind === "count" ? count.count : null,
          model: model === UNRECORDED_LAUNCH_VALUE ? null : model ?? null, provider: null };
      };
      const visible = agents.flatMap((agent, index): FleetAgent[] => {
        if (agent.hidden !== false) return [];
        if (role === "director" || index === from || (role === "orchestrator" && (roles[index] === "director" || ownsLane(index, from)))) {
          return [full(index)];
        }
        if (role !== "orchestrator" || roles[index] !== "orchestrator") return [];
        const lanes = agents.map((_, candidate) => candidate).filter(candidate => agents[candidate]!.hidden === false && ownsLane(candidate, index));
        const complete = unplaced === 0 && disconnected.length === 0 && unknownMachines.length === 0;
        return [{ detail: "summary", machine: agent.nodeId, name: nameOf(agent), state: state(index),
          laneCount: complete ? lanes.length : null, laneMachines: complete ? [...new Set(lanes.map(candidate => agents[candidate]!.nodeId))] : null }];
      });
      const result = { kind: "fleet" as const, agents: visible, disconnected: role === "lane" ? null : disconnected,
        unknownMachines: role === "lane" ? null : unknownMachines,
        unplaced: role === "lane" || disconnected.length > 0 || unknownMachines.length > 0 ? null : unplaced };
      return Buffer.byteLength(JSON.stringify({ type: "fleet-agents-result", requestId, result })) <= FLEET_AGENTS_MAX_BYTES
        ? result : { kind: "error", detail: "The agent list is too large" };
    };
    let result: FleetAgentsResultMessage["result"];
    try { result = answer(); } catch (error) { options.diagnostics(error); result = { kind: "error", detail: "The host could not read the agent list" }; }
    context.send({ type: "fleet-agents-result", requestId, result });
  } };
}

const isOrchestrator = (agents: readonly Row[], at: number): boolean => messageRole(agents, at, false) === "orchestrator";
const liveRole = (fleet: Fleet, agents: readonly Row[], at: number): ReturnType<typeof messageRole> =>
  messageRole(agents, at, at >= 0 && at === directorAt(fleet, agents));

/** Who may write to whom: a lane up its chain; an orchestrator down it and to other orchestrators; the director to anyone. */
function mayWriteTo(fleet: Fleet, agents: readonly Row[], from: number, to: number): MayWrite {
  if (from === to) return { refused: YOURSELF };
  if (from === directorAt(fleet, agents)) return "yes";
  const orchestrator = isOrchestrator(agents, from);
  const up = parentWalk(agents, from);
  const down = parentWalk(agents, to);
  if (up.end === "circle" || down.end === "circle") return { refused: CIRCLE };
  const targetRole = liveRole(fleet, agents, to);
  if (agents[from]!.roleUnread) return up.chain.includes(to) && (targetRole === "orchestrator" || targetRole === "director") ? "yes" : "wait";
  if (!orchestrator && up.chain.includes(to)) return "yes";
  if (orchestrator) {
    if (down.chain.includes(from)) return "yes";
    if (targetRole === "unknown") return "wait";
    if (targetRole !== "lane") return "yes";
  }
  const why = uncertainPermission(agents, from, to, orchestrator, up, down);
  if (why !== undefined) return why;
  return { refused: orchestrator ? "an orchestrator writes only down its chain and to other orchestrators" : "a lane writes only up its chain" };
}

function uncertainPermission(agents: readonly Row[], from: number, to: number, orchestrator: boolean,
  up: ReturnType<typeof parentWalk>, down: ReturnType<typeof parentWalk>): MayWrite | undefined {
  // Without a saved role, an unread link may hide an agent under this one, which makes it an orchestrator.
  const unread = agents.filter((agent) => agent.linksUnreadable);
  const unsure = (at: number) => agents[at]!.role === undefined && unread.length > 0 && !isOrchestrator(agents, at);
  // Why the no can't be trusted as it stands: the row that stops the walk, or the unread ones that may be under `at`.
  const target = `${nameOf(agents[to]!)} on ${agents[to]!.nodeId}`;
  const doubt = (walk: ReturnType<typeof parentWalk>, at: number, stops: string, roles: string): MayWrite | undefined => {
    if (walk.end === "unknown") {
      const stopped = agents[walk.chain.at(-1)!]!.nameless;
      return stopped === undefined ? "wait" : { refused: `${stops}: ${stopped}` };
    }
    if (!unsure(at)) return undefined;
    if (unread.some((agent) => agent.nameless === undefined)) return "wait";
    const others = unread.length - 1;
    return { refused: `${roles}: ${unread[0]!.nameless!}${others === 0 ? "" : `, and ${String(others)} more ${others === 1 ? "has" : "have"} none`}` };
  };
  // A lane's own role changes the answer only toward an orchestrator or an agent that may be under it.
  return orchestrator
    ? doubt(down, to, `${PRODUCT_NAME} can't tell whether ${target} is in your chain`, `${target} isn't in your chain, and ${PRODUCT_NAME} can't tell whether it is an orchestrator`)
    : up.end === "unknown" || down.end === "unknown" || agents[to]!.roleUnread === true || isOrchestrator(agents, to)
      ? doubt(up, from, `${PRODUCT_NAME} can't tell whether ${target} is above you`, `${target} isn't above you, and ${PRODUCT_NAME} can't tell whether you are an orchestrator`)
      : undefined;
}

const sameRef = (left: WireRef, right: WireRef): boolean =>
  left.node === right.node && left.kind === right.kind && left.value === right.value;

/**
 * Asked right before typing. Who may write was decided when the message was sent, so only two facts stop it: a hidden
 * pane, and for --parent a listed sender whose link now names another parent.
 */
export function mayStillType(fleet: Pick<Fleet, "feed" | "hidden" | "successor">, message: SavedAgentMessage,
  target?: Readonly<{ nodeId: string; occurrenceId: string }>): MayWrite {
  const roster = fleet.feed.getRoster({ completedOnly: true });
  const to = roster.find((entry) => entry.nodeId === target?.nodeId && entry.message.occurrenceId === target.occurrenceId);
  const hidden = to === undefined ? false : hiddenEntry(fleet, to);
  if (hidden !== false) return hidden ? { refused: "that agent can't be reached" } : "wait";
  if ((message.target as unknown as MessageAgent).byParent !== true) return "yes";
  const sender = message.sender as unknown as MessageAgent;
  const [listed, another] = listedAgents(roster).filter((agent) => sameAgent(sender, agent));
  if (listed?.parentRef === undefined || another !== undefined || sender.parentRef === undefined) return "yes";
  // A parent renamed or moved is still the parent this message was saved for.
  const agents = listedAgents(roster);
  const parent = resolveFleetParentRef(agents, listed.parentRef);
  if (parent !== undefined && sameAgent(message.target as unknown as MessageAgent, parent)) return "yes";
  const observed = fleetParentRefToWire(listed.parentRef);
  if (sameRef(observed, sender.parentRef)) return "yes";
  const child = refOf(sender);
  const link = fleet.successor?.(observed, child)?.ref;
  const before = fleet.successor?.(sender.parentRef, child)?.ref;
  if (link === undefined && before === undefined && observed.kind !== sender.parentRef.kind) return "yes";
  const previousParent = resolveFleetParentRef(agents, fleetParentRefFromWire(before ?? sender.parentRef));
  const currentParent = link === undefined ? parent : resolveFleetParentRef(agents, fleetParentRefFromWire(link));
  return sameRef(link ?? observed, before ?? sender.parentRef) || (previousParent !== undefined && previousParent === currentParent)
    ? "yes" : { refused: "your parent changed. Send it again" };
}

type Send = Readonly<{
  options: AgentMessageOptions;
  message: AgentMessageRequestMessage;
  request: InboxRequest;
  agents: Row[];
  roster: ReturnType<FeedConsumer["getRoster"]>;
  from: number;
  unsearched: string[];
}>;

/** As a typed prompt labels the director: its own also for an agent with no director above it. */
function directorRelation(fleet: Fleet, agents: readonly ListedAgent[], from: number, to: number | undefined): PromptSender["relation"] {
  const director = directorAt(fleet, agents);
  const ref = stableAgentRef(agents[from]!);
  return resolveRelativeAgentSender({ sender: agents[from]!, senderRole: "director", target: to === undefined ? undefined : agents[to], roster: agents,
    roleOf: (agent) => (agents.indexOf(agent) === director ? "director" : roleOf(agent as ListedAgent)),
    primaryDirectorKey: ref === undefined ? undefined : fleetParentRefKey(fleetParentRefFromWire(ref)) }).relation;
}

/** The sender as the host proved it, never a name in the text. */
function senderOf({ options, agents, from }: Send, to: number | undefined, byParent = false): MessageAgent {
  const agent = agents[from]!;
  const related = byParent || (to !== undefined && (parentChain(agents, from).includes(to) || parentChain(agents, to).includes(from)));
  const role = liveRole(options, agents, from);
  return { node: agent.nodeId, agentKind: agent.agentKind!, sessionId: agent.sessionId!, name: nameOf(agent), role: role === "unknown" ? "lane" : role,
    relation: role === "director" && !byParent ? directorRelation(options, agents, from, to) : related ? "your" : "other",
    ...(agent.cairnAgentIdStatus === "bound" && agent.cairnAgentId ? { cairnAgentId: agent.cairnAgentId } : {}),
    ...(agent.parentRef === undefined ? {} : { parentRef: fleetParentRefToWire(agent.parentRef) }) };
}

async function deliver(send: Send, target: MessageAgent, to: number | undefined): Promise<Answer> {
  const { options, request, unsearched, agents } = send;
  const message: NewAgentMessage = { ...request, targetKey: agentMessageTargetKey(target), target, sender: senderOf(send, to, target.byParent) };
  const destination = to === undefined ? offlineDestination(options, target) : liveDestination(options, agents, to);
  if (request.urgent !== undefined) {
    if (destination === undefined || destination === "direct") return refused(URGENT_TARGET);
    return await deliverUrgent(send, message, destination, request.urgent, to);
  }
  if (destination && destination !== "direct") return destination.kind === "director"
    ? await postToDirector(send, options.director()!, to ?? -1) : recordInbox(send, message, destination, to);
  let outcome: Awaited<ReturnType<AgentMessageDelivery["submit"]>>;
  try {
    outcome = await options.messages!.delivery.submit(message);
  } catch (error: unknown) {
    options.diagnostics(error);
    // "refused" promises that nothing was typed, so only a message that was never saved gets it.
    return options.messages!.store.answered(request) === undefined ? refused("the message could not be recorded")
      : { outcome: "not-confirmed", reason: "the host failed while sending" };
  }
  const named = { target: { name: target.name!, machine: target.node }, unsearched };
  if (outcome.state === "differs") return CONFLICTING_ID;
  if (outcome.state === "given-up") return { ...refused(outcome.reason!), ...named };
  return { outcome: outcome.state === "unconfirmed" ? "not-confirmed" : outcome.state,
    ...(outcome.reason === undefined ? {} : { reason: outcome.reason }), ...named };
}

/** A parent the host does not list is addressed by what the sender's link says of it. */
function unlistedParent(ref: WireRef): MessageAgent | undefined {
  if (ref.kind === "cairn") return { node: ref.node, agentKind: "", sessionId: "", cairnAgentId: ref.value, name: "your parent", byParent: true };
  if (ref.kind !== "session") return undefined;
  const [agentKind, sessionId] = JSON.parse(ref.value) as [string, string];
  return { node: ref.node, agentKind, sessionId, name: "your parent", byParent: true };
}

const inboxText = ({ text, question }: AgentMessageRequest): string =>
  question ? `${DIRECTOR_MESSAGE_QUESTION_PREFIX}${text}` : text;

type InboxRequest = AgentMessageRequest & Pick<AgentMessageRequestMessage, "urgent">;
const messageIdentity = ({ senderKey, written }: AgentMessageRequest) => ({ senderKey, written });
const inboxRequest = <Ref extends AgentRoleRef | undefined>(request: InboxRequest, senderRef: Ref): Omit<HostInboxSend, "senderRef"> & { senderRef: Ref } => ({
  id: request.id, senderRef, written: JSON.stringify(messageIdentity(request)), text: request.text, question: request.question, ...(request.urgent === undefined ? {} : { urgent: request.urgent }),
});

function inboxAnswer(options: InboxRouting, request: InboxRequest, sender: AgentRoleRef | undefined): Answer | undefined {
  try {
    const result = options.inbox.hostInbox.receipt(inboxRequest(request, sender));
    if (result.kind === "committed") return { outcome: "delivered", urgentPrompt: result.urgentPrompt };
    if (result.kind === "error") {
      if (result.code === "conflict") return CONFLICTING_ID;
      return result.code === "sender-unavailable" || request.urgent !== undefined ? RECEIPT_UNREAD : refused(INBOX_UNAVAILABLE);
    }
    const saved = options.inbox.findMessage(request.id, sender, inboxText(request), request.question, messageIdentity(request), request.urgent);
    if (saved !== undefined) {
      if (saved !== "same") return CONFLICTING_ID;
      return request.urgent === undefined ? { outcome: "delivered" }
        : { outcome: "delivered", urgentPrompt: options.inbox.directorUrgentStatus?.(request.id) ?? "pending" };
    }
  } catch (error: unknown) {
    options.diagnostics(error);
    return request.urgent === undefined ? refused(INBOX_UNAVAILABLE) : RECEIPT_UNREAD;
  }
  return undefined;
}

type StoredUrgent = Readonly<{ entryId: string; createdAt: string; replayed?: true; urgentPrompt?: Answer["urgentPrompt"] }> | Answer;

function storeUrgent(send: Send, destination: AgentMessageInbox, sender: MessageAgent, ref: AgentRoleRef,
  urgent: NonNullable<InboxRequest["urgent"]>, report: ReturnType<typeof reportOf>): StoredUrgent {
  const { options, request } = send;
  const senderRole = sender.role === "director" || sender.role === "orchestrator" ? sender.role : "lane";
  if (destination.kind === "director") {
    const result = options.inbox.postMessage({ id: request.id, sender: ref, name: sender.name!, machine: sender.node,
      text: inboxText(request), question: request.question, identity: messageIdentity(request), report, urgent,
      senderRole, senderRelation: sender.relation });
    if (result.kind === "error") return result.code === "unavailable" ? RECEIPT_UNREAD : inboxFailure(result);
    return result.kind === "entry" ? { entryId: result.entry.id, createdAt: result.entry.postedAt } : RECEIPT_UNREAD;
  }
  const box = sender.role === "lane" ? "lanes" : "orchestrators";
  const result = options.inbox.hostInbox.send({ ref: destination.ref }, inboxRequest(request, ref), {
    box, priority: "normal", senderName: sender.name!, senderMachine: sender.node, senderRole, senderRelation: sender.relation,
  });
  if (result.kind === "error") return result.code === "unavailable" ? RECEIPT_UNREAD : inboxFailure(result);
  return result.replayed === true
    ? { entryId: result.receipt.entryId, createdAt: result.receipt.createdAt, replayed: true, urgentPrompt: result.urgentPrompt }
    : result.receipt;
}

async function deliverUrgent(send: Send, message: NewAgentMessage, destination: AgentMessageInbox, urgent: NonNullable<InboxRequest["urgent"]>, to: number | undefined): Promise<Answer> {
  const { options, request, unsearched } = send;
  const target = message.target as MessageAgent;
  if (target.byParent && to !== undefined) {
    const may = mayWriteTo(options, send.agents, send.from, to);
    if (may !== "yes") return refused(may === "wait" ? UNREADABLE : may.refused);
  }
  const sender = message.sender as MessageAgent;
  const ref = refOf(sender);
  if (ref === undefined) return refused("the host can't identify the sender");
  const report = reportOf(send, to, target);
  const stored = storeUrgent(send, destination, sender, ref, urgent, report);
  if ("outcome" in stored) return stored;
  if (stored.replayed === true) return { outcome: "delivered", urgentPrompt: stored.urgentPrompt };
  try {
    options.diagnostics(`Urgent ${urgent.kind} ${stored.createdAt} from ${sender.name} on ${sender.node}: ${urgent.reason}`);
    if (options.inboxAttempts !== undefined && destination.kind === "orchestrator") {
      announceStored(options.inboxAttempts, { id: request.id, text: request.text, report });
    }
    await options.tryUrgent?.(destination.ref, stored.entryId);
  } catch (error: unknown) {
    options.diagnostics(new Error(`Urgent prompt failed for entry ${stored.entryId}`, { cause: error }));
  }
  const saved = inboxAnswer(options, request, ref);
  return { ...(saved?.outcome === "delivered" ? saved : { reason: RECEIPT_UNREAD.reason }), outcome: "delivered", target: { name: target.name!, machine: target.node }, unsearched };
}

function recordInbox(send: Send, message: NewAgentMessage, destination: AgentMessageInbox,
  to: number | undefined): Answer {
  const { options, unsearched, request } = send;
  const target = message.target as MessageAgent;
  const report = reportOf(send, to, target);
  const answer = postInbox(options, request, message.sender as MessageAgent, destination, report);
  if (answer.outcome !== "delivered") return answer;
  try { options.messages!.store.posted(message); } catch (error) { options.diagnostics(error); }
  if (destination.kind === "orchestrator" && options.inboxAttempts !== undefined) {
    announceStored(options.inboxAttempts, { id: request.id, text: request.text, report });
  }
  return { ...answer, target: { name: target.name!, machine: target.node }, unsearched };
}

type AgentMessageInbox = Readonly<{ kind: "director" | "orchestrator"; ref: AgentRoleRef }>;
type InboxRouting = Omit<AgentMessageOptions, "messages"> & { hosted?: boolean };

function offlineDestination(options: InboxRouting, target: MessageAgent): AgentMessageInbox | undefined {
  const ref = refOf(target);
  if (ref === undefined || target.byParent !== true) return undefined;
  const director = options.director()?.ref;
  if (director !== undefined && sameRef(director, ref)) return { kind: "director", ref: director };
  try {
    const alias = director && options.inbox.hostInbox.holds(director, ref);
    if (director && alias?.kind === "ownership" && alias.same) return { kind: "director", ref: director };
    const bound = ref.kind === "session" ? options.inbox.hostInbox.boundRecipient(ref, options.savedCairnRefs?.() ?? []) : undefined;
    const owner = bound === undefined ? ref : bound.kind === "recipient" ? bound.ref : undefined;
    if (owner !== undefined && (options.savedRole(owner) ?? options.savedRole(ref)) === "orchestrator") return { kind: "orchestrator", ref: owner };
  } catch (error) { options.diagnostics(error); }
  return undefined;
}

function heldDestination(options: InboxRouting, target: MessageAgent): AgentMessageInbox | "direct" | undefined {
  const roster = options.feed.getRoster({ completedOnly: true });
  const agents = readRows(options, roster, options.diagnostics);
  const [to, another] = agents.flatMap((row, index) => sameAgent(target, row) ? [index] : []);
  if (another !== undefined) return undefined;
  if (to === undefined) return agents.some(agent => mayBeAgent(target, agent)) ? undefined : offlineDestination(options, target);
  return liveDestination(options, agents, to);
}

function liveDestination(options: InboxRouting, agents: Row[], to: number): AgentMessageInbox | "direct" | undefined {
  if (agents[to]?.hidden !== false || mayBeDirector(options, agents, to)) return undefined;
  const kind = liveRole(options, agents, to);
  if (kind === "lane") return "direct";
  if (kind === "unknown") return undefined;
  const ref = kind === "director" ? options.director()?.ref : stableAgentRef(agents[to]);
  return ref && { kind, ref };
}

export function orchestratorWakeRecipients(options: InboxRouting, identities: Pick<SenderIdentityStore, "alternateRef">,
  sharedRoster?: ReturnType<FeedConsumer["getRoster"]>) {
  // Reuse director and successor lookups within one discovery pass so we do not query per agent.
  const director = options.director();
  const successor = options.successor?.snapshot?.() ?? options.successor;
  const pass: InboxRouting = { ...options, director: () => director, ...(successor === undefined ? {} : { successor }) };
  const readRoster = (incoming?: ReturnType<FeedConsumer["getRoster"]>) => {
    const roster = incoming ?? options.feed.getRoster({ completedOnly: true });
    return { roster, agents: readRows(pass, roster, options.diagnostics) };
  };
  const { roster, agents } = readRoster(sharedRoster);
  return agents.flatMap((agent, index) => {
    const destination = liveDestination(pass, agents, index);
    if (typeof destination !== "object" || destination.kind !== "orchestrator") return [];
    const { ref } = destination;
    if (successor?.(ref) !== undefined) return [];
    const reference = fleetParentRefFromWire(ref);
    if (resolveFleetParentRef(agents, reference) !== agent) return [];
    const provenAlias = identities.alternateRef(ref, roster);
    return [{ ref, ...(provenAlias === undefined ? {} : { provenAlias }), target: (currentRoster?: ReturnType<FeedConsumer["getRoster"]>) => {
      const activeSuccessor = currentRoster === undefined ? options.successor : successor;
      if (activeSuccessor?.(ref) !== undefined) return undefined;
      const current = currentRoster === undefined ? readRoster()
        : currentRoster === roster ? { roster, agents }
        : readRoster(currentRoster);
      const live = resolveFleetParentRef(current.agents, reference);
      if (live === undefined) return undefined;
      const at = current.agents.indexOf(live);
      const delivery = liveDestination(currentRoster === undefined ? options : pass, current.agents, at);
      if (typeof delivery !== "object" || delivery.kind !== "orchestrator" || !sameRef(delivery.ref, ref)) return undefined;
      const { nodeId, message: { sessionId, occurrenceId } } = current.roster[at]!;
      return sessionId ? { nodeId, sessionId, occurrenceId } : undefined;
    } }];
  });
}

export function reportInbox(options: InboxRouting & { inbox: Pick<ReturnType<typeof directorInboxDisposition>, "holds"> }): ReportInbox {
  const { feed, inbox, diagnostics } = options, announcedReports = new Set<string>();
  const destination: ReportInbox["destination"] = ({ nodeId, sessionId, occurrenceId }) => {
    if (options.hosted === false) return "direct";
    try {
      const roster = feed.getRoster({ completedOnly: true }), agents = readRows(options, roster, diagnostics);
      const [index, duplicate] = roster.flatMap((row, index) => row.nodeId === nodeId && row.message.sessionId === sessionId
        && (occurrenceId === undefined || row.message.occurrenceId === occurrenceId) ? [index] : []);
      return index === undefined || duplicate !== undefined ? undefined : liveDestination(options, agents, index);
    } catch (error) { diagnostics(error); return undefined; }
  };
  const storeReport = (owner: AgentMessageInbox, message: HostInboxSend & { urgent?: UrgentPromptMark }, sender: Parameters<ReportInbox["report"]>[1]["sender"]) => {
    const row = sender && feed.getRoster({ completedOnly: true }).find(entry => entry.nodeId === sender.nodeId && entry.message.occurrenceId === sender.occurrenceId);
    const name = row?.message.agentName ?? row?.message.name ?? "cairn-report", machine = message.senderRef.node;
    const result = owner.kind === "director" ? inbox.postMessage({ ...message, sender: message.senderRef, name, machine })
      : inbox.hostInbox.send({ ref: owner.ref }, message, { box: "lanes", priority: "normal", senderName: name, senderMachine: machine });
    if (result.kind === "error") return result.code === "invalid" ? "direct" as const : { error: result.detail ?? "Inbox refused the report" };
    if (message.urgent !== undefined) {
      const entryId = result.kind === "committed" ? result.receipt.entryId : result.kind === "entry" ? result.entry.id : undefined;
      if (entryId !== undefined && !(result.kind === "committed" && result.replayed === true)) {
        diagnostics(`Urgent ${message.urgent.kind} from ${name} on ${machine}: ${message.urgent.reason}`);
        void options.tryUrgent?.(owner.ref, entryId).catch(error => diagnostics(new Error(`Urgent prompt failed for entry ${entryId}`, { cause: error })));
      }
    }
    return undefined;
  };
  return {
    destination,
    notice(target, text, receipts, delivery) {
      const owner = destination(target);
      if (typeof owner !== "object") return owner === "direct" ? false : undefined;
      const id = typeof delivery === "object" && "id" in delivery ? delivery.id : randomUUID();
      let stored = false;
      try {
        const wanted = receipts?.wanted?.();
        if (wanted === "wait") return undefined;
        if (wanted !== false) {
          const result = postHostNotice(inbox, owner, hostSender(target.nodeId), id, text, delivery);
          if (result.kind === "error") {
            diagnostics(result.detail);
            if (result.code === "inbox-full" || result.code === "unavailable") return undefined;
          } else {
            try { receipts?.beforeDispatch?.(id); }
            catch (error) { inbox.hostInbox.withdrawHostNotice(id); throw error; }
            stored = true; receipts?.written();
          }
        }
      } catch (error) { diagnostics(error); }
      receipts?.settled(stored ? "written" : "not-written"); return true;
    },
    report: (owner, { id, text, sendId, sender, senderNodeId, target, urgent }, attempts, queuedId) => {
      if (options.hosted === false) return "direct";
      const message = { id: inboxId("report", id), senderRef: hostSender(senderNodeId), text, question: false, written: "report", ...(urgent === undefined ? {} : { urgent }) };
      try {
        const legacy = inbox.findMessage(message.id, message.senderRef, text, false, undefined, urgent), receipt = inbox.hostInbox.receipt(message);
        if (legacy === "differs" || (receipt.kind === "error" && receipt.code !== "invalid")) return { error: "Report receipt unavailable or conflicting" };
        if (legacy !== "same" && receipt.kind !== "committed") {
          if (owner === "direct") return "direct";
          if (!owner || !target.occurrenceId) return "wait";
          if (receipt.kind === "error") return "direct";
          const refusal = storeReport(owner, message, sender); if (refusal) return refusal;
        }
        if (announcedReports.has(message.id)) return false;
        if (!attempts || !target.occurrenceId || (owner !== "direct" && (!owner || !inbox.holds(owner.ref, target)))) return "stored";
        announcedReports.add(message.id);
        if (queuedId) attempts.announce(listener => listener.written?.(queuedId, target.occurrenceId!));
        else announceStored(attempts, { id: message.id, text, report: { sender, senderNodeId, target }, sendId });
        return undefined;
      } catch (error) { diagnostics(error); return { error: "Report inbox unavailable" }; }
    },
  };
}
const inboxId = (scope: string, id: string): string => roleFaultAskId([scope, id]).replace(/^(?<first>........-....-).(?<middle>...-)./u, "$<first>5$<middle>8");
const hostSender = (node: string): AgentRoleRef => ({ kind: "cairn", node, value: NOTICE_SENDER });
export function postHostNotice(inbox: InboxRouting["inbox"], owner: AgentMessageInbox, sender: AgentRoleRef, id: string, text: string, delivery?: NoticeDelivery) {
  if (owner.kind === "director") return inbox.postMessage({ id, sender, name: "Cairn", machine: sender.node, text, hostNotice: true });
  if (typeof delivery === "object" && "noticeKind" in delivery) return inbox.hostInbox.upsertNotice({ ref: owner.ref }, { ...delivery, text });
  return inbox.hostInbox.appendNotice({ ref: owner.ref }, { id, box: delivery === "orchestrators" ? delivery : "lanes", subject: sender, text });
}
function routeHeldNotice(options: InboxRouting, target: MessageAgent, request: { id: string; text: string }): HeldRoute {
  if (options.hosted === false) return "direct";
  const id = inboxId("failure-notice", request.id), sender = hostSender(target.node);
  if (target.inbox !== undefined) {
    const seen = options.inbox.hostInbox.hasHostNotice(id);
    if (seen.kind === "error") return "unreadable";
    try { if (seen.found || options.inbox.findMessage(id, sender, request.text, false) === "same") return "posted"; }
    catch (error) { options.diagnostics(error); return "unreadable"; }
  }
  const destination = heldDestination(options, target);
  return typeof destination !== "object" ? destination ?? "wait"
    : () => postHostNotice(options.inbox, destination, sender, id, request.text).kind === "error" ? "wait" : "posted";
}
export function routeHeldMessage(options: InboxRouting, message: SavedAgentMessage): HeldRoute {
  if (message.text === undefined) return "wait";
  const target = message.target as MessageAgent;
  const request = { ...message, text: message.text };
  if (message.notice) return routeHeldNotice(options, target, request);
  if (target.inbox !== undefined) {
    const known = inboxAnswer(options, request, refOf(message.sender as MessageAgent));
    if (known?.outcome === "delivered") return "posted";
    if (known?.reason === INBOX_UNAVAILABLE) return "unreadable";
    if (known !== undefined) return { refused: AGENT_MESSAGE_ID_CONFLICT };
  }
  const destination = heldDestination(options, target);
  if (destination === undefined || destination === "direct") return destination ?? "wait";
  return () => {
    const answer = postInbox(options, request, message.sender as MessageAgent, destination);
    if (answer.outcome === "delivered") return "posted";
    return answer.reason === INBOX_UNAVAILABLE ? "wait" : { refused: answer.reason ?? AGENT_MESSAGE_ID_CONFLICT };
  };
}

function reportOf({ options, roster, agents, from }: Send, to: number | undefined, fallback: Pick<MessageAgent, "node" | "sessionId">) {
  if (liveRole(options, agents, from) !== "lane") return undefined;
  const row = to === undefined ? undefined : roster[to];
  return {
    sender: { nodeId: roster[from]!.nodeId, sessionId: agents[from]!.sessionId!, occurrenceId: roster[from]!.message.occurrenceId },
    target: { nodeId: row?.nodeId ?? fallback.node, sessionId: row?.message.sessionId ?? fallback.sessionId, occurrenceId: row?.message.occurrenceId },
  };
}

function postInbox(options: InboxRouting, request: AgentMessageRequest, sender: MessageAgent, destination: AgentMessageInbox,
  report?: ReturnType<typeof reportOf>): Answer {
  const ref = refOf(sender);
  if (ref === undefined) return refused("the host can't identify the sender");
  const result = destination.kind === "orchestrator"
    ? options.inbox.hostInbox.send({ ref: destination.ref }, inboxRequest(request, ref), {
      box: sender.role === "lane" ? "lanes" : "orchestrators", priority: "normal", senderName: sender.name!, senderMachine: sender.node,
    })
    : options.inbox.postMessage({ id: request.id, sender: ref, name: sender.name!, machine: sender.node,
      text: inboxText(request), question: request.question, identity: messageIdentity(request), report });
  return result.kind === "error" ? inboxFailure(result) : { outcome: "delivered" };
}

function inboxFailure(result: { code: string; detail?: string | undefined }): Answer {
  if (result.code === "conflict") return CONFLICTING_ID;
  return refused(result.code === "unavailable" ? INBOX_UNAVAILABLE : result.detail ?? "Inbox refused the message");
}

async function postToDirector(send: Send, director: DirectorDesignation, to: number): Promise<Answer> {
  const target = { node: director.ref.node, agentKind: "", sessionId: "", name: send.agents[to] ? nameOf(send.agents[to]) : director.label ?? "the director",
    ...(director.ref.kind === "cairn" ? { cairnAgentId: director.ref.value } : {}) };
  if (send.request.urgent !== undefined) {
    const message: NewAgentMessage = { ...send.request, targetKey: `director:${target.node}`, target, sender: senderOf(send, undefined) };
    return await deliverUrgent(send, message, { kind: "director", ref: director.ref }, send.request.urgent, to < 0 ? undefined : to);
  }
  return recordInbox(send, { ...send.request, target, targetKey: `director:${target.node}`, sender: senderOf(send, undefined) },
    { kind: "director", ref: director.ref }, to);
}

async function toParent(send: Send): Promise<Answer> {
  const { options, agents, from } = send;
  const { nameless, linksUnreadable, parentRef: ref } = agents[from]!;
  if (nameless !== undefined) return refused(`${PRODUCT_NAME} can't name your parent: ${nameless}`);
  if (linksUnreadable) return refused(UNREADABLE);
  if (ref === undefined) return refused("you have no parent");
  const wire = fleetParentRefToWire(ref);
  const { chain, end } = parentWalk(agents, from);
  if (end === "circle") return refused(CIRCLE);
  const to = chain[1] ?? -1;
  const director = options.director();
  // The link names the director's own ID, and a listed row that may be it hasn't settled.
  if (to < 0 && director !== null && sameRef(wire, director.ref) && agents.some((agent, at) => agent.hidden !== true && mayBeDirector(options, agents, at))) return refused(UNREADABLE);
  if (director !== null && (to < 0 ? sameRef(wire, director.ref) : to === directorAt(options, agents))) return await postToDirector(send, director, to);
  if (to < 0) {
    const parent = unlistedParent(wire);
    return parent === undefined ? refused(withUnread("your parent isn't listed", send.unsearched)) : await deliver(send, parent, undefined);
  }
  if (mayBeDirector(options, agents, to)) return refused(UNREADABLE);
  const parent = agents[to]!;
  const { hidden } = parent;
  if (hidden !== false) return refused(hidden ? "your parent can't be reached" : CANT_CHECK);
  if (!parent.sessionId) return refused(`${nameOf(parent)} is still starting`);
  return await deliver(send, { node: parent.nodeId, agentKind: parent.agentKind!, sessionId: parent.sessionId, name: nameOf(parent), byParent: true,
    ...(parent.cairnAgentIdStatus === "bound" && parent.cairnAgentId ? { cairnAgentId: parent.cairnAgentId } : {}) }, to);
}

async function unlistedDirectorByName(send: Send, director: DirectorDesignation, name: string): Promise<Answer> {
  const { options, agents, from } = send;
  if (send.request.urgent === undefined) return refused(`${name} is the named director; use cairn director post`);
  if (agents.some((agent, at) => agent.hidden !== true && mayBeDirector(options, agents, at))) return refused(UNREADABLE);
  if (from === directorAt(options, agents)) return refused(YOURSELF);
  if (parentWalk(agents, from).end === "circle") return refused(CIRCLE);
  const parentRef = agents[from]!.parentRef;
  const directlyUnder = parentRef !== undefined && sameRef(fleetParentRefToWire(parentRef), director.ref);
  if (!isOrchestrator(agents, from) && !directlyUnder) return refused("a lane writes only up its chain");
  return await deliver(send, { node: director.ref.node, agentKind: "", sessionId: "", name, byParent: true,
    ...(director.ref.kind === "cairn" ? { cairnAgentId: director.ref.value } : {}) }, undefined);
}

async function byName(send: Send, name: string): Promise<Answer> {
  const { options, message, agents, from, unsearched } = send;
  const director = options.director();
  const searched = (node: string) => message.machine === undefined || node === message.machine;
  const found = agents.flatMap((agent, index) => (agent.herdrName === name && searched(agent.nodeId) && agent.hidden !== true ? [index] : []));
  if (found.length === 0 && director !== null && director.label === name && searched(director.ref.node)) {
    return await unlistedDirectorByName(send, director, name);
  }
  if (found.some((index) => agents[index]!.hidden === undefined)) return refused(CANT_CHECK);
  const [to, another] = found;
  if (to === undefined) {
    const missing = unsearched.length === 0 ? `no agent named ${name}${message.machine === undefined ? "" : ` on ${message.machine}`}` : `${name} was not found`;
    return refused(withUnread(missing, unsearched));
  }
  if (another !== undefined) {
    return refused(`more than one agent is named ${name}: ${found.map((index) => `${name} on ${agents[index]!.nodeId}`).join(", ")}`);
  }
  if (mayBeDirector(options, agents, to)) return { ...refused(UNREADABLE), unsearched: unread(options) };
  const target = agents[to]!;
  if (!target.sessionId || !target.agentKind) return refused(`${name} is still starting`);
  const may = mayWriteTo(options, agents, from, to);
  if (may !== "yes") {
    const reason = may === "wait" ? UNREADABLE : may.refused;
    const unreadFleet = unread(options);
    return { ...refused(reason.includes("writes only") ? withUnread(reason, unreadFleet) : reason), unsearched: unreadFleet };
  }
  return await deliver(send, { node: target.nodeId, agentKind: target.agentKind, sessionId: target.sessionId, name,
    ...(target.cairnAgentIdStatus === "bound" && target.cairnAgentId ? { cairnAgentId: target.cairnAgentId } : {}) }, to);
}

/** The answer of an ID the host already has, asked before anything about the fleet. */
function answeredBefore(store: AgentMessageStore | undefined, request: AgentMessageRequest): Answer | undefined {
  if (store === undefined) return undefined;
  const known = store.hear(request);
  if (known === undefined) return undefined;
  if (known.kind === "differs") return CONFLICTING_ID;
  const saved = store.targetOf(request.id) as unknown as MessageAgent;
  const target = saved.name === undefined ? {} : { target: { name: saved.name, machine: saved.node } };
  if (known.state === "given-up") return { ...refused(known.reason!), ...target };
  return { outcome: known.state === "unconfirmed" ? "not-confirmed" : known.state,
    ...(known.reason === undefined ? {} : { reason: known.reason }), ...target };
}

const unavailableMessageStore = (urgent: InboxRequest["urgent"]): Answer =>
  urgent === undefined ? { outcome: "not-confirmed", reason: NOT_KEPT } : RECEIPT_UNREAD;

async function run(options: AgentMessageOptions, message: AgentMessageRequestMessage, context: RouterHandlerContext): Promise<Answer> {
  const { requestId, senderRef, agent, machine, parent, question, urgent } = message;
  const node = context.laneNodeId;
  if (node === undefined || !isCurrentLane(context) || senderRef.kind !== "pane") return refused("only an agent can send a message");
  if (parent === true ? agent !== undefined || machine !== undefined : agent === undefined) return refused("name one agent, or the parent");
  const checked = checkAgentMessageText(message.text);
  if (!checked.ok) return refused(checked.reason);
  if (urgent !== undefined && !liveFaultSchema.safeParse(urgent).success) return refused("Urgent reason must be a single line");
  const request: InboxRequest = { id: requestId, senderKey: JSON.stringify([node, senderRef.value]),
    written: parent === true ? "--parent" : JSON.stringify([agent, machine ?? null]), question, text: checked.text, urgent };
  const before = answeredBefore(options.messages?.store, request);
  if (before !== undefined) return urgent === undefined ? before : CONFLICTING_ID;
  const roster = options.feed.getRoster({ completedOnly: true });
  const panes = roster.flatMap((entry, index) => (entry.nodeId === node && entry.message.paneId === senderRef.value ? [index] : []));
  const [from, another] = panes;
  // The inbox can hold a post even when the message store missed its record.
  const sender = from === undefined || another !== undefined ? undefined : stableAgentRef(toGroupable(roster[from]!));
  const posted = inboxAnswer(options, request, sender);
  if (posted !== undefined && posted.reason !== INBOX_UNAVAILABLE) return posted;
  if (options.messages === undefined) return unavailableMessageStore(urgent);
  if (from === undefined || another !== undefined) return refused("your pane does not hold exactly one agent");
  const agents = readRows(options, roster, options.diagnostics);
  if (!agents[from]!.sessionId || !agents[from]!.agentKind) return refused("you are still starting");
  if (machine !== undefined && !options.machines().includes(machine)) return refused(`no machine named ${machine}`);
  const unsearched = unread(options, machine);
  const send: Send = { options, message, request, agents, roster, from, unsearched };
  if (mayBeDirector(options, agents, from)) return { ...refused(UNREADABLE), unsearched: unread(options) };
  return parent === true ? await toParent(send) : await byName(send, agent!);
}

export function agentMessageDisposition(options: AgentMessageOptions): RouterDispositionTable["agent.message.request"] {
  return { kind: "handler", async handle(message, context) {
    let answer: Answer;
    try {
      answer = await run(options, message, context);
    } catch (error: unknown) {
      options.diagnostics(error);
      answer = message.urgent === undefined ? { outcome: "not-confirmed", reason: "the host failed while sending" } : RECEIPT_UNREAD;
    }
    if (answer.outcome === "refused" && answer.unsearched === undefined) answer = { ...answer, unsearched: unread(options, message.machine) };
    context.send({ type: "agent.message.result", requestId: message.requestId, ...answer } satisfies AgentMessageResultMessage);
  } };
}
