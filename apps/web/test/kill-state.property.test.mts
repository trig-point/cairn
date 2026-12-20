import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";
import type { ServerMessage } from "@cairn/contract";

import {
  holdsConfirmation,
  KillStateStore,
  renderedKillState,
  type KillTarget,
} from "../src/features/kill/state.ts";

const propertyRunCount = 300;
const target: KillTarget = {
  nodeId: "orbit",
  sessionId: "session-invoice-retry",
  agentId: "invoice-retry",
  occurrenceId: "occurrence-7",
  paneId: "pane-invoice-retry",
};
const ownRequestId = "kill-own";
const foreignRequestId = "kill-foreign";
const foreignOccurrenceId = "occurrence-foreign";

/** "current" names the latest confirmation this trace opened; "stale" names an id it does not hold. */
type ConfirmationRef = "current" | "stale";

type Operation =
  | { readonly kind: "confirm" }
  | { readonly kind: "press"; readonly confirmation: ConfirmationRef }
  | { readonly kind: "cancel"; readonly confirmation: ConfirmationRef }
  | { readonly kind: "send"; readonly requestId: string; readonly confirmation: ConfirmationRef }
  | { readonly kind: "ack"; readonly requestId: string }
  | { readonly kind: "stalled"; readonly requestId: string }
  | { readonly kind: "error"; readonly requestId: string }
  | { readonly kind: "gone"; readonly occurrenceId: string }
  | { readonly kind: "connection-lost" };

const requestIds = [ownRequestId, foreignRequestId] as const;
const confirmationRefs = ["current", "stale"] as const;
const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  fc.constant({ kind: "confirm" as const }),
  fc.record({ kind: fc.constant("press" as const), confirmation: fc.constantFrom(...confirmationRefs) }),
  fc.record({ kind: fc.constant("cancel" as const), confirmation: fc.constantFrom(...confirmationRefs) }),
  fc.record({
    kind: fc.constant("send" as const),
    requestId: fc.constantFrom(...requestIds),
    confirmation: fc.constantFrom(...confirmationRefs),
  }),
  fc.record({ kind: fc.constant("ack" as const), requestId: fc.constantFrom(...requestIds) }),
  fc.record({ kind: fc.constant("stalled" as const), requestId: fc.constantFrom(...requestIds) }),
  fc.record({ kind: fc.constant("error" as const), requestId: fc.constantFrom(...requestIds) }),
  fc.record({
    kind: fc.constant("gone" as const),
    occurrenceId: fc.constantFrom(target.occurrenceId, foreignOccurrenceId),
  }),
  fc.constant({ kind: "connection-lost" as const }),
);
const traceArbitrary = fc.array(
  fc.record({ operation: operationArbitrary, feedIsLive: fc.boolean() }),
  { minLength: 1, maxLength: 12 },
);

function killMessage(operation: Operation): ServerMessage | null {
  const identity = {
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    sessionId: target.sessionId,
    paneId: target.paneId,
  };
  switch (operation.kind) {
    case "ack":
      return { type: "agent.kill.ack", requestId: operation.requestId, ...identity, daemonResult: "accepted" };
    case "stalled":
      return {
        type: "agent.kill.stalled",
        requestId: operation.requestId,
        ...identity,
        waitedMs: 30_000,
        evidence: "departure-timeout",
      };
    case "error":
      return {
        type: "error",
        requestId: operation.requestId,
        code: "no-lease",
        message: "the session lease is held elsewhere",
      };
    case "gone":
      return {
        type: "agent.gone",
        nodeId: target.nodeId,
        agentId: target.agentId,
        sessionId: target.sessionId,
        paneId: target.paneId,
        occurrenceId: operation.occurrenceId,
        reason: "pane-closed",
      };
    default:
      return null;
  }
}

/** The id a trace was last handed, so operations can name the current confirmation or a stale one. */
interface TraceIds {
  current: string | null;
}

function confirmationIdFor(ids: TraceIds, confirmation: ConfirmationRef): string {
  return confirmation === "current" ? ids.current ?? "never-opened" : "confirmation-stale";
}

