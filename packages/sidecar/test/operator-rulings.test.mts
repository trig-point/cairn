import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { operatorRulingResultSchema, type OperatorRulingResultMessage } from "@cairn/contract";
import { cardDigest, type OverrideEntry } from "@cairn/contract/operator-ruling";

const now = "2026-12-12T12:00:00.000Z";
const later = "2026-12-12T12:01:00.000Z";
const until = "2026-12-13T12:00:00.000Z";
const creator = { machine: "m1", owner: "alice", receivedAt: now };
const closer = { machine: "node-b", owner: "bob", receivedAt: later };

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

async function fixture(context: TestContext) {
  const { openOperatorRulings } = await import("../src/operator-rulings.ts");
  const directory = mkdtempSync(join(tmpdir(), "operator-rulings-"));
  const stores: Array<ReturnType<typeof openOperatorRulings>> = [];
  context.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const statePath = join(directory, "state");
  const open = () => {
    const store = openOperatorRulings(statePath);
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
    const added = resultKind(store.mutate({ action: "add", entry }, creator), "entry");
    assert.deepEqual(added.origin, { machine: creator.machine, receivedAt: now });
    assert.equal(added.revision, 1);
    const reopened = resultKind(open().list(true, later), "list");
    assert.equal(reopened.storeId, empty.storeId);
    assert.deepEqual(reopened.entries, [{ entry, origin: added.origin,
      receipts: { raw: { result: "not-checked" }, confirmed: { result: "not-checked" }, earlier: [] } }]);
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
    assert.throws(() => store.mutate({ action: "add", entry: ruling("rollback") }, creator), /revision blocked/u);
    assert.deepEqual(resultKind(store.list(true, now), "list").entries, []);
    db.exec("DROP TRIGGER reject_revision");
    db.exec("BEGIN IMMEDIATE");
    try {
      assert.throws(() => store.mutate({ action: "import", entries: [] }, creator), /locked/u);
    } finally {
      db.exec("ROLLBACK");
    }
    assert.equal(resultKind(store.mutate({ action: "add", entry: ruling("rollback") }, creator), "entry").revision, 1);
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
    assert.equal(resultKind(store.mutate({ action: "add", entry: candidate }, creator), "error").code, "digest-mismatch");
  }
  for (const candidate of [{ ...entry, id: "" }, { ...entry, clearedAt: now }, legacy("legacy")]) {
    assert.equal(resultKind(store.mutate({ action: "add", entry: candidate }, creator), "error").code, "invalid");
  }
  assert.equal(resultKind(store.mutate({ action: "import", entries: [old] }, creator), "import").imported, 1);
});

void test("checks client skew and the host horizon while retaining client setAt", async context => {
  const { store } = await fixture(context);
  const recent = ruling("recent", { setAt: "2026-12-12T11:55:00.000Z" });
  assert.equal(resultKind(store.mutate({ action: "add", entry: recent }, creator), "entry").entry.setAt, recent.setAt);
  for (const setAt of ["2026-12-12T11:54:59.999Z", "2026-12-12T12:05:00.001Z"]) {
    assert.equal(resultKind(store.mutate({ action: "add", entry: ruling("skew", { setAt }) }, creator), "error").code, "clock-skew");
  }
  const future = ruling("horizon", {
    kind: "temporary", setAt: later, until: "2026-12-26T12:00:00.001Z",
  });
  assert.equal(resultKind(store.mutate({ action: "add", entry: future }, creator), "error").code, "invalid");
  assert.equal(resultKind(store.mutate({ action: "import", entries: [future] }, creator), "import").imported, 1);
});

void test("replays an active add and refuses a conflicting active id", async context => {
  const { store, open } = await fixture(context);
  const entry = ruling("one");
  const original = resultKind(store.mutate({ action: "add", entry }, creator), "entry");
  const replay = resultKind(open().mutate({ action: "add", entry: { ...entry, setAt: later } }, closer), "entry");
  assert.deepEqual(replay, { ...original, changed: false });
  assert.equal(resultKind(open().mutate({ action: "add", entry: ruling("one", { rule: "Another rule" }) }, creator), "error").code, "conflict");
});

void test("uses expiry and tombstones to free ids without erasing history", async context => {
  const { store } = await fixture(context);
  const entry = ruling("reuse", { kind: "temporary", until: later });
  resultKind(store.mutate({ action: "add", entry }, creator), "entry");
  assert.deepEqual(resultKind(store.list(false, later), "list").entries, []);
  const replacement = ruling("reuse", { setAt: later, kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: replacement }, closer), "entry");
  assert.equal(resultKind(store.mutate({ action: "clear", id: entry.id, setAt: now, clearedAt: later }, closer), "error").code, "not-found");
  assert.deepEqual(resultKind(store.list(false, later), "list").entries.map(record => record.entry), [replacement]);
  assert.deepEqual(resultKind(store.list(true, later), "list").entries.map(record => record.entry), [entry, replacement]);
});

