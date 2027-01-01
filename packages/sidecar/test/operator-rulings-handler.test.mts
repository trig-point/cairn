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

type SeedMember = Readonly<{
  id: string;
  identifier: string;
  category: "started" | "completed" | "canceled";
  statusName?: string;
  pr?: Readonly<{ id: string; state: "open" | "merged" }>;
}>;

function commitMemberDelivery(
  store: TrackedWorkStore,
  member: SeedMember,
  issueRef: Readonly<{ connectionId: string; externalId: string }>,
  completion: Readonly<{ sourceChangedAt: string; sequence: number; startedAt: string }>,
  readAt: string,
): void {
  const linksTicket = store.beginRefresh(issueRef, { role: "links", completion }, readAt);
  if (linksTicket.kind !== "begun") assert.fail(`unexpected links refresh: ${linksTicket.kind}`);
  const prRef = member.pr === undefined ? undefined : { connectionId: "github-main", externalId: member.pr.id };
  store.commitRefresh(linksTicket.ticket, {
    outcome: "read", readAt, sourceChangedAt: readAt,
    snapshot: { links: prRef === undefined ? [] : [{ prRef }] },
  });
  if (member.pr === undefined || prRef === undefined) return;
  const linkRow = store.listObservations("links", issueRef)[0]?.confirmed;
  const linkGeneration = linkRow?.outcome === "read" ? linkRow.snapshot.links[0]?.linkGeneration : undefined;
  if (linkGeneration === undefined) assert.fail("expected link generation");
  commitPullRequestMerge(store, prRef, issueRef, completion, linkGeneration, member.pr.state, readAt);
}

function commitMembership(store: TrackedWorkStore, slugId: string, itemId: string, members: readonly SeedMember[], readAt = at): void {
  const projectRef = { connectionId: "linear-main", externalId: slugId };
  const membershipTicket = store.beginRefresh(projectRef, { role: "membership" }, readAt, itemId);
  if (membershipTicket.kind !== "begun") assert.fail(`unexpected membership refresh: ${membershipTicket.kind}`);
  store.commitRefresh(membershipTicket.ticket, {
    outcome: "read", readAt, sourceChangedAt: readAt,
    snapshot: {
      members: members.map(({ id, identifier, category, statusName }) => ({
        issueRef: { connectionId: "linear-main", externalId: id },
        presence: "present" as const,
        identifier,
        title: identifier,
        url: `https://localhost/issue/${identifier}`,
        teamId: "team-1",
        workflowStateId: `state-${category}`,
        workflowStateName: statusName ?? category,
        category,
        priorityRank: null,
        transitions: [],
        blockedBy: [],
        sourceChangedAt: readAt,
        completedAt: category === "completed" ? readAt : null,
      })),
    },
  });
  const stored = store.listObservations("membership", projectRef)[0]?.confirmed;
  if (stored?.outcome !== "read") assert.fail("expected stored membership");
  for (const member of members) {
    if (member.category !== "completed") continue;
    const found = stored.snapshot.members.find(entry => entry.presence === "present" && entry.issueRef.externalId === member.id);
    if (found?.presence !== "present" || found.completion === null) assert.fail("expected completion observation");
    commitMemberDelivery(store, member, found.issueRef, found.completion, readAt);
  }
}

function commitPullRequestMerge(
  store: TrackedWorkStore,
  prRef: Readonly<{ connectionId: string; externalId: string }>,
  memberRef: Readonly<{ connectionId: string; externalId: string }>,
  completion: Readonly<{ sourceChangedAt: string; sequence: number; startedAt: string }>,
  linkGeneration: number,
  state: "open" | "merged",
  readAt = at,
): void {
  const mergeTicket = store.beginRefresh(prRef, { role: "merge", memberRef, completion, linkGeneration }, readAt);
  if (mergeTicket.kind !== "begun") assert.fail(`unexpected merge refresh: ${mergeTicket.kind}`);
  const repositoryRef = { connectionId: "github-main", externalId: prRef.externalId.split("#")[0]! };
  store.commitRefresh(mergeTicket.ticket, {
    outcome: "read", readAt, sourceChangedAt: readAt,
    snapshot: state === "merged"
      ? { repositoryRef, state: "merged", deliveredRevision: "a".repeat(40) }
      : { repositoryRef, state: "open" },
  });
}

