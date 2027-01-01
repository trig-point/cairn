import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import { AGENT_SWITCH_REFUSALS, type UplinkActionName } from "@cairn/contract/fleet";
import { agentRestartsDisposition } from "../src/agent-restarts.ts";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { SerialDispatcher, type RouterHandlerContext } from "../src/router/router.ts";

const LISTED = { state: "listed", since: "2026-12-23T12:00:00.000Z", entries: [{ cairnAgentId: "agent-1", kind: "claude", reason: "folder gone", working: true }] };

const later = () => Date.now() + 60_000;
const operator = () => ({ inputOrigin: "operator", operatorAccess: { email: "operator", assertion: "now", expiresAt: later() } });

async function ask(message: { nodeId?: string; dismiss?: string; switchId?: string; switchStep?: "start" | "cancel"; next?: "from" | "to" },
  answer?: MachineAuthorityRegistry["dispatch"], caller: object = operator(), served: UplinkActionName[] = ["agent.restarts"]) {
  const dispatched: unknown[] = [];
  const dispatch = ((nodeId: string, _caller: unknown, action: UplinkActionName, payload: unknown) => {
    dispatched.push({ nodeId, action, payload });
    const settlement = nodeId === "answers" ? { outcome: "ok", result: LISTED } : { outcome: "unknown", cause: "deadline" };
    return { kind: "dispatched", settled: Promise.resolve({ settlement }) };
  }) as unknown as MachineAuthorityRegistry["dispatch"];
  const disposition = agentRestartsDisposition({
    authority: { dispatch: answer ?? dispatch },
    capabilitiesFor: (nodeId) => nodeId === "old" ? [] : served,
    isConnectedFor: (nodeId) => nodeId !== "away",
    members: () => ["answers", "silent", "old", "away"],
    callDeadlineMs: 1_000,
    diagnostics: (error) => { throw error; },
  });
  assert.equal(disposition.kind, "handler");
  const sent: ServerMessage[] = [];
  const replied = Promise.withResolvers<void>();
  if (disposition.kind === "handler") {
    await disposition.handle({ type: "agent.restarts.request", requestId: "ask-1", ...message },
      { ...caller, send: (reply: ServerMessage) => { sent.push(reply); replied.resolve(); } } as unknown as RouterHandlerContext);
  }
  await replied.promise;
  return { sent, dispatched };
}

void test("every machine of the fleet is answered for, and one that does not answer is named with its reason", async () => {
  const { sent } = await ask({});
  assert.deepEqual(sent, [{ type: "agent.restarts.result", requestId: "ask-1", machines: [
    { nodeId: "answers", ...LISTED },
    { nodeId: "silent", state: "no-answer", reason: "deadline" },
    { nodeId: "old", state: "no-answer", reason: "its Cairn does not list restarts" },
    { nodeId: "away", state: "no-answer", reason: "not connected" },
  ] }]);
});

void test("a machine that refuses is named with the refusal's code in words", async () => {
  for (const [outcome, reason] of [
    [{ kind: "refused", reason: "stale-daemon-generation" }, "stale daemon generation"],
    [{ kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "refused", reason: { code: "budget-expired" } } }) }, "budget expired"],
  ] as const) {
    const { sent } = await ask({ nodeId: "answers" }, (() => outcome) as unknown as MachineAuthorityRegistry["dispatch"]);
    assert.deepEqual(sent, [{ type: "agent.restarts.result", requestId: "ask-1",
      machines: [{ nodeId: "answers", state: "no-answer", reason }] }]);
  }
});

void test("a dismissal goes to the one named machine, and needs one the fleet knows", async () => {
  const one = await ask({ nodeId: "answers", dismiss: "agent-1" });
  assert.deepEqual(one.dispatched, [{ nodeId: "answers", action: "agent.restarts", payload: { dismiss: "agent-1" } }]);
  for (const [message, code] of [[{ dismiss: "agent-1" }, "validation-failed"], [{ nodeId: "stranger" }, "not-found"]] as const) {
    const refused = await ask(message);
    assert.deepEqual(refused.sent.map((reply) => reply.type === "error" ? reply.code : reply.type), [code]);
    assert.deepEqual(refused.dispatched, []);
  }
});

type Caller = Readonly<{ name: string; caller: () => object; allowed: boolean; endsWhileAsking?: true }>;

