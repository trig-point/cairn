import { ConnectorFence } from "../src/actions/fence.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import test from "node:test";
import { HerdrDaemonClient, type DaemonRequestOptions } from "@cairn/herdr-client";
import { CLAUDE_MCP_START_TIMEOUT_MILLISECONDS } from "@cairn/contract";
import { maxPaneReadLines, type AgentCommandProof, type AgentCompactProof, type ConnectorActionReplyFrame } from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionControlLink,
  type ActionDaemonRequestClient,
  type ActionExecutorOptions,
  type ActionTimer,
} from "../src/actions/executor.ts";
import type { CommandProofReader } from "../src/claude-command-proof.ts";
import { readComposer } from "../src/actions/claude-prompt-input.ts";
import type { PromptAttachmentPort } from "../src/actions/prompt-attachment-store.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { settle } from "./support/settle.mts";

const NODE_ID = "node-a";
const PANE_ID = "w1K:p1";
const SESSION_ID = "5b529266-68ee-4cf1-9146-1ef00c34441a";
const BUDGET_MILLISECONDS = 30_000;
const REPORT_TEXT = "REPORT cairn-web-cai-2450 DONE artifact=/tmp/report.md [send 0a1b2c3d]";
const IMAGE_PATH = "/state/prompt-images/a.png";
const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");

function fixture(name: string): string {
  return readFileSync(new URL(`fixtures/claude-input/${name}.txt`, import.meta.url), "utf8");
}

// Real Claude Code screens: 2.1.293 from the CAI-2506 repro, 2.1.296 captured for CAI-2450.
const RULE = "─".repeat(60);
const IDLE_SCREEN = ["❯ an earlier prompt", "", "⏺ done", "", RULE, "❯", RULE, "  cwd │ Ctx: 3%"].join("\n");
const PERMISSION_SCREEN = fixture("bash-permission-prompt");
const QUESTION_SCREEN = fixture("claude-single-question-plain");
const ASK_FORM_SCREEN = fixture("ask-user-question-form");
const NO_COMPOSER_SCREEN = ["  Claude Code is starting", "", "  Loading configuration"].join("\n");
// A pane narrowed from 120 to 109 columns before Claude redraws: each old rule wraps onto two lines.
const WRAPPED_RULE = ["─".repeat(109), "─".repeat(11)];
const MID_RESIZE_SCREEN = ["❯ an earlier prompt", "", "⏺ done", "", ...WRAPPED_RULE, "❯", ...WRAPPED_RULE, "  cwd │ Ctx: 3%"].join("\n");

type DaemonCall = Readonly<{ method: string; params: Readonly<Record<string, unknown>> }>;
type ScreenStep = string | Error;

/** Answers agent.get with one agent kind and each pane read with the next scripted screen. */
class GuardDaemon implements ActionDaemonRequestClient {
  public readonly calls: DaemonCall[] = [];
  public agentFailure: Error | undefined;
  public afterPrompt: (() => void | Promise<void>) | undefined;
  /** Runs for each key sent to the pane. */
  public onKey: ((key: string) => void) | undefined;
  public recoveryDeadlines: number[] = [];
  public promptFailure: Error | undefined;
  public promptWritesWithConnect: boolean | undefined;
  public atPromptConnect: (() => void) | undefined;
  /** Runs after agent.get answers, before the screen is read: how a menu opens mid-send. */
  public afterAgentGet: (() => void) | undefined;
  /** Replaces the agent record agent.get returns, to model an identity the daemon could not read. */
  public agentRecord: unknown = undefined;
  public agentRecordSet = false;
  public status: string | undefined;
  public screen: ScreenStep;
  /** Screens the next pane reads return, in order, before falling back to screen. */
  public screens: ScreenStep[] = [];
  private readonly agentKind: string;

  public constructor(agentKind: string, screen: ScreenStep) {
    this.agentKind = agentKind;
    this.screen = screen;
  }

  public async request(
    _nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<Readonly<Record<string, unknown>>> {
    if (method === "agent.prompt") {
      this.promptWritesWithConnect = options.writeWithConnect;
      this.atPromptConnect?.();
    }
    if (options.beforeWrite !== undefined) await options.beforeWrite();
    if (this.typed() && options.deadline !== undefined) this.recoveryDeadlines.push(options.deadline.atMs);
    options.onAdmitted?.(7);
    this.calls.push({ method, params });
    if (method === "agent.get") {
      if (this.agentFailure !== undefined) {
        return Promise.reject(this.agentFailure);
      }
      this.afterAgentGet?.();
      return Promise.resolve({ type: "agent_info", agent: this.agentRecordSet ? this.agentRecord : this.agent() });
    }
    if (method === "pane.read") {
      const screen = this.screens.shift() ?? this.screen;
      return screen instanceof Error
        ? Promise.reject(screen)
        : Promise.resolve({ type: "pane_read", read: { text: screen, truncated: false } });
    }
    if (method === "agent.prompt") {
      return Promise.resolve(this.afterPrompt?.()).then(() => {
        if (this.promptFailure !== undefined) throw this.promptFailure;
        return { type: "agent_prompted", agent: this.agent() };
      });
    }
    if (method === "pane.get") return Promise.resolve({ type: "pane_info", pane: { terminal_id: "term_fixture" } });
    if (method === "pane.send_keys" || method === "pane.send_text") {
      return Promise.resolve().then(() => {
        this.onKey?.(method === "pane.send_text" ? String(params.text) : String((params.keys as readonly string[])[0]));
        return { type: "ok" };
      });
    }
    return Promise.resolve({ type: "ok" });
  }

  public methods(): string[] {
    return this.calls.map((call) => call.method);
  }

  public typed(): boolean {
    return this.calls.some((call) => call.method === "agent.prompt");
  }

  private agent(): Readonly<Record<string, unknown>> {
    return {
      agent: this.agentKind,
      pane_id: PANE_ID,
      terminal_id: "term_fixture",
      agent_session: { agent: this.agentKind, kind: "id", source: `herdr:${this.agentKind}`, value: SESSION_ID },
      ...(this.status === undefined ? {} : { agent_status: this.status }),
    };
  }
}

/** Time the test steps: the earliest live timer fires only once the executor has gone idle. */
class SteppedTime {
  public nowMs = 0;
  private readonly timers: { dueMs: number; callback: () => void; cancelled: boolean }[] = [];
  public readonly clock = (): number => this.nowMs;
  public readonly timer: ActionTimer = (callback, delayMs) => {
    const scheduled = { dueMs: this.nowMs + delayMs, callback, cancelled: false };
    this.timers.push(scheduled);
    return () => {
      scheduled.cancelled = true;
    };
  };

  public step(): boolean {
    const next = this.timers.filter((scheduled) => !scheduled.cancelled).sort((left, right) => left.dueMs - right.dueMs)[0];
    if (next === undefined) return false;
    next.cancelled = true;
    this.nowMs = Math.max(this.nowMs, next.dueMs);
    next.callback();
    return true;
  }
}

type SendOptions = Readonly<{
  codexSkills?: ActionExecutorOptions["codexSkills"];
  attachments?: PromptAttachmentPort; platform?: NodeJS.Platform; firstBrief?: string; clock?: () => number; frames?: string[]; diagnostics?: string[];
  causes?: unknown[];
  budgetMs?: number; time?: SteppedTime; resizePane?: ActionExecutorOptions["resizePane"];
  verifySubmission?: true;
  expectedAgent?: { terminalId: string; sessionId: string };
  commandProof?: CommandProofReader; requireIdleEmpty?: string; sessionCommand?: string;
  extra?: Record<string, unknown>;
  requireFailedTurn?: { sessionId: string; turnId: string }; failedTurns?: ActionExecutorOptions["failedTurns"];
  beforePrompt?: (executor: ActionExecutor, link: ActionControlLink) => Promise<void>; afterPrompt?: () => Promise<void>;
}>;

async function sendPrompt(daemon: ActionDaemonRequestClient, guarded: boolean, options: SendOptions = {}): Promise<ConnectorActionReplyFrame> {
  const frames = options.frames ?? [];
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  const time = options.clock === undefined ? options.time ?? new SteppedTime() : undefined;
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    codexSkills: options.codexSkills,
    platform: options.platform ?? "linux",
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(time === undefined ? {} : { clock: time.clock, timer: time.timer }),
    ...(options.resizePane === undefined ? {} : { resizePane: options.resizePane }),
    client: daemon,
    defaultModel: () => Promise.resolve(null),
    ...(options.commandProof === undefined ? {} : { commandProof: options.commandProof }),
    failedTurns: options.failedTurns,
    maxBudgetMilliseconds: BUDGET_MILLISECONDS,
    maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    ...(options.attachments === undefined ? {} : { promptAttachments: options.attachments }),
    ...(options.diagnostics === undefined ? {} : { onDiagnostic: (message: string, cause?: unknown) => { options.diagnostics?.push(message); options.causes?.push(cause); } }),
  });
  const base = { paneId: PANE_ID, text: options.sessionCommand ?? options.firstBrief ?? REPORT_TEXT, ...(options.firstBrief === undefined ? {} : { firstClaudeBrief: { sessionId: SESSION_ID, terminalId: "term_fixture" } }) };
  const prompt = { ...base, ...(options.expectedAgent === undefined ? {} : { expectedAgent: options.expectedAgent }), ...(options.verifySubmission ? { verifySubmission: true as const } : {}) };
  const withImages = options.attachments === undefined ? prompt : { ...prompt, attachments: [{ data: PNG_BASE64 }] };
  await options.beforePrompt?.(executor, link);
  executor.receive({
    type: "connector.action.request",
    requestId: "prompt-1",
    nodeId: NODE_ID,
    budgetMs: options.budgetMs ?? (options.firstBrief === undefined ? BUDGET_MILLISECONDS : 1999),
    ...(options.frames === undefined ? {} : { lateReplyGraceMs: 1000 }),
    fence: 3,
    daemonGeneration: 7,
    action: "agent.prompt",
    payload: { ...(guarded ? { ...withImages, composerGuard: true } : withImages),
      ...(options.requireIdleEmpty === undefined ? {} : { requireIdleEmpty: { claudeSessionId: options.requireIdleEmpty, ...(options.sessionCommand === undefined ? {} : { sessionCommand: true as const }) } }),
      ...(options.requireFailedTurn === undefined ? {} : { requireFailedTurn: options.requireFailedTurn }), ...options.extra },
  }, link);
  await options.afterPrompt?.();
  const replyOf = () => frames
    .map((frameText) => JSON.parse(frameText) as ConnectorActionReplyFrame)
    .find((frame) => frame.type === "connector.action.reply" && frame.requestId === "prompt-1");
  await settle();
  while (replyOf() === undefined && time?.step() === true) {
    await settle();
  }
  const reply = replyOf();
  assert.ok(reply !== undefined, "the action replied");
  return reply;
}

