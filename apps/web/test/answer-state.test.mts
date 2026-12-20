import assert from "node:assert/strict";
import test from "node:test";

import type {
  ErrorMessage,
  QuestionAnswerAcceptedMessage,
  ServerMessage,
} from "@cairn/contract";

import { AnswerStateStore } from "../src/features/answer/state.ts";

const answerInput = {
  requestId: "answer-request",
  nodeId: "machine-a",
  sessionId: "session-a",
  agentId: "agent-a",
  questionId: "question-a",
  answer: "Production",
} as const;

function acceptedMessage(
  overrides: Partial<QuestionAnswerAcceptedMessage> = {},
): QuestionAnswerAcceptedMessage {
  return {
    type: "question.answer.accepted",
    requestId: answerInput.requestId,
    agentId: answerInput.agentId,
    questionId: answerInput.questionId,
    outcome: "written",
    ...overrides,
  };
}

function errorMessage(
  code: "question-stale" | "answer-conflict" | "internal",
  overrides: Partial<ErrorMessage> = {},
): ErrorMessage {
  return {
    type: "error",
    requestId: answerInput.requestId,
    code,
    message: "wire error",
    ...overrides,
  };
}

void test("an answer stays pending until its accepted frame arrives", () => {
  const store = new AnswerStateStore({ now: () => "2026-09-10T16:00:00.000Z" });

  assert.equal(store.begin(answerInput), true);
  assert.equal(store.get(answerInput.requestId)?.status, "sent");
  assert.equal(store.receive(acceptedMessage()), true);
  assert.equal(store.get(answerInput.requestId)?.status, "accepted");
});

void test("a partial-delivery answer frame preserves the submitted text and its distinct outcome", () => {
  const store = new AnswerStateStore();
  store.begin(answerInput);

  const partialDeliveryMessage: ServerMessage = acceptedMessage({
    outcome: "partial-delivery",
  });
  assert.equal(store.receive(partialDeliveryMessage), true);
  assert.equal(store.get(answerInput.requestId)?.status, "partial");
  assert.equal(store.get(answerInput.requestId)?.answer, answerInput.answer);
});

void test("accepted frames for another request, agent, or question cannot settle an answer", () => {
  const store = new AnswerStateStore();
  store.begin(answerInput);

  assert.equal(store.receive(acceptedMessage({ requestId: "foreign-request" })), false);
  assert.equal(store.receive(acceptedMessage({ agentId: "foreign-agent" })), false);
  assert.equal(store.receive(acceptedMessage({ questionId: "foreign-question" })), false);
  assert.equal(store.get(answerInput.requestId)?.status, "sent");
});

void test("question stale and answer conflict errors render as the question-changed terminal state", () => {
  for (const code of ["question-stale", "answer-conflict"] as const) {
    const store = new AnswerStateStore({ now: () => "2026-09-10T16:00:00.000Z" });
    store.begin(answerInput);

    assert.equal(store.receive(errorMessage(code)), true);
    assert.deepEqual(
      store.get(answerInput.requestId),
      {
        id: answerInput.requestId,
        ...answerInput,
        sentAt: "2026-09-10T16:00:00.000Z",
        status: "question-changed",
        errorCode: code,
        errorMessage: "wire error",
      },
    );
  }
});

void test("other errors fail the answer without clearing its submitted text", () => {
  const store = new AnswerStateStore();
  store.begin(answerInput);

  assert.equal(store.receive(errorMessage("internal")), true);
  assert.equal(store.get(answerInput.requestId)?.status, "failed");
  assert.equal(store.get(answerInput.requestId)?.answer, answerInput.answer);
});

void test("connection loss marks only unresolved answers unknown and terminal answers do not regress", () => {
  const store = new AnswerStateStore();
  store.begin(answerInput);
  store.begin({ ...answerInput, requestId: "accepted-request", questionId: "question-b" });
  store.receive(acceptedMessage({ requestId: "accepted-request", questionId: "question-b" }));

  store.markConnectionLost();

  assert.equal(store.get(answerInput.requestId)?.status, "unknown");
  assert.equal(store.get("accepted-request")?.status, "accepted");
  assert.equal(store.receive(acceptedMessage()), false);
  assert.equal(store.get(answerInput.requestId)?.status, "unknown");
});
