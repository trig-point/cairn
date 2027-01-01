import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LOOPBACK_BIND_HOST } from "@cairn/contract/install-config";
import { CLAUDE_FINAL, CODEX_FINAL } from "@cairn/connector";
import { agentStateSchema, type AgentStateMessage } from "@cairn/contract";

import { hostInboxStorage, openInbox } from "../src/director-inbox.ts";
import { QuestionAnswerHandler } from "../src/answer/index.ts";
import { API_ERROR_LABELS, apiErrorRetries, observeQuestionAnswers } from "../src/api-error-retries.ts";
import { FeedConsumer, type RawAgentSnapshot } from "../src/feed/index.ts";
import { SessionInputHandler, type DaemonInputPort } from "../src/input/index.ts";
import { occupiedLineReason } from "../src/input/occupied-line.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { LaneFinishedNotices } from "../src/router/lane-finished-notices.ts";
import type { NoticeReceipts, ReportOutcome } from "../src/router/report-prompts.ts";
import { agentList, CLAUDE_EMPTY_PROMPT_SCREEN, rawAgent, RecordingQuestionObserver, ScriptedFeedSource, ScriptedPaneReader } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS as timeout } from "./helpers.mts";
import { apiErrorNoticeParent } from "../src/compose.ts";
import { crewNoticeTargets } from "../src/crew-notice.ts";

const node = LOOPBACK_BIND_HOST;
const parentNode = "::1";
const session = "session-a";
const start = Date.parse("2026-12-17T14:00:00.000Z");
const minutes = (count: number) => count * 60_000;
type Port = Parameters<DaemonInputPort["submitPrompt"]>;
const settle = async () => { for (let turn = 0; turn < 10; turn += 1) await new Promise(resolve => setImmediate(resolve)); };

