import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { HerdrDaemonClientError, type DaemonRequestOptions } from "@cairn/herdr-client";
import type { ConnectorActionReplyFrame } from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionControlLink,
  type ActionDaemonRequestClient,
  type ActionTimer,
} from "../src/actions/executor.ts";
import type { PromptAttachmentPort } from "../src/actions/prompt-attachment-store.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { settle } from "./support/settle.mts";

const NODE_ID = "node-a";
const PANE_ID = "w1K:p1";
const SESSION_ID = "5b529266-68ee-4cf1-9146-1ef00c34441a";
const IMAGE_PATH = "/state/prompt-images/a.png";
const SECOND_IMAGE_PATH = "/state/prompt-images/b.png";
const BUDGET_MILLISECONDS = 30_000;
const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
const PROMPT_TEXT = "All right, new bug that has been happening a little bit, just starting this evening. "
  + "I send a message in the chat view and it shows there, then I go over to terminal and it is just sitting in the box. "
  + "Reply with only the word OK. T2-retry-idle";

function fixture(name: string): string {
  return readFileSync(new URL(`fixtures/claude-input/${name}.txt`, import.meta.url), "utf8");
}

// Real Claude Code 2.1.293 screens from the CAI-2506 repro, read before and after the paste.
const RULE = "─".repeat(60);
const BEFORE_SCREEN = ["❯ an earlier prompt", "", RULE, "❯", RULE, "  cwd │ Ctx: 3%"].join("\n");
const HELD_SCREEN = fixture("image-prompt-held");
const SUBMITTED_SCREEN = fixture("image-prompt-submitted");
const PASTING_SCREEN = fixture("image-prompt-pasting");
const QUESTION_SCREEN = fixture("claude-single-question-plain");
const PERMISSION_SCREEN = fixture("bash-permission-prompt");
// The held screen with a suffix the operator typed at the end of the composer's last line.
const COMPOSER_LAST_LINE_END = HELD_SCREEN.lastIndexOf("  Attached image:") + "  Attached image:".length;
const HELD_WITH_SUFFIX_SCREEN =
  `${HELD_SCREEN.slice(0, COMPOSER_LAST_LINE_END)} and one more thing${HELD_SCREEN.slice(COMPOSER_LAST_LINE_END)}`;
const DRAFT_SCREEN = ["❯ an earlier prompt", "", RULE, "❯\u00a0I will look into this tomorrow", RULE, "  cwd"].join("\n");
const PERMISSION_UNDER_OLD_TURN = [
  "❯ an earlier prompt that is not this one",
  "",
  RULE,
  " Bash command",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. No",
  "",
  " Esc to cancel · Tab to amend",
].join("\n");

type DaemonCall = Readonly<{ method: string; params: Readonly<Record<string, unknown>> }>;
type ScreenStep = string | Error;

/** Answers each pane read with the next scripted screen (the first is the read before the paste). */
class ScriptedDaemon implements ActionDaemonRequestClient {
  public readonly calls: DaemonCall[] = [];
  private readonly screens: ScreenStep[];
  public agentKind: string;
  public geminiSettings = '{"queuedMessages":"queue"}';
  private readonly sessions: string[];
  private readonly status: string;

  public constructor(agentKind: string, screens: readonly ScreenStep[], sessions: readonly string[] = [SESSION_ID],
    status = "idle") {
    this.agentKind = agentKind;
    this.screens = [...screens];
    this.sessions = [...sessions];
    this.status = status;
  }

