import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { clientMessageSchema, serverMessageSchema, type ClientMessage, type ServerMessage } from "@cairn/contract";
import { LANE_MESSAGE_TYPES } from "@cairn/contract/fleet";
import { MessageRouter, type RouterHandlerContext } from "../src/router/router.ts";
import type { WebSocket } from "ws";
import { EventEmitter } from "node:events";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { TerminalProtection, TerminalRecord } from "../src/terminal-record.ts";
import { createTerminalOperator } from "../src/terminal-operator.ts";
import { MAX_IN_FLIGHT_FRAMES_PER_SESSION } from "../src/input/index.ts";
import type { LeaseTransition } from "../src/connector-uplink/machine-authority.ts";
import { createTerminalView } from "../src/terminal-view.ts";
import { ObservationUnavailableError } from "../src/connector-uplink/server.ts";
import { PaneFrameRing, type PaneFrame, type PaneFrameListener, type PaneFrameSource, type PaneSourceFailureListener } from "../src/attach/index.ts";
import type { PaneSourceProvider, PaneSourceTarget } from "../src/attach/pane-sources.ts";

const NODE = "member-a";
let logFails = false;
const pane = { workspaceId: "w1", paneId: "p1", terminalId: "t1" };
const marker = { id: "one", ...pane };
type Reply = Record<string, unknown>;
type Sent = Readonly<{ action: string; payload: unknown }>;

