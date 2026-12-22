import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { serverMessageSchema, type ClientMessage, type ServerMessage } from "@cairn/contract";
import { LANE_MESSAGE_TYPES } from "@cairn/contract/fleet";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { TerminalProtection, TerminalRecord } from "../src/terminal-record.ts";
import { createTerminalOperator } from "../src/terminal-operator.ts";

const NODE = "member-a";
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
  const replies = new Map<string, (Reply | Promise<Reply>)[]>();
  const answer = (action: string, ...queued: (Reply | Promise<Reply>)[]) => { replies.set(action, [...replies.get(action) ?? [], ...queued]); };
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_node, action, payload, options) => {
      sendChecks.push(() => options.beforeSend?.(() => undefined));
      sent.push({ action, payload });
      const reply = replies.get(action)?.shift() ?? { outcome: "unknown", cause: "deadline" };
      return Promise.resolve(reply).then((settled) => ({ requestId: "r", action, ...settled }) as never);
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
  // The list clock; an open made at 0 may still be running until 50.
  const clock = { now: 100 };
  const feed = { subscribe: () => () => undefined, getRoster: () => [] } as never;
  const protection = new TerminalProtection({ record, feed, authority, listDeadlineMs: 1_000, nowMs: () => clock.now,
    holdsLiveOperator: (ownerId) => ownerId === "operator", diagnostics: () => undefined });
  const connect = () => {
    const leg = {};
    authority.controlAdmitted(NODE, leg);
    authority.fenceAcknowledged(NODE, leg, { type: "connector.fence.ack", fence: authority.inspect(NODE).fence, legId: "leg", daemonGeneration: 1 });
  };
  connect();
  const operator = createTerminalOperator({ record, protection, authority, openDeadlineMs: 50, nowMs: () => 0,
    resolveFolder: (_node, path) => Promise.resolve(path === "missing" ? { reason: "not_found" } : { absolutePath: `/work/${path}` }) });
  const page = (access: Partial<RouterHandlerContext> = { operatorAuthenticated: true }) => {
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
  return { record, operator, page, rows, actions, sent, sendChecks, answer, clock };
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
    { laneNodeId: NODE, operatorAuthenticated: true },
    { inputOrigin: "automation", operatorAuthenticated: true },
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
  state.answer("terminal.open", { outcome: "refused", cause: "reply", reason: { code: "not-found" } }, ok(pane));
  state.answer("terminal.list", listed([]), listed([]), listed([]));
  const operator = state.page();
  assert.deepEqual(await operator.open(), refusal("delivery-unconfirmed", "Terminal open not confirmed"));
  assert.deepEqual(state.rows(), [["pending", null]]);
  // A retry asks the machine and opens nothing while the first open could still be running.
  assert.equal((await operator.open()).type, "terminal.opened");
  assert.deepEqual(state.actions(), ["terminal.open", "terminal.list", "terminal.list"]);
  state.clock.now = 100;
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
