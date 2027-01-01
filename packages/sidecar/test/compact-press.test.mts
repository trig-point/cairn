import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { handoffConfirmationLine } from "@cairn/contract/fleet";

import { agentCompactDisposition, CompactPresses, ENDED_SHOWN_MILLISECONDS, type CompactPressOptions } from "../src/compact-press.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { agentList, CLAUDE_EMPTY_PROMPT_SCREEN, createQuestionHarness, rawAgent, withFakeClock } from "./feed-question-harness.mts";

const TARGET = { nodeId: "laptop", sessionId: "session-a" };
const SENDER = { kind: "operator", via: "web" } as const;

type World = {
  agent: Record<string, unknown> | undefined;
  terminalId: string;
  secondPane?: true;
  /** What the next handoff and compaction reads answer; the last answer repeats. */
  handoff: (string | (() => string))[];
  compaction: (string | (() => string))[];
  /** The error each send is answered with, by its text. */
  refuse: (text: string) => string | undefined;
  onSend: (text: string) => void;
  noCompactMark?: true;
  unknownSend?: "question" | "compact";
  proofFailure?: "refused" | "unknown";
  pageLease?: true;
  beforeClaim?: (prompt: string) => void;
};

const idleAgent = () => ({ type: "agent.state", agentKind: "claude", sessionId: TARGET.sessionId, occurrenceId: "occurrence-1",
  state: "waiting", questionId: null });

/** The stores open on each database. Windows refuses to remove a folder while one still holds its file. */
const openStores = new Map<string, SenderIdentityStore[]>();