function seedTrackedProject(
  store: TrackedWorkStore,
  slugId: string,
  members: readonly SeedMember[],
  url = `https://localhost/project/${slugId}`,
): string {
  const projectRef = { connectionId: "linear-main", externalId: slugId };
  const registered = store.register({ projectRef, words: slugId, tier: "tier-1", doneCheck: { kind: "merged-prs" } });
  if (registered.kind !== "registered") assert.fail(`unexpected register result: ${registered.kind}`);
  const projectTicket = store.beginRefresh(projectRef, { role: "project" }, at, registered.itemId);
  if (projectTicket.kind !== "begun") assert.fail(`unexpected project refresh: ${projectTicket.kind}`);
  store.commitRefresh(projectTicket.ticket, {
    outcome: "read", readAt: at, sourceChangedAt: at,
    snapshot: { name: slugId, url },
  });
  commitMembership(store, slugId, registered.itemId, members);
  return registered.itemId;
}

function openTracked(context: TestContext): TrackedWorkStore {
  const trackedDirectory = mkdtempSync(join(tmpdir(), "cairn-ruling-tracked-"));
  const opened = TrackedWorkStore.open(join(trackedDirectory, "tracked-work"));
  if (opened.kind !== "opened") assert.fail(`unexpected tracked store open: ${opened.kind}`);
  const tracked = opened.store;
  context.after(() => {
    tracked.close();
    rmSync(trackedDirectory, { recursive: true, force: true });
  });
  return tracked;
}

void test("handler work-closed check clears a work-bound ruling only when Linear or tracked work read every item as closed", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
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
    ["ticket-lower", ["cai-20"]],
    ["ticket-mixed", ["CAI-10", "CAI-21"]],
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

  // Once the host reads CAI-10 as completed, single closed items succeed while [closed, open] still fails.
  ticketCategory = "completed";
  assert.equal(resultOf(await send({ action: "clear", id: "ticket-mixed", setAt: at, clearedAt: later, clearedReason: "claimed done" }), "error").code, "invalid");
  for (const id of ["ticket-live", "ticket-stored", "ticket-lower", "proj-done"]) {
    const cleared = resultOf(await send({ action: "clear", id, setAt: at, clearedAt: later, clearedReason: "closed" }), "entry");
    assert.equal(cleared.changed, true, id);
  }
});

void test("a rollout wait keeps rulings open for the project and for stored, outside and live tickets", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  const slug = "sample-project";
  const connectionId = "linear-main";
  const waiting = "Queued for rollout";
  const itemId = seedTrackedProject(tracked, slug, [{ id: "stored", identifier: "TEST-1", category: "completed", statusName: waiting }]);
  const projectRef = { connectionId, externalId: slug };
  const workflow = tracked.beginRefresh(projectRef, { role: "workflow", repository: "sample/project" }, at, itemId);
  assert.equal(workflow.kind, "begun");
  assert.equal(tracked.commitRefresh(workflow.ticket, { outcome: "read", readAt: at, sourceChangedAt: null,
    snapshot: { version: 1, postMerge: { onMerge: waiting, onDeploy: "Shipped" } } }).kind, "accepted");
  tracked.saveOutsideTickets(connectionId, new Map([["TEST-2", { failure: null, answer: { readAt: at,
    ticket: { issueId: "outside", key: "TEST-2", category: "completed", statusName: waiting,
      url: "https://localhost/issue/TEST-2", projectUrl: "https://localhost/project/sample-project" } } }]]));
  const lookup: LookUpTicket = (key) => key === "TEST-3" ? Promise.resolve((onProject) => {
    onProject?.({ id: slug, slugId: slug, link: {} }, connectionId);
    return { outcome: "read", readAt: later, ticket: { key, title: key, status: { category: "completed", name: waiting }, project: slug, updatedAt: later } };
  }) : ticketsUnavailable(key);
  const check = createRulingWorkClosed({ lookUpTicket: lookup, trackedStore: () => tracked, connections: () => [{ connectionId }], onError: assert.fail });
  const closed = await Promise.all([slug, "TEST-1", "TEST-2", "TEST-3"].map(async (key) => (await check([key]))()));
  assert.deepEqual(closed, [false, false, false, false]);
});

