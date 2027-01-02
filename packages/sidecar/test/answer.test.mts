import { strict as assert } from "node:assert";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { test as declareTest } from "node:test";
import type {
  AgentQuestionAnswerMessage,
  AgentStateMessage,
  QuestionAnswerAcceptedMessage,
  ServerMessage,
  SupportedAgentKind,
} from "@cairn/contract";
import { HerdrDaemonClientError } from "@cairn/herdr-client";
import {
  AnswerLedger,
  type AgentStateReader,
  type AnswerWriteOutcome,
  type AnswerWriteRequest,
  type DaemonAnswerPort,
  type Interaction,
  acceptsFreeText,
  parseInteraction,
  questionIdentity,
  recognizeEmptyPrompt,
  QuestionAnswerHandler,
  QuestionIdentityTracker,
} from "../src/answer/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { withTestDeadline } from "./helpers.mts";
import {
  agentList,
  createQuestionHarness,
  lastAgentState,
  rawAgent,
  readPromptFixture,
  RecordingQuestionObserver,
  withFakeClock,
} from "./feed-question-harness.mts";

// Use the package hang ceiling so runner load cannot turn an event wait into a timing failure.

function test(name: string, body: () => void | Promise<void>): Promise<void> {
  return declareTest(name, async () => {
    await withTestDeadline(
      (async () => await body())(),
      `test body: ${name}`,
    );
  });
}

const FIXTURE_DIRECTORY = new URL("./fixtures/answer/", import.meta.url);

function readFixture(fileName: string): string {
  return readFileSync(new URL(fileName, FIXTURE_DIRECTORY), "utf8");
}

const CLAUDE_APPROVAL_FIXTURE = readFixture("claude-approval-visible.txt");
const CLAUDE_QUESTION_FIXTURE = readFixture("claude-question-visible.txt");
const CLAUDE_QUESTION_ANSI_FIXTURE = readFixture("claude-question-visible-ansi.txt");
const CODEX_STARTUP_FIXTURE = readFixture("codex-startup-visible.txt");
const CODEX_PROSE_QUESTION_FIXTURE = readPromptFixture("codex-mac-prose-question-0159-ansi.txt");
const CODEX_PLAIN_COMPOSER_ROW = "\u203a Ask Codex to do anything";
const CODEX_STYLED_COMPOSER_ROW = CODEX_PROSE_QUESTION_FIXTURE.split("\n").find((row) => row.includes("Ask Codex to do anything"));

// These plain reads have no styled capture, so their composer row takes the captured 0.159 paint;
// a plain composer proves nothing about idleness and stops the question scan.
function withCapturedComposerPaint(plainScreen: string): string {
  assert.equal(plainScreen.split(CODEX_PLAIN_COMPOSER_ROW).length, 2);
  return plainScreen.replace(CODEX_PLAIN_COMPOSER_ROW, CODEX_STYLED_COMPOSER_ROW ?? "");
}

const CODEX_PROSE_AFTER_STATEMENT_PLAIN_FIXTURE = readFixture(
  "codex-prose-question-after-statement-visible-herdr-0-9-1.txt",
);
const CODEX_PROSE_AFTER_STATEMENT_FIXTURE = withCapturedComposerPaint(CODEX_PROSE_AFTER_STATEMENT_PLAIN_FIXTURE);
const CODEX_STATEMENT_FIXTURE = withCapturedComposerPaint(readFixture(
  "codex-statement-after-questions-visible-herdr-0-9-1.txt",
));
const CODEX_STRUCTURED_QUESTION_FIXTURE = readFixture(
  "codex-structured-question-visible-herdr-0-9-1.txt",
);
const CODEX_CODE_BLOCK_ANSI_FIXTURE = readFixture(
  "codex-code-block-visible-ansi-herdr-0-9-1.txt",
);
const CODEX_UPDATE_PROMPT_FIXTURE = readFixture(
  "codex-update-prompt-visible-herdr-0-9-1.txt",
);
const INTERACTION_RULE = "────────────────────────────────────────────────────────";
const PLAIN_SHELL_FIXTURE = [
  "operator@machine cairn % ls",
  "packages",
  "README.md",
  "operator@machine cairn %",
].join("\n");
const AMBIGUOUS_PREFIX_FIXTURE = [
  INTERACTION_RULE,
  "? Which alpha should be used?",
  "❯ 1. Alpha one",
  "  2. Alpha two",
  "Enter to select",
].join("\n");
const TEXT_PROMPT_FIXTURE = [
  INTERACTION_RULE,
  "? What should the probe be called?",
  "> _",
  "Enter to submit",
].join("\n");
const READY_SCREEN_FIXTURE = [INTERACTION_RULE, "? Ready?"].join("\n");
const REVIEW_BOXED_TOOL_OUTPUT_FIXTURE = [
  "⏺ Bash(node diagnostic.mjs)",
  "  ⎿  Diagnostic output:",
  "      ┌───────────────────────────────────────────────────────┐",
  "      │ Cannot connect? Check the address before retrying.     │",
  "      └───────────────────────────────────────────────────────┘",
  "────────────────────────────────────────────────────────────────────────────────────────",
  "❯",
  "────────────────────────────────────────────────────────────────────────────────────────",
  "⏵⏵ bypass permissions on",
].join("\n");
const REVIEW_MENU_WITHOUT_OPTIONS_FIXTURE = [
  "────────────────────────────────────────────────────────────",
  "│ Which target should the runner use?",
  "",
  "Enter to select",
].join("\n");
const REVIEW_MENU_WITHOUT_FOOTER_FIXTURE = [
  "────────────────────────────────────────────────────────────",
  "│ Which target should the runner use?",
  "",
  "❯ 1. Staging",
  "  2. Production",
].join("\n");
const ANSI_MARKED_OPTION_FIXTURE = [
  INTERACTION_RULE,
  "? Which path should be used?",
  "\u001b[1mPrimary path\u001b[0m",
  "  The path is safe for the probe.",
  "\u001b[7mSecondary path\u001b[0m",
  "Enter to select",
].join("\n");
const ANSWER_SESSION_ID = "session-1";
const ANSWER_OWNER_ID = "answer-owner";

function realApprovalCommandVariant(command: string, description: string): string {
  return CLAUDE_APPROVAL_FIXTURE
    .replace("touch probe-file.txt && echo done", command)
    .replace("Create probe-file.txt and echo done", description);
}

type ReaderState = Readonly<{
  paneId: string;
  sessionId: string;
  status: "idle" | "working" | "blocked" | "done" | "unknown";
  inputState?: AgentStateMessage["state"];
}>;

// Test contract corrected because: CAI-2040 adds the feed's published input state to the reader,
// and an answer is admitted only while it is a parsed question. The fake publishes the question
// each test answers unless a test names another state.
function publishedInputState(state: ReaderState): AgentStateMessage["state"] {
  if (state.inputState !== undefined) {
    return state.inputState;
  }
  return state.status === "working" ? "running" : state.status === "done" ? "waiting" : "question";
}

class FakeReader implements AgentStateReader {
  public state: ReaderState | undefined;
  public currentCalls = 0;
  public agentKind: SupportedAgentKind | undefined;
  public readonly stateQueue: Array<ReaderState | undefined> = [];

  public current(
    nodeId: string,
    agentId: string,
  ): (ReaderState & { agentKind: SupportedAgentKind | undefined; inputState: AgentStateMessage["state"] }) | undefined {
    void nodeId;
    void agentId;
    this.currentCalls += 1;
    const state = this.stateQueue.length > 0 ? this.stateQueue.shift() : this.state;
    return state === undefined
      ? undefined
      : { ...state, agentKind: this.agentKind, inputState: publishedInputState(state) };
  }
}

function answerLeases(ownerId = ANSWER_OWNER_ID): LeaseRegistry {
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const result = leases.claim(
    { nodeId: "node-1", sessionId: ANSWER_SESSION_ID },
    ownerId,
    "answer-test-claim",
  );
  if (result.type !== "lease.granted") {
    throw new Error("answer test lease was not granted");
  }
  return leases;
}

class FakePort implements DaemonAnswerPort {
  public paneText: string;
  public readPaneCalls = 0;
  public confirmationRead = deferred<void>();
  public afterPrompt: (() => void) | undefined;
  public readonly readPaneLineArguments: number[] = [];
  public sendKeysCalls: Array<readonly [string, string, readonly string[]]> = [];
  public submitPromptCalls: Array<readonly [string, string, string]> = [];
  public submitPromptStarted = deferred<void>();
  public sendTextCalls: Array<readonly [string, string, string]> = [];
  public sendKeysError: Error | undefined;
  public readPanePromise: Promise<string> | undefined;
  public submitPromptGate: Promise<void> | undefined;
  public readonly readPaneErrors: Error[] = [];

  public constructor(paneText: string) {
    this.paneText = paneText;
  }

  public readPane(nodeId: string, paneId: string, lines: number): Promise<string> {
    void nodeId;
    void paneId;
    this.readPaneCalls += 1;
    if (this.readPaneCalls > 1) {
      this.confirmationRead.resolve();
    }
    this.readPaneLineArguments.push(lines);
    const queuedReadError = this.readPaneErrors.shift();
    if (queuedReadError !== undefined) {
      return Promise.reject(queuedReadError);
    }
    if (this.readPanePromise !== undefined) {
      return this.readPanePromise;
    }
    const visibleRows = this.paneText.replace(/\r\n?/gu, "\n").split("\n");
    return Promise.resolve(visibleRows.slice(-lines).join("\n"));
  }

  public sendKeys(
    request: AnswerWriteRequest,
    keys: readonly string[],
  ): Promise<AnswerWriteOutcome> {
    if (this.sendKeysError !== undefined) {
      return Promise.reject(this.sendKeysError);
    }
    this.sendKeysCalls.push([request.nodeId, request.paneId, [...keys]]);
    return Promise.resolve({ kind: "written" });
  }

  public submitPrompt(request: AnswerWriteRequest, text: string): Promise<AnswerWriteOutcome> {
    this.submitPromptCalls.push([request.nodeId, request.paneId, text]);
    this.submitPromptStarted.resolve();
    this.afterPrompt?.();
    return this.submitPromptGate === undefined
      ? Promise.resolve({ kind: "written" })
      : this.submitPromptGate.then(() => ({ kind: "written" }));
  }

  public sendText(request: AnswerWriteRequest, text: string): Promise<AnswerWriteOutcome> {
    this.sendTextCalls.push([request.nodeId, request.paneId, text]);
    return Promise.resolve({ kind: "written" });
  }
}

function blockedReader(paneId = "pane-1"): FakeReader {
  const reader = new FakeReader();
  reader.state = { paneId, sessionId: ANSWER_SESSION_ID, status: "blocked" };
  return reader;
}

type AnswerWriteStep =
  | Readonly<{ kind: "written"; afterAdmission?: () => void }>
  | Readonly<{ kind: "pre-admission-error"; error: Error }>
  | Readonly<{ kind: "admission-refused"; error: HerdrDaemonClientError }>
  | Readonly<{ kind: "admitted-error"; error: Error }>;

class ScriptedAnswerDaemonClient implements DaemonAnswerPort {
  public readonly methods: string[] = [];
  readonly #paneText: string;
  readonly #writeSteps: AnswerWriteStep[];

  public constructor(paneText: string, writeSteps: readonly AnswerWriteStep[]) {
    this.#paneText = paneText;
    this.#writeSteps = [...writeSteps];
  }

