import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { InMemoryRoutedWriteResults, PLANE_OWNER_SCOPE, ambiguousCorpusWrite, corpusWriteFingerprint, type RoutedWriteResults, type RoutedWriteSettlement } from "../src/corpus/operation-records.ts";
import { shutdownConnector } from "../src/bin.ts";
import { ShutdownBudget } from "../src/shutdown.ts";
import { SteppedClock, settleWith } from "./support/gateway-balancers.mts";

const payload = {kind: "write", relativePath: "notes.md", content: "hello", source: "test"} as const;
const definite = {outcome: "ok", result: {outcome: "publisher-rejected", code: "ALREADY_EXISTS", message: "exists"}} as const;

type Closable = { close(): void };

/**
 * One hook, registered first and run first: it closes every handle the test opened and then removes the
 * folder, so a failed assertion still cleans up and Windows can delete a database it no longer holds open.
 */
async function scratchRoot(context: TestContext): Promise<{ root: string; handles: Closable[] }> {
  const root = await mkdtemp(join(tmpdir(), "cairn-operations-"));
  const handles: Closable[] = [];
  context.after(async () => {
    for (const handle of handles) {
      try { handle.close(); } catch { /* closed by the test already */ }
    }
    await rm(root, {recursive: true, force: true});
  });
  return { root, handles };
}

async function sqliteStore(root: string, capacity = 10_000) {
  const { SqliteRoutedWriteResults } = await import("../src/corpus/sqlite-operation-records.ts");
  return new SqliteRoutedWriteResults(root, {capacity});
}

for (const implementation of ["memory", "sqlite"] as const) {
  void test(`${implementation} operation records: reservation, conflict, fingerprint and first-result replay`, async (context) => {
    const { root, handles } = await scratchRoot(context);
    const records: RoutedWriteResults = implementation === "memory" ? new InMemoryRoutedWriteResults(2) : await sqliteStore(root, 2);
    if ("close" in records) handles.push(records as Awaited<ReturnType<typeof sqliteStore>>);
    const fingerprint = corpusWriteFingerprint(payload);
    assert.equal((await records.begin("operation:first", fingerprint, "test")).kind, "winner");
    assert.equal((await records.begin("operation:second", "second", "test")).kind, "winner");
    assert.equal((await records.begin("operation:full", "full", "test")).kind, "capacity");
    assert.equal((await records.begin("operation:first", corpusWriteFingerprint({...payload, content: "changed"}), "test")).kind, "conflict");
    assert.equal(corpusWriteFingerprint({...payload, source: "other"}), fingerprint);
    assert.equal((await records.begin("operation:first", fingerprint, "test")).kind, "replay");
    assert.deepEqual(await records.settle("operation:first", "test", definite), definite);
    assert.deepEqual(await records.settle("operation:first", "test", {outcome: "ok", result: ambiguousCorpusWrite("operation:first")}), definite);
    assert.deepEqual(await (await records.lookup("operation:first", "test"))?.result, definite);
    assert.equal(await records.lookup("missing", "test"), undefined);
    await assert.rejects(records.settle("missing", "test", definite), /not reserved/u);
    await records.settle("operation:second", "test", {outcome: "ok", result: ambiguousCorpusWrite("operation:second")});
  });
}

void test("an update stored before expected_sha256 and allow_wipe keeps its fingerprint", () => {
  const update = {kind: "update", relativePath: "notes.md", mode: "append-section", content: "more", section: "Notes", source: "test"} as const;
  assert.equal(corpusWriteFingerprint(update), "534d3798de0a7abde03078100484acccd8efc08075a9ec13087c5306ca388c2c");
  for (const changed of [{expectedSha256: "a".repeat(64)}, {allowWipe: true}]) {
    assert.notEqual(corpusWriteFingerprint({...update, ...changed}), corpusWriteFingerprint(update));
  }
});

const MEMBER_ONE = "node:member-one";
const MEMBER_TWO = "node:member-two";
const BROWSER_OWNER = PLANE_OWNER_SCOPE;
const REFUSED = {outcome: "refused", code: "cancelled"} as const;

const SCOPE_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ["two member machines", MEMBER_ONE, MEMBER_TWO],
  ["a member machine and a browser owner", MEMBER_ONE, BROWSER_OWNER],
];

