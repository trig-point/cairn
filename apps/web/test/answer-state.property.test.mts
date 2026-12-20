import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { AnswerStateStore, type AnswerStatus } from "../src/features/answer/state.ts";

const propertyRunCount = 250;
const targetRequestId = "answer-property";

type GeneratedOperation =
  | {
      readonly kind: "accepted";
      readonly requestId: string;
      readonly agentId: string;
      readonly questionId: string;
      readonly outcome: "written" | "partial-delivery";
    }
  | {
      readonly kind: "error";
      readonly requestId: string;
      readonly code: "question-stale" | "answer-conflict" | "internal";
    }
  | { readonly kind: "connection-lost" };

const requestIds = [targetRequestId, "foreign-request"] as const;
const agentIds = ["agent-a", "foreign-agent"] as const;
const questionIds = ["question-a", "foreign-question"] as const;

const operationArbitrary: fc.Arbitrary<GeneratedOperation> = fc.oneof(
  fc.record({
    kind: fc.constant("accepted" as const),
    requestId: fc.constantFrom(...requestIds),
    agentId: fc.constantFrom(...agentIds),
    questionId: fc.constantFrom(...questionIds),
    outcome: fc.constantFrom("written" as const, "partial-delivery" as const),
  }),
  fc.record({
    kind: fc.constant("error" as const),
    requestId: fc.constantFrom(...requestIds),
    code: fc.constantFrom(
      "question-stale" as const,
      "answer-conflict" as const,
      "internal" as const,
    ),
  }),
  fc.constant({ kind: "connection-lost" as const }),
);

function terminalStatus(status: AnswerStatus): boolean {
  return status !== "sent";
}

function applyOperation(store: AnswerStateStore, operation: GeneratedOperation): void {
  if (operation.kind === "connection-lost") {
    store.markConnectionLost();
    return;
  }

  if (operation.kind === "accepted") {
    store.receive({
      type: "question.answer.accepted",
      requestId: operation.requestId,
      agentId: operation.agentId,
      questionId: operation.questionId,
      outcome: operation.outcome,
    });
    return;
  }

  store.receive({
    type: "error",
    requestId: operation.requestId,
    code: operation.code,
    message: "property error",
  });
}

void test("property: an answer trace has at most one terminal state and accepts only its frame", () => {
  const details = fc.check(
    fc.property(
      fc.array(operationArbitrary, { maxLength: 50 }),
      fc.oneof(
        fc.record({
          kind: fc.constant("accepted" as const),
          requestId: fc.constant(targetRequestId),
          agentId: fc.constant("agent-a" as const),
          questionId: fc.constant("question-a" as const),
          outcome: fc.constantFrom("written" as const, "partial-delivery" as const),
        }),
        fc.record({
          kind: fc.constant("error" as const),
          requestId: fc.constant(targetRequestId),
          code: fc.constantFrom(
            "question-stale" as const,
            "answer-conflict" as const,
            "internal" as const,
          ),
        }),
      ),
      (prefixOperations, terminalOperation) => {
        const store = new AnswerStateStore();
        store.begin({
          requestId: targetRequestId,
          nodeId: "machine-a",
          sessionId: "session-a",
          agentId: "agent-a",
          questionId: "question-a",
          answer: "Production",
        });
        let terminalTransitions = 0;
        let targetAcceptedFrames = 0;

        for (const operation of [...prefixOperations, terminalOperation]) {
          const previousRecord = store.get(targetRequestId);
          if (operation.kind === "accepted"
            && operation.requestId === targetRequestId
            && operation.agentId === "agent-a"
            && operation.questionId === "question-a") {
            targetAcceptedFrames += 1;
          }
          applyOperation(store, operation);
          const currentRecord = store.get(targetRequestId);
          assert.ok(currentRecord);
          if (previousRecord?.status === "sent"
            && operation.kind === "accepted"
            && operation.requestId === targetRequestId
            && operation.agentId === "agent-a"
            && operation.questionId === "question-a") {
            assert.equal(
              currentRecord.status,
              operation.outcome === "written" ? "accepted" : "partial",
            );
          }
          if (previousRecord !== undefined
            && !terminalStatus(previousRecord.status)
            && terminalStatus(currentRecord.status)) {
            terminalTransitions += 1;
          }
          if (previousRecord !== undefined && terminalStatus(previousRecord.status)) {
            assert.deepEqual(currentRecord, previousRecord);
          }
          if (currentRecord.status === "accepted" || currentRecord.status === "partial") {
            assert.ok(targetAcceptedFrames > 0);
          }
        }

        const finalRecord = store.get(targetRequestId);
        assert.ok(finalRecord);
        assert.equal(terminalStatus(finalRecord.status), true);
        assert.equal(terminalTransitions, 1);
      },
    ),
    { numRuns: propertyRunCount, seed: 20_260_913 },
  );

  assert.equal(details.failed, false, String(details.errorInstance));
  assert.equal(details.numRuns, propertyRunCount);
  console.log(`answer trace property generated cases=${details.numRuns}`);
});