function world(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "terminal-operator-"));
  const record = new TerminalRecord({ path: join(root, "terminals.sqlite"), diagnostics: () => undefined, nowMs: () => 0 });
  context.after(() => {
    record.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sent: Sent[] = [];
  /** What the dispatcher asks again as each frame goes onto the wire. */
  const sendChecks: (() => string | undefined)[] = [];
  const deadlines: number[] = [];
  const leaseAuthorities: unknown[] = [];
  const timers = new Set<() => void>();
  const delays: number[] = [];
  const replies = new Map<string, (Reply | Promise<Reply>)[]>();
  const answer = (action: string, ...queued: (Reply | Promise<Reply>)[]) => { replies.set(action, [...replies.get(action) ?? [], ...queued]); };
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_node, action, payload, options) => {
      deadlines.push(options.deadline.atMs);
      leaseAuthorities.push(options.leaseAuthority);
      sendChecks.push(() => options.beforeSend?.(() => undefined));
      sent.push({ action, payload });
      const reply = replies.get(action)?.shift() ?? { outcome: "unknown", cause: "deadline" };
      if ((reply as Reply).outcome !== "unsupported") options.onSent?.("r");
      return Promise.resolve(reply).then((settled) => ({ requestId: "r", action, ...settled }) as never);
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
  // One clock for the dispatch deadline, the record and the lists.
  const clock = { now: 100 };
  const feed = { subscribe: () => () => undefined, getRoster: () => [], locateSession: () => ({ paneId: "p1" }), locateOccurrence: () => undefined } as never;
  const protection = new TerminalProtection({ record, feed, authority, listDeadlineMs: 1_000, nowMs: () => clock.now,
    holdsLiveOperator: (ownerId) => ownerId === "operator", diagnostics: () => undefined });
  const leg = {};
  const acknowledge = () => {
    authority.fenceAcknowledged(NODE, leg, { type: "connector.fence.ack", fence: authority.inspect(NODE).fence, legId: "leg", daemonGeneration: 1 });
  };
  const connect = () => {
    authority.controlAdmitted(NODE, leg);
    acknowledge();
  };
  connect();
  /** Lookups a case holds back; any other folder resolves at once. */
  const held: Promise<{ absolutePath: string }>[] = [];
  const operator = createTerminalOperator({ record, protection, authority, openDeadlineMs: 50, inputDeadlineMs: () => 20,
    fenceTimer: (expire, delayMs) => { delays.push(delayMs); timers.add(expire); return () => timers.delete(expire); }, nowMs: () => clock.now, monotonicNow: () => clock.now,
    resolveFolder: (_node, path) => held.shift() ?? Promise.resolve(path === "missing" ? { reason: "not_found" }
      : path === "unasked" ? { reason: "unasked" } : { absolutePath: `/work/${path}` }) });
  const page = (access: Partial<RouterHandlerContext> = { operatorAccess: TEST_OPERATOR_ACCESS }) => {
    const frames: ServerMessage[] = [];
    const caller = { nodeIdDefault: "host", ownerId: "operator", ...access,
      send: (frame: ServerMessage) => { frames.push(serverMessageSchema.parse(frame)); } } as unknown as RouterHandlerContext;
    const send = async (message: Record<string, unknown>) => {
      const handler = operator.dispositions[message.type as "terminal.open"];
      if (handler.kind !== "handler") throw new Error("unsupported");
      await handler.handle({ requestId: "r", ...message } as never, caller, 0);
    };
    /** Everything sent since the last look. */
    const take = () => frames.splice(0) as unknown as Reply[];
    const open = async (folder = "repo") => {
      await send({ type: "terminal.open", id: "one", nodeId: NODE, workingDirectory: folder });
      return take().at(-1)!;
    };
    const close = async () => {
      await send({ type: "terminal.close", id: "one" });
      return take().at(-1)!;
    };
    return { caller, send, take, open, close };
  };
  const rows = () => record.rows()?.map((row) => [row.state, row.paneId]);
  const actions = () => sent.map(({ action }) => action);
  /** Holds the next folder lookup until the case lets it go. */
  const holdFolder = () => {
    const lookup = Promise.withResolvers<{ absolutePath: string }>();
    held.push(lookup.promise);
    return () => lookup.resolve({ absolutePath: "/work/repo" });
  };
  /** The machine keeps its leg but has not acknowledged the fence. */
  const unready = () => authority.credentialGenerationChanged([NODE]);
  const expireTimers = () => { for (const expire of [...timers]) expire(); };
  const away = () => authority.legGone(NODE, leg);
  return { away, delays, acknowledge, expireTimers, leaseAuthorities, authority, record, operator, protection, page, rows, actions, sent, sendChecks, deadlines, answer, clock, holdFolder, unready };
}

const ok = (result: object) => ({ outcome: "ok", cause: "reply", result });
const lost = { outcome: "unknown", cause: "deadline" };
const listed = (terminals: object[], panes: object[] = []) => ok({ terminals, panes });
const row = { id: "one", nodeId: NODE, folder: "/work/repo", label: "repo", openedAt: 0 };
const openRow = { ...row, state: "open", paneId: "p1", terminalId: "t1" };
const refusal = (code: string, message: string) => ({ type: "error", requestId: "r", code, message });

void test("only a live operator opens, closes or lists terminals, and no lane may name these messages", async (context) => {
  const state = world(context);
  const callers: Partial<RouterHandlerContext>[] = [
    { laneNodeId: NODE, operatorAccess: TEST_OPERATOR_ACCESS },
    { inputOrigin: "automation", operatorAccess: TEST_OPERATOR_ACCESS },
    { accessRequired: true, operatorAccess: { email: "operator@example.invalid", assertion: "expired", expiresAt: 0 } },
    // A host with neither Access nor a token.
    {},
  ];
  for (const access of callers) {
    const caller = state.page(access);
    for (const message of [
      { type: "terminal.open", id: "one", nodeId: NODE, workingDirectory: "repo" },
      { type: "terminal.close", id: "one" },
      { type: "terminal.list.subscribe" },
    ] satisfies ClientMessage[]) {
      await caller.send(message);
      assert.deepEqual(caller.take(), [refusal("unauthorized", "Operator sign-in required")], message.type);
      assert.equal(LANE_MESSAGE_TYPES.has(message.type), false, message.type);
    }
  }
  assert.deepEqual([state.actions(), state.rows()], [[], []]);
});

void test("a retried open gives one terminal, and a retry after success keeps the open row", async (context) => {
  const state = world(context);
  const operator = state.page();
  const reply = Promise.withResolvers<Reply>();
  state.answer("terminal.open", reply.promise);
  const first = operator.send({ type: "terminal.open", id: "one", nodeId: NODE, workingDirectory: "repo" });
  const second = operator.send({ type: "terminal.open", id: "one", nodeId: NODE, workingDirectory: "repo" });
  reply.resolve(ok(pane));
  await Promise.all([first, second]);
  const opened = { type: "terminal.opened", requestId: "r", terminal: openRow };
  assert.deepEqual(operator.take(), [opened, opened]);
  assert.deepEqual(await operator.open(), opened);
  assert.deepEqual(state.sent, [{ action: "terminal.open", payload: { id: "one", workingDirectory: "/work/repo" } }]);
  assert.deepEqual(state.rows(), [["open", "p1"]]);
});

void test("a lost create reply is recovered from the list", async (context) => {
  const state = world(context);
  state.answer("terminal.open", lost);
  state.answer("terminal.list", listed([marker]));
  assert.deepEqual(await state.page().open(), { type: "terminal.opened", requestId: "r", terminal: openRow });
  assert.deepEqual(state.actions(), ["terminal.open", "terminal.list"]);
});

void test("an unconfirmed open keeps its row until a list after the open deadline", async (context) => {
  const state = world(context);
  state.clock.now = 10;
  state.answer("terminal.open", lost, ok(pane));
  state.answer("terminal.list", listed([]), listed([]), listed([]));
  const operator = state.page();
  assert.deepEqual(await operator.open(), refusal("delivery-unconfirmed", "Terminal open not confirmed"));
  assert.deepEqual(state.rows(), [["pending", null]]);
  // A retry asks the machine and opens nothing while the first open could still be running.
  assert.equal((await operator.open()).type, "terminal.opened");
  assert.deepEqual(state.actions(), ["terminal.open", "terminal.list", "terminal.list"]);
  state.clock.now = 111;
  assert.equal((await operator.open()).type, "terminal.opened");
  assert.deepEqual(state.actions().slice(3), ["terminal.list", "terminal.open"]);
  assert.deepEqual(state.rows(), [["open", "p1"]]);
});

void test("an open that was never sent leaves no row and can be retried", async (context) => {
  const state = world(context);
  state.answer("terminal.open", { outcome: "refused", cause: "socket-not-open", reason: "socket-not-open" }, ok(pane));
  const operator = state.page();
  assert.deepEqual(await operator.open(), refusal("internal", "Machine unavailable"));
  assert.deepEqual(state.rows(), []);
  assert.equal((await operator.open()).type, "terminal.opened");
});

void test("a folder that does not resolve sends nothing and records nothing", async (context) => {
  const state = world(context);
  assert.deepEqual(await state.page().open("missing"), refusal("validation-failed", "Folder is invalid"));
  assert.deepEqual([state.actions(), state.rows()], [[], []]);
});

void test("CAI-6822: an ask post reads a folder as Run does and gives up on a machine that does not answer", async (context) => {
  const state = world(context);
  const check = (folder: string) => state.operator.checkFolder(NODE, folder, "r");
  assert.deepEqual([await check("repo"), await check("missing")], ["resolved", "invalid"]);
  state.holdFolder();
  const unanswered = check("repo");
  state.expireTimers();
  assert.deepEqual([await unanswered, state.delays.at(-1)], ["unchecked", 3_000]);
  assert.equal(await check("unasked"), "unchecked");
  assert.deepEqual(await state.page().open("unasked"), refusal("machine-not-connected", "Machine unavailable"));
  state.away();
  assert.equal(await check("missing"), "unchecked");
});

void test("close names the recorded pane and terminal, and the list then drops the row", async (context) => {
  const state = world(context);
  const operator = state.page();
  state.answer("terminal.open", ok(pane));
  await operator.open();
  state.answer("terminal.close", ok({ alreadyGone: false }));
  state.answer("terminal.list", listed([], [{ paneId: "p1", state: "gone" }]));
  assert.deepEqual(await operator.close(), { type: "terminal.closed", requestId: "r", id: "one", alreadyGone: false });
  assert.deepEqual(state.sent[1], { action: "terminal.close", payload: { id: "one", paneId: "p1", expectedTerminalId: "t1" } });
  assert.deepEqual(state.rows(), []);
  assert.deepEqual(await operator.close(), { type: "terminal.closed", requestId: "r", id: "one", alreadyGone: true });
});

void test("a queued close goes out only while the operator is live and the record names that terminal", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = world(context);
  const operator = state.page({ accessRequired: true,
    operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: 2_000 } });
  state.answer("terminal.open", ok(pane));
  await operator.open();
  state.answer("terminal.close", Promise.withResolvers<Reply>().promise);
  void operator.close();
  const check = state.sendChecks.at(-1)!;
  assert.equal(check(), undefined);
  state.record.markOpen("one", { ...pane, terminalId: "t2" });
  assert.equal(check(), "not-authorized", "another terminal is recorded");
  state.record.markOpen("one", pane);
  context.mock.timers.tick(1_001);
  assert.equal(check(), "not-authorized", "access ended");
});

