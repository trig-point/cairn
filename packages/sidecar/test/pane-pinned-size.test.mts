import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PINNED_PANE_SIZE, type AgentStateMessage, type ServerMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort, type DispatchedSettlement } from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { directorPaneSizeDisposition, operatorPaneSizeDisposition, PinnedSizes } from "../src/resize/index.ts";
import { PINNED_SIZE_DEPARTED_MS, PINNED_SIZE_KEEP_MS, PINNED_SIZE_RETRY_MS } from "../src/resize/pinned.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { NODE_ID, paneSizeWorld } from "./pane-size-harness.mts";

const NODE = "member";
const PANE = "w1:p1";
const PINNED = { width: PINNED_PANE_SIZE.columns, height: PINNED_PANE_SIZE.rows };
const PHONE = { width: 48, height: 12 };

/** A real lease registry and machine authority, with the connector's replies and the clock in the test's hands. */
async function world(context: test.TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "cairn-pinned-size-")));
  // Every database is closed before its folder goes: Windows cannot delete an open file.
  const closers: (() => void)[] = [];
  context.after(async () => {
    for (const close of closers) close();
    await rm(directory, { recursive: true, force: true });
  });
  const sent: { payload: unknown; reply: (outcome: "applied" | "reverted") => void }[] = [];
  const dispatcher: AuthorityDispatcherPort = {
    dispatch<TAction extends UplinkActionName>(_nodeId: string, _action: TAction, payload: unknown): Promise<DispatchedSettlement<TAction>> {
      const { promise, resolve } = Promise.withResolvers<DispatchedSettlement<TAction>>();
      sent.push({ payload, reply: (outcome) => resolve({ requestId: "action", action: "pane.resize", outcome: "ok", cause: "reply",
        result: { ...PINNED_PANE_SIZE, outcome, confirmed: "rows" } } as unknown as DispatchedSettlement<TAction>) });
      return promise;
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const leases = new LeaseRegistry({ ttlMs: 60_000, schedule: () => () => undefined });
  const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
  authority.observeLeases(leases);
  const leg = {};
  const admit = (): void => {
    authority.controlAdmitted(NODE, leg);
    assert.equal(authority.fenceAcknowledged(NODE, leg, { type: "connector.fence.ack", fence: authority.inspect(NODE).fence, legId: "leg", daemonGeneration: 1 }).accepted, true);
  };
  const timers: { run: () => void; delayMs: number; cancelled: boolean }[] = [];
  let nowMs = 1_000;
  const store = (options: Partial<ConstructorParameters<typeof PinnedSizes>[0]> = {}): PinnedSizes => {
    const pinned = new PinnedSizes({ path: join(directory, "pinned.sqlite"), authority, callDeadlineMs: 5_000, nowMs: () => nowMs,
      onDiagnostic: () => undefined,
      timer: (run, delayMs) => {
        const timer = { run, delayMs, cancelled: false };
        timers.push(timer);
        return () => { timer.cancelled = true; };
      }, ...options });
    closers.push(() => pinned.close());
    return pinned;
  };
  const state = (pinned: PinnedSizes, size: { width: number; height: number } | undefined, extra: Partial<Record<string, unknown>> = {}) => {
    const message = { type: "agent.state", nodeId: NODE, agentId: "terminal-1", paneId: PANE, occurrenceId: "occurrence-1", sessionId: "session-1",
      cairnAgentId: "cairn-one", cairnAgentIdStatus: "bound", ...(size === undefined ? {} : { nativeColumns: size.width, nativeRows: size.height }),
      ...extra } as unknown as AgentStateMessage;
    pinned.observeFeed({ nodeId: NODE, message });
  };
  /** Runs the pause after the latest try. */
  const elapse = (): number => {
    const timer = timers.at(-1)!;
    timer.run();
    return timer.delayMs;
  };
  return { directory, closers, admit, leases, sent, store, state, elapse, timers, advance: (ms: number) => { nowMs += ms; } };
}

void test("a pane that keeps a size gets it in place of every viewer's size, and off is the viewer's own", async (context) => {
  const { admit, leases, sent, store, state } = await world(context);
  admit();
  const pinned = store();
  state(pinned, PHONE);
  assert.equal(pinned.sizeFor(NODE, PANE, PHONE), PHONE);
  assert.equal(pinned.state(NODE, "cairn-one"), "off");

  leases.claim({ nodeId: NODE, sessionId: "session-1" }, "tablet", "claim");
  pinned.set(NODE, "cairn-one", true);
  assert.deepEqual(pinned.sizeFor(NODE, PANE, PHONE), PINNED);
  assert.deepEqual(sent.map(({ payload }) => payload), [{ paneId: PANE, ...PINNED_PANE_SIZE, occupant: { terminalId: "terminal-1", sessionId: "session-1" } }],
    "set even while another view holds the input lease");
  state(pinned, PINNED);
  assert.equal(pinned.state(NODE, "cairn-one"), "kept");

  pinned.set(NODE, "cairn-one", false);
  assert.equal(pinned.sizeFor(NODE, PANE, PHONE), PHONE);

  pinned.close();
  pinned.close();
  state(pinned, PHONE);
  pinned.retry(NODE);
  assert.equal(sent.length, 1, "nothing is sent or read after the close");
});

void test("a size that keeps coming back is set again with longer pauses and then left, and says so", async (context) => {
  const { admit, sent, store, state, elapse } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  state(pinned, PHONE);
  const pauses = PINNED_SIZE_RETRY_MS.map((_, tried) => {
    assert.equal(sent.length, tried + 1);
    state(pinned, PINNED);
    state(pinned, PHONE);
    assert.equal(sent.length, tried + 1, "no second try inside the pause");
    return elapse();
  });
  assert.deepEqual(pauses, [...PINNED_SIZE_RETRY_MS]);
  state(pinned, PHONE);
  assert.equal(sent.length, PINNED_SIZE_RETRY_MS.length);
  assert.equal(pinned.state(NODE, "cairn-one"), "cannot-keep");
});

void test("a resize that could not be sent is sent once the machine takes one", async (context) => {
  const { admit, sent, store, state } = await world(context);
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  state(pinned, PHONE);
  assert.equal(sent.length, 0);
  admit();
  pinned.retry(NODE);
  assert.equal(sent.length, 1);
});

void test("the setting outlives the host and a new session, follows only its Cairn ID and goes when long unlisted", async (context) => {
  const { admit, sent, store, state, advance } = await world(context);
  admit();
  store().set(NODE, "cairn-one", true);

  const restarted = store();
  state(restarted, PHONE, { occurrenceId: "occurrence-2", sessionId: "session-2" });
  assert.deepEqual(restarted.sizeFor(NODE, PANE, PHONE), PINNED);
  assert.equal(sent.length, 1);
  state(restarted, PHONE, { cairnAgentId: "cairn-two" });
  assert.equal(restarted.sizeFor(NODE, PANE, PHONE), PHONE, "another agent in the same pane");
  state(restarted, PHONE, { cairnAgentId: undefined, cairnAgentIdStatus: "unproven" });
  assert.equal(restarted.sizeFor(NODE, PANE, PHONE), PHONE);

  let prune = () => assert.fail("Prune was not scheduled");
  const held = store({ afterOpen: start => { prune = start; } });
  advance(PINNED_SIZE_KEEP_MS + 1);
  prune();
  assert.equal(held.state(NODE, "cairn-one"), "off");
  assert.equal(store().state(NODE, "cairn-one"), "off");
});

void test("only the named director reads or changes the setting, and only of an agent with a confirmed ID", async (context) => {
  const { store, state, directory, closers } = await world(context);
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  closers.push(() => identities.close());
  const pinned = store();
  const released: string[] = [];
  const listed = (name: string, status: string) => ({ nodeId: NODE, message: { paneId: PANE, occurrenceId: `occurrence-${name}`, agentKind: "claude",
    sessionId: `session-${name}`, cairnAgentId: `cairn-${name}`, cairnAgentIdStatus: status } as unknown as AgentStateMessage });
  const roster = [{ ...listed("maple", "bound"), message: { ...listed("maple", "bound").message, paneId: "pane-maple" } },
    listed("one", "bound"), { ...listed("new", "unproven"), message: { ...listed("new", "unproven").message, paneId: "pane-new" } }];
  const disposition = directorPaneSizeDisposition({ pinned, identities, sizeChanged: (_nodeId, paneId) => { released.push(paneId); },
    onError: () => undefined, feed: { getRoster: () => roster },
    asks: { readDirectorDesignation: () => ({ ref: { kind: "cairn", node: NODE, value: "cairn-maple" }, label: "maple", updatedAt: "2026-12-27T00:00:00.000Z" }) } });
  const send = async (from: string, action: "read" | "keep" | "release", to: string) => {
    const replies: ServerMessage[] = [];
    assert.equal(disposition.kind, "handler");
    if (disposition.kind === "handler") {
      await disposition.handle({ type: "director.pane-size.request", requestId: "request", paneId: from,
        operation: { action, nodeId: NODE, occurrenceId: `occurrence-${to}` } },
      { laneNodeId: NODE, laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true,
        send: (reply: ServerMessage) => replies.push(reply) } as unknown as RouterHandlerContext);
    }
    const [reply] = replies;
    assert.ok(reply?.type === "director.pane-size.result");
    return reply.state ?? reply.reason;
  };
  state(pinned, PHONE);

  assert.equal(await send("pane-new", "keep", "one"), "only the director named on the Operator asks page can do this");
  assert.equal(await send("pane-maple", "keep", "new"), "the agent has no confirmed Harborwall ID");
  assert.equal(await send("pane-maple", "read", "one"), "off");
  assert.equal(await send("pane-maple", "keep", "one"), "setting");
  assert.deepEqual(released, []);
  assert.equal(await send("pane-maple", "release", "one"), "off");
  assert.deepEqual(released, [PANE]);
});

void test("a settings file that is broken or locked stops nothing and is reported as unavailable", async (context) => {
  const { store, state, directory, advance } = await world(context);
  const locked = store();
  locked.set(NODE, "cairn-one", true);
  const other = new DatabaseSync(join(directory, "pinned.sqlite"));
  other.exec("BEGIN IMMEDIATE");
  advance(2 * 60 * 60_000);
  state(locked, PHONE);
  assert.deepEqual(locked.sizeFor(NODE, PANE, PHONE), PINNED);
  let prune = () => assert.fail("Prune was not scheduled");
  const messages: string[] = [];
  const deferred = store({ afterOpen: start => { prune = start; }, onDiagnostic: message => messages.push(message) });
  try { prune(); assert.equal(deferred.available, false); assert.match(messages.join(), /locked/u); }
  finally { other.close(); }
  locked.close();

  await writeFile(join(directory, "pinned.sqlite"), "not a database ".repeat(100));
  const broken = store();
  assert.equal(broken.available, false);
  state(broken, PHONE);
  assert.equal(broken.sizeFor(NODE, PANE, PHONE), PHONE);
  assert.throws(() => broken.set(NODE, "cairn-one", true));
});

void test("a size asked before the agent's ID is known is not sent again once the pane keeps one, and off sends it once", async (context) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "cairn-pinned-reconciled-")));
  let pinned: PinnedSizes | undefined;
  context.after(async () => {
    pinned?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const world = paneSizeWorld({ pinned: (authority) => {
    pinned = new PinnedSizes({ path: join(directory, "pinned.sqlite"), authority, callDeadlineMs: 5_000,
      onDiagnostic: () => undefined, timer: () => () => undefined });
    return pinned;
  } });
  const sizes = () => world.sent.map(({ payload }) => `${payload.columns}x${payload.rows}`);
  const kept = `${PINNED_PANE_SIZE.columns}x${PINNED_PANE_SIZE.rows}`;
  const settleAll = async () => {
    while (world.unsettled().length > 0) await world.settle(world.unsettled()[0]!, { kind: "applied" });
  };
  pinned!.set(NODE_ID, "cairn-one", true);
  world.ready();
  world.addAgent("one", { rows: 30, columns: 100 });
  world.page("phone").resize(PHONE);

  world.bind("one", "cairn-one");
  await settleAll();
  assert.deepEqual(sizes(), ["48x12", kept, kept]);
  world.observe("one", PINNED_PANE_SIZE.rows, PINNED_PANE_SIZE.columns);
  world.observe("one", 30, 100);
  assert.deepEqual(sizes(), ["48x12", kept, kept], "a size that comes back is the setting's to answer, not the viewer's");

  world.observe("one", PINNED_PANE_SIZE.rows, PINNED_PANE_SIZE.columns);
  pinned!.set(NODE_ID, "cairn-one", false);
  world.reconciler.sizeChanged(NODE_ID, PANE);
  await settleAll();
  assert.deepEqual(sizes(), ["48x12", kept, kept, "48x12"]);
});