void test("the prompt writer expands only leading Codex skills and preserves arguments", async () => {
  const imageStore: PromptAttachmentPort = { write: () => Promise.resolve([IMAGE_PATH]), remove: () => Promise.resolve(), forgetPane: () => Promise.resolve() };
  for (const [kind, typed, delivered, attachments] of [
    ["codex", "/watch", "$watch ", undefined],
    ["codex", "/logbook  with details", "$logbook  with details", undefined],
    ["codex", "/Watch_1.0:beta", "$Watch_1.0:beta ", undefined],
    ["codex", "/watch\nsecond line", "/watch\nsecond line", undefined],
    ["codex", "/watch", `$watch \n\nAttached image: ${IMAGE_PATH}`, imageStore],
    ["codex", "/status", "/status", undefined],
    ["codex", "/unknown", "/unknown", undefined],
    ["codex", "$watch", "$watch", undefined],
    ["codex", "/watch/path", "/watch/path", undefined],
    ["claude", "/watch", "/watch", undefined],
  ] as const) {
    const daemon = new GuardDaemon(kind, IDLE_SCREEN);
    const reply = await sendPrompt(daemon, false, { sessionCommand: typed, ...(attachments === undefined ? {} : { attachments }), codexSkills: () => ["/watch", "/logbook", "/Watch_1.0:beta", "/status"] });
    assert.equal(reply.outcome, "ok");
    assert.equal(daemon.calls.find((call) => call.method === "agent.prompt")?.params.text, delivered, `${kind} ${typed}`);
  }
  const failingDaemon = new GuardDaemon("codex", IDLE_SCREEN);
  const failure = new Error("agent lookup failed");
  failingDaemon.agentFailure = failure;
  const diagnostics: string[] = [];
  const causes: unknown[] = [];
  const reply = await sendPrompt(failingDaemon, false, { sessionCommand: "/watch", codexSkills: () => ["/watch"], diagnostics, causes });
  assert.equal(reply.outcome, "ok");
  assert.equal(failingDaemon.calls.find((call) => call.method === "agent.prompt")?.params.text, "/watch");
  assert.ok(diagnostics.includes("Could not check the agent for a Codex skill send"));
  assert.equal(causes[0], failure);
});

void test("a bound prompt refuses a replacement terminal or session before typing", async () => {
  for (const expectedAgent of [{ terminalId: "old", sessionId: SESSION_ID }, { terminalId: "term_fixture", sessionId: "old" }]) {
    const daemon = new GuardDaemon("codex", IDLE_SCREEN);
    assert.equal(refusalCode(await sendPrompt(daemon, true, { expectedAgent })), "not-found");
    assert.equal(daemon.typed(), false);
  }
});

function refusalCode(reply: ConnectorActionReplyFrame): string {
  return reply.outcome === "refused" ? reply.reason.code : `not refused: ${reply.outcome}`;
}

const hang = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

void test("a text prompt to working Claude reports held or submitted without another Enter", hang, async () => {
  for (const submission of ["held", "confirmed"] as const) {
    const daemon = new GuardDaemon("claude", IDLE_SCREEN);
    daemon.afterPrompt = () => {
      daemon.screen = submission === "held"
        ? [RULE, `❯\u00a0${REPORT_TEXT}`, RULE, "esc to interrupt"].join("\n")
        : [`❯ ${REPORT_TEXT}`, "", RULE, "❯", RULE, "esc to interrupt"].join("\n");
    };
    const diagnostics: string[] = [];
    const reply = await sendPrompt(daemon, false, { verifySubmission: true, budgetMs: 1999, diagnostics });
    assert.equal(reply.outcome, "ok");
    assert.deepEqual(reply.result, { accepted: true, submission });
    assert.equal(reply.executionDurationMs, submission === "held" ? 700 : 100);
    assert.equal(daemon.calls.filter(({ method }) => method === "agent.prompt" || method === "pane.send_keys").length, 1);
    assert.ok(diagnostics.some((line) => line.includes(`pane=${PANE_ID} submission=${submission === "held" ? "still-in-box" : "submitted"}`)));
    assert.ok(diagnostics.every((line) => !line.includes(REPORT_TEXT)));
  }
});

void test("text submission is unconfirmed without the baseline terminal identity", hang, async () => {
  const daemon = new GuardDaemon("claude", IDLE_SCREEN);
  daemon.agentRecordSet = true;
  daemon.agentRecord = { agent: "claude", pane_id: PANE_ID, agent_session: { agent: "claude", value: SESSION_ID } };
  daemon.afterPrompt = () => { daemon.screen = [`❯ ${REPORT_TEXT}`, "", RULE, "❯", RULE].join("\n"); };
  const reply = await sendPrompt(daemon, false, { verifySubmission: true, budgetMs: 1999 });
  assert.equal(reply.outcome, "ok");
  assert.deepEqual(reply.result, { accepted: true, submission: "unconfirmed" });
});

function socketDaemon(peer: GuardDaemon, time: SteppedTime, beforeReply: (method: string) => void): HerdrDaemonClient {
  const daemon = new HerdrDaemonClient({
    nodeId: NODE_ID, stateFeedUrl: "unix:///prompt-test", callDeadlineMs: BUDGET_MILLISECONDS,
    maxReplyFrameBytes: 65_536, clock: time.clock,
    socketFactory: () => {
      const socket = new Duplex({
        read() {},
        write(frame: Buffer, _encoding, done) {
          const { id, method, params } = JSON.parse(frame.toString()) as { id: string; method: string; params: DaemonCall["params"] };
          beforeReply(method);
          const reply = method === "ping" ? Promise.resolve({ type: "pong", protocol: 22 }) : peer.request(NODE_ID, method, params, "");
          void reply.then((result) => {
            socket.push(`${JSON.stringify({ id, result })}\n`);
            done();
          }, done);
        },
      });
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    },
  });
  daemon.setFeedGeneration(7);
  return daemon;
}

void test("a slow Claude baseline read still lets a single text send be confirmed", hang, async (context) => {
  const time = new SteppedTime();
  const peer = new GuardDaemon("claude", IDLE_SCREEN);
  peer.afterPrompt = () => { peer.screen = [`❯ ${REPORT_TEXT}`, "", RULE, "❯", RULE].join("\n"); };
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const daemon = socketDaemon(peer, time, (method) => {
    if (!peer.typed() && (method === "agent.get" || method === "pane.read")) {
      const elapsedMs = method === "agent.get" ? 250 : 125;
      time.nowMs += elapsedMs;
      context.mock.timers.tick(elapsedMs);
    }
  });
  const reply = await sendPrompt(daemon, false, { verifySubmission: true, budgetMs: 1999, time });
  assert.equal(reply.outcome, "ok");
  assert.deepEqual(reply.result, { accepted: true, submission: "confirmed" });
  assert.deepEqual(peer.methods(), ["agent.get", "pane.read", "agent.prompt", "agent.get", "pane.read"]);
});

void test("late Claude text confirmation reconciles an expired send without another Enter", hang, async () => {
  const daemon = new GuardDaemon("claude", IDLE_SCREEN);
  const time = new SteppedTime();
  const frames: string[] = [];
  const write = Promise.withResolvers<void>();
  daemon.afterPrompt = () => write.promise;
  const reply = await sendPrompt(daemon, false, { verifySubmission: true, budgetMs: 1999, time, frames });
  assert.equal(reply.outcome, "unknown");
  daemon.screen = [`❯ ${REPORT_TEXT}`, "", RULE, "❯", RULE].join("\n");
  write.resolve();
  await settle();
  while (frames.length < 2 && time.step()) await settle();
  const late = JSON.parse(frames[1] ?? "null") as ConnectorActionReplyFrame | null;
  assert.equal(late?.outcome, "ok");
  assert.deepEqual(late.result, { accepted: true, submission: "confirmed" });
  assert.equal(daemon.methods().includes("pane.send_keys"), false);
});

