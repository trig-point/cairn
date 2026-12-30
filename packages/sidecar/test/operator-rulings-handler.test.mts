import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { parseServerMessage, type OperatorRulingRequestMessage, type OperatorRulingResultMessage } from "@cairn/contract";
import { cardDigest, type OverrideEntry } from "@cairn/contract/operator-ruling";
import WebSocket from "ws";
import { ticketsUnavailable, type LookUpTicket } from "../src/linear-ticket-lookup.ts";
import { openOperatorRulings } from "../src/operator-rulings.ts";
import { createRulingWorkClosed, operatorRulingDisposition } from "../src/operator-rulings-handler.ts";
import { MessageRouter, type RouterDispositionTable } from "../src/router/router.ts";
import type { SidecarConnection } from "../src/sidecar.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { TEST_HANG_CEILING_MILLISECONDS as ceiling } from "./helpers.mts";

const at = "2026-12-12T12:00:00.000Z";
const later = "2026-12-12T12:01:00.000Z";
const until = "2026-12-13T12:00:00.000Z";
const confirmation = { words: "yes", at, session: "terminal" };
const list = { action: "list", includeEnded: true } as const;
const MESSAGE_ID = "5107de0a5286403ceab58c3f143e1296";
const source = { kind: "message", id: MESSAGE_ID, machine: "jetragon" } as const;
const both = { rawSource: source, confirmedSource: source };
type Operation = OperatorRulingRequestMessage["operation"];
type Result = OperatorRulingResultMessage["result"];
type Authority = Pick<SidecarConnection, "laneNodeId" | "laneAskOwner" | "laneCredentialCurrent" | "revoked">;

class TestSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;
  public bufferedAmount = 0;

  public send(data: string, callback?: (error?: Error) => void): void {
    this.emit("reply", parseServerMessage(JSON.parse(data)));
    callback?.();
  }

  public close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }

  public terminate(): void {
    this.close();
  }
}

function admitted(machine = "member-a", owner = "owner-a"): Authority {
  return { laneNodeId: machine, laneAskOwner: owner, laneCredentialCurrent: () => true, revoked: new AbortController().signal };
}

type FixtureOptions = Readonly<{
  host?: boolean;
  openStore?: typeof openOperatorRulings;
  workClosed?: Parameters<typeof operatorRulingDisposition>[4];
  messageText?: string | null;
}>;