  public request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<Readonly<Record<string, unknown>>> {
    if (options.beforeWrite !== undefined) {
      const { beforeWrite, ...rest } = options;
      return beforeWrite().then(() => this.request(_nodeId, method, params, _expectedResultType, rest));
    }
    const verdict = options.admission?.admit();
    if (verdict !== undefined && verdict.kind !== "ok") {
      return Promise.reject(new Error(`admission refused: ${verdict.kind}`));
    }
    options.onAdmitted?.(7);
    this.calls.push({ method, params });
    if (method === "agent.prompt") {
      return Promise.resolve({ type: "agent_prompted", agent: this.agent(SESSION_ID) });
    }
    if (method === "agent.get") {
      const session = this.sessions.length > 1 ? this.sessions.shift() : this.sessions[0];
      return Promise.resolve({ type: "agent_info", agent: this.agent(session ?? SESSION_ID) });
    }
    if (method === "pane.process_info") {
      return Promise.resolve({ type: "pane_process_info", process_info: {
        foreground_process_group_id: 1, foreground_processes: [{
          pid: 1, cwd: "/", argv: ["agy", "--settings", this.geminiSettings],
        }],
      } });
    }
    if (method === "pane.read") {
      const pastes = this.calls.filter(call => call.method === "pane.send_text").length;
      if (this.agentKind === "claude" && pastes > 0 && !this.calls.some(call => call.method === "agent.prompt" || call.method === "pane.send_keys")) {
        const markers = Array.from({ length: pastes }, (_, index) => `[Image #${index + 30}]`).join("");
        return Promise.resolve({ type: "pane_read", read: { text: [RULE, `❯\u00a0${markers}`, RULE].join("\n"), truncated: false } });
      }
      const step = this.screens.length > 1 ? this.screens.shift() : this.screens[0];
      if (step === undefined || step instanceof Error) {
        return Promise.reject(step ?? new Error("no scripted screen"));
      }
      return Promise.resolve({ type: "pane_read", read: { text: step, truncated: false } });
    }
    return Promise.resolve({ type: "ok" });
  }

  public methods(): string[] {
    return this.calls.map((call) => call.method);
  }

  private agent(session: string): Readonly<Record<string, unknown>> {
    return {
      agent: this.agentKind,
      agent_status: this.status,
      pane_id: PANE_ID,
      terminal_id: "terminal-1",
      agent_session: { agent: this.agentKind, kind: "id", source: `herdr:${this.agentKind}`, value: session },
    };
  }
}

/**
 * A pane whose screen the test changes while agent.get is still unanswered. Each read returns the
 * screen as it is when the read is requested, so a read started alongside agent.get sees the old one.
 */
class PendingAgentGetDaemon extends ScriptedDaemon {
  public screen = BEFORE_SCREEN;
  private readonly unanswered: Array<() => void> = [];

  public constructor() {
    super("claude", [BEFORE_SCREEN]);
  }

  public override request(
    nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<Readonly<Record<string, unknown>>> {
    const screenAtRequest = this.screen;
    const reply = super.request(nodeId, method, params, expectedResultType, options);
    if (method === "agent.prompt") {
      this.screen = HELD_SCREEN;
    }
    if (method === "pane.read") {
      if (!this.calls.some(call => call.method === "pane.send_text") || this.calls.some(call => call.method === "agent.prompt")) {
        return reply.then(() => ({ type: "pane_read", read: { text: screenAtRequest, truncated: false } }));
      }
    }
    if (method === "agent.get" && this.calls.some(call => call.method === "agent.prompt")) {
      return reply.then((answer) => new Promise((resolve) => {
        this.unanswered.push(() => resolve(answer));
      }));
    }
    return reply;
  }

  public unansweredAgentGets(): number {
    return this.unanswered.length;
  }

  public answerAgentGet(): void {
    this.unanswered.shift()?.();
  }
}

type ScheduledTimer = { readonly dueMs: number; readonly callback: () => void; cancelled: boolean };

/** Time moves only when the test fires the next timer, so no assertion depends on the machine's speed. */
class SteppedClock {
  public nowMs = 0;
  private readonly timers: ScheduledTimer[] = [];
  public readonly clock = (): number => this.nowMs;
  public readonly timer: ActionTimer = (callback, delayMs) => {
    const scheduled: ScheduledTimer = { dueMs: this.nowMs + delayMs, callback, cancelled: false };
    this.timers.push(scheduled);
    return () => {
      scheduled.cancelled = true;
    };
  };