async function fixture(context: TestContext, { enabled = true, saved, parent = true, finished = false, storeNotices = false, reader, screen, foreignCrew = false, unknownCrew = false }:
  { enabled?: boolean; saved?: string; parent?: boolean; finished?: boolean; storeNotices?: boolean; reader?: ScriptedPaneReader; screen?: string; foreignCrew?: boolean; unknownCrew?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "api-error-retries-"));
  if (saved !== undefined) await writeFile(join(directory, "retries.json"), saved);
  const source = new ScriptedFeedSource(node);
  const manager = new ScriptedFeedSource(parentNode);
  const feed = new FeedConsumer([source, manager], { heartbeatSilenceMs: timeout,
    ...(reader === undefined ? {} : { question: { reader, observer: new RecordingQuestionObserver(), paneReadLines: 80 } }) });
  const asks = operatorAskDisposition(join(directory, "asks.sqlite"), undefined);
  source.open(1);
  manager.open(1);
  const orchestrator = rawAgent("orch", { role: "orchestrator", agent_status: "idle" });
  manager.emit(agentList([orchestrator]));
  let clock = start;
  const typed: { after: number; turnId: string | undefined }[] = [];
  const port = { refuse: false, turnChanged: false, claimFails: false };
  let connected = true;
  let delivery: ((lateReceipt: Port[4]) => Promise<void>) | undefined;
  const lines: string[] = [];
  const notices: string[] = [];
  const completions: string[] = [];
  let receipt: ReportOutcome | undefined = "written";
  let queued: NoticeReceipts | undefined;
  let refuseAsk = false;
  const lane = rawAgent("a", { agent_status: "idle", role: foreignCrew || unknownCrew ? "orchestrator" : "lane", ...(parent ? { parent_node: parentNode, parent_name: "agent-orch" } : {}) });
  const leases = new LeaseRegistry({ ttlMs: timeout });
  const input = new SessionInputHandler({
    leases, occurrenceLocator: feed,
    ...(screen === undefined ? {} : { readScreen: () => Promise.resolve(screen), occupiedLineReason }),
    locator: { locate: (nodeId, sessionId) => feed.locateSession(nodeId, sessionId) },
    port: {
      submitPrompt: (...[, , , validator, lateReceipt, , options]: Port) => {
        assert.equal(validator.admit().kind, "ok");
        if (port.refuse) return Promise.reject(Object.assign(new Error("prompt-composer-unconfirmed"), { nothingTyped: true }));
        // The words name no code: only the field may carry it.
        if (port.turnChanged) return Promise.reject(Object.assign(new Error("refused"), { nothingTyped: true, refusal: "failed-turn-changed" }));
        validator.onWriteSent?.();
        typed.push({ after: (clock - start) / 60_000, turnId: options?.requireFailedTurn?.turnId });
        return delivery?.(lateReceipt) ?? Promise.resolve();
      },
    } as Partial<DaemonInputPort> as DaemonInputPort,
    observer: { readRecent: () => Promise.resolve("") },
    deliveryTimeoutMs: timeout, pollIntervalMs: 1, observationLines: 40,
  });
  const owner = { ref: { kind: "session", node: parentNode, value: JSON.stringify(["claude", "session-orch"]) } } as const;
  const db = storeNotices ? openInbox(join(directory, "inbox")) : undefined, inbox = db && hostInboxStorage(() => db, assert.fail);
  const open = () => apiErrorRetries({
    enabled, path: join(directory, "retries.json"), feed, input,
    leases: { release: (...args) => leases.release(...args), claim: (...args) => {
      if (port.claimFails) throw new Error("claim failed");
      return leases.claim(...args);
    } },
    authority: { holderOf: () => undefined }, holdsOperatorView: () => false, isConnected: () => connected,
    log: line => { lines.push(line); }, now: () => clock,
    notices: {
      asks: { ...asks, postPressAsk: details => refuseAsk ? "Operator asks unavailable" : asks.postPressAsk(details) },
      parentOf: row => {
        if (!foreignCrew && !unknownCrew) return LaneFinishedNotices.parentOf(feed, row);
        const designation = { ref: { kind: "session" as const, node: parentNode, value: JSON.stringify(["claude", "session-orch"]) }, label: "director", updatedAt: new Date(start).toISOString() };
        return apiErrorNoticeParent(feed, row, () => designation, subject => crewNoticeTargets(feed, unknownCrew ? { ...subject, agentId: "missing" } : subject, () => designation, () => [], undefined, assert.fail));
      },
      inbox: inbox && { accepts: () => true, withdraw: id => inbox.withdrawHostNotice(id).kind === "withdrawn" },
      reports: { submitNotice: (target, text, callbacks, delivery) => {
        if (inbox && typeof delivery === "object" && "id" in delivery)
          return assert.equal(inbox.appendNotice(owner, { ...delivery, box: "lanes", subject: owner.ref, text }).kind, "stored");
        assert.equal(target.sessionId, "session-orch");
        assert.equal(callbacks?.respectDraft, true);
        notices.push(text);
        queued = callbacks;
        if (receipt !== undefined) callbacks?.settled(receipt);
      } },
    },
  });
  let retries = open();
  feed.setApiErrorRetry((...args) => retries.view(...args));
  const states: AgentStateMessage[] = [];
  const record = (frames: AgentStateMessage[]) => feed.subscribe(({ nodeId, message }) => {
    if (nodeId === node && message.type === "agent.state") frames.push(agentStateSchema.parse(message));
  });
  const unsubscribeStates = record(states);
  const completionNotices = finished ? new LaneFinishedNotices({
    feed, readApiErrorTurn: (...parts) => retries.finishedTurn(...parts),
    reports: { onReportAttempts: () => () => undefined, submitNotice: (_target, text) => { completions.push(text); } },
  }) : undefined;
  context.after(async () => {
    completionNotices?.close();
    retries.close();
    unsubscribeStates();
    feed.close();
    asks.close();
    db?.close();
    await rm(directory, { recursive: true, force: true });
  });

  let turn = { id: "turn-0", at: new Date(start).toISOString() } as Record<string, unknown>;
  let completion = 0;
  const list = async (others: readonly RawAgentSnapshot[] = []) => {
    source.emit(agentList([{ ...lane, completion_seq: completion, last_turn: turn as never }, ...others]));
    await settle();
  };
  return {
    typed, port, lines, directory, notices, completions, openAsks: () => asks.openAskIds(),
    states,
    stored: () => inbox?.openEntries(owner, "lanes"),
    view: () => feed.getRoster().find(frame => frame.nodeId === node)?.message.apiErrorRetry,
    replay() {
      const frames: AgentStateMessage[] = [];
      record(frames)();
      return frames.at(-1)?.apiErrorRetry;
    },
    connected: (value: boolean) => { connected = value; },
    delivery: (send: typeof delivery) => { delivery = send; },
    receipt: (outcome: ReportOutcome | undefined) => { receipt = outcome; },
    sendQueuedNotice: () => {
      assert.ok(queued?.beforeDispatch);
      queued.beforeDispatch();
    },
    refuseAsk: (refused: boolean) => { refuseAsk = refused; },
    wanted: () => queued?.wanted?.(),
    removeMachine: () => retries.removeMachine?.(node),
    list,
    managerList: (last_turn: RawAgentSnapshot["last_turn"], agent_status = orchestrator.agent_status) =>
      manager.emit(agentList([{ ...orchestrator, last_turn, agent_status }])),
    managerDisconnect: () => manager.close("test link interrupted"),
    managerReconnect: () => manager.open(2),
    disconnect: () => source.close("test link interrupted"),
    reopen: () => source.open(2),
    gone() {
      source.open(2);
      source.emit(agentList([]));
    },
    savedText: () => readFile(join(directory, "retries.json"), "utf8"),
    async works() {
      source.emit(agentList([{ ...lane, completion_seq: completion, agent_status: "working" }]));
      await settle();
    },
    write: (keys?: readonly string[]) => retries.onWrite(
      { inputAdmission: { nodeId: node, sessionId: session, paneId: "pane-a", ownerId: "web", epoch: 1, origin: "operator" } }, keys),
    /** A folder where the temporary file goes makes every save fail until it is removed. */
    blockSaves: () => mkdir(join(directory, "retries.json.tmp")),
    allowSaves: () => rm(join(directory, "retries.json.tmp"), { recursive: true }),
    /** The newest turn ends now, in an API error unless `clean`. */
    async ends(id: string, { clean = false, curable = true, workedAt, at = clock, code = "overloaded" }:
      { clean?: boolean; curable?: boolean; workedAt?: number; at?: number; code?: string } = {}) {
      turn = { id, at: new Date(at).toISOString(), ...(clean ? {} : { error: { code, curable, message: "private transcript text" } }),
        ...(workedAt === undefined ? {} : { workedAt: new Date(workedAt).toISOString() }) };
      completion += 1;
      await list();
    },
    async pass(count: number) {
      clock += minutes(count);
      await list();
    },
    now: () => clock,
    async answerText(written: boolean) {
      const answerPort = observeQuestionAnswers({
        readPane: () => Promise.resolve(""),
        sendKeys: () => assert.fail("the answer write is text"),
        submitPrompt: () => assert.fail("the answer write is text"),
        sendText: () => Promise.resolve(written ? { kind: "written" } : { kind: "delivery-unconfirmed", message: "unconfirmed" }),
      }, (...args) => retries.onAnswer(...args), () => clock);
      await answerPort.sendText({ nodeId: node, paneId: "pane-a",
        caller: { sessionKey: { nodeId: node, sessionId: session }, ownerId: "web", epoch: 1 },
        admission: { admit: () => ({ kind: "ok" }) } }, "Staging");
    },
    async answer() {
      const screen = await readFile(new URL("./fixtures/answer/claude-question-visible.txt", import.meta.url), "utf8");
      const lease = leases.claim({ nodeId: node, sessionId: session }, "web", "claim");
      assert.equal(lease.type, "lease.granted");
      const handler = new QuestionAnswerHandler({
        reader: { current: () => ({ paneId: "pane-a", sessionId: session, status: "blocked", inputState: "question", agentKind: "claude" }) },
        leases,
        port: observeQuestionAnswers({
          readPane: () => Promise.resolve(screen),
          sendKeys: () => Promise.resolve({ kind: "written" }),
          sendText: () => assert.fail("option answers use keys"),
          submitPrompt: () => assert.fail("option answers use keys"),
        }, (...args) => retries.onAnswer(...args), () => clock),
      });
      const questionId = await handler.questionIdFor(node, "a");
      assert.ok(questionId);
      try {
        const answer = await handler.handleClientMessage({ type: "agent.question.answer", requestId: "answer", nodeId: node, sessionId: session,
          agentId: "a", questionId, epoch: lease.epoch, answer: "Staging" }, "web");
        assert.partialDeepStrictEqual(answer, { type: "question.answer.accepted", outcome: "written" });
      } finally {
        leases.release({ nodeId: node, sessionId: session }, "web", lease.epoch, "claim");
      }
    },
    /** Time goes by with no list: the agent is at work. */
    wait: (count: number) => { clock += minutes(count); },
    stop: () => retries.onWrite({ guardedStop: true,
      inputAdmission: { nodeId: node, sessionId: session, paneId: "pane-a", ownerId: "web", epoch: 1, origin: "operator" } }, ["escape"]),
    restart() {
      retries.close();
      retries = open();
      feed.restateApiErrorRetry();
    },
  };
}