void test("recovers temporary rulings after the host corrects a fast clock", async context => {
  const { store, open } = await fixture(context);
  const first = ruling("first", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: first }, creator), "entry");
  const fastTime = "2027-12-12T12:00:00.000Z";
  const standing = ruling("standing", { setAt: fastTime });
  resultKind(store.mutate({ action: "add", entry: standing }, { ...creator, receivedAt: fastTime }), "entry");
  const reopened = open();
  const corrected = resultKind(reopened.list(false, now), "list");
  const next = reopened.mutate({ action: "add", entry: ruling("second", { kind: "temporary", until }) }, creator);
  assert.deepEqual({
    active: corrected.entries.map(record => record.entry.id), added: next.kind,
  }, { active: ["first", "standing"], added: "entry" });
});

void test("keeps one active generation after an expired id is reused and the clock steps back", async context => {
  const { store, open } = await fixture(context);
  for (const action of ["add", "import"] as const) {
    const first = ruling(action, { kind: "temporary", until: later });
    resultKind(store.mutate({ action: "add", entry: first }, creator), "entry");
    const replacement = ruling(action, { setAt: later, kind: "temporary", until });
    if (action === "add") resultKind(store.mutate({ action, entry: replacement }, closer), "entry");
    else resultKind(store.mutate({ action, entries: [replacement] }, closer), "import");
    const reopened = open();
    const active = resultKind(reopened.list(false, now), "list");
    assert.deepEqual(active.entries.filter(record => record.entry.id === action).map(record => record.entry), [replacement]);
    assert.equal(resultKind(reopened.mutate({ action: "clear", id: action, setAt: now, clearedAt: now }, creator), "error").code, "not-found");
    const history = resultKind(reopened.list(true, now), "list");
    assert.deepEqual(history.entries.filter(record => record.entry.id === action).map(record => record.entry), [first, replacement]);
  }
});

void test("replays retire and clear against the original generation after re-add", async context => {
  const { store } = await fixture(context);
  const standing = ruling("standing");
  const temporary = ruling("temporary", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: standing }, creator), "entry");
  resultKind(store.mutate({ action: "add", entry: temporary }, creator), "entry");
  const retire = { action: "retire" as const, id: standing.id, retired: { words: "end it", at: later, session: "closer" } };
  const clear = { action: "clear" as const, id: temporary.id, setAt: now, clearedAt: later, clearedReason: "done" };
  const retired = resultKind(store.mutate(retire, closer), "entry");
  const cleared = resultKind(store.mutate(clear, closer), "entry");
  const nextStanding = ruling(standing.id, { setAt: later });
  const nextTemporary = ruling(temporary.id, { setAt: later, kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: nextStanding }, closer), "entry");
  const { revision } = resultKind(store.mutate({ action: "add", entry: nextTemporary }, closer), "entry");
  assert.deepEqual(resultKind(store.mutate(clear, creator), "entry"), { ...cleared, revision, changed: false });
  assert.deepEqual(resultKind(store.mutate(retire, creator), "entry"), { ...retired, revision, changed: false });
  const active = resultKind(store.list(false, later), "list");
  assert.deepEqual(active.entries.map(record => record.entry), [nextStanding, nextTemporary]);
});

void test("enforces clear and retire kinds and retains the first closer on replay", async context => {
  const { store, path } = await fixture(context);
  const standing = ruling("standing");
  const temporary = ruling("temporary", { kind: "temporary", until });
  resultKind(store.mutate({ action: "add", entry: standing }, creator), "entry");
  resultKind(store.mutate({ action: "add", entry: temporary }, creator), "entry");
  const clear = { action: "clear" as const, id: temporary.id, setAt: now, clearedAt: later, clearedReason: "first" };
  const retire = { action: "retire" as const, id: standing.id, retired: { words: "first", at: later, session: "closer" } };
  assert.equal(resultKind(store.mutate({ ...clear, id: standing.id }, closer), "error").code, "invalid");
  assert.equal(resultKind(store.mutate({ ...retire, id: temporary.id }, closer), "error").code, "invalid");
  const cleared = resultKind(store.mutate(clear, closer), "entry");
  const retired = resultKind(store.mutate(retire, closer), "entry");
  assert.deepEqual(cleared.entry, { ...temporary, clearedAt: later, clearedReason: "first" });
  assert.deepEqual(retired.entry, { ...standing, retired: retire.retired });
  assert.deepEqual(cleared.origin, { machine: closer.machine, receivedAt: later });
  for (const [operation, expected] of [
    [{ ...clear, clearedReason: "second" }, cleared],
    [{ ...retire, retired: { ...retire.retired, words: "second" } }, retired],
  ] as const) {
    assert.deepEqual(resultKind(store.mutate(operation, { ...creator, receivedAt: later }), "entry"),
      { ...expected, changed: false, revision: retired.revision });
  }
  assert.deepEqual(resultKind(store.list(true, later), "list").entries.map(record => record.entry), [retired.entry, cleared.entry]);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT owner FROM rulings ORDER BY sequence").all().map(row => row.owner), ["bob", "bob"]);
  } finally {
    db.close();
  }
});