let laneCurrent = true;
const CALLERS: readonly Caller[] = [
  { name: "an operator", caller: operator, allowed: true },
  { name: "a lane with a current credential", caller: () => ({ laneNodeId: "answers", laneCredentialCurrent: () => true }), allowed: true },
  { name: "an automation", caller: () => ({ automationExpiresAt: later() }), allowed: true },
  { name: "a signed-in person who is not the operator", caller: () => ({ inputOrigin: "operator" }), allowed: false },
  { name: "a lane whose credential ends while the machines answer", caller: () => ({ laneNodeId: "answers", laneCredentialCurrent: () => laneCurrent }),
    allowed: false, endsWhileAsking: true },
];

for (const row of CALLERS) {
  void test(`who may read the restart list and dismiss: ${row.name}`, async () => {
    for (const message of [{}, { nodeId: "answers", dismiss: "agent-1" }, { nodeId: "stranger" }]) {
      laneCurrent = true;
      let asked = 0;
      const dispatch = (() => {
        asked += 1;
        if (row.endsWhileAsking === true) laneCurrent = false;
        return { kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "ok", result: LISTED } }) };
      }) as unknown as MachineAuthorityRegistry["dispatch"];
      const { sent } = await ask(message, dispatch, row.caller());
      const replies = sent.map((reply) => reply.type === "error" ? reply.code : reply.type);
      const known = message.nodeId !== "stranger";
      // An unknown machine asks nobody, so a right that ends during the asking has not ended.
      const holds = row.allowed || row.endsWhileAsking === true && !known;
      assert.deepEqual(replies, [holds ? known ? "agent.restarts.result" : "not-found" : "unauthorized"]);
      // A machine is asked only for a caller who could use it when the request arrived.
      assert.equal(asked > 0, known && (row.allowed || row.endsWhileAsking === true));
    }
  });
}

void test("a slow machine holds back nothing else on the socket, and a failed reply is kept", async () => {
  const machine = Promise.withResolvers<object>();
  const kept = Promise.withResolvers<unknown>();
  const disposition = agentRestartsDisposition({
    authority: { dispatch: (() => ({ kind: "dispatched", settled: machine.promise })) as unknown as MachineAuthorityRegistry["dispatch"] },
    capabilitiesFor: () => ["agent.restarts"], isConnectedFor: () => true, members: () => ["answers"],
    callDeadlineMs: 1_000, diagnostics: kept.resolve,
  });
  assert.equal(disposition.kind, "handler");
  if (disposition.kind !== "handler") return;
  const context = { ...operator(), send: () => { throw new Error("socket gone"); } } as unknown as RouterHandlerContext;
  const socket = new SerialDispatcher();
  void socket.dispatch(() => disposition.handle({ type: "agent.restarts.request", requestId: "ask-1" }, context));
  // The next message on the same socket runs while the machine still has not answered.
  await socket.dispatch(() => undefined);
  machine.resolve({ settlement: { outcome: "ok", result: LISTED } });
  assert.match(String(await kept.promise), /socket gone/u);
});

const SWITCH_ASKED = { nodeId: "answers", switchId: "switch-1" };
const WITH_SWITCH: UplinkActionName[] = ["agent.restarts", "agent.switch"];
const authority = (actions: unknown[], settlement: object): MachineAuthorityRegistry["dispatch"] =>
  ((_nodeId: string, _caller: unknown, action: UplinkActionName, payload: unknown) => {
    actions.push({ action, payload });
    return { kind: "dispatched", settled: Promise.resolve({ settlement: action === "agent.switch" ? settlement : { outcome: "ok", result: LISTED } }) };
  }) as unknown as MachineAuthorityRegistry["dispatch"];

void test("a switch step acts on that switch and answers the machine's list, with the machine's refusal", async () => {
  for (const [settlement, words] of [[{ outcome: "ok" }, {}],
    [{ outcome: "refused", reason: { code: "not-found" } }, { refused: "not found" }],
    ...[AGENT_SWITCH_REFUSALS.previousModelUnknown, AGENT_SWITCH_REFUSALS.anotherModelQueued].map(cause =>
      [{ outcome: "refused", reason: { code: "launch-precondition-failed", cause } }, { refused: cause }] as const),
  ] as const) {
    const actions: unknown[] = [];
    const { sent } = await ask({ ...SWITCH_ASKED, switchStep: "start" }, authority(actions, settlement), operator(), WITH_SWITCH);
    assert.deepEqual(actions, [{ action: "agent.switch", payload: { step: "start", switchId: "switch-1" } },
      { action: "agent.restarts", payload: {} }]);
    assert.deepEqual(sent, [{ type: "agent.restarts.result", requestId: "ask-1", machines: [{ nodeId: "answers", ...LISTED, ...words }] }]);
  }
});