void test("an API error retry types once over the highlighted hint", { timeout }, async context => {
  const rule = "─".repeat(60);
  const screen = [rule, "❯\u00a0\u001b[0m\u001b[7mS\u001b[0m\u001b[2mend a message to try again\u001b[0m\r", rule].join("\n");
  const agent = await fixture(context, { screen });
  await agent.ends("turn-1");
  await agent.pass(1);
  assert.deepEqual(agent.typed, [{ after: 1, turnId: "turn-1" }]);
  await agent.pass(1);
  assert.equal(agent.typed.length, 1);
});

void test("an agent that stopped on an API error goes on after a minute, over that turn", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(0.5);
  assert.deepEqual(agent.typed, []);
  await agent.pass(0.5);
  assert.deepEqual(agent.typed, [{ after: 1, turnId: "turn-1" }]);
  await agent.ends("turn-2", { clean: true });
  await agent.pass(300);
  assert.equal(agent.typed.length, 1);
});

void test("an API error retry waits for the reconnected pane's input read", { timeout }, async context => {
  const reader = new ScriptedPaneReader();
  reader.screens.set("pane-a", CLAUDE_EMPTY_PROMPT_SCREEN);
  const agent = await fixture(context, { reader });
  await agent.ends("turn-1");
  agent.disconnect();
  reader.manual = true;
  agent.reopen();
  await agent.pass(1);
  assert.equal(reader.pendingCount, 1);
  assert.deepEqual(agent.typed, []);
  reader.settleOldest();
  await settle();
  await agent.list();
  assert.deepEqual(agent.typed, [{ after: 1, turnId: "turn-1" }]);
});

void test("broadcasts and replays confirmed continuation until a clean turn ends", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("first");
  const at = new Date(start + minutes(1)).toISOString();
  const waiting = { kind: "waiting", nextTryAt: at };
  assert.deepEqual(agent.states.at(-1)?.apiErrorRetry, waiting);
  assert.deepEqual(agent.replay(), waiting);
  assert.deepEqual(agent.view(), waiting);
  await agent.pass(1);
  const continued = { kind: "continued", continuedAt: at };
  assert.deepEqual(agent.states.at(-1)?.apiErrorRetry, continued);
  assert.deepEqual(agent.replay(), continued);
  assert.match(await agent.savedText(), /"continuedAt":\d+/u);
  await agent.works();
  agent.restart();
  assert.deepEqual(agent.replay(), continued);
  agent.write();
  assert.deepEqual(agent.view(), continued);
  await agent.ends("clean", { clean: true });
  assert.equal(agent.states.at(-1)?.apiErrorRetry, undefined);
  agent.restart();
  assert.equal(agent.replay(), undefined);
});