async function storePath(context: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "cairn-compact-press-"));
  const path = join(directory, "identity.sqlite");
  openStores.set(path, []);
  context.after(async () => {
    for (const store of openStores.get(path)!) store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return path;
}

function host(context: test.TestContext, path: string, world: Partial<World> = {}, liveFeed?: Pick<CompactPressOptions["feed"], "getRoster" | "rosterTargets">) {
  const state: World = { agent: idleAgent(), terminalId: "terminal-1", handoff: ["confirmed"], compaction: ["compacted"],
    refuse: () => undefined, onSend: () => undefined, ...world };
  const identities = new SenderIdentityStore({ path, readDesignatedDirector: () => undefined });
  openStores.get(path)!.push(identities);
  const typed: { prompt: string; guard: Record<string, unknown> }[] = [];
  const takeovers: boolean[] = [];
  const senders: unknown[] = [];
  const errors: unknown[] = [];
  let now = 0;
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => { finish = resolve; });
  const presses = new CompactPresses({
    feed: {
      getRoster: () => state.agent === undefined ? [] : [
        { nodeId: TARGET.nodeId, message: state.agent },
        ...(state.secondPane ? [{ nodeId: TARGET.nodeId, message: { ...state.agent, occurrenceId: "occurrence-2" } }] : []),
      ],
      rosterTargets: () => [
        { occurrenceId: state.agent?.occurrenceId, terminalId: state.terminalId },
        ...(state.secondPane ? [{ occurrenceId: "occurrence-2", terminalId: "terminal-2" }] : []),
      ],
      ...(liveFeed === undefined ? {} : { getRoster: () => liveFeed.getRoster({ completedOnly: true }), rosterTargets: liveFeed.rosterTargets.bind(liveFeed) }),
      restateCompactPress: () => { if (presses.view(TARGET.nodeId, TARGET.sessionId)?.step === "ended") finish(); },
    },
    identities,
    leases: { claim: (_key: unknown, _owner: string, _id: string, options: { takeover: boolean }) => {
      takeovers.push(options.takeover); return { type: "lease.granted", epoch: 1 };
    }, release: () => undefined },
    holderOf: () => state.pageLease ? { ownerId: "page" } : undefined,
    holdsOperatorView: (ownerId: string) => ownerId === "page",
    input: { handleClientMessage: (...args: unknown[]) => {
      const { prompt } = args[0] as { prompt: string };
      const claim = args[6] as () => { type?: string };
      const issued = args[7] as () => void;
      const dispatch = args[9] as { canDispatch: () => boolean; beforeDispatch?: () => void; sender: unknown; idleEmpty: { onMark: (mark: number) => void } & Record<string, unknown> };
      state.beforeClaim?.(prompt);
      const lease = claim();
      if (lease.type === "error") return Promise.resolve(lease);
      state.onSend(prompt);
      if (!dispatch.canDispatch()) return Promise.resolve({ type: "error", code: "operator-session-required", message: "not sent" });
      try {
        dispatch.beforeDispatch?.();
      } catch (error: unknown) {
        const nothingTyped = error instanceof Error && "nothingTyped" in error && error.nothingTyped === true;
        return Promise.resolve(nothingTyped
          ? { type: "error", code: "internal", message: error.message }
          : { type: "error", code: "delivery-unconfirmed", message: "Command delivery unknown" });
      }
      issued();
      senders.push(dispatch.sender);
      const refusal = state.refuse(prompt);
      if (refusal !== undefined) return Promise.resolve({ type: "error", code: "validation-failed", message: refusal });
      const { onMark, ...guard } = dispatch.idleEmpty;
      delete guard.claudeSessionId;
      typed.push({ prompt, guard });
      if (prompt !== "/compact" || !state.noCompactMark) onMark(prompt === "/compact" ? 200 : 100);
      if (state.unknownSend === (prompt === "/compact" ? "compact" : "question")) {
        return Promise.resolve({ type: "error", code: "delivery-unconfirmed", message: "Command delivery unknown" });
      }
      return Promise.resolve({ type: "prompt.delivered" });
    } },
    authority: { dispatch: (...args: unknown[]) => {
      if (state.proofFailure === "refused") return { kind: "refused", reason: "not-connected" };
      if (state.proofFailure === "unknown") return { kind: "dispatched", settled: Promise.resolve({
        settlement: { outcome: "unknown", cause: "reply-timeout" },
      }) };
      const { pressId } = args[3] as { pressId?: string };
      const answers = pressId === undefined ? state.compaction : state.handoff;
      const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
      return { kind: "dispatched", settled: Promise.resolve({ settlement: { outcome: "ok",
        result: { state: typeof answer === "function" ? answer() : answer } } }) };
    } },
    capabilitiesFor: () => ["agent.compact.proof"],
    isConnected: () => true,
    diagnostics: (error: unknown) => { errors.push(error); },
    clock: {
      now: () => now,
      wait: (milliseconds: number, signal: AbortSignal) => new Promise<void>((resolve) => {
        // The ended press stays shown until the host stops.
        if (milliseconds === ENDED_SHOWN_MILLISECONDS) { signal.addEventListener("abort", () => resolve(), { once: true }); return; }
        now += milliseconds;
        setImmediate(resolve);
      }),
    },
  } as unknown as CompactPressOptions);
  context.after(() => presses.close());
  const view = () => presses.view(TARGET.nodeId, TARGET.sessionId);
  const commands = () => typed.map(({ prompt }) => prompt === "/compact" ? "compact" : "question");
  const stored = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare("SELECT outcome, reason, press_open, press_step FROM agent_commands ORDER BY rowid").all().map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  return { presses, identities, state, typed, commands, ended, view, stored, senders, takeovers, errors, now: () => now };
}

type Ending = Readonly<{ name: string; anyway?: true; world: () => Partial<World>; reason: string; outcome: string; typed: string[] }>;