void test("abandoned tracked project refuses receiptless clear", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  const itemId = seedTrackedProject(tracked, "abandoned-proj", [{ id: "issue-1", identifier: "CAI-1", category: "completed" }]);
  const abandoned = tracked.updateInputs(itemId, 1, { abandoned: true });
  if (abandoned.kind !== "updated") assert.fail(`unexpected update result: ${abandoned.kind}`);
  const workClosed = createRulingWorkClosed({
    lookUpTicket: ticketsUnavailable,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  assert.equal(resultOf(await send({ action: "add", entry: ruling("abandoned", "work-bound", ["abandoned-proj"]), ...both }), "entry").changed, true);
  advance();
  assert.equal(resultOf(await send({ action: "clear", id: "abandoned", setAt: at, clearedAt: later }), "error").code, "invalid");
});

void test("failed Linear lookup and newer failed stored observations refuse receiptless clear", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  const itemId = seedTrackedProject(tracked, "stored-proj", [{ id: "issue-20", identifier: "CAI-20", category: "completed" }]);
  tracked.saveOutsideTickets("linear-main", new Map([[
    "CAI-30",
    {
      answer: { readAt: at, ticket: { issueId: "outside-30", key: "CAI-30", url: "https://localhost/issue/CAI-30", statusName: "Done", category: "completed" } },
      failure: null,
    },
  ]]));

  let mode: "throw" | "quota" | "failed" | "unavailable" = "throw";
  const lookUpTicket: LookUpTicket = key => {
    if (mode === "throw") return Promise.reject(new Error("linear crashed"));
    if (mode === "unavailable") return ticketsUnavailable(key);
    return Promise.resolve(() => ({ outcome: "refused", reason: mode }));
  };
  const workClosed = createRulingWorkClosed({
    lookUpTicket,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  for (const [id, work] of [["stored-member", ["CAI-20"]], ["outside-ticket", ["CAI-30"]]] as const) {
    assert.equal(resultOf(await send({ action: "add", entry: ruling(id, "work-bound", [...work]), ...both }), "entry").changed, true);
  }
  advance();

  // Throwing, quota, and failed Linear lookups never fall back to closed stored ticket data.
  for (const refusalMode of ["throw", "quota", "failed"] as const) {
    mode = refusalMode;
    assert.equal(resultOf(await send({ action: "clear", id: "stored-member", setAt: at, clearedAt: later }), "error").code, "invalid", refusalMode);
  }

  // Newer failed membership attempt after an older closed read refuses clear even when live lookup is unavailable.
  mode = "unavailable";
  const failedMembership = tracked.beginRefresh({ connectionId: "linear-main", externalId: "stored-proj" }, { role: "membership" }, later, itemId);
  if (failedMembership.kind !== "begun") assert.fail("expected membership refresh");
  tracked.commitRefresh(failedMembership.ticket, { outcome: "failed", failure: "timeout", readAt: later });
  assert.equal(resultOf(await send({ action: "clear", id: "stored-member", setAt: at, clearedAt: later }), "error").code, "invalid");

  // Newer failed outside-ticket attempt after an older closed answer refuses clear; once cleared of failure it succeeds.
  tracked.saveOutsideTickets("linear-main", new Map([[
    "CAI-30",
    {
      answer: { readAt: at, ticket: { issueId: "outside-30", key: "CAI-30", url: "https://localhost/issue/CAI-30", statusName: "Done", category: "completed" } },
      failure: { at: later, reason: "rate-limit" },
    },
  ]]));
  assert.equal(resultOf(await send({ action: "clear", id: "outside-ticket", setAt: at, clearedAt: later }), "error").code, "invalid");
  tracked.saveOutsideTickets("linear-main", new Map([[
    "CAI-30",
    {
      answer: { readAt: later, ticket: { issueId: "outside-30", key: "CAI-30", url: "https://localhost/issue/CAI-30", statusName: "Done", category: "completed" } },
      failure: null,
    },
  ]]));
  assert.equal(resultOf(await send({ action: "clear", id: "outside-ticket", setAt: at, clearedAt: later }), "entry").changed, true);
});

void test("tracked project with open linked PR refuses receiptless clear until the PR is merged", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  const itemId = seedTrackedProject(tracked, "pr-proj", [{
    id: "issue-40", identifier: "CAI-40", category: "completed", pr: { id: "org/repo#1", state: "open" },
  }]);
  const workClosed = createRulingWorkClosed({
    lookUpTicket: ticketsUnavailable,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  assert.equal(resultOf(await send({ action: "add", entry: ruling("pr-bound", "work-bound", ["pr-proj"]), ...both }), "entry").changed, true);
  advance();

  assert.equal(resultOf(await send({ action: "clear", id: "pr-bound", setAt: at, clearedAt: later }), "error").code, "invalid");
  commitMembership(tracked, "pr-proj", itemId, [{
    id: "issue-40", identifier: "CAI-40", category: "completed", pr: { id: "org/repo#1", state: "merged" },
  }], later);
  assert.equal(resultOf(await send({ action: "clear", id: "pr-bound", setAt: at, clearedAt: later }), "entry").changed, true);
});

void test("work-bound clear revalidates tracked-work state at commit time after an awaited Linear lookup", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  const itemId = seedTrackedProject(tracked, "race-proj", [{ id: "issue-50", identifier: "CAI-50", category: "completed" }]);
  let reopenDuringLookup = true;
  const lookUpTicket: LookUpTicket = async key => {
    if (key !== "CAI-10") return await ticketsUnavailable(key);
    await Promise.resolve();
    if (reopenDuringLookup) {
      commitMembership(tracked, "race-proj", itemId, [{ id: "issue-50", identifier: "CAI-50", category: "started" }], later);
    }
    return () => ({
      outcome: "read", readAt: later,
      ticket: { key, title: "Ticket 10", status: { name: "Done", category: "completed" }, project: null, updatedAt: later },
    });
  };
  const workClosed = createRulingWorkClosed({
    lookUpTicket,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  assert.equal(resultOf(await send({ action: "add", entry: ruling("race-bound", "work-bound", ["CAI-10", "race-proj"]), ...both }), "entry").changed, true);
  advance();

  assert.equal(resultOf(await send({ action: "clear", id: "race-bound", setAt: at, clearedAt: later }), "error").code, "invalid");
  reopenDuringLookup = false;
  commitMembership(tracked, "race-proj", itemId, [{ id: "issue-50", identifier: "CAI-50", category: "completed" }], later);
  assert.equal(resultOf(await send({ action: "clear", id: "race-bound", setAt: at, clearedAt: later }), "entry").changed, true);
});

void test("work-bound clear invokes lookUpTicket settlement thunk at commit time", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  let connectionDropped = false;
  const lookUpTicket: LookUpTicket = async key => {
    if (key === "CAI-10") {
      return () => connectionDropped
        ? { outcome: "refused", reason: "failed" }
        : {
          outcome: "read", readAt: later,
          ticket: { key, title: "Ticket 10", status: { name: "Done", category: "completed" }, project: null, updatedAt: later },
        };
    }
    await Promise.resolve();
    connectionDropped = true;
    return () => ({
      outcome: "read", readAt: later,
      ticket: { key, title: "Ticket 11", status: { name: "Done", category: "completed" }, project: null, updatedAt: later },
    });
  };
  const workClosed = createRulingWorkClosed({
    lookUpTicket,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  assert.equal(resultOf(await send({ action: "add", entry: ruling("settle-bound", "work-bound", ["CAI-10", "CAI-11"]), ...both }), "entry").changed, true);
  advance();
  assert.equal(resultOf(await send({ action: "clear", id: "settle-bound", setAt: at, clearedAt: later }), "error").code, "invalid");
});

void test("newer tracked-work reopen vetoes a cached closed Linear lookup", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  const itemId = seedTrackedProject(tracked, "veto-proj", [{ id: "issue-60", identifier: "CAI-60", category: "completed" }]);
  commitMembership(tracked, "veto-proj", itemId, [{ id: "issue-60", identifier: "CAI-60", category: "started" }], later);
  const lookUpTicket: LookUpTicket = key => Promise.resolve(() => ({
    outcome: "read", readAt: at,
    ticket: { key, title: "Ticket 60", status: { name: "Done", category: "completed" }, project: null, updatedAt: at },
  }));
  const workClosed = createRulingWorkClosed({
    lookUpTicket,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  assert.equal(resultOf(await send({ action: "add", entry: ruling("veto-bound", "work-bound", ["CAI-60"]), ...both }), "entry").changed, true);
  advance();

  assert.equal(resultOf(await send({ action: "clear", id: "veto-bound", setAt: at, clearedAt: later }), "error").code, "invalid");
  commitMembership(tracked, "veto-proj", itemId, [{ id: "issue-60", identifier: "CAI-60", category: "completed" }], later);
  assert.equal(resultOf(await send({ action: "clear", id: "veto-bound", setAt: at, clearedAt: later }), "entry").changed, true);
});

void test("raw outside-ticket failure refuses receiptless clear even when an aliased entry is closed", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  tracked.saveOutsideTickets("linear-main", new Map([
    ["OLD-31", {
      answer: { readAt: at, ticket: { issueId: "issue-31", key: "NEW-31", url: "https://localhost/issue/NEW-31", statusName: "Done", category: "completed" } },
      failure: { at: later, reason: "timeout" },
    }],
    ["NEW-31", {
      answer: { readAt: later, ticket: { issueId: "issue-31", key: "NEW-31", url: "https://localhost/issue/NEW-31", statusName: "Done", category: "completed" } },
      failure: null,
    }],
  ]));
  assert.equal(tracked.outsideTickets("linear-main").get("OLD-31")?.failure, null);
  const workClosed = createRulingWorkClosed({
    lookUpTicket: ticketsUnavailable,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  assert.equal(resultOf(await send({ action: "add", entry: ruling("alias-bound", "work-bound", ["OLD-31"]), ...both }), "entry").changed, true);
  advance();
  assert.equal(resultOf(await send({ action: "clear", id: "alias-bound", setAt: at, clearedAt: later }), "error").code, "invalid");
});

void test("tracked project URL matching checks only the slug after /project/", { timeout: ceiling }, async context => {
  const tracked = openTracked(context);
  seedTrackedProject(tracked, "proj-uuid-1", [{ id: "issue-70", identifier: "CAI-70", category: "completed" }], "https://localhost/team/project/real-slug/overview");
  seedTrackedProject(tracked, "proj-uuid-2", [{ id: "issue-71", identifier: "CAI-71", category: "completed" }], "https://localhost/other/fake-slug");
  const workClosed = createRulingWorkClosed({
    lookUpTicket: ticketsUnavailable,
    trackedStore: () => tracked,
    connections: () => [{ connectionId: "linear-main" }],
    onError: () => undefined,
  });
  const { connect, advance } = fixture(context, { workClosed });
  const send = connect();
  for (const [id, work] of [["url-tail", ["overview"]], ["url-no-project", ["fake-slug"]], ["url-real", ["real-slug"]]] as const) {
    assert.equal(resultOf(await send({ action: "add", entry: ruling(id, "work-bound", [...work]), ...both }), "entry").changed, true);
  }
  advance();
  assert.equal(resultOf(await send({ action: "clear", id: "url-tail", setAt: at, clearedAt: later }), "error").code, "invalid");
  assert.equal(resultOf(await send({ action: "clear", id: "url-no-project", setAt: at, clearedAt: later }), "error").code, "invalid");
  assert.equal(resultOf(await send({ action: "clear", id: "url-real", setAt: at, clearedAt: later }), "entry").changed, true);
});