void test("changes waiting time only when the broadcast value changes", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("failed");
  const initial = agent.states.length;
  agent.connected(false);
  assert.deepEqual(agent.view(), { kind: "waiting" });
  assert.deepEqual(agent.replay(), { kind: "waiting" });
  await agent.list();
  assert.equal(agent.states.length, initial + 1);
  assert.deepEqual(agent.states.at(-1)?.apiErrorRetry, { kind: "waiting" });
  await agent.list();
  assert.equal(agent.states.length, initial + 1);
  agent.connected(true);
  agent.port.refuse = true;
  await agent.pass(1);
  assert.deepEqual(agent.states.at(-1)?.apiErrorRetry, { kind: "waiting", nextTryAt: new Date(start + minutes(2)).toISOString() });
  agent.port.refuse = false;
  agent.port.turnChanged = true;
  await agent.pass(1);
  assert.equal(agent.states.at(-1)?.apiErrorRetry, undefined);
});

void test("an unconfirmed send survives restart as waiting and a late receipt confirms only the current attempt", { timeout }, async context => {
  const agent = await fixture(context);
  let firstReceipt: Port[4];
  agent.delivery(receipt => {
    firstReceipt = receipt;
    return Promise.reject(new Error("connection lost before receipt"));
  });
  await agent.ends("first");
  await agent.pass(1);
  assert.equal(agent.view()?.kind, "waiting");
  agent.restart();
  firstReceipt?.();
  assert.equal(agent.view()?.kind, "waiting");

  let nextReceipt: Port[4];
  agent.delivery(receipt => {
    nextReceipt = receipt;
    return Promise.reject(new Error("connection lost before receipt"));
  });
  await agent.pass(2);
  assert.equal(agent.view()?.kind, "waiting");
  nextReceipt?.();
  const continued = { kind: "continued", continuedAt: new Date(agent.now()).toISOString() };
  assert.deepEqual(agent.states.at(-1)?.apiErrorRetry, continued);
  agent.wait(1);
  nextReceipt?.();
  agent.restart();
  assert.deepEqual(agent.view(), continued);
});

void test("holds the fifth in-flight try at waiting and publishes continued on receipt", { timeout }, async context => {
  const agent = await fixture(context);
  agent.receipt(undefined);
  await agent.ends("first");
  for (const [index, delay] of [1, 2, 5, 30].entries()) {
    await agent.pass(delay);
    await agent.ends(`failure-${index}`);
  }
  const delivery = Promise.withResolvers<void>();
  agent.delivery(() => delivery.promise);
  try {
    await agent.pass(120);
    assert.equal(agent.typed.length, 5);
    assert.deepEqual(agent.view(), { kind: "waiting" });
    agent.sendQueuedNotice();
    assert.deepEqual(agent.view(), { kind: "waiting" });
  } finally {
    delivery.resolve();
  }
  await settle();
  assert.deepEqual(agent.states.at(-1)?.apiErrorRetry, { kind: "continued", continuedAt: new Date(agent.now()).toISOString() });
  await agent.ends("same-code");
  assert.deepEqual(agent.view(), { kind: "exhausted", reason: "tries-used" });
  await agent.pass(12 * 60 + 1);
  assert.deepEqual(agent.view(), { kind: "exhausted", reason: "too-old" });
});

void test("a refused retry rolls back the attempt but keeps the delivered manager notice", { timeout }, async context => {
  const agent = await fixture(context);
  agent.receipt(undefined);
  await agent.ends("first");
  for (const [index, wait] of [1, 2, 5].entries()) {
    await agent.pass(wait);
    await agent.ends(`failure-${index}`);
  }
  const delivery = Promise.withResolvers<void>();
  agent.delivery(() => delivery.promise);
  try {
    await agent.pass(30);
    assert.equal(agent.typed.length, 4);
    agent.sendQueuedNotice();
  } finally {
    delivery.reject(Object.assign(new Error("refused before typing"), { nothingTyped: true }));
  }
  await settle();
  const record = (JSON.parse(await agent.savedText()) as Record<string, unknown>)[JSON.stringify([node, session])];
  assert.partialDeepStrictEqual(record, { tries: 3, told: "sent" });
});

void test("a reply, Stop or a new failed turn overrides a pending retry receipt", { timeout }, async context => {
  for (const replacedBy of ["reply", "stop", "failure"] as const) {
    const agent = await fixture(context);
    const delivery = Promise.withResolvers<void>();
    await agent.ends("first");
    agent.delivery(() => delivery.promise);
    const expected = replacedBy === "failure"
      ? { kind: "waiting", nextTryAt: new Date(agent.now() + minutes(3)).toISOString() } : undefined;
    try {
      await agent.pass(1);
      assert.deepEqual(agent.view(), { kind: "waiting" });
      if (replacedBy === "reply") agent.write();
      if (replacedBy === "stop") agent.stop();
      if (replacedBy === "failure") await agent.ends("second");
      assert.deepEqual(agent.view(), expected);
    } finally {
      delivery.resolve();
    }
    await settle();
    assert.deepEqual(agent.states.at(-1)?.apiErrorRetry, expected);
  }
});

void test("an old non-curable turn needs no saved stop and can be answered", { timeout }, async context => {
  const agent = await fixture(context);
  const age = minutes(12 * 60 + 1);
  await agent.ends("old", { curable: false, code: "model_not_found", at: agent.now() - age });
  assert.deepEqual(agent.view(), { kind: "not-curable", label: "Wrong model name" });
  await assert.rejects(agent.savedText(), { code: "ENOENT" });
  agent.write();
  assert.equal(agent.states.at(-1)?.apiErrorRetry, undefined);
  agent.wait(1);
  await agent.ends("new", { curable: false, code: "constructor" });
  assert.deepEqual(agent.view(), { kind: "not-curable", label: "Stopped on an API error" });
});

