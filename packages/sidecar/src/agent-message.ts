import { checkAgentMessageText, fleetParentRefFromWire, fleetParentRefToWire, resolveFleetParentRef, stableAgentRef,
  type AgentMessageRequestMessage, type AgentMessageResultMessage } from "@cairn/contract";

import { listedAgents, mayBeAgent, parentChain, parentWalk, roleOf, sameAgent, type ListedAgent } from "./agent-chain.ts";
import { agentMessageTargetKey, type AgentMessageDelivery, type MayWrite, type MessageAgent } from "./agent-message-delivery.ts";
import type { AgentMessageRequest, AgentMessageStore, NewAgentMessage, SavedAgentMessage } from "./agent-message-store.ts";
import type { directorInboxDisposition } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { isCurrentLane, type DirectorDesignation } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { TerminalProtection, TerminalRecord } from "./terminal-record.ts";

type WireRef = ReturnType<typeof fleetParentRefToWire>;

type Answer = Omit<AgentMessageResultMessage, "type" | "requestId">;

type Fleet = Readonly<{
  feed: Pick<FeedConsumer, "getRoster" | "absenceProvenFor">;
  director: () => DirectorDesignation | null;
  /** A plain terminal and what runs in it are the operator's: an agent never reaches one. */
  /** Undefined while the host can't tell. */
  hidden: (nodeId: string, paneId: string, agentId: string) => boolean | undefined;
  machines: () => readonly string[];
}>;

/** An unreadable record hides every pane, which before typing would end every waiting message: it says "can't tell". */
export const hiddenPanes = (record: Pick<TerminalRecord, "rows">, protection: Pick<TerminalProtection, "hidesPane">): Fleet["hidden"] =>
  (nodeId, paneId, agentId) => record.rows(nodeId) === undefined ? undefined : protection.hidesPane(nodeId, paneId, agentId);

type AgentMessageOptions = Fleet & Readonly<{
  /** Undefined when the host could not open its saved messages. */
  messages: Readonly<{ store: AgentMessageStore; delivery: Pick<AgentMessageDelivery, "submit"> }> | undefined;
  inbox: Pick<ReturnType<typeof directorInboxDisposition>, "postMessage">;
  diagnostics: (error: unknown) => void;
}>;

const refused = (reason: string): Answer => ({ outcome: "refused", reason });
const NOT_KEPT = "the host can't keep messages";
const UNREADABLE = "the fleet's parent links can't be read";
const YOURSELF = "you can't send to yourself";
const CIRCLE = "the parent links form a circle";
const CANT_CHECK = "the host can't check that pane now";

const nameOf = (agent: ListedAgent): string => agent.herdrName ?? agent.name;

const unread = (fleet: Fleet, machine?: string): string[] =>
  fleet.machines().filter((node) => (machine === undefined || node === machine) && !fleet.feed.absenceProvenFor(node));

const withUnread = (reason: string, unsearched: readonly string[]): string =>
  unsearched.length === 0 ? reason : `${reason}; not searched: ${unsearched.join(", ")}`;

const hiddenEntry = (fleet: Fleet, entry: ReturnType<FeedConsumer["getRoster"]>[number]): boolean | undefined =>
  fleet.hidden(entry.nodeId, entry.message.paneId, entry.message.agentId);

function directorAt(fleet: Fleet, agents: readonly ListedAgent[]): number {
  const named = fleet.director();
  const found = named === null ? undefined : resolveFleetParentRef(agents, fleetParentRefFromWire(named.ref));
  return found === undefined ? -1 : agents.indexOf(found);
}

/** The saved role, then the name rule, then whether any agent is under it. */
function isOrchestrator(agents: readonly ListedAgent[], at: number): boolean {
  const role = agents[at]!.role ?? (roleOf(agents[at]!) === "orchestrator"
    || agents.some((_, index) => index !== at && parentChain(agents, index)[1] === at) ? "orchestrator" : "lane");
  return role !== "lane";
}