const ENDINGS: readonly Ending[] = [
  { name: "confirmed then compacted", world: () => ({}), reason: "compacted", outcome: "done", typed: ["question", "compact"] },
  { name: "no confirmation from an idle agent", world: () => ({ handoff: ["pending"] }), reason: "not-confirmed", outcome: "refused", typed: ["question"] },
  { name: "a reply without the line", world: () => ({ handoff: ["no-line"] }), reason: "not-confirmed", outcome: "refused", typed: ["question"] },
  { name: "a message after the line", world: () => ({ handoff: ["outdated"] }), reason: "out-of-date", outcome: "refused", typed: ["question"] },
  { name: "a message still queued", world: () => ({ handoff: ["queued"] }), reason: "out-of-date", outcome: "refused", typed: ["question"] },
  { name: "compacted by itself before the send", world: () => ({ handoff: ["compacted"] }), reason: "already-compacted", outcome: "refused", typed: ["question"] },
  { name: "no compaction from an idle agent", world: () => ({ compaction: ["pending"] }), reason: "compaction-unconfirmed", outcome: "not-confirmed", typed: ["question", "compact"] },
  { name: "a question after the send", reason: "compaction-unconfirmed", outcome: "not-confirmed", typed: ["question", "compact"], world: () => {
    const world: Partial<World> = { agent: idleAgent() };
    world.compaction = [() => { world.agent!.questionId = "question-1"; return "pending"; }];
    return world;
  } },
  { name: "the question refused", world: () => ({ refuse: () => "Agent is busy" }), reason: "send-refused", outcome: "refused", typed: [] },
  { name: "Compact anyway without a transcript mark ends as sent", anyway: true, world: () => ({ noCompactMark: true }),
    reason: "compact-sent", outcome: "sent", typed: ["compact"] },
  { name: "/compact refused", world: () => ({ refuse: (text) => text === "/compact" ? "Handoff out of date" : undefined }),
    reason: "send-refused", outcome: "refused", typed: ["question"] },
];

void test("a press ends by what the conversation and the agent show", async (context) => {
  for (const { name, world, reason, outcome, typed, anyway } of ENDINGS) {
    await context.test(name, async (nested) => {
      const shared = world();
      const press = host(nested, await storePath(nested), shared);
      assert.equal(press.presses.start("press-1", TARGET, SENDER, anyway), undefined);
      await press.ended;
      assert.equal(press.view()?.reason, reason);
      assert.deepEqual(press.commands(), typed);
      assert.equal(press.stored()[0]!.reason, reason);
      assert.equal(press.stored()[0]!.outcome, outcome);
      if (name === "no compaction from an idle agent") assert.equal(press.now(), 64_000);
      assert.equal(press.stored()[0]!.press_open, 0);
    });
  }
});

void test("the question names no private skill, and /compact carries the press it was confirmed by", async (context) => {
  const press = host(context, await storePath(context));
  press.presses.start("press-1", TARGET, SENDER);
  await press.ended;
  assert.ok(press.typed[0]!.prompt.endsWith(handoffConfirmationLine("press-1")));
  assert.doesNotMatch(press.typed[0]!.prompt, /\/watch/u);
  assert.deepEqual(press.typed.map(({ guard }) => guard), [
    { handoffAsk: true }, { sessionCommand: true, compact: { confirmed: { pressId: "press-1", from: 100 } } },
  ]);
});

void test("a line that a Stop hook's work follows does not end the press while the agent works", async (context) => {
  const agent = idleAgent();
  const working = () => { agent.state = "running"; return "no-line"; };
  const press = host(context, await storePath(context), { agent, handoff: [...Array<() => string>(8).fill(working),
    () => { agent.state = "waiting"; return "confirmed"; }] });
  press.presses.start("press-1", TARGET, SENDER);
  await press.ended;
  assert.equal(press.view()?.reason, "compacted");
});

void test("Compact anyway sends /compact alone, without asking for a confirmation", async (context) => {
  const press = host(context, await storePath(context));
  press.presses.start("press-1", TARGET, SENDER, true);
  await press.ended;
  assert.deepEqual(press.typed, [{ prompt: "/compact", guard: { sessionCommand: true, compact: {} } }]);
});

void test("an agent that is working, asking or running background work gets nothing typed", async (context) => {
  for (const [agent, refusal] of [[{ state: "running" }, "Agent is busy"], [{ questionId: "q" }, "A menu, approval, or question is open"],
    [{ background: true }, "Background work is running"]] as const) {
    const press = host(context, await storePath(context), { agent: { ...idleAgent(), ...agent } });
    press.identities.settleCompactPresses();
    assert.equal(press.presses.start("press-1", TARGET, SENDER), refusal);
    assert.deepEqual(press.commands(), []);
    assert.deepEqual(press.stored(), []);
  }
});