void test("an older retry streak uses the newest turn's age after restart", { timeout }, async context => {
  const saved = JSON.stringify({ [JSON.stringify([node, session])]: {
    turnId: "old", code: "overloaded", firstAt: start - minutes(13 * 60), tries: 1, triedAt: start - minutes(13 * 60),
  } });
  const agent = await fixture(context, { saved });
  await agent.ends("new");
  const expected = { kind: "waiting", nextTryAt: new Date(start + minutes(2)).toISOString() };
  assert.deepEqual(agent.view(), expected);
  agent.restart();
  assert.deepEqual(agent.replay(), expected);
});

void test("a disabled or invalid retry record contributes no retry status", { timeout }, async context => {
  for (const options of [{ enabled: false }, { saved: '{"invalid":{"turnId":"one","code":"other","firstAt":0,"tries":0,"triedAt":"now"}}' },
    { saved: '{"invalid":{"turnId":"one","code":"other","firstAt":0,"tries":0,"continuedAt":null}}' },
    { saved: '{"invalid":{"turnId":"one","code":"other","firstAt":0,"tries":0,"continuedAt":253402300800000}}' },
    { saved: '{"invalid":{"turnId":"one","code":"other","firstAt":0,"tries":0,"triedAt":-1}}' }]) {
    const agent = await fixture(context, options);
    await agent.ends("failed", { curable: false, code: "model_not_found" });
    assert.equal(agent.replay(), undefined);
  }
});

void test("a retry near year 10000 can be replayed without an out-of-range time", { timeout }, async context => {
  const agent = await fixture(context);
  const at = Date.parse("9999-12-31T23:59:30.000Z");
  agent.wait((at - start) / minutes(1));
  await agent.ends("near-limit");
  assert.deepEqual(agent.replay(), { kind: "waiting" });
});

void test("an error close to its age limit does not advertise an ineligible retry", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("old", { at: start - minutes(12 * 60 - 0.5) });
  assert.deepEqual(agent.replay(), { kind: "waiting" });
});

void test("a later save prunes departed continuations after the retention period", { timeout }, async context => {
  const departed = JSON.stringify([node, "departed"]);
  const saved = JSON.stringify({ [departed]: {
    turnId: "old", code: "overloaded", firstAt: start, triedAt: start, continuedAt: start, tries: 1,
  } });
  const agent = await fixture(context, { saved });
  agent.wait(7 * 24 * 60 + 1);
  await agent.ends("new");
  assert.equal(Object.hasOwn(JSON.parse(await agent.savedText()) as Record<string, unknown>, departed), false);
});

void test("API error labels cover each final provider code with fixed text", () => {
  const expected = {
    authentication_failed: "Sign-in failed",
    oauth_org_not_allowed: "Organization not allowed",
    billing_error: "Billing error",
    rate_limit: "Rate limit reached",
    invalid_request: "Invalid request",
    model_not_found: "Wrong model name",
    max_output_tokens: "Output limit reached",
    unknown: "Stopped on an API error",
    context_window_exceeded: "Context window full",
    usage_limit_exceeded: "Usage limit reached",
    server_overloaded: "API overloaded",
    http_connection_failed: "API connection failed",
    response_stream_connection_failed: "API stream connection failed",
    response_too_many_failed_attempts: "Too many failed API attempts",
    internal_server_error: "API server error",
    unauthorized: "API access denied",
    bad_request: "Invalid request",
    sandbox_error: "Sandbox error",
    thread_rollback_failed: "Conversation rollback failed",
    cyber_policy: "Blocked by cyber policy",
    other: "Stopped on an API error",
    session_budget_exceeded: "Session budget reached",
    api_key_spend_limit_exceeded: "API key spending limit reached",
    project_spend_limit_exceeded: "Project spending limit reached",
    organization_spend_limit_exceeded: "Organization spending limit reached",
    gateway_spend_limit_exceeded: "Gateway spending limit reached",
    rate_limit_exceeded: "Rate limit reached",
    flex_unavailable: "Flex unavailable",
    policy_capacity_unavailable: "Policy capacity unavailable",
    inference_hook_denied: "Request denied by inference hook",
    bio_policy: "Blocked by biology policy",
    misalignment_policy_violation: "Blocked by alignment policy",
    too_many_denials: "Too many denied requests",
    invalid_prompt: "Invalid prompt",
    active_turn_not_steerable: "Active turn cannot be steered",
  };
  assert.deepEqual(new Set(Object.keys(expected)), new Set([...CLAUDE_FINAL, ...CODEX_FINAL]));
  assert.deepEqual(Object.fromEntries(API_ERROR_LABELS), expected);
});

void test("errors in a row are tried after 1, 2, 5, 30 and 120 minutes, then no more", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  for (const [index, wait] of [1, 2, 5, 30, 120].entries()) {
    await agent.pass(wait - 0.5);
    assert.equal(agent.typed.length, index);
    await agent.pass(0.5);
    assert.equal(agent.typed.length, index + 1);
    // Work up to the try itself, as a cut-off answer leaves it, never starts the count again.
    await agent.ends(`turn-${index + 2}`, { workedAt: agent.now() });
  }
  await agent.pass(300);
  assert.deepEqual(agent.typed.map(each => each.after), [1, 3, 8, 38, 158]);
});