  /** Fires the earliest pending timer other than the action's own deadline; false when none is pending. */
  public fireNext(deadlineMs: number): boolean {
    const pending = this.timers
      .filter((scheduled) => !scheduled.cancelled && scheduled.dueMs < deadlineMs)
      .sort((left, right) => left.dueMs - right.dueMs)[0];
    if (pending === undefined) {
      return false;
    }
    pending.cancelled = true;
    this.nowMs = pending.dueMs;
    pending.callback();
    return true;
  }
}

const attachmentStore: PromptAttachmentPort = {
  write: () => Promise.resolve([IMAGE_PATH]),
  remove: () => Promise.resolve(),
  forgetPane: () => Promise.resolve(),
};

type PromptWorld = Readonly<{ daemon: ScriptedDaemon; clock: SteppedClock; frames: string[]; executor: ActionExecutor; link: ActionControlLink; removed: string[] }>;

function promptWorld(
  daemon: ScriptedDaemon,
  options: Readonly<{ budgetMs?: number; withImage?: boolean; imagePaths?: readonly string[]; verifySubmission?: true; text?: string }> = {},
): PromptWorld {
  const clock = new SteppedClock();
  const frames: string[] = [];
  const removed: string[] = [], imagePaths = options.imagePaths;
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: daemon,
    maxBudgetMilliseconds: BUDGET_MILLISECONDS,
    maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    clock: clock.clock,
    timer: clock.timer,
    platform: "win32",
    promptAttachments: { ...attachmentStore, write: () => Promise.resolve(imagePaths ?? [IMAGE_PATH]), remove: paths => { removed.push(...paths); return Promise.resolve(); } },
  });
  const payload = options.withImage === false
    ? { paneId: PANE_ID, text: PROMPT_TEXT }
    : { paneId: PANE_ID, text: options.text ?? PROMPT_TEXT, attachments: (options.imagePaths ?? [IMAGE_PATH]).map(() => ({ data: PNG_BASE64 })),
      ...(options.verifySubmission === true ? { verifySubmission: true as const } : {}) };
  executor.receive({
    type: "connector.action.request",
    requestId: "prompt-1",
    nodeId: NODE_ID,
    budgetMs: options.budgetMs ?? BUDGET_MILLISECONDS,
    fence: 3,
    daemonGeneration: 7,
    action: "agent.prompt",
    payload,
  }, link);
  return { daemon, clock, frames, executor, link, removed };
}

/** Steps through every pause the action takes until it replies or has nothing left to wait on. */
async function runUntilReply(world: PromptWorld, budgetMs = BUDGET_MILLISECONDS): Promise<ConnectorActionReplyFrame | undefined> {
  const reply = (): ConnectorActionReplyFrame | undefined => world.frames
    .map((frameText) => JSON.parse(frameText) as ConnectorActionReplyFrame)
    .find((frame) => frame.type === "connector.action.reply");
  await settle();
  while (reply() === undefined && world.clock.fireNext(budgetMs)) {
    await settle();
  }
  return reply();
}

function submissionOf(reply: ConnectorActionReplyFrame | undefined): unknown {
  return reply?.outcome === "ok" ? (reply.result as Readonly<Record<string, unknown>>).submission : `not ok: ${String(reply?.outcome)}`;
}

function enterPresses(daemon: ScriptedDaemon): number {
  return daemon.calls.filter((call) => call.method === "pane.send_keys"
    && Array.isArray(call.params.keys) && call.params.keys.includes("enter")).length;
}

const hang = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

void test("an image prompt Claude Code took is confirmed with no extra Enter", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, SUBMITTED_SCREEN]));
  assert.equal(submissionOf(await runUntilReply(world)), "confirmed");
  assert.deepEqual(world.daemon.methods(), ["agent.get", "pane.read", "pane.send_text", "pane.read", "agent.prompt", "pane.read"]);
});