void test("Compact refuses while a confirmed idle pane is being reread", async (context) => {
  const path = await storePath(context);
  await withFakeClock(async clock => {
    const { source, consumer, reader, close } = createQuestionHarness({ nodeId: TARGET.nodeId });
    const press = host(context, path, {}, consumer);
    const snapshot = rawAgent("a", { agent_status: "idle", state_change_seq: 1 });
    try {
      source.open(1);
      reader.screens.set("pane-a", CLAUDE_EMPTY_PROMPT_SCREEN);
      source.emit(agentList([snapshot]));
      await clock.flush();
      reader.unreadablePanes.add("pane-a");
      source.emit(agentList([{ ...snapshot, state_change_seq: 2 }]));
      await clock.flush();
      assert.equal(press.presses.start("press-1", TARGET, SENDER, true), "Agent is busy");
      assert.deepEqual(press.commands(), []);
    } finally { close(); }
  });
});

void test("Compact rechecks input after both writes have waited their turn", async (context) => {
  const recorded = [];
  for (const step of ["question", "compact"] as const) {
    const agent = idleAgent();
    const press = host(context, await storePath(context), { agent, beforeClaim: prompt => {
      if ((prompt === "/compact" ? "compact" : "question") === step) agent.state = "unknown";
    } });
    press.presses.start("press-1", TARGET, SENDER);
    await press.ended;
    recorded.push([step, press.commands(), press.view()?.reason]);
  }
  assert.deepEqual(recorded, [["question", [], "send-refused"], ["compact", ["question"], "send-refused"]]);
});

void test("Compact refuses a session open in two panes", async (context) => {
  const press = host(context, await storePath(context), { secondPane: true });
  for (const anyway of [false, true]) {
    assert.equal(press.presses.start("press-shared", TARGET, SENDER, anyway), "Session is open in two panes");
    assert.deepEqual(press.commands(), []);
    assert.equal(press.view(), undefined);
  }
});

void test("a second press cancels before /compact is sent and is too late after", async (context) => {
  await context.test("before", async (nested) => {
    const press = host(nested, await storePath(nested), { onSend: (text) => { if (text === "/compact") press.presses.cancel(TARGET); } });
    press.presses.start("press-1", TARGET, SENDER);
    await press.ended;
    assert.equal(press.view()?.reason, "cancelled");
    assertStored(press, "refused", "cancelled");
    assert.deepEqual(press.commands(), ["question"]);
  });
  await context.test("after", async (nested) => {
    let late: string | undefined;
    const press = host(nested, await storePath(nested), { compaction: [() => { late = press.presses.cancel(TARGET); return "compacted"; }] });
    press.presses.start("press-1", TARGET, SENDER);
    await press.ended;
    assert.equal(late, "Already sent");
    assert.equal(press.view()?.reason, "compacted");
  });
});

void test("a reconnect's new occurrence is followed, and another terminal ends the press", async (context) => {
  for (const [name, change, reason] of [["reconnect", (world: World) => { world.agent!.occurrenceId = "occurrence-2"; }, "compacted"],
    ["another terminal", (world: World) => { world.terminalId = "terminal-2"; }, "agent-changed"]] as const) {
    await context.test(name, async (nested) => {
      let changed = false;
      const press = host(nested, await storePath(nested), { handoff: [() => {
        if (!changed) { change(press.state); changed = true; return "pending"; }
        return "confirmed";
      }] });
      press.presses.start("press-1", TARGET, SENDER);
      await press.ended;
      assert.equal(press.view()?.reason, reason);
      assertStored(press, reason === "compacted" ? "done" : "refused", reason);
    });
  }
});

// Test contract corrected because: only a press running in this host blocks the next press.
void test("a running press refuses a second press", async (context) => {
  const press = host(context, await storePath(context));
  assert.equal(press.presses.start("press-1", TARGET, SENDER), undefined);
  assert.equal(press.presses.start("press-2", TARGET, SENDER), "Compact already running");
  await press.ended;
  assert.equal(press.stored().length, 1);
});

