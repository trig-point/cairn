import { stableAgentRef, waitingOnRun, type AgentStateMessage } from "@cairn/contract";
import { AGENT_REST_LIMIT_MS, type AgentRestRecord, type RestAction, type RestReason } from "./agent-rest-record.ts";
import type { FeedConsumer } from "./feed/consumer.ts";
import { agentKey } from "./feed/turn-completions.ts";
import { displayNameOf } from "./sender-identity.ts";
import { BOARD_STOPS } from "./tracked-work-board-step.ts";

export function boardRestReason(stop: string | undefined): RestReason | undefined {
  if (stop === undefined || !Object.hasOwn(BOARD_STOPS, stop)) return;
  const reason = stop as keyof typeof BOARD_STOPS;
  return BOARD_STOPS[reason].unread ? undefined : reason;
}

const PASS_MS = 60_000;
const identity = (nodeId: string, message: AgentStateMessage) => {
  const ref = stableAgentRef({ ...message, nodeId });
  return ref === undefined ? agentKey(message) : JSON.stringify([ref.kind, ref.value]);
};
const turn = (message: AgentStateMessage) => message.lastTurn?.id ?? "observed";
const changedTurn = (before: AgentStateMessage, after: AgentStateMessage) =>
  before.lastTurn !== undefined && after.lastTurn !== undefined && turn(before) !== turn(after);
type Seen = { message: AgentStateMessage; id?: number | undefined; unseenSince?: number | undefined };
type Machine = { agents: Map<string, Seen>; occurrences: Map<string, string>; at?: number | undefined; saved?: number | undefined };