void test("a Claude prompt reply inside the reply reserve can still be confirmed before the deadline", hang, async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const submittedScreen = [`❯ ${REPORT_TEXT}`, "", RULE, "❯", RULE].join("\n");
  const heldScreen = [RULE, `❯\u00a0${REPORT_TEXT}`, RULE, "esc to interrupt"].join("\n");
  for (const { replyMs = 1800, readMs, screen, expectedOutcomes, submission } of [
    { readMs: 0, screen: submittedScreen, expectedOutcomes: ["ok"], submission: "confirmed" },
    { readMs: 0, screen: heldScreen, expectedOutcomes: ["ok"], submission: "unconfirmed" },
    { readMs: 199, screen: submittedScreen, expectedOutcomes: ["unknown", "ok"], submission: "unconfirmed" },
    { replyMs: 1649, readMs: 0, screen: submittedScreen, expectedOutcomes: ["ok"], submission: "confirmed" },
  ]) {
    const time = new SteppedTime();
    const peer = new GuardDaemon("claude", IDLE_SCREEN);
    const frames: string[] = [];
    const daemon = socketDaemon(peer, time, (method) => {
      const elapsedMs = method === "agent.prompt" ? replyMs : method === "pane.read" && peer.typed() ? readMs : 0;
      time.nowMs += elapsedMs;
      context.mock.timers.tick(elapsedMs);
    });
    peer.afterPrompt = () => { peer.screen = screen; };
    await sendPrompt(daemon, false, { verifySubmission: true, budgetMs: 1999, time, frames });
    const replies = frames.map((frame) => JSON.parse(frame) as ConnectorActionReplyFrame);
    assert.deepEqual(replies.map((reply) => reply.outcome), expectedOutcomes);
    const finalReply = replies.at(-1);
    assert.equal(finalReply?.outcome, "ok");
    assert.deepEqual(finalReply.result, { accepted: true, submission });
    assert.deepEqual(peer.methods(), ["agent.get", "pane.read", "agent.prompt", "agent.get", "pane.read"]);
  }
});

void test("a guarded prompt over a permission prompt or a question refuses with nothing typed", hang, async () => {
  for (const screen of [PERMISSION_SCREEN, QUESTION_SCREEN, ASK_FORM_SCREEN]) {
    const daemon = new GuardDaemon("claude", screen);
    assert.equal(refusalCode(await sendPrompt(daemon, true)), "prompt-menu-open");
    assert.equal(daemon.typed(), false);
  }
});

void test("a menu that opens after the agent check is still seen by the read just before typing", hang, async () => {
  const boundAgent = { terminalId: "term_fixture", sessionId: SESSION_ID };
  for (const expectedAgent of [undefined, boundAgent]) {
    const daemon = new GuardDaemon("claude", IDLE_SCREEN);
    const time = new SteppedTime();
    daemon.afterAgentGet = () => {
      time.nowMs += 1;
      if (time.nowMs === (expectedAgent === undefined ? 1 : 2)) daemon.screen = PERMISSION_SCREEN;
    };
    assert.equal(refusalCode(await sendPrompt(daemon, true, { time, ...(expectedAgent === undefined ? {} : { expectedAgent }) })), "prompt-menu-open");
    assert.equal(daemon.typed(), false);
  }
});

void test("a Claude screen with no recognisable composer refuses as unconfirmed, not as a menu", hang, async () => {
  const daemon = new GuardDaemon("claude", NO_COMPOSER_SCREEN);
  assert.equal(refusalCode(await sendPrompt(daemon, true)), "prompt-composer-unconfirmed");
  assert.equal(daemon.typed(), false);
});

void test("a prompt whose first read lands mid-redraw after a resize is typed once the composer reads ready", hang, async () => {
  assert.equal(readComposer(MID_RESIZE_SCREEN), "unconfirmed");
  const daemon = new GuardDaemon("claude", IDLE_SCREEN);
  daemon.screens = [MID_RESIZE_SCREEN, MID_RESIZE_SCREEN];
  const diagnostics: string[] = [];
  const reply = await sendPrompt(daemon, true, { budgetMs: 1998, diagnostics });
  assert.equal(reply.outcome, "ok");
  assert.deepEqual(daemon.methods(), ["agent.get", "pane.read", "pane.read", "pane.read", "agent.prompt"]);
  assert.ok(diagnostics.some((line) => line.includes("guard=ready reads=3 outcome=ok")));
});

void test("a pane that never shows a composer is refused as unconfirmed inside its budget with nothing typed", hang, async () => {
  const time = new SteppedTime();
  const daemon = new GuardDaemon("claude", MID_RESIZE_SCREEN);
  const reply = await sendPrompt(daemon, true, { budgetMs: 1998, time });
  assert.equal(refusalCode(reply), "prompt-composer-unconfirmed");
  assert.equal(daemon.typed(), false);
  assert.ok(daemon.methods().filter((method) => method === "pane.read").length > 1);
  assert.ok(time.nowMs < 1998, `refused at ${String(time.nowMs)} ms`);
});

for (const label of ["a prompt", "an image prompt"]) void test(`${label} admitted while the same pane is resizing reads the screen only after the resize settles`, hang, async () => {
  const attachments = label === "a prompt" ? undefined : {
    write: () => Promise.resolve([IMAGE_PATH]), remove: () => Promise.resolve(), forgetPane: () => Promise.resolve(),
  };
  const daemon = new GuardDaemon("claude", MID_RESIZE_SCREEN);
  let finishResize = (): void => undefined;
  let readsDuringResize = -1;
  const reply = await sendPrompt(daemon, true, {
    budgetMs: attachments === undefined ? 1998 : BUDGET_MILLISECONDS,
    ...(attachments === undefined ? {} : { attachments }),
    resizePane: () => new Promise((resolve) => {
      finishResize = () => resolve({ kind: "applied", geometry: { columns: 109, rows: 20 } });
    }),
    beforePrompt: async (executor, link) => {
      executor.receive({
        type: "connector.action.request", requestId: "resize-1", nodeId: NODE_ID, budgetMs: 5000, fence: 3, daemonGeneration: 7,
        action: "pane.resize", payload: { paneId: PANE_ID, columns: 109, rows: 20, occupant: { terminalId: "term_fixture", sessionId: SESSION_ID } },
      }, link);
      await settle();
    },
    afterPrompt: async () => {
      await settle();
      readsDuringResize = daemon.methods().filter((method) => method === "pane.read").length;
      daemon.screen = IDLE_SCREEN;
      finishResize();
    },
  });
  assert.equal(readsDuringResize, 0);
  assert.equal(reply.outcome, "ok");
  assert.deepEqual(daemon.methods().slice(0, 3), ["agent.get", "pane.read", attachments === undefined ? "agent.prompt" : "pane.send_text"]);
});

void test("a command admitted while its pane is resizing reads the screen only after the resize settles", hang, async () => {
  const daemon = new GuardDaemon("claude", MID_RESIZE_SCREEN);
  daemon.status = "idle";
  let finishResize = (): void => undefined;
  let readsDuringResize = -1;
  const reply = await sendPrompt(daemon, false, {
    commandProof: PROOF, requireIdleEmpty: SESSION_ID, budgetMs: 1998,
    resizePane: () => new Promise((resolve) => {
      finishResize = () => resolve({ kind: "applied", geometry: { columns: 109, rows: 20 } });
    }),
    beforePrompt: async (executor, link) => {
      executor.receive({
        type: "connector.action.request", requestId: "resize-1", nodeId: NODE_ID, budgetMs: 5000, fence: 3, daemonGeneration: 7,
        action: "pane.resize", payload: { paneId: PANE_ID, columns: 109, rows: 20, occupant: { terminalId: "term_fixture", sessionId: SESSION_ID } },
      }, link);
      await settle();
    },
    afterPrompt: async () => {
      await settle();
      readsDuringResize = daemon.methods().filter((method) => method === "pane.read").length;
      daemon.screen = IDLE_SCREEN;
      finishResize();
    },
  });
  assert.equal(readsDuringResize, 0);
  assert.equal(reply.outcome, "ok");
});