  public readPane(
    nodeId: string,
    paneId: string,
    lines: number,
  ): Promise<string> {
    void nodeId;
    void paneId;
    void lines;
    this.methods.push("pane.read");
    return Promise.resolve(this.#paneText);
  }

  public sendKeys(
    request: AnswerWriteRequest,
    keys: readonly string[],
  ): Promise<AnswerWriteOutcome> {
    void request;
    void keys;
    return this.write("pane.send_keys");
  }

  public sendText(
    request: AnswerWriteRequest,
    text: string,
  ): Promise<AnswerWriteOutcome> {
    void request;
    void text;
    return this.write("pane.send_text");
  }

  public submitPrompt(request: AnswerWriteRequest, text: string): Promise<AnswerWriteOutcome> {
    void request;
    void text;
    return this.write("agent.prompt");
  }

  private write(method: string): Promise<AnswerWriteOutcome> {
    this.methods.push(method);
    const writeStep = this.#writeSteps.shift();
    if (writeStep === undefined) {
      return Promise.reject(new Error(`Unexpected answer write: ${method}`));
    }
    if (writeStep.kind === "pre-admission-error") {
      return Promise.reject(writeStep.error);
    }
    if (writeStep.kind === "admission-refused") {
      return Promise.resolve({ kind: "admission-refused", verdict: { kind: "no-lease" } });
    }
    if (writeStep.kind === "admitted-error") {
      return Promise.resolve({ kind: "delivery-unconfirmed", message: writeStep.error.message });
    }
    writeStep.afterAdmission?.();
    return Promise.resolve({ kind: "written" });
  }
}

function scriptedAnswerHandler(
  client: ScriptedAnswerDaemonClient,
  reader = blockedReader(),
): TestQuestionAnswerHandler {
  return new TestQuestionAnswerHandler({
    reader,
    leases: answerLeases(),
    port: client,
  });
}

function requireInteraction(paneText: string): Interaction {
  const interaction = parseInteraction(paneText);
  if (interaction === undefined) {
    throw new Error("Fixture did not contain an interaction");
  }
  return interaction;
}

function answerMessage(
  overrides: Partial<AgentQuestionAnswerMessage> = {},
): AgentQuestionAnswerMessage {
  const interaction = requireInteraction(CLAUDE_QUESTION_FIXTURE);
  return {
    type: "agent.question.answer",
    requestId: "request-1",
    nodeId: "node-1",
    sessionId: ANSWER_SESSION_ID,
    agentId: "agent-1",
    questionId: questionIdentity(interaction),
    epoch: 1,
    answer: "Production",
    ...overrides,
  };
}

function answerMessageFor(
  handler: QuestionAnswerHandler,
  paneText = CLAUDE_QUESTION_FIXTURE,
  overrides: Partial<AgentQuestionAnswerMessage> = {},
): AgentQuestionAnswerMessage {
  const questionId = handler.observeQuestion("node-1", "pane-1", paneText, "blocked");
  if (questionId === undefined) {
    throw new Error("Pane did not produce a question identity");
  }
  return answerMessage({ ...overrides, questionId });
}

class TestQuestionAnswerHandler extends QuestionAnswerHandler {
  public override handleClientMessage(
    message: AgentQuestionAnswerMessage,
    ownerId = ANSWER_OWNER_ID,
  ): Promise<ServerMessage> {
    return super.handleClientMessage(message, ownerId);
  }
}

function handlerFor(
  reader: FakeReader,
  port: FakePort,
  ledger?: AnswerLedger,
  identityTracker?: QuestionIdentityTracker,
  leases = answerLeases(),
): TestQuestionAnswerHandler {
  const options = {
    reader,
    port,
    leases,
    ...(ledger === undefined ? {} : { ledger }),
    ...(identityTracker === undefined ? {} : { identityTracker }),
  };
  return new TestQuestionAnswerHandler(options);
}

function partialDeliveryResult(
  requestId: string,
  message: AgentQuestionAnswerMessage,
): QuestionAnswerAcceptedMessage {
  return {
    type: "question.answer.accepted",
    requestId,
    agentId: message.agentId,
    questionId: message.questionId,
    outcome: "partial-delivery",
  };
}

function errorResult(
  requestId: string,
  code: Extract<ServerMessage, { type: "error" }>['code'],
  message: string,
  fieldPath?: string,
): Extract<ServerMessage, { type: "error" }> {
  return fieldPath === undefined
    ? { type: "error", requestId, code, message }
    : { type: "error", requestId, code, message, fieldPath };
}

function deferred<TValue>(): {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (error: unknown) => void;
} {
  let resolvePromise: (value: TValue) => void = () => undefined;
  let rejectPromise: (error: unknown) => void = () => undefined;
  const promise = new Promise<TValue>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

void test("parses the real Claude question screen and joins descriptions", () => {
  for (const paneText of [CLAUDE_QUESTION_FIXTURE, CLAUDE_QUESTION_ANSI_FIXTURE]) {
    assert.deepEqual(parseInteraction(paneText), {
      kind: "question",
      question: "Which environment should the probe target?",
      options: [
        "Staging Run the probe against staging. No production data touched.",
        "Production Run the probe directly against production, no extra safeguards.",
        "Production with backup + rollback plan Target production, but only after a full backup is taken and a rollback plan is documented in the runbook before anything is touched.",
        "Chat about this",
      ],
      selectedOptionIndex: 0,
    });
    assert.equal(questionIdentity(requireInteraction(paneText)), questionIdentity(requireInteraction(CLAUDE_QUESTION_FIXTURE)));
  }
});

const CLAUDE_WARNING_APPROVAL_ANSI_FIXTURE = readPromptFixture(
  "live-boxes/claude-2.1.289-permission-warning-ansi.txt",
);
const CLAUDE_WARNING_APPROVAL_PLAIN_FIXTURE = readPromptFixture(
  "live-boxes/claude-2.1.289-permission-warning-plain.txt",
);
const CLAUDE_DASHED_APPROVAL_FIXTURE = readPromptFixture("live-boxes/claude-2.1.289-permission-ls-ansi.txt");

void test("a Claude permission dialog with a warning box reads as an approval", () => {
  for (const fixture of [CLAUDE_WARNING_APPROVAL_ANSI_FIXTURE, CLAUDE_WARNING_APPROVAL_PLAIN_FIXTURE]) {
    assert.deepEqual(parseInteraction(fixture, "claude"), {
      kind: "approval",
      question: "Do you want to proceed?",
      options: ["Yes", "No"],
      selectedOptionIndex: 0,
    });
  }
  assert.equal(
    questionIdentity(requireInteraction(CLAUDE_WARNING_APPROVAL_ANSI_FIXTURE)),
    questionIdentity(requireInteraction(CLAUDE_WARNING_APPROVAL_PLAIN_FIXTURE)),
  );
});

void test("refuses incomplete and noninteractive screens", () => {
  const warningRows = CLAUDE_WARNING_APPROVAL_PLAIN_FIXTURE.split("\n");
  const clippedApproval = [" Bash command", "   touch probe-file.txt && echo done", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel · Tab to amend"].join("\n");
  const clippedQuestion = ["Which environment should the probe target?", "❯ 1. Staging", "  2. Production", "Enter to select"].join("\n");
  const ambiguousSubject = [INTERACTION_RULE, " " + "x".repeat(INTERACTION_RULE.length - 1), " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel · Tab to amend"].join("\n");
  const screens: readonly (readonly [string, string, SupportedAgentKind | undefined])[] = [
    ["warning without options", warningRows.filter((row) => !/^\s*(?:❯\s*)?\d\.\s/u.test(row)).join("\n"), "claude"],
    ["third full-width dashed row", withPreviewRows([" ls -la /private", "╌".repeat(75)]), "claude"],
    ["warning cut after first option", warningRows.slice(0, warningRows.findIndex((row) => /1\. Yes/u.test(row)) + 1).join("\n"), "claude"],
    ["ANSI warning cut after first option", CLAUDE_WARNING_APPROVAL_ANSI_FIXTURE.split("\n").slice(0, CLAUDE_WARNING_APPROVAL_ANSI_FIXTURE.split("\n").findIndex((row) => /1\. .*Yes/u.test(row)) + 1).join("\n"), "claude"],
    ["dashed dialog cut after second option", CLAUDE_DASHED_APPROVAL_FIXTURE.split("\n").slice(0, CLAUDE_DASHED_APPROVAL_FIXTURE.split("\n").findIndex((row) => /2\. /u.test(row)) + 1).join("\n"), "claude"],
    ["warning cut after last option", warningRows.slice(0, warningRows.findIndex((row) => /2\. No/u.test(row)) + 1).join("\n"), "claude"],
    ["text replaces dashed rule", CLAUDE_WARNING_APPROVAL_PLAIN_FIXTURE.replace("╌".repeat(75), " " + "x".repeat(74)), "claude"],
    ["approval without top boundary", clippedApproval, undefined],
    ["question without top boundary", clippedQuestion, undefined],
    ["subject at viewport edge", ambiguousSubject, undefined],
    ["Codex startup without harness", CODEX_STARTUP_FIXTURE, undefined],
    ["shell pane", PLAIN_SHELL_FIXTURE, undefined],
    ["newest question incomplete", [CLAUDE_QUESTION_FIXTURE, "? Newest question?", "This row has no option marker"].join("\n"), undefined],
    ["bare question", READY_SCREEN_FIXTURE, undefined],
    ["closed tool-output box", REVIEW_BOXED_TOOL_OUTPUT_FIXTURE, "claude"],
    ["bordered menu without options", REVIEW_MENU_WITHOUT_OPTIONS_FIXTURE, "claude"],
    ["bordered menu without footer", REVIEW_MENU_WITHOUT_FOOTER_FIXTURE, "claude"],
    ["newest Codex paint is a statement", CODEX_STATEMENT_FIXTURE, "codex"],
    ["Codex question without harness", CODEX_PROSE_QUESTION_FIXTURE, undefined],
    ["Codex question on Claude", CODEX_PROSE_QUESTION_FIXTURE, "claude"],
    ["Codex question read without paint", CODEX_PROSE_AFTER_STATEMENT_PLAIN_FIXTURE, "codex"],
    ["Codex question mark in code", CODEX_CODE_BLOCK_ANSI_FIXTURE, "codex"],
    ["Codex update notice", CODEX_UPDATE_PROMPT_FIXTURE, "codex"],
    ["Codex shell-error capture", CODEX_STARTUP_FIXTURE, "codex"],
  ];
  for (const [name, screen, agentKind] of screens) {
    assert.equal(parseInteraction(screen, agentKind), undefined, name);
  }
});

const CAPTURED_NOTICE = "request in 0:21";

function withCountdown(screen: string, timeLeft: string): string {
  assert.ok(screen.includes(CAPTURED_NOTICE));
  return screen.replace(CAPTURED_NOTICE, `request in ${timeLeft}`);
}

function withPreviewRows(rows: readonly string[]): string {
  return CLAUDE_DASHED_APPROVAL_FIXTURE.replace(" ls -la /private", rows.join("\n"));
}


async function answerFirstApprovalOn(
  firstScreen: string,
  currentScreen: string,
  screensBetween: readonly string[] = [],
): Promise<Readonly<{ result: Awaited<ReturnType<QuestionAnswerHandler["handleClientMessage"]>>; port: FakePort }>> {
  const port = new FakePort(currentScreen);
  const handler = handlerFor(blockedReader(), port);
  const firstQuestionId = handler.observeQuestion("node-1", "pane-1", firstScreen, "blocked");
  if (firstQuestionId === undefined) {
    throw new Error("The first approval screen did not produce an identity");
  }
  for (const screen of screensBetween) {
    handler.observeQuestion("node-1", "pane-1", screen, "blocked");
  }
  const result = await handler.handleClientMessage(answerMessage({
    requestId: "delayed-approval",
    questionId: firstQuestionId,
    answer: "Yes",
  }));
  return { result, port };
}

void test("an answer survives the auto-deny countdown ticking down", async () => {
  const outcome = await answerFirstApprovalOn(
    CLAUDE_WARNING_APPROVAL_PLAIN_FIXTURE,
    withCountdown(CLAUDE_WARNING_APPROVAL_PLAIN_FIXTURE, "0:20"),
  );
  assert.equal(outcome.result.type, "question.answer.accepted");
  assert.deepEqual(outcome.port.sendKeysCalls, [["node-1", "pane-1", ["Enter"]]]);
});

void test("refuses a delayed answer when a real approval subject changes", async () => {
  const reader = blockedReader();
  const catFixture = realApprovalCommandVariant("cat probe-file.txt", "Read probe-file.txt and echo done");
  const port = new FakePort(catFixture);
  const handler = handlerFor(reader, port);
  const firstQuestionId = handler.observeQuestion(
    "node-1",
    "pane-1",
    realApprovalCommandVariant("touch probe-file.txt && echo done", "Create probe-file.txt and echo done"),
    "blocked",
  );
  if (firstQuestionId === undefined) {
    throw new Error("The real approval fixture did not produce an identity");
  }

  const result = await handler.handleClientMessage(answerMessage({
    requestId: "old-command-approval",
    questionId: firstQuestionId,
    answer: "Yes",
  }));

  assert.deepEqual(
    result,
    errorResult(
      "old-command-approval",
      "question-stale",
      "The question changed before the answer was applied",
    ),
  );
  assert.equal(port.sendKeysCalls.length, 0);
  assert.equal(port.sendTextCalls.length, 0);
});

void test("ignores ANSI and cursor movement when hashing an unchanged question", () => {
  const movedCursorFixture = CLAUDE_QUESTION_FIXTURE
    .replace("❯ 1. Staging", "  1. Staging")
    .replace("  2. Production", "❯ 2. Production");
  const originalInteraction = requireInteraction(CLAUDE_QUESTION_FIXTURE);
  const movedCursorInteraction = requireInteraction(movedCursorFixture);

  assert.notEqual(originalInteraction.selectedOptionIndex, movedCursorInteraction.selectedOptionIndex);
  assert.equal(questionIdentity(originalInteraction), questionIdentity(movedCursorInteraction));
});

void test("a Codex prose question is taken from the newest paint, not an older one", () => {
  assert.deepEqual(parseInteraction(CODEX_PROSE_AFTER_STATEMENT_FIXTURE, "codex"), {
    kind: "question",
    question: "Which branch should I use: main or agent/CAI-1881?",
    options: [],
  });
});

// The captured control still holds two older question lines above the newest statement, so a
// classifier that scanned the whole viewport for a question mark would pass this by luck.

void test("the Codex numbered question widget parses into the existing option path", () => {
  assert.deepEqual(parseInteraction(CODEX_STRUCTURED_QUESTION_FIXTURE, "codex"), {
    kind: "question",
    question: "Which branch should I use?",
    options: [
      "agent/CAI-1881 (Recommended) Use the task-specific agent branch.",
      "main Use the repository's main branch.",
      "None of the above Optionally, add details in notes (tab).",
    ],
    selectedOptionIndex: 0,
  });
});

void test("answers an unknown agent with not-found", async () => {
  const reader = new FakeReader();
  const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
  const result = await handlerFor(reader, port).handleClientMessage(answerMessage());

  assert.deepEqual(result, errorResult("request-1", "not-found", "Agent was not found"));
  assert.equal(port.readPaneCalls, 0);
});

void test("refuses an answer without a session lease", async () => {
  const reader = blockedReader();
  const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const handler = new TestQuestionAnswerHandler({ reader, port, leases });

  const result = await handler.handleClientMessage(answerMessage(), ANSWER_OWNER_ID);

  assert.deepEqual(
    result,
    errorResult(
      "request-1",
      "no-lease",
      "Owner answer-owner does not hold the lease for session session-1 on node node-1",
    ),
  );
  assert.equal(port.readPaneCalls, 0);
});

void test("refuses non-waiting agent statuses before any port call", async () => {
  for (const status of ["working", "done", "unknown"] as const) {
    const reader = blockedReader();
    reader.state = { paneId: "pane-1", sessionId: ANSWER_SESSION_ID, status };
    const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
    const result = await handlerFor(reader, port).handleClientMessage(answerMessage());
    assert.deepEqual(result, errorResult("request-1", "question-stale", "Agent is no longer waiting for a question"), status);
    assert.equal(port.readPaneCalls, 0, status);
  }
});

void test("accepts an option answer and exposes its occurrence identity", async () => {
  const reader = blockedReader();
  const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
  const handler = handlerFor(reader, port);
  const message = answerMessageFor(handler);
  const result = await handler.handleClientMessage(message);

  assert.deepEqual(result, {
    type: "question.answer.accepted",
    requestId: message.requestId,
    agentId: message.agentId,
    questionId: message.questionId,
    outcome: "written",
  });
  assert.deepEqual(port.sendKeysCalls, [["node-1", "pane-1", ["Down", "Enter"]]]);
  assert.equal(port.sendTextCalls.length, 0);
});

void test("refuses unavailable and ambiguous menu options without writes", async () => {
  for (const [name, paneText, answer] of [
    ["hidden visible number", CLAUDE_QUESTION_FIXTURE, "4"],
    ["ambiguous prefix", AMBIGUOUS_PREFIX_FIXTURE, "Alpha"],
    ["missing visible numbering", ANSI_MARKED_OPTION_FIXTURE, "Primary path"],
  ] as const) {
    const port = new FakePort(paneText);
    const handler = handlerFor(blockedReader(), port);
    const result = await handler.handleClientMessage(answerMessageFor(handler, paneText, { answer }));
    assert.deepEqual(result, errorResult("request-1", "validation-failed", "Answer does not match an available option", "answer"), name);
    assert.equal(port.sendKeysCalls.length, 0, name);
    assert.equal(port.sendTextCalls.length, 0, name);
  }
});

void test("rebinds completed answers across connections and missing agents without another write", async () => {
  for (const change of ["connection", "missing-agent"] as const) {
    const reader = blockedReader();
    const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
    const leases = answerLeases();
    const handler = handlerFor(reader, port, undefined, undefined, leases);
    const message = answerMessageFor(handler, CLAUDE_QUESTION_FIXTURE, { requestId: "request-A" });
    const firstResult = await handler.handleClientMessage(message);
    const currentCallsAfterFirst = reader.currentCalls;
    let ownerId = ANSWER_OWNER_ID;
    let epoch = message.epoch;
    if (change === "connection") {
      assert.equal(leases.release({ nodeId: "node-1", sessionId: ANSWER_SESSION_ID }, ownerId, epoch, "replay-release").type, "lease.released");
      ownerId = "replay-owner";
      const claim = leases.claim({ nodeId: "node-1", sessionId: ANSWER_SESSION_ID }, ownerId, "replay-claim");
      assert.equal(claim.type, "lease.granted");
      if (claim.type !== "lease.granted") throw new Error("The replay lease was not granted");
      epoch = claim.epoch;
    } else {
      reader.state = undefined;
    }
    const secondResult = await handler.handleClientMessage({ ...message, requestId: "request-B", epoch }, ownerId);
    assert.equal(firstResult.type, "question.answer.accepted", change);
    assert.equal(firstResult.requestId, "request-A", change);
    assert.deepEqual(secondResult, { ...firstResult, requestId: "request-B" }, change);
    assert.equal(port.readPaneCalls, 1, change);
    assert.equal(port.sendKeysCalls.length, 1, change);
    assert.equal(reader.currentCalls, currentCallsAfterFirst, change);
  }
});

void test("rebinds a pending answer replay while writing once", async () => {
  const reader = blockedReader();
  const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
  const leases = answerLeases();
  const handler = handlerFor(reader, port, undefined, undefined, leases);
  const questionId = handler.observeQuestion("node-1", "pane-1", CLAUDE_QUESTION_FIXTURE, "blocked");
  if (questionId === undefined) {
    throw new Error("the answer fixture did not produce an identity");
  }
  const heldRead = deferred<string>();
  port.readPanePromise = heldRead.promise;
  const firstAnswer = handler.handleClientMessage(answerMessage({
    requestId: "request-A",
    questionId,
  }));
  await Promise.resolve();
  assert.equal(port.readPaneCalls, 1);

  const secondAnswer = handler.handleClientMessage({
    ...answerMessage({ requestId: "request-B", questionId }),
  });
  heldRead.resolve(CLAUDE_QUESTION_FIXTURE);

  const [firstResult, secondResult] = await Promise.all([firstAnswer, secondAnswer]);
  assert.equal(firstResult.type, "question.answer.accepted");
  assert.equal(firstResult.requestId, "request-A");
  assert.equal(secondResult.type, "question.answer.accepted");
  assert.equal(secondResult.requestId, "request-B");
  assert.equal(port.sendKeysCalls.length, 1);
});

void test("a prose answer submits one prompt and no text or key writes", async () => {
  const reader = blockedReader();
  const port = new FakePort(TEXT_PROMPT_FIXTURE);
  const handler = handlerFor(reader, port);
  const message = answerMessageFor(handler, TEXT_PROMPT_FIXTURE, { answer: "A custom probe name" });
  const result = await handler.handleClientMessage(message);

  assert.equal(result.type, "question.answer.accepted");
  assert.deepEqual(port.submitPromptCalls, [["node-1", "pane-1", "A custom probe name"]]);
  assert.deepEqual(port.sendTextCalls, []);
  assert.deepEqual(port.sendKeysCalls, []);
});

void test("an admitted option-answer failure remains an unconfirmed-delivery error", async () => {
  const client = new ScriptedAnswerDaemonClient(CLAUDE_QUESTION_FIXTURE, [{
    kind: "admitted-error",
    error: new HerdrDaemonClientError(
      "deadline-exceeded",
      "option write confirmation timed out",
    ),
  }]);
  const handler = scriptedAnswerHandler(client);
  const message = answerMessageFor(handler, CLAUDE_QUESTION_FIXTURE, { answer: "Production" });

  const result = await handler.handleClientMessage(message);

  assert.deepEqual(client.methods, ["pane.read", "pane.send_keys"]);
  assert.deepEqual(
    result,
    errorResult(
      "request-1",
      "delivery-unconfirmed",
      "Answer delivery could not be confirmed: option write confirmation timed out",
    ),
  );
});

void test("keeps the occurrence identity through a transient undefined frame", async () => {
  const reader = blockedReader();
  const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
  const handler = handlerFor(reader, port);

  const firstQuestionId = await handler.questionIdFor("node-1", "agent-1");
  port.paneText = READY_SCREEN_FIXTURE;
  assert.equal(await handler.questionIdFor("node-1", "agent-1"), undefined);
  port.paneText = CLAUDE_QUESTION_FIXTURE;
  const secondQuestionId = await handler.questionIdFor("node-1", "agent-1");

  assert.equal(firstQuestionId?.endsWith(".0"), true);
  assert.equal(secondQuestionId?.endsWith(".0"), true);
  assert.equal(firstQuestionId, secondQuestionId);

  const delayedResult = await handler.handleClientMessage(
    answerMessage({ requestId: "delayed-first", questionId: firstQuestionId ?? "missing" }),
  );
  assert.equal(delayedResult.type, "question.answer.accepted");
  assert.deepEqual(port.sendKeysCalls, [["node-1", "pane-1", ["Down", "Enter"]]]);
});

void test("refuses old question identities after lifecycle or read continuity changes", async () => {
  for (const change of ["working", "missing-agent", "pane", "continuity", "read-failure"] as const) {
    const reader = blockedReader();
    const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
    const handler = handlerFor(reader, port);
    const firstQuestionId = await handler.questionIdFor("node-1", "agent-1");
    assert.ok(firstQuestionId, change);
    if (change === "working" || change === "missing-agent") {
      reader.state = change === "working" ? { paneId: "pane-1", sessionId: ANSWER_SESSION_ID, status: "working" } : undefined;
      assert.equal(await handler.questionIdFor("node-1", "agent-1"), undefined, change);
      reader.state = { paneId: "pane-1", sessionId: ANSWER_SESSION_ID, status: "blocked" };
    } else if (change === "pane") {
      reader.state = { paneId: "pane-2", sessionId: ANSWER_SESSION_ID, status: "blocked" };
    } else if (change === "continuity") {
      handler.loseContinuity("node-1", "pane-1");
    } else {
      port.readPaneErrors.push(new Error("Pane read rejected"));
      await assert.rejects(() => handler.questionIdFor("node-1", "agent-1"), /Pane read rejected/u);
    }
    const nextQuestionId = await handler.questionIdFor("node-1", "agent-1");
    assert.ok(nextQuestionId, change);
    assert.notEqual(nextQuestionId, firstQuestionId, change);
    const result = await handler.handleClientMessage(answerMessage({ questionId: firstQuestionId, answer: "Staging" }));
    assert.deepEqual(result, errorResult("request-1", "question-stale", "The question changed before the answer was applied"), change);
    assert.equal(port.sendKeysCalls.length, 0, change);
    assert.equal(port.sendTextCalls.length, 0, change);
  }
});

void test("a draft typed over a published Codex 0.174.0 question refuses the answer before any write", async () => {
  const tracker = new QuestionIdentityTracker();
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness({ nodeId: "node-1", observer: new RecordingQuestionObserver(tracker) });
    try {
      harness.source.open(1);
      harness.reader.screens.set("pane-1", readPromptFixture("codex-0.174.0-question-12h-ansi.txt"));
      harness.source.emit(agentList([rawAgent("1", { agent: "codex", agent_status: "done" })]));
      await clock.flush();
      const publishedId = lastAgentState(harness.messages, "terminal-1")?.questionId;
      assert.ok(publishedId);
      assert.equal(tracker.observation("node-1", "pane-1")?.questionId, publishedId);
      const draft = readPromptFixture("codex-0.174.0-question-placeholder-draft-ansi.txt");
      assert.equal(recognizeEmptyPrompt(draft, "codex"), false);
      assert.equal(parseInteraction(draft, "codex"), undefined);
      const reader = new FakeReader();
      reader.agentKind = "codex";
      reader.state = { paneId: "pane-1", sessionId: ANSWER_SESSION_ID, status: "done", inputState: "question" };
      const port = new FakePort(draft);
      const result = await handlerFor(reader, port, undefined, tracker)
        .handleClientMessage(answerMessage({ questionId: publishedId, answer: "Spring" }));
      assert.equal(port.readPaneCalls, 1);
      assert.deepEqual(result, errorResult("request-1", "question-stale", "The question changed before the answer was applied"));
      assert.deepEqual([port.sendKeysCalls, port.sendTextCalls, port.submitPromptCalls], [[], [], []]);
    } finally {
      harness.close();
    }
  });
});

export {
  CLAUDE_APPROVAL_FIXTURE,
  CLAUDE_QUESTION_FIXTURE,
  PLAIN_SHELL_FIXTURE,
};



const CODEX_WINDOWS_APPROVAL = readPromptFixture("codex-windows-approval-visible.txt");
const CODEX_APPROVAL_COMMAND = '$ New-Item -ItemType File -Path "$env:TEMP\\cairn-cai2941-approval-probe.txt" -Force | Out-Null';
const CODEX_APPROVAL_CHOICES = [
  "Yes, proceed (y)",
  "Yes, and don't ask again for commands that start with `New-Item -ItemType File -Path \"$env:TEMP\\cairn-cai2941- approval-probe.txt\" -Force | Out-Null` (p)",
  "No, and tell Codex what to do differently (esc)",
];

void test("the captured Windows Codex approval exposes its command and three choices", () => {
  assert.deepEqual(parseInteraction(CODEX_WINDOWS_APPROVAL, "codex"), {
    kind: "approval",
    question: `Would you like to run the following command?\n\n${CODEX_APPROVAL_COMMAND}`,
    options: CODEX_APPROVAL_CHOICES,
    selectedOptionIndex: 0,
  });
  assert.deepEqual(parseInteraction(readPromptFixture("codex-windows-approval-ansi.txt"), "codex"), parseInteraction(CODEX_WINDOWS_APPROVAL, "codex"));
  assert.equal(parseInteraction(CODEX_WINDOWS_APPROVAL, "claude"), undefined);
  assert.equal(parseInteraction(readPromptFixture("codex-mac-approval-ansi.txt"), "codex"), undefined);
  assert.equal(parseInteraction(PLAIN_SHELL_FIXTURE, "codex"), undefined);
});

for (const [choiceIndex, choice] of CODEX_APPROVAL_CHOICES.entries()) {
  void test(`answering captured Codex approval choice ${choiceIndex + 1} sends navigation and Enter`, async () => {
    const reader = blockedReader();
    reader.agentKind = "codex";
    const port = new FakePort(CODEX_WINDOWS_APPROVAL);
    const handler = handlerFor(reader, port);
    const questionId = handler.observeQuestion("node-1", "pane-1", CODEX_WINDOWS_APPROVAL, "blocked", "codex");
    assert.ok(questionId);
    const message = answerMessage({ questionId, answer: choice });
    assert.deepEqual(await handler.handleClientMessage(message), {
      type: "question.answer.accepted",
      requestId: message.requestId,
      agentId: message.agentId,
      questionId,
      outcome: "written",
    });
    assert.deepEqual(port.sendKeysCalls, [["node-1", "pane-1", [...Array<string>(choiceIndex).fill("Down"), "Enter"]]]);
    assert.deepEqual(port.sendTextCalls, []);
  });
}

void test("refuses changed Codex approval commands without writes", async () => {
  for (const [name, originalCommand, changedCommand] of [
    ["arguments", CODEX_APPROVAL_COMMAND, CODEX_APPROVAL_COMMAND + " ; Write-Output done"],
    ["blank rows", '$ Write-Output "alpha\n\nbeta"', '$ Write-Output "alpha\nbeta"'],
    ["quoted indentation", '$ Write-Output "alpha\n    beta"', '$ Write-Output "alpha\n  beta"'],
  ]) {
    const originalScreen = CODEX_WINDOWS_APPROVAL.replace(CODEX_APPROVAL_COMMAND, originalCommand);
    const changedScreen = CODEX_WINDOWS_APPROVAL.replace(CODEX_APPROVAL_COMMAND, changedCommand);
    const reader = blockedReader();
    reader.agentKind = "codex";
    const port = new FakePort(originalScreen);
    const handler = handlerFor(reader, port);
    const questionId = handler.observeQuestion("node-1", "pane-1", originalScreen, "blocked", "codex");
    assert.ok(questionId, name);
    port.paneText = changedScreen;
    const message = answerMessage({ questionId, answer: "1" });
    assert.deepEqual(await handler.handleClientMessage(message), errorResult(message.requestId, "question-stale", "The question changed before the answer was applied"), name);
    assert.deepEqual(port.sendKeysCalls, [], name);
    assert.deepEqual(port.sendTextCalls, [], name);
  }
});

const QUEUED_SHORT_QUESTION = "Which mode should the lane start in?";
const QUEUED_SHORT_OPTIONS = ["Start at mode 3", "Keep mode 1"];
const QUEUED_LONG_QUESTION = "Which rollout order should the migration lane use, given that the staging database is shared with two other lanes and the production window opens on Friday?";
const QUEUED_LONG_OPTIONS = [
  "Staging first: Run it on staging, verify, then production.",
  "Production first: Skip staging and go straight to production.",
  "Split by table: Move the small tables first and the large ones after the window opens.",
];
const QUEUED_SHORT_COLLAPSED = readPromptFixture("codex-0.162.1-queued-question-collapsed-plain.txt");
const QUEUED_FOOTER_ONLY = readPromptFixture("codex-0.162.1-windows-queued-question-footer-only-plain.txt");

void test("a folded Codex question survives the spinner frame and changing heading", () => {
  const activeRow = readFileSync(new URL("./fixtures/stop/codex-0.179.0-working-plain.txt", import.meta.url), "utf8")
    .split(/\r?\n/u).find((row) => row.startsWith("◦ Working"));
  assert.ok(activeRow);
  const screen = QUEUED_FOOTER_ONLY.replace(/^• (?:Working|Waiting for background terminal) \([^\n]+$/mu,
    activeRow.replace("Working", "Mapping the app structure"));
  assert.notEqual(screen, QUEUED_FOOTER_ONLY);
  assert.deepEqual(parseInteraction(screen, "codex"), parseInteraction(QUEUED_FOOTER_ONLY, "codex"));
});

void test("a folded Codex question survives a clipped status line", () => {
  const screen = QUEUED_FOOTER_ONLY.replace(/(esc to interrupt\))[^\n]*/u, "$1…");
  const original = parseInteraction(QUEUED_FOOTER_ONLY, "codex");
  assert.ok(original);
  assert.notEqual(screen, QUEUED_FOOTER_ONLY);
  assert.deepEqual(parseInteraction(screen, "codex"), original);
});
const QUEUED_WINDOWS_OPEN = readPromptFixture("codex-0.162.1-windows-queued-question-open-plain.txt");

void test("both ticking footer rows preserve the question identity, including the background terminal suffix", () => {
  const original = parseInteraction(QUEUED_FOOTER_ONLY, "codex");
  assert.ok(original);
  fc.assert(fc.property(fc.integer({ min: 1, max: 999 }), fc.integer({ min: 1, max: 999 }), (workingSeconds, questionSeconds) => {
    const screen = QUEUED_FOOTER_ONLY
      .replace(/\((?:\d+m )?\d+s \u2022 esc to interrupt\)/u, `(${workingSeconds}s \u2022 esc to interrupt)`)
      .replace(/\? 1 question(?: \u00b7 [^\n]*)?/u, `? 1 question \u00b7 ${questionSeconds}s`);
    const parsed = parseInteraction(screen, "codex");
    assert.deepEqual(parsed, original);
    assert.ok(parsed);
    assert.equal(questionIdentity(parsed), questionIdentity(original));
  }));
});
const QUEUED_SHORT_OPEN = readPromptFixture("codex-0.162.1-queued-question-open-plain.txt");
const QUEUED_LONG_COLLAPSED = readPromptFixture("codex-0.162.1-queued-question-long-collapsed-plain.txt");
const QUEUED_LONG_OPEN = readPromptFixture("codex-0.162.1-queued-question-long-open-plain.txt");

const QUEUED_QUESTION_FIXTURES = [
  { name: "short collapsed", ansi: "codex-0.162.1-queued-question-collapsed-ansi.txt", plain: "codex-0.162.1-queued-question-collapsed-plain.txt", question: QUEUED_SHORT_QUESTION, options: QUEUED_SHORT_OPTIONS, selectedOptionIndex: undefined },
  { name: "short open", ansi: "codex-0.162.1-queued-question-open-ansi.txt", plain: "codex-0.162.1-queued-question-open-plain.txt", question: QUEUED_SHORT_QUESTION, options: QUEUED_SHORT_OPTIONS, selectedOptionIndex: 0 },
  { name: "long collapsed", ansi: "codex-0.162.1-queued-question-long-collapsed-ansi.txt", plain: "codex-0.162.1-queued-question-long-collapsed-plain.txt", question: QUEUED_LONG_QUESTION, options: QUEUED_LONG_OPTIONS, selectedOptionIndex: undefined },
  { name: "long open", ansi: "codex-0.162.1-queued-question-long-open-ansi.txt", plain: "codex-0.162.1-queued-question-long-open-plain.txt", question: QUEUED_LONG_QUESTION, options: QUEUED_LONG_OPTIONS, selectedOptionIndex: 0 },
];

for (const fixture of QUEUED_QUESTION_FIXTURES) {
  void test(`the captured ${fixture.name} Codex queued question parses with its text and options`, () => {
    const expected = {
      kind: "question",
      question: fixture.question,
      options: fixture.options,
      ...(fixture.selectedOptionIndex === undefined ? {} : { selectedOptionIndex: fixture.selectedOptionIndex }),
    };
    assert.deepEqual(parseInteraction(readPromptFixture(fixture.plain), "codex"), expected);
    assert.deepEqual(parseInteraction(readPromptFixture(fixture.ansi), "codex"), expected);
    assert.equal(parseInteraction(readPromptFixture(fixture.plain), "claude"), undefined);
  });
}

class QueuedQuestionPort extends FakePort {
  public readonly openedScreen: string;