function fixture(context: TestContext, options: FixtureOptions = {}) {
  const { host = true, openStore = openOperatorRulings, workClosed, messageText = "yes, still holds, Keep it" } = options;
  const directory = mkdtempSync(join(tmpdir(), "cairn-ruling-requests-"));
  const statePath = join(directory, "fleet");
  let monotonicAt = at;
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const receipts = {
    database: () => undefined,
    identities: {
      keptWords: (asked: string) => asked === MESSAGE_ID && messageText !== null
        ? { text: messageText, source: "sent" as const, recordedAt: 0, sender: { kind: "operator", via: "web" } as const }
        : undefined,
    },
    onError: () => undefined,
  };
  const disposition = operatorRulingDisposition(statePath, host, receipts, openStore, workClosed);
  const router = new MessageRouter({ nodeIdDefault: "host", diagnostics: () => undefined,
    monotonicNow: () => Date.parse(monotonicAt) - performance.timeOrigin,
    dispositions: { "operator.ruling.request": disposition } as RouterDispositionTable });
  context.after(() => {
    router.close();
    disposition.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const connect = (authority: Authority = admitted(), version = 58) => {
    const socket = new TestSocket();
    router.onConnection({ socket: socket as unknown as WebSocket, ownerId: "connection-owner", version,
      peerCapabilities: [], ...authority });
    return async (operation: Operation) => {
      const reply = once(socket, "reply");
      socket.emit("message", Buffer.from(JSON.stringify({ type: "operator.ruling.request", requestId: "request", operation })), false);
      const [message] = await reply as [ReturnType<typeof parseServerMessage>];
      assert.ok("requestId" in message && message.requestId === "request");
      return message;
    };
  };
  return { connect, advance: () => { monotonicAt = later; context.mock.timers.setTime(Date.parse(later)); }, path: `${statePath}.operator-rulings` };
}

function ruling(id: string, kind: "standing" | "temporary" | "work-bound" = "standing", work?: string[]): OverrideEntry {
  const entry = {
    id, kind, rule: "Keep the report", raw: confirmation, setAt: at, setBy: "operator",
    ...(kind === "temporary" ? { until } : {}),
    ...(kind === "work-bound" ? { work: work ?? ["CAI-1"] } : {}),
  };
  return { ...entry, confirmed: { ...confirmation, card: cardDigest(entry) } };
}

function resultOf<TKind extends Result["kind"]>(reply: ReturnType<typeof parseServerMessage>, kind: TKind): Extract<Result, { kind: TKind }> {
  assert.ok(reply.type === "operator.ruling.result" && reply.result.kind === kind, JSON.stringify(reply));
  return reply.result as Extract<Result, { kind: TKind }>;
}

void test("admitted machines read and stamp ruling mutations across credential owners", { timeout: ceiling }, async context => {
  const { connect, advance, path } = fixture(context);
  const first = connect();
  const second = connect(admitted("member-b", "owner-b"));
  const standing = ruling("standing");
  const temporary = ruling("temporary", "temporary");
  const scoped = ruling("scoped");
  const created = resultOf(await first({ action: "add", entry: standing, ...both }), "entry");
  assert.deepEqual(created.origin, { machine: "member-a", receivedAt: at });
  assert.equal(resultOf(await first({ action: "add", entry: temporary, ...both }), "entry").changed, true);
  assert.equal(resultOf(await first({ action: "add", entry: scoped, ...both }), "entry").changed, true);
  const before = resultOf(await second(list), "list");
  assert.equal(before.revision, 3);
  assert.equal(before.entries.length, 3);
  advance();
  const rescopedCard = cardDigest({ ...scoped, scope: ["crew-a"] });
  for (const operation of [
    { action: "clear", id: temporary.id, setAt: at, clearedAt: later, words: "yes", source },
    { action: "retire", id: standing.id, retired: { ...confirmation, at: later }, source },
    { action: "scope", id: scoped.id, scope: ["crew-a"], confirmed: { ...confirmation, at: later, card: rescopedCard }, source },
  ] satisfies Operation[]) {
    const updated = resultOf(await second(operation), "entry");
    assert.equal(updated.changed, true);
    assert.deepEqual(updated.origin, { machine: "member-b", receivedAt: later });
  }
  const after = resultOf(await first(list), "list");
  assert.equal(after.storeId, before.storeId);
  assert.equal(after.revision, 6);
  assert.deepEqual(after.entries.map(({ origin }) => origin), Array.from({ length: 3 }, () => ({ machine: "member-b", receivedAt: later })));
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(database.prepare("SELECT DISTINCT owner FROM rulings").all().map(row => row.owner), ["owner-b"]);
  } finally {
    database.close();
  }
  context.mock.timers.setTime(Date.parse(until));
  const resumed = { ...ruling("after-resume"), setAt: until };
  const added = resultOf(await second({ action: "add", entry: resumed, ...both }), "entry");
  assert.deepEqual(added.origin, { machine: "member-b", receivedAt: until });
});

void test("a ruling keeps the clicked option apart from the typed words through the wire and the store", { timeout: ceiling }, async context => {
  const { connect } = fixture(context);
  const send = connect();
  const answered = (id: string, answer: { words?: string; option?: string }): OverrideEntry => {
    const entry: OverrideEntry = { ...ruling(id), raw: { ...answer, at, session: "terminal" } };
    return { ...entry, confirmed: { ...confirmation, card: cardDigest(entry) } };
  };
  const entries = [answered("both", { words: "still holds", option: "Keep it (Recommended)" }), answered("option-only", { option: "Keep it" }), ruling("typed")];
  for (const entry of entries) assert.equal(resultOf(await send({ action: "add", entry, ...both }), "entry").changed, true);
  assert.deepEqual(resultOf(await send(list), "list").entries.map(({ entry }) => entry), entries);
});

void test("host ruling requests require a current lane credential and valid paging", { timeout: ceiling }, async context => {
  const { connect, path } = fixture(context);
  for (const authority of [{}, { ...admitted(), laneCredentialCurrent: () => false }]) {
    const send = connect(authority);
    for (const operation of [list, { action: "add", entry: ruling("refused"), ...both }] satisfies Operation[]) {
      assert.equal(resultOf(await send(operation), "error").code, "unauthenticated");
    }
  }
  for (const [send, operation, code] of [
    [connect(), { ...list, cursor: { storeId: "invalid", revision: 0, offset: 0 } }, "validation-failed"],
  ] as const) {
    const reply = await send(operation);
    assert.ok(reply.type === "error" && reply.code === code, JSON.stringify(reply));
  }
  assert.equal(existsSync(path), false);
});

void test("non-host rulings requests return not-host without opening a store", { timeout: ceiling }, async context => {
  const { connect, path } = fixture(context, { host: false });
  assert.equal(resultOf(await connect()(list), "error").code, "not-host");
  assert.equal(existsSync(path), false);
});

void test("ruling conflict details remove control characters from copied ids", { timeout: ceiling }, async context => {
  const { connect } = fixture(context, {
    openStore: statePath => ({
      ...openOperatorRulings(statePath),
      mutate: () => ({ kind: "error", code: "conflict", detail: "Import conflicts (1): bad\u001b[31m" }),
    }),
  });
  assert.deepEqual(resultOf(await connect()({ action: "import", entries: [ruling("fixture")] }), "error"),
    { kind: "error", code: "conflict", detail: "Import conflicts (1): bad[31m" });
});

void test("ruling writes report SQLite contention as busy and leave the store usable", { timeout: ceiling }, async context => {
  const { connect, path } = fixture(context);
  const send = connect();
  assert.equal(resultOf(await send(list), "list").revision, 0);
  const writer = new DatabaseSync(path);
  const operation = { action: "add", entry: ruling("contended"), ...both } as const;
  try {
    writer.exec("BEGIN IMMEDIATE");
    assert.deepEqual(resultOf(await send(operation), "error"),
      { kind: "error", code: "busy", detail: "Rulings store busy. Retry." });
  } finally {
    writer.close();
  }
  assert.equal(resultOf(await send(operation), "entry").revision, 1);
});

void test("other SQLite failures return an internal error without closing the lane", { timeout: ceiling }, async context => {
  const { connect, path } = fixture(context);
  const send = connect();
  assert.equal(resultOf(await send(list), "list").revision, 0);
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TRIGGER reject_ruling BEFORE INSERT ON rulings BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END");
    const reply = await send({ action: "add", entry: ruling("refused"), ...both });
    assert.ok(reply.type === "error" && reply.code === "internal", JSON.stringify(reply));
    assert.equal(resultOf(await send(list), "list").revision, 0);
  } finally {
    database.close();
  }
});

