import assert from "node:assert/strict";
import test from "node:test";

import { forgetStuckAgent } from "../src/app/pages/agentSend.ts";
import { ForgetStateStore, renderedForgetState } from "../src/features/forget/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const forgetTarget = {
  nodeId: "office-mac",
  agentId: "term_65c2ae3553e3fb4",
  occurrenceId: "occurrence-droid",
  paneId: "w1TT:p1",
  agentName: "cai1872-strand-droid",
} as const;

interface BridgeFixture {
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly sentPayloads: string[];
  readonly forgetStore: ForgetStateStore;
}

function createBridgeFixture(socketAccepts = true): BridgeFixture {
  const sentPayloads: string[] = [];
  const forgetStore = new ForgetStateStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return socketAccepts;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    forgetStore,
  );
  return { bridge, sentPayloads, forgetStore };
}

void test("the bridge sends agent.forget with terminal, pane, launch and raw name, with no lease fields", () => {
  const fixture = createBridgeFixture();

  assert.equal(fixture.bridge.sendForget(forgetTarget), true);

  const payload = JSON.parse(fixture.sentPayloads[0] ?? "null") as Record<string, unknown>;
  assert.equal(payload.type, "agent.forget");
  assert.equal(typeof payload.requestId, "string");
  assert.deepEqual(
    {
      nodeId: payload.nodeId,
      agentId: payload.agentId,
      occurrenceId: payload.occurrenceId,
      paneId: payload.paneId,
      agentName: payload.agentName,
    },
    forgetTarget,
  );
  assert.deepEqual(Object.keys(payload).sort(), ["agentId", "agentName", "nodeId", "occurrenceId", "paneId", "requestId", "type"]);
  assert.equal(renderedForgetState(fixture.forgetStore.get(forgetTarget.agentId), true).busy, true);
});

void test("an unnamed starting row sends its pane and occurrence without the display label", () => {
  const paneId = "w2:p1";
  const displayLabel = `unnamed agent (${paneId})`;
  const row = {
    id: "term-unnamed",
    name: displayLabel,
    agentName: null,
    occurrenceId: "occurrence-unnamed",
    paneId,
  };
  const sentTargets: unknown[] = [];

  forgetStuckAgent(row, "office-mac", true, {
    sendForget: (target) => {
      sentTargets.push(target);
      return true;
    },
  });

  assert.deepEqual(sentTargets, [{
    nodeId: "office-mac",
    agentId: row.id,
    occurrenceId: row.occurrenceId,
    paneId,
  }]);
});

void test("the sidecar's result settles the forget and shows its kind in words", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.sendForget(forgetTarget);
  const requestId = (JSON.parse(fixture.sentPayloads[0] ?? "null") as { requestId: string }).requestId;

  fixture.bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "agent.forget.result",
      requestId,
      nodeId: forgetTarget.nodeId,
      agentId: forgetTarget.agentId,
      occurrenceId: forgetTarget.occurrenceId,
      kind: "pane_closed",
    }),
  } as MessageEvent);

  assert.equal(renderedForgetState(fixture.forgetStore.get(forgetTarget.agentId), true).notice, "pane closed");
});