  public constructor(collapsedScreen: string, openedScreen: string) {
    super(collapsedScreen);
    this.openedScreen = openedScreen;
  }

  public override sendKeys(request: AnswerWriteRequest, keys: readonly string[]): Promise<AnswerWriteOutcome> {
    if (keys.includes("shift+left")) {
      this.paneText = this.openedScreen;
    }
    return super.sendKeys(request, keys);
  }
}

function codexQueuedHandler(port: FakePort, firstScreen: string) {
  const reader = blockedReader();
  reader.agentKind = "codex";
  const handler = handlerFor(reader, port);
  const questionId = handler.observeQuestion("node-1", "pane-1", firstScreen, "blocked", "codex");
  assert.ok(questionId);
  return { handler, questionId };
}

void test("an explicit open sends one shift+left, reads the question, then answers through the existing path", async () => {
  const port = new QueuedQuestionPort(QUEUED_FOOTER_ONLY, QUEUED_WINDOWS_OPEN);
  const { handler, questionId } = codexQueuedHandler(port, QUEUED_FOOTER_ONLY);
  const message = answerMessage({ questionId, answer: "Open", open: true });
  const opened = await handler.handleClientMessage(message);
  assert.equal(opened.type, "question.answer.accepted");
  assert.deepEqual(port.sendKeysCalls, [["node-1", "pane-1", ["shift+left"]]]);
  const openedId = await handler.questionIdFor("node-1", "agent-1");
  assert.ok(openedId);
  assert.notEqual(openedId, questionId);
  const answered = await handler.handleClientMessage(answerMessage({ questionId: openedId, answer: "Green" }));
  assert.equal(answered.type, "question.answer.accepted");
  assert.deepEqual(port.sendKeysCalls, [["node-1", "pane-1", ["shift+left"]], ["node-1", "pane-1", ["Down", "Enter"]]]);
  assert.deepEqual(port.sendTextCalls, []);
  assert.deepEqual(port.submitPromptCalls, []);
  assert.ok(port.readPaneCalls >= 4);
});

void test("opens collapsed Codex questions and selects their visible options", async () => {
  for (const [answer, collapsed, opened, keysAfterOpen] of [
    ["Start at mode 3", QUEUED_SHORT_COLLAPSED, QUEUED_SHORT_OPEN, ["Enter"]],
    ["2", QUEUED_SHORT_COLLAPSED, QUEUED_SHORT_OPEN, ["Down", "Enter"]],
    ["keep mode 1", QUEUED_SHORT_COLLAPSED, QUEUED_SHORT_OPEN, ["Down", "Enter"]],
    ["Split by table", QUEUED_LONG_COLLAPSED, QUEUED_LONG_OPEN, ["Down", "Down", "Enter"]],
  ] as const) {
    const port = new QueuedQuestionPort(collapsed, opened);
    const { handler, questionId } = codexQueuedHandler(port, collapsed);
    const message = answerMessage({ questionId, answer });
    assert.deepEqual(await handler.handleClientMessage(message), {
      type: "question.answer.accepted",
      requestId: message.requestId,
      agentId: message.agentId,
      questionId,
      outcome: "written",
    }, answer);
    assert.deepEqual(port.sendKeysCalls, [
      ["node-1", "pane-1", ["shift+left"]],
      ["node-1", "pane-1", [...keysAfterOpen]],
    ], answer);
    assert.deepEqual(port.sendTextCalls, [], answer);
    assert.deepEqual(port.submitPromptCalls, [], answer);
  }
});

void test("a different question behind the opened rows gets shift+left but never the choice", async () => {
  const port = new QueuedQuestionPort(QUEUED_SHORT_COLLAPSED, QUEUED_LONG_OPEN);
  const { handler, questionId } = codexQueuedHandler(port, QUEUED_SHORT_COLLAPSED);
  const message = answerMessage({ questionId, answer: "1" });
  assert.deepEqual(await handler.handleClientMessage(message), errorResult(message.requestId, "question-stale", "The question changed before the answer was applied"));
  assert.deepEqual(port.sendKeysCalls, [["node-1", "pane-1", ["shift+left"]]]);
});



class HeldAnswerPort extends FakePort {
  readonly #writeStarted = deferred<void>();
  #releaseWrite: (() => void) | undefined;