void test("a result sent with a ruling request is refused and nothing is written", { timeout: ceiling }, async context => {
  const { connect, path } = fixture(context, { messageText: null });
  const send = connect();
  const add = { action: "add", entry: ruling("claimed") } as const;
  for (const claimed of [
    { ...add, receipts: { raw: { result: "found" } } },
    { ...add, rawSource: { ...source, result: "found" } },
  ]) {
    const reply = await send(claimed);
    assert.ok(reply.type === "error" && reply.code === "validation-failed", JSON.stringify(reply));
  }
  assert.equal(existsSync(path), false);
  // This host knows no message with that ID, so the add is refused and nothing is written.
  const refused = resultOf(await send({ ...add, ...both }), "error");
  assert.equal(refused.code, "invalid");
  assert.match(refused.detail ?? "", /^The words behind the rule:/u);
  assert.deepEqual(resultOf(await send(list), "list").entries, []);
});

function seedTrackedProject(
  store: TrackedWorkStore,
  slugId: string,
  members: Array<{ id: string; identifier: string; category: "started" | "completed" | "canceled" }>,
): void {
  const projectRef = { connectionId: "linear-main", externalId: slugId };
  const registered = store.register({ projectRef, words: slugId, tier: "tier-1", doneCheck: { kind: "merged-prs" } });
  if (registered.kind !== "registered") assert.fail(`unexpected register result: ${registered.kind}`);
  const projectTicket = store.beginRefresh(projectRef, { role: "project" }, at, registered.itemId);
  if (projectTicket.kind !== "begun") assert.fail(`unexpected project refresh: ${projectTicket.kind}`);
  store.commitRefresh(projectTicket.ticket, {
    outcome: "read", readAt: at, sourceChangedAt: at,
    snapshot: { name: slugId, url: `https://localhost/project/${slugId}` },
  });
  const membershipTicket = store.beginRefresh(projectRef, { role: "membership" }, at, registered.itemId);
  if (membershipTicket.kind !== "begun") assert.fail(`unexpected membership refresh: ${membershipTicket.kind}`);
  store.commitRefresh(membershipTicket.ticket, {
    outcome: "read", readAt: at, sourceChangedAt: at,
    snapshot: {
      members: members.map(({ id, identifier, category }) => ({
        issueRef: { connectionId: "linear-main", externalId: id },
        presence: "present" as const,
        identifier,
        title: identifier,
        url: `https://localhost/issue/${identifier}`,
        teamId: "team-1",
        workflowStateId: `state-${category}`,
        workflowStateName: category,
        category,
        priorityRank: null,
        transitions: [],
        blockedBy: [],
        sourceChangedAt: at,
        completedAt: category === "completed" ? at : null,
      })),
    },
  });
}