void test("Claude receives each path as its own paste before one message is submitted", hang, async () => {
  const paths = [IMAGE_PATH, SECOND_IMAGE_PATH];
  const modelImages: string[] = [];
  class ImageLoader extends ScriptedDaemon {
    private readonly pending: string[] = [];

    public override async request(...args: Parameters<ScriptedDaemon["request"]>) {
      const reply = await super.request(...args);
      if (args[1] === "pane.send_text") this.pending.unshift(String(args[2].text));
      if (args[1] === "pane.read") modelImages.push(...this.pending.splice(0));
      return reply;
    }
  }
  const daemon = new ImageLoader("claude", [BEFORE_SCREEN, SUBMITTED_SCREEN.replace("[Image #30]", "[Image #30][Image #31]").replace(/( {2}Attached image:)(?![\s\S]* {2}Attached image:)/u, "$1\n$1")]);
  const world = promptWorld(daemon, { imagePaths: paths });
  const submission = submissionOf(await runUntilReply(world));
  assert.deepEqual(modelImages, paths.map(path => `\u001b[200~${path}\u001b[201~`));
  assert.equal(submission, "confirmed");
  const writes = daemon.calls.filter(call => call.method === "pane.send_text" || call.method === "agent.prompt");
  assert.deepEqual(writes.map(call => call.method), ["pane.send_text", "pane.send_text", "agent.prompt"]);
  assert.equal(writes[2]?.params.text, `${PROMPT_TEXT}\n\nAttached image:\nAttached image:`);
});

void test("a budget too short for both image pastes refuses before typing", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN]), { budgetMs: 1_000, imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  assert.equal((await runUntilReply(world))?.outcome, "refused");
  assert.deepEqual(world.daemon.methods(), ["agent.get", "pane.read"]);
});

class FailedPaste extends ScriptedDaemon {
  public override async request(...args: Parameters<ScriptedDaemon["request"]>) {
    if (args[1] === "pane.send_text" && String(args[2].text).includes(SECOND_IMAGE_PATH)) throw new Error("Second paste refused before writing");
    return super.request(...args);
  }
}