for (const implementation of ["memory", "sqlite"] as const) {
  for (const [name, first, second] of SCOPE_CASES) {
    void test(`${implementation} operation records: ${name} sharing an ID get separate records`, async (context) => {
      const { root, handles } = await scratchRoot(context);
      const records: RoutedWriteResults = implementation === "memory" ? new InMemoryRoutedWriteResults() : await sqliteStore(root);
      if ("close" in records) handles.push(records as Awaited<ReturnType<typeof sqliteStore>>);
      const fingerprint = corpusWriteFingerprint(payload);
      assert.equal((await records.begin("operation:shared", fingerprint, first)).kind, "winner");
      assert.equal((await records.begin("operation:shared", fingerprint, second)).kind, "winner");
      await records.settle("operation:shared", first, definite);
      await records.settle("operation:shared", second, REFUSED);
      assert.deepEqual(await (await records.lookup("operation:shared", first))?.result, definite);
      assert.deepEqual(await (await records.lookup("operation:shared", second))?.result, REFUSED);
    });
  }

  void test(`${implementation} operation records: a browser-scope row written after the change is not visible to a node`, async (context) => {
    const { root, handles } = await scratchRoot(context);
    const records: RoutedWriteResults = implementation === "memory" ? new InMemoryRoutedWriteResults() : await sqliteStore(root);
    if ("close" in records) handles.push(records as Awaited<ReturnType<typeof sqliteStore>>);
    const fingerprint = corpusWriteFingerprint(payload);
    assert.equal((await records.begin("operation:browser", fingerprint, PLANE_OWNER_SCOPE)).kind, "winner");
    await records.settle("operation:browser", PLANE_OWNER_SCOPE, definite);
    assert.equal((await records.begin("operation:browser", fingerprint, MEMBER_ONE)).kind, "winner");
  });
}

void test("SQLite operation records: an old journal's rows become legacy browser-scope rows that a node's retry still replays", async (context) => {
  const { root, handles } = await scratchRoot(context);
  const old = new DatabaseSync(join(root, "corpus-operations.db"));
  old.exec(`CREATE TABLE corpus_operations (
    operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, source TEXT NOT NULL,
    settlement TEXT, settlement_order INTEGER, ambiguous INTEGER NOT NULL DEFAULT 0)`);
  const insert = old.prepare("INSERT INTO corpus_operations (operation_id, fingerprint, source, settlement, settlement_order) VALUES (?, ?, ?, ?, ?)");
  // An interim-A write from a member machine was stamped as the sidecar's owner, not as its node.
  insert.run("operation:interim-a", "fingerprint", "cairn-plane:owner:interim-a-mac", JSON.stringify(definite), 1);
  insert.run("operation:member", "fingerprint", "cairn-plane:node:abc-b5d4045c", JSON.stringify(definite), 2);
  insert.run("operation:open", "fingerprint", "cairn-plane:owner:interim-a-mac", null, null);
  old.close();
  for (const opening of ["first", "second"]) {
    const records = await sqliteStore(root);
    try {
      for (const operationId of ["operation:interim-a", "operation:member"]) {
        const retried = await records.begin(operationId, "fingerprint", "node:ABC");
        assert.equal(retried.kind, "replay", `${opening} opening: a node's retry of ${operationId} replays the legacy row`);
        if (retried.kind === "replay") assert.deepEqual(await retried.record.result, definite);
        assert.equal((await records.begin(operationId, "fingerprint", PLANE_OWNER_SCOPE)).kind, "replay");
      }
      const open = await records.begin("operation:open", "fingerprint", "node:ABC");
      assert.equal(open.kind, "replay");
      if (open.kind === "replay") assert.deepEqual(await open.record.result, {outcome: "ok", result: ambiguousCorpusWrite("operation:open")});
    } finally {
      records.close();
    }
  }
  const database = new DatabaseSync(join(root, "corpus-operations.db"));
  handles.push(database);
  assert.deepEqual(
    database.prepare("SELECT operation_id, scope, legacy FROM corpus_operations ORDER BY operation_id").all().map((row) => [row.operation_id, row.scope, row.legacy]),
    [["operation:interim-a", PLANE_OWNER_SCOPE, 1], ["operation:member", PLANE_OWNER_SCOPE, 1], ["operation:open", PLANE_OWNER_SCOPE, 1]],
  );
});

void test("SQLite operation records: acknowledged result survives reopening; reserved rows recover ambiguous", async (context) => {
  const { root, handles } = await scratchRoot(context);
  const first = await sqliteStore(root);
  await first.begin("operation:acknowledged", "fingerprint", "test");
  await first.settle("operation:acknowledged", "test", definite);
  await first.begin("operation:interrupted", "fingerprint", "test");
  first.close();
  const restarted = await sqliteStore(root);
  handles.push(restarted);
  const acknowledged = await restarted.begin("operation:acknowledged", "fingerprint", "test");
  assert.equal(acknowledged.kind, "replay");
  if (acknowledged.kind === "replay") assert.deepEqual(await acknowledged.record.result, definite);
  const interrupted = await restarted.begin("operation:interrupted", "fingerprint", "test");
  assert.equal(interrupted.kind, "replay");
  if (interrupted.kind === "replay") assert.deepEqual(await interrupted.record.result, {outcome: "ok", result: ambiguousCorpusWrite("operation:interrupted")});
  const database = new DatabaseSync(join(root, "corpus-operations.db"));
  handles.push(database);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM corpus_operations WHERE settlement IS NULL").get()?.count, 0);
});