void test("handler work-closed check clears a work-bound ruling only when Linear or tracked work read every item as closed", { timeout: ceiling }, async context => {
  const trackedDirectory = mkdtempSync(join(tmpdir(), "cairn-ruling-tracked-"));
  const opened = TrackedWorkStore.open(join(trackedDirectory, "tracked-work"));
  if (opened.kind !== "opened") assert.fail(`unexpected tracked store open: ${opened.kind}`);
  const tracked = opened.store;
  context.after(() => {
    tracked.close();
    rmSync(trackedDirectory, { recursive: true, force: true });
  });
  seedTrackedProject(tracked, "done-proj", [{ id: "issue-20", identifier: "CAI-20", category: "completed" }]);
  seedTrackedProject(tracked, "open-proj", [{ id: "issue-21", identifier: "CAI-21", category: "started" }]);

  let ticketCategory: "started" | "completed" = "started";
  const lookUpTicket: LookUpTicket = key => key === "CAI-10"
    ? Promise.resolve(() => ({
      outcome: "read", readAt: at,
      ticket: { key, title: "Ticket 10", status: { name: ticketCategory, category: ticketCategory }, project: null, updatedAt: at },
    }))
    : ticketsUnavailable(key);
  const workClosed = createRulingWorkClosed({
    lookUpTicket,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });

  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  for (const [id, work] of [
    ["ticket-live", ["CAI-10"]],
    ["ticket-stored", ["CAI-20"]],
    ["ticket-unread", ["CAI-99"]],
    ["proj-done", ["done-proj"]],
    ["proj-open", ["open-proj"]],
  ] as const) {
    assert.equal(resultOf(await send({ action: "add", entry: ruling(id, "work-bound", [...work]), ...both }), "entry").changed, true);
  }
  advance();

  // Open live ticket, unread ticket, and open tracked project are refused without a receipt.
  for (const id of ["ticket-live", "ticket-unread", "proj-open"]) {
    const refused = resultOf(await send({ action: "clear", id, setAt: at, clearedAt: later, clearedReason: "claimed done" }), "error");
    assert.equal(refused.code, "invalid", id);
    assert.match(refused.detail ?? "", /--message <id>.*--ask <id>/u, id);
  }

  // Once the host reads CAI-10 as completed, clearing without a receipt succeeds.
  ticketCategory = "completed";
  for (const id of ["ticket-live", "ticket-stored", "proj-done"]) {
    const cleared = resultOf(await send({ action: "clear", id, setAt: at, clearedAt: later, clearedReason: "closed" }), "entry");
    assert.equal(cleared.changed, true, id);
  }
});