  public waitForWrite(): Promise<void> {
    return this.#writeStarted.promise;
  }

  public releaseWrite(): void {
    this.#releaseWrite?.();
  }

  public override sendKeys(
    request: AnswerWriteRequest,
    keys: readonly string[],
  ): Promise<AnswerWriteOutcome> {
    this.sendKeysCalls.push([request.nodeId, request.paneId, [...keys]]);
    this.#writeStarted.resolve();
    return new Promise<AnswerWriteOutcome>((resolve) => {
      this.#releaseWrite = () => {
        const verdict = request.admission.admit();
        resolve(verdict.kind === "ok"
          ? { kind: "written" }
          : { kind: "admission-refused", verdict });
      };
    });
  }
}

void test("a lease transferred while the answer write is held writes no keys", async () => {
  const reader = blockedReader();
  const leases = answerLeases();
  const port = new HeldAnswerPort(CLAUDE_QUESTION_FIXTURE);
  const handler = new TestQuestionAnswerHandler({
    reader,
    leases,
    port,
  });
  const questionId = handler.observeQuestion("node-1", "pane-1", CLAUDE_QUESTION_FIXTURE, "blocked");
  if (questionId === undefined) {
    throw new Error("the answer fixture did not produce an identity");
  }

  const pendingAnswer = handler.handleClientMessage(answerMessage({ questionId }));
  await port.waitForWrite();
  const release = leases.release(
    { nodeId: "node-1", sessionId: ANSWER_SESSION_ID },
    ANSWER_OWNER_ID,
    1,
    "answer-release",
  );
  assert.equal(release.type, "lease.released");
  const replacementClaim = leases.claim(
    { nodeId: "node-1", sessionId: ANSWER_SESSION_ID },
    "replacement-owner",
    "replacement-claim",
  );
  assert.equal(replacementClaim.type, "lease.granted");
  port.releaseWrite();

  assert.deepEqual(
    await pendingAnswer,
    errorResult(
      "request-1",
      "stale-owner",
      "Answer epoch 1 is stale for session session-1 on node node-1; current owner is replacement-owner and current epoch is 2",
    ),
  );
  assert.equal(port.sendKeysCalls.length, 1);
});

