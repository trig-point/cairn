import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { ChatEchoStore, chatSentPrompts } from "../src/features/chat/echo.ts";
import { SendStateStore } from "../src/features/send/state.ts";

const propertyRunCount = 300;
const textArbitrary = fc.constantFrom("continue", "run the tests");

const agentScopes = [
  { nodeId: "orbit", vendor: "claude", paneId: "pane-first", agentName: "first" },
  { nodeId: "orbit", vendor: "claude", paneId: "pane-second", agentName: "second" },
  { nodeId: "other", vendor: "claude", paneId: "pane-first", agentName: "first" },
  { nodeId: "orbit", vendor: "codex", paneId: "pane-first", agentName: "first" },
] as const;

const agentIndexArbitrary = fc.integer({ min: 0, max: agentScopes.length - 1 });
const switchActionArbitrary = fc.record({ kind: fc.constant("switch" as const), agent: agentIndexArbitrary });
const echoActionArbitrary = fc.oneof(
  fc.record({ kind: fc.constant("send" as const), text: textArbitrary }),
  fc.record({ kind: fc.constant("sessionGap" as const), text: textArbitrary }),
  switchActionArbitrary,
  fc.record({ kind: fc.constant("visibility" as const), mounted: fc.boolean() }),
  fc.record({ kind: fc.constant("session" as const), agent: agentIndexArbitrary }),
  fc.record({ kind: fc.constant("fail" as const), agent: agentIndexArbitrary, pick: fc.nat({ max: 20 }) }),
  fc.record({ kind: fc.constant("rename" as const), agent: agentIndexArbitrary, name: fc.constantFrom("first", "second", "renamed") }),
  fc.record({ kind: fc.constant("poll" as const), agent: agentIndexArbitrary, picks: fc.array(fc.nat({ max: 20 }), { maxLength: 8 }) }),
);

interface ModelSend {
  readonly requestId: string;
  readonly sessionId: string;
  /** What the model says of it; `discarded` is one whose session was replaced. */
  outcome: "waiting" | "received" | "refused";
  discarded: boolean;
}

const echoProperty = fc.property(fc.array(echoActionArbitrary, { minLength: 1, maxLength: 60 }), (actions) => {
  const store = new SendStateStore({ schedule: () => () => undefined });
  const echoes = new ChatEchoStore();
  echoes.follow(store);
  const agents = agentScopes.map((scope) => ({ scope: { ...scope, agentName: String(scope.agentName) }, sends: [] as ModelSend[], sessionId: null as string | null }));
  type Agent = (typeof agents)[number];
  for (const agent of agents) echoes.pending(agent.scope, [], null);
  let activeAgent = 0;
  let mounted = true;
  const check = (agent: Agent): void => {
    const listed = chatSentPrompts(agent.sends.map(({ requestId }) => store.get(requestId)!));
    const waiting = agent.sends.filter((send) => send.outcome === "waiting" && !send.discarded).map((send) => send.requestId);
    assert.deepEqual(echoes.pending(agent.scope, listed, agent.sessionId).map((send) => send.sendId), waiting);
  };
  const pickSend = (agent: Agent, pick: number): ModelSend | undefined => agent.sends[pick % Math.max(agent.sends.length, 1)];
  const addSend = (agent: Agent, text: string, step: number, sessionId: string): void => {
    const requestId = `send-${String(step)}`;
    store.begin({ requestId, kind: "prompt", nodeId: agent.scope.nodeId, sessionId, text });
    agent.sends.push({ requestId, sessionId, outcome: "waiting", discarded: false });
  };
  const sendThroughGap = (agent: Agent, text: string, step: number): void => {
    agent.sessionId ??= "session";
    check(agent);
    agent.sessionId = null;
    check(agent);
    const earlier = [...agent.sends];
    const nextSession = `session-${String(step)}`;
    addSend(agent, text, step, nextSession);
    check(agent);
    for (const send of earlier) send.discarded = true;
    agent.sessionId = nextSession;
    check(agent);
  };
  const refuse = (send: ModelSend | undefined): void => {
    if (send === undefined) return;
    store.receive({ type: "error", requestId: send.requestId, code: "internal", message: "refused" });
    if (send.outcome === "waiting") send.outcome = "refused";
  };
  /** The host names the picked sends in one record; a page can name them again, or after a refusal. */
  const deliver = (agent: Agent, picks: readonly number[]): void => {
    for (const pick of picks) {
      const send = pickSend(agent, pick);
      if (send === undefined) continue;
      store.receivePage({ nodeId: agent.scope.nodeId, sessionId: send.sessionId, items: [{
        kind: "you", itemId: "record", revision: 1, recordedAt: null, text: "", clip: { clipped: false }, abandoned: false, sends: [send.requestId],
      }] });
      if (send.outcome === "waiting") send.outcome = "received";
    }
  };
  for (const [step, action] of actions.entries()) {
    if (action.kind === "switch") {
      activeAgent = action.agent;
      mounted = true;
    } else if (action.kind === "visibility") {
      mounted = action.mounted;
    } else if (action.kind === "session") {
      agents[action.agent]!.sessionId ??= "session";
    } else if (action.kind === "fail") {
      refuse(pickSend(agents[action.agent]!, action.pick));
    } else if (action.kind === "rename") {
      agents[action.agent]!.scope.agentName = action.name;
    } else if (action.kind === "send") {
      addSend(agents[activeAgent]!, action.text, step, agents[activeAgent]!.sessionId ?? "session");
    } else if (action.kind === "sessionGap") {
      mounted = true;
      sendThroughGap(agents[activeAgent]!, action.text, step);
    } else {
      deliver(agents[action.agent]!, action.picks);
    }
    if (mounted) check(agents[activeAgent]!);
  }
  for (const agent of agents) check(agent);
});
void test("model comparison: failures, sends while unmounted, pre-session sends, switches, renames and repeated pages leave exactly the waiting echoes", () =>
  fc.assert(echoProperty, { numRuns: propertyRunCount }));