void test("a refused close and an older connector each say what to do", async (context) => {
  const state = world(context);
  const operator = state.page();
  state.answer("terminal.open", ok(pane));
  await operator.open();
  state.answer("terminal.close",
    { outcome: "refused", cause: "reply", reason: { code: "not-found" } },
    { outcome: "unsupported", cause: "unsupported", reason: "unsupported", message: `Update Cairn on ${NODE}` },
    lost);
  state.answer("terminal.list", listed([marker], [{ paneId: "p1", state: "live" }]), listed([marker], [{ paneId: "p1", state: "live" }]));
  assert.deepEqual(await operator.close(), refusal("not-found", "Close this terminal in Herdr"));
  assert.deepEqual(await operator.close(), refusal("internal", `Update Cairn on ${NODE}`));
  assert.deepEqual(await operator.close(), refusal("delivery-unconfirmed", "Terminal close not confirmed"));
  assert.deepEqual(state.rows(), [["open", "p1"]]);
});

void test("a list follows the record and stops when operator access ends", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = world(context);
  const operator = state.page();
  const expiring = state.page({ accessRequired: true,
    operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: 2_000 } });
  const closed = state.page();
  for (const each of [operator, expiring, closed]) await each.send({ type: "terminal.list.subscribe" });
  state.operator.disconnect(closed.caller);
  for (const each of [operator, expiring, closed]) {
    assert.deepEqual(each.take(), [{ type: "terminal.list", requestId: "r", terminals: [] }]);
  }
  state.answer("terminal.open", ok(pane));
  await state.page().open();
  await Promise.resolve();
  const current = { type: "terminal.list", requestId: "r", terminals: [openRow] };
  assert.deepEqual([operator.take().at(-1), expiring.take().at(-1), closed.take()], [current, current, []]);
  context.mock.timers.tick(1_001);
  state.record.markOpen("one", { ...pane, terminalId: "t2" });
  await Promise.resolve();
  assert.deepEqual([operator.take().length, expiring.take()], [1, []]);
});

void test("subscribing lists what each recorded machine still runs", async (context) => {
  const state = world(context);
  const operator = state.page();
  state.answer("terminal.open", ok(pane));
  await operator.open();
  state.answer("terminal.list", listed([], [{ paneId: "p1", state: "gone" }]));
  await operator.send({ type: "terminal.list.subscribe" });
  // The reply is the record as it stands; the machine's answer follows.
  assert.equal(state.actions().at(-1), "terminal.list");
  await new Promise<void>((resolve) => { state.record.onChange(resolve); });
  assert.deepEqual(operator.take().at(-1), { type: "terminal.list", requestId: "r", terminals: [] });
});

/** Lets everything already queued run; the fakes answer without any I/O. */
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const opening = { type: "terminal.open", id: "one", nodeId: NODE, workingDirectory: "repo" };
/** A signed-in page whose sign-in expires at 2000 on the mocked clock. */
const expiring = { accessRequired: true,
  operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: 2_000 } };

void test("a machine that cannot be asked is named, not the folder", async (context) => {
  const state = world(context);
  state.unready();
  assert.deepEqual(await state.page().open("missing"), refusal("machine-not-connected", "Machine unavailable"));
});

void test("a page that closed or signed out during the folder lookup opens nothing", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  let connected = true;
  for (const [access, end] of [
    [{ operatorAccess: TEST_OPERATOR_ACCESS, socketOpen: () => connected }, () => { connected = false; }],
    [expiring, () => { context.mock.timers.tick(1_001); }],
  ] as const) {
    const state = world(context);
    let changes = 0;
    state.record.onChange(() => { changes += 1; });
    const release = state.holdFolder();
    const page = state.page(access);
    const sent = page.send(opening);
    end();
    release();
    await sent;
    assert.deepEqual([state.actions(), state.rows(), changes], [[], [], 0]);
  }
});

void test("a sign-in that ends while the machine answers gets no terminal and no close result", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  for (const action of ["terminal.open", "terminal.close"] as const) {
    context.mock.timers.setTime(1_000);
    const state = world(context);
    const page = state.page(expiring);
    if (action === "terminal.close") {
      state.answer("terminal.open", ok(pane));
      await page.open();
    }
    const reply = Promise.withResolvers<Reply>();
    state.answer(action, reply.promise);
    const answered = action === "terminal.open" ? page.open() : page.close();
    await settle();
    assert.equal(state.actions().at(-1), action, "it was sent while signed in");
    context.mock.timers.tick(1_001);
    reply.resolve(ok(action === "terminal.open" ? pane : { alreadyGone: false }));
    assert.deepEqual(await answered, refusal("unauthorized", "Operator sign-in required"), action);
  }
});

void test("a queued open goes out only while the operator is live", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = world(context);
  state.answer("terminal.open", Promise.withResolvers<Reply>().promise);
  void state.page(expiring).send(opening);
  await Promise.resolve();
  const check = state.sendChecks.at(-1)!;
  assert.equal(check(), undefined);
  context.mock.timers.tick(1_001);
  assert.equal(check(), "not-authorized");
});

void test("an open the machine authority refuses leaves no row", async (context) => {
  const state = world(context);
  state.unready();
  assert.deepEqual(await state.page().open(), refusal("internal", "Machine unavailable"));
  assert.deepEqual([state.actions(), state.rows()], [[], []]);
});

void test("an open that arrives while a list runs waits for a list that began after it", async (context) => {
  const state = world(context);
  state.clock.now = 10;
  state.record.insertPending({ id: "earlier", nodeId: NODE, folder: "/work", label: "work", openDeadline: 50 });
  const running = Promise.withResolvers<Reply>();
  state.answer("terminal.open", lost);
  state.answer("terminal.list", running.promise, listed([marker]));
  void state.protection.reconcile(NODE);
  const answered = state.page().open();
  await settle();
  running.resolve(listed([]));
  assert.equal((await answered).type, "terminal.opened");
});

void test("a refusal reply ends the open, and only a list asked after it drops the row", async (context) => {
  const state = world(context);
  state.clock.now = 10;
  const busy = { outcome: "refused", cause: "reply", reason: { code: "busy" } };
  const reply = Promise.withResolvers<Reply>();
  const running = Promise.withResolvers<Reply>();
  const after = Promise.withResolvers<Reply>();
  state.answer("terminal.open", reply.promise);
  state.answer("terminal.list", running.promise, after.promise);
  const answered = state.page().open();
  await settle();
  void state.protection.reconcile(NODE);
  reply.resolve(busy);
  await settle();
  running.resolve(listed([]));
  await settle();
  assert.deepEqual(state.rows(), [["pending", null]]);
  after.resolve(listed([]));
  await answered;
  assert.deepEqual(state.rows(), []);
});

void test("a second tab that joins a running open is not refused for the first tab's sign-in", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = world(context);
  state.answer("terminal.open", ok(pane));
  const release = state.holdFolder();
  const first = state.page(expiring);
  const second = state.page();
  const both = [first.send(opening), second.send(opening)];
  context.mock.timers.tick(1_001);
  release();
  await Promise.all(both);
  assert.deepEqual([first.take().at(-1)!.type, second.take().at(-1)!.type], ["error", "terminal.opened"]);
});