void test("a fence raised while a command's proof waits neither refuses it nor loses its answer", hang, async () => {
  const time = new SteppedTime();
  const frames: string[] = [];
  const link: ActionControlLink = { send: (text: string) => frames.push(text) };
  let wrote = false;
  const executor = new ActionExecutor({ nodeId: NODE_ID, platform: "linux", clock: time.clock, timer: time.timer,
    client: new GuardDaemon("claude", IDLE_SCREEN), maxBudgetMilliseconds: 60_000, maxOutstandingActions: 4,
    isCurrentLink: (candidate) => candidate === link,
    commandProof: { ...PROOF, read: () => Promise.resolve(wrote ? { state: "done", entryId: "entry" } : undefined) } });
  const fence = new ConnectorFence({ outstanding: executor.fenceOutstandingSet, currentLink: () => link, sendAck: () => true, legId: () => "leg" });
  executor.setFence(fence);
  fence.daemonGenerationChanged(7);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: NODE_ID, fence: 3 });
  executor.receive({ type: "connector.action.request", requestId: "proof-1", nodeId: NODE_ID, budgetMs: 45_000, fence: 3,
    daemonGeneration: 7, action: "agent.command.proof",
    payload: { claudeSessionId: SESSION_ID, command: "reconnect-tools", from: 0 } }, link);
  await settle();
  fence.fenceReceived(link, { type: "connector.fence", nodeId: NODE_ID, fence: 4 });
  wrote = true;
  while (frames.length === 0 && time.step()) await settle();
  const reply = JSON.parse(frames[0] ?? "{}") as ConnectorActionReplyFrame;
  assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, { state: "done", entryId: "entry" });
});

void test("a guard refusal logs one line with the request, the composer reading, the refusal code and the budget, never the prompt", hang, async () => {
  const diagnostics: string[] = [];
  await sendPrompt(new GuardDaemon("claude", NO_COMPOSER_SCREEN), true, { diagnostics });
  const settledLines = diagnostics.filter((line) => line.includes("agent.prompt settled"));
  assert.equal(settledLines.length, 1);
  assert.match(settledLines[0] ?? "", /agent\.prompt settled request=prompt-1 pane=w1K:p1 submission=not-checked guard=unconfirmed reads=\d+ outcome=refused:prompt-composer-unconfirmed cause=ActionRefusalError:prompt-composer-unconfirmed sent=false elapsedMs=\d+ remainingMs=\d+ budgetMs=30000$/u);
  assert.ok(diagnostics.every((line) => !line.includes(REPORT_TEXT)));
});

void test("a failed screen read or agent read refuses as unread with nothing typed", hang, async () => {
  const unreadScreen = new GuardDaemon("claude", new Error("pane read timed out"));
  assert.equal(refusalCode(await sendPrompt(unreadScreen, true)), "prompt-pane-unread");
  assert.equal(unreadScreen.typed(), false);

  const unreadAgent = new GuardDaemon("claude", IDLE_SCREEN);
  unreadAgent.agentFailure = new Error("agent.get failed");
  assert.equal(refusalCode(await sendPrompt(unreadAgent, true)), "prompt-pane-unread");
  assert.equal(unreadAgent.typed(), false);
});

void test("a guarded prompt to a Codex pane types as before, without reading the screen", hang, async () => {
  const daemon = new GuardDaemon("codex", PERMISSION_SCREEN);
  assert.equal((await sendPrompt(daemon, true)).outcome, "ok");
  assert.deepEqual(daemon.methods(), ["agent.get", "agent.prompt"]);
});

void test("a failure of the typing call itself after the guard passed is unknown, never a guard refusal", hang, async () => {
  const daemon = new GuardDaemon("claude", IDLE_SCREEN);
  daemon.promptFailure = new Error("daemon connection dropped");
  const reply = await sendPrompt(daemon, true);
  assert.equal(reply.outcome, "unknown");
  assert.equal(daemon.typed(), true);
});

void test("a menu that opens while the prompt's image is written is still refused, and the image is removed", hang, async () => {
  const daemon = new GuardDaemon("claude", IDLE_SCREEN);
  const removed: string[][] = [];
  const attachments: PromptAttachmentPort = {
    write: () => {
      daemon.screen = PERMISSION_SCREEN;
      return Promise.resolve([IMAGE_PATH]);
    },
    remove: (paths) => {
      removed.push([...paths]);
      return Promise.resolve();
    },
    forgetPane: () => Promise.resolve(),
  };
  assert.equal(refusalCode(await sendPrompt(daemon, true, { attachments })), "prompt-menu-open");
  assert.equal(daemon.typed(), false);
  assert.deepEqual(removed, [[IMAGE_PATH]]);
});

void test("an agent identity the daemon could not read refuses as unread, not as a non-Claude pane", hang, async () => {
  for (const record of [null, {}, { agent: 7 }]) {
    const daemon = new GuardDaemon("claude", PERMISSION_SCREEN);
    daemon.agentRecordSet = true;
    daemon.agentRecord = record;
    assert.equal(refusalCode(await sendPrompt(daemon, true)), "prompt-pane-unread", JSON.stringify(record));
    assert.equal(daemon.typed(), false, JSON.stringify(record));
  }
});

// rewrite-1: the guard acts only on a reading it has positively verified.
const HISTORY_MENU_WORDS_SCREEN = [
  "❯ Explain the phrase Do you want to proceed?",
  "",
  "⏺ It asks for confirmation before an action, as in a permission prompt that",
  "  ends with Esc to cancel and lists ❯ 1. Yes and 2. No.",
  "",
  "❯ 1. Pick the first option from this list for me",
  "",
  "⏺ done",
  "",
  RULE,
  "❯",
  RULE,
  "  cwd │ Ctx: 3%",
].join("\n");

void test("menu words in the conversation above an idle composer read as ready, not as a menu", hang, async () => {
  assert.equal(readComposer(HISTORY_MENU_WORDS_SCREEN), "ready");
  const daemon = new GuardDaemon("claude", HISTORY_MENU_WORDS_SCREEN);
  assert.equal((await sendPrompt(daemon, true)).outcome, "ok");
  assert.deepEqual(daemon.methods(), ["agent.get", "pane.read", "agent.prompt"]);
});

void test("a verified non-Claude kind types without a screen read, with or without a matching session", hang, async () => {
  for (const record of [{ agent: "codex" }, { agent: "codex", agent_session: null }, { agent: "codex", agent_session: { agent: "codex", kind: "id", value: "s" } }]) {
    const daemon = new GuardDaemon("claude", PERMISSION_SCREEN);
    daemon.agentRecordSet = true;
    daemon.agentRecord = record;
    assert.equal((await sendPrompt(daemon, true)).outcome, "ok", JSON.stringify(record));
    assert.deepEqual(daemon.methods(), ["agent.get", "agent.prompt"], JSON.stringify(record));
  }
});

void test("a Windows Claude first brief still in the same composer gets only one Enter after the PTY ack", hang, async () => {
  const brief = "Reply with READY in one short sentence. Do not use tools.";
  const captureRule = "─".repeat(119);
  const held = [captureRule, `❯\u00a0${brief}`, captureRule, "  ⏵⏵ auto mode on (shift+tab to cycle)                                                      ctrl+g to edit in Notepad"].join("\n");
  for (const [screen, session, terminal, platform, enters, lineEnding = "\n"] of [
    [held, SESSION_ID, "term_fixture", "win32", 1, ""],
    [held, SESSION_ID, "term_fixture", "win32", 1, "\n"],
    [held, "replacement", "term_fixture", "win32", 0],
    [held, SESSION_ID, "replacement", "win32", 0],
    [held, SESSION_ID, "term_fixture", "darwin", 0],
    [held.replace("one short", "one long"), SESSION_ID, "term_fixture", "win32", 0],
    [QUESTION_SCREEN, SESSION_ID, "term_fixture", "win32", 0],
    [IDLE_SCREEN, SESSION_ID, "term_fixture", "win32", 0],
    [new Error("post-ack screen unreadable"), SESSION_ID, "term_fixture", "win32", 0],
    [`❯ ${brief}\n\n${held}`, SESSION_ID, "term_fixture", "win32", 0],
  ] as const) {
    const daemon = new GuardDaemon("claude", IDLE_SCREEN);
    let elapsed = 0;
    daemon.afterPrompt = () => {
      elapsed = 1076;
      daemon.screen = screen;
      daemon.agentRecordSet = true;
      daemon.agentRecord = { agent: "claude", pane_id: PANE_ID, agent_session: { value: session }, terminal_id: terminal };
    };
    const reply = await sendPrompt(daemon, true, { firstBrief: brief + lineEnding, platform, clock: () => elapsed });
    assert.equal(reply.outcome, "ok");
    assert.ok(daemon.recoveryDeadlines.every(deadline => deadline < 1999));
    assert.deepEqual(daemon.calls.filter(call => call.method === "agent.prompt").map(call => call.params.text), [brief + lineEnding]);
    assert.deepEqual(daemon.calls.filter(call => call.method === "pane.send_keys").map(call => call.params.keys), enters ? [["enter"]] : []);
  }
  const late = new GuardDaemon("claude", IDLE_SCREEN);
  const frames: string[] = [];
  let elapsed = 0;
  late.afterPrompt = () => { elapsed = 2000; late.screen = held; };
  await sendPrompt(late, true, { firstBrief: brief, platform: "win32", clock: () => elapsed, frames });
  const replies = frames.map(frame => JSON.parse(frame) as ConnectorActionReplyFrame).filter(frame => frame.type === "connector.action.reply");
  assert.deepEqual(replies.map(reply => reply.outcome), ["unknown", "ok"]);
  assert.deepEqual(late.methods(), ["agent.get", "pane.read", "agent.prompt"]);

});

