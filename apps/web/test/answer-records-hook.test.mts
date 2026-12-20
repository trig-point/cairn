import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";

import {
  AnswerProvider,
  type AnswerRecordKey,
  type AnswerTransportContextValue,
  useAnswerRecord,
} from "../src/features/answer/hooks/useAnswerState.ts";
import { AnswerStateStore } from "../src/features/answer/state.ts";

function RecordView({ answerKey }: { readonly answerKey: AnswerRecordKey }): ReactElement {
  const record = useAnswerRecord(answerKey);
  return createElement("output", null, record?.id ?? "none");
}

void test("answer records use the current machine, session, agent, and question on first render", () => {
  const store = new AnswerStateStore({ now: () => "2026-09-10T16:00:00.000Z" });
  store.begin({
    requestId: "answer-a",
    nodeId: "machine-a",
    sessionId: "session-a",
    agentId: "agent-a",
    questionId: "question-a",
    answer: "Production",
  });
  store.begin({
    requestId: "answer-b",
    nodeId: "machine-a",
    sessionId: "session-a",
    agentId: "agent-b",
    questionId: "question-b",
    answer: "Staging",
  });
  const answerTransport: AnswerTransportContextValue = {
    store,
    sendAnswer: () => null,
  };
  const renderFor = (answerKey: AnswerRecordKey): string => renderToString(
    createElement(
      AnswerProvider,
      {
        value: answerTransport,
        children: createElement(RecordView, { answerKey }),
      },
    ),
  );

  const agentAOutput = renderFor({
    nodeId: "machine-a",
    sessionId: "session-a",
    agentId: "agent-a",
    questionId: "question-a",
  });
  const agentBOutput = renderFor({
    nodeId: "machine-a",
    sessionId: "session-a",
    agentId: "agent-b",
    questionId: "question-b",
  });
  assert.match(agentAOutput, /answer-a/u);
  assert.doesNotMatch(agentAOutput, /answer-b/u);
  assert.match(agentBOutput, /answer-b/u);
  assert.doesNotMatch(agentBOutput, /answer-a/u);
});

void test("the question-changed record is not observable for a new question id", () => {
  const store = new AnswerStateStore({ now: () => "2026-09-10T16:00:00.000Z" });
  store.begin({
    requestId: "answer-a",
    nodeId: "machine-a",
    sessionId: "session-a",
    agentId: "agent-a",
    questionId: "question-a",
    answer: "Production",
  });
  store.receive({
    type: "error",
    requestId: "answer-a",
    code: "question-stale",
    message: "The question changed before the answer was applied",
  });
  const answerTransport: AnswerTransportContextValue = {
    store,
    sendAnswer: () => null,
  };
  const renderedOutput = renderToString(
    createElement(
      AnswerProvider,
      {
        value: answerTransport,
        children: createElement(RecordView, {
          answerKey: {
            nodeId: "machine-a",
            sessionId: "session-a",
            agentId: "agent-a",
            questionId: "question-b",
          },
        }),
      },
    ),
  );

  assert.match(renderedOutput, /none/u);
  assert.doesNotMatch(renderedOutput, /answer-a/u);
});