void test("open takes a trimmed label up to the ask label's length", async (context) => {
  const state = world(context);
  state.answer("terminal.open", ok(pane));
  await state.page().send({ ...opening, label: "  Build box " });
  assert.equal(state.record.rows()![0]!.label, "Build box");
  const accepted = (label: string) => clientMessageSchema.safeParse({ ...opening, requestId: "r", label }).success;
  assert.deepEqual([accepted("x".repeat(120)), accepted("x".repeat(121)), accepted("   ")], [true, false, false]);
});

void test("an open ended by the sidecar's deadline keeps its row while Herdr may still be creating it", async (context) => {
  for (const later of ["listed", "never listed"] as const) {
    const state = world(context);
    state.clock.now = 0;
    const reply = Promise.withResolvers<Reply>();
    state.answer("terminal.open", reply.promise);
    state.answer("terminal.list", listed([]), listed(later === "listed" ? [marker] : []));
    const operator = state.page();
    const answered = operator.open();
    await settle();
    state.clock.now = state.deadlines.at(-1)! + 1;
    reply.resolve(lost);
    assert.deepEqual(await answered, refusal("delivery-unconfirmed", "Terminal open not confirmed"));
    assert.deepEqual(state.rows(), [["pending", null]], later);
    if (later === "listed") {
      assert.equal((await operator.open()).type, "terminal.opened");
      assert.deepEqual(state.rows(), [["open", "p1"]]);
    } else {
      state.clock.now = 101;
      await state.protection.reconcile(NODE);
      assert.deepEqual(state.rows(), []);
    }
    assert.equal(state.actions().filter((action) => action === "terminal.open").length, 1, later);
  }
});

/** A page with terminal "one" already open in pane p1. */
async function typing(context: TestContext, access?: Partial<RouterHandlerContext>) {
  const state = world(context);
  state.answer("terminal.open", ok(pane));
  const operator = state.page(access);
  await operator.open();
  state.sent.length = 0;
  const type = async (data: string) => {
    await operator.send({ type: "terminal.keys", id: "one", data });
    return operator.take().at(-1)!;
  };
  return { ...state, tab: operator, type };
}

const accepted = { type: "terminal.keys.accepted", requestId: "r", id: "one" };
const accept = ok({ accepted: true });
const written = (text: string) => ({ action: "pane.input", payload: { paneId: "p1", text, expectedTerminalId: "t1" } });

void test("only a live operator types into a terminal, and no lane may name the message", async (context) => {
  const state = await typing(context);
  const message = { type: "terminal.keys", id: "one", data: "ls" } as const;
  for (const access of [{ laneNodeId: NODE, operatorAccess: TEST_OPERATOR_ACCESS }, { inputOrigin: "automation" as const, operatorAccess: TEST_OPERATOR_ACCESS }, {}]) {
    const caller = state.page(access);
    await caller.send(message);
    assert.deepEqual(caller.take(), [refusal("unauthorized", "Operator sign-in required")]);
  }
  assert.equal(LANE_MESSAGE_TYPES.has("terminal.keys"), false);
  assert.deepEqual(state.sent, []);
});

void test("a multi-line paste arrives as one write without its markers", async (context) => {
  const state = await typing(context);
  state.answer("pane.input", accept);
  assert.deepEqual(await state.type("\u001b[200~echo one\recho two\r\u001b[201~"), accepted);
  assert.deepEqual(state.sent, [written("echo one\recho two\r")]);
});

void test("the word up is text, and Ctrl+L and the other shell keys reach the pane byte for byte", async (context) => {
  const state = await typing(context);
  const keys = ["up", "ctrl+c", "\u000c", "\u0003", "\u000b", "\u001bOH", "\u001b[H", "\u001b[3~", "\u001b[A", "\r", " "];
  for (const data of keys) {
    state.answer("pane.input", accept);
    assert.deepEqual(await state.type(data), accepted, JSON.stringify(data));
  }
  assert.deepEqual(state.sent, keys.map(written));
});

void test("a write over the input frame limit is refused and sends nothing", async (context) => {
  const state = await typing(context);
  assert.deepEqual(await state.type("é".repeat(32 * 1024 + 1)), refusal("validation-failed", "Terminal input exceeds the 64 KiB per-frame cap"));
  assert.deepEqual(state.sent, []);
});

/** A browser socket on the real router, so the order is the router's and the handler's together. */
function connection(state: ReturnType<typeof world>) {
  const router = new MessageRouter({ dispositions: state.operator.dispositions as never, nodeIdDefault: "host" });
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, frames: [] as Reply[],
    send(data: string) { this.frames.push(JSON.parse(data) as Reply); }, close: () => undefined });
  router.onConnection({ socket: socket as unknown as WebSocket, version: 33, peerCapabilities: [], ownerId: "operator",
    inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS });
  const keys = (requestId: string, data: string) => {
    socket.emit("message", Buffer.from(JSON.stringify({ type: "terminal.keys", requestId, id: "one", data })), false);
  };
  return { socket, keys };
}

void test("two quick writes keep their order, the second sent only when the first has ended", async (context) => {
  const state = await typing(context);
  const first = Promise.withResolvers<Reply>();
  state.answer("pane.input", first.promise, accept);
  const { socket, keys } = connection(state);
  keys("first", "a");
  keys("second", "b");
  await settle();
  assert.deepEqual(state.sent, [written("a")]);
  first.resolve(accept);
  await settle();
  assert.deepEqual(state.sent, [written("a"), written("b")]);
  assert.deepEqual(socket.frames.map((frame) => frame.requestId), ["first", "second"]);
});

void test("writes past the in-flight cap for one terminal are refused", async (context) => {
  const state = await typing(context);
  state.answer("pane.input", Promise.withResolvers<Reply>().promise);
  const { socket, keys } = connection(state);
  for (let index = 0; index <= MAX_IN_FLIGHT_FRAMES_PER_SESSION; index += 1) keys(String(index), "a");
  await settle();
  assert.deepEqual(socket.frames.map((frame) => [frame.requestId, frame.code]), [[String(MAX_IN_FLIGHT_FRAMES_PER_SESSION), "input-overloaded"]]);
});

void test("a write waits for the fence and goes out after its acknowledgement", async (context) => {
  const state = await typing(context);
  state.answer("pane.input", accept);
  state.unready();
  const typed = state.type("a");
  await settle();
  assert.deepEqual(state.sent, []);
  const fence = state.authority.inspect(NODE).fence;
  state.acknowledge();
  assert.deepEqual(await typed, accepted);
  assert.deepEqual([state.sent.filter(({ action }) => action === "pane.input"), state.authority.inspect(NODE).fence], [[written("a")], fence]);
});