void test("an answer is refused before any read or write while the feed shows an unknown input state", async () => {
  for (const inputState of ["unknown", "blocked", "waiting"] as const) {
    const reader = blockedReader();
    const port = new FakePort(TEXT_PROMPT_FIXTURE);
    const handler = handlerFor(reader, port);
    const message = answerMessageFor(handler, TEXT_PROMPT_FIXTURE, { answer: "probe name" });
    reader.state = { paneId: "pane-1", sessionId: ANSWER_SESSION_ID, status: "blocked", inputState };

    assert.deepEqual(
      await handler.handleClientMessage(message),
      errorResult("request-1", "question-stale", "The agent's input state is not a question read from its screen"),
      inputState,
    );
    assert.deepEqual(port.sendTextCalls, [], inputState);
    assert.equal(port.sendKeysCalls.length, 0, inputState);
  }
});

function confirmationCase(
  afterPrompt: (port: FakePort) => void,
  initialPane = CODEX_PROSE_QUESTION_FIXTURE,
  answer = "Alpha",
  agentKind: "codex" | "claude" = "codex",
) {
  const reader = blockedReader();
  reader.agentKind = agentKind;
  const leases = answerLeases();
  const port = new FakePort(initialPane);
  port.afterPrompt = () => afterPrompt(port);
  let now = 0;
  const timers: Array<{ due: number; fire: () => void; cancelled: boolean }> = [];
  const pollScheduled = deferred<void>();
  const handler = new TestQuestionAnswerHandler({
    reader, port, leases, confirmationTimeoutMs: 100,
    confirmationPollIntervalMs: 10, clock: () => now,
    timer: (callback, delayMs) => {
      const entry = { due: now + delayMs, fire: callback, cancelled: false };
      timers.push(entry);
      if (delayMs === 10) pollScheduled.resolve();
      return () => { entry.cancelled = true; };
    },
  });
  const questionId = handler.observeQuestion("node-1", "pane-1", initialPane, "blocked", agentKind);
  assert.ok(questionId);
  const message = answerMessage({ questionId, answer });
  return { handler, port, reader, leases, message, pollScheduled: pollScheduled.promise, advance: (milliseconds: number) => {
    now += milliseconds;
    for (const entry of [...timers]) {
      if (!entry.cancelled && entry.due <= now) {
        entry.cancelled = true;
        entry.fire();
      }
    }
  } };
}

void test("a newly submitted answer above an empty Codex composer confirms written on Mac and Windows captures", async () => {
  for (const [fileName, answer] of [
    ["codex-mac-submitted-2260-ansi.txt", "Summer"],
    ["codex-windows-submitted-2260-ansi.txt", "Charlie"],
  ]) {
    assert.ok(fileName !== undefined && answer !== undefined);
    const context = confirmationCase((port) => { port.paneText = readFixture(fileName); },
      CODEX_PROSE_QUESTION_FIXTURE, answer);
    const result = await context.handler.handleClientMessage(context.message);
    assert.equal(result.type, "question.answer.accepted");
    assert.equal(result.outcome, "written", fileName);
    assert.equal(context.port.submitPromptCalls.length, 1);
    assert.deepEqual(context.port.sendTextCalls, []);
    assert.deepEqual(context.port.sendKeysCalls, []);
  }
});

void test("the answer remaining in the captured composer with or without a trailing newline expires as partial delivery", async () => {
  for (const fileName of ["codex-mac-unsent-2260-ansi.txt", "codex-windows-unsent-2260-ansi.txt"]) {
    const context = confirmationCase((port) => { port.paneText = readFixture(fileName); });
    const pending = context.handler.handleClientMessage(context.message);
    await Promise.race([context.pollScheduled, pending]);
    context.advance(100);
    assert.deepEqual(await pending, partialDeliveryResult("request-1", context.message));
    assert.deepEqual(await context.handler.handleClientMessage({ ...context.message, requestId: "request-2" }),
      partialDeliveryResult("request-2", context.message));
    assert.equal(context.port.submitPromptCalls.length, 1);
  }
});

void test("a confirmation read rejecting after the deadline produces no unhandled rejection", async () => {
  const read = deferred<string>();
  const lateError = new Error("confirmation read rejected after deadline");
  const unhandled: unknown[] = [];
  const captureUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", captureUnhandled);
  try {
    const context = confirmationCase((port) => { port.readPanePromise = read.promise; });
    const pending = context.handler.handleClientMessage(context.message);
    await context.port.confirmationRead.promise;
    context.advance(100);
    assert.deepEqual(await pending, partialDeliveryResult("request-1", context.message));
    read.reject(lateError);
    await new Promise<void>((resolveTurn) => { setImmediate(resolveTurn); });
    assert.deepEqual(unhandled, []);
    assert.deepEqual(await context.handler.handleClientMessage({ ...context.message, requestId: "request-2" }),
      partialDeliveryResult("request-2", context.message));
    assert.equal(context.port.submitPromptCalls.length, 1);
  } finally {
    process.removeListener("unhandledRejection", captureUnhandled);
  }
});

void test("a submitted Claude answer above its empty composer confirms delivery on both captured layouts", async () => {
  const initialPane = [INTERACTION_RULE, "? What should the probe be called?", "> _", "Enter to submit"].join("\n");
  for (const fileName of ["claude-mac-idle.txt", "claude-windows-idle.txt"]) {
    const composer = readFileSync(new URL(`./fixtures/prompt/${fileName}`, import.meta.url), "utf8");
    const context = confirmationCase((port) => { port.paneText = "❯ Alpha\n\n" + composer; }, initialPane, "Alpha", "claude");
    const result = await context.handler.handleClientMessage(context.message);
    assert.equal(result.type, "question.answer.accepted");
    assert.equal(result.outcome, "written", fileName);
  }
});

void test("Claude empty prompts accept footer notices only after a real mode footer", () => {
  const footer = "⏵⏵ auto mode on (shift+tab to cycle)";
  const notices = ["✔ Update installed · Restart to apply", "✔ Update installed · /restart to apply", "New notice"];
  for (const notice of notices) {
    const screen = [INTERACTION_RULE, "❯", INTERACTION_RULE, `${footer}      ${notice}`].join("\n");
    assert.equal(recognizeEmptyPrompt(screen, "claude"), true, notice);
    assert.equal(recognizeEmptyPrompt(screen.replace("❯", "❯ draft"), "claude"), false);
    for (const invalidFooter of [notice, `auto mode on      ${notice}`, `⏵⏵ auto mode onward      ${notice}`]) {
      assert.equal(recognizeEmptyPrompt(screen.replace(`${footer}      ${notice}`, invalidFooter), "claude"), false);
    }
  }
});

void test("Claude Code 2.1.289 live screens only recognize its empty composer", () => {
  const captures = [
    {
      name: "idle empty composer",
      fixture: "live-boxes/claude-2.1.289-idle-box-ansi.txt",
      expectedEmpty: true,
    },
    {
      name: "Bash permission prompt",
      fixture: "live-boxes/claude-2.1.289-permission-ls-ansi.txt",
      expectedEmpty: false,
    },
    {
      name: "Bash permission prompt with a warning box",
      fixture: "live-boxes/claude-2.1.289-permission-warning-ansi.txt",
      expectedEmpty: false,
    },
    {
      name: "/model picker",
      fixture: "live-boxes/claude-2.1.289-model-picker-ansi.txt",
      expectedEmpty: false,
    },
    {
      name: "? shortcuts panel",
      fixture: "live-boxes/claude-2.1.289-shortcuts-ansi.txt",
      expectedEmpty: false,
    },
  ];

  for (const capture of captures) {
    assert.equal(
      recognizeEmptyPrompt(readPromptFixture(capture.fixture), "claude"),
      capture.expectedEmpty,
      capture.name,
    );
  }
});

void test("a resting Claude prompt whose upper border carries the effort label is recognized empty", () => {
  const screen = readPromptFixture("claude-effort-label-idle-plain.txt");
  const rows = screen.split("\n");
  const lowerRuleIndex = rows.findIndex((row, index) => index > 2 && row.startsWith("──────────"));
  const lowerRule = rows[lowerRuleIndex] ?? "";
  assert.equal(recognizeEmptyPrompt(screen, "claude"), true, "captured resting prompt");
  assert.equal(
    recognizeEmptyPrompt(screen.replace(lowerRule, lowerRule.slice(1)), "claude"),
    false,
    "lower border one cell narrower",
  );
  assert.equal(recognizeEmptyPrompt(screen.replace("\n❯\n", "\n❯ draft\n"), "claude"), false, "typed input");
  const labeledLower = [...rows];
  labeledLower[lowerRuleIndex] = rows[lowerRuleIndex - 2] ?? "";
  assert.equal(recognizeEmptyPrompt(labeledLower.join("\n"), "claude"), false, "label on the lower border");
});

const FREE_TEXT_MENU_FIXTURE = readPromptFixture("claude-free-text-menu-cursor-first-plain.txt");
const FREE_TEXT_MENU_ANSI_FIXTURE = readPromptFixture("claude-free-text-menu-cursor-first-ansi.txt");
const FREE_TEXT_ROW_SELECTED_FIXTURE = readPromptFixture(
  "claude-free-text-menu-cursor-free-text-plain.txt",
);
const FREE_TEXT_ROW_SELECTED_ANSI_FIXTURE = readPromptFixture(
  "claude-free-text-menu-cursor-free-text-ansi.txt",
);
const FREE_TEXT_TYPED_FIXTURE = readPromptFixture("claude-free-text-menu-free-text-typed-plain.txt");
const FREE_TEXT_TYPED_ANSI_FIXTURE = readPromptFixture("claude-free-text-menu-free-text-typed-ansi.txt");
const CLAUDE_IDLE_FIXTURE = readPromptFixture("claude-mac-idle.txt");

type MenuWriteStep = "written" | "unconfirmed" | "refused" | "throws";

/**
 * A pane that redraws as each write lands: screensAfterWrite[n] is what a read shows after write n
 * succeeds. steps[n] decides write n's outcome, so a test can fail any one write. Like the real
 * transport, each write runs its fence's admission first and writes nothing when it refuses.
 */
class MenuPort extends FakePort {
  public readonly writes: Array<readonly ["keys", readonly string[]] | readonly ["text", string]> = [];
  public afterWrite: ((writeIndex: number) => void) | undefined;
  public beforeWrite: ((writeIndex: number) => void) | undefined;
  public beforeRead: (() => void) | undefined;
  public readonly readScript: string[] = [];
  readonly #screensAfterWrite: readonly string[];
  readonly #steps: readonly MenuWriteStep[];

  public constructor(
    initialScreen: string,
    screensAfterWrite: readonly string[] = [],
    steps: readonly MenuWriteStep[] = [],
  ) {
    super(initialScreen);
    this.#screensAfterWrite = screensAfterWrite;
    this.#steps = steps;
  }