void test("a failed second image paste clears the first without submitting the message", hang, async () => {
  const world = promptWorld(new FailedPaste("claude", [BEFORE_SCREEN, HELD_SCREEN, BEFORE_SCREEN]), { imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  const result = await runUntilReply(world);
  assert.equal(result?.outcome, "refused");
  assert.equal(world.daemon.methods().includes("agent.prompt"), false);
  assert.deepEqual(world.daemon.calls.filter(call => call.method === "pane.send_keys").map(call => call.params.keys), [["ctrl+u"], ["ctrl+u"]]);
});

void test("an image draft that could not be cleared remains held without submission", hang, async () => {
  const world = promptWorld(new FailedPaste("claude", [BEFORE_SCREEN, HELD_SCREEN]), { imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  assert.equal(world.daemon.methods().includes("agent.prompt"), false);
  assert.equal(world.daemon.calls.filter(call => call.method === "pane.send_keys").length, 3);
});

class ScreenAfterPaste extends ScriptedDaemon {
  public constructor(screen: string, count: number) {
    super("claude", [BEFORE_SCREEN]);
    this.afterPaste = screen;
    this.afterCount = count;
  }

  private readonly afterPaste: string;
  private readonly afterCount: number;

  public override async request(...args: Parameters<ScriptedDaemon["request"]>) {
    const reply = await super.request(...args);
    const count = this.methods().filter(method => method === "pane.send_text").length;
    return args[1] === "pane.read" && count >= this.afterCount ? { type: "pane_read", read: { text: this.afterPaste } } : reply;
  }
}

void test("a question opening after the first paste blocks the next paste and cleanup keys", hang, async () => {
  const world = promptWorld(new ScreenAfterPaste(QUESTION_SCREEN, 1), { imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  assert.deepEqual(world.daemon.methods().filter(method => /send_|agent.prompt/u.test(method)), ["pane.send_text"]);
});

void test("a missing marker for the second paste blocks submission", hang, async () => {
  const screen = [RULE, "❯\u00a0[Image #30]", RULE].join("\n");
  const world = promptWorld(new ScreenAfterPaste(screen, 2), { imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  assert.equal(world.daemon.methods().includes("agent.prompt"), false);
});

void test("a paste whose image never appears is cleared but stays held", hang, async () => {
  const world = promptWorld(new ScreenAfterPaste(BEFORE_SCREEN, 1));
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  assert.deepEqual(world.daemon.calls.find(call => call.method === "pane.send_keys")?.params.keys, ["ctrl+u"]);
  assert.deepEqual(world.removed, []);
});

async function followUp(world: PromptWorld, requestId: string) {
  world.executor.receive({ type: "connector.action.request", requestId, nodeId: NODE_ID, budgetMs: BUDGET_MILLISECONDS,
    fence: 3, daemonGeneration: 7, action: "agent.prompt", payload: { paneId: PANE_ID, text: requestId } }, world.link);
  await settle();
  return world.frames.map(frame => JSON.parse(frame) as ConnectorActionReplyFrame).find(reply => reply.requestId === requestId);
}
void test("a report waits while an earlier image is still pasting", hang, async () => {
  const world = promptWorld(new ScreenAfterPaste(PASTING_SCREEN, 1));
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  assert.equal((await followUp(world, "report"))?.outcome, "refused");
});

void test("a lost reply after writing an image leaves the attempt held and keeps the file", hang, async () => {
  class LostPaste extends ScriptedDaemon {
    public override async request(...args: Parameters<ScriptedDaemon["request"]>) {
      const reply = await super.request(...args);
      if (args[1] === "pane.send_text") throw new HerdrDaemonClientError("deadline-exceeded", "No paste reply");
      return reply;
    }
  }
  const world = promptWorld(new LostPaste("claude", [BEFORE_SCREEN]));
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  assert.deepEqual(world.removed, []);
});
void test("a different agent kind can use a pane that previously held Claude images", hang, async () => {
  const world = promptWorld(new ScreenAfterPaste("New agent's own screen", 1));
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  world.daemon.agentKind = "codex";
  assert.equal((await followUp(world, "new agent"))?.outcome, "ok");
  assert.equal(world.daemon.calls.find(call => call.method === "agent.prompt")?.params.text, "new agent");
});
void test("a held image draft blocks both a report and a slash command", hang, async () => {
  const world = promptWorld(new FailedPaste("claude", [BEFORE_SCREEN, HELD_SCREEN]), { imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  for (const text of ["A follow-up report", "/model"]) {
    assert.equal((await followUp(world, text))?.outcome, "refused");
  }
  assert.equal(world.daemon.methods().includes("agent.prompt"), false);
});

void test("a closed pane forgets its held images before its ID is reused", hang, async () => {
  const world = promptWorld(new FailedPaste("claude", [BEFORE_SCREEN, HELD_SCREEN]), { imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  world.executor.receive({ type: "connector.action.request", requestId: "close", nodeId: NODE_ID, budgetMs: BUDGET_MILLISECONDS,
    fence: 3, daemonGeneration: 7, action: "pane.close", payload: { paneId: PANE_ID } }, world.link);
  await settle();
  assert.equal((await followUp(world, "reused"))?.outcome, "ok");
  assert.equal(world.daemon.calls.find(call => call.method === "agent.prompt")?.params.text, "reused");
});

void test("another input cannot press Enter between the two image pastes", hang, async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class HeldPaste extends ScriptedDaemon {
    public override async request(...args: Parameters<ScriptedDaemon["request"]>) {
      const reply = await super.request(...args);
      if (args[1] === "pane.send_text" && String(args[2].text).includes(IMAGE_PATH)) { entered.resolve(); await release.promise; }
      return reply;
    }
  }
  const daemon = new HeldPaste("claude", [BEFORE_SCREEN, SUBMITTED_SCREEN]);
  const world = promptWorld(daemon, { imagePaths: [IMAGE_PATH, SECOND_IMAGE_PATH] });
  await entered.promise;
  try {
    world.executor.receive({ type: "connector.action.request", requestId: "overlapping-enter", nodeId: NODE_ID,
      budgetMs: BUDGET_MILLISECONDS, fence: 3, daemonGeneration: 7, action: "pane.keys", payload: { paneId: PANE_ID, keys: ["enter"] } }, world.link);
    await settle();
    assert.equal(enterPresses(daemon), 0);
    assert(world.frames.some(frame => (JSON.parse(frame) as ConnectorActionReplyFrame).outcome === "refused"));
    world.executor.receive({ type: "connector.action.request", requestId: "overlapping-read", nodeId: NODE_ID,
      budgetMs: BUDGET_MILLISECONDS, fence: 3, daemonGeneration: 7, action: "pane.read", payload: { paneId: PANE_ID, source: "visible", lines: 20 } }, world.link);
    await settle();
    assert(world.frames.some(frame => { const reply = JSON.parse(frame) as ConnectorActionReplyFrame; return reply.requestId === "overlapping-read" && reply.outcome === "ok"; }));
  } finally { release.resolve(); await runUntilReply(world); }
});

void test("idle and working agents receive image answers with their available submission proof", hang, async () => {
  const path = "C:\\Fixture\\Example User\\.local\\state\\cairn\\prompt-images\\answer.png";
  const text = "See the picture.\nThen continue.";
  const scenarios = ["codex", "agy", "muse", "claude"].flatMap(kind => ["idle", "working"].map(status => ({ kind, status })));
  for (const { kind, status } of scenarios) {
    const claude = kind === "claude";
    const keyed = kind === "codex" || kind === "agy";
    const empty = kind === "codex" ? fixture("codex-0.179.0-empty-ansi") : fixture("agy-1.6.4-empty-ansi");
    const marker = kind === "codex" ? "›" : ">";
    const draft = [RULE, ` ${marker} See the picture.`, "  Then continue.", "",
      "  Attached image: C:\\Fixture\\Example User\\.local\\state\\cairn\\", "  prompt-images\\answer.png", RULE].join("\n");
    const screens = claude ? [BEFORE_SCREEN, SUBMITTED_SCREEN] : [empty, draft, draft, empty];
    const daemon = new ScriptedDaemon(kind, screens, [SESSION_ID], status);
    const world = promptWorld(daemon, {
      verifySubmission: true,
      ...(claude ? {} : { imagePaths: [path], text }),
    });
    const label = `${kind} ${status}`;
    const reply = await runUntilReply(world);
    assert.equal(reply?.outcome, "ok", label);
    assert.equal(submissionOf(reply), kind === "muse" ? "unconfirmed" : "confirmed", label);
    assert.equal(daemon.methods().includes("agent.prompt"), !keyed, label);
    if (keyed) {
      assert.deepEqual(daemon.calls.filter(call => call.method === "pane.send_keys").map(call => call.params.keys),
        [kind === "codex" ? ["right", "enter"] : ["enter"]], label);
      assert.equal(daemon.calls.find(call => call.method === "pane.send_text")?.params.text,
        `\u001b[200~${text}\n\nAttached image: ${path}\u001b[201~`, label);
    } else if (kind === "muse") {
      assert.equal(daemon.calls.find(call => call.method === "agent.prompt")?.params.text,
        `${text}\n\nAttached image: ${path}`, label);
    }
  }
});

const PATH_ANSWER = "See this.\nThen continue.";
const WINDOWS_IMAGE = "C:\\Fixture\\Example User\\answer.png";

function pathAnswerScreens(kind: "codex" | "agy", answerRows = ["See this.", "  Then continue."]) {
  const marker = kind === "codex" ? "›" : ">";
  const empty = fixture(kind === "codex" ? "codex-0.179.0-empty-ansi" : "agy-1.6.4-empty-ansi");
  const [first, ...rest] = answerRows;
  const draft = [RULE, ` ${marker} ${first}`, ...rest, "", `  Attached image: ${WINDOWS_IMAGE}`, RULE].join("\n");
  return { empty, draft };
}

void test("idle Gemini verifies an image answer without reading queue settings", hang, async () => {
  const { empty, draft } = pathAnswerScreens("agy");
  for (const settings of ['{"queuedMessages":"steer"}', "{invalid json"]) {
    const daemon = new ScriptedDaemon("agy", [empty, draft, draft, empty]);
    daemon.geminiSettings = settings;
    const world = promptWorld(daemon, { text: PATH_ANSWER, imagePaths: [WINDOWS_IMAGE], verifySubmission: true });
    assert.equal(submissionOf(await runUntilReply(world)), "confirmed");
    assert.equal(daemon.methods().includes("pane.process_info"), false);
    assert.equal(enterPresses(daemon), 1);
  }
});

void test("image answers with tabs and spaces at a wrap receive Enter", hang, async () => {
  for (const kind of ["codex", "agy"] as const) {
    const { empty, draft } = pathAnswerScreens(kind, ["a.", "  Next    line"]);
    const daemon = new ScriptedDaemon(kind, [empty, draft, draft, empty]);
    const world = promptWorld(daemon, { text: "a.  Next\tline", imagePaths: [WINDOWS_IMAGE], verifySubmission: true });
    assert.equal(submissionOf(await runUntilReply(world)), "confirmed", kind);
    assert.match(String(daemon.calls.find(call => call.method === "pane.send_text")?.params.text), /a\. {2}Next {4}line/u, kind);
    assert.equal(enterPresses(daemon), 1, kind);
  }
});

void test("a Windows Codex image answer with a partial paste marker uses Right then Enter", hang, async () => {
  const prefix = "example ".repeat(140);
  const caption = prefix + "See this.";
  const { empty, draft } = pathAnswerScreens("codex", [`[Pasted Content ${prefix.length} chars]See this.`]);
  const daemon = new ScriptedDaemon("codex", [empty, draft, draft, empty]);
  const world = promptWorld(daemon, { text: caption, imagePaths: [WINDOWS_IMAGE], verifySubmission: true });
  assert.equal(submissionOf(await runUntilReply(world)), "confirmed");
  assert.deepEqual(daemon.calls.filter(call => call.method === "pane.send_keys").map(call => call.params.keys), [["right", "enter"]]);
});

void test("held path image drafts block later prompts until the composer clears", hang, async () => {
  for (const kind of ["codex", "agy"] as const) {
    const { empty, draft } = pathAnswerScreens(kind);
    const daemon = new ScriptedDaemon(kind, [empty, draft, draft, draft, draft, draft, draft, empty]);
    const world = promptWorld(daemon, { text: PATH_ANSWER, imagePaths: [WINDOWS_IMAGE], verifySubmission: true });
    assert.equal(submissionOf(await runUntilReply(world)), "held", kind);
    assert.equal((await followUp(world, "report"))?.outcome, "refused", kind);
    assert.equal(daemon.methods().includes("agent.prompt"), false, kind);
    assert.equal((await followUp(world, "after clear"))?.outcome, "ok", kind);
  }
});

void test("a changed path or a standing draft prevents image answer submission", hang, async () => {
  for (const kind of ["codex", "agy"] as const) {
    const { empty, draft } = pathAnswerScreens(kind);
    const changed = draft.replace("Example User", "ExampleUser");
    for (const { label, screens, occupied } of [
      { label: "standing draft", screens: [draft], occupied: true },
      { label: "changed path", screens: [empty, changed], occupied: false },
      { label: "changed before key write", screens: [empty, draft, changed], occupied: false },
    ]) {
      const daemon = new ScriptedDaemon(kind, screens);
      const world = promptWorld(daemon, { text: PATH_ANSWER, imagePaths: [WINDOWS_IMAGE], verifySubmission: true });
      const reply = await runUntilReply(world);
      const description = `${kind} ${label}`;
      assert.equal(occupied ? reply?.outcome : submissionOf(reply), occupied ? "refused" : "held", description);
      assert.equal(daemon.calls.filter(call => call.method === "pane.send_text").length, occupied ? 0 : 1, description);
      assert.equal(enterPresses(daemon), 0, description);
    }
  }
});

void test("a lost submit gets one Enter after the occupant is checked, and the prompt is typed once", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, HELD_SCREEN, HELD_SCREEN, SUBMITTED_SCREEN]));
  assert.equal(submissionOf(await runUntilReply(world)), "confirmed");
  assert.deepEqual(
    world.daemon.methods(),
    ["agent.get", "pane.read", "pane.send_text", "pane.read", "agent.prompt", "pane.read", "agent.get", "pane.read", "pane.send_keys", "pane.read"],
  );
  assert.equal(enterPresses(world.daemon), 1);
});

void test("a prompt the composer never lets go of reports held after a bounded number of Enters", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, HELD_SCREEN]));
  assert.equal(submissionOf(await runUntilReply(world)), "held");
  const presses = enterPresses(world.daemon);
  assert.ok(presses >= 1 && presses <= 4, `expected one to four extra Enters, saw ${String(presses)}`);
  assert.equal(world.daemon.calls.filter((call) => call.method === "agent.prompt").length, 1);
});

void test("a permission prompt under an older turn gets no Enter and is unconfirmed", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, PERMISSION_UNDER_OLD_TURN]));
  const reply = await runUntilReply(world);
  assert.equal(enterPresses(world.daemon), 0);
  assert.equal(submissionOf(reply), "unconfirmed");
});

