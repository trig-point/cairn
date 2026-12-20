import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

import type { ServerMessage } from "@cairn/contract";
import {
  CorpusListingTransportCoordinator,
  type CorpusListingTransportIntent,
} from "../src/features/corpus/listing-transport.ts";

type SentRequest = Readonly<{
  type: "corpus.list" | "corpus.prefixes";
  requestId: string;
  prefix?: string;
}>;

type TransportCommand =
  | Readonly<{ kind: "root" }>
  | Readonly<{ kind: "child"; requestKind: "documents" | "prefixes"; prefix: string }>
  | Readonly<{ kind: "reply"; selector: number }>
  | Readonly<{ kind: "wrong-reply"; selector: number }>
  | Readonly<{ kind: "error"; selector: number }>
  | Readonly<{ kind: "cancel" }>
  | Readonly<{ kind: "host-change" }>
  | Readonly<{ kind: "close-reopen" }>
  | Readonly<{ kind: "send-mode"; mode: "accept" | "false" | "throw" }>
  | Readonly<{ kind: "cancel-during-register" }>;

const transportCommandArbitrary: fc.Arbitrary<TransportCommand> = fc.oneof(
  fc.record({ kind: fc.constant("root" as const) }),
  fc.record({
    kind: fc.constant("child" as const),
    requestKind: fc.constantFrom("documents" as const, "prefixes" as const),
    prefix: fc.stringMatching(/^[a-z]{1,5}$/u),
  }),
  fc.record({ kind: fc.constant("reply" as const), selector: fc.nat() }),
  fc.record({ kind: fc.constant("wrong-reply" as const), selector: fc.nat() }),
  fc.record({ kind: fc.constant("error" as const), selector: fc.nat() }),
  fc.record({ kind: fc.constant("cancel" as const) }),
  fc.record({ kind: fc.constant("host-change" as const) }),
  fc.record({ kind: fc.constant("close-reopen" as const) }),
  fc.record({
    kind: fc.constant("send-mode" as const),
    mode: fc.constantFrom("accept" as const, "false" as const, "throw" as const),
  }),
  fc.record({ kind: fc.constant("cancel-during-register" as const) }),
);

function correlatedReply(request: SentRequest): ServerMessage {
  if (request.type === "corpus.prefixes") {
    return {
      type: "corpus.prefixListing",
      requestId: request.requestId,
      prefix: request.prefix ?? "",
      nextCursor: null,
      directDocumentCount: 0,
      prefixes: [],
      truncated: false,
      countsComplete: true,
      source: "host-folder",
      readAt: "2026-11-12T16:00:00.000Z",
    };
  }
  return {
    type: "corpus.listing",
    requestId: request.requestId,
    prefix: request.prefix ?? "",
    nextCursor: null,
    documents: [],
    truncated: false,
    source: "host-folder",
    readAt: "2026-11-12T16:00:00.000Z",
  };
}



function settleSelectedRequest(
  coordinator: CorpusListingTransportCoordinator,
  accepted: Map<string, SentRequest>,
  command: Extract<TransportCommand, { kind: "reply" | "wrong-reply" | "error" }>,
): void {
  const requests = [...accepted.values()];
  const request = requests[command.selector % Math.max(1, requests.length)];
  if (request === undefined) return;
  if (command.kind === "error") {
    assert.equal(coordinator.receive({
      type: "error",
      requestId: request.requestId,
      code: "corpus-unavailable",
      message: "property error",
    }), true);
    accepted.delete(request.requestId);
    return;
  }
  if (command.kind === "wrong-reply") {
    const wrongReply = request.type === "corpus.list"
      ? { ...correlatedReply({ ...request, type: "corpus.prefixes", prefix: "wrong" }), requestId: request.requestId }
      : { ...correlatedReply({ ...request, type: "corpus.list" }), requestId: request.requestId };
    assert.equal(coordinator.receive(wrongReply as ServerMessage), false);
    return;
  }
  assert.equal(coordinator.receive(correlatedReply(request)), true);
  assert.equal(coordinator.receive(correlatedReply(request)), false);
  accepted.delete(request.requestId);
}

void test("property: accepted listing sends equal correlated unsettled operations", () => {
  fc.assert(fc.property(
    fc.array(transportCommandArbitrary, { minLength: 1, maxLength: 120 }),
    (commands) => {
      const accepted = new Map<string, SentRequest>();
      const failures: string[] = [];
      let sendMode: "accept" | "false" | "throw" = "accept";
      let currentGeneration = "generation-0";
      let requestSequence = 0;
      let cancelDuringRegistration = false;
      const coordinator = new CorpusListingTransportCoordinator((payload) => {
        const request = JSON.parse(payload) as SentRequest;
        if (sendMode === "false") return false;
        if (sendMode === "throw") throw new Error("property send failure");
        accepted.set(request.requestId, request);
        return true;
      });

      const createIntent = (
        requestKind: "documents" | "prefixes",
        prefix: string,
        generationId: string,
        prepare?: () => void,
      ): CorpusListingTransportIntent => {
        requestSequence += 1;
        const requestId = `property-${String(requestSequence)}`;
        const message = requestKind === "documents"
          ? { type: "corpus.list" as const, requestId, nodeId: "node-a", ...(prefix === "" ? {} : { prefix }) }
          : { type: "corpus.prefixes" as const, requestId, nodeId: "node-a", ...(prefix === "" ? {} : { prefix }) };
        return {
          requestId,
          generationId,
          kind: requestKind,
          prefix,
          payload: JSON.stringify(message),
          ...(prepare === undefined ? {} : { prepare }),
          register: () => {
            if (cancelDuringRegistration) {
              cancelDuringRegistration = false;
              currentGeneration = `cancelled-${String(requestSequence)}`;
              coordinator.cancelUnsent();
            }
            return true;
          },
          isCurrent: () => currentGeneration === generationId,
          markSendFailed: (reason) => failures.push(reason),
        };
      };

      for (const command of commands) {
        if (command.kind === "root") {
          const generationId = `generation-${String(requestSequence + 1)}`;
          const intent = createIntent("documents", "", generationId, () => {
            currentGeneration = generationId;
          });
          coordinator.replaceRoot(intent);
        } else if (command.kind === "child") {
          coordinator.enqueue(createIntent(command.requestKind, command.prefix, currentGeneration));
        } else if (command.kind === "reply" || command.kind === "wrong-reply" || command.kind === "error") {
          settleSelectedRequest(coordinator, accepted, command);
        } else if (command.kind === "cancel" || command.kind === "host-change") {
          currentGeneration = `${command.kind}-${String(requestSequence)}`;
          coordinator.cancelUnsent();
        } else if (command.kind === "close-reopen") {
          coordinator.closeEpoch();
          accepted.clear();
          currentGeneration = `reconnected-${String(requestSequence)}`;
          coordinator.openEpoch();
        } else if (command.kind === "send-mode") {
          sendMode = command.mode;
        } else {
          cancelDuringRegistration = true;
        }
        assert.equal(coordinator.outstandingCount, accepted.size);
        assert.ok(accepted.size <= 4);
      }
      assert.ok(failures.every((reason) => reason === "socket was not ready" || reason === "socket send failed"));
    },
  ), { numRuns: 200 });
});