void test("updates legacy scope in place and keeps the original import replayable", async context => {
  const { store } = await fixture(context);
  const entry = legacy("legacy");
  resultKind(store.mutate({ action: "import", entries: [entry] }, creator), "import");
  resultKind(store.mutate({ action: "add", entry: ruling("confirmed") }, creator), "entry");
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
  const change = { action: "scope" as const, id: accepted.id, scope: ["crew"], confirmed: confirm(["crew"], "first") };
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
  assert.deepEqual(resultKind(store.mutate(change, closer), "entry"), { ...first, changed: false });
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
  assert.equal(resultKind(other.mutate({ action: "import", entries: [back.entry] }, creator), "import").imported, 1);
});

void test("lists import conflicts and rolls back the entire conflicting batch", async context => {
  const { store } = await fixture(context);
  const first = legacy("first");
  const second = legacy("second");
  const initial = resultKind(store.mutate({ action: "import", entries: [first, second, first] }, creator), "import");
  assert.deepEqual([initial.imported, initial.unchanged, initial.revision], [2, 1, 1]);
  const conflict = resultKind(store.mutate({ action: "import", entries: [
    legacy("new"), { ...first, rule: "different" }, { ...second, setAt: later },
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
  assert.equal(resultKind(store.mutate({ action: "add", entry: oversized }, creator), "error").code, "too-large");
  const entries = Array.from({ length: 256 }, (_, index) => legacy(`active-${index}`, { until: later }));
  resultKind(store.mutate({ action: "import", entries }, creator), "import");
  const next = ruling("next", { setAt: later });
  assert.equal(resultKind(store.mutate({ action: "add", entry: next }, creator), "error").code, "too-large");
  assert.equal(resultKind(store.mutate({ action: "import", entries: [legacy("overflow")] }, creator), "error").code, "too-large");
  assert.equal(resultKind(store.mutate({ action: "add", entry: next }, closer), "entry").changed, true);
});

void test("shows a temporary import after the host corrects a fast clock", async context => {
  const { store, open } = await fixture(context);
  const entry = legacy("during-fast-clock");
  const fast = { ...creator, receivedAt: "2027-12-12T12:00:00.000Z" };
  assert.equal(resultKind(store.mutate({ action: "import", entries: [entry] }, fast), "import").imported, 1);
  assert.deepEqual(resultKind(open().list(false, now), "list").entries.map(record => record.entry), [entry]);
});

void test("imports cleared history when the clock step puts active entries over the cap", async context => {
  const { store } = await fixture(context);
  const entries = Array.from({ length: 256 }, (_, index) => legacy(`temporary-${index}`, { until: later }));
  resultKind(store.mutate({ action: "import", entries }, creator), "import");
  resultKind(store.mutate({ action: "add", entry: ruling("standing", { setAt: later }) }, closer), "entry");
  assert.equal(resultKind(store.mutate({ action: "add", entry: ruling("overflow") }, creator), "error").code, "too-large");
  const cleared = legacy("history", { clearedAt: now });
  const imported = resultKind(store.mutate({ action: "import", entries: [cleared] }, creator), "import");
  assert.equal(imported.imported, 1);
});

void test("keeps an expired historical import ended beside an unclosed replacement", async context => {
  const { store } = await fixture(context);
  const older = legacy("shared", { until: later });
  const replacement = ruling(older.id, { setAt: later });
  resultKind(store.mutate({ action: "add", entry: replacement }, closer), "entry");
  assert.equal(resultKind(store.mutate({ action: "import", entries: [older] }, closer), "import").imported, 1);
  assert.deepEqual(resultKind(store.list(false, now), "list").entries.map(record => record.entry), [replacement]);
  assert.equal(resultKind(store.mutate({ action: "clear", id: older.id, setAt: now, clearedAt: now }, creator), "error").code, "not-found");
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
  const entries = Array.from({ length: 60 }, (_, index) => legacy(`entry-${index}`));
  resultKind(store.mutate({ action: "import", entries }, creator), "import");
  const first = resultKind(store.list(false, now), "list");
  assert.ok(first.nextOffset);
  const cursor = { storeId: first.storeId, revision: first.revision, offset: first.nextOffset };
  assert.equal(resultKind(store.list(false, now, { ...cursor, storeId: "foreign" }), "error").code, "conflict");
  resultKind(open().mutate({ action: "clear", id: entries[0].id, setAt: now, clearedAt: later }, closer), "entry");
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
  const entries = Array.from({ length: 55 }, (_, index) => legacy(`expiry-${index}`, {
    until: index < 5 ? later : until,
  }));
  resultKind(store.mutate({ action: "import", entries }, creator), "import");
  const first = resultKind(store.list(false, now), "list");
  assert.equal(first.entries.length, 50);
  assert.ok(first.nextOffset);
  const rest = resultKind(store.list(false, later, {
    storeId: first.storeId, revision: first.revision, offset: first.nextOffset,
  }), "list");
  assert.deepEqual(rest.entries.map(record => record.entry), entries.slice(50));
});

const MESSAGE = "5107de0a5286403ceab58c3f143e1296";
// Built at run time, so no key stands in the file.
const KEY = ["ghp", "a".repeat(36)].join("_");
const source = { kind: "message", id: MESSAGE, machine: "jetragon" } as const;
const confirmationSource = { ...source, id: "25".repeat(16) };
const confirmationMessage = "I need more time";
const unchecked = { result: "not-checked" } as const;
const found = { result: "found", how: "said" } as const;

async function sourced(context: TestContext, message = "yes, keep it") {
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
  const open = (check: Parameters<typeof openOperatorRulings>[1]) => {
    const opened = openOperatorRulings(path, check);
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

const both = { rawSource: source, confirmedSource: source };
const retired = (words: string) => ({ words, at: later, session: "session" });

void test("a source is stored beside its text with the host's result, for add, retire, scope and clear", async context => {
  const { store } = await sourced(context);
  const added = resultKind(store.mutate({ action: "add", entry: ruling("found"), rawSource: source, confirmedSource: confirmationSource }, creator), "entry");
  const absent = { result: "not-in-words" };
  assert.deepEqual(added.receipts, { raw: found, confirmed: absent, earlier: [] });
  const listedAdd = resultKind(store.list(true, later, undefined, true), "list").entries[0]?.receipts;
  assert.deepEqual(listedAdd, {
    raw: { ...found, text: "yes, keep it" }, confirmed: { ...absent, text: confirmationMessage }, earlier: [],
  });
  assert.equal(added.notes, undefined);
  const scoped = { ...ruling("found", { scope: ["crew"] }), raw: added.entry.raw };
  const confirmed = { ...scoped.confirmed, words: "keep it" };
  const moved = resultKind(store.mutate({ action: "scope", id: "found", scope: ["crew"], confirmed, source }, closer), "entry");
  assert.deepEqual(moved.receipts, { raw: found, confirmed: found, earlier: [absent] });
  const ended = resultKind(store.mutate({ action: "retire", id: "found", retired: retired("keep it"), source }, closer), "entry");
  assert.deepEqual(ended.receipts?.ended, found);
  const temporary = ruling("temporary", { kind: "temporary", until });
  store.mutate({ action: "add", entry: temporary }, creator);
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

void test("wrong words, a refused source and no source at all never stop a ruling", async context => {
  const { store } = await sourced(context, "something else");
  const wrong = resultKind(store.mutate({ action: "add", entry: ruling("wrong"), ...both }, creator), "entry");
  assert.deepEqual(wrong.receipts?.raw, { result: "not-in-words" });
  const unknown = { ...source, id: "0".repeat(32) };
  const refused = resultKind(store.mutate({ action: "add", entry: ruling("unknown"), rawSource: unknown }, creator), "entry");
  assert.deepEqual(refused.receipts, { raw: unchecked, confirmed: unchecked, earlier: [] });
  assert.equal(refused.notes?.length, 1);
  assert.match(refused.notes[0], /^The words behind the rule: not checked\. The host knows no message/u);
  const bare = resultKind(store.mutate({ action: "retire", id: "wrong", retired: retired("done") }, closer), "entry");
  assert.deepEqual(bare.receipts?.ended, unchecked);
  assert.equal(bare.notes, undefined);
});

void test("an unavailable message or question store leaves one note and saves the ruling", async context => {
  const { open } = await sourced(context);
  const { checkReceipt } = await import("../src/receipt-check.ts");
  const store = open((receipt, words) => checkReceipt({
    database: () => undefined, onError: () => undefined,
    identities: { keptWords: () => { throw new Error("private store failure"); } },
  }, receipt, words));
  const questionSource = { kind: "ask", id: "00000000-0000-4000-8000-000000000001" } as const;
  for (const [id, rawSource] of [["message", source], ["question", questionSource]] as const) {
    const saved = resultKind(store.mutate({ action: "add", entry: ruling(id), rawSource }, creator), "entry");
    assert.deepEqual(saved.notes, ["The words behind the rule: not checked. The host could not read the source"], id);
  }
  const listed = resultKind(store.list(true, later), "list");
  assert.deepEqual(listed.entries.map(({ entry, receipts }) => [entry.id, receipts?.raw]).sort(), [
    ["message", unchecked], ["question", unchecked],
  ]);
});

void test("a legacy scope change with a source has no confirmation note", async context => {
  const { store } = await sourced(context);
  const entry = legacy("legacy");
  resultKind(store.mutate({ action: "import", entries: [entry] }, creator), "import");
  const updated = resultKind(store.mutate({ action: "scope", id: entry.id, scope: ["crew"], source }, closer), "entry");
  assert.deepEqual(updated.entry.scope, ["crew"]);
  assert.equal(updated.notes, undefined);
});

void test("a key in a clear's words or in the reason for no message ID is neither stored nor repeated", async context => {
  const { store, path } = await sourced(context);
  store.mutate({ action: "add", entry: ruling("keyed", { kind: "temporary", until }) }, creator);
  const reason = { kind: "none", reason: `pasted ${KEY}`, conversation: "terminal" } as const;
  const results = [
    store.mutate({ action: "add", entry: ruling("reason"), rawSource: reason }, creator),
    store.mutate({ action: "clear", id: "keyed", setAt: now, clearedAt: later, words: `drop ${KEY}`, source }, closer),
  ].map(result => resultKind(result, "entry"));
  assert.equal(JSON.stringify(results).includes(KEY), false);
  const db = new DatabaseSync(path);
  try {
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM rulings").all()).includes(KEY), false);
  } finally {
    db.close();
  }
});

void test("a clear whose words hold a key says once that they are not stored", async context => {
  const { store } = await sourced(context);
  for (const [id, given] of [["plain", {}], ["sourced", { source }]] as const) {
    store.mutate({ action: "add", entry: ruling(id, { kind: "temporary", until }) }, creator);
    const cleared = resultKind(store.mutate(
      { action: "clear", id, setAt: now, clearedAt: later, words: `drop ${KEY}`, ...given }, closer), "entry");
    assert.equal(cleared.notes?.length, 1, id);
    assert.match(cleared.notes[0], /^The words that end it: .*hold a key/u, id);
    assert.equal(JSON.stringify(cleared).includes(KEY), false, id);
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
  store.mutate({ action: "add", entry: temporary }, creator);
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
  const { store, open, path } = await sourced(context);
  const entry = { ...ruling("old", { scope: ["two"] }), earlierScopes: [
    { confirmed: ruling("old").confirmed }, { scope: ["one"], confirmed: ruling("old", { scope: ["one"] }).confirmed },
  ] };
  store.mutate({ action: "import", entries: [entry] }, creator);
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
  const twice = resultKind(upgraded.mutate({ action: "scope", id: "old", scope: ["four"], confirmed: again }, closer), "entry");
  assert.deepEqual(twice.receipts, { raw: unchecked, confirmed: unchecked, earlier: [unchecked, unchecked, unchecked, found] });
});

void test("texts too long for one reply are left out of the last rulings, which say so", async context => {
  const { store, says } = await sourced(context);
  says(`yes, keep it ${"é".repeat(19_000)}`);
  for (let index = 0; index < 45; index++) store.mutate({ action: "add", entry: ruling(`long-${index}`), ...both }, creator);
  const listed = resultKind(store.list(false, later, undefined, true), "list");
  assert.equal(listed.entries[0]?.textsLeftOut, undefined);
  assert.ok(listed.entries[0]?.receipts?.raw.text?.endsWith("é"));
  const last = listed.entries.at(-1)!;
  assert.equal(last.textsLeftOut, true);
  assert.deepEqual(last.receipts, { raw: found, confirmed: found, earlier: [] });
  assert.ok(Buffer.byteLength(JSON.stringify(listed)) < 4 * 1024 * 1024);
});
