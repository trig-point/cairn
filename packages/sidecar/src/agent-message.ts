import { AGENT_MESSAGE_ID_CONFLICT, checkAgentMessageText, fleetParentRefFromWire, fleetParentRefKey, fleetParentRefToWire, resolveFleetParentRef, resolveRelativeAgentSender,
  stableAgentRef, type AgentMessageRequestMessage, type AgentMessageResultMessage, type AgentRole, type PromptSender } from "@cairn/contract";

import { listedAgents, mayBeAgent, messageRole, parentChain, parentWalk, roleOf, sameAgent, type ListedAgent } from "./agent-chain.ts";
import { agentMessageTargetKey, type AgentMessageDelivery, type MayWrite, type MessageAgent } from "./agent-message-delivery.ts";
import type { AgentMessageInbox, AgentMessageRequest, AgentMessageStore, NewAgentMessage, SavedAgentMessage } from "./agent-message-store.ts";
import { announceStored, DIRECTOR_MESSAGE_QUESTION_PREFIX, type directorInboxDisposition, type HostInboxSend } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { isCurrentLane, type DirectorDesignation } from "./operator-asks.ts";
import type { ReportAttemptSource } from "./router/report-prompts.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { toGroupable, type AgentRoleRef } from "./sender-identity.ts";
import type { TerminalProtection, TerminalRecord } from "./terminal-record.ts";

type WireRef = ReturnType<typeof fleetParentRefToWire>;

type Answer = Omit<AgentMessageResultMessage, "type" | "requestId">;

type Fleet = Readonly<{
  feed: Pick<FeedConsumer, "getRoster" | "absenceProvenFor" | "parentRosterUnread">;
  director: () => DirectorDesignation | null;
  /** A role somebody saved. The role on a listed row may be only what the agent's name says. */
  savedRole: (ref: AgentRoleRef) => AgentRole | undefined;
  savedOrchestrators?: () => readonly AgentRoleRef[];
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
  inbox: Pick<ReturnType<typeof directorInboxDisposition>, "postMessage" | "findMessage" | "hostInbox">;
  diagnostics: (error: unknown) => void;
  inboxAttempts?: ReportAttemptSource;
}>;