  public override readPane(nodeId: string, paneId: string, lines: number): Promise<string> {
    this.beforeRead?.();
    const scriptedScreen = this.readScript.shift();
    if (scriptedScreen !== undefined) {
      this.paneText = scriptedScreen;
    }
    return super.readPane(nodeId, paneId, lines);
  }

  public override sendKeys(request: AnswerWriteRequest, keys: readonly string[]): Promise<AnswerWriteOutcome> {
    return this.#settle(request, ["keys", [...keys]]);
  }

  public override sendText(request: AnswerWriteRequest, text: string): Promise<AnswerWriteOutcome> {
    return this.#settle(request, ["text", text]);
  }

  #settle(
    request: AnswerWriteRequest,
    write: readonly ["keys", readonly string[]] | readonly ["text", string],
  ): Promise<AnswerWriteOutcome> {
    const writeIndex = this.writes.length;
    this.beforeWrite?.(writeIndex);
    const verdict = request.admission.admit();
    if (verdict.kind !== "ok") {
      return Promise.resolve({ kind: "admission-refused", verdict });
    }
    this.writes.push(write);
    const step = this.#steps[writeIndex] ?? "written";
    if (step === "throws") {
      return Promise.reject(new Error("machine-not-connected"));
    }
    if (step === "refused") {
      return Promise.resolve({ kind: "admission-refused", verdict: { kind: "no-lease" } });
    }
    if (step === "unconfirmed") {
      return Promise.resolve({ kind: "delivery-unconfirmed", message: "socket closed" });
    }
    const nextScreen = this.#screensAfterWrite[writeIndex];
    if (nextScreen !== undefined) {
      this.paneText = nextScreen;
    }
    this.afterWrite?.(writeIndex);
    return Promise.resolve({ kind: "written" });
  }
}

/** A handler whose screen waits run on a stepped clock: each poll advances it, none sleeps. */
function steppedHandler(
  port: FakePort,
  reader = blockedReader(),
  clock: { now: number } = { now: 0 },
): TestQuestionAnswerHandler {
  return new TestQuestionAnswerHandler({
    reader,
    port,
    leases: answerLeases(),
    confirmationTimeoutMs: 100,
    confirmationPollIntervalMs: 10,
    clock: () => clock.now,
    timer: (callback, delayMs) => {
      clock.now += delayMs;
      queueMicrotask(callback);
      return () => undefined;
    },
  });
}

function freeTextMessageFor(
  handler: QuestionAnswerHandler,
  paneText: string,
  overrides: Partial<AgentQuestionAnswerMessage> = {},
): AgentQuestionAnswerMessage {
  return answerMessageFor(handler, paneText, { answer: "green please", freeText: true, ...overrides });
}

const STALE_MENU = errorResult("request-1", "question-stale", "The menu changed before the answer was typed");

void test("reads Claude's free-text row on every measured screen as one question", () => {
  const screens = [
    FREE_TEXT_MENU_FIXTURE,
    FREE_TEXT_MENU_ANSI_FIXTURE,
    FREE_TEXT_ROW_SELECTED_FIXTURE,
    FREE_TEXT_ROW_SELECTED_ANSI_FIXTURE,
    FREE_TEXT_TYPED_FIXTURE,
    FREE_TEXT_TYPED_ANSI_FIXTURE,
  ];
  const interactions = screens.map((screen) => requireInteraction(screen));
  for (const interaction of interactions) {
    assert.deepEqual(interaction.options, ["Red Red", "Blue Blue", "Type something.", "Chat about this"]);
    assert.equal(acceptsFreeText(interaction), true);
  }
  assert.equal(new Set(interactions.map((interaction) => questionIdentity(interaction))).size, 1);
  assert.deepEqual(interactions.map((interaction) => interaction.selectedOptionIndex), [0, 0, 2, 2, 2, 2]);
});
const FULL_WIDTH_DRAFT_ANSI = readPromptFixture("claude-free-text-full-width-question-draft-ansi.txt");

void test("refuses free-text answers into fields that already hold drafts", async () => {
  for (const screen of [FULL_WIDTH_DRAFT_ANSI, FREE_TEXT_TYPED_FIXTURE]) {
    const port = new MenuPort(screen);
    const handler = steppedHandler(port);
    assert.deepEqual(await handler.handleClientMessage(freeTextMessageFor(handler, screen)),
      errorResult("request-1", "validation-failed", "The question's text field already has text", "answer"));
    assert.deepEqual(port.writes, []);
  }
});

void test("a free-text answer moves to Type something, types, then submits with Enter", async () => {
  const port = new MenuPort(FREE_TEXT_MENU_FIXTURE, [FREE_TEXT_ROW_SELECTED_FIXTURE, FREE_TEXT_TYPED_FIXTURE]);
  const handler = steppedHandler(port);
  const message = freeTextMessageFor(handler, FREE_TEXT_MENU_FIXTURE);
  const result = await handler.handleClientMessage(message);

  assert.deepEqual(result, {
    type: "question.answer.accepted",
    requestId: message.requestId,
    agentId: message.agentId,
    questionId: message.questionId,
    outcome: "written",
  });
  assert.deepEqual(port.writes, [
    ["keys", ["Down", "Down"]],
    ["text", "green please"],
    ["keys", ["Enter"]],
  ]);
  assert.equal(port.submitPromptCalls.length, 0);
});

void test("a menu closed before the text receives no text and no Enter", async () => {
  const port = new MenuPort(FREE_TEXT_MENU_FIXTURE, [CLAUDE_IDLE_FIXTURE]);
  const handler = steppedHandler(port);
  const result = await handler.handleClientMessage(freeTextMessageFor(handler, FREE_TEXT_MENU_FIXTURE));

  assert.deepEqual(result, STALE_MENU);
  assert.deepEqual(port.writes, [["keys", ["Down", "Down"]]]);
});

for (const [change, changedScreen] of [
  ["a draft edited after its proof", FREE_TEXT_TYPED_FIXTURE.replace("❯ 3. green please", "❯ 3. green please too")],
  ["a cursor moved off the draft after its proof", FREE_TEXT_TYPED_FIXTURE
    .replace("❯ 3. green please", "  3. green please")
    .replace("  1. Red", "❯ 1. Red")],
] as const) {
  void test(`${change} stops the Enter at the write fence and reports partial delivery`, async () => {
    const port = new MenuPort(FREE_TEXT_MENU_FIXTURE, [FREE_TEXT_ROW_SELECTED_FIXTURE, FREE_TEXT_TYPED_FIXTURE]);
    const handler = steppedHandler(port);
    const message = freeTextMessageFor(handler, FREE_TEXT_MENU_FIXTURE);
    port.beforeWrite = (writeIndex) => {
      if (writeIndex === 2) {
        port.paneText = changedScreen;
        handler.observeQuestion("node-1", "pane-1", changedScreen, "blocked");
      }
    };
    const result = await handler.handleClientMessage(message);

    assert.deepEqual(result, partialDeliveryResult("request-1", message));
    assert.deepEqual(port.writes, [["keys", ["Down", "Down"]], ["text", "green please"]]);
  });
}

void test("reports partial delivery after a failed text or Enter write without retrying", async () => {
  for (const [name, steps, expectedWrites] of [
    ["Enter throws", ["written", "written", "throws"], [["keys", ["Down", "Down"]], ["text", "green please"], ["keys", ["Enter"]]]],
    ["text throws", ["written", "throws"], [["keys", ["Down", "Down"]], ["text", "green please"]]],
    ["Enter refused", ["written", "written", "refused"], [["keys", ["Down", "Down"]], ["text", "green please"], ["keys", ["Enter"]]]],
    ["text unconfirmed", ["written", "unconfirmed"], [["keys", ["Down", "Down"]], ["text", "green please"]]],
  ] as const) {
    const port = new MenuPort(FREE_TEXT_MENU_FIXTURE, [FREE_TEXT_ROW_SELECTED_FIXTURE, FREE_TEXT_TYPED_FIXTURE], steps);
    const handler = steppedHandler(port);
    const message = freeTextMessageFor(handler, FREE_TEXT_MENU_FIXTURE);
    assert.deepEqual(await handler.handleClientMessage(message), partialDeliveryResult("request-1", message), name);
    assert.deepEqual(await handler.handleClientMessage(message), partialDeliveryResult("request-1", message), name);
    assert.deepEqual(port.writes, expectedWrites, name);
  }
});

void test("refuses marked free text on questions without a text field", async () => {
  for (const [screen, answer, agentKind] of [
    [CLAUDE_QUESTION_FIXTURE, "green please", "claude"],
    [CLAUDE_APPROVAL_FIXTURE, "green please", "claude"],
    [CODEX_PROSE_QUESTION_FIXTURE, "Alpha", "codex"],
    [CLAUDE_QUESTION_FIXTURE, "Production", "claude"],
    [CODEX_STRUCTURED_QUESTION_FIXTURE, "main Use the repository's main branch.", "codex"],
  ] as const) {
    const reader = blockedReader();
    reader.agentKind = agentKind;
    const port = new FakePort(screen);
    const handler = steppedHandler(port, reader);
    const questionId = handler.observeQuestion("node-1", "pane-1", screen, "blocked", agentKind);
    assert.ok(questionId);
    const message = answerMessage({ questionId, answer, freeText: true });
    assert.deepEqual(await handler.handleClientMessage(message),
      errorResult("request-1", "validation-failed", "This question has no free-text option", "answer"));
    assert.deepEqual(port.sendKeysCalls, []);
    assert.deepEqual(port.sendTextCalls, []);
    assert.deepEqual(port.submitPromptCalls, []);
  }
});

/** Claude Code 2.1.294 captures: the menu, the cursor on its field, and drafts typed with pane.send_text. */
const CURRENT_FREE_TEXT_SCREENS = (["plain", "ansi"] as const).map((format) => ({
  format,
  first: readPromptFixture(`claude-2.1.294-free-text-first-${format}.txt`),
  fieldSelected: readPromptFixture(`claude-2.1.294-free-text-field-selected-${format}.txt`),
  threeLines: readPromptFixture(`claude-2.1.294-free-text-three-lines-${format}.txt`),
  blankLine: readPromptFixture(`claude-2.1.294-free-text-blank-line-${format}.txt`),
}));

for (const screens of CURRENT_FREE_TEXT_SCREENS) {

  void test(`free text that exactly names an option picks that option (${screens.format})`, async () => {
    for (const answer of ["Blue", "blue", "  BLUE  "]) {
      const port = new MenuPort(screens.first);
      const handler = steppedHandler(port);
      const result = await handler.handleClientMessage(freeTextMessageFor(handler, screens.first, { answer }));

      assert.equal(result.type, "question.answer.accepted", answer);
      assert.deepEqual(port.writes, [["keys", ["Down", "Enter"]]], answer);
    }
  });
}




/** Answer lines that read like menu chrome, plus plain words, so typed text can mimic the screen. */
const draftWord = fc.constantFrom("alpha", "bravo", "teal", "green", "fox", "lamp", "river", "stone", "maple", "quiet");
const draftLine = fc.oneof(
  { weight: 4, arbitrary: fc.array(draftWord, { minLength: 1, maxLength: 3 }).map((words) => words.join(" ")) },
  { weight: 1, arbitrary: fc.constantFrom("--------", "2. Blue", "Tip: teal", "Enter to select · Esc to cancel") },
  { weight: 1, arbitrary: draftWord.map((word) => `  ${word}`) },
  { weight: 1, arbitrary: draftWord.map((word) => `${word}  `) },
  { weight: 1, arbitrary: fc.constant("") },
);
/** One to four lines, trimmed at both ends as both web composers trim an answer. */
const draftAnswer = fc.array(draftLine, { minLength: 1, maxLength: 4 })
  .map((lines) => lines.join("\n").trim())
  .filter((answer) => answer.length > 0);

/** Rows a terminal draws for chrome or stray text, inserted anywhere on the screen. */
const strayRow = fc.constantFrom("     --------", "--------", "     2. Blue", "     Tip: teal", "Enter to select · Esc to cancel", "     leftover", "");

type ScreenChange =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "insert-row"; at: number; row: string }>
  | Readonly<{ kind: "remove-blank-row" | "add-space" | "remove-space" | "change-character"; pick: number; offset: number }>;

const screenChange: fc.Arbitrary<ScreenChange> = fc.oneof(
  fc.constant({ kind: "none" as const }),
  fc.record({ kind: fc.constant("insert-row" as const), at: fc.nat(), row: strayRow }),
  fc.record({
    kind: fc.constantFrom("remove-blank-row" as const, "add-space" as const, "remove-space" as const, "change-character" as const),
    pick: fc.nat(),
    offset: fc.nat(),
  }),
);

