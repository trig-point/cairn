import type { AgentFeedStatusMessage, AgentStateMessage, ClientMessage, ServerMessage } from "@cairn/contract";
import type { PlaneConnection } from "@cairn/host-service/plane-client";

export const HERE = "machine-a";
export const THERE = "machine-b";

export function agent(name: string, nodeId: string, role: AgentStateMessage["role"], extra: Partial<AgentStateMessage> = {}): AgentStateMessage {
  return { type: "agent.state", nodeId, agentId: `${name}-agent`, name, sessionId: `${name}-session`, paneId: `${name}-pane`,
    parentAgentId: null, questionId: null, occurrenceId: `${name}-occurrence`, state: "waiting", role, agentKind: "claude", ...extra };
}
export const under = (parent: string, node: string) => ({ parentRef: { kind: "name" as const, node, value: parent } });

export const ROSTER = [
  agent("crew-orch", HERE, "orchestrator"),
  agent("other-orch", HERE, "orchestrator"),
  agent("cairn-director", THERE, "director"),
  agent("build-1", HERE, "lane", under("crew-orch", HERE)),
  agent("review-1", THERE, "lane", under("crew-orch", HERE)),
  agent("fresh-lane", HERE, "lane", { ...under("crew-orch", HERE), sessionId: null }),
  agent("legacy-lane", HERE, "lane", { parentAgentId: "crew-orch-agent" }),
  agent("drifting-lane", HERE, "lane", { ...under("crew-orch", HERE), parentLinksUnavailable: true }),
];
export const feed = (nodeId: string, status: AgentFeedStatusMessage["status"]): AgentFeedStatusMessage => ({ type: "agent.feed.status", nodeId, status });
export const UP = [feed(HERE, "feed-available"), feed(THERE, "feed-available")];

export type Script = Readonly<{
  roster?: readonly AgentStateMessage[];
  feeds?: readonly AgentFeedStatusMessage[];
}>;
/** The plane's answers to one command, in order; "close" drops the socket. */
type Answers = (message: ClientMessage) => ReadonlyArray<ServerMessage | "close">;
export type Fake = { plane: PlaneConnection; sent: ClientMessage[]; closed: boolean };

/** A plane that answers each request synchronously from the script, so tests wait on replies, not time. */
export function fakePlane(script: Script, answers: Answers): Fake {
  const history: ServerMessage[] = [];
  const waiters = new Set<(message: ServerMessage) => void>();
  const onClose = new Set<() => void>();
  let dropped = false;
  const fake: Fake = { sent: [], closed: false, plane: undefined as unknown as PlaneConnection };
  const push = (message: ServerMessage): void => { history.push(message); for (const waiter of [...waiters]) waiter(message); };
  fake.plane = {
    send: (message) => {
      fake.sent.push(message);
      if (message.type === "agent.feed.subscribe") for (const state of [...(script.feeds ?? UP), ...(script.roster ?? ROSTER)]) push(state);
      else if (message.type === "lease.release") {
        push({ type: "lease.released", requestId: message.requestId, epoch: message.epoch, reason: "released", nodeId: message.nodeId, sessionId: "fence" });
      } else {
        for (const answer of answers(message)) {
          if (answer === "close") { dropped = true; for (const listener of [...onClose]) listener(); } else push(answer);
        }
      }
    },
    history: () => [...history],
    waitFor: (match, signal, fromIndex = 0) => new Promise((resolve, reject) => {
      const offer = (message: ServerMessage): boolean => {
        try { const value = match(message); if (value === undefined) return false; resolve(value); } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
        return true;
      };
      for (const message of history.slice(fromIndex)) if (offer(message)) return;
      if (signal.aborted) { reject(new Error("aborted")); return; }
      if (dropped) { reject(new Error("plane connection closed")); return; }
      const closed = (): void => { waiters.delete(waiter); reject(new Error("plane connection closed")); };
      const waiter = (message: ServerMessage): void => { if (offer(message)) { waiters.delete(waiter); onClose.delete(closed); signal.removeEventListener("abort", onAbort); } };
      const onAbort = (): void => { waiters.delete(waiter); onClose.delete(closed); reject(new Error("aborted")); };
      onClose.add(closed);
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.add(waiter);
    }),
    closedError: () => undefined,
    close: () => { fake.closed = true; },
  };
  return fake;
}