void test("a dim suggestion lets a Windows first brief recover a swallowed Enter", hang, async () => {
  const brief = "Reply with READY";
  class SuggestionDaemon extends GuardDaemon {
    public override request(...args: Parameters<GuardDaemon["request"]>) {
      if (args[1] === "pane.read" && !this.typed()) {
        const suggestion = 'Try "npm test"';
        const painted = args[2].format === "ansi" ? `\u001b[2m${suggestion}\u001b[0m` : suggestion;
        this.screen = `${RULE}\n❯\u00a0${painted}\n${RULE}`;
      }
      return super.request(...args);
    }
  }
  const daemon = new SuggestionDaemon("claude", IDLE_SCREEN);
  daemon.afterPrompt = () => { daemon.screen = `${RULE}\n❯\u00a0${brief}\n${RULE}`; };
  assert.equal((await sendPrompt(daemon, true, { firstBrief: brief, platform: "win32" })).outcome, "ok");
  assert(daemon.calls.some(call => call.method === "pane.read" && call.params.format === "ansi"));
  assert.deepEqual(daemon.calls.filter(call => call.method === "pane.send_keys").map(call => call.params.keys), [["enter"]]);
});

const PROOF: CommandProofReader = { mark: () => Promise.resolve(42), read: () => Promise.resolve(undefined),
  compact: () => Promise.resolve({ state: "confirmed" }) };

void test("a prompt that requires an idle empty composer types once over one, and otherwise types nothing", hang, async () => {
  const typed = new GuardDaemon("claude", IDLE_SCREEN);
  typed.status = "done";
  const reply = await sendPrompt(typed, false, { commandProof: PROOF, requireIdleEmpty: SESSION_ID });
  assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, { accepted: true, transcriptMark: 42 });
  assert.deepEqual(typed.methods(), ["agent.get", "pane.read", "agent.prompt"]);
  // Dim text is what tells a suggestion from a draft, so the read keeps the colour codes.
  assert.equal(typed.calls.find((call) => call.method === "pane.read")?.params.format, "ansi");
  const checked = new GuardDaemon("claude", IDLE_SCREEN);
  checked.status = "idle";
  const marked = await sendPrompt(checked, false, { commandProof: PROOF, requireIdleEmpty: SESSION_ID, verifySubmission: true });
  assert.equal(marked.outcome === "ok" && "transcriptMark" in marked.result ? marked.result.transcriptMark : undefined, 42, "a checked send keeps its mark");
  for (const [kind, status, screen, session, reader] of [
    ["codex", "idle", IDLE_SCREEN, SESSION_ID, PROOF],
    ["claude", "idle", IDLE_SCREEN, "another-session", PROOF],
    ["claude", "working", IDLE_SCREEN, SESSION_ID, PROOF],
    ["claude", undefined, IDLE_SCREEN, SESSION_ID, PROOF],
    ["claude", "idle", fixture("idle-draft-ansi"), SESSION_ID, PROOF],
    ["claude", "done", fixture("turn-running-ansi"), SESSION_ID, PROOF],
    ["claude", "idle", IDLE_SCREEN, SESSION_ID, undefined],
  ] as const) {
    const daemon = new GuardDaemon(kind, screen);
    daemon.status = status;
    const refused = await sendPrompt(daemon, false, { requireIdleEmpty: session, ...(reader === undefined ? {} : { commandProof: reader }) });
    assert.equal(refusalCode(refused), "prompt-composer-unconfirmed", `${kind} ${String(status)} ${session}`);
    assert.equal(daemon.typed(), false);
  }
  const menu = new GuardDaemon("claude", PERMISSION_SCREEN);
  menu.status = "idle";
  assert.equal(refusalCode(await sendPrompt(menu, false, { commandProof: PROOF, requireIdleEmpty: SESSION_ID })), "prompt-menu-open");
  assert.equal(menu.typed(), false);
});

const SESSION_COMMAND = "/model  haiku ";
const SESSION_COMMAND_OPTIONS = {
  commandProof: PROOF, requireIdleEmpty: SESSION_ID, sessionCommand: SESSION_COMMAND,
  expectedAgent: { terminalId: "term_fixture", sessionId: SESSION_ID },
};

void test("a session command checks the live pane at the write and preserves every byte", hang, async () => {
  const idle = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  idle.status = "idle";
  const delivered = await sendPrompt(idle, false, SESSION_COMMAND_OPTIONS);
  assert.equal(delivered.outcome, "ok");
  assert.equal(idle.promptWritesWithConnect, true);
  assert.deepEqual(idle.calls.find(({ method }) => method === "agent.prompt")?.params, { target: PANE_ID, text: SESSION_COMMAND });
  assert.deepEqual(idle.methods(), ["agent.get", "pane.read", "agent.prompt", "pane.read"]);
  for (const name of ["bash-permission-prompt", "claude-single-question-plain", "slash-autocomplete", "idle-draft-ansi", "image-prompt-held", "queued-while-busy", "turn-running-ansi"]) {
    const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
    daemon.status = "idle";
    daemon.atPromptConnect = () => { daemon.screen = fixture(name); };
    assert.equal((await sendPrompt(daemon, false, SESSION_COMMAND_OPTIONS)).outcome, "refused", name);
    assert.equal(daemon.typed(), false, name);
  }
  const replaced = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  replaced.status = "idle";
  replaced.atPromptConnect = () => {
    replaced.agentRecordSet = true;
    replaced.agentRecord = { agent: "claude", pane_id: PANE_ID, terminal_id: "replacement", agent_status: "idle",
      agent_session: { agent: "claude", value: "replacement" } };
  };
  assert.equal((await sendPrompt(replaced, false, SESSION_COMMAND_OPTIONS)).outcome, "refused");
  assert.equal(replaced.typed(), false);
});

void test("a session command refuses a working agent over an empty line", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "working";
  assert.equal(refusalCode(await sendPrompt(daemon, false, SESSION_COMMAND_OPTIONS)), "busy");
  assert.equal(daemon.typed(), false);
});

void test("a model switch opens Codex's menu only over its empty input line", hang, async () => {
  for (const [name, opened] of [["codex-0.179.0-empty-ansi", true], ["codex-0.179.0-twoline-ansi", false]] as const) {
    const daemon = new GuardDaemon("codex", fixture(name));
    daemon.status = "idle";
    await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, sessionCommand: "/session-model gpt-6-sol" });
    assert.equal(daemon.calls.some(({ method }) => method === "agent.prompt"), opened, name);
  }
});

const MODEL_MENU = readFileSync(new URL("fixtures/model-menu/claude-model-menu.txt", import.meta.url), "utf8");
const SWITCH_OPTIONS = { ...SESSION_COMMAND_OPTIONS, sessionCommand: "/session-model haiku", budgetMs: 20_000 };

/** A Claude pane whose menu opens on the prompt; `keys` records what reached it. */
function switching(after: readonly string[] = []): { daemon: GuardDaemon; keys: string[] } {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "idle";
  daemon.afterPrompt = () => { daemon.screens = [...after]; daemon.screen = MODEL_MENU; };
  const keys: string[] = [];
  daemon.onKey = (key) => { keys.push(key); };
  return { daemon, keys };
}

const receipt = (reply: ConnectorActionReplyFrame): unknown => reply.outcome === "ok" ? reply.result : reply;

void test("a menu that draws late and ignores its keys is closed with Escape and said to stand", hang, async () => {
  const idle = fixture("idle-suggestion-ansi");
  const { daemon, keys } = switching([idle, idle, idle]);
  assert.deepEqual(receipt(await sendPrompt(daemon, false, SWITCH_OPTIONS)), { accepted: true, sessionCommand: "menu-open" });
  assert.deepEqual(keys, ["down", "escape", "escape", "escape"]);
});

void test("a lost reply still closes the menu, with Escape only", hang, async () => {
  // Which reply is lost, and the keys that then reach the pane.
  for (const [lost, keys] of [["/model", ["escape"]], ["down", ["down", "escape"]]] as const) {
    const pane = switching();
    if (lost === "/model") pane.daemon.promptFailure = new Error("reply lost");
    pane.daemon.onKey = (key) => {
      pane.keys.push(key);
      if (key === lost) throw new Error("reply lost");
      pane.daemon.screen = fixture("idle-suggestion-ansi");
    };
    assert.deepEqual(receipt(await sendPrompt(pane.daemon, false, SWITCH_OPTIONS)), { accepted: true, sessionCommand: "unknown" }, lost);
    assert.deepEqual(pane.keys, keys, lost);
  }
});

void test("with only the closing reserve left a switch presses nothing but Escape", hang, async () => {
  const { daemon, keys } = switching();
  daemon.onKey = (key) => { keys.push(key); daemon.screen = fixture("idle-suggestion-ansi"); };
  assert.deepEqual(receipt(await sendPrompt(daemon, false, { ...SWITCH_OPTIONS, budgetMs: 4_500 })), { accepted: true, sessionCommand: "unknown" });
  assert.deepEqual(keys, ["escape"]);
});

void test("a model switch opens no menu over a working agent", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "working";
  assert.equal(refusalCode(await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, sessionCommand: "/session-model opus" })), "busy");
  assert.equal(daemon.typed(), false);
});