const refused = (reason: string): Answer => ({ outcome: "refused", reason });
const CONFLICTING_ID: Answer = { outcome: "not-confirmed", reason: AGENT_MESSAGE_ID_CONFLICT };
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
function readRows(fleet: Fleet, roster: ReturnType<FeedConsumer["getRoster"]>, diagnostics: (error: unknown) => void): Row[] {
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
      const role = refs.reduce<AgentRole | undefined>((saved, ref) => saved ?? (ref && fleet.savedRole(ref)), undefined);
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
  const senderRoleUnread = agents[from]!.roleUnread === true;
  if (senderRoleUnread) return up.chain.includes(to) && agents[to]!.roleUnread !== true && isOrchestrator(agents, to) ? "yes" : "wait";
  if (!orchestrator && up.chain.includes(to)) return "yes";
  if (orchestrator) {
    if (down.chain.includes(from)) return "yes";
    if (agents[to]!.roleUnread === true) return "wait";
    if (liveRole(fleet, agents, to) !== "lane") return "yes";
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
    ? doubt(down, to, `Cairn can't tell whether ${target} is in your chain`, `${target} isn't in your chain, and Cairn can't tell whether it is an orchestrator`)
    : up.end === "unknown" || down.end === "unknown" || agents[to]!.roleUnread === true || isOrchestrator(agents, to)
      ? doubt(up, from, `Cairn can't tell whether ${target} is above you`, `${target} isn't above you, and Cairn can't tell whether you are an orchestrator`)
      : undefined;
}

const sameRef = (left: WireRef, right: WireRef): boolean =>
  left.node === right.node && left.kind === right.kind && left.value === right.value;

/**
 * Asked right before typing. Who may write was decided when the message was sent, so only two facts stop it: a hidden
 * pane, and for --parent a listed sender whose link of the same kind now names another parent.
 */
export function mayStillType(fleet: Pick<Fleet, "feed" | "hidden">, message: SavedAgentMessage,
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
  const link = fleetParentRefToWire(listed.parentRef);
  return link.kind !== sender.parentRef.kind || sameRef(link, sender.parentRef) ? "yes" : { refused: "your parent changed. Send it again" };
}

type Send = Readonly<{
  options: AgentMessageOptions;
  message: AgentMessageRequestMessage;
  request: AgentMessageRequest;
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
  const proven = liveRole(options, agents, from);
  const role = proven === "unknown" ? "lane" : proven;
  return { node: agent.nodeId, agentKind: agent.agentKind!, sessionId: agent.sessionId!, name: nameOf(agent), role,
    relation: role === "director" && !byParent ? directorRelation(options, agents, from, to) : related ? "your" : "other",
    ...(agent.cairnAgentIdStatus === "bound" && agent.cairnAgentId ? { cairnAgentId: agent.cairnAgentId } : {}),
    ...(agent.parentRef === undefined ? {} : { parentRef: fleetParentRefToWire(agent.parentRef) }) };
}

async function deliver(send: Send, target: MessageAgent, to: number | undefined): Promise<Answer> {
  const { options, request, unsearched } = send;
  const sender = senderOf(send, to, target.byParent);
  const message: NewAgentMessage = { ...request, targetKey: agentMessageTargetKey(target), target, sender };
  const posted = routeInbox(send, message, to);
  if (posted !== undefined) return posted;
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

const messageIdentity = ({ senderKey, written }: AgentMessageRequest) => ({ senderKey, written });
const inboxRequest = (request: AgentMessageRequest, senderRef: AgentRoleRef): HostInboxSend => ({
  id: request.id, senderRef, written: JSON.stringify(messageIdentity(request)), text: request.text, question: request.question,
});

function inboxAnswer(options: InboxRouting, request: AgentMessageRequest, sender: AgentRoleRef | undefined): Answer | undefined {
  try {
    if (sender !== undefined) {
      const result = options.inbox.hostInbox.receipt(inboxRequest(request, sender));
      if (result.kind === "committed") return { outcome: "delivered" };
      if (result.kind === "error" && result.code === "conflict") return CONFLICTING_ID;
    }
    const saved = options.inbox.findMessage(request.id, sender, inboxText(request), request.question, messageIdentity(request));
    if (saved !== undefined) return saved === "same" ? { outcome: "delivered" } : CONFLICTING_ID;
  } catch (error: unknown) {
    options.diagnostics(error);
  }
  return undefined;
}

function routeInbox(send: Send, message: NewAgentMessage, to: number | undefined): Answer | undefined {
  const { options, request, unsearched, agents } = send;
  const director = options.director();
  const role = to === undefined ? "unknown" : liveRole(options, agents, to);
  if (director !== null && role === "director") return postToDirector(send, director, to!);
  const target = message.target as MessageAgent;
  const recipient = to === undefined ? offlineRecipient(options, target)
    : role === "orchestrator" ? stableAgentRef(agents[to]!) : undefined;
  if (recipient === undefined) return undefined;
  const answer = postToOrchestrator(options, request, message.sender as MessageAgent, recipient);
  if (answer.outcome !== "delivered") return answer;
  try { options.messages!.store.posted(message); } catch (error) { options.diagnostics(error); }
  const report = reportOf(send, to);
  if (options.inboxAttempts !== undefined && report !== undefined) {
    announceStored(options.inboxAttempts, { id: request.id, text: request.text, report });
  }
  return { ...answer, target: { name: target.name!, machine: target.node }, unsearched };
}

type InboxRouting = Omit<AgentMessageOptions, "messages" | "inboxAttempts">;

const refOf = (agent: MessageAgent): AgentRoleRef | undefined =>
  stableAgentRef({ ...agent, nodeId: agent.node, cairnAgentIdStatus: "bound" });

function offlineRecipient(options: InboxRouting, target: MessageAgent): AgentRoleRef | undefined {
  const ref = refOf(target);
  if (ref === undefined || target.byParent !== true) return undefined;
  try {
    const role = options.savedRole(ref);
    if (ref.kind === "cairn") return role === "orchestrator" ? ref : undefined;
    const found = options.inbox.hostInbox.boundRecipient(ref, options.savedOrchestrators?.() ?? [], role === "orchestrator");
    return found.kind === "recipient" ? found.ref : undefined;
  } catch (error) {
    options.diagnostics(error);
    return undefined;
  }
}

function postToOrchestrator(options: InboxRouting, request: AgentMessageRequest, sender: MessageAgent, recipient: AgentRoleRef): Answer {
  const ref = refOf(sender);
  if (ref === undefined) return refused("the host can't identify the sender");
  const result = options.inbox.hostInbox.send({ ref: recipient }, inboxRequest(request, ref), {
    box: sender.role === "lane" ? "lanes" : "orchestrators", priority: "normal",
    senderName: sender.name!, senderMachine: sender.node,
  });
  if (result.kind === "committed") return { outcome: "delivered" };
  return result.code === "conflict" ? CONFLICTING_ID
    : refused(result.code === "unavailable" ? "Host inbox unavailable" : result.detail);
}

function heldDestination(options: InboxRouting, target: MessageAgent): AgentMessageInbox | "direct" | undefined {
  const roster = options.feed.getRoster({ completedOnly: true });
  const agents = readRows(options, roster, options.diagnostics);
  const [to, another] = agents.flatMap((row, index) => sameAgent(target, row) ? [index] : []);
  if (another !== undefined) return undefined;
  if (to === undefined) {
    if (agents.some(agent => mayBeAgent(target, agent))) return undefined;
    const ref = offlineRecipient(options, target);
    return ref === undefined ? undefined : { kind: "orchestrator", ref };
  }
  const row = agents[to]!;
  if (row.hidden !== false || mayBeDirector(options, agents, to)) return undefined;
  const role = liveRole(options, agents, to);
  if (role === "lane") return "direct";
  if (role === "director") return { kind: "director", ref: options.director()!.ref };
  const ref = role === "orchestrator" ? stableAgentRef(row) : undefined;
  return ref === undefined ? undefined : { kind: "orchestrator", ref };
}

/** A waiting row only reaches the pane after the current roster proves an ordinary lane. */
export function routeHeldMessage(options: InboxRouting, message: SavedAgentMessage,
  pin: (destination: AgentMessageInbox) => boolean): "direct" | "wait" | "posted" {
  if (message.notice) return "direct";
  if (message.text === undefined) return "wait";
  const target = message.target as MessageAgent;
  const destination = target.inbox ?? heldDestination(options, target);
  if (destination === undefined || destination === "direct") return destination ?? "wait";
  if (target.inbox === undefined && !pin(destination)) return "wait";
  const request = { ...message, text: message.text };
  const sender = message.sender as MessageAgent;
  const posted = destination.kind === "orchestrator" ? postToOrchestrator(options, request, sender, destination.ref)
    : inboxAnswer(options, request, refOf(sender)) ?? postDirectorMessage(options, request, sender, destination.ref);
  if (posted.outcome === "delivered") return "posted";
  options.diagnostics(new Error(posted.reason));
  return "wait";
}

function reportOf({ options, roster, agents, from }: Send, to: number | undefined) {
  const listed = to === undefined ? undefined : roster[to];
  if (liveRole(options, agents, from) !== "lane" || listed === undefined || listed.message.sessionId === null) return undefined;
  return {
    sender: { nodeId: roster[from]!.nodeId, sessionId: agents[from]!.sessionId!, occurrenceId: roster[from]!.message.occurrenceId },
    target: { nodeId: listed.nodeId, sessionId: listed.message.sessionId, occurrenceId: listed.message.occurrenceId },
  };
}

function postDirectorMessage(options: InboxRouting, request: AgentMessageRequest, sender: MessageAgent, director: AgentRoleRef,
  report?: ReturnType<typeof reportOf>): Answer {
  const ref = refOf(sender);
  if (ref === undefined) return refused("the host can't identify the sender");
  const result = options.inbox.postMessage({ id: request.id, sender: ref, name: sender.name!, machine: sender.node, director,
    text: inboxText(request), question: request.question, identity: messageIdentity(request), report });
  return result.kind === "error" ? result.code === "conflict" ? CONFLICTING_ID : refused(result.detail ?? "Director inbox unavailable")
    : { outcome: "delivered" };
}

function postToDirector(send: Send, director: DirectorDesignation, to: number): Answer {
  const { options, request, agents, unsearched } = send;
  const name = to < 0 ? director.label ?? "the director" : nameOf(agents[to]!);
  const answer = postDirectorMessage(options, request, senderOf(send, to < 0 ? undefined : to), director.ref, reportOf(send, to));
  if (answer.outcome !== "delivered") return answer;
  const target = { name, machine: director.ref.node };
  try {
    options.messages!.store.posted({ ...request, targetKey: `director:${director.ref.node}`, sender: senderOf(send, undefined),
      target: { node: target.machine, name } });
  } catch (error: unknown) {
    // It is in the inbox, which takes the same ID only once.
    options.diagnostics(error);
  }
  return { outcome: "delivered", target, unsearched };
}

async function toParent(send: Send): Promise<Answer> {
  const { options, agents, from } = send;
  const { nameless, linksUnreadable, parentRef: ref } = agents[from]!;
  if (nameless !== undefined) return refused(`Cairn can't name your parent: ${nameless}`);
  if (linksUnreadable) return refused(UNREADABLE);
  if (ref === undefined) return refused("you have no parent");
  const wire = fleetParentRefToWire(ref);
  const { chain, end } = parentWalk(agents, from);
  if (end === "circle") return refused(CIRCLE);
  const to = chain[1] ?? -1;
  const director = options.director();
  // The link names the director's own ID, and a listed row that may be it hasn't settled.
  if (to < 0 && director !== null && sameRef(wire, director.ref) && agents.some((agent, at) => agent.hidden !== true && mayBeDirector(options, agents, at))) return refused(UNREADABLE);
  if (director !== null && (to < 0 ? sameRef(wire, director.ref) : liveRole(options, agents, to) === "director")) return postToDirector(send, director, to);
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

async function byName(send: Send, name: string): Promise<Answer> {
  const { options, message, agents, from, unsearched } = send;
  const director = options.director();
  const searched = (node: string) => message.machine === undefined || node === message.machine;
  const found = agents.flatMap((agent, index) => (agent.herdrName === name && searched(agent.nodeId) && agent.hidden !== true ? [index] : []));
  if (found.length === 0 && director !== null && director.label === name && searched(director.ref.node)) {
    return refused(`${name} is the named director; use cairn director post`);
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
function answeredBefore(store: AgentMessageStore, request: AgentMessageRequest): Answer | undefined {
  const known = store.hear(request);
  if (known === undefined) return undefined;
  if (known.kind === "differs") return CONFLICTING_ID;
  const saved = store.targetOf(request.id) as unknown as MessageAgent;
  const target = saved.name === undefined ? {} : { target: { name: saved.name, machine: saved.node } };
  if (known.state === "given-up") return { ...refused(known.reason!), ...target };
  return { outcome: known.state === "unconfirmed" ? "not-confirmed" : known.state,
    ...(known.reason === undefined ? {} : { reason: known.reason }), ...target };
}

async function run(options: AgentMessageOptions, message: AgentMessageRequestMessage, context: RouterHandlerContext): Promise<Answer> {
  const { requestId, senderRef, agent, machine, parent, question } = message;
  const node = context.laneNodeId;
  if (node === undefined || !isCurrentLane(context) || senderRef.kind !== "pane") return refused("only an agent can send a message");
  if (parent === true ? agent !== undefined || machine !== undefined : agent === undefined) return refused("name one agent, or the parent");
  const checked = checkAgentMessageText(message.text);
  if (!checked.ok) return refused(checked.reason);
  if (options.messages === undefined) return { outcome: "not-confirmed", reason: NOT_KEPT };
  const request: AgentMessageRequest = { id: requestId, senderKey: JSON.stringify([node, senderRef.value]),
    written: parent === true ? "--parent" : JSON.stringify([agent, machine ?? null]), question, text: checked.text };
  const before = answeredBefore(options.messages.store, request);
  if (before !== undefined) return before;
  const roster = options.feed.getRoster({ completedOnly: true });
  const panes = roster.flatMap((entry, index) => (entry.nodeId === node && entry.message.paneId === senderRef.value ? [index] : []));
  const [from, another] = panes;
  // The inbox can hold a post even when the message store missed its record.
  const sender = from === undefined || another !== undefined ? undefined : stableAgentRef(toGroupable(roster[from]!));
  const posted = inboxAnswer(options, request, sender);
  if (posted !== undefined) return posted;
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
      answer = { outcome: "not-confirmed", reason: "the host failed while sending" };
    }
    if (answer.outcome === "refused" && answer.unsearched === undefined) answer = { ...answer, unsearched: unread(options, message.machine) };
    context.send({ type: "agent.message.result", requestId: message.requestId, ...answer } satisfies AgentMessageResultMessage);
  } };
}