/** Who may write to whom: a lane up its chain; an orchestrator down it and to other orchestrators; the director to anyone. */
function mayWriteTo(fleet: Fleet, agents: readonly ListedAgent[], from: number, to: number): MayWrite {
  if (from === to) return { refused: YOURSELF };
  if (from === directorAt(fleet, agents)) return "yes";
  const orchestrator = isOrchestrator(agents, from);
  if (parentWalk(agents, from).circle || parentWalk(agents, to).circle) return { refused: CIRCLE };
  const above = parentChain(agents, from);
  const below = parentChain(agents, to);
  if (orchestrator ? below.includes(from) || isOrchestrator(agents, to) : above.includes(to)) return "yes";
  // Without a saved role, an agent is known to have none under it only when every link was read.
  const unsure = agents.some((agent) => agent.linksUnreadable)
    && [from, to].some((index) => agents[index]!.role === undefined && !isOrchestrator(agents, index));
  if (unsure || (orchestrator ? below : above).some((index) => agents[index]!.linksUnreadable)) return "wait";
  return { refused: orchestrator ? "an orchestrator writes only down its chain and to other orchestrators" : "a lane writes only up its chain" };
}

const sameRef = (left: WireRef, right: WireRef): boolean =>
  left.node === right.node && left.kind === right.kind && left.value === right.value;

/** --parent means the parent: once another agent is, the sender hears who and nothing is typed. */
function sameParent(agents: readonly ListedAgent[], from: number, saved: MessageAgent): MayWrite {
  const agent = agents[from]!;
  if (agent.linksUnreadable) return "wait";
  if (agent.parentRef === undefined) return { refused: "you have no parent now. Nothing was sent" };
  const { chain, circle } = parentWalk(agents, from);
  if (circle) return { refused: CIRCLE };
  const at = chain[1];
  if (at === undefined) return sameLink(fleetParentRefToWire(agent.parentRef), saved);
  const parent = agents[at]!;
  if (sameAgent(saved, parent)) return "yes";
  return mayBeAgent(saved, parent) ? "wait" : { refused: `your parent is now ${nameOf(parent)} on ${parent.nodeId}. Send it again` };
}

/** A parent that is away is judged by its link, like with like: where that can't be done, the message waits. */
function sameLink(link: WireRef, saved: MessageAgent): MayWrite {
  const named = unlistedParent(link);
  if (named === undefined) return "wait";
  if (link.kind === "cairn" ? saved.cairnAgentId === undefined : saved.sessionId === "") return "wait";
  const same = link.kind === "cairn" ? named.cairnAgentId === saved.cairnAgentId : named.node === saved.node && named.sessionId === saved.sessionId;
  return same ? "wait" : { refused: "your parent changed. Send it again" };
}

/** A sender that left is judged by what was saved of it. */
const departed = (sender: MessageAgent): ListedAgent => ({ nodeId: sender.node, agentId: "", name: sender.name ?? "", herdrName: sender.name,
  agentKind: sender.agentKind, sessionId: sender.sessionId, cairnAgentId: sender.cairnAgentId,
  cairnAgentIdStatus: sender.cairnAgentId === undefined ? undefined : "bound",
  ...(sender.role === "lane" || sender.role === "orchestrator" || sender.role === "director" ? { role: sender.role } : {}),
  ...(sender.parentRef === undefined ? {} : { parentRef: fleetParentRefFromWire(sender.parentRef) }) });

/** The sender's row, or what was saved of one that left. Undefined while that can't be told. */
function senderRow(fleet: Fleet, agents: ListedAgent[], sender: MessageAgent): number | undefined {
  const [found, another] = agents.flatMap((agent, index) => (sameAgent(sender, agent) ? [index] : []));
  if (another !== undefined) return undefined;
  if (found !== undefined) return found;
  const left = fleet.feed.absenceProvenFor(sender.node) && !agents.some((agent) => mayBeAgent(sender, agent));
  return left ? agents.push(departed(sender)) - 1 : undefined;
}