void test("a session command refuses a different terminal with the same pane and session", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.agentRecordSet = true;
  daemon.agentRecord = { agent: "claude", pane_id: PANE_ID, terminal_id: "replacement", agent_status: "idle",
    agent_session: { agent: "claude", value: SESSION_ID } };
  assert.equal(refusalCode(await sendPrompt(daemon, false, SESSION_COMMAND_OPTIONS)), "not-found");
  assert.equal(daemon.typed(), false);
});

void test("a command list that closes is delivered, and a dialog that stays is a menu", hang, async () => {
  const listed = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  listed.status = "idle";
  listed.afterPrompt = () => { listed.screens = [fixture("slash-autocomplete"), fixture("slash-autocomplete")]; };
  const closed = await sendPrompt(listed, false, SESSION_COMMAND_OPTIONS);
  assert.deepEqual(closed.outcome === "ok" ? closed.result : closed, { accepted: true, sessionCommand: "delivered" });
  const asking = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  asking.status = "idle";
  asking.afterPrompt = () => { asking.screen = QUESTION_SCREEN; };
  const stayed = await sendPrompt(asking, false, SESSION_COMMAND_OPTIONS);
  assert.deepEqual(stayed.outcome === "ok" ? stayed.result : stayed, { accepted: true, sessionCommand: "menu-open" });
  assert.ok(asking.methods().filter((method) => method === "pane.read").length > 2, "read again before answering");
});

void test("a slow reread after a session command ends at the list's own deadline", hang, async () => {
  const time = new SteppedTime();
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "idle";
  daemon.afterPrompt = () => { daemon.screen = fixture("slash-autocomplete"); };
  const answer = daemon.request.bind(daemon);
  let reads = 0;
  daemon.request = async (nodeId, method, params, expected, options = {}) => {
    // The second read after the command takes three seconds and is held to its deadline.
    if (method === "pane.read" && daemon.typed() && (reads += 1) === 2) {
      time.nowMs += 3_000;
      if (options.deadline !== undefined && time.nowMs >= options.deadline.atMs) throw new Error("deadline passed");
    }
    return await answer(nodeId, method, params, expected, options);
  };
  const reply = await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, time });
  assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, { accepted: true, sessionCommand: "unknown" });
});

void test("a question appearing after a session command write replaces the delivered result", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "idle";
  daemon.afterPrompt = () => { daemon.screen = QUESTION_SCREEN; };
  const time = new SteppedTime();
  const reply = await sendPrompt(socketDaemon(daemon, time, () => undefined), false, { ...SESSION_COMMAND_OPTIONS, time });
  assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, { accepted: true, sessionCommand: "menu-open" });
  assert.equal(daemon.calls.filter(({ method }) => method === "agent.prompt").length, 1);
});

void test("an ordinary guarded prompt reads, types and answers as before on a connector that can check for commands", hang, async () => {
  // Working over a half-typed box: the strict check would refuse both, the ordinary guard refuses neither.
  const daemon = new GuardDaemon("claude", [RULE, "❯\u00a0half a draft", RULE, "  cwd"].join("\n"));
  daemon.status = "working";
  const reply = await sendPrompt(daemon, true, { commandProof: PROOF });
  assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, { accepted: true });
  assert.deepEqual(daemon.calls, [
    { method: "agent.get", params: { target: PANE_ID } },
    { method: "pane.read", params: { pane_id: PANE_ID, source: "visible", lines: maxPaneReadLines("visible"), format: "text" } },
    { method: "agent.prompt", params: { target: PANE_ID, text: REPORT_TEXT } },
  ]);
});

void test("a command's proof is waited for, and none within Claude's start limit is not confirmed", hang, async () => {
  for (const [answers, result] of [
    [[undefined, undefined, { state: "done", entryId: "entry" }], { state: "done", entryId: "entry" }],
    [[], { state: "not-confirmed" }],
  ] as const) {
    const time = new SteppedTime();
    const frames: string[] = [];
    const link: ActionControlLink = { send: (text: string) => frames.push(text) };
    const left: unknown[] = [...answers];
    const executor = new ActionExecutor({ nodeId: NODE_ID, platform: "linux", clock: time.clock, timer: time.timer,
      client: new GuardDaemon("claude", IDLE_SCREEN), maxBudgetMilliseconds: 60_000, maxOutstandingActions: 4,
      isCurrentLink: (candidate) => candidate === link,
      commandProof: { ...PROOF, read: () => Promise.resolve(left.shift() as AgentCommandProof | undefined) } });
    executor.receive({ type: "connector.action.request", requestId: "proof-1", nodeId: NODE_ID, budgetMs: 45_000, fence: 3,
      daemonGeneration: 7, action: "agent.command.proof",
      payload: { claudeSessionId: SESSION_ID, command: "reconnect-tools", from: 0 } }, link);
    await settle();
    while (frames.length === 0 && time.step()) await settle();
    const reply = JSON.parse(frames[0] ?? "{}") as ConnectorActionReplyFrame;
    assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, result);
    if (answers.length === 0) assert.ok(time.nowMs >= CLAUDE_MCP_START_TIMEOUT_MILLISECONDS);
  }
});

// Claude Code's empty box after an API error, and Codex's with its dim placeholder.
const AFTER_ERROR_SCREEN = ["❯ go on", "", "⏺ API Error: 500", "", RULE, "❯\u00a0\u001b[2mSend a message to try again\u001b[22m", RULE, "  cwd │ Ctx: 3%"].join("\n");
const CODEX_EMPTY_SCREEN = [RULE, "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m", RULE].join("\n");
const CODEX_DRAFT_SCREEN = [RULE, "\u001b[1m›\u001b[0m half a codex draft", RULE].join("\n");
const promptFixture = (name: string) => readFileSync(new URL(`../../sidecar/test/fixtures/prompt/${name}.txt`, import.meta.url), "utf8");
const CODEX_WORKING_SCREEN = promptFixture("codex-0.174.0-working-ansi");
const CODEX_QUESTION_SCREEN = promptFixture("codex-0.162.1-queued-question-collapsed-ansi");
const IDLE_COMPOSER_SCREENS = [
  { kind: "claude", empty: IDLE_SCREEN, working: fixture("turn-running-ansi"), draft: fixture("idle-draft-ansi"),
    queued: [RULE, "❯\u00a0\u001b[2mPress up to edit queued messages\u001b[22m", RULE].join("\n"), menu: QUESTION_SCREEN },
  { kind: "codex", empty: CODEX_EMPTY_SCREEN, working: CODEX_WORKING_SCREEN, draft: CODEX_DRAFT_SCREEN,
    queued: ["• Queued follow-up inputs", "  ◦ queued notice", "", CODEX_EMPTY_SCREEN].join("\n"), menu: CODEX_QUESTION_SCREEN },
  { kind: "agy", empty: promptFixture("agy-1.5.27-empty-plain"), working: promptFixture("agy-1.5.27-working-plain"),
    draft: promptFixture("agy-1.5.27-typed-plain"), queued: promptFixture("agy-queued-turn-plain"),
    menu: promptFixture("agy-1.5.27-approval-plain") },
  { kind: "muse", empty: promptFixture("muse-1.4.25-empty-plain"), working: promptFixture("muse-1.4.25-working-plain"),
    draft: promptFixture("muse-1.5.5-windows-draft-ansi"), menu: promptFixture("muse-1.4.25-approval-plain") },
] as const;
const IDLE_WAKE = { extra: { requireIdleComposer: true }, expectedAgent: { sessionId: SESSION_ID, terminalId: "term_fixture" } };
const PROMPT_WRITES = new Set(["agent.prompt", "pane.send_text", "pane.send_keys"]);

void test("an idle-composer wake refuses extra prompt fields before any daemon call", hang, async () => {
  for (const field of ["requireEmptyInputLine", "inputLineCheck", "composerGuard", "verifySubmission", "unknownField"]) {
    const daemon = new GuardDaemon("claude", IDLE_SCREEN);
    daemon.status = "idle";
    const reply = await sendPrompt(daemon, false, { ...IDLE_WAKE, extra: { ...IDLE_WAKE.extra, [field]: true } });
    assert.equal(refusalCode(reply), "invalid-payload", field);
    assert.deepEqual(daemon.methods(), [], field);
  }
});

void test("an idle-composer wake refuses a draft that appears during the final agent lookup", hang, async () => {
  for (const { kind, empty, draft } of IDLE_COMPOSER_SCREENS) {
    const daemon = new GuardDaemon(kind, empty);
    daemon.status = "idle";
    daemon.afterAgentGet = () => { if (daemon.methods().includes("pane.read")) daemon.screen = draft; };
    const reply = await sendPrompt(daemon, false, IDLE_WAKE);
    assert.equal(reply.outcome, "refused", kind);
    assert.deepEqual(daemon.methods().filter(method => PROMPT_WRITES.has(method)), [], kind);
  }
});

void test("an unbound idle-composer wake checks the live occupant and rereads its composer before writing", hang, async () => {
  const daemon = new GuardDaemon("claude", IDLE_SCREEN);
  daemon.status = "idle";
  const reply = await sendPrompt(daemon, false, { extra: IDLE_WAKE.extra });
  assert.equal(reply.outcome, "ok");
  assert.deepEqual(daemon.methods(), ["agent.get", "pane.read", "agent.get", "pane.read", "agent.prompt"]);
});

