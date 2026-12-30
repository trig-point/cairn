import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { operatorRulingResultSchema, type OperatorRulingResultMessage } from "@cairn/contract";
import { cardDigest, type OverrideEntry } from "@cairn/contract/operator-ruling";
import type { openOperatorRulings } from "../src/operator-rulings.ts";

type WorkClosed = Parameters<typeof openOperatorRulings>[2];

const now = "2026-12-12T12:00:00.000Z";
const later = "2026-12-12T12:01:00.000Z";
const until = "2026-12-13T12:00:00.000Z";
const creator = { machine: "m1", owner: "alice", receivedAt: now };
const closer = { machine: "node-b", owner: "bob", receivedAt: later };

const MESSAGE = "5107de0a5286403ceab58c3f143e1296";
// Built at run time, so no key stands in the file.
const KEY = ["ghp", "a".repeat(36)].join("_");
const source = { kind: "message", id: MESSAGE, machine: "jetragon" } as const;
const confirmationSource = { ...source, id: "25".repeat(16) };
const confirmationMessage = "I need more time";
const unchecked = { result: "not-checked" } as const;
const found = { result: "found", how: "said" } as const;
const both = { rawSource: source, confirmedSource: source };
const retired = (words: string) => ({ words, at: later, session: "session" });

function ruling(id: string, fields: Partial<OverrideEntry> = {}) {
  const entry: OverrideEntry = {
    id, kind: "standing", rule: "Keep the report", raw: { words: "keep it", at: now, session: "session" },
    setAt: now, setBy: "operator", ...fields,
  };
  return { ...entry, confirmed: { words: "yes", at: now, session: "session", card: cardDigest(entry) } };
}

function legacy(id: string, fields: Partial<OverrideEntry> = {}): OverrideEntry {
  const entry: OverrideEntry = ruling(id, {
    kind: "temporary", until, legacy: true, raw: { words: "é猫𐐷", at: now, session: null }, ...fields,
  });
  delete entry.confirmed;
  return entry;
}