void test("SQLite operation capacity: evict oldest definite settlement and preserve reserved and ambiguous rows", async (context) => {
  const { root, handles } = await scratchRoot(context);
  const records = await sqliteStore(root, 3);
  handles.push(records);
  await records.begin("operation:old", "old", "test");
  await records.settle("operation:old", "test", definite);
  await records.begin("operation:reserved", "reserved", "test");
  await records.begin("operation:ambiguous", "ambiguous", "test");
  await records.settle("operation:ambiguous", "test", {outcome: "ok", result: ambiguousCorpusWrite("operation:ambiguous")});
  assert.equal((await records.begin("operation:new", "new", "test")).kind, "winner");
  assert.equal(await records.lookup("operation:old", "test"), undefined);
  assert.notEqual(await records.lookup("operation:reserved", "test"), undefined);
  assert.notEqual(await records.lookup("operation:ambiguous", "test"), undefined);
  assert.equal((await records.begin("operation:full", "full", "test")).kind, "capacity");
  await records.settle("operation:new", "test", {outcome: "refused", code: "cancelled"});
  assert.equal((await records.begin("operation:next", "next", "test")).kind, "winner");
});

void test("SQLite operation capacity: eviction follows settlement order, not reservation order", async (context) => {
  const { root, handles } = await scratchRoot(context);
  const records = await sqliteStore(root, 2);
  handles.push(records);
  await records.begin("operation:first", "first", "test");
  await records.begin("operation:second", "second", "test");
  await records.settle("operation:second", "test", definite);
  await records.settle("operation:first", "test", definite);
  assert.equal((await records.begin("operation:third", "third", "test")).kind, "winner");
  assert.equal(await records.lookup("operation:second", "test"), undefined);
  assert.notEqual(await records.lookup("operation:first", "test"), undefined);
});

void test("SQLite rollback journal uses EXTRA synchronous durability with native readback", async (context) => {
  const { SqliteRoutedWriteResults } = await import("../src/corpus/sqlite-operation-records.ts");
  const { root, handles } = await scratchRoot(context);
  let database: DatabaseSync | undefined;
  const records = new SqliteRoutedWriteResults(root, {databaseFactory: (path) => {
    database = new DatabaseSync(path);
    return database;
  }});
  handles.push(records);
  assert.ok(database);
  assert.equal(database.prepare("PRAGMA synchronous").get()?.synchronous, 3);
  assert.equal(database.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
  if (process.platform === "darwin") assert.equal(database.prepare("PRAGMA fullfsync").get()?.fullfsync, 1);
});

void test("the shutdown sequence closes the operation store only after the connector stop returns", async () => {
  const clock = new SteppedClock();
  const events: string[] = [];
  const shutdown = shutdownConnector({
    budget: new ShutdownBudget(clock),
    connectorStop: async () => { events.push("connector stop begins"); await new Promise((resolve) => setImmediate(resolve)); events.push("connector stop returns"); },
    operationStoreClose: () => { events.push("store closes"); },
    relayClose: () => undefined, gatewayStop: () => undefined, codexStop: () => undefined,
    exit: () => undefined, stderr: () => undefined, setExitCode: () => undefined, unref: () => undefined,
  });
  await settleWith(clock, shutdown.run());
  assert.deepEqual(events, ["connector stop begins", "connector stop returns", "store closes"]);
});

void test("a live settlement replays after restart and reads as unconfirmed under the old format", async (context) => {
  const {root, handles} = await scratchRoot(context);
  const records = await sqliteStore(root);
  handles.push(records);
  const operationId = "operation:direct";
  const written: RoutedWriteSettlement = {outcome: "ok", result: {outcome: "written", written: {
    kind: "write", stagedRelativePath: "notes.md", promotesTo: "notes.md", bytesWritten: 8, contentSha256: "a".repeat(64),
    writeResult: {}, updateResult: null, handoffResult: null,
  }}};
  await records.begin(operationId, corpusWriteFingerprint(payload), "test");
  assert.deepEqual(await records.settle(operationId, "test", written), written);
  records.close();
  const legacy = new DatabaseSync(join(root, "corpus-operations.db"));
  handles.push(legacy);
  const row = legacy.prepare("SELECT settlement FROM corpus_operations WHERE operation_id = ?").get(operationId);
  assert.equal(typeof row?.settlement, "string");
  assert.deepEqual((JSON.parse(String(row?.settlement)) as {result: unknown}).result, ambiguousCorpusWrite(operationId));
  const reopened = await sqliteStore(root);
  handles.push(reopened);
  assert.deepEqual(await (await reopened.lookup(operationId, "test"))?.result, written);
});