void test("an idle-composer wake reads the pane at write time for each supported agent", hang, async () => {
  for (const { kind, empty } of [...IDLE_COMPOSER_SCREENS,
    { kind: "agy", empty: promptFixture("agy-task-strip-plain") },
    { kind: "muse", empty: promptFixture("muse-1.5.5-ask-me-plain") },
  ]) {
    for (const status of ["idle", "done"]) {
      const daemon = new GuardDaemon(kind, NO_COMPOSER_SCREEN);
      daemon.status = status;
      daemon.atPromptConnect = () => { daemon.screen = empty; };
      const reply = await sendPrompt(daemon, false, IDLE_WAKE);
      assert.equal(reply.outcome, "ok", kind);
      const methods = daemon.methods();
      assert.ok(methods.indexOf("pane.read") >= 0 && methods.indexOf("pane.read") < methods.indexOf("agent.prompt"), kind);
      assert.deepEqual(methods.filter(method => PROMPT_WRITES.has(method)), ["agent.prompt"], kind);
    }
  }
});

void test("an idle-composer wake writes nothing when the agent or composer is unsafe", hang, async () => {
  const failures: string[] = [];
  for (const { kind, empty, working, draft, menu, ...screens } of IDLE_COMPOSER_SCREENS) {
    const cases = [
      ["working status", empty, "working"], ["blocked status", empty, "blocked"], ["queued status", empty, "queued"],
      ["unknown status", empty, undefined], ["working screen", working, "idle"], ["draft", draft, "idle"], ["menu", menu, "idle"],
      ["unclear", NO_COMPOSER_SCREEN, "idle"], ["unreadable", new Error("pane read failed"), "idle"],
      ...("queued" in screens ? [["queued screen", screens.queued, "idle"] as const] : []),
      ...(kind === "agy" ? [
        ["blank multiline draft", [RULE, ">", "  ", RULE, "? for shortcuts   Gemini 4 Neon · high"].join("\n"), "idle"] as const,
        ["turn ending", promptFixture("agy-turn-ending-plain"), "idle"] as const,
        ["running background task", promptFixture("agy-background-command-derived-plain"), "idle"] as const,
        ["unclear background task", promptFixture("agy-background-clipped-derived-plain"), "idle"] as const,
      ] : []),
    ] as const;
    for (const [label, screen, status] of cases) {
      const daemon = new GuardDaemon(kind, screen);
      daemon.status = status;
      const reply = await sendPrompt(daemon, false, IDLE_WAKE);
      if (reply.outcome !== "refused" || daemon.methods().some(method => PROMPT_WRITES.has(method))) failures.push(`${kind}: ${label}`);
    }
  }
  assert.deepEqual(failures, []);
});

void test("an idle-composer wake refuses a changed or unsupported occupant without writing", hang, async () => {
  const failures: string[] = [];
  for (const { kind, empty } of IDLE_COMPOSER_SCREENS) {
    const identity = { agent: kind, pane_id: PANE_ID, terminal_id: "term_fixture", agent_status: "idle", agent_session: { value: SESSION_ID } };
    for (const [label, replacement, code] of [
      ["session", { ...identity, agent_session: { value: "another-session" } }, "not-found"],
      ["terminal", { ...identity, terminal_id: "another-terminal" }, "not-found"],
      ["missing", undefined, "not-found"],
      ["unsupported", { ...identity, agent: "other" }, "unsupported-action"],
      ["session after screen read", { ...identity, agent_session: { value: "another-session" } }, "not-found"],
    ] as const) {
      const daemon = new GuardDaemon(kind, empty);
      daemon.status = "idle";
      const replace = () => { daemon.agentRecordSet = true; daemon.agentRecord = replacement; };
      if (label === "session after screen read") {
        daemon.afterAgentGet = () => { if (daemon.methods().includes("pane.read")) replace(); };
      } else {
        daemon.atPromptConnect = replace;
      }
      const reply = await sendPrompt(daemon, false, IDLE_WAKE);
      if (refusalCode(reply) !== code || daemon.methods().some(method => PROMPT_WRITES.has(method))) failures.push(`${kind}: ${label}`);
    }
  }
  assert.deepEqual(failures, []);
});

const FAILED = { id: "turn-1", at: "2026-12-28T08:00:00.000Z", error: { code: "server_error", curable: true, message: "500" } };

async function retry(kind: string, screen: string, status: string, turn: typeof FAILED | { id: string; at: string } | null = FAILED,
  sessionId = SESSION_ID, promptFailure?: Error) {
  const daemon = new GuardDaemon(kind, screen);
  daemon.status = status;
  daemon.promptFailure = promptFailure;
  const asked: string[] = [];
  const reply = await sendPrompt(daemon, false, { requireFailedTurn: { sessionId, turnId: "turn-1" },
    failedTurns: { readTurn: (readKind, id) => { asked.push(`${readKind}:${id}`); return Promise.resolve(turn ?? undefined); } } });
  return { daemon, reply, asked };
}

void test("a retry is typed once into Claude or Codex that rests on that failed turn over an empty line", hang, async () => {
  for (const [kind, screen, status] of [["claude", AFTER_ERROR_SCREEN, "idle"], ["codex", CODEX_EMPTY_SCREEN, "done"]] as const) {
    const { daemon, reply, asked } = await retry(kind, screen, status);
    assert.deepEqual(reply.outcome === "ok" ? reply.result : reply, { accepted: true }, kind);
    assert.deepEqual(daemon.methods(), ["agent.get", "pane.read", "agent.prompt"], kind);
    assert.equal(daemon.promptWritesWithConnect, true);
    assert.deepEqual(asked, [`${kind}:${SESSION_ID}`]);
  }
});

void test("a retry types nothing and names what failed", hang, async () => {
  const cases = [
    ["claude draft", "claude", fixture("idle-draft-ansi"), "idle", FAILED, SESSION_ID, "prompt-draft-present"],
    ["codex draft", "codex", CODEX_DRAFT_SCREEN, "idle", FAILED, SESSION_ID, "prompt-draft-present"],
    ["claude question", "claude", PERMISSION_SCREEN, "idle", FAILED, SESSION_ID, "prompt-menu-open"],
    ["claude turn on screen", "claude", fixture("turn-running-ansi"), "done", FAILED, SESSION_ID, "busy"],
    ["codex working", "codex", CODEX_EMPTY_SCREEN, "working", FAILED, SESSION_ID, "busy"],
    ["unreadable screen", "claude", NO_COMPOSER_SCREEN, "idle", FAILED, SESSION_ID, "prompt-composer-unconfirmed"],
    ["another session", "claude", AFTER_ERROR_SCREEN, "idle", FAILED, "another-session", "not-found"],
    ["another turn", "claude", AFTER_ERROR_SCREEN, "idle", { ...FAILED, id: "turn-2" }, SESSION_ID, "failed-turn-changed"],
    ["a clean end", "codex", CODEX_EMPTY_SCREEN, "idle", { id: "turn-1", at: FAILED.at }, SESSION_ID, "failed-turn-changed"],
    ["a turn begun", "claude", AFTER_ERROR_SCREEN, "idle", null, SESSION_ID, "failed-turn-changed"],
    ["codex turn still shown", "codex", CODEX_WORKING_SCREEN, "idle", FAILED, SESSION_ID, "busy"],
    ["codex queued question", "codex", CODEX_QUESTION_SCREEN, "idle", FAILED, SESSION_ID, "prompt-menu-open"],
    ["codex blank typed lines", "codex", [RULE, "\u001b[1m›\u001b[0m ", "", RULE].join("\n"), "idle", FAILED, SESSION_ID, "prompt-composer-unconfirmed"],
    ["another kind", "gemini", CODEX_EMPTY_SCREEN, "idle", FAILED, SESSION_ID, "unsupported-action"],
  ] as const;
  for (const [name, kind, screen, status, turn, sessionId, code] of cases) {
    const { daemon, reply } = await retry(kind, screen, status, turn, sessionId);
    assert.equal(reply.outcome, "refused", name);
    assert.equal(refusalCode(reply), code, name);
    // A draft's rows go only to a sender that asked for them.
    assert.deepEqual(reply.outcome === "refused" ? reply.reason : reply, { code }, name);
    assert.equal(daemon.typed(), false, name);
  }
  // Beside the retry's condition every other field would be dropped unread.
  for (const extra of [
    { requireIdleEmpty: { claudeSessionId: SESSION_ID } }, { verifySubmission: true }, { composerGuard: true }, { inputLineCheck: true },
    { delivery: "queue" }, { attachments: [{ data: PNG_BASE64 }] }, { expectedAgent: { terminalId: "term_fixture", sessionId: SESSION_ID } },
    { firstClaudeBrief: { terminalId: "term_fixture", sessionId: SESSION_ID } },
  ]) {
    const both = new GuardDaemon("claude", AFTER_ERROR_SCREEN);
    both.status = "idle";
    const mixed = await sendPrompt(both, false, { extra, requireFailedTurn: { sessionId: SESSION_ID, turnId: "turn-1" },
      failedTurns: { readTurn: () => Promise.resolve(FAILED) } });
    assert.equal(refusalCode(mixed), "invalid-payload", Object.keys(extra)[0]);
    assert.equal(both.typed(), false);
  }
});