/** Character offsets in each row where the change can act and still show on screen. */
function changeSites(rows: readonly string[], kind: ScreenChange["kind"]): Array<readonly [number, number]> {
  return rows.flatMap((row, rowIndex) => [...row].flatMap((character, offset): Array<readonly [number, number]> => {
    const textFollows = row.slice(offset + 1).trim().length > 0;
    if (kind === "add-space") {
      return character === " " ? [] : [[rowIndex, offset]];
    }
    if (kind === "remove-space") {
      return character === " " && textFollows ? [[rowIndex, offset]] : [];
    }
    return character === " " ? [] : [[rowIndex, offset]];
  }));
}

/** The screen after the change, or undefined when this screen gives the change nothing to act on. */
function changedScreen(rows: readonly string[], change: ScreenChange): string[] | undefined {
  const changed = [...rows];
  if (change.kind === "none") {
    return changed;
  }
  if (change.kind === "insert-row") {
    changed.splice(change.at % (changed.length + 1), 0, change.row);
    return changed;
  }
  if (change.kind === "remove-blank-row") {
    const blankRows = changed.flatMap((row, rowIndex) => (row.length === 0 ? [rowIndex] : []));
    const removed = blankRows[change.pick % Math.max(blankRows.length, 1)];
    if (removed === undefined) {
      return undefined;
    }
    changed.splice(removed, 1);
    return changed;
  }
  const sites = changeSites(changed, change.kind);
  const site = sites[change.pick % Math.max(sites.length, 1)];
  if (site === undefined) {
    return undefined;
  }
  const [rowIndex, offset] = site;
  const characters = [...(changed[rowIndex] ?? "")];
  if (change.kind === "add-space") {
    characters.splice(offset, 0, " ");
  } else if (change.kind === "remove-space") {
    characters.splice(offset, 1);
  } else {
    characters[offset] = characters[offset] === "z" ? "y" : "z";
  }
  changed[rowIndex] = characters.join("");
  return changed;
}

/** The captured three-line screen with its field drawn as Claude draws typed lines, from column 5. */
function screenWithTypedLines(typedLines: readonly string[], template: string): string[] {
  const lines = template.split("\n");
  const firstRowIndex = lines.findIndex((line) => line.startsWith("❯ 3. first line"));
  const lastRowIndex = lines.findIndex((line) => line.endsWith("third line"));
  const drawnRows = typedLines.map((line, rowIndex) => {
    if (rowIndex === 0) {
      return `❯ 3. ${line}`;
    }
    return line.length === 0 ? "" : `     ${line}`;
  });
  return [...lines.slice(0, firstRowIndex), ...drawnRows, ...lines.slice(lastRowIndex + 1)];
}

void test("the Enter goes out only when the screen shows the field holding exactly the typed answer", async () => {
  const [plainScreens] = CURRENT_FREE_TEXT_SCREENS;
  assert.ok(plainScreens !== undefined && plainScreens.format === "plain");
  const tally = { runs: 0, unchanged: 0, changed: 0, validTrailingBlank: 0 };
  const runsByKind = new Map<ScreenChange["kind"], number>();
  let reviewedRuns = 0;
  const belowThirdLine = plainScreens.threeLines.split("\n").findIndex((line) => line.endsWith("third line")) + 1;
  const firstDraftRow = plainScreens.threeLines.split("\n").findIndex((line) => line.startsWith("❯ 3. first line"));
  const reviewedCases: Array<[string, ScreenChange, string]> = [
    ["first line\nsecond line\nthird line", { kind: "insert-row", at: belowThirdLine, row: "     --------" }, "\n"],
    ["first line  \nsecond line\nthird line", { kind: "none" }, "\n"],
    ["alpha", { kind: "insert-row", at: 69731631, row: "" }, "\n\n"],
    ["first line\nsecond line\nthird line", { kind: "insert-row", at: belowThirdLine, row: "" }, "\n"],
    ["first line\nsecond line\nthird line", { kind: "insert-row", at: belowThirdLine, row: "" }, ""],
    ["first line\n\nthird line", { kind: "insert-row", at: firstDraftRow + 1, row: "" }, "\n"],
    ["first line\n\nthird line", { kind: "remove-blank-row", pick: 1, offset: 0 }, "\n"],
    ["first line\nsecond line\nthird line", { kind: "change-character", pick: 0, offset: 0 }, "\n"],
  ];
  await fc.assert(
    fc.asyncProperty(draftAnswer, screenChange, fc.constantFrom("", "\n", "\n\n"), async (answer, change, ending) => {
      // A terminal row cannot show trailing spaces, so a line is typed without them.
      const typedLines = answer.split("\n").map((line) => line.replace(/[ \t]+$/u, ""));
      const original = screenWithTypedLines(typedLines, plainScreens.threeLines);
      const screen = changedScreen(original, change);
      fc.pre(screen !== undefined);
      const changed = change.kind !== "none";
      // Only a supplied trailing newline can account for a new blank at the field's end.
      const validTrailingBlank = change.kind === "insert-row" && change.row === "" && ending.length > 0
        && change.at % (original.length + 1) === firstDraftRow + typedLines.length;
      tally.runs += 1;
      tally.validTrailingBlank += Number(validTrailingBlank);
      if (reviewedCases.some(([reviewedAnswer, reviewedChange, reviewedEnding]) =>
        reviewedAnswer === answer && JSON.stringify(reviewedChange) === JSON.stringify(change) && reviewedEnding === ending)) {
        reviewedRuns += 1;
      }
      tally[changed ? "changed" : "unchanged"] += 1;
      runsByKind.set(change.kind, (runsByKind.get(change.kind) ?? 0) + 1);
      const port = new MenuPort(plainScreens.fieldSelected, [(screen ?? []).join("\n")]);
      const handler = steppedHandler(port);
      await handler.handleClientMessage(freeTextMessageFor(handler, plainScreens.fieldSelected, { answer: answer + ending }));

      const context = JSON.stringify({ answer, change, ending });
      assert.deepEqual(port.writes[0], ["text", typedLines.join("\n") + ending], context);
      const enterSent = port.writes.some(([kind, written]) => kind === "keys" && written.includes("Enter"));
      assert.equal(enterSent, !changed || validTrailingBlank, context);
    }),
    { seed: 1_672, numRuns: 100, examples: reviewedCases },
  );
  assert.equal(tally.runs, 100);
  assert.ok(reviewedRuns >= reviewedCases.length, `reviewed cases run: ${String(reviewedRuns)}`);
  assert.ok(tally.unchanged > 0 && tally.changed > 0, JSON.stringify(tally));
  assert.ok(tally.validTrailingBlank > 0, JSON.stringify(tally));
  const everyKind: readonly ScreenChange["kind"][] = [
    "none", "insert-row", "remove-blank-row", "add-space", "remove-space", "change-character",
  ];
  assert.deepEqual(everyKind.filter((kind) => (runsByKind.get(kind) ?? 0) === 0), [], JSON.stringify([...runsByKind]));
  console.log(`property runs ${JSON.stringify({ ...tally, byKind: Object.fromEntries(runsByKind) })}`);
});

const MENU_WITHOUT_MARK = readPromptFixture("claude-2.1.294-free-text-first-plain.txt").replaceAll("Which color?", "Pick a color");
const BACKGROUND_EXIT = readPromptFixture("claude-background-exit-plain.txt");
const WORKTREE_EXIT = readPromptFixture("claude-2.1.354-windows-worktree-exit-plain.txt");
const FOLDER_TRUST = readPromptFixture("claude-2.1.354-windows-trust-plain.txt");
const MENU_CHOICES = ["Red Red", "Blue Blue", "Type something.", "Chat about this"];
const DIALOG_SCREENS = [
  { name: "a question without a mark", screen: MENU_WITHOUT_MARK, question: "Pick a color", options: MENU_CHOICES },
  { name: "a title equal to its text", screen: MENU_WITHOUT_MARK.replace("☐ Color", "☐ Pick a color"), question: "Pick a color", options: MENU_CHOICES },
  { name: "a bordered question on two rows", screen: MENU_WITHOUT_MARK.replace("\nPick a color\n", "\n│ Pick a color\n│ for the page\n"),
    question: "Pick a color for the page", options: MENU_CHOICES },
  { name: "a footer on two rows", screen: MENU_WITHOUT_MARK.replace("navigate · Esc", "navigate ·\nEsc"), question: "Pick a color", options: MENU_CHOICES },
  { name: "background work on exit", screen: BACKGROUND_EXIT, question: "Background work is running",
    options: ["Exit and stop tasks", "Move to background and exit", "Stay"] },
  { name: "a task named as a question", screen: BACKGROUND_EXIT.replace("task       25, hourly until 9 PM E…", "task       is it done?"),
    question: "Background work is running", options: ["Exit and stop tasks", "Move to background and exit", "Stay"] },
  ...["plain", "ansi"].flatMap((format) => [
    { name: `worktree on exit, ${format}`, screen: readPromptFixture(`claude-2.1.354-windows-worktree-exit-${format}.txt`),
      question: "Exiting worktree session",
      options: ["Keep worktree Stays at C:\\fixture\\operator\\project\\.claude\\worktrees\\fixture-tree", "Remove worktree All changes and commits will be lost."] },
    { name: `folder trust, ${format}`, screen: readPromptFixture(`claude-2.1.354-windows-trust-${format}.txt`),
      question: "Trust this folder?", options: ["No, exit", "Yes, I trust this folder"] },
  ]),
];
const OLDER_QUESTION = `Shall I start?\n${"─".repeat(60)}\n1. An older choice\n`;

for (const { name, screen, question, options } of DIALOG_SCREENS) {
  void test(`a Claude dialog reads as a question: ${name}`, () => {
    const expected = { kind: "question", question, options, selectedOptionIndex: 0 };
    assert.deepEqual(parseInteraction(screen, "claude"), expected);
    assert.deepEqual(parseInteraction(OLDER_QUESTION + screen, "claude"), expected);
    assert.equal(questionIdentity(requireInteraction(OLDER_QUESTION + screen)), questionIdentity(requireInteraction(screen)));
  });
}

void test("a dialog's changing numbers and cursor keep its question id", () => {
  const later = BACKGROUND_EXIT.replace("in 4h", "in 3h").replace("9:36 PM", "9:40 PM");
  assert.equal(questionIdentity(requireInteraction(later)), questionIdentity(requireInteraction(BACKGROUND_EXIT)));
  const moreFiles = WORKTREE_EXIT.replace("1 uncommitted file", "2 uncommitted files");
  assert.equal(questionIdentity(requireInteraction(moreFiles)), questionIdentity(requireInteraction(WORKTREE_EXIT)));
  const moved = FOLDER_TRUST.replace("❯ No, exit", "  No, exit").replace("  Yes, I trust", "❯ Yes, I trust");
  assert.equal(parseInteraction(moved)?.selectedOptionIndex, 1);
  assert.equal(questionIdentity(requireInteraction(moved)), questionIdentity(requireInteraction(FOLDER_TRUST)));
});

void test("screens that only look like a dialog stay no question", () => {
  const screens = [
    // A finished dialog whose body ends a row in "?" is left to the older scan.
    ...DIALOG_SCREENS.filter((dialog) => dialog.name !== "a task named as a question").map(({ name, screen }) => [`finished: ${name}`, `${screen.trimEnd()}\nPS C:\\fixture> `] as const),
    ["numbered list in an answer", `⏺ Next steps\n${"─".repeat(60)}\n  Background work is running\n  1. Stay\n  2. Go`],
    ["unlisted title", BACKGROUND_EXIT.replace("Background work is running", "Something else is running")],
    ["unknown trust choice", FOLDER_TRUST.replace("No, exit", "Maybe")],
    ["command menu", readPromptFixture("claude-2.1.357-windows-exit-menu-plain.txt")],
    ["model picker", readPromptFixture("live-boxes/claude-2.1.289-model-picker-ansi.txt")],
  ] as const;
  for (const [name, screen] of screens) {
    assert.equal(parseInteraction(screen, "claude"), undefined, name);
  }
});

const cursorOnRow = (screen: string, row: number): string =>
  screen.replace("❯ 1.", "  1.").replace(new RegExp(`  (?=${String(row)}\\. )`, "u"), "❯ ");

void test("an exit dialog is the same question with the cursor on any row", () => {
  for (const [screen, rows] of [[BACKGROUND_EXIT, 3], [WORKTREE_EXIT, 2]] as const) {
    for (let row = 1; row <= rows; row += 1) {
      const moved = cursorOnRow(screen, row);
      assert.equal(parseInteraction(moved, "claude")?.selectedOptionIndex, row - 1, moved);
      assert.equal(questionIdentity(requireInteraction(moved)), questionIdentity(requireInteraction(screen)));
    }
  }
});

void test("a question without a mark keeps its free-text field when the footer wraps inside its cancel key", () => {
  const [first, onField] = ["claude-free-text-tabs-first-ansi.txt", "claude-free-text-tabs-field-selected-ansi.txt"]
    .map((name) => requireInteraction(readPromptFixture(name).replaceAll("Which deployment colour?", "Pick a deployment colour")));
  assert.equal(onField!.selectedOptionIndex, 2);
  assert.equal(acceptsFreeText(onField!), true);
  assert.equal(questionIdentity(onField!), questionIdentity(first!));
});

