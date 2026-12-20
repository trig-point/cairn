import assert from "node:assert/strict";
import test from "node:test";

import type { AgentStateMessage } from "@cairn/contract";
import {
  composerSubmitFor,
  type AgentQuestion,
  type SendSubmissionResult,
} from "../src/features/agent/surfaceState.ts";
import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";


type AnswerCall = readonly [questionId: string, answer: string, freeText: boolean | undefined];

function recordingHandlers(answerResult: string | null): {
  answers: AnswerCall[];
  prompts: string[];
  onAnswer: (questionId: string, answer: string, freeText?: boolean) => string | null;
  onSendPrompt: (prompt: string) => SendSubmissionResult;
} {
  const answers: AnswerCall[] = [];
  const prompts: string[] = [];
  return {
    answers,
    prompts,
    onAnswer: (questionId, answer, freeText) => {
      answers.push([questionId, answer, freeText]);
      return answerResult;
    },
    onSendPrompt: (prompt) => {
      prompts.push(prompt);
      return true;
    },
  };
}

const textFieldQuestion: AgentQuestion = {
  id: "question-9",
  acceptsText: true,
};

void test("composer text answers a question with a text field as free text", () => {
  const handlers = recordingHandlers("request-1");
  const submit = composerSubmitFor(textFieldQuestion, handlers.onAnswer, handlers.onSendPrompt);

  assert.equal(submit?.("green please"), true);
  assert.deepEqual(handlers.answers, [["question-9", "green please", true]]);
  assert.deepEqual(handlers.prompts, []);
});

void test("an answer the transport did not send reads as not sent, never as a notice", () => {
  const handlers = recordingHandlers(null);
  const submit = composerSubmitFor(textFieldQuestion, handlers.onAnswer, handlers.onSendPrompt);

  assert.equal(submit?.("green please"), false);
});

void test("composer text is a prompt when there is no question or it has no text field", () => {
  const handlers = recordingHandlers("request-1");
  const optionOnlyQuestion: AgentQuestion = { ...textFieldQuestion, acceptsText: false };
  const { acceptsText: unusedAcceptsText, ...unmarkedQuestion } = textFieldQuestion;
  void unusedAcceptsText;
  for (const question of [null, optionOnlyQuestion, unmarkedQuestion]) {
    assert.equal(composerSubmitFor(question, handlers.onAnswer, handlers.onSendPrompt), handlers.onSendPrompt);
  }
  assert.deepEqual(handlers.answers, []);
});

void test("the live mapper keeps the text-field flag and leaves it off otherwise", () => {
  const frame: AgentStateMessage = {
    type: "agent.state",
    nodeId: "orbit",
    agentId: "term-claude",
    name: "claude-lane",
    sessionId: "session-1",
    paneId: "pane-1",
    parentAgentId: null,
    questionId: "question-9",
    occurrenceId: "occurrence-1",
    state: "question",
  };
  const withField = mapAgentStateMessage({ ...frame, questionAcceptsText: true }, "live");
  const withoutField = mapAgentStateMessage(frame, "live");

  assert.equal(withField.questionAcceptsText, true);
  assert.equal("questionAcceptsText" in withoutField, false);
});