void test("a fence never acknowledged ends the wait at its timer with nothing sent", async (context) => {
  const state = await typing(context);
  state.unready();
  const typed = state.type("a");
  await settle();
  state.expireTimers();
  assert.deepEqual(await typed, refusal("machine-not-connected", "Machine unavailable"));
  assert.deepEqual(state.sent, []);
});

void test("a terminal write holds no lease and leaves an agent's lease and the fence alone", async (context) => {
  const state = await typing(context);
  let grant: ((event: LeaseTransition) => void) | undefined;
  state.authority.observeLeases({ onLeaseEvent: (listener) => { grant = listener; return () => undefined; } });
  grant!({ kind: "granted", key: { nodeId: NODE, sessionId: "agent" }, ownerId: "lane", epoch: 1 });
  state.acknowledge();
  const before = [state.authority.inspect(NODE).fence, state.authority.holderOf(NODE, "agent")];
  state.answer("pane.input", accept);
  assert.deepEqual(await state.type("a"), accepted);
  assert.deepEqual([state.authority.inspect(NODE).fence, state.authority.holderOf(NODE, "agent")], before);
  assert.deepEqual(state.leaseAuthorities.at(-1), undefined);
});

void test("a queued write goes out only while the operator is live and the record names that terminal", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = await typing(context, expiring);
  state.answer("pane.input", Promise.withResolvers<Reply>().promise);
  void state.type("a");
  await settle();
  const check = state.sendChecks.at(-1)!;
  assert.equal(check(), undefined);
  state.record.markOpen("one", { ...pane, terminalId: "t2" });
  assert.equal(check(), "not-authorized", "another terminal is recorded");
  state.record.markOpen("one", pane);
  context.mock.timers.tick(1_001);
  assert.equal(check(), "not-authorized", "access ended");
});

void test("a write to a terminal that is gone, not confirmed or on an older connector says so", async (context) => {
  const state = await typing(context);
  state.answer("pane.input",
    { outcome: "refused", cause: "reply", reason: { code: "not-found" } },
    { outcome: "unsupported", cause: "unsupported", reason: "unsupported", message: `Update Cairn on ${NODE}` },
    lost);
  state.answer("terminal.list", listed([marker], [{ paneId: "p1", state: "live" }]));
  assert.deepEqual(await state.type("a"), refusal("not-found", "Terminal is gone"));
  assert.deepEqual(await state.type("a"), refusal("internal", `Update Cairn on ${NODE}`));
  assert.deepEqual(await state.type("a"), refusal("delivery-unconfirmed", "Terminal input not confirmed"));
  await state.tab.send({ type: "terminal.keys", id: "other", data: "a" });
  assert.deepEqual(state.tab.take(), [refusal("not-found", "Terminal is gone")]);
});

void test("a write has agent input's deadline, the wait for the fence included", async (context) => {
  const state = await typing(context);
  state.answer("pane.input", accept);
  await state.type("a");
  assert.equal(state.deadlines.at(-1), state.clock.now + 20);
  state.unready();
  const typed = state.type("b");
  await settle();
  assert.deepEqual(state.delays, [20]);
  state.clock.now += 20;
  state.expireTimers();
  assert.deepEqual(await typed, refusal("machine-not-connected", "Machine unavailable"));
});

void test("a write to a terminal that is still opening is refused as not sent without asking the machine", async (context) => {
  const state = world(context);
  state.answer("terminal.open", lost);
  state.answer("terminal.list", listed([]));
  const operator = state.page();
  await operator.open();
  state.sent.length = 0;
  state.answer("terminal.list", Promise.withResolvers<Reply>().promise);
  const written = operator.send({ type: "terminal.keys", id: "one", data: "a" });
  await settle();
  assert.deepEqual(operator.take(), [refusal("not-sent", "Terminal is still opening")]);
  assert.deepEqual(state.sent, []);
  await written;
});

void test("a close of a terminal that is still opening is answered not sent", async (context) => {
  const state = world(context);
  state.answer("terminal.open", lost);
  state.answer("terminal.list", listed([]), listed([]));
  const operator = state.page();
  await operator.open();
  assert.deepEqual(await operator.close(), refusal("not-sent", "Terminal is still opening"));
});

void test("a write the connector answers not-found is answered while the list is still running", async (context) => {
  const state = await typing(context);
  state.answer("pane.input", { outcome: "refused", cause: "reply", reason: { code: "not-found" } });
  state.answer("terminal.list", Promise.withResolvers<Reply>().promise);
  void state.tab.send({ type: "terminal.keys", id: "one", data: "a" });
  await settle();
  assert.deepEqual(state.tab.take(), [refusal("not-found", "Terminal is gone")]);
  assert.equal(state.actions().at(-1), "terminal.list");
});

void test("a write refused while the record still names its terminal is not sent, not gone", async (context) => {
  const state = await typing(context);
  state.authority.usePaneWriteCheck(() => false);
  assert.deepEqual(await state.type("a"), refusal("not-sent", "Terminal input not sent"));
});

void test("a sign-in that ends while a page is open tells that page at once", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = world(context);
  const access = { accessRequired: true, operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: 2_000 } };
  const expiring = state.page(access);
  const gone = state.page(access);
  for (const each of [expiring, gone]) await each.send({ type: "terminal.list.subscribe" });
  state.operator.disconnect(gone.caller);
  expiring.take();
  gone.take();
  context.mock.timers.tick(1_000);
  state.expireTimers();
  assert.deepEqual([state.delays, expiring.take(), gone.take()],
    [[1_000, 1_000], [{ type: "error", requestId: "r", code: "unauthorized", message: "Operator sign-in required" }], []]);
});

void test("a sign-in that outlasts the longest timer is armed again, not ended", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const state = world(context);
  const page = state.page({ accessRequired: true,
    operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: 1_000 + 2 ** 31 + 5_000 } });
  await page.send({ type: "terminal.list.subscribe" });
  page.take();
  context.mock.timers.tick(2 ** 31 - 1);
  state.expireTimers();
  assert.deepEqual([state.delays, page.take()], [[2 ** 31 - 1, 5_001], []]);
});