void test("answering the folder trust dialog moves to the chosen row and presses Enter", async () => {
  const port = new MenuPort(FOLDER_TRUST, [CLAUDE_IDLE_FIXTURE]);
  const handler = steppedHandler(port);
  const message = answerMessageFor(handler, FOLDER_TRUST, { answer: "Yes, I trust this folder" });
  assert.equal((await handler.handleClientMessage(message)).type, "question.answer.accepted");
  assert.deepEqual(port.writes, [["keys", ["Down", "Enter"]]]);
});

const CLAUDE_WRAPPED_APPROVAL_ANSI = readFixture("claude-2.1.358-approval-wrapped-ansi.txt");
const CLAUDE_WRAPPED_APPROVAL_SECOND = CLAUDE_WRAPPED_APPROVAL_ANSI
  .replace("\u001b[38;2;177;185;249m❯ \u001b[0m\u001b[38;2;168;168;168m1. \u001b[0m\u001b[38;2;177;185;249mYes", "  \u001b[0m\u001b[38;2;168;168;168m1. \u001b[0mYes")
  .replace("   \u001b[0m\u001b[38;2;168;168;168m2. ", " \u001b[0m\u001b[38;2;177;185;249m❯ \u001b[0m\u001b[38;2;168;168;168m2. ");
const CLAUDE_MULTISELECT_TOP_ANSI = readFixture("claude-2.1.358-multiselect-top-ansi.txt");
const CLAUDE_MULTISELECT_DOWN_ANSI = readFixture("claude-2.1.358-multiselect-down-ansi.txt");
const CLAUDE_MULTISELECT_TICKED_CHOICE_ANSI = readFixture("claude-2.1.358-multiselect-ticked-choice-ansi.txt");
const CLAUDE_MULTISELECT_TICKED_SUBMIT_ANSI = readFixture("claude-2.1.358-multiselect-ticked-submit-ansi.txt");
const CLAUDE_MULTISELECT_NEXT_ANSI = readFixture("claude-2.1.358-multiselect-next-ansi.txt");
const CLAUDE_MULTISELECT_NO_SUBMIT_ANSI = CLAUDE_MULTISELECT_TOP_ANSI.replace(/\r?\n[^\n]*Submit[^\n]*/u, "");
const CLAUDE_MULTISELECT_NEXT_CONFIRM_ANSI = CLAUDE_MULTISELECT_NEXT_ANSI.replace("space to toggle", "enter to confirm");
const SINGLE_CHOICE_TOGGLE_LABEL = [
  INTERACTION_RULE,
  "? Which shortcut note should be shown?",
  "❯ 1. Space to toggle, Enter to confirm",
  "  2. Use defaults",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
].join("\n");
const SINGLE_CHOICE_CHECKBOX_LABEL = [
  INTERACTION_RULE,
  "? Which status should be saved?",
  "❯ 1. [x] Reviewed",
  "  2. Pending",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
].join("\n");
const UNNUMBERED_BOLD_CHOICES = ANSI_MARKED_OPTION_FIXTURE.replace(
  "\u001b[7mSecondary path\u001b[0m",
  "  \u001b[7mSecondary path\u001b[0m",
);
const BORDERED_WRAPPED_MENU_ANSI = MENU_WITHOUT_MARK
  .replace("\nPick a color\n", "\n│ Pick a color?\n│ for the page\n")
  .replace("  2. Blue\n     Blue", "  2. Blue\n     \u001b[0m\u001b[1mCobalt blue\u001b[0m");
const INDENTED_CURSOR_ROW_ANSI = [
  INTERACTION_RULE,
  "? Which action should run?",
  "❯ 1. First choice",
  "     \u001b[0m\u001b[1m❯ Second row\u001b[0m",
  "  2. Third choice",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
].join("\n");

void test("a wrapped bold line indented under a numbered choice belongs to that choice", async () => {
  const wrappedOptions = [
    "Yes",
    "Yes, and don't ask again for git push * and gh pr * commands in /private/tmp/cr74w-cWXDTK/one-computer/repository",
    "Yes, and switch to auto mode · auto mode handles these prompts for you",
    "No",
  ];
  const rows = [
    { name: "first selected, second wrapped bold", screen: CLAUDE_WRAPPED_APPROVAL_ANSI, kind: "approval",
      options: wrappedOptions, selectedOptionIndex: 0, answer: "Yes", keys: ["Enter"] },
    { name: "wrapped bold choice itself selected", screen: CLAUDE_WRAPPED_APPROVAL_SECOND, kind: "approval",
      options: wrappedOptions, selectedOptionIndex: 1, answer: "Yes", keys: ["Up", "Enter"] },
    { name: "bordered question menu with wrapped bold choice", screen: BORDERED_WRAPPED_MENU_ANSI, kind: "question",
      options: ["Red Red", "Blue Cobalt blue", "Type something.", "Chat about this"],
      selectedOptionIndex: 0, answer: "Blue", keys: ["Down", "Enter"] },
  ] as const;
  for (const row of rows) {
    const parsed = parseInteraction(row.screen, "claude");
    assert.equal(parsed?.kind, row.kind, row.name);
    assert.deepEqual(parsed?.options, row.options, row.name);
    assert.equal(parsed?.selectedOptionIndex, row.selectedOptionIndex, row.name);
    const port = new MenuPort(row.screen, [CLAUDE_IDLE_FIXTURE]);
    const handler = steppedHandler(port);
    const message = answerMessageFor(handler, row.screen, { answer: row.answer });
    assert.equal((await handler.handleClientMessage(message)).type, "question.answer.accepted", row.name);
    assert.deepEqual(port.writes, [["keys", row.keys]], row.name);
  }
  const unnumbered = parseInteraction(UNNUMBERED_BOLD_CHOICES, "claude");
  assert.deepEqual(unnumbered?.options, ["Primary path The path is safe for the probe.", "Secondary path"]);
  assert.equal(unnumbered?.selectedOptionIndex, 1);
  const unnumberedPort = new MenuPort(UNNUMBERED_BOLD_CHOICES);
  const unnumberedHandler = steppedHandler(unnumberedPort);
  const unnumberedResult = await unnumberedHandler.handleClientMessage(
    answerMessageFor(unnumberedHandler, UNNUMBERED_BOLD_CHOICES, { answer: "Primary path" }),
  );
  assert.deepEqual(
    unnumberedResult,
    errorResult("request-1", "validation-failed", "Answer does not match an available option", "answer"),
  );
  assert.deepEqual(unnumberedPort.writes, []);
});

void test("a cursor row or checkbox menu Submit row is never joined to the option above", async () => {
  const checkboxOptions = [
    "[ ] Alpha Enable alpha checks.",
    "[ ] Beta Enable beta checks.",
    "[ ] Gamma Enable gamma checks.",
    "[ ] Type something else",
    "Submit",
  ];
  const tickedCheckboxOptions = [
    "[✔] Alpha Enable alpha checks.",
    "[✔] Beta Enable beta checks.",
    "[✔] Gamma Enable gamma checks.",
    "[✔] Delta",
    "Submit",
  ];
  const nextCheckboxOptions = [
    "[ ] Alpha Enable alpha checks.",
    "[ ] Beta Enable beta checks.",
    "[ ] Type something else",
    "Next",
  ];
  for (const [name, screen, expectedOptions, selectedOptionIndex, answer] of [
    ["multi-select cursor on first choice", CLAUDE_MULTISELECT_TOP_ANSI, checkboxOptions, 0, "Submit"],
    ["multi-select cursor on Submit", CLAUDE_MULTISELECT_DOWN_ANSI, checkboxOptions, 4, "Submit"],
    ["ticked multi-select cursor on first choice", CLAUDE_MULTISELECT_TICKED_CHOICE_ANSI, tickedCheckboxOptions, 0, "Submit"],
    ["ticked multi-select cursor on Submit", CLAUDE_MULTISELECT_TICKED_SUBMIT_ANSI, tickedCheckboxOptions, 4, "Submit"],
    ["multi-select without Submit row", CLAUDE_MULTISELECT_NO_SUBMIT_ANSI, checkboxOptions.slice(0, 4), 0, "1"],
    ["two-question multi-select with Next row", CLAUDE_MULTISELECT_NEXT_ANSI, nextCheckboxOptions, 0, "Next"],
    ["two-question multi-select with Next row and confirm footer", CLAUDE_MULTISELECT_NEXT_CONFIRM_ANSI, nextCheckboxOptions, 0, "Next"],
  ] as const) {
    const parsed = parseInteraction(screen, "claude");
    assert.deepEqual(parsed?.options, expectedOptions, name);
    assert.equal(parsed?.selectedOptionIndex, selectedOptionIndex, name);
    const port = new MenuPort(screen);
    const handler = steppedHandler(port);
    const result = await handler.handleClientMessage(answerMessageFor(handler, screen, { answer }));
    assert.deepEqual(
      result,
      errorResult("request-1", "validation-failed", "Answer cannot be applied to a checkbox menu", "answer"),
      name,
    );
    assert.deepEqual(port.writes, [], name);
  }
  const topIdentity = questionIdentity(requireInteraction(CLAUDE_MULTISELECT_TOP_ANSI));
  const downIdentity = questionIdentity(requireInteraction(CLAUDE_MULTISELECT_DOWN_ANSI));
  assert.equal(topIdentity, downIdentity);
  const tickedChoiceIdentity = questionIdentity(requireInteraction(CLAUDE_MULTISELECT_TICKED_CHOICE_ANSI));
  const tickedSubmitIdentity = questionIdentity(requireInteraction(CLAUDE_MULTISELECT_TICKED_SUBMIT_ANSI));
  assert.equal(tickedChoiceIdentity, tickedSubmitIdentity);
  const indentedCursor = parseInteraction(INDENTED_CURSOR_ROW_ANSI, "claude");
  assert.deepEqual(indentedCursor?.options, ["First choice", "Second row", "Third choice"]);
  assert.equal(indentedCursor?.selectedOptionIndex, 1);
});

void test("a single-choice question labeled [x] Reviewed is answered", async () => {
  const parsed = parseInteraction(SINGLE_CHOICE_CHECKBOX_LABEL, "claude");
  assert.deepEqual(parsed?.options, ["[x] Reviewed", "Pending"]);
  assert.equal(parsed?.selectedOptionIndex, 0);
  const port = new MenuPort(SINGLE_CHOICE_CHECKBOX_LABEL, [CLAUDE_IDLE_FIXTURE]);
  const handler = steppedHandler(port);
  const result = await handler.handleClientMessage(
    answerMessageFor(handler, SINGLE_CHOICE_CHECKBOX_LABEL, { answer: "[x] Reviewed" }),
  );
  assert.equal(result.type, "question.answer.accepted");
  assert.deepEqual(port.writes, [["keys", ["Enter"]]]);

  const togglePort = new MenuPort(SINGLE_CHOICE_TOGGLE_LABEL, [CLAUDE_IDLE_FIXTURE]);
  const toggleHandler = steppedHandler(togglePort);
  const toggleResult = await toggleHandler.handleClientMessage(
    answerMessageFor(toggleHandler, SINGLE_CHOICE_TOGGLE_LABEL, { answer: "Space to toggle, Enter to confirm" }),
  );
  assert.equal(toggleResult.type, "question.answer.accepted");
  assert.deepEqual(togglePort.writes, [["keys", ["Enter"]]]);
});

void test("refuses moving across a gap in visible option numbers without writes", async () => {
  const scrolledCursorOnFive = CLAUDE_QUESTION_FIXTURE
    .replace("❯ 1. Staging", "  1. Staging")
    .replace("  5. Chat about this", "❯ 5. Chat about this");
  for (const [name, screen, answer] of [
    ["forward across 3 to 5", CLAUDE_QUESTION_FIXTURE, "Chat about this"],
    ["backward across 5 to 3", scrolledCursorOnFive, "Production with backup + rollback plan"],
  ] as const) {
    const port = new FakePort(screen);
    const handler = handlerFor(blockedReader(), port);
    const result = await handler.handleClientMessage(answerMessageFor(handler, screen, { answer }));
    assert.deepEqual(
      result,
      errorResult(
        "request-1",
        "validation-failed",
        "Some choices are hidden; answer in the terminal",
        "answer",
      ),
      name,
    );
    assert.equal(port.sendKeysCalls.length, 0, name);
    assert.equal(port.sendTextCalls.length, 0, name);
  }
  const port = new FakePort(CLAUDE_QUESTION_FIXTURE);
  const handler = handlerFor(blockedReader(), port);
  const accepted = await handler.handleClientMessage(
    answerMessageFor(handler, CLAUDE_QUESTION_FIXTURE, { answer: "Production" }),
  );
  assert.equal(accepted.type, "question.answer.accepted");
  assert.deepEqual(port.sendKeysCalls, [["node-1", "pane-1", ["Down", "Enter"]]]);
});
