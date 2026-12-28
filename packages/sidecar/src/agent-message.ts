import { checkAgentMessageText, fleetParentRefFromWire, fleetParentRefToWire, resolveFleetParentRef, stableAgentRef,
  type AgentMessageRequestMessage, type AgentMessageResultMessage } from "@cairn/contract";

import { listedAgents, parentChain, roleOf, type ListedAgent } from "./agent-chain.ts";
import { agentMessageTargetKey, type AgentMessageDelivery, type MayWrite, type MessageAgent } from "./agent-message-delivery.ts";
import type { AgentMessageRequest, AgentMessageStore, NewAgentMessage, SavedAgentMessage } from "./agent-message-store.ts";
import type { directorInboxDisposition } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { isCurrentLane, type DirectorDesignation } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";

type WireRef = ReturnType<typeof fleetParentRefToWire>;

type Answer = Omit<AgentMessageResultMessage, "type" | "requestId">;

type Fleet = Readonly<{
  feed: Pick<FeedConsumer, "getRoster" | "absenceProvenFor">;
  director: () => DirectorDesignation | null;
  /** A plain terminal and what runs in it are the operator's: an agent never reaches one. */
  hidden: (nodeId: string, paneId: string, agentId: string) => boolean;
}>;

type AgentMessageOptions = Fleet & Readonly<{
  /** Undefined when the host could not open its saved messages. */
  messages: Readonly<{ store: AgentMessageStore; delivery: Pick<AgentMessageDelivery, "submit"> }> | undefined;
  machines: () => readonly string[];
  inbox: Pick<ReturnType<typeof directorInboxDisposition>, "postMessage">;
  diagnostics: (error: unknown) => void;
}>;

const refused = (reason: string): Answer => ({ outcome: "refused", reason });
const NOT_KEPT = "the host can't keep messages";
const UNREADABLE = "the fleet's parent links can't be read";

const nameOf = (agent: ListedAgent): string => agent.herdrName ?? agent.name;

const hiddenEntry = (fleet: Fleet, entry: ReturnType<FeedConsumer["getRoster"]>[number]): boolean =>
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
  if (from === to) return { refused: "you can't send to yourself" };
  if (from === directorAt(fleet, agents)) return "yes";
  const above = parentChain(agents, from);
  const below = parentChain(agents, to);
  const orchestrator = isOrchestrator(agents, from);
  if (orchestrator ? below.includes(from) || isOrchestrator(agents, to) : above.includes(to)) return "yes";
  if ((orchestrator ? below : above).some((index) => agents[index]!.linksUnreadable)) return "wait";
  return { refused: orchestrator ? "an orchestrator writes only down its chain and to other orchestrators" : "a lane writes only up its chain" };
}

const sameRef = (left: WireRef, right: WireRef): boolean =>
  left.node === right.node && left.kind === right.kind && left.value === right.value;

/** --parent means the parent: once another agent is, the sender hears who and nothing is typed. */
function sameParent(agents: readonly ListedAgent[], from: number, saved: MessageAgent): MayWrite {
  const agent = agents[from]!;
  if (agent.linksUnreadable) return "wait";
  if (agent.parentRef === undefined) return { refused: "you have no parent now. Nothing was sent" };
  const at = parentChain(agents, from)[1];
  if (at === undefined) {
    const named = unlistedParent(fleetParentRefToWire(agent.parentRef));
    // A parent that is away may still be the one the message is for.
    return named === undefined || agentMessageTargetKey(named) === agentMessageTargetKey(saved) ? "wait"
      : { refused: "your parent changed. Send it again" };
  }
  const parent = agents[at]!;
  const same = saved.cairnAgentId === undefined ? parent.nodeId === saved.node && parent.sessionId === saved.sessionId
    : parent.cairnAgentId === saved.cairnAgentId;
  return same ? "yes" : { refused: `your parent is now ${nameOf(parent)} on ${parent.nodeId}. Send it again` };
}