/** A pane source that says when its last listener has left. */
function paneSource() {
  const listeners = new Set<Readonly<{ frame: PaneFrameListener; failure?: PaneSourceFailureListener | undefined }>>();
  const released = Promise.withResolvers<void>();
  let epoch = 0;
  let unreadable = false;
  let partial = false;
  const frame = (text: string, full: boolean, sequence: number): PaneFrame =>
    ({ observationEpoch: epoch, sequence, full, geometry: { width: 80, height: 24 }, bytes: Buffer.from(text) });
  const source: PaneFrameSource = {
    subscribe: (listener, failure) => {
      const entry = { frame: listener, failure };
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
        if (listeners.size === 0) released.resolve();
      };
    },
    readSnapshot: () => {
      if (unreadable) return Promise.reject(new Error("no screen"));
      epoch += 1;
      return Promise.resolve(frame("screen", !partial, 1));
    },
  };
  return {
    source,
    released: released.promise,
    listening: () => listeners.size,
    output: (text: string, sequence = 2, full = false) => { for (const entry of [...listeners]) entry.frame(frame(text, full, sequence)); },
    stopScreens: () => { unreadable = true; },
    /** A re-observe that brings no full frame is the sidecar's own reason to end a stream. */
    sendPartialScreens: () => { partial = true; },
    fail: (reason: string, kind: "observation-failed" | "leg-lost" = "observation-failed") => {
      for (const entry of [...listeners]) entry.failure?.({ kind, reason });
    },
  };
}

function viewWorld(context: TestContext, pane: ReturnType<typeof paneSource> = paneSource()) {
  const state = world(context);
  state.record.insertPending({ id: "one", nodeId: NODE, folder: "/work/repo", label: "repo", openDeadline: 0 });
  state.record.markOpen("one", { workspaceId: "w1", paneId: "p1", terminalId: "t1" });
  const targets: PaneSourceTarget[] = [];
  // One ring for the target, as the uplink hands out, so two viewers share one feed.
  const ring = new PaneFrameRing(65_536);
  const paneSources: PaneSourceProvider = { open: (target) => {
    targets.push(target);
    return { kind: "opened", source: pane.source, ring };
  } };
  const forgotten: string[] = [];
  const lines: string[] = [];
  const sized: unknown[] = [];
  const kept: { size?: { width: number; height: number } } = {};
  const view = createTerminalView({ resizeDeadlineMs: () => 20, fenceTimer: () => () => undefined,
    sizeFor: (_nodeId, _paneId, asked) => kept.size ?? asked,
    forgetSizes: (nodeId, paneId) => { forgotten.push(`${nodeId} ${paneId}`); },
    resizeStream: (target, geometry) => { sized.push([target.sessionId, geometry]); }, record: state.record,
    reconcile: (nodeId) => { void state.protection.reconcile(nodeId); }, authority: state.authority, paneSources, readDeadlineMs: 1_000,
    stream: { maxQueueBytes: 65_536, stalledSendTimeoutMs: 1_000, maxFrameRingBytes: 65_536, rebaselineTimeoutMs: 1_000 },
    diagnostics: (line) => { if (logFails) throw new Error("log sink down"); lines.push(String(line)); }, monotonicNow: () => state.clock.now });
  const viewer = (access: Partial<RouterHandlerContext> = { operatorAccess: TEST_OPERATOR_ACCESS }) => {
    const frames: Reply[] = [];
    const waiting: ((frame: Reply) => void)[] = [];
    const deliver = (frame: ServerMessage): void => {
      const parsed = serverMessageSchema.parse(frame) as unknown as Reply;
      const waiter = waiting.shift();
      if (waiter === undefined) frames.push(parsed);
      else waiter(parsed);
    };
    const caller = { nodeIdDefault: "host", ownerId: "operator", ...access, send: deliver,
      sendWithCompletion: (frame: ServerMessage) => { deliver(frame); return sending; } } as unknown as RouterHandlerContext;
    let sending = Promise.resolve();
    /** Keeps the next frame's send unfinished until the case lets it go. */
    const hold = () => {
      const held = Promise.withResolvers<void>();
      sending = held.promise;
      return () => held.resolve();
    };
    const next = () => frames.length > 0 ? Promise.resolve(frames.shift()!)
      : new Promise<Reply>((resolve) => { waiting.push(resolve); });
    const attach = (extra: object = {}) => view.attach(clientMessageSchema.parse(
      { type: "pane.attach", requestId: "a", operatorTerminalId: "one", ...extra }) as never, caller);
    const detach = () => view.detach({ type: "pane.detach", requestId: "d", operatorTerminalId: "one" }, caller);
    const recent = async () => {
      const handler = view.dispositions["terminal.recent.read"];
      if (handler.kind !== "handler") throw new Error("unsupported");
      await handler.handle({ type: "terminal.recent.read", requestId: "s", id: "one" }, caller, 0);
      return next();
    };
    const resize = async (width: number, height: number) => {
      await view.resize(clientMessageSchema.parse(
        { type: "pane.resize", requestId: "z", operatorTerminalId: "one", geometry: { width, height } }) as never, caller);
    };
    const streaming = async () => {
      attach();
      return [await next(), await next()];
    };
    return { resize, hold, caller, frames, next, attach, detach, recent, streaming };
  };
  return { ...state, view, pane, targets, viewer, forgotten, sized, lines, kept };
}

void test("a terminal attach streams the recorded pane under the terminal ID and takes no lease", async (context) => {
  const state = viewWorld(context);
  const page = state.viewer();
  const [attached, snapshot] = await page.streaming();
  assert.deepEqual(attached, { type: "pane.attached", requestId: "a", operatorTerminalId: "one", sequence: 0 });
  assert.deepEqual([snapshot?.type, snapshot?.operatorTerminalId, snapshot?.paneId], ["pane.snapshot", "one", undefined]);
  state.pane.output("typed");
  const output = await page.next();
  assert.deepEqual([output.type, output.operatorTerminalId, output.paneId], ["pane.output", "one", undefined]);
  assert.deepEqual(state.targets, [{ nodeId: NODE, sessionId: "terminal:one", paneId: "p1", expectedTerminalId: "t1" }]);
  assert.equal(state.authority.inspect(NODE).holders.size, 0);
  assert.deepEqual(state.sent, []);
});

void test("a stream stops when operator access ends, and the frame that arrives after it is not sent", async (context) => {
  const state = viewWorld(context);
  const access = { email: "operator", expiresAt: Number.MAX_SAFE_INTEGER };
  const page = state.viewer({ operatorAccess: access });
  await page.streaming();
  access.expiresAt = 0;
  state.pane.output("secret");
  const sent = await Promise.race([state.pane.released.then(() => "released"), page.next()]);
  assert.equal(sent, "released");
});