void test("an agent that moved is judged by its new pane, and the old pane's end stops nothing", async (context) => {
  const { admit, sent, store, state, elapse } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  state(pinned, PHONE);
  const moved = { paneId: "w1:p2", occurrenceId: "occurrence-2" };
  state(pinned, PINNED, moved);
  assert.equal(pinned.state(NODE, "cairn-one"), "kept");
  assert.equal(pinned.sizeFor(NODE, PANE, PHONE), PHONE);
  state(pinned, PHONE, moved);
  pinned.observeFeed({ nodeId: NODE, message: { type: "agent.gone", nodeId: NODE, agentId: "terminal-1", paneId: PANE, occurrenceId: "occurrence-1", sessionId: "session-1", reason: "pane-closed" } });
  elapse();
  assert.deepEqual(sent.map(({ payload }) => (payload as { paneId: string }).paneId), [PANE, "w1:p2"]);
});

void test("tries are forgotten only once the size has held for the longest pause", async (context) => {
  const { admit, sent, store, state, elapse, advance } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  state(pinned, PHONE);
  elapse();
  state(pinned, PINNED);
  state(pinned, PHONE);
  assert.equal(elapse(), PINNED_SIZE_RETRY_MS[1], "back just after a pause counts on");
  state(pinned, PINNED);
  advance(PINNED_SIZE_RETRY_MS.at(-1)!);
  state(pinned, PHONE);
  assert.equal(sent.length, 4);
  assert.equal(elapse(), PINNED_SIZE_RETRY_MS[0], "held long enough starts over");
});