function seedRow(path: string, entry: OverrideEntry, actor = creator, closed = false): void {
  const db = new DatabaseSync(path);
  try {
    const record = JSON.stringify(entry);
    db.prepare(`
      INSERT INTO rulings (id, set_at, expires_at, closed, original, record, machine, owner, received_at, receipts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(entry.id, entry.setAt, entry.until === undefined ? null : Date.parse(entry.until),
      Number(closed), record, record, actor.machine, actor.owner, actor.receivedAt);
  } finally {
    db.close();
  }
}

async function fixture(context: TestContext, workClosed?: WorkClosed) {
  const { openOperatorRulings } = await import("../src/operator-rulings.ts");
  const directory = mkdtempSync(join(tmpdir(), "operator-rulings-"));
  const stores: Array<ReturnType<typeof openOperatorRulings>> = [];
  context.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const statePath = join(directory, "state");
  const open = (closed: WorkClosed | undefined = workClosed) => {
    const store = openOperatorRulings(statePath, () => found, closed);
    stores.push(store);
    return store;
  };
  return { store: open(), open, path: statePath + ".operator-rulings" };
}

type Result = OperatorRulingResultMessage["result"];
type ListResult = Extract<Result, { kind: "list" }>;

function resultKind<TKind extends Result["kind"]>(result: Result, kind: TKind): Extract<Result, { kind: TKind }> {
  assert.equal(result.kind, kind, JSON.stringify(result));
  assert.equal(operatorRulingResultSchema.safeParse({ type: "operator.ruling.result", requestId: "req", result }).success, true);
  return result as Extract<Result, { kind: TKind }>;
}

void test("opens a private WAL store with stable identity and durable host provenance", async context => {
  const { store, open, path } = await fixture(context);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    const empty = resultKind(store.list(false, now), "list");
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.revision, 0);
    assert.equal(empty.nextOffset, null);
    const entry = ruling("durable");
    const added = resultKind(store.mutate({ action: "add", entry, ...both }, creator), "entry");
    assert.deepEqual(added.origin, { machine: creator.machine, receivedAt: now });
    assert.equal(added.revision, 1);
    const reopened = resultKind(open().list(true, later), "list");
    assert.equal(reopened.storeId, empty.storeId);
    assert.deepEqual(reopened.entries, [{ entry, origin: added.origin,
      receipts: { raw: found, confirmed: found, earlier: [] } }]);
    assert.equal(db.prepare("SELECT owner FROM rulings").get()?.owner, "alice");
  } finally {
    db.close();
  }
});

void test("takes an immediate write lock and rolls back a failed revision write", async context => {
  const { store, path } = await fixture(context);
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TRIGGER reject_revision BEFORE UPDATE ON ruling_store BEGIN SELECT RAISE(ABORT, 'revision blocked'); END;");
    assert.throws(() => store.mutate({ action: "add", entry: ruling("rollback"), ...both }, creator), /revision blocked/u);
    assert.deepEqual(resultKind(store.list(true, now), "list").entries, []);
    db.exec("DROP TRIGGER reject_revision");
    db.exec("BEGIN IMMEDIATE");
    try {
      assert.throws(() => store.mutate({ action: "import", entries: [] }, creator), /locked/u);
    } finally {
      db.exec("ROLLBACK");
    }
    assert.equal(resultKind(store.mutate({ action: "add", entry: ruling("rollback"), ...both }, creator), "entry").revision, 1);
  } finally {
    db.close();
  }
});

void test("validates add and accepts only an exact v2 card", async context => {
  const { store } = await fixture(context);
  const entry = ruling("card");
  const v1 = createHash("sha256").update(JSON.stringify([
    "ruling-card-v1", entry.id, entry.kind, entry.rule, null, null, null,
    entry.raw.words, entry.raw.at, entry.raw.session,
  ])).digest("hex").slice(0, 16);
  const old = { ...entry, confirmed: { ...entry.confirmed, card: v1 } };
  for (const candidate of [old, { ...entry, rule: "Different rule" }]) {
    assert.equal(resultKind(store.mutate({ action: "add", entry: candidate, ...both }, creator), "error").code, "digest-mismatch");
  }
  for (const candidate of [{ ...entry, id: "" }, { ...entry, clearedAt: now }, legacy("legacy")]) {
    assert.equal(resultKind(store.mutate({ action: "add", entry: candidate, ...both }, creator), "error").code, "invalid");
  }
  assert.equal(resultKind(store.mutate({ action: "import", entries: [{ ...old, retired: retired("done") }] }, creator), "import").imported, 1);
});

void test("checks client skew and the host horizon while retaining client setAt", async context => {
  const { store } = await fixture(context);
  const recent = ruling("recent", { setAt: "2026-12-12T11:55:00.000Z" });
  assert.equal(resultKind(store.mutate({ action: "add", entry: recent, ...both }, creator), "entry").entry.setAt, recent.setAt);
  for (const setAt of ["2026-12-12T11:54:59.999Z", "2026-12-12T12:05:00.001Z"]) {
    assert.equal(resultKind(store.mutate({ action: "add", entry: ruling("skew", { setAt }), ...both }, creator), "error").code, "clock-skew");
  }
  const future = ruling("horizon", {
    kind: "temporary", setAt: later, until: "2026-12-26T12:00:00.001Z",
  });
  assert.equal(resultKind(store.mutate({ action: "add", entry: future, ...both }, creator), "error").code, "invalid");
  assert.equal(resultKind(store.mutate({ action: "import", entries: [{ ...future, clearedAt: later }] }, creator), "import").imported, 1);
});

void test("replays an active add and refuses a conflicting active id", async context => {
  const { store, open } = await fixture(context);
  const entry = ruling("one");
  const original = resultKind(store.mutate({ action: "add", entry, ...both }, creator), "entry");
  const replay = resultKind(open().mutate({ action: "add", entry: { ...entry, setAt: later } }, closer), "entry");
  assert.deepEqual(replay, { ...original, changed: false });
  assert.equal(resultKind(open().mutate({ action: "add", entry: ruling("one", { rule: "Another rule" }), ...both }, creator), "error").code, "conflict");
});

void test("uses expiry and tombstones to free ids without erasing history", async context => {
  const { store } = await fixture(context);
  const entry = ruling("reuse", { kind: "temporary", until: later });
  resultKind(store.mutate({ action: "add", entry, ...both }, creator), "entry");
  assert.deepEqual(resultKind(store.list(false, later), "list").entries, []);
  const replacement = ruling("reuse", { setAt: later, kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: replacement, ...both }, closer), "entry");
  assert.equal(resultKind(store.mutate({ action: "clear", id: entry.id, setAt: now, clearedAt: later, words: "done", source }, closer), "error").code, "not-found");
  assert.deepEqual(resultKind(store.list(false, later), "list").entries.map(record => record.entry), [replacement]);
  assert.deepEqual(resultKind(store.list(true, later), "list").entries.map(record => record.entry), [entry, replacement]);
});

void test("recovers temporary rulings after the host corrects a fast clock", async context => {
  const { store, open } = await fixture(context);
  const first = ruling("first", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: first, ...both }, creator), "entry");
  const fastTime = "2027-12-12T12:00:00.000Z";
  const standing = ruling("standing", { setAt: fastTime });
  resultKind(store.mutate({ action: "add", entry: standing, ...both }, { ...creator, receivedAt: fastTime }), "entry");
  const reopened = open();
  const corrected = resultKind(reopened.list(false, now), "list");
  const next = reopened.mutate({ action: "add", entry: ruling("second", { kind: "temporary", until }), ...both }, creator);
  assert.deepEqual({
    active: corrected.entries.map(record => record.entry.id), added: next.kind,
  }, { active: ["first", "standing"], added: "entry" });
});

void test("keeps one active generation after an expired id is reused and the clock steps back", async context => {
  const { store, open } = await fixture(context);
  const first = ruling("add", { kind: "temporary", until: later });
  resultKind(store.mutate({ action: "add", entry: first, ...both }, creator), "entry");
  const replacement = ruling("add", { setAt: later, kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: replacement, ...both }, closer), "entry");
  const reopened = open();
  const active = resultKind(reopened.list(false, now), "list");
  assert.deepEqual(active.entries.filter(record => record.entry.id === "add").map(record => record.entry), [replacement]);
  assert.equal(resultKind(reopened.mutate({ action: "clear", id: "add", setAt: now, clearedAt: now, words: "done", source }, creator), "error").code, "not-found");
  const history = resultKind(reopened.list(true, now), "list");
  assert.deepEqual(history.entries.filter(record => record.entry.id === "add").map(record => record.entry), [first, replacement]);
});

void test("replays retire and clear against the original generation after re-add", async context => {
  const { store } = await fixture(context);
  const standing = ruling("standing");
  const temporary = ruling("temporary", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: standing, ...both }, creator), "entry");
  resultKind(store.mutate({ action: "add", entry: temporary, ...both }, creator), "entry");
  const retire = { action: "retire" as const, id: standing.id, retired: { words: "end it", at: later, session: "closer" }, source };
  const clear = { action: "clear" as const, id: temporary.id, setAt: now, clearedAt: later, clearedReason: "done", words: "end it", source };
  const retiredEntry = resultKind(store.mutate(retire, closer), "entry");
  const clearedEntry = resultKind(store.mutate(clear, closer), "entry");
  const nextStanding = ruling(standing.id, { setAt: later });
  const nextTemporary = ruling(temporary.id, { setAt: later, kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: nextStanding, ...both }, closer), "entry");
  const { revision } = resultKind(store.mutate({ action: "add", entry: nextTemporary, ...both }, closer), "entry");
  assert.deepEqual(resultKind(store.mutate({ ...clear, source: undefined }, creator), "entry"), { ...clearedEntry, revision, changed: false });
  assert.deepEqual(resultKind(store.mutate({ ...retire, source: undefined }, creator), "entry"), { ...retiredEntry, revision, changed: false });
  const active = resultKind(store.list(false, later), "list");
  assert.deepEqual(active.entries.map(record => record.entry), [nextStanding, nextTemporary]);
});

void test("enforces clear and retire kinds and retains the first closer on replay", async context => {
  const { store, path } = await fixture(context);
  const standing = ruling("standing");
  const temporary = ruling("temporary", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: standing, ...both }, creator), "entry");
  resultKind(store.mutate({ action: "add", entry: temporary, ...both }, creator), "entry");
  const clear = { action: "clear" as const, id: temporary.id, setAt: now, clearedAt: later, clearedReason: "first", words: "end it", source };
  const retire = { action: "retire" as const, id: standing.id, retired: { words: "first", at: later, session: "closer" }, source };
  assert.equal(resultKind(store.mutate({ ...clear, id: standing.id }, closer), "error").code, "invalid");
  assert.equal(resultKind(store.mutate({ ...retire, id: temporary.id }, closer), "error").code, "invalid");
  const cleared = resultKind(store.mutate(clear, closer), "entry");
  const retiredEntry = resultKind(store.mutate(retire, closer), "entry");
  assert.deepEqual(cleared.entry, { ...temporary, clearedAt: later, clearedReason: "first" });
  assert.deepEqual(retiredEntry.entry, { ...standing, retired: retire.retired });
  assert.deepEqual(cleared.origin, { machine: closer.machine, receivedAt: later });
  for (const [operation, expected] of [
    [{ ...clear, clearedReason: "second", source: undefined }, cleared],
    [{ ...retire, retired: { ...retire.retired, words: "second" }, source: undefined }, retiredEntry],
  ] as const) {
    assert.deepEqual(resultKind(store.mutate(operation, { ...creator, receivedAt: later }), "entry"),
      { ...expected, changed: false, revision: retiredEntry.revision });
  }
  assert.deepEqual(resultKind(store.list(true, later), "list").entries.map(record => record.entry), [retiredEntry.entry, cleared.entry]);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT owner FROM rulings ORDER BY sequence").all().map(row => row.owner), ["bob", "bob"]);
  } finally {
    db.close();
  }
});

void test("updates legacy scope in place and keeps the original import replayable", async context => {
  const { store, path } = await fixture(context);
  const entry = legacy("legacy");
  seedRow(path, entry);
  resultKind(store.mutate({ action: "add", entry: ruling("confirmed"), ...both }, creator), "entry");
  const scope = { action: "scope" as const, id: entry.id, scope: ["crew"] };
  assert.equal(resultKind(store.mutate({ ...scope, id: "confirmed" }, closer), "error").code, "invalid");
  assert.equal(resultKind(store.mutate({ ...scope, scope: ["global", "crew"] }, closer), "error").code, "invalid");
  const updated = resultKind(store.mutate(scope, closer), "entry");
  assert.deepEqual(updated.entry, { ...entry, scope: ["crew"] });
  assert.deepEqual(updated.origin, { machine: closer.machine, receivedAt: later });
  assert.deepEqual(resultKind(store.mutate(scope, closer), "entry"), { ...updated, changed: false });
  const replay = resultKind(store.mutate({ action: "import", entries: [entry] }, closer), "import");
  assert.deepEqual([replay.imported, replay.unchanged, replay.revision], [0, 1, updated.revision]);
  assert.deepEqual(resultKind(store.list(true, later), "list").entries.map(record => record.entry.scope), [["crew"], undefined]);

  const accepted = ruling("confirmed");
  const confirm = (scopes: string[], words: string) => ({ words, at: later, session: "session", card: cardDigest({ ...accepted, scope: scopes }) });
  const change = { action: "scope" as const, id: accepted.id, scope: ["crew"], confirmed: confirm(["crew"], "first"), source };
  for (const [operation, code, detail] of [
    [{ ...change, confirmed: undefined }, "invalid", "Scope change needs a confirmation"],
    [{ ...change, confirmed: confirm(["other"], "first") }, "digest-mismatch", "Ruling card does not match"],
    [{ ...scope, confirmed: change.confirmed }, "invalid", "Legacy rulings take no confirmation"],
  ] as const) {
    const refused = resultKind(store.mutate(operation, closer), "error");
    assert.deepEqual([refused.code, refused.detail], [code, detail]);
  }
  const untouched = resultKind(store.list(true, later), "list");
  assert.equal(untouched.revision, updated.revision);
  assert.deepEqual(untouched.entries[1]?.entry, accepted);

  const first = resultKind(store.mutate(change, closer), "entry");
  const firstEarlier = { confirmed: accepted.confirmed };
  assert.deepEqual(first.entry, { ...accepted, scope: ["crew"], confirmed: change.confirmed, earlierScopes: [firstEarlier] });
  assert.deepEqual(resultKind(store.mutate({ ...change, source: undefined }, closer), "entry"), { ...first, changed: false });
  const again = resultKind(store.mutate({ ...change, confirmed: confirm(["crew"], "again") }, closer), "error");
  assert.deepEqual([again.code, again.detail], ["conflict", "Ruling already has this scope"]);
  const next = { ...change, scope: ["other"], confirmed: confirm(["other"], "second") };
  const second = resultKind(store.mutate(next, closer), "entry");
  assert.deepEqual(second.entry.earlierScopes, [firstEarlier, { scope: ["crew"], confirmed: change.confirmed }]);
  assert.equal(resultKind(store.mutate(change, closer), "error").detail, "Confirmation already used");
  const back = resultKind(store.mutate({ ...change, confirmed: confirm(["crew"], "back") }, closer), "entry");
  assert.deepEqual([back.entry.scope, back.entry.earlierScopes?.length], [["crew"], 3]);
  assert.deepEqual(resultKind(store.list(true, later), "list").entries[1]?.entry, back.entry);
  const { store: other } = await fixture(context);
  assert.equal(resultKind(other.mutate({ action: "import", entries: [{ ...back.entry, retired: retired("done") }] }, creator), "import").imported, 1);
});

void test("lists import conflicts and rolls back the entire conflicting batch", async context => {
  const { store } = await fixture(context);
  const first = legacy("first", { clearedAt: now });
  const second = legacy("second", { clearedAt: now });
  const initial = resultKind(store.mutate({ action: "import", entries: [first, second, first] }, creator), "import");
  assert.deepEqual([initial.imported, initial.unchanged, initial.revision], [2, 1, 1]);
  const conflict = resultKind(store.mutate({ action: "import", entries: [
    legacy("new", { clearedAt: now }), { ...first, rule: "different" }, { ...second, rule: "changed" },
  ] }, closer), "error");
  assert.equal(conflict.code, "conflict");
  assert.match(conflict.detail ?? "", /first.*second/u);
  const after = resultKind(store.list(true, later), "list");
  assert.equal(after.revision, initial.revision);
  assert.deepEqual(after.entries.map(record => record.entry), [first, second]);
});

void test("bounds UTF-8 entry bytes and caps active entries across writes", async context => {
  const { store } = await fixture(context);
  const oversized = ruling("large", { raw: { words: "猫".repeat(6000), at: now, session: "session" } });
  assert.equal(resultKind(store.mutate({ action: "add", entry: oversized, ...both }, creator), "error").code, "too-large");
  for (let index = 0; index < 256; index++) {
    resultKind(store.mutate({ action: "add", entry: ruling(`active-${index}`, { kind: "temporary", until: later }), ...both }, creator), "entry");
  }
  const next = ruling("next", { setAt: later });
  assert.equal(resultKind(store.mutate({ action: "add", entry: next, ...both }, creator), "error").code, "too-large");
  assert.equal(resultKind(store.mutate({ action: "add", entry: next, ...both }, closer), "entry").changed, true);
});

void test("imports cleared history when the clock step puts active entries over the cap", async context => {
  const { store } = await fixture(context);
  for (let index = 0; index < 256; index++) {
    resultKind(store.mutate({ action: "add", entry: ruling(`temporary-${index}`, { kind: "temporary", until: later }), ...both }, creator), "entry");
  }
  resultKind(store.mutate({ action: "add", entry: ruling("standing", { setAt: later }), ...both }, closer), "entry");
  assert.equal(resultKind(store.mutate({ action: "add", entry: ruling("overflow"), ...both }, creator), "error").code, "too-large");
  const cleared = legacy("history", { clearedAt: now });
  const imported = resultKind(store.mutate({ action: "import", entries: [cleared] }, creator), "import");
  assert.equal(imported.imported, 1);
});

void test("keeps an expired historical import ended beside an unclosed replacement", async context => {
  const { store } = await fixture(context);
  const older = legacy("shared", { until: later });
  const replacement = ruling(older.id, { setAt: later });
  resultKind(store.mutate({ action: "add", entry: replacement, ...both }, closer), "entry");
  assert.equal(resultKind(store.mutate({ action: "import", entries: [older] }, closer), "import").imported, 1);
  assert.deepEqual(resultKind(store.list(false, now), "list").entries.map(record => record.entry), [replacement]);
  assert.equal(resultKind(store.mutate({ action: "clear", id: older.id, setAt: now, clearedAt: now, words: "done", source }, creator), "error").code, "not-found");
});

void test("pages 300 multibyte entries in sequence across a reopen", async context => {
  const { store, open } = await fixture(context);
  const entries = Array.from({ length: 300 }, (_, index) => legacy(`ended-${index}`, {
    rule: "é猫𐐷".repeat(1600), clearedAt: now,
  }));
  const imported = resultKind(store.mutate({ action: "import", entries }, creator), "import");
  assert.equal(imported.imported, 300);
  const reopened = open();
  const read: OverrideEntry[] = [];
  let offset: number | null = null;
  do {
    const page: ListResult = resultKind(reopened.list(true, later, offset === null ? undefined : {
      storeId: imported.storeId, revision: imported.revision, offset,
    }), "list");
    read.push(...page.entries.map(record => record.entry));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(read.length, entries.length);
  assert.deepEqual(read, entries);
});

void test("refuses a stale or foreign cursor and restarts after a write", async context => {
  const { store, open } = await fixture(context);
  const entries = Array.from({ length: 60 }, (_, index) => ruling(`entry-${index}`, { kind: "temporary", until }));
  for (const entry of entries) resultKind(store.mutate({ action: "add", entry, ...both }, creator), "entry");
  const first = resultKind(store.list(false, now), "list");
  assert.ok(first.nextOffset);
  const cursor = { storeId: first.storeId, revision: first.revision, offset: first.nextOffset };
  assert.equal(resultKind(store.list(false, now, { ...cursor, storeId: "foreign" }), "error").code, "conflict");
  resultKind(open().mutate({ action: "clear", id: entries[0].id, setAt: now, clearedAt: later, words: "done", source }, closer), "entry");
  assert.equal(resultKind(store.list(false, later, cursor), "error").code, "conflict");
  const restart = resultKind(store.list(false, later), "list");
  assert.ok(restart.nextOffset);
  const next: ListResult = resultKind(store.list(false, later, {
    storeId: restart.storeId, revision: restart.revision, offset: restart.nextOffset,
  }), "list");
  assert.deepEqual([...restart.entries, ...next.entries].map(record => record.entry), entries.slice(1));
});

void test("keeps the page position when earlier entries expire between reads", async context => {
  const { store } = await fixture(context);
  const entries = Array.from({ length: 55 }, (_, index) => ruling(`expiry-${index}`, {
    kind: "temporary", until: index < 5 ? later : until,
  }));
  for (const entry of entries) resultKind(store.mutate({ action: "add", entry, ...both }, creator), "entry");
  const first = resultKind(store.list(false, now), "list");
  assert.equal(first.entries.length, 50);
  assert.ok(first.nextOffset);
  const rest = resultKind(store.list(false, later, {
    storeId: first.storeId, revision: first.revision, offset: first.nextOffset,
  }), "list");
  assert.deepEqual(rest.entries.map(record => record.entry), entries.slice(50));
});

async function sourced(context: TestContext, message = "yes, keep it", workClosed?: WorkClosed) {
  const { openOperatorRulings } = await import("../src/operator-rulings.ts");
  const { checkReceipt } = await import("../src/receipt-check.ts");
  const directory = mkdtempSync(join(tmpdir(), "ruling-sources-"));
  let text = message;
  const options = { database: () => undefined, onError: () => undefined,
    identities: { keptWords: (asked: string) => {
      const kept = asked === MESSAGE ? text : asked === confirmationSource.id ? confirmationMessage : undefined;
      return kept === undefined ? undefined
        : { text: kept, source: "sent" as const, recordedAt: 0, sender: { kind: "operator", via: "web" } as const };
    } } };
  const path = join(directory, "state");
  const stores: Array<ReturnType<typeof openOperatorRulings>> = [];
  const open = (check: Parameters<typeof openOperatorRulings>[1], closed: WorkClosed | undefined = workClosed) => {
    const opened = openOperatorRulings(path, check, closed);
    stores.push(opened);
    return opened;
  };
  const store = open((receipt, words) => checkReceipt(options, receipt, words));
  // Windows cannot delete the folder while any store is open.
  context.after(() => {
    for (const opened of stores) opened.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, open, path: path + ".operator-rulings", says: (next: string) => { text = next; } };
}

void test("a source is stored beside its text with the host's result, for add, retire, scope and clear", async context => {
  const { store } = await sourced(context);
  const added = resultKind(store.mutate({ action: "add", entry: ruling("found"), ...both }, creator), "entry");
  assert.deepEqual(added.receipts, { raw: found, confirmed: found, earlier: [] });
  const listedAdd = resultKind(store.list(true, later, undefined, true), "list").entries[0]?.receipts;
  assert.deepEqual(listedAdd, {
    raw: { ...found, text: "yes, keep it" }, confirmed: { ...found, text: "yes, keep it" }, earlier: [],
  });
  assert.equal(added.notes, undefined);
  const scoped = { ...ruling("found", { scope: ["crew"] }), raw: added.entry.raw };
  const confirmed = { ...scoped.confirmed, words: "keep it" };
  const moved = resultKind(store.mutate({ action: "scope", id: "found", scope: ["crew"], confirmed, source }, closer), "entry");
  assert.deepEqual(moved.receipts, { raw: found, confirmed: found, earlier: [found] });
  const ended = resultKind(store.mutate({ action: "retire", id: "found", retired: retired("keep it"), source }, closer), "entry");
  assert.deepEqual(ended.receipts?.ended, found);
  const temporary = ruling("temporary", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: temporary, ...both }, creator), "entry");
  const cleared = resultKind(store.mutate(
    { action: "clear", id: "temporary", setAt: now, clearedAt: later, words: "keep it", source }, closer), "entry");
  assert.deepEqual(cleared.receipts?.ended, found);
  const listed = resultKind(store.list(true, later, undefined, true), "list");
  assert.deepEqual(listed.entries.map(({ receipts }) => receipts?.ended), [
    { ...found, text: "yes, keep it" }, { ...found, text: "yes, keep it", words: "keep it" },
  ]);
  const bare = resultKind(store.list(true, later), "list");
  assert.equal(JSON.stringify(bare.entries.map(({ receipts }) => receipts)).includes("keep it"), false);
});

void test("add refuses unfound raw or confirmation receipts and names the missing text and both ways", async context => {
  const { store, open } = await sourced(context);
  const unknown = { ...source, id: "0".repeat(32) };
  const noMessage = { kind: "none", reason: "said in terminal", conversation: "terminal" } as const;
  const bothWays = /--message <id>.*--ask <id>/u;
  for (const request of [
    { action: "add", entry: ruling("no-raw"), confirmedSource: source },
    { action: "add", entry: ruling("wrong-raw"), rawSource: confirmationSource, confirmedSource: source },
    { action: "add", entry: ruling("unknown-raw"), rawSource: unknown, confirmedSource: source },
    { action: "add", entry: ruling("none-raw"), rawSource: noMessage, confirmedSource: source },
  ] as const) {
    const refused = resultKind(store.mutate(request, creator), "error");
    assert.equal(refused.code, "invalid");
    assert.match(refused.detail ?? "", /^The words behind the rule:/u);
    assert.match(refused.detail ?? "", bothWays);
  }
  for (const request of [
    { action: "add", entry: ruling("no-confirm"), rawSource: source },
    { action: "add", entry: ruling("wrong-confirm"), rawSource: source, confirmedSource: confirmationSource },
    { action: "add", entry: ruling("unknown-confirm"), rawSource: source, confirmedSource: unknown },
  ] as const) {
    const refused = resultKind(store.mutate(request, creator), "error");
    assert.equal(refused.code, "invalid");
    assert.match(refused.detail ?? "", /^The yes to the card:/u);
    assert.match(refused.detail ?? "", bothWays);
  }
  const { checkReceipt } = await import("../src/receipt-check.ts");
  const unreadable = open((receipt, words) => checkReceipt({
    database: () => undefined, onError: () => undefined,
    identities: { keptWords: () => { throw new Error("private store failure"); } },
  }, receipt, words));
  const questionSource = { kind: "ask", id: "00000000-0000-4000-8000-000000000001" } as const;
  for (const rawSource of [source, questionSource]) {
    const refused = resultKind(unreadable.mutate({ action: "add", entry: ruling("unreadable"), rawSource, confirmedSource: source }, creator), "error");
    assert.equal(refused.code, "invalid");
    assert.match(refused.detail ?? "", /^The words behind the rule:.*could not read/u);
    assert.match(refused.detail ?? "", bothWays);
  }
  assert.deepEqual(resultKind(store.list(true, later), "list").entries, []);
});

void test("multiline receipt refusal collapses line breaks to stay valid on the wire", async context => {
  const { open } = await sourced(context);
  const store = open(() => ({ refused: "line one\nline two\r\nline three\u2028line four\u2029end" }));
  const refused = resultKind(store.mutate({ action: "add", entry: ruling("multiline"), ...both }, creator), "error");
  assert.equal(refused.code, "invalid");
  assert.doesNotMatch(refused.detail ?? "", /[\r\n\u2028\u2029]/u);
  assert.match(refused.detail ?? "", /line one line two line three line four end/u);
});

void test("retire, scope and clear refuse unfound receipts and name the missing text and both ways", async context => {
  const { store } = await sourced(context);
  const standing = ruling("standing");
  const temporary = ruling("temporary", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: standing, ...both }, creator), "entry");
  resultKind(store.mutate({ action: "add", entry: temporary, ...both }, creator), "entry");
  const bothWays = /--message <id>.*--ask <id>/u;
  const scoped = ruling("standing", { scope: ["crew"] });

  const cases: Array<readonly [Parameters<typeof store.mutate>[0], RegExp]> = [
    [{ action: "retire", id: "standing", retired: retired("keep it") }, /^The words that end it:/u],
    [{ action: "retire", id: "standing", retired: retired("invented"), source }, /^The words that end it:/u],
    [{ action: "scope", id: "standing", scope: ["crew"], confirmed: scoped.confirmed }, /^The yes to the card:/u],
    [{ action: "scope", id: "standing", scope: ["crew"], confirmed: scoped.confirmed, source: confirmationSource }, /^The yes to the card:/u],
    [{ action: "clear", id: "temporary", setAt: now, clearedAt: later }, /^The words that end it:/u],
    [{ action: "clear", id: "temporary", setAt: now, clearedAt: later, source }, /^The words that end it:/u],
    [{ action: "clear", id: "temporary", setAt: now, clearedAt: later, words: "invented", source }, /^The words that end it:/u],
  ];
  for (const [operation, label] of cases) {
    const refused = resultKind(store.mutate(operation, closer), "error");
    assert.equal(refused.code, "invalid");
    assert.match(refused.detail ?? "", label);
    assert.match(refused.detail ?? "", bothWays);
  }
  assert.equal(resultKind(store.list(false, later), "list").entries.length, 2);
});

void test("work-bound clear ends without a receipt only when the host read its work as closed", async context => {
  let closed = false;
  const checked: Array<readonly string[]> = [];
  const { store } = await sourced(context, "yes, keep it", work => {
    checked.push(work);
    return closed;
  });
  const bound = ruling("bound", { kind: "work-bound", work: ["CAI-1", "CAI-2"] });
  resultKind(store.mutate({ action: "add", entry: bound, ...both }, creator), "entry");
  const clear = { action: "clear" as const, id: "bound", setAt: now, clearedAt: later, clearedReason: "CAI-1 Done, CAI-2 Done" };

  const openRefusal = resultKind(store.mutate(clear, closer), "error");
  assert.equal(openRefusal.code, "invalid");
  assert.match(openRefusal.detail ?? "", /^The words that end it:.*not read as closed/u);
  assert.match(openRefusal.detail ?? "", /--message <id>.*--ask <id>/u);
  assert.deepEqual(checked, [["CAI-1", "CAI-2"]]);
  assert.equal(resultKind(store.list(false, later), "list").entries.length, 1);

  closed = true;
  // Invented words still fail even when the work itself is closed.
  assert.equal(resultKind(store.mutate({ ...clear, words: "invented", source }, closer), "error").code, "invalid");
  const cleared = resultKind(store.mutate(clear, closer), "entry");
  assert.equal(cleared.changed, true);
  assert.equal(cleared.entry.clearedReason, "CAI-1 Done, CAI-2 Done");
  assert.deepEqual(resultKind(store.list(false, later), "list").entries, []);
});

void test("import refuses bringing an active ruling into force and keeps historical imports ended", async context => {
  const { store, open } = await sourced(context);
  const historical = legacy("history", { clearedAt: now });
  for (const activeEntry of [
    ruling("active-standing"),
    ruling("active-temporary", { kind: "temporary", until }),
    ruling("active-bound", { kind: "work-bound", work: ["CAI-1"] }),
    legacy("active-legacy"),
  ]) {
    const refused = resultKind(store.mutate({ action: "import", entries: [historical, activeEntry] }, creator), "error");
    assert.equal(refused.code, "invalid");
    assert.match(refused.detail ?? "", /^Import cannot bring an active ruling into force/u);
    assert.doesNotMatch(refused.detail ?? "", /--message|--ask/u);
  }
  assert.deepEqual(resultKind(store.list(true, later), "list").entries, []);

  // An expired import during a fast clock stays ended even after the host clock steps back.
  const expired = legacy("during-fast-clock");
  const fast = { ...creator, receivedAt: "2027-12-12T12:00:00.000Z" };
  assert.equal(resultKind(store.mutate({ action: "import", entries: [expired] }, fast), "import").imported, 1);
  assert.deepEqual(resultKind(open(() => found).list(false, now), "list").entries, []);
  assert.deepEqual(resultKind(open(() => found).list(true, now), "list").entries.map(record => record.entry), [expired]);
});

void test("already-active rulings stay in force without receipts and ending one requires a found receipt", async context => {
  const { store, path } = await sourced(context);
  const standing = ruling("existing-standing");
  const temporary = ruling("existing-temporary", { kind: "temporary", until });
  seedRow(path, standing);
  seedRow(path, temporary);

  const before = resultKind(store.list(false, later), "list");
  assert.deepEqual(before.entries.map(record => record.entry.id), ["existing-standing", "existing-temporary"]);
  assert.deepEqual(before.entries[0]?.receipts, { raw: unchecked, confirmed: unchecked, earlier: [] });

  assert.equal(resultKind(store.mutate({ action: "retire", id: standing.id, retired: retired("keep it") }, closer), "error").code, "invalid");
  assert.equal(resultKind(store.mutate({ action: "clear", id: temporary.id, setAt: now, clearedAt: later }, closer), "error").code, "invalid");
  assert.equal(resultKind(store.list(false, later), "list").entries.length, 2);

  assert.equal(resultKind(store.mutate({ action: "retire", id: standing.id, retired: retired("keep it"), source }, closer), "entry").changed, true);
  assert.equal(resultKind(store.mutate({ action: "clear", id: temporary.id, setAt: now, clearedAt: later, words: "keep it", source }, closer), "entry").changed, true);
  assert.deepEqual(resultKind(store.list(false, later), "list").entries, []);
});

void test("a legacy scope change with a source has no confirmation note", async context => {
  const { store, path } = await sourced(context);
  const entry = legacy("legacy");
  seedRow(path, entry);
  const updated = resultKind(store.mutate({ action: "scope", id: entry.id, scope: ["crew"], source }, closer), "entry");
  assert.deepEqual(updated.entry.scope, ["crew"]);
  assert.equal(updated.notes, undefined);
});

void test("a key in a clear's words or in the reason for no message ID is neither stored nor repeated", async context => {
  const { store, path } = await sourced(context);
  resultKind(store.mutate({ action: "add", entry: ruling("keyed", { kind: "temporary", until }), ...both }, creator), "entry");
  const reason = { kind: "none", reason: `pasted ${KEY}`, conversation: "terminal" } as const;
  const results = [
    store.mutate({ action: "add", entry: ruling("reason"), rawSource: reason, confirmedSource: source }, creator),
    store.mutate({ action: "clear", id: "keyed", setAt: now, clearedAt: later, words: `drop ${KEY}`, source }, closer),
    store.mutate({ action: "clear", id: "keyed", setAt: now, clearedAt: later, words: `drop ${KEY}` }, closer),
  ].map(result => resultKind(result, "error"));
  assert.equal(JSON.stringify(results).includes(KEY), false);
  const db = new DatabaseSync(path);
  try {
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM rulings").all()).includes(KEY), false);
  } finally {
    db.close();
  }
});

void test("a repeated request changes neither the entry nor its receipts", async context => {
  const { store, says } = await sourced(context);
  const add = { action: "add", entry: ruling("again") } as const;
  const first = resultKind(store.mutate({ ...add, ...both }, creator), "entry");
  const note = ["Nothing changed. This source was not checked, the stored result stays"];
  const repeat = (request: Parameters<typeof store.mutate>[0], saved: typeof first, notes?: string[]) => {
    const result = resultKind(store.mutate(request, closer), "entry");
    assert.deepEqual(result, { ...saved, changed: false, ...(notes === undefined ? {} : { notes }) });
  };
  says("something else");
  repeat(add, first);
  repeat({ ...add, rawSource: source }, first, note);
  repeat({ ...add, confirmedSource: source }, first, note);
  repeat({ ...add, ...both }, first, note);
  says("yes, keep it");

  const temporary = ruling("temporary", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: temporary, ...both }, creator), "entry");
  const confirmed = ruling("again", { scope: ["crew"] }).confirmed;
  const edits = [
    { action: "scope", id: "again", scope: ["crew"], confirmed },
    { action: "retire", id: "again", retired: retired("keep it") },
    { action: "clear", id: temporary.id, setAt: now, clearedAt: later, clearedReason: "done", words: "keep it" },
  ] satisfies Array<Parameters<typeof store.mutate>[0]>;
  for (const operation of edits) {
    const saved = resultKind(store.mutate({ ...operation, source }, closer), "entry");
    assert.equal(saved.changed, true);
    says("something else");
    repeat(operation, saved);
    repeat({ ...operation, source }, saved, note);
    says("yes, keep it");
  }
});

void test("a row from an earlier version reads not checked, and a scope change keeps each receipt in its place", async context => {
  const { open, path } = await sourced(context);
  const entry = { ...ruling("old", { scope: ["two"] }), earlierScopes: [
    { confirmed: ruling("old").confirmed }, { scope: ["one"], confirmed: ruling("old", { scope: ["one"] }).confirmed },
  ] };
  seedRow(path, entry);
  const db = new DatabaseSync(path);
  try {
    db.exec("ALTER TABLE rulings DROP COLUMN receipts");
  } finally {
    db.close();
  }
  const upgraded = open(() => found);
  const before = resultKind(upgraded.list(true, later), "list").entries[0]!;
  assert.deepEqual(before.receipts, { raw: unchecked, confirmed: unchecked, earlier: [unchecked, unchecked] });
  const confirmed = ruling("old", { scope: ["three"] }).confirmed;
  const moved = resultKind(upgraded.mutate({ action: "scope", id: "old", scope: ["three"], confirmed, source }, closer), "entry");
  assert.deepEqual(moved.receipts, { raw: unchecked, confirmed: found, earlier: [unchecked, unchecked, unchecked] });
  const again = ruling("old", { scope: ["four"] }).confirmed;
  assert.equal(resultKind(upgraded.mutate({ action: "scope", id: "old", scope: ["four"], confirmed: again }, closer), "error").code, "invalid");
  const twice = resultKind(upgraded.mutate({ action: "scope", id: "old", scope: ["four"], confirmed: again, source }, closer), "entry");
  assert.deepEqual(twice.receipts, { raw: unchecked, confirmed: found, earlier: [unchecked, unchecked, unchecked, found] });
});

void test("texts too long for one reply are left out of the last rulings, which say so", async context => {
  const { store, says } = await sourced(context);
  says(`yes, keep it ${"é".repeat(19_000)}`);
  for (let index = 0; index < 45; index++) resultKind(store.mutate({ action: "add", entry: ruling(`long-${index}`), ...both }, creator), "entry");
  const listed = resultKind(store.list(false, later, undefined, true), "list");
  assert.equal(listed.entries[0]?.textsLeftOut, undefined);
  assert.ok(listed.entries[0]?.receipts?.raw.text?.endsWith("é"));
  const last = listed.entries.at(-1)!;
  assert.equal(last.textsLeftOut, true);
  assert.deepEqual(last.receipts, { raw: found, confirmed: found, earlier: [] });
  assert.ok(Buffer.byteLength(JSON.stringify(listed)) < 4 * 1024 * 1024);
});