void test("the source's reason ends a terminal stream, before its first screen and after it", async (context) => {
  const gone = { type: "error", requestId: "a", code: "feed-unavailable", message: "The terminal's pane is gone" };
  const streaming = viewWorld(context);
  const page = streaming.viewer();
  await page.streaming();
  streaming.pane.fail(gone.message);
  assert.deepEqual(await page.next(), gone);
  await streaming.pane.released;

  const pane = paneSource();
  const opening = viewWorld(context, { ...pane, source: { ...pane.source, readSnapshot: () => {
    pane.fail(gone.message);
    return Promise.reject(new Error("unavailable"));
  } } });
  const early = opening.viewer();
  early.attach();
  assert.deepEqual(await early.next(), gone);
  await pane.released;
  assert.deepEqual(early.frames, []);

  // A machine that leaves rejects the screen it was asked for, and tells no listener.
  const away = paneSource();
  const left = viewWorld(context, { ...away, source: { ...away.source,
    readSnapshot: () => Promise.reject(new ObservationUnavailableError("Machine member-a has no connector connection")) } });
  const waiting = left.viewer();
  waiting.attach();
  assert.deepEqual(await waiting.next(), { type: "error", requestId: "a", code: "feed-unavailable", message: "Machine member-a has no connector connection" });
});

void test("a detach, a second attach and a disconnect each release a terminal stream", async (context) => {
  const state = viewWorld(context);
  const page = state.viewer();
  await page.streaming();
  await page.streaming();
  assert.equal(state.pane.listening(), 1, "one stream: its pane feed");
  page.detach();
  assert.deepEqual(await page.next(), { type: "pane.detached", requestId: "d", operatorTerminalId: "one" });
  assert.equal(state.pane.listening(), 0);
  page.detach();
  assert.equal((await page.next()).code, "not-found");
  await page.streaming();
  state.view.disconnect(page.caller);
  assert.equal(state.pane.listening(), 0);
});

void test("a terminal stream and scrollback are refused to a non-operator, with a size, or for no open terminal", async (context) => {
  const state = viewWorld(context);
  const lane = state.viewer({ laneNodeId: NODE });
  lane.attach();
  assert.equal((await lane.next()).code, "unauthorized");
  lane.detach();
  assert.equal((await lane.next()).code, "unauthorized");
  assert.equal((await lane.recent()).code, "unauthorized");
  const page = state.viewer();
  page.attach({ geometry: { width: 80, height: 24 } });
  assert.equal((await page.next()).code, "validation-failed");
  page.attach({ operatorTerminalId: "other" });
  assert.equal((await page.next()).code, "not-found");
  assert.deepEqual([state.targets, state.sent], [[], []]);
  for (const type of ["pane.attach", "pane.detach", "terminal.recent.read"] as const) assert.equal(LANE_MESSAGE_TYPES.has(type), false, type);
});

void test("scrollback is read from a terminal's pane the feed does not list, only while access holds", async (context) => {
  const state = viewWorld(context);
  const rows = ok({ text: "$ ls", truncated: false, coverage: "complete" });
  state.answer("pane.read", rows);
  const access = { email: "operator", expiresAt: Number.MAX_SAFE_INTEGER };
  const page = state.viewer({ operatorAccess: access });
  assert.deepEqual(await page.recent(), { type: "terminal.recent", requestId: "s", id: "one", text: "$ ls", truncated: false, coverage: "complete" });
  assert.deepEqual(state.sent, [{ action: "pane.read", payload: { paneId: "p1", source: "recent", lines: 1_000, expectedTerminalId: "t1" } }]);
  const held = Promise.withResolvers<Reply>();
  state.answer("pane.read", held.promise);
  const pending = page.recent();
  access.expiresAt = 0;
  held.resolve(rows);
  assert.equal((await pending).code, "unauthorized");
});