void test("an ID that cannot be read for a moment keeps the kept size, and only an answer of no ID drops it", async (context) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "cairn-pinned-unreadable-")));
  let pinned: PinnedSizes | undefined;
  context.after(async () => {
    pinned?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const world = paneSizeWorld({ pinned: (authority) => {
    pinned = new PinnedSizes({ path: join(directory, "pinned.sqlite"), authority, callDeadlineMs: 5_000,
      onDiagnostic: () => undefined, timer: () => () => undefined });
    return pinned;
  } });
  pinned!.set(NODE_ID, "cairn-one", true);
  world.ready();
  world.addAgent("one", { rows: PINNED_PANE_SIZE.rows, columns: PINNED_PANE_SIZE.columns });
  world.bind("one", "cairn-one");
  world.setIdUnreadable("one", true);
  world.page("phone").resize(PHONE);
  world.setIdUnreadable("one", false);
  assert.deepEqual(world.sent, [], "the viewer's size is never sent");

  const state = (status: string, occurrenceId = "one") => pinned!.observeFeed({ nodeId: NODE_ID, message: { type: "agent.state", nodeId: NODE_ID,
    agentId: "agent-one", paneId: "w1:p1", occurrenceId, sessionId: "session-1", cairnAgentIdStatus: status } as unknown as AgentStateMessage });
  state("unproven");
  assert.deepEqual(pinned!.sizeFor(NODE_ID, "w1:p1", PHONE), PINNED);
  state("store-unreadable", "two");
  assert.deepEqual(pinned!.sizeFor(NODE_ID, "w1:p1", PHONE), PINNED, "a new occupant is not yet known to be another");
  world.setIdUnreadable("one", false);
  state("none");
  assert.equal(pinned!.sizeFor(NODE_ID, "w1:p1", PHONE), PHONE);
});