/** A fact that isn't known now is "wait", never a yes or a no. */
function judge(fleet: Fleet, message: SavedAgentMessage, target?: Readonly<{ nodeId: string; occurrenceId: string }>): MayWrite {
  const saved = message.target as unknown as MessageAgent;
  const roster = fleet.feed.getRoster({ completedOnly: true });
  const agents = listedAgents(roster);
  const from = senderRow(fleet, agents, message.sender as unknown as MessageAgent);
  if (from === undefined) return "wait";
  const to = roster.findIndex((entry) => entry.nodeId === target?.nodeId && entry.message.occurrenceId === target.occurrenceId);
  const hidden = to < 0 ? false : hiddenEntry(fleet, roster[to]!);
  if (hidden !== false) return hidden ? { refused: "that agent can't be reached" } : "wait";
  if (saved.byParent !== true) return to < 0 ? "wait" : mayWriteTo(fleet, agents, from, to);
  // A new parent is a no also while the saved one is away.
  const answer = sameParent(agents, from, saved);
  return answer === "yes" && to < 0 ? "wait" : answer;
}

/** Rule 4 again, right before typing. A "no" ends the message only when every machine that could decide it was read. */
export function mayStillWrite(fleet: Fleet, message: SavedAgentMessage, target?: Readonly<{ nodeId: string; occurrenceId: string }>): MayWrite {
  const answer = judge(fleet, message, target);
  return typeof answer === "object" && answer.refused !== YOURSELF && unread(fleet).length > 0 ? "wait" : answer;
}

type Send = Readonly<{
  options: AgentMessageOptions;
  message: AgentMessageRequestMessage;
  request: AgentMessageRequest;
  agents: ListedAgent[];
  roster: ReturnType<FeedConsumer["getRoster"]>;
  from: number;
  unsearched: string[];
}>;

/** The sender as the host proved it, never a name in the text. */
function senderOf({ options, agents, from }: Send, to: number | undefined, byParent = false): MessageAgent {
  const agent = agents[from]!;
  const related = byParent || (to !== undefined && (parentChain(agents, from).includes(to) || parentChain(agents, to).includes(from)));
  const role = from === directorAt(options, agents) ? "director" : isOrchestrator(agents, from) ? "orchestrator" : "lane";
  return { node: agent.nodeId, agentKind: agent.agentKind!, sessionId: agent.sessionId!, name: nameOf(agent), role,
    relation: related ? "your" : "other",
    ...(agent.cairnAgentIdStatus === "bound" && agent.cairnAgentId ? { cairnAgentId: agent.cairnAgentId } : {}),
    ...(agent.parentRef === undefined ? {} : { parentRef: fleetParentRefToWire(agent.parentRef) }) };
}