void test("a resync frame is sent and then releases its terminal stream", async (context) => {
  const state = viewWorld(context);
  const page = state.viewer();
  await page.streaming();
  state.pane.output("x".repeat(70_000), 2, true);
  const resync = await page.next();
  assert.deepEqual([resync.type, resync.reason], ["pane.resync-required", "frame-too-large"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.pane.listening(), 0);
});

void test("a leg lost before the first screen leaves no reason for a later end", async (context) => {
  const pane = paneSource();
  let reads = 0;
  const state = viewWorld(context, { ...pane, source: { ...pane.source, readSnapshot: () => {
    reads += 1;
    if (reads > 1) return pane.source.readSnapshot();
    pane.fail("the leg went", "leg-lost");
    return Promise.reject(new Error("superseded"));
  } } });
  const page = state.viewer();
  assert.deepEqual((await page.streaming()).map((frame) => frame.type), ["pane.attached", "pane.snapshot"]);
  pane.sendPartialScreens();
  pane.output("after a gap", 9);
  const ended = await page.next();
  assert.deepEqual([ended.type, ended.reason], ["pane.resync-required", "stream-closed"]);
});

void test("the first end's reason is read when the machine leaves before the last frame is sent", async (context) => {
  const state = viewWorld(context);
  const page = state.viewer();
  await page.streaming();
  const sent = page.hold();
  state.pane.output("last words");
  assert.equal((await page.next()).type, "pane.output");
  state.pane.fail("The terminal's pane is gone");
  state.pane.fail("Machine member-a has no connector connection");
  sent();
  assert.deepEqual(await page.next(), { type: "error", requestId: "a", code: "feed-unavailable", message: "The terminal's pane is gone" });
});

void test("every viewer of a terminal is told why the machine ended the stream", async (context) => {
  const state = viewWorld(context);
  const pages = [state.viewer(), state.viewer()];
  for (const page of pages) await page.streaming();
  // A viewer with a send in flight hears of the end later anyway; these two are idle.
  await new Promise((resolve) => setImmediate(resolve));
  const reason = "no full frame for p1 within 10000 ms";
  state.pane.fail(reason);
  for (const page of pages) assert.deepEqual(await page.next(), { type: "error", requestId: "a", code: "feed-unavailable", message: reason });
});

void test("an attach to a machine that is away is answered at once", async (context) => {
  const state = viewWorld(context);
  state.away();
  const page = state.viewer();
  page.attach();
  assert.deepEqual(await page.next(), { type: "error", requestId: "a", code: "machine-not-connected", message: "Machine unavailable" });
  assert.deepEqual(state.targets, []);
});

void test("a detach after the sign-in ended releases the stream and still refuses", async (context) => {
  const state = viewWorld(context);
  const access = { email: "operator", expiresAt: Number.MAX_SAFE_INTEGER };
  const page = state.viewer({ operatorAccess: access });
  await page.streaming();
  access.expiresAt = 0;
  page.detach();
  assert.equal((await page.next()).code, "unauthorized");
  assert.equal(state.pane.listening(), 0);
});

const sizedTo = (columns: number, rows: number) => ok({ columns, rows, outcome: "applied" });
const resizeSent = (columns: number, rows: number) =>
  ({ action: "pane.resize", payload: { paneId: "p1", columns, rows, expectedTerminalId: "t1" } });

void test("a terminal resize takes no lease, sizes the stream and clears the sizes agent pages stored", async (context) => {
  const state = viewWorld(context);
  let grant: ((event: LeaseTransition) => void) | undefined;
  state.authority.observeLeases({ onLeaseEvent: (listener) => { grant = listener; return () => undefined; } });
  grant!({ kind: "granted", key: { nodeId: NODE, sessionId: "agent" }, ownerId: "lane", epoch: 1 });
  state.acknowledge();
  const before = [state.authority.inspect(NODE).fence, state.authority.holderOf(NODE, "agent")];
  state.answer("pane.resize", sizedTo(90, 20));
  const page = state.viewer();
  await page.resize(90, 20);
  assert.deepEqual(await page.next(), { type: "pane.resized", requestId: "z", operatorTerminalId: "one", geometry: { width: 90, height: 20 }, outcome: "applied" });
  assert.deepEqual(state.sent.filter(({ action }) => action === "pane.resize"), [resizeSent(90, 20)]);
  assert.deepEqual([state.authority.inspect(NODE).fence, state.authority.holderOf(NODE, "agent")], before);
  assert.equal(state.leaseAuthorities.at(-1), undefined);
  assert.deepEqual([state.forgotten, state.sized], [[`${NODE} p1`], [["terminal:one", { width: 90, height: 20 }]]]);
  // A pane that keeps a size is sent that one, whatever the viewer asked.
  state.kept.size = { width: 120, height: 40 };
  state.answer("pane.resize", sizedTo(120, 40));
  await page.resize(48, 12);
  assert.deepEqual(state.sent.filter(({ action }) => action === "pane.resize").at(-1), resizeSent(120, 40));
});

void test("two resizes in a row go out in order and leave the stream at the last size", async (context) => {
  const state = viewWorld(context);
  const first = Promise.withResolvers<Reply>();
  const second = Promise.withResolvers<Reply>();
  state.answer("pane.resize", first.promise, second.promise);
  const page = state.viewer();
  const one = page.resize(90, 20);
  const two = page.resize(100, 30);
  // The connector answers one pane's resizes in the order it got them.
  first.resolve(sizedTo(90, 20));
  await one;
  second.resolve(sizedTo(100, 30));
  await two;
  assert.deepEqual(state.sent, [resizeSent(90, 20), resizeSent(100, 30)]);
  assert.deepEqual(state.sized, [["terminal:one", { width: 90, height: 20 }], ["terminal:one", { width: 100, height: 30 }]]);
});

void test("only a live operator resizes a terminal, and a sign-in that ends meanwhile gets no result", async (context) => {
  const state = viewWorld(context);
  const lane = state.viewer({ laneNodeId: NODE });
  await lane.resize(90, 20);
  assert.equal((await lane.next()).code, "unauthorized");
  assert.deepEqual(state.sent, []);
  const held = Promise.withResolvers<Reply>();
  state.answer("pane.resize", held.promise);
  const access = { email: "operator", expiresAt: Number.MAX_SAFE_INTEGER };
  const page = state.viewer({ operatorAccess: access });
  const pending = page.resize(90, 20);
  access.expiresAt = 0;
  assert.equal(state.sendChecks.at(-1)!(), "not-authorized");
  held.resolve(sizedTo(90, 20));
  await pending;
  assert.equal((await page.next()).code, "unauthorized");
});

void test("a resize that did not happen says so and leaves the stream's size", async (context) => {
  const state = viewWorld(context);
  state.answer("pane.resize",
    { outcome: "refused", cause: "reply", reason: { code: "not-found" } },
    { outcome: "unsupported", cause: "unsupported", reason: "unsupported", message: `Update Cairn on ${NODE}` },
    lost);
  const page = state.viewer();
  const answers: unknown[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.resize(90, 20);
    const { code, message } = await page.next();
    answers.push([code, message]);
  }
  assert.deepEqual(answers, [["not-found", "Terminal is gone"], ["internal", `Update Cairn on ${NODE}`],
    ["delivery-unconfirmed", "Terminal resize not confirmed"]]);
  assert.deepEqual(state.sized, []);
});

void test("a resize that never goes out keeps the size an agent page stored", async (context) => {
  const state = viewWorld(context);
  state.answer("pane.resize", { outcome: "unsupported", cause: "unsupported", reason: "unsupported", message: `Update Cairn on ${NODE}` });
  const page = state.viewer();
  await page.resize(90, 20);
  assert.equal((await page.next()).code, "internal");
  state.away();
  await page.resize(90, 20);
  assert.equal((await page.next()).code, "machine-not-connected");
  assert.deepEqual(state.forgotten, []);
});

void test("a resize answered not found asks what became of the terminal", async (context) => {
  const state = viewWorld(context);
  state.answer("pane.resize", { outcome: "refused", cause: "reply", reason: { code: "not-found" } });
  const page = state.viewer();
  await page.resize(90, 20);
  assert.equal((await page.next()).code, "not-found");
  assert.equal(state.actions().at(-1), "terminal.list");
});

const logged = (lines: readonly string[]) => lines.map((line) => line.slice(line.indexOf(" ") + 1));

void test("a terminal stream logs the seconds since its last output when the page attaches again", async (context) => {
  const state = viewWorld(context);
  const page = state.viewer();
  await page.streaming();
  state.clock.now += 10_000;
  state.pane.output("private-terminal-text");
  await page.next();
  // The send is stamped once it completes, a turn after the frame arrives.
  await new Promise((resolve) => setImmediate(resolve));
  state.clock.now += 42_000;
  page.detach();
  await page.next();
  await page.streaming();
  await page.streaming();
  state.pane.fail("source words that stay out");
  await page.next();
  assert.deepEqual(logged(state.lines), [
    `pane stream start {"machine":"member-a","pane":"p1"}`,
    `pane stream end {"machine":"member-a","pane":"p1","reason":"detached"}`,
    `pane stream attached again on this connection {"machine":"member-a","pane":"p1","secondsSinceOutput":42}`,
    `pane stream end {"machine":"member-a","pane":"p1","reason":"replaced by a new attach"}`,
    `pane stream attached again on this connection {"machine":"member-a","pane":"p1","secondsSinceOutput":0}`,
    `pane stream end {"machine":"member-a","pane":"p1","reason":"resync required: stream-closed"}`,
  ]);
});

void test("a log sink that throws leaves the terminal stream running", async (context) => {
  logFails = true;
  context.after(() => { logFails = false; });
  context.mock.method(console, "error", () => undefined);
  const state = viewWorld(context);
  const page = state.viewer();
  const [attached] = await page.streaming();
  assert.equal(attached?.type, "pane.attached");
  page.detach();
  assert.equal((await page.next()).type, "pane.detached");
});
