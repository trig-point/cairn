import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseInteraction, QuestionIdentityTracker } from "../src/answer/index.ts";
import {
  agentList,
  createQuestionHarness,
  lastAgentState,
  readPromptFixture,
  rawAgent,
  withFakeClock,
} from "./feed-question-harness.mts";

const CAPTURE_FILES = ["codex-mac-prose-question-0159-ansi.txt", "codex-mac-prose-question-0159-plain.txt"];
const EXPECTED_QUESTION = { kind: "question", question: "Which season do you prefer, spring or autumn?", options: [] };

// A plain read carries no composer paint, so it cannot prove the composer idle and fails closed.
for (const [fileName, expected] of [[CAPTURE_FILES[0], EXPECTED_QUESTION], [CAPTURE_FILES[1], undefined]] as const) {
  void test(`the Codex 0.159 capture ${fileName} reads ${expected === undefined ? "no question" : "its prose question with an id"}`, () => {
    const screen = readPromptFixture(fileName);
    assert.deepEqual(parseInteraction(screen, "codex"), expected);
    const tracker = new QuestionIdentityTracker();
    const questionId = tracker.observePane("machine", "pane", screen, "done", "codex");
    assert.equal(typeof questionId, expected === undefined ? "undefined" : "string");
    assert.equal(tracker.observation("machine", "pane")?.questionId, questionId);
  });
}

void test("the Codex 0.159 question wins over its empty prompt and a questionless turn stays waiting", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.screens.set("pane-a", readPromptFixture(CAPTURE_FILES[0]!));
      harness.source.emit(agentList([rawAgent("a", { agent: "codex", agent_status: "done" })]));
      await clock.flush();
      const question = lastAgentState(harness.messages, "terminal-a");
      assert.equal(question?.state, "question");
      assert.equal(typeof question?.questionId, "string");
      harness.source.emit(agentList([rawAgent("a", { agent: "codex", agent_status: "working" })]));
      await clock.flush();
      assert.deepEqual(lastAgentState(harness.messages, "terminal-a"), { state: "running", questionId: null });
      harness.reader.screens.set("pane-a", readPromptFixture("codex-mac-postanswer-0159-ansi.txt"));
      harness.source.emit(agentList([rawAgent("a", { agent: "codex", agent_status: "done" })]));
      await clock.flush();
      assert.deepEqual(lastAgentState(harness.messages, "terminal-a"), { state: "waiting", questionId: null });
    } finally {
      harness.close();
    }
  });
});

const CAPTURE_0174_12H = readPromptFixture("codex-0.174.0-question-12h-ansi.txt");
const CAPTURE_0174_24H = readPromptFixture("codex-0.174.0-question-24h-ansi.txt");
const CAPTURE_0174_DRAFT = readPromptFixture("codex-0.174.0-question-placeholder-draft-ansi.txt");
const QUESTION_TEXT = EXPECTED_QUESTION.question;

void test("the same Codex 0.174.0 question reads with one id under the 12-hour and the 24-hour footer", () => {
  const questionIds = [CAPTURE_0174_12H, CAPTURE_0174_24H].map((screen) => {
    assert.deepEqual(parseInteraction(screen, "codex"), EXPECTED_QUESTION);
    return new QuestionIdentityTracker("fixed-epoch").observePane("machine", "pane", screen, "done", "codex");
  });
  assert.equal(typeof questionIds[0], "string");
  assert.equal(questionIds[0], questionIds[1]);
});

void test("the completion footer reads in either clock form and only directly under the newest answer", () => {
  const footer = "Worked for 2s \u2022 10:49 PM";
  assert.ok(CAPTURE_0174_12H.includes(footer));
  for (const [replacement, expected] of [
    ["done 10:49 PM", EXPECTED_QUESTION],
    ["done 22:49", EXPECTED_QUESTION],
    ["Worked for 1h 2m 3s \u2022 22:49", EXPECTED_QUESTION],
    ["Worked for 2s \u00b7 10:49 PM", undefined],
    [`${footer}\n\n  done 10:50 PM`, undefined],
  ] as const) {
    assert.deepEqual(parseInteraction(CAPTURE_0174_12H.replace(footer, replacement), "codex"), expected, replacement);
  }
});

void test("the feed shows a 0.174.0 question, waits on a questionless turn, and shows no question under a typed draft", async () => {
  assert.ok(CAPTURE_0174_24H.includes(QUESTION_TEXT));
  const questionless = CAPTURE_0174_24H.replace(QUESTION_TEXT, "Spring is my favourite season.");
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      for (const [screen, expected] of [
        [CAPTURE_0174_24H, "question"], [questionless, "waiting"], [CAPTURE_0174_DRAFT, "unknown"],
      ] as const) {
        harness.reader.screens.set("pane-a", screen);
        harness.source.emit(agentList([rawAgent("a", { agent: "codex", agent_status: "working" })]));
        await clock.flush();
        harness.source.emit(agentList([rawAgent("a", { agent: "codex", agent_status: "done" })]));
        await clock.flush();
        const state = lastAgentState(harness.messages, "terminal-a");
        assert.equal(state?.state, expected);
        assert.equal(typeof state?.questionId, expected === "question" ? "string" : "object");
      }
    } finally {
      harness.close();
    }
  });
});
