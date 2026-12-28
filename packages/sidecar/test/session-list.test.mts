import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionsListMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { SessionListReader } from "../src/session-list/index.ts";

const NODE_ID = "node-remote";
const REQUEST: AgentSessionsListMessage = {
  type: "agent.sessions.list",
  requestId: "list-1",
  nodeId: NODE_ID,
  kind: "codex",
  workingDirectory: "/srv/work/project",
};
const RESULT = {
  entries: [{ sessionId: "thread-1", title: "Review", lastActiveAt: "2026-10-06T05:35:37.000Z" }],
  olderCount: 2,
  complete: false,
  unreadable: 1,
};

type Dispatch = MachineAuthorityRegistry["dispatch"];

type SettlementShape =
  | Readonly<{ outcome: "ok"; result: typeof RESULT }>
  | Readonly<{ outcome: "refused"; reason: unknown }>;

function authoritySettling(settlement: SettlementShape) {
  const dispatched: Array<Readonly<{ action: UplinkActionName; payload: unknown; mutation: boolean }>> = [];
  const dispatch = ((nodeId: string, _caller: unknown, action: UplinkActionName, payload: unknown, options: { mutation: boolean }) => {
    assert.equal(nodeId, NODE_ID);
    dispatched.push({ action, payload, mutation: options.mutation });
    return {
      kind: "dispatched",
      settled: Promise.resolve({
        settlement: { requestId: "wire-1", action, cause: "reply", ...settlement },
        provenance: "not-applicable",
      }),
    };
  }) as unknown as Dispatch;
  return { authority: { dispatch }, dispatched };
}

function readerWith(
  authority: Pick<MachineAuthorityRegistry, "dispatch">,
  capabilities: readonly UplinkActionName[] = ["agent.sessions.list"],
  connected = true,
): SessionListReader {
  return new SessionListReader({
    authority,
    capabilitiesFor: () => capabilities,
    isConnectedFor: () => connected,
    callDeadlineMs: 10_000,
    geminiDeadlineMs: 30_000,
  });
}

void test("a list is sent to the chosen machine as a read and answered with its list fields", async () => {
  const { authority, dispatched } = authoritySettling({ outcome: "ok", result: RESULT });
  const response = await readerWith(authority).list(REQUEST);
  assert.deepEqual(response, {
    type: "agent.sessions.listed",
    requestId: "list-1",
    nodeId: NODE_ID,
    kind: "codex",
    workingDirectory: "/srv/work/project",
    ...RESULT,
  });
  assert.deepEqual(dispatched, [{
    action: "agent.sessions.list",
    payload: { kind: "codex", workingDirectory: "/srv/work/project" },
    mutation: false,
  }]);
});

void test("a Gemini list gets the longer limit and names Gemini when it cannot be read", async () => {
  const left: number[] = [];
  let now = 0;
  const dispatch = ((_nodeId: string, _caller: unknown, action: UplinkActionName, _payload: unknown, options: { deadline: { remainingMs: () => number } }) => {
    // Stands for agy's usual seconds on a slow machine.
    now += 8_000;
    left.push(options.deadline.remainingMs());
    return { kind: "dispatched", settled: Promise.resolve({ provenance: "not-applicable",
      settlement: { requestId: "wire-1", action, cause: "reply", outcome: "refused", reason: { code: "reader-unavailable" } } }) };
  }) as unknown as Dispatch;
  const reader = new SessionListReader({ authority: { dispatch }, capabilitiesFor: () => ["agent.sessions.list"], isConnectedFor: () => true,
    callDeadlineMs: 10_000, geminiDeadlineMs: 30_000, clock: () => now });
  const gemini = await reader.list({ ...REQUEST, kind: "gemini" });
  await reader.list(REQUEST);
  assert.deepEqual(left, [22_000, 2_000]);
  assert.equal(gemini.type === "error" ? gemini.message : "", "Gemini conversations could not be read on this machine");
});

void test("an older connector that does not advertise the list is refused by capability before anything is sent", async () => {
  const { authority, dispatched } = authoritySettling({ outcome: "ok", result: RESULT });
  const response = await readerWith(authority, ["directory.list", "agent.start"]).list(REQUEST);
  assert.deepEqual(response, {
    type: "error",
    requestId: "list-1",
    code: "not-implemented",
    message: "Update Cairn on this machine to see past conversations",
  });
  assert.equal(dispatched.length, 0);
});