void test("a question whose body carries the prompt text gets no Enter", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, QUESTION_SCREEN]));
  const reply = await runUntilReply(world);
  assert.equal(enterPresses(world.daemon), 0);
  assert.equal(submissionOf(reply), "unconfirmed");
});

void test("an unrelated draft in the composer gets no Enter", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, DRAFT_SCREEN]));
  const reply = await runUntilReply(world);
  assert.equal(enterPresses(world.daemon), 0);
  assert.equal(submissionOf(reply), "unconfirmed");
});

void test("a draft the operator had in the composer before the paste blocks every Enter", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [DRAFT_SCREEN.replace("I will look into this tomorrow", 'Try "npm test"'), HELD_SCREEN]));
  const reply = await runUntilReply(world);
  assert.equal(enterPresses(world.daemon), 0);
  assert.equal(reply?.outcome, "refused");
  assert.deepEqual(world.daemon.methods(), ["agent.get", "pane.read"]);
});

void test("a pane now hosting another Claude session gets no Enter, even with matching content", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, HELD_SCREEN], ["another-session"]));
  const reply = await runUntilReply(world);
  assert.equal(enterPresses(world.daemon), 0);
  assert.equal(submissionOf(reply), "unconfirmed");
  assert.ok(world.daemon.methods().includes("agent.get"));
});

