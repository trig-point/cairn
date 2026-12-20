import { strict as assert } from "node:assert";
import { test } from "node:test";

import type { AgentQuestionAnswerMessage } from "@cairn/contract";
import {
  QuestionAnswerHandler,
  type AnswerWriteOutcome,
  type AnswerWriteRequest,
  type DaemonAnswerPort,
} from "../src/answer/index.ts";
import { QUESTION_TRACKING_INTERVAL_MS } from "../src/feed/question-observer.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import {
  agentList,
  createQuestionHarness,
  lastAgentState,
  rawAgent,
  readPromptFixture,
  withFakeClock,
  type FakeClock,
} from "./feed-question-harness.mts";

const NODE_ID = "machine-a";
const AGENT_ID = "terminal-a";
const PANE_ID = "pane-a";
const OWNER_ID = "answer-owner";
const FIELD_SELECTED = readPromptFixture("claude-free-text-menu-cursor-free-text-plain.txt");
const CURSOR_ON_RED = readPromptFixture("claude-free-text-menu-cursor-first-plain.txt");
const TYPED = readPromptFixture("claude-free-text-menu-free-text-typed-plain.txt");

/** A pane whose chosen read is held until the test releases it; writes run their fence first. */
class HeldReadPort implements DaemonAnswerPort {
  public readonly writes: Array<readonly ["keys", readonly string[]] | readonly ["text", string]> = [];
  public paneText: string;
  public held: ((paneText: string) => void) | undefined;
  #readCount = 0;
  readonly #holdRead: number;

  public constructor(holdRead: number, startScreen = FIELD_SELECTED) {
    this.#holdRead = holdRead;
    this.paneText = startScreen;
  }

  public readPane(): Promise<string> {
    this.#readCount += 1;
    if (this.#readCount !== this.#holdRead) {
      return Promise.resolve(this.paneText);
    }
    return new Promise<string>((resolve) => {
      this.held = resolve;
    });
  }

  public sendKeys(request: AnswerWriteRequest, keys: readonly string[]): Promise<AnswerWriteOutcome> {
    return this.#write(request, ["keys", [...keys]]).then((outcome) => {
      if (outcome.kind === "written" && keys.every((key) => key === "Down")) {
        this.paneText = FIELD_SELECTED;
      }
      return outcome;
    });
  }

  public sendText(request: AnswerWriteRequest, text: string): Promise<AnswerWriteOutcome> {
    return this.#write(request, ["text", text]).then((outcome) => {
      this.paneText = TYPED;
      return outcome;
    });
  }

  public submitPrompt(): Promise<AnswerWriteOutcome> {
    throw new Error("a free-text answer never submits a prompt");
  }

  #write(
    request: AnswerWriteRequest,
    write: readonly ["keys", readonly string[]] | readonly ["text", string],
  ): Promise<AnswerWriteOutcome> {
    const verdict = request.admission.admit();
    if (verdict.kind !== "ok") {
      return Promise.resolve({ kind: "admission-refused", verdict });
    }
    this.writes.push(write);
    return Promise.resolve({ kind: "written" });
  }
}

async function until(clock: FakeClock, condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (condition()) {
      return;
    }
    await clock.flush();
  }
  throw new Error("the awaited condition never held");
}

/** The feed reads the pane on its own tracking timer, so its newer screen reaches the tracker as in production. */
async function feedObserves(
  harness: ReturnType<typeof createQuestionHarness>,
  clock: FakeClock,
  paneText: string,
): Promise<void> {
  harness.reader.screens.set(PANE_ID, paneText);
  await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
}

type HeldReadOutcome = Readonly<{
  result: unknown;
  retryResult: unknown;
  message: AgentQuestionAnswerMessage;
  writes: HeldReadPort["writes"];
  retryWrites: HeldReadPort["writes"];
}>;

async function heldReadCase(
  holdRead: number,
  newerScreen: string,
  startScreen = FIELD_SELECTED,
): Promise<HeldReadOutcome> {
  return await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.reader.screens.set(PANE_ID, startScreen);
      harness.source.open(1);
      harness.source.emit(agentList([rawAgent("a", { agent_status: "blocked" })]));
      await clock.flush();
      const questionId = lastAgentState(harness.messages, AGENT_ID)?.questionId;
      const sessionId = harness.consumer.current(NODE_ID, AGENT_ID)?.sessionId;
      assert.equal(typeof questionId, "string");
      assert.equal(typeof sessionId, "string");
      const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
      const lease = leases.claim({ nodeId: NODE_ID, sessionId: sessionId ?? "" }, OWNER_ID, "race-test");
      assert.equal(lease.type, "lease.granted");
      const port = new HeldReadPort(holdRead, startScreen);
      const handler = new QuestionAnswerHandler({
        reader: harness.consumer,
        leases,
        port,
        identityTracker: harness.observer.tracker,
        clock: () => 0,
      });
      const message: AgentQuestionAnswerMessage = {
        type: "agent.question.answer",
        requestId: "request-1",
        nodeId: NODE_ID,
        sessionId: sessionId ?? "",
        agentId: AGENT_ID,
        questionId: questionId ?? "",
        epoch: lease.type === "lease.granted" ? lease.epoch : 0,
        answer: "green please",
        freeText: true,
      };
      const pending = handler.handleClientMessage(message, OWNER_ID);
      await until(clock, () => port.held !== undefined);
      const staleScreen = port.paneText;
      await feedObserves(harness, clock, newerScreen);
      port.held?.(staleScreen);
      const result = await pending;
      const writes = [...port.writes];
      // The operator's next Send, after the feed's screen and the pane agree again.
      harness.reader.screens.set(PANE_ID, port.paneText);
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
      const retryResult = await handler.handleClientMessage({ ...message, requestId: "request-2" }, OWNER_ID);
      return { result, retryResult, message, writes, retryWrites: port.writes.slice(writes.length) };
    } finally {
      harness.close();
    }
  });
}

void test("a text read overtaken by the feed seeing the cursor on Red types nothing", async () => {
  const { result, writes } = await heldReadCase(3, CURSOR_ON_RED);

  assert.deepEqual(result, {
    type: "error",
    requestId: "request-1",
    code: "question-stale",
    message: "The menu changed before the answer was typed",
  });
  assert.deepEqual(writes, []);
});

void test("a text read overtaken by the feed seeing this answer's own cursor move still types the answer", async () => {
  const { result, message, writes } = await heldReadCase(3, FIELD_SELECTED, CURSOR_ON_RED);

  assert.deepEqual(result, {
    type: "question.answer.accepted",
    requestId: "request-1",
    agentId: AGENT_ID,
    questionId: message.questionId,
    outcome: "written",
  });
  assert.deepEqual(writes, [["keys", ["Down", "Down"]], ["text", "green please"], ["keys", ["Enter"]]]);
});