void test("more than ten minutes of work after a try starts the count again", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(1);
  await agent.works();
  agent.wait(12);
  await agent.ends("turn-2", { workedAt: agent.now() });
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["turn-1", "turn-2"]);
  assert.equal(agent.typed[1]!.after, 14);
});

void test("an error that a retry cannot cure is not tried", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1", { curable: false });
  await agent.pass(300);
  assert.deepEqual(agent.typed, []);
});

void test("an agent that a person stopped stays stopped through a later error", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.stop();
  await agent.pass(5);
  await agent.ends("turn-2");
  await agent.pass(5);
  assert.deepEqual(agent.typed, []);
});

void test("a refused check types nothing, spends no try and waits a minute", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.port.refuse = true;
  await agent.pass(1);
  agent.port.refuse = false;
  await agent.pass(0.5);
  assert.equal(agent.typed.length, 0);
  await agent.pass(0.5);
  await agent.ends("turn-2");
  await agent.pass(2);
  assert.deepEqual(agent.typed.map(each => each.after), [2, 4]);
});

void test("a machine that says another turn is the last one is not asked again for the old one", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.port.turnChanged = true;
  await agent.pass(1);
  agent.port.turnChanged = false;
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  assert.equal(agent.lines.filter(line => line.endsWith("the machine answered failed-turn-changed")).length, 1);
});

void test("a try that cannot be saved or that fails waits a minute before the next", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.blockSaves();
  await agent.pass(1);
  await agent.pass(0.5);
  assert.equal(agent.lines.filter(line => line.includes("not saved")).length, 1);
  await agent.allowSaves();
  agent.port.claimFails = true;
  await agent.pass(0.25);
  assert.equal(agent.lines.filter(line => line.includes("failed")).length, 0);
  await agent.pass(0.25);
  await agent.pass(0.5);
  assert.equal(agent.lines.filter(line => line.includes("failed")).length, 1);
  assert.equal(agent.typed.length, 0);
});

void test("a Stop holds through the interrupted turn and later errors until a person writes", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.works();
  agent.stop();
  await agent.ends("turn-1", { clean: true });
  await agent.pass(2);
  await agent.ends("turn-2");
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  agent.write();
  agent.wait(1);
  await agent.ends("turn-3");
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["turn-3"]);
});

void test("a person's write after a Stop never retries the turn that had already failed", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.works();
  agent.stop();
  await agent.ends("turn-1");
  agent.write();
  await agent.pass(1);
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  await agent.ends("turn-2");
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["turn-2"]);
});

void test("keys that put no words into the conversation end no Stop", { timeout }, async context => {
  const agent = await fixture(context);
  agent.stop();
  agent.write(["ctrl+u", "escape", "shift+up", "shift+down"]);
  await agent.ends("turn-1");
  await agent.pass(5);
  assert.deepEqual(agent.typed, []);
});

void test("an hour idle before short work does not start the count again", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(1);
  agent.wait(60);
  await agent.works();
  agent.wait(0.05);
  await agent.ends("turn-2", { workedAt: agent.now() });
  await agent.pass(1);
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.after), [1, 63.05]);
});

void test("a Stop that could not be saved is written at the next list, without a path in the log", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.blockSaves();
  agent.stop();
  await agent.allowSaves();
  await agent.works();
  agent.restart();
  await agent.ends("turn-2");
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  assert.equal(agent.lines.filter(line => line.includes("not saved (EISDIR)")).length, 1);
  assert.equal(agent.lines.filter(line => line.includes(agent.directory)).length, 0);
});

void test("arrow keys alone leave the tries running, and typing ends them", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  agent.write(["up", "up", "down"]);
  await agent.pass(1);
  assert.equal(agent.typed.length, 1);
  await agent.ends("turn-2");
  agent.write(["up", "enter"]);
  await agent.pass(5);
  assert.equal(agent.typed.length, 1);
});

void test("a saved file that is not in its form turns retries off and is left alone", { timeout }, async context => {
  const agent = await fixture(context, { saved: '{"old":{}}' });
  await agent.ends("turn-1");
  await agent.pass(5);
  assert.equal(agent.typed.length, 0);
  assert.equal(await agent.savedText(), '{"old":{}}');
});

void test("a host restart keeps the tries already made and their times", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("turn-1");
  await agent.pass(1);
  await agent.ends("turn-2");
  agent.restart();
  await agent.pass(1);
  assert.equal(agent.typed.length, 1);
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.after), [1, 3]);
});

void test("a confirmed retry is never resent for the same failed turn after restart", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("first");
  await agent.pass(1);
  const continued = { kind: "continued", continuedAt: new Date(agent.now()).toISOString() };
  agent.restart();
  agent.port.refuse = true;
  await agent.pass(2);
  assert.deepEqual(agent.replay(), continued);
  agent.port.refuse = false;
  await agent.pass(1);
  assert.equal(agent.typed.length, 1);
  assert.deepEqual(agent.replay(), continued);
  await agent.ends("replacement");
  await agent.pass(2);
  assert.deepEqual(agent.typed.map(attempt => attempt.turnId), ["first", "replacement"]);
});

