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
import { directorPaneSizeDisposition, PinnedSizes } from "../src/resize/index.ts";
import { PINNED_SIZE_KEEP_MS, PINNED_SIZE_RETRY_MS } from "../src/resize/pinned.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";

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
  const store = (): PinnedSizes => {
    const pinned = new PinnedSizes({ path: join(directory, "pinned.sqlite"), authority, callDeadlineMs: 5_000, nowMs: () => nowMs,
      onDiagnostic: () => undefined,
      timer: (run, delayMs) => {
        const timer = { run, delayMs, cancelled: false };
        timers.push(timer);
        return () => { timer.cancelled = true; };
      } });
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
  return { directory, closers, admit, leases, sent, store, state, elapse, advance: (ms: number) => { nowMs += ms; } };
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

  advance(PINNED_SIZE_KEEP_MS + 1);
  assert.equal(store().state(NODE, "cairn-one"), "off");
});

void test("only the named director reads or changes the setting, and only of an agent with a confirmed ID", async (context) => {
  const { store, state, directory, closers } = await world(context);
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  closers.push(() => identities.close());
  const pinned = store();
  const forgotten: string[] = [];
  const listed = (name: string, status: string) => ({ nodeId: NODE, message: { paneId: PANE, occurrenceId: `occurrence-${name}`, agentKind: "claude",
    sessionId: `session-${name}`, cairnAgentId: `cairn-${name}`, cairnAgentIdStatus: status } as unknown as AgentStateMessage });
  const roster = [{ ...listed("maple", "bound"), message: { ...listed("maple", "bound").message, paneId: "pane-maple" } },
    listed("one", "bound"), { ...listed("new", "unproven"), message: { ...listed("new", "unproven").message, paneId: "pane-new" } }];
  const disposition = directorPaneSizeDisposition({ pinned, identities, forgetPane: (_nodeId, paneId) => { forgotten.push(paneId); },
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
  assert.equal(await send("pane-maple", "keep", "new"), "the agent has no confirmed Cairn ID");
  assert.equal(await send("pane-maple", "read", "one"), "off");
  assert.deepEqual(forgotten, []);
  assert.equal(await send("pane-maple", "keep", "one"), "setting");
  assert.deepEqual(forgotten, [PANE]);
  assert.equal(await send("pane-maple", "release", "one"), "off");
});

void test("a settings file that is broken or locked stops nothing and is reported as unavailable", async (context) => {
  const { store, state, directory, advance } = await world(context);
  const locked = store();
  locked.set(NODE, "cairn-one", true);
  const other = new DatabaseSync(join(directory, "pinned.sqlite"));
  other.exec("BEGIN EXCLUSIVE");
  advance(2 * 60 * 60_000);
  state(locked, PHONE);
  assert.deepEqual(locked.sizeFor(NODE, PANE, PHONE), PINNED);
  other.close();
  locked.close();

  await writeFile(join(directory, "pinned.sqlite"), "not a database ".repeat(100));
  const broken = store();
  assert.equal(broken.available, false);
  state(broken, PHONE);
  assert.equal(broken.sizeFor(NODE, PANE, PHONE), PHONE);
  assert.throws(() => broken.set(NODE, "cairn-one", true));
});
