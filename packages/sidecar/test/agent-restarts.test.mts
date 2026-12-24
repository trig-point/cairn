import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { agentRestartsDisposition } from "../src/agent-restarts.ts";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";

const LISTED = { state: "listed", since: "2026-12-23T12:00:00.000Z", entries: [{ cairnAgentId: "agent-1", kind: "claude", reason: "folder gone", working: true }] };

async function ask(message: { nodeId?: string; dismiss?: string }, answer?: MachineAuthorityRegistry["dispatch"]) {
  const dispatched: unknown[] = [];
  const dispatch = ((nodeId: string, _caller: unknown, action: UplinkActionName, payload: unknown) => {
    dispatched.push({ nodeId, action, payload });
    const settlement = nodeId === "answers" ? { outcome: "ok", result: LISTED } : { outcome: "unknown", cause: "deadline" };
    return { kind: "dispatched", settled: Promise.resolve({ settlement }) };
  }) as unknown as MachineAuthorityRegistry["dispatch"];
  const disposition = agentRestartsDisposition({
    authority: { dispatch: answer ?? dispatch },
    capabilitiesFor: (nodeId) => nodeId === "old" ? [] : ["agent.restarts"],
    isConnectedFor: (nodeId) => nodeId !== "away",
    members: () => ["answers", "silent", "old", "away"],
    callDeadlineMs: 1_000,
  });
  assert.equal(disposition.kind, "handler");
  const sent: ServerMessage[] = [];
  if (disposition.kind === "handler") {
    await disposition.handle({ type: "agent.restarts.request", requestId: "ask-1", ...message },
      { send: (reply: ServerMessage) => sent.push(reply) } as unknown as RouterHandlerContext);
  }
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