void test("with the setting off nothing is sent", { timeout }, async context => {
  const agent = await fixture(context, { enabled: false });
  await agent.ends("turn-1");
  await agent.pass(300);
  assert.deepEqual(agent.typed, []);
});

void test("with retries off a failed finish still sends the ordinary notice immediately", { timeout }, async context => {
  const agent = await fixture(context, { enabled: false, finished: true });
  await agent.works();
  await agent.ends("failed");
  assert.match(agent.completions[0] ?? "", /finished its turn/u);
  assert.deepEqual(agent.notices, []);
});

void test("the orchestrator hears once when the third retry has failed, even after a host restart", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("first");
  for (const [index, wait] of [1, 2, 5, 30, 120].entries()) {
    await agent.pass(wait);
    if (index < 3) assert.deepEqual(agent.notices, []);
    await agent.ends(`failed-${index}`);
    if (index === 2) {
      assert.deepEqual(agent.notices, ["Automated notice: lane agent-a on 127.0.0.1 stopped on an API error (overloaded) at 9:00 AM ET. Harborwall tried 3 times; the next try is at 9:38 AM ET."]);
      agent.restart();
      await agent.list();
      assert.equal(agent.notices.length, 1);
    }
  }
  assert.equal(agent.typed.length, 5);
  assert.equal(agent.notices.length, 1);
  assert.equal(agent.lines.filter(line => line.includes("notice sent")).length, 1);
});

void test("a wrong model is reported immediately without trying it again", { timeout }, async context => {
  const agent = await fixture(context);
  await agent.ends("wrong-model", { curable: false, code: "model-not-found" });
  assert.equal(agent.notices.length, 1);
  assert.match(agent.notices[0]!, /\(model-not-found\).*Harborwall can't fix this one/u);
  await agent.pass(60);
  assert.deepEqual(agent.typed, []);
  assert.equal(agent.notices.length, 1);
  assert.ok(!(await agent.savedText()).includes("private transcript text"));
});

void test("a stopped receiver gets the held notice when its own turn ends cleanly", { timeout }, async context => {
  const agent = await fixture(context);
  const at = new Date(agent.now()).toISOString();
  agent.managerList({ id: "manager-error", at, error: { curable: true, code: "overloaded", message: "" } });
  await agent.ends("lane-error", { curable: false });
  assert.deepEqual(agent.notices, []);
  agent.managerList({ id: "manager-clean", at });
  assert.equal(agent.notices.length, 1);
  await agent.ends("clean", { clean: true });
  agent.managerList(undefined, "working");
  await agent.ends("another-stop", { curable: false });
  assert.equal(agent.notices.length, 2);
});

void test("a missing manager roster holds the notice until routing is known", { timeout }, async context => {
  const agent = await fixture(context);
  agent.managerDisconnect();
  await agent.ends("lane-error", { curable: false });
  assert.deepEqual([agent.notices, agent.openAsks()], [[], []]);
  agent.managerReconnect();
  agent.managerList(undefined);
  assert.equal(agent.notices.length, 1);
});

void test("a definite notice refusal waits a minute and an unknown delivery survives restart as told", { timeout }, async context => {
  const agent = await fixture(context);
  agent.receipt("not-written");
  await agent.ends("wrong-model", { curable: false });
  assert.equal(agent.notices.length, 1);
  await agent.pass(0.5);
  assert.equal(agent.notices.length, 1);
  agent.receipt("possibly-written");
  await agent.pass(0.5);
  agent.restart();
  await agent.pass(2);
  assert.equal(agent.notices.length, 2);
  assert.equal(agent.lines.filter(line => line.includes("notice refused")).length, 1);
});

void test("a foreign orchestrator's API error opens an operator question", { timeout }, async context => {
  const agent = await fixture(context, { foreignCrew: true, parent: false });
  await agent.ends("first", { curable: false });
  assert.equal(agent.openAsks().length, 1);
  assert.deepEqual(agent.notices, []);
  assert.ok(agent.lines.some(line => line.includes("ask posted")));
});

void test("an API error notice names an unknown crew", { timeout }, async context => {
  const agent = await fixture(context, { unknownCrew: true, parent: false });
  await agent.ends("first", { curable: false });
  assert.equal(agent.openAsks().length, 0);
  assert.equal(agent.notices.length, 1);
  assert.match(agent.notices[0]!, /No crew could be determined\.$/u);
});

void test("an unparented stop has one operator ask and going on withdraws it", { timeout }, async context => {
  const agent = await fixture(context, { parent: false });
  await agent.ends("first", { curable: false });
  const open = agent.openAsks();
  assert.equal(open.length, 1);
  agent.restart();
  await agent.pass(1);
  assert.deepEqual(agent.openAsks(), open);
  await agent.ends("resumed", { clean: true });
  assert.deepEqual(agent.openAsks(), []);
  assert.equal(agent.lines.filter(line => line.includes("ask posted")).length, 1);
  assert.equal(agent.lines.filter(line => line.includes("ask withdrawn")).length, 1);
});

void test("operator ask survives a disconnect and withdraws after the next roster proves departure", { timeout }, async context => {
  const agent = await fixture(context, { parent: false });
  await agent.ends("first", { curable: false });
  agent.disconnect();
  agent.managerList(undefined);
  assert.equal(agent.openAsks().length, 1);
  agent.gone();
  assert.deepEqual(agent.openAsks(), []);
});

void test("an unchanged failed turn is reported after three tries and the fourth try keeps its ask open", { timeout }, async context => {
  const agent = await fixture(context, { parent: false });
  // Test contract corrected because: only an unconfirmed delivery permits retrying the same failure.
  agent.delivery(() => Promise.reject(new Error("connection lost before receipt")));
  await agent.ends("failed");
  for (const wait of [1, 2, 5]) await agent.pass(wait);
  assert.deepEqual(agent.openAsks(), []);
  await agent.list();
  const open = agent.openAsks();
  assert.equal(open.length, 1);
  await agent.pass(30);
  assert.equal(agent.typed.length, 4);
  await agent.works();
  assert.deepEqual(agent.openAsks(), open);
  await agent.ends("fourth-failed");
  assert.deepEqual(agent.openAsks(), open);
  agent.removeMachine();
  assert.deepEqual(agent.openAsks(), []);
});

void test("reopening the same failed turn after a completed stretch creates a fresh operator ask", { timeout }, async context => {
  const agent = await fixture(context, { parent: false });
  await agent.ends("failed", { curable: false });
  const first = agent.openAsks()[0];
  assert.ok(first);
  await agent.ends("clean", { clean: true });
  await agent.ends("failed", { curable: false });
  assert.equal(agent.openAsks().length, 1);
  assert.notEqual(agent.openAsks()[0], first);
});

void test("a notice queued before dispatch survives restart and stops being wanted after recovery", { timeout }, async context => {
  const agent = await fixture(context);
  agent.receipt(undefined);
  await agent.ends("failed", { curable: false });
  assert.equal(agent.wanted(), true);
  agent.restart();
  await agent.list();
  assert.equal(agent.notices.length, 2);
  assert.equal(agent.wanted(), true);
  await agent.ends("clean", { clean: true });
  assert.equal(agent.wanted(), false);
});

void test("an unread stopped manager holds a notice past the error age until it resumes working", { timeout }, async context => {
  const agent = await fixture(context);
  const at = new Date(agent.now()).toISOString();
  agent.managerList({ id: "manager-error", at, error: { curable: false, code: "overloaded", message: "" } });
  agent.managerList(undefined);
  await agent.ends("failed", { curable: false });
  assert.deepEqual(agent.notices, []);
  await agent.pass(12 * 60 + 1);
  agent.managerList({ id: "manager-clean", at });
  assert.equal(agent.notices.length, 1);
});

void test("a confirmed write to a healthy agent does not create a stop file", { timeout }, async context => {
  const agent = await fixture(context);
  agent.write();
  await assert.rejects(agent.savedText(), { code: "ENOENT" });
});

void test("a refused operator ask is logged and posted on a later retry", { timeout }, async context => {
  const agent = await fixture(context, { parent: false });
  agent.refuseAsk(true);
  await agent.ends("failed", { curable: false });
  assert.deepEqual(agent.openAsks(), []);
  assert.equal(agent.lines.filter(line => line.includes("ask refused")).length, 1);
  agent.refuseAsk(false);
  await agent.pass(1);
  assert.equal(agent.openAsks().length, 1);
});

void test("confirmed free-text question input ends a saved Stop", { timeout }, async context => {
  const agent = await fixture(context);
  agent.stop();
  await agent.answerText(false);
  await agent.ends("still-stopped");
  await agent.pass(1);
  assert.equal(agent.typed.length, 0);
  await agent.answerText(true);
  agent.restart();
  agent.wait(1);
  await agent.ends("later");
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["later"]);
});