void test("the operator's switch is stored for every device, each change is told to the host, and only an operator may use it", async (context) => {
  const { admit, store, state } = await world(context);
  admit();
  const pinned = store();
  const changes: (string | undefined)[] = [];
  const released: string[] = [];
  pinned.onStateChange((nodeId, cairnAgentId) => changes.push(pinned.rowState(nodeId, { paneId: PANE, cairnAgentId, cairnAgentIdStatus: "bound" })));
  const disposition = operatorPaneSizeDisposition({ pinned, sizeChanged: (_nodeId, paneId) => { released.push(paneId); }, onError: assert.fail });
  assert.ok(disposition.kind === "handler");
  const replies: ServerMessage[] = [];
  const press = async (keep: boolean, operatorAuthenticated = true) => {
    await disposition.handle({ type: "agent.pane-size.set", requestId: "press", nodeId: NODE, paneId: PANE, cairnAgentId: "cairn-one", keep },
      { ...(operatorAuthenticated ? { operatorAccess: TEST_OPERATOR_ACCESS } : {}), ownerId: "page", send: (reply: ServerMessage) => replies.push(reply) } as unknown as RouterHandlerContext, 0);
    await Promise.resolve();
  };
  state(pinned, PHONE);
  await press(true, false);
  assert.equal(pinned.state(NODE, "cairn-one"), "off");
  await press(true);
  state(pinned, PINNED);
  await Promise.resolve();
  await press(false);
  assert.deepEqual(changes, ["setting", "kept", "off"]);
  assert.deepEqual(released, [PANE]);
  assert.deepEqual(replies.map((reply) => reply.type === "error" ? reply.code : reply.type), ["unauthorized", "agent.pane-size.set.result", "agent.pane-size.set.result"]);
});