void test("a retry whose write got no answer is reported as unknown, not as refused", hang, async () => {
  const { daemon, reply } = await retry("claude", AFTER_ERROR_SCREEN, "idle", FAILED, SESSION_ID, new Error("socket closed"));
  assert.equal(daemon.typed(), true);
  assert.equal(reply.outcome, "unknown");
});

void test("a retry over queued messages or an unreadable turn file says so, and the log says what it read", hang, async () => {
  const unread = new Error("turn file gone");
  const gone = () => Promise.resolve(FAILED);
  for (const [screen, readTurn, code, guard, agentFailure] of [
    [[RULE, "❯\u00a0\u001b[2mPress up to edit queued messages\u001b[22m", RULE].join("\n"), () => Promise.resolve(FAILED), "prompt-messages-queued", "queued"],
    [AFTER_ERROR_SCREEN, () => Promise.reject(unread), "prompt-pane-unread", "not-reached"],
    [AFTER_ERROR_SCREEN, gone, "prompt-pane-unread", "not-reached", unread],
    [unread, gone, "prompt-pane-unread", "not-reached"],
  ] as const) {
    const daemon = new GuardDaemon("claude", screen);
    daemon.status = "idle";
    daemon.agentFailure = agentFailure;
    const diagnostics: string[] = [];
    const causes: unknown[] = [];
    const reply = await sendPrompt(daemon, false, { requireFailedTurn: { sessionId: SESSION_ID, turnId: "turn-1" },
      failedTurns: { readTurn }, diagnostics, causes });
    assert.equal(refusalCode(reply), code);
    assert.equal(daemon.typed(), false);
    assert.match(diagnostics.join("\n"), new RegExp(`guard=${guard} `, "u"));
    assert.equal(causes.includes(unread), code === "prompt-pane-unread");
  }
});

const CONFIRMED_BY = { confirmed: { pressId: "press-1", from: 7 } };

/** One strict send over an idle Claude pane; `compact.proof` answers what the conversation says. */
async function strictSend(required: object, text: string, state: AgentCompactProof["state"] = "confirmed", screen = "idle-suggestion-ansi") {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "idle";
  daemon.atPromptConnect = () => { daemon.screen = fixture(screen); };
  const asked: unknown[] = [];
  const commandProof: CommandProofReader = { ...PROOF, compact: (...args) => { asked.push(args); return Promise.resolve({ state }); } };
  const reply = await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, commandProof, sessionCommand: text,
    extra: { requireIdleEmpty: { claudeSessionId: SESSION_ID, ...required } } });
  return { daemon, asked, reply, result: reply.outcome === "ok" ? reply.result : reply };
}

void test("a guarded compact is typed only when its press is confirmed, and each other reading has its own refusal", hang, async () => {
  const confirmed = await strictSend({ sessionCommand: true, compact: CONFIRMED_BY }, "/compact");
  assert.deepEqual(confirmed.result, { accepted: true, sessionCommand: "delivered", transcriptMark: 42 });
  assert.deepEqual(confirmed.asked.map((call) => (call as unknown[]).slice(0, 3)), [[SESSION_ID, 7, "press-1"]]);
  assert.ok((confirmed.asked[0] as unknown[])[3] instanceof AbortSignal);
  const refusals = [["pending", "handoff-pending"], ["no-line", "handoff-unconfirmed"], ["outdated", "handoff-outdated"],
    ["queued", "prompt-messages-queued"], ["compacted", "handoff-compacted"], ["unreadable", "handoff-unreadable"]] as const;
  for (const [state, code] of refusals) {
    const { daemon, reply } = await strictSend({ sessionCommand: true, compact: CONFIRMED_BY }, "/compact", state);
    assert.equal(refusalCode(reply), code, state);
    assert.equal(daemon.typed(), false, state);
  }
});

void test("a conversation that cannot be opened refuses the compact as unreadable and is reported", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "idle";
  const diagnostics: string[] = [];
  const commandProof: CommandProofReader = { ...PROOF, mark: () => Promise.reject(new Error("EACCES")),
    compact: () => Promise.reject(new Error("EACCES")) };
  const reply = await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, commandProof, sessionCommand: "/compact", diagnostics,
    extra: { requireIdleEmpty: { claudeSessionId: SESSION_ID, sessionCommand: true, compact: CONFIRMED_BY } } });
  assert.equal(refusalCode(reply), "handoff-unreadable");
  assert.equal(daemon.typed(), false);
  assert.ok(diagnostics.includes("Could not read the conversation for a compaction proof"));
});

void test("a conversation with no mark still compacts on request, and refuses every send that reads from it", hang, async () => {
  const unopened: CommandProofReader = { ...PROOF, mark: () => Promise.reject(new Error("EACCES")) };
  const send = async (required: object, text: string) => {
    const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
    daemon.status = "idle";
    const reply = await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, commandProof: unopened, sessionCommand: text,
      extra: { requireIdleEmpty: { claudeSessionId: SESSION_ID, ...required } } });
    return { daemon, reply };
  };
  const anyway = await send({ sessionCommand: true, compact: {} }, "/compact");
  assert.deepEqual(anyway.reply.outcome === "ok" ? anyway.reply.result : anyway.reply, { accepted: true, sessionCommand: "delivered" });
  for (const [required, text] of [[{ handoffAsk: true }, REPORT_TEXT], [{ sessionCommand: true, compact: CONFIRMED_BY }, "/compact"]] as const) {
    const refused = await send(required, text);
    assert.equal(refusalCode(refused.reply), "handoff-unreadable");
    assert.equal(refused.daemon.typed(), false);
  }
});

void test("the composer is read after the confirmation, so text typed meanwhile stops the send", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "idle";
  const commandProof: CommandProofReader = { ...PROOF, compact: () => {
    daemon.screen = fixture("idle-draft-ansi");
    return Promise.resolve({ state: "confirmed" });
  } };
  const reply = await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, commandProof, sessionCommand: "/compact",
    extra: { requireIdleEmpty: { claudeSessionId: SESSION_ID, sessionCommand: true, compact: CONFIRMED_BY } } });
  assert.equal(refusalCode(reply), "prompt-draft-present");
  assert.equal(daemon.typed(), false);
});

void test("a guarded compact to a working agent is refused as busy and types nothing", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "working";
  const reply = await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, commandProof: PROOF, sessionCommand: "/compact",
    extra: { requireIdleEmpty: { claudeSessionId: SESSION_ID, sessionCommand: true, compact: {} } } });
  assert.equal(refusalCode(reply), "busy");
  assert.equal(daemon.typed(), false);
});

void test("a late answer to the handoff question keeps its mark", hang, async () => {
  const daemon = new GuardDaemon("claude", fixture("idle-suggestion-ansi"));
  daemon.status = "idle";
  const time = new SteppedTime();
  const frames: string[] = [];
  const write = Promise.withResolvers<void>();
  daemon.afterPrompt = () => write.promise;
  const reply = await sendPrompt(daemon, false, { ...SESSION_COMMAND_OPTIONS, commandProof: PROOF, budgetMs: 1999, time, frames,
    extra: { requireIdleEmpty: { claudeSessionId: SESSION_ID, handoffAsk: true } } });
  assert.equal(reply.outcome, "unknown");
  write.resolve();
  await settle();
  while (frames.length < 2 && time.step()) await settle();
  const late = JSON.parse(frames[1] ?? "null") as ConnectorActionReplyFrame | null;
  assert.deepEqual(late?.outcome === "ok" ? late.result : late, { accepted: true, transcriptMark: 42 });
});

void test("Compact anyway asks for no confirmation and keeps every other check", hang, async () => {
  const anyway = await strictSend({ sessionCommand: true, compact: {} }, "/compact", "outdated");
  assert.deepEqual(anyway.result, { accepted: true, sessionCommand: "delivered", transcriptMark: 42 });
  assert.deepEqual(anyway.asked, []);
  const draft = await strictSend({ sessionCommand: true, compact: {} }, "/compact", "confirmed", "idle-draft-ansi");
  assert.equal(refusalCode(draft.reply), "prompt-draft-present");
  assert.equal(draft.daemon.typed(), false);
});

void test("the handoff question is typed under the session command guard and answers with its mark", hang, async () => {
  const asked = await strictSend({ handoffAsk: true }, REPORT_TEXT);
  assert.deepEqual(asked.result, { accepted: true, transcriptMark: 42 });
  assert.equal(asked.daemon.promptWritesWithConnect, true);
  const draft = await strictSend({ handoffAsk: true }, REPORT_TEXT, "confirmed", "idle-draft-ansi");
  assert.equal(refusalCode(draft.reply), "prompt-draft-present");
  assert.equal(draft.daemon.typed(), false);
});

void test("a guarded compact that types anything but /compact, or is no session command, types nothing", hang, async () => {
  for (const [required, text] of [[{ sessionCommand: true, compact: {} }, "/clear"], [{ compact: {} }, "/compact"],
    [{ sessionCommand: true, handoffAsk: true }, "/compact"]] as const) {
    const { daemon, reply } = await strictSend(required, text);
    assert.equal(refusalCode(reply), "invalid-payload");
    assert.equal(daemon.typed(), false);
  }
});
