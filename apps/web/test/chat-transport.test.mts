import assert from "node:assert/strict";
import test from "node:test";

import type { ServerMessage } from "@cairn/contract";

import { ChatTranscriptStore, type TranscriptReadOutcome } from "../src/features/chat/transport.ts";
import { PaneRecentStore } from "../src/features/recent-history/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

interface BridgeFixture {
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly sentPayloads: string[];
  readonly paneRecentStore: PaneRecentStore;
  readonly chatTranscriptStore: ChatTranscriptStore;
  deliver(message: ServerMessage): void;
  loseConnection(): void;
}

function createBridgeFixture(socket: "accepts" | "not-ready" = "accepts"): BridgeFixture {
  const sentPayloads: string[] = [];
  const paneRecentStore = new PaneRecentStore();
  const chatTranscriptStore = new ChatTranscriptStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return socket === "accepts";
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
    undefined,
    undefined,
    paneRecentStore,
    chatTranscriptStore,
  );
  return {
    bridge,
    sentPayloads,
    paneRecentStore,
    chatTranscriptStore,
    deliver: (message) => {
      bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify(message) }));
    },
    loseConnection: () => {
      bridge.callbacks.onClose({} as CloseEvent);
    },
  };
}

function requestIdOf(payload: string | undefined): string {
  const message = JSON.parse(payload ?? "null") as { requestId?: unknown };
  assert.equal(typeof message.requestId, "string");
  return message.requestId as string;
}

const transcriptRequest = {
  nodeId: "orbit",
  sessionId: "session-a",
  vendor: "claude" as const,
  direction: "after" as const,
  cursor: "after-9",
  limit: 50,
};

void test("a transcript refusal settles the read with its code and reason", () => {
  const fixture = createBridgeFixture();
  const outcomes: TranscriptReadOutcome[] = [];
  fixture.bridge.readTranscript(transcriptRequest, (outcome) => outcomes.push(outcome));
  fixture.deliver({
    type: "error",
    requestId: requestIdOf(fixture.sentPayloads[0]),
    code: "transcript-refused",
    transcriptRefusal: "reader-unavailable",
    message: "the transcript reader is unavailable",
  });
  assert.deepEqual(outcomes, [{
    kind: "refused",
    code: "transcript-refused",
    transcriptRefusal: "reader-unavailable",
    message: "the transcript reader is unavailable",
  }]);
});

void test("a lost connection settles a pending transcript read as unanswered, and a closed socket as not sent", () => {
  const fixture = createBridgeFixture();
  const outcomes: TranscriptReadOutcome[] = [];
  fixture.bridge.readTranscript(transcriptRequest, (outcome) => outcomes.push(outcome));
  fixture.loseConnection();
  assert.equal(outcomes[0]?.kind, "no-answer");

  const closed = createBridgeFixture("not-ready");
  const closedOutcomes: TranscriptReadOutcome[] = [];
  closed.bridge.readTranscript(transcriptRequest, (outcome) => closedOutcomes.push(outcome));
  assert.deepEqual(closedOutcomes, [{ kind: "not-sent", reason: "the socket was not ready" }]);
});
