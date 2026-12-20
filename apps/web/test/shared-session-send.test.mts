import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL_VERSION_MIN } from "@cairn/contract";

import { sendInputForAgent, sendKeysForAgent, sendPromptForAgent } from "../src/app/pages/agentSend.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";
import { LeaseStateStore } from "../src/features/lease/state.ts";
import type { SendTransportContextValue } from "../src/features/send/hooks/useSendState.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const SHARED_SESSION_ID = "session-shared";
const sessionLease = { nodeId: "machine-a", sessionId: SHARED_SESSION_ID } as const;

/** The two rows the rail shows after `claude --resume` in a second pane: one session, two occurrences. */
const firstPane = { machine: "machine-a", sessionId: SHARED_SESSION_ID, occurrenceId: "occurrence-first" } as const;
const secondPane = { machine: "machine-a", sessionId: SHARED_SESSION_ID, occurrenceId: "occurrence-second" } as const;

type SharedSendFixture = Readonly<{
  transport: SendTransportContextValue;
  leaseStore: LeaseStateStore;
  sentPayloads: Record<string, unknown>[];
  deliver: (message: Record<string, unknown>) => void;
}>;

function sharedSendFixture(sidecarProtocolVersion = PROTOCOL_VERSION_MIN): SharedSendFixture {
  const sentPayloads: Record<string, unknown>[] = [];
  const leaseStore = new LeaseStateStore();
  const sendStore = new SendStateStore({ now: () => "2026-10-06T12:00:00.000Z" });
  const keyboardStore = new KeyboardStateStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(JSON.parse(payload) as Record<string, unknown>);
          return true;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    leaseStore,
    undefined,
    undefined,
    undefined,
    sendStore,
    undefined,
    undefined,
    undefined,
    keyboardStore,
  );
  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  const hello = sentPayloads.at(-1) as { type: string; requestId: string };
  assert.equal(hello.type, "hello");
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "hello.ack",
      requestId: hello.requestId,
      protocolVersion: sidecarProtocolVersion,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: sidecarProtocolVersion },
      capabilities: [],
      ownerId: "operator",
      nodeId: "machine-a",
    }),
  } as MessageEvent);
  leaseStore.beginClaim(sessionLease, "claim-request");
  leaseStore.receive({
    type: "lease.granted",
    nodeId: sessionLease.nodeId,
    requestId: "claim-request",
    sessionId: sessionLease.sessionId,
    ownerId: "operator",
    epoch: 4,
    expiresAt: "2026-10-06T12:05:00.000Z",
  });
  sentPayloads.length = 0;
  return {
    transport: {
      store: sendStore,
      keyboardStore,
      sendInput: bridge.sendInput,
      sendKeys: bridge.sendKeys,
      sendPrompt: bridge.sendPrompt,
    },
    leaseStore,
    sentPayloads,
    deliver: (message) => bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent),
  };
}

for (const row of [firstPane, secondPane]) {
  void test(`a prompt, typed text and keys from ${row.occurrenceId}'s page name that occurrence`, () => {
    const fixture = sharedSendFixture();
    const lease = fixture.leaseStore.get(sessionLease);

    assert.equal(sendPromptForAgent(row, "live", lease, fixture.transport, "hello"), true);
    assert.equal(sendInputForAgent(row, "live", lease, fixture.transport, "typed"), true);
    assert.equal(sendKeysForAgent(row, "live", lease, fixture.transport, "\u001b"), true);

    assert.deepEqual(
      fixture.sentPayloads.map((payload) => [payload.type, payload.sessionId, payload.occurrenceId]),
      [
        ["session.prompt", SHARED_SESSION_ID, row.occurrenceId],
        ["session.input", SHARED_SESSION_ID, row.occurrenceId],
        ["session.keys", SHARED_SESSION_ID, row.occurrenceId],
      ],
    );
  });
}