/** Returns whether the store accepted the operation; refused duplicates return false. */
function applyOperation(store: KillStateStore, operation: Operation, ids: TraceIds): boolean {
  if (operation.kind === "confirm") {
    const confirmationId = store.beginConfirm(target);
    if (confirmationId !== null) {
      ids.current = confirmationId;
    }
    return confirmationId !== null;
  }
  if (operation.kind === "press") {
    return store.confirm(target.occurrenceId, confirmationIdFor(ids, operation.confirmation));
  }
  if (operation.kind === "cancel") {
    return store.cancel(target.occurrenceId, confirmationIdFor(ids, operation.confirmation));
  }
  if (operation.kind === "send") {
    return store.beginKill({
      ...target,
      requestId: operation.requestId,
      confirmationId: confirmationIdFor(ids, operation.confirmation),
    });
  }
  if (operation.kind === "connection-lost") {
    store.markConnectionLost();
    return true;
  }
  const message = killMessage(operation);
  return message === null ? false : store.receive(message);
}

void test("departed is never rendered without a departure for that occurrence in the trace", () => {
  fc.assert(
    fc.property(traceArbitrary, (steps) => {
      const store = new KillStateStore({ now: () => "2026-09-09T12:00:00.000Z" });
      const ids: TraceIds = { current: null };
      let sawDepartureForOccurrence = false;
      for (const step of steps) {
        applyOperation(store, step.operation, ids);
        if (step.operation.kind === "gone" && step.operation.occurrenceId === target.occurrenceId) {
          sawDepartureForOccurrence = true;
        }
        const rendered = renderedKillState(store.get(target.occurrenceId), step.feedIsLive);
        if (rendered === "departed") {
          assert.equal(sawDepartureForOccurrence, true);
        }
      }
    }),
    { numRuns: propertyRunCount },
  );
});

void test("a retry after a stalled report always replaces it with a confirmation", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("departure-timeout" as const, "post-reset-occupant" as const),
      fc.boolean(),
      (evidence, feedIsLive) => {
        const store = new KillStateStore({ now: () => "2026-09-09T12:00:00.000Z" });
        const firstId = store.beginConfirm(target) ?? "";
        store.confirm(target.occurrenceId, firstId);
        store.beginKill({ ...target, requestId: ownRequestId, confirmationId: firstId });
        store.receive({
          type: "agent.kill.stalled",
          requestId: ownRequestId,
          nodeId: target.nodeId,
          agentId: target.agentId,
          occurrenceId: target.occurrenceId,
          sessionId: target.sessionId,
          paneId: target.paneId,
          waitedMs: 30_000,
          evidence,
        });
        assert.equal(renderedKillState(store.get(target.occurrenceId), true), "did-not-take");

        const retryId = store.beginConfirm(target) ?? "";
        assert.notEqual(retryId, "");
        // Confirmation is operator state, so unlike did-not-take it does not
        // depend on a live feed.
        assert.equal(renderedKillState(store.get(target.occurrenceId), feedIsLive), "confirming");
        assert.equal(holdsConfirmation(store.get(target.occurrenceId), retryId), true);
        assert.equal(store.get(target.occurrenceId)?.stalledEvidence, evidence);
      },
    ),
    { numRuns: propertyRunCount },
  );
});

void test("no kill is recorded unless the operator pressed confirm on that same confirmation", () => {
  fc.assert(
    fc.property(traceArbitrary, (steps) => {
      const store = new KillStateStore({ now: () => "2026-09-09T12:00:00.000Z" });
      const ids: TraceIds = { current: null };
      const pressedIds = new Set<string>();
      for (const step of steps) {
        const accepted = applyOperation(store, step.operation, ids);
        if (step.operation.kind === "press" && accepted) {
          pressedIds.add(confirmationIdFor(ids, step.operation.confirmation));
        }
        if (step.operation.kind === "send" && accepted) {
          assert.equal(pressedIds.has(confirmationIdFor(ids, step.operation.confirmation)), true);
        }
      }
    }),
    { numRuns: propertyRunCount },
  );
});