void test("a failed end write leaves the next press free to start", async (context) => {
  const press = host(context, await storePath(context));
  const failure = new Error("End write failed");
  context.mock.method(press.identities, "endCompactPress", () => { throw failure; }, { times: 1 });
  assert.equal(press.presses.start("press-1", TARGET, SENDER), undefined);
  await press.ended;
  assert.deepEqual(press.errors, [failure]);
  assert.equal(press.stored()[0]!.press_open, 1);
  assert.equal(press.presses.start("press-2", TARGET, SENDER), undefined);
  assert.equal(press.stored()[0]!.reason, "compaction-unconfirmed");
});

void test("a failed startup settlement leaves the next press free to start", async (context) => {
  const press = host(context, await storePath(context));
  press.identities.beginCompactPress({ pressId: "stopped", ...TARGET, occurrenceId: "occurrence-1",
    caller: { nodeId: TARGET.nodeId, paneId: "agent.compact", sender: SENDER } });
  context.mock.method(press.identities, "settleCompactPresses", () => { throw new Error("Settlement failed"); }, { times: 1 });
  press.presses.settleAfterRestart();
  assert.equal(press.errors.length, 1);
  assert.equal(press.presses.start("press-1", TARGET, SENDER), undefined);
  await press.ended;
  assert.equal(press.stored()[0]!.reason, "host-restarted");
});

void test("confirmation is read again once the agent is idle", async (context) => {
  const agent = idleAgent();
  const press = host(context, await storePath(context), { agent, handoff: [
    () => { agent.state = "running"; return "confirmed"; },
    "confirmed",
    () => { agent.state = "waiting"; return "pending"; },
    "confirmed",
  ] });
  press.presses.start("press-1", TARGET, SENDER);
  await press.ended;
  assert.equal(press.view()?.reason, "compacted");
  assert.equal(press.now(), 10_000);
});

void test("the handoff uses an automation sender and Compact takes over the operator lease", async (context) => {
  const press = host(context, await storePath(context), { pageLease: true });
  press.presses.start("press-1", TARGET, SENDER);
  await press.ended;
  assert.deepEqual(press.senders, [{ kind: "automation" }, SENDER]);
  assert.deepEqual(press.takeovers, [true, true]);
});

void test("a cancelled press cannot claim the operator lease", async (context) => {
  const press = host(context, await storePath(context), { pageLease: true,
    beforeClaim: (prompt) => { if (prompt === "/compact") press.presses.cancel(TARGET); } });
  press.presses.start("press-1", TARGET, SENDER);
  await press.ended;
  assert.deepEqual(press.takeovers, [true]);
  assert.deepEqual(press.commands(), ["question"]);
});

void test("the send marker is stored before typing and a failed write sends nothing", async (context) => {
  const press = host(context, await storePath(context));
  const failure = new Error("Marker write failed");
  context.mock.method(press.identities, "markCompactSending", () => { throw failure; });
  press.presses.start("press-1", TARGET, SENDER, true);
  await press.ended;
  assert.ok(press.errors.includes(failure));
  assert.deepEqual(press.commands(), []);
  assert.deepEqual(press.view(), { step: "ended", reason: "send-refused", detail: "Could not record Compact" });
  assertStored(press, "refused", "send-refused");
});

void test("a restarted host ends an open press without sending, and says whether /compact had gone", async (context) => {
  for (const [sent, reason] of [[false, "host-restarted"], [true, "compaction-unconfirmed"]] as const) {
    const path = await storePath(context);
    const before = new SenderIdentityStore({ path, readDesignatedDirector: () => undefined });
    before.beginCompactPress({ pressId: "press-1", ...TARGET, occurrenceId: "occurrence-1",
      caller: { nodeId: TARGET.nodeId, paneId: "agent.compact", sender: SENDER } });
    if (sent) before.markCompactSending("press-1");
    before.close();
    const after = host(context, path);
    after.presses.settleAfterRestart();
    assert.deepEqual(after.view(), { step: "ended", reason });
    assert.deepEqual(after.commands(), []);
    assert.equal(after.stored()[0]!.press_open, 0);
    assertStored(after, sent ? "not-confirmed" : "refused", reason);
  }
});

function assertStored(press: ReturnType<typeof host>, outcome: string, reason: string): void {
  const row = press.stored()[0];
  assert.equal(row?.outcome, outcome);
  assert.equal(row.reason, reason);
}