// A new conversation departs with no successor named, as a real host sends it.
const gone = (pinned: PinnedSizes, reason: "snapshot-absent" | "pane-closed" = "snapshot-absent") => pinned.observeFeed({ nodeId: NODE, message: { type: "agent.gone", nodeId: NODE, agentId: "terminal-1",
  paneId: PANE, occurrenceId: "occurrence-1", sessionId: "session-1", reason } });
const unproven = { occurrenceId: "occurrence-2", cairnAgentId: undefined, cairnAgentIdStatus: "unproven" };

void test("a new conversation in the pane keeps its size until the new occupant is known", async (context) => {
  const { admit, sent, store, state } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  state(pinned, PINNED);
  gone(pinned);
  state(pinned, PINNED, unproven);
  assert.deepEqual(pinned.sizeFor(NODE, PANE, PHONE), PINNED);
  assert.equal(pinned.rowState(NODE, { paneId: PANE, cairnAgentIdStatus: "unproven" }), "kept");
  state(pinned, PINNED, { occurrenceId: "occurrence-2" });
  assert.equal(sent.length, 0);
});

void test("the kept size ends once the new occupant is known to be another agent, or none", async (context) => {
  const { admit, store, state } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  for (const known of [{ cairnAgentId: "cairn-two" }, { cairnAgentId: undefined, cairnAgentIdStatus: "none" }]) {
    state(pinned, PINNED);
    gone(pinned);
    state(pinned, PINNED, unproven);
    state(pinned, PINNED, { occurrenceId: "occurrence-2", ...known });
    assert.equal(pinned.sizeFor(NODE, PANE, PHONE), PHONE);
  }
});

void test("an agent that comes back after it was gone has its state told again", async (context) => {
  const { admit, store, state } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  const told: string[] = [];
  pinned.onStateChange((nodeId, cairnAgentId) => told.push(pinned.state(nodeId, cairnAgentId)));
  state(pinned, PINNED);
  await Promise.resolve();
  gone(pinned);
  state(pinned, PINNED);
  await Promise.resolve();
  assert.deepEqual(told, ["kept", "kept"]);
});

void test("a closed pane takes its setting with it", async (context) => {
  const { admit, store, state } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  state(pinned, PINNED);
  gone(pinned, "pane-closed");
  assert.equal(pinned.sizeFor(NODE, PANE, PHONE), PHONE);
});

void test("a pane whose agent left keeps its size for one minute unless the same agent is named again", async (context) => {
  const { admit, store, state, elapse } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  const released: string[] = [];
  pinned.onPaneReleased((_nodeId, paneId) => released.push(paneId));
  const held = () => [released.length, pinned.sizeFor(NODE, PANE, PHONE)];
  state(pinned, PINNED);
  gone(pinned);
  state(pinned, PINNED, unproven);
  state(pinned, PINNED, { occurrenceId: "occurrence-2" });
  elapse();
  assert.deepEqual(held(), [0, PINNED], "the same ID ends the wait");
  state(pinned, PINNED);
  gone(pinned);
  state(pinned, PINNED, unproven);
  assert.equal(elapse(), PINNED_SIZE_DEPARTED_MS, "an unproven row does not lengthen the minute");
  assert.deepEqual(held(), [1, PHONE]);
  state(pinned, PINNED);
  assert.deepEqual(pinned.sizeFor(NODE, PANE, PHONE), PINNED, "the setting is still stored");
});

void test("an unread store starts the minute after a departure again", async (context) => {
  const { admit, store, state, elapse, timers } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  const released: string[] = [];
  pinned.onPaneReleased((_nodeId, paneId) => released.push(paneId));
  state(pinned, PINNED);
  gone(pinned);
  const first = timers.at(-1)!;
  state(pinned, PINNED, { ...unproven, cairnAgentIdStatus: "store-unreadable" });
  first.run();
  assert.deepEqual(released, [], "the first minute no longer counts");
  elapse();
  assert.deepEqual(released, [PANE]);
});

void test("a setting that could not be removed goes on being kept with the tries it had", async (context) => {
  const { admit, directory, store, state, elapse } = await world(context);
  admit();
  const pinned = store();
  pinned.set(NODE, "cairn-one", true);
  state(pinned, PHONE);
  const other = new DatabaseSync(join(directory, "pinned.sqlite"));
  other.exec("BEGIN EXCLUSIVE");
  assert.throws(() => pinned.set(NODE, "cairn-one", false));
  other.exec("ROLLBACK");
  other.close();
  assert.equal(elapse(), PINNED_SIZE_RETRY_MS[0]);
  assert.equal(elapse(), PINNED_SIZE_RETRY_MS[1]);
});