void test("a model switch after Stop answers a failed turn that has yet to be listed", { timeout }, async context => {
  const agent = await fixture(context);
  agent.stop();
  const earlier = agent.now();
  agent.wait(1);
  agent.write();
  await agent.ends("unlisted", { at: earlier });
  await agent.pass(3);
  assert.equal(agent.typed.length, 0);
  await agent.ends("later");
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["later"]);
});

void test("answering an old Stop keeps the answer through a later save and host restart", { timeout }, async context => {
  const agent = await fixture(context);
  agent.stop();
  agent.wait(8 * 24 * 60);
  const beforeAnswer = agent.now();
  agent.wait(1);
  agent.write();
  await agent.list([rawAgent("other", { agent_status: "idle", last_turn: {
    id: "other-failure", at: new Date(agent.now()).toISOString(), error: { curable: true, code: "overloaded", message: "" },
  } })]);
  agent.restart();
  await agent.ends("earlier", { at: beforeAnswer });
  await agent.pass(2);
  assert.deepEqual(agent.typed, []);
});

void test("an accepted question answer ends a Stop and a later failed turn is eligible again", { timeout }, async context => {
  const agent = await fixture(context);
  agent.stop();
  await agent.ends("before-answer", { curable: false });
  await agent.answer();
  await agent.pass(1);
  assert.deepEqual(agent.notices, []);
  await agent.ends("after-answer");
  await agent.pass(1);
  assert.deepEqual(agent.typed.map(each => each.turnId), ["after-answer"]);
});
void test("recovery withdraws the pending API-error inbox notice after restart", { timeout }, async context => {
  const rig = await fixture(context, { storeNotices: true }); await rig.ends("failed", { curable: false });
  assert.match(JSON.stringify(rig.stored()), /stopped on an API error/u); rig.restart();
  await rig.ends("clean", { clean: true });
  assert.deepEqual(rig.stored(), { kind: "open", entries: [] });
});