void test("handoff timeout reports the last proof and logs failed reads once", async (context) => {
  for (const [reading, proofFailure, detail] of [
    ["pending", undefined, undefined],
    ["confirmed", undefined, "Agent stayed busy"],
    ["unreadable", undefined, "Conversation unreadable"],
    ["pending", "refused", "Conversation unreadable"],
    ["pending", "unknown", "Conversation unreadable"],
  ] as const) {
    const agent = idleAgent();
    const press = host(context, await storePath(context), { agent, handoff: [() => { agent.state = "running"; return reading; }],
      ...(proofFailure === undefined ? {} : { proofFailure }) });
    press.presses.start("press-1", TARGET, SENDER);
    await press.ended;
    assert.equal(press.now(), 900_000);
    assert.deepEqual(press.view(), { step: "ended", reason: "not-confirmed", ...(detail === undefined ? {} : { detail }) });
    assertStored(press, "refused", "not-confirmed");
    assert.deepEqual(press.commands(), ["question"]);
    assert.equal(press.errors.length, proofFailure === undefined ? 0 : 1);
    if (proofFailure !== undefined) {
      const [error] = press.errors;
      assert.ok(error instanceof Error);
      assert.deepEqual(error.cause, proofFailure === "refused"
        ? { kind: "refused", reason: "not-connected" } : { outcome: "unknown", cause: "reply-timeout" });
    }
  }
});

void test("compaction times out after ten minutes while the agent works", async (context) => {
  const agent = idleAgent();
  const press = host(context, await storePath(context), { agent,
    compaction: [() => { agent.state = "running"; return "pending"; }] });
  press.presses.start("press-1", TARGET, SENDER, true);
  await press.ended;
  assert.equal(press.now(), 600_000);
  assertStored(press, "not-confirmed", "compaction-unconfirmed");
});

void test("unknown Compact delivery with a mark can still be confirmed", async (context) => {
  for (const noCompactMark of [undefined, true] as const) {
    const press = host(context, await storePath(context), { unknownSend: "compact", ...(noCompactMark ? { noCompactMark } : {}) });
    press.presses.start("press-1", TARGET, SENDER, true);
    await press.ended;
    assertStored(press, noCompactMark ? "not-confirmed" : "done", noCompactMark ? "compaction-unconfirmed" : "compacted");
  }
});

void test("unknown handoff delivery ends with the unconfirmed detail", async (context) => {
  const press = host(context, await storePath(context), { unknownSend: "question" });
  press.presses.start("press-1", TARGET, SENDER);
  await press.ended;
  assert.deepEqual(press.view(), { step: "ended", reason: "not-confirmed", detail: "Command delivery unknown" });
  assertStored(press, "refused", "not-confirmed");
  assert.deepEqual(press.commands(), ["question"]);
});

void test("a store from before the press columns gains them and keeps its rows", async (context) => {
  const path = await storePath(context);
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE agent_commands (request_id TEXT PRIMARY KEY, sender_json TEXT NOT NULL, command TEXT NOT NULL, node_id TEXT NOT NULL, "
    + "occurrence_id TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, entry_id TEXT, recorded_at INTEGER NOT NULL);"
    + `INSERT INTO agent_commands VALUES ('old', '{}', 'reconnect-tools', 'laptop', 'occurrence-1', 'done', NULL, NULL, ${Date.now()})`);
  old.close();
  const press = host(context, path);
  press.presses.start("press-1", TARGET, SENDER);
  await press.ended;
  assert.deepEqual(press.stored().map(({ outcome }) => outcome), ["done", "done"]);
});

void test("only the operator's own page starts a press", async (context) => {
  const press = host(context, await storePath(context));
  const sent: { type: string }[] = [];
  const disposition = agentCompactDisposition(press.presses);
  assert.equal(disposition.kind, "handler");
  if (disposition.kind !== "handler") return;
  void disposition.handle({ type: "agent.compact.request", requestId: "r", ...TARGET, step: "start" },
    { inputOrigin: "automation", send: (message: { type: string }) => sent.push(message) } as unknown as RouterHandlerContext, 0);
  assert.deepEqual(sent.map(({ type }) => type), ["error"]);
  assert.equal(press.view(), undefined);
});