void test("only the operator starts, a lane may cancel, and a half-named step is refused", async () => {
  const lane = { laneNodeId: "answers", laneCredentialCurrent: () => true };
  for (const [message, code] of [[{ ...SWITCH_ASKED, switchStep: "start" }, "operator-session-required"],
    [{ ...SWITCH_ASKED }, "validation-failed"], [{ switchId: "switch-1", switchStep: "cancel" }, "validation-failed"]] as const) {
    const actions: unknown[] = [];
    const { sent } = await ask(message, authority(actions, { outcome: "ok" }), lane, WITH_SWITCH);
    assert.equal(sent[0]?.type === "error" ? sent[0].code : sent[0]?.type, code, JSON.stringify(message));
    assert.deepEqual(actions, []);
  }
  const actions: unknown[] = [];
  await ask({ ...SWITCH_ASKED, switchStep: "cancel" }, authority(actions, { outcome: "ok" }), lane, WITH_SWITCH);
  assert.equal(actions.length, 2);
});

void test("Start from an automation session is refused, also with a signed-in operator's access", async () => {
  for (const caller of [{ automationExpiresAt: later() }, { ...operator(), inputOrigin: "automation", automationExpiresAt: later() }]) {
    const actions: unknown[] = [];
    const { sent } = await ask({ ...SWITCH_ASKED, switchStep: "start" }, authority(actions, { outcome: "ok" }), caller, WITH_SWITCH);
    assert.equal(sent[0]?.type === "error" ? sent[0].code : sent[0]?.type, "operator-session-required");
    assert.deepEqual(actions, []);
  }
});

void test("an unsigned caller is refused before checking the restart step", async () => {
  const actions: unknown[] = [];
  const { sent } = await ask({ ...SWITCH_ASKED, switchStep: "start" }, authority(actions, { outcome: "ok" }), {}, WITH_SWITCH);
  assert.deepEqual(sent, [{ type: "error", requestId: "ask-1", code: "unauthorized", message: "Operator sign-in required" }]);
  assert.deepEqual(actions, []);
});

void test("an operator-origin caller who is not a live operator is refused Start", async () => {
  const actions: unknown[] = [];
  const caller = { inputOrigin: "operator", automationExpiresAt: later() };
  const { sent } = await ask({ ...SWITCH_ASKED, switchStep: "start" }, authority(actions, { outcome: "ok" }), caller, WITH_SWITCH);
  assert.equal(sent[0]?.type === "error" ? sent[0].code : sent[0]?.type, "operator-session-required");
  assert.deepEqual(actions, []);
});

void test("an unknown step is not a refusal, and neither is lost with the list", async () => {
  for (const [settlement, step] of [[{ outcome: "unknown", cause: "deadline" }, { unconfirmed: true }],
    [{ outcome: "refused", reason: { code: "not-found" } }, { refused: "not found" }],
    ...[AGENT_SWITCH_REFUSALS.previousModelUnknown, AGENT_SWITCH_REFUSALS.anotherModelQueued].map(cause =>
      [{ outcome: "refused", reason: { code: "launch-precondition-failed", cause } }, { refused: cause }] as const),
  ] as const) {
    const dispatch = ((_nodeId: string, _caller: unknown, action: UplinkActionName) => ({ kind: "dispatched",
      settled: Promise.resolve({ settlement: action === "agent.switch" ? settlement : { outcome: "unknown", cause: "deadline" } }),
    })) as unknown as MachineAuthorityRegistry["dispatch"];
    const { sent } = await ask({ ...SWITCH_ASKED, switchStep: "cancel" }, dispatch, operator(), WITH_SWITCH);
    assert.deepEqual(sent, [{ type: "agent.restarts.result", requestId: "ask-1",
      machines: [{ nodeId: "answers", state: "no-answer", reason: "deadline", ...step }] }]);
  }
});

void test("only a start forwards the saved model selection to the connector", async () => {
  const request = { nodeId: "answers", switchId: "switch-1", next: "from" } as const;
  const { dispatched } = await ask({ ...request, switchStep: "start" }, undefined, operator(), ["agent.switch", "agent.restarts"]);
  assert.deepEqual(dispatched[0], { nodeId: "answers", action: "agent.switch", payload: { step: "start", switchId: "switch-1", next: "from" } });
  const rejected = await ask({ ...request, switchStep: "cancel" });
  assert.equal(rejected.sent[0]?.type, "error");
  assert.deepEqual(rejected.dispatched, []);
});