export function startAgentRests({ store, feed, decide, onError, now = Date.now, limit = AGENT_REST_LIMIT_MS, shellExpired, startupOpen }: Readonly<{
  store: AgentRestRecord;
  feed: Pick<FeedConsumer, "subscribe" | "onRosterComplete" | "absenceProvenFor">;
  decide: (node: string, message: AgentStateMessage, at: number, hasChild: boolean) => RestReason | undefined;
  onError: (error: unknown) => void;
  now?: () => number;
  limit?: number;
  shellExpired: (node: string, message: AgentStateMessage) => boolean;
  startupOpen?: (node: string, message: AgentStateMessage) => boolean;
}>) {
  const machines = new Map<string, Machine>();
  const children = new Map<string, number>();
  const childIndex = (message: AgentStateMessage | undefined, delta: number) => {
    const parent = message?.parentRef;
    if (parent === undefined || message?.away === true) return;
    const key = JSON.stringify([parent.kind, parent.node, parent.value]);
    const count = (children.get(key) ?? 0) + delta;
    if (count === 0) children.delete(key);
    else children.set(key, count);
  };
  const hasChild = (node: string, message: AgentStateMessage) => {
    const bound = stableAgentRef({ ...message, nodeId: node });
    const session = stableAgentRef({ ...message, nodeId: node, cairnAgentIdStatus: undefined });
    return [bound, session, { kind: "name", node, value: message.name }].some(ref =>
      ref !== undefined && children.has(JSON.stringify([ref.kind, node, ref.value])));
  };
  const machineFor = (node: string): Machine => {
    const machine = machines.get(node) ?? { agents: new Map(), occurrences: new Map() };
    machines.set(node, machine);
    return machine;
  };
  const safe = (operation: () => void) => { try { operation(); } catch (error) { onError(error); } };
  const resting = (node: string, message: AgentStateMessage): boolean => message.away !== true
    && waitingOnRun(message.state === "waiting", message.activeRun) === undefined
    && (message.state === "waiting" || message.state === "blocked" || message.state === "question"
      || message.state === "unknown" && message.lastTurn?.error !== undefined
      || message.state === "unknown" && startupOpen?.(node, message) === true
      || message.state === "starting" || shellExpired(node, message) && (message.background === true || message.state === "unknown"));
  const active = (message: AgentStateMessage) => message.away === true || message.state === "running" && message.background !== true
    || waitingOnRun(message.state === "waiting", message.activeRun) !== undefined;
  const evaluate = (id: number, node: string, row: Seen, at: number, eligible: boolean) => {
    const reason = decide(node, row.message, at, hasChild(node, row.message));
    if (reason !== undefined && eligible) store.qualify(id, reason);
    else store.reassess(id, at, reason === undefined ? Math.min(limit, PASS_MS) : limit, reason !== undefined);
  };
  const finish = (node: string, key: string, row: Seen, at: number) => {
    if (row.id === undefined) return;
    const current = store.current(node, key);
    if (current === undefined) return;
    const id = Number(current.id);
    const observedUntil = row.unseenSince ?? at;
    if (current.reason === null && current.eligible === 1 && Number(current.due_ms) < observedUntil) evaluate(id, node, row, observedUntil, true);
    store.end(id, at);
    row.id = undefined;
  };
  const observe = (node: string, key: string, row: Seen, at: number) => {
    if (!resting(node, row.message)) return;
    const previous = store.current(node, key);
    if (previous !== undefined && (row.message.lastTurn === undefined || previous.turn === turn(row.message))) { row.id = Number(previous.id); return; }
    if (previous !== undefined) store.end(Number(previous.id), at);
    const eligible = decide(node, row.message, at, hasChild(node, row.message)) !== undefined;
    row.id = store.begin({ node, agent: key, name: displayNameOf(row.message), turn: turn(row.message) }, at, eligible ? limit : Math.min(limit, PASS_MS), eligible);
  };
  const mature = (at: number, onlyNode?: string) => {
    store.promote(at, (node, key, id, eligible) => {
      const machine = machines.get(node);
      const row = machine?.agents.get(key);
      if (machine?.at !== undefined && row !== undefined && resting(node, row.message)) safe(() => evaluate(id, node, row, at, eligible));
    }, onlyNode);
  };
  safe(() => store.restart());
  const listed = (node: string) => safe(() => {
    const machine = machineFor(node);
    const at = now();
    if (machine.at === undefined) {
      if (!feed.absenceProvenFor(node)) return;
      const present = new Map([...machine.agents].filter(([, row]) => !active(row.message)).map(([key, row]) => [key, row.message.lastTurn?.id ?? null]));
      const carried = store.sight(node, at, true, present);
      machine.saved = at;
      for (const [key, row] of machine.agents) {
        row.id = carried.get(key);
        if (row.id === undefined) observe(node, key, row, at);
      }
    } else if (machine.saved === undefined || at - machine.saved >= PASS_MS) {
      store.sight(node, at, false, new Map());
      machine.saved = at;
    }
    machine.at = at;
  });
  const disconnected = (node: string) => {
    const machine = machines.get(node);
    if (machine?.at !== undefined) { mature(machine.at, node); store.lost(node, machine.at); }
    for (const row of machine?.agents.values() ?? []) childIndex(row.message, -1);
    machines.delete(node);
  };
  const unsubscribe = feed.subscribe(({ nodeId: node, message }) => safe(() => {
    if (message.type === "agent.feed.status") {
      if (message.status === "feed-unavailable") disconnected(node);
      else if (message.rosterComplete && machines.get(node)?.at === undefined) listed(node);
      return;
    }
    const machine = machineFor(node);
    const earlierKey = machine.occurrences.get(message.occurrenceId);
    const key = message.type === "agent.state" ? identity(node, message) : earlierKey;
    if (key === undefined) return;
    if (earlierKey !== undefined && earlierKey !== key) {
      const earlier = machine.agents.get(earlierKey);
      if (earlier !== undefined) { finish(node, earlierKey, earlier, now()); childIndex(earlier.message, -1); }
      machine.agents.delete(earlierKey);
    }
    const previous = machine.agents.get(key);
    const at = now();
    if (machine.at !== undefined) machine.at = at;
    if (previous !== undefined && machine.at !== undefined && (message.type === "agent.gone" || active(message)
      || changedTurn(previous.message, message))) finish(node, key, previous, at);
    childIndex(previous?.message, -1);
    if (message.type === "agent.gone") { machine.agents.delete(key); machine.occurrences.delete(message.occurrenceId); return; }
    childIndex(message, 1);
    const isResting = resting(node, message);
    const row: Seen = { message, id: previous?.id, unseenSince: isResting ? undefined : previous?.unseenSince ?? at };
    if (isResting && row.id !== undefined && previous?.unseenSince !== undefined) store.pauseDeadline(row.id, at - previous.unseenSince);
    machine.occurrences.set(message.occurrenceId, key);
    machine.agents.set(key, row);
    if (machine.at !== undefined && row.id === undefined) observe(node, key, row, at);
  }));
  const stopLists = feed.onRosterComplete(listed);
  const pass = () => safe(() => {
    const at = now();
    mature(at);
    store.prune(at);
  });
  const timer = setInterval(pass, PASS_MS).unref();
  return { pass, close: () => { clearInterval(timer); stopLists(); unsubscribe(); },
    heldShellExpired: (node: string, occurrence: string, at: number) => safe(() => {
      const machine = machines.get(node);
      const key = machine?.occurrences.get(occurrence);
      const row = key === undefined ? undefined : machine?.agents.get(key);
      if (machine?.at !== undefined && key !== undefined && row !== undefined && row.id === undefined) observe(node, key, row, at);
    }),
    act: (node: string, occurrence: string, action: RestAction) => safe(() => {
      const machine = machines.get(node);
      const key = machine?.occurrences.get(occurrence);
      const row = key === undefined ? undefined : machine?.agents.get(key);
      if (action === "asked-at-startup" && machine?.at !== undefined && key !== undefined && row !== undefined && row.id === undefined) observe(node, key, row, now());
      if (row?.id !== undefined) store.action(row.id, action);
    }) };
}