void test("the occupant is checked again before every Enter, not once", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, HELD_SCREEN], [SESSION_ID, SESSION_ID, "another-session"]));
  assert.equal(submissionOf(await runUntilReply(world)), "unconfirmed");
  assert.equal(enterPresses(world.daemon), 1);
  assert.equal(world.daemon.calls.filter((call) => call.method === "agent.get").length, 3);
});

for (const [change, screenDuringAgentGet] of [
  ["a suffix the operator types", HELD_WITH_SUFFIX_SCREEN],
  ["a permission prompt that opens", PERMISSION_SCREEN],
] as const) {
  void test(`${change} while agent.get is unanswered gets no Enter`, hang, async () => {
    const daemon = new PendingAgentGetDaemon();
    const world = promptWorld(daemon);
    assert.equal(await runUntilReply(world), undefined);
    assert.equal(daemon.unansweredAgentGets(), 1);
    daemon.screen = screenDuringAgentGet;
    daemon.answerAgentGet();
    const reply = await runUntilReply(world);
    assert.equal(enterPresses(daemon), 0);
    assert.equal(submissionOf(reply), "unconfirmed");
  });
}

void test("a paste still loading is waited on without an Enter and then confirmed", hang, async () => {
  const world = promptWorld(new ScriptedDaemon("claude", [BEFORE_SCREEN, PASTING_SCREEN, PASTING_SCREEN, SUBMITTED_SCREEN]));
  assert.equal(submissionOf(await runUntilReply(world)), "confirmed");
  assert.equal(enterPresses(world.daemon), 0);
});