/** Rule 4 again, right before typing. The sender's present parent counts while it is still listed. */
export function mayStillWrite(fleet: Fleet, message: SavedAgentMessage, target?: Readonly<{ nodeId: string; occurrenceId: string }>): MayWrite {
  const sender = message.sender as unknown as MessageAgent;
  const saved = message.target as unknown as MessageAgent;
  const roster = fleet.feed.getRoster({ completedOnly: true });
  const agents = listedAgents(roster);
  let from = roster.findIndex((entry) => entry.nodeId === sender.node && entry.message.sessionId === sender.sessionId);
  if (from < 0) {
    // A sender that left is judged by what was saved of it.
    from = agents.length;
    agents.push({ nodeId: sender.node, agentId: "", name: sender.name ?? "", herdrName: sender.name, agentKind: sender.agentKind,
      sessionId: sender.sessionId, cairnAgentId: sender.cairnAgentId, cairnAgentIdStatus: sender.cairnAgentId === undefined ? undefined : "bound",
      ...(sender.role === "lane" || sender.role === "orchestrator" ? { role: sender.role } : {}),
      ...(sender.parentRef === undefined ? {} : { parentRef: fleetParentRefFromWire(sender.parentRef) }) });
  }
  const to = roster.findIndex((entry) => entry.nodeId === target?.nodeId && entry.message.occurrenceId === target.occurrenceId);
  if (to >= 0 && hiddenEntry(fleet, roster[to]!)) return { refused: "that agent can't be reached" };
  if (saved.byParent === true) return sameParent(agents, from, saved);
  return to < 0 ? "wait" : mayWriteTo(fleet, agents, from, to);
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
function senderOf({ options, agents, from }: Send, to: number | undefined): MessageAgent {
  const agent = agents[from]!;
  const related = to !== undefined && (parentChain(agents, from).includes(to) || parentChain(agents, to).includes(from));
  const role = from === directorAt(options, agents) ? "director" : isOrchestrator(agents, from) ? "orchestrator" : "lane";
  return { node: agent.nodeId, agentKind: agent.agentKind!, sessionId: agent.sessionId!, name: nameOf(agent), role,
    relation: related ? "your" : "other",
    ...(agent.cairnAgentIdStatus === "bound" && agent.cairnAgentId ? { cairnAgentId: agent.cairnAgentId } : {}),
    ...(agent.parentRef === undefined ? {} : { parentRef: fleetParentRefToWire(agent.parentRef) }) };
}

async function deliver(send: Send, target: MessageAgent, to: number | undefined): Promise<Answer> {
  const { options, request, unsearched } = send;
  const message: NewAgentMessage = { ...request, targetKey: agentMessageTargetKey(target), target, sender: senderOf(send, to) };
  let outcome: Awaited<ReturnType<AgentMessageDelivery["submit"]>>;
  try {
    outcome = await options.messages!.delivery.submit(message);
  } catch (error: unknown) {
    options.diagnostics(error);
    return refused("the message could not be recorded");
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
  const to = parentChain(agents, from)[1] ?? -1;
  const director = options.director();
  if (director !== null && (to < 0 ? sameRef(wire, director.ref) : to === directorAt(options, agents))) return postToDirector(send, director, to);
  if (to < 0) {
    const parent = unlistedParent(wire);
    return parent === undefined ? refused("your parent isn't listed") : await deliver(send, parent, undefined);
  }
  const parent = agents[to]!;
  if (hiddenEntry(options, send.roster[to]!)) return refused("your parent can't be reached");
  if (!parent.sessionId) return refused(`${nameOf(parent)} is still starting`);
  return await deliver(send, { node: parent.nodeId, agentKind: parent.agentKind!, sessionId: parent.sessionId, name: nameOf(parent), byParent: true,
    ...(parent.cairnAgentIdStatus === "bound" && parent.cairnAgentId ? { cairnAgentId: parent.cairnAgentId } : {}) }, to);
}

async function byName(send: Send, name: string): Promise<Answer> {
  const { options, message, agents, from, unsearched } = send;
  const director = options.director();
  const directorIndex = directorAt(options, agents);
  const searched = (node: string) => (message.machine === undefined || node === message.machine) && !unsearched.includes(node);
  const found = agents.flatMap((agent, index) => (agent.herdrName === name && searched(agent.nodeId) && !hiddenEntry(options, send.roster[index]!) ? [index] : []));
  if (found.includes(directorIndex) || (director !== null && director.label === name
    && found.length === 0 && (message.machine ?? director.ref.node) === director.ref.node)) {
    return refused(`${name} is the named director; use cairn director post`);
  }
  const [to, another] = found;
  if (to === undefined) {
    if (unsearched.length === 0) return { ...refused(`no agent named ${name}${message.machine === undefined ? "" : ` on ${message.machine}`}`), unsearched };
    return { ...refused(`${name} was not found; not searched: ${unsearched.join(", ")}`), unsearched };
  }
  if (another !== undefined) {
    return { ...refused(`more than one agent is named ${name}: ${found.map((index) => `${name} on ${agents[index]!.nodeId}`).join(", ")}`), unsearched };
  }
  const target = agents[to]!;
  if (!target.sessionId || !target.agentKind) return refused(`${name} is still starting`);
  const may = mayWriteTo(options, agents, from, to);
  if (may !== "yes") return refused(may === "wait" ? UNREADABLE : may.refused);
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
  const asked = machine === undefined ? options.machines() : [machine];
  if (machine !== undefined && !options.machines().includes(machine)) return refused(`no machine named ${machine}`);
  const unsearched = asked.filter((listed) => !options.feed.absenceProvenFor(listed));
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
    context.send({ type: "agent.message.result", requestId: message.requestId, ...answer } satisfies AgentMessageResultMessage);
  } };
}