async function deliver(send: Send, target: MessageAgent, to: number | undefined): Promise<Answer> {
  const { options, request, unsearched } = send;
  const message: NewAgentMessage = { ...request, targetKey: agentMessageTargetKey(target), target, sender: senderOf(send, to, target.byParent) };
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
  if (outcome.state === "differs") return refused("this ID was used for something else");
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

/** Into the named director's inbox; stored there is delivered. */
function postToDirector(send: Send, director: DirectorDesignation, to: number): Answer {
  const { options, message, request, roster, agents, from, unsearched } = send;
  const sender = agents[from]!;
  const listed = roster[to];
  const name = listed === undefined ? director.label ?? "the director" : nameOf(agents[to]!);
  const own = roster[from]!;
  const result = options.inbox.postMessage({ id: request.id, sender: stableAgentRef(sender)!, name: nameOf(sender), machine: sender.nodeId,
    text: message.question ? `Answer needed.\n${request.text}` : request.text,
    ...(isOrchestrator(agents, from) || listed === undefined || listed.message.sessionId === null ? {} : { report: {
      sender: { nodeId: own.nodeId, sessionId: sender.sessionId!, occurrenceId: own.message.occurrenceId },
      target: { nodeId: listed.nodeId, sessionId: listed.message.sessionId, occurrenceId: listed.message.occurrenceId } } }) });
  if (result.kind === "error") return refused(result.detail ?? "the director's inbox did not take it");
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
  if (agents[from]!.linksUnreadable) return refused(UNREADABLE);
  const ref = agents[from]!.parentRef;
  if (ref === undefined) return refused("you have no parent");
  const wire = fleetParentRefToWire(ref);
  const { chain, circle } = parentWalk(agents, from);
  if (circle) return refused(CIRCLE);
  const to = chain[1] ?? -1;
  const director = options.director();
  if (director !== null && (to < 0 ? sameRef(wire, director.ref) : to === directorAt(options, agents))) return postToDirector(send, director, to);
  if (to < 0) {
    const parent = unlistedParent(wire);
    return parent === undefined ? refused(withUnread("your parent isn't listed", send.unsearched)) : await deliver(send, parent, undefined);
  }
  const parent = agents[to]!;
  const hidden = hiddenEntry(options, send.roster[to]!);
  if (hidden !== false) return refused(hidden ? "your parent can't be reached" : CANT_CHECK);
  if (!parent.sessionId) return refused(`${nameOf(parent)} is still starting`);
  return await deliver(send, { node: parent.nodeId, agentKind: parent.agentKind!, sessionId: parent.sessionId, name: nameOf(parent), byParent: true,
    ...(parent.cairnAgentIdStatus === "bound" && parent.cairnAgentId ? { cairnAgentId: parent.cairnAgentId } : {}) }, to);
}

async function byName(send: Send, name: string): Promise<Answer> {
  const { options, message, agents, from, unsearched } = send;
  const director = options.director();
  const directorIndex = directorAt(options, agents);
  const searched = (node: string) => message.machine === undefined || node === message.machine;
  const found = agents.flatMap((agent, index) => (agent.herdrName === name && searched(agent.nodeId) && hiddenEntry(options, send.roster[index]!) !== true ? [index] : []));
  const onlyDirector = found.length === 1 && found[0] === directorIndex;
  if (onlyDirector || (found.length === 0 && director !== null && director.label === name && searched(director.ref.node))) {
    return refused(`${name} is the named director; use cairn director post`);
  }
  if (found.some((index) => hiddenEntry(options, send.roster[index]!) === undefined)) return refused(CANT_CHECK);
  const [to, another] = found;
  if (to === undefined) {
    const missing = unsearched.length === 0 ? `no agent named ${name}${message.machine === undefined ? "" : ` on ${message.machine}`}` : `${name} was not found`;
    return refused(withUnread(missing, unsearched));
  }
  if (another !== undefined) {
    return refused(`more than one agent is named ${name}: ${found.map((index) => `${name} on ${agents[index]!.nodeId}`).join(", ")}`);
  }
  const target = agents[to]!;
  if (!target.sessionId || !target.agentKind) return refused(`${name} is still starting`);
  const may = mayWriteTo(options, agents, from, to);
  if (may !== "yes") {
    const reason = may === "wait" ? UNREADABLE : may.refused;
    return refused(reason.includes("writes only") ? withUnread(reason, unsearched) : reason);
  }
  return await deliver(send, { node: target.nodeId, agentKind: target.agentKind, sessionId: target.sessionId, name,
    ...(target.cairnAgentIdStatus === "bound" && target.cairnAgentId ? { cairnAgentId: target.cairnAgentId } : {}) }, to);
}

/** The answer of an ID the host already has, asked before anything about the fleet. */
function answeredBefore(store: AgentMessageStore, request: AgentMessageRequest): Answer | undefined {
  const known = store.hear(request);
  if (known === undefined) return undefined;
  if (known.kind === "differs") return refused("this ID was used for something else");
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
  if (options.messages === undefined) return refused(NOT_KEPT);
  const request: AgentMessageRequest = { id: requestId, senderKey: JSON.stringify([node, senderRef.value]),
    written: parent === true ? "--parent" : JSON.stringify([agent, machine ?? null]), question, text: checked.text };
  const before = answeredBefore(options.messages.store, request);
  if (before !== undefined) return before;
  const roster = options.feed.getRoster({ completedOnly: true });
  const panes = roster.flatMap((entry, index) => (entry.nodeId === node && entry.message.paneId === senderRef.value ? [index] : []));
  const [from, another] = panes;
  if (from === undefined || another !== undefined) return refused("your pane does not hold exactly one agent");
  const agents = listedAgents(roster);
  if (!agents[from]!.sessionId || !agents[from]!.agentKind) return refused("you are still starting");
  if (machine !== undefined && !options.machines().includes(machine)) return refused(`no machine named ${machine}`);
  const unsearched = unread(options, machine);
  const send: Send = { options, message, request, agents, roster, from, unsearched };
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
    if (answer.outcome === "refused") answer = { ...answer, unsearched: unread(options, message.machine) };
    context.send({ type: "agent.message.result", requestId: message.requestId, ...answer } satisfies AgentMessageResultMessage);
  } };
}
