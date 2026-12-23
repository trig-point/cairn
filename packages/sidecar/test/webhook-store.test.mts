import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { WEBHOOK_STORE_LIMITS, WebhookStore, type Delivery } from "../src/webhook-store.ts";

const directory = mkdtempSync(join(tmpdir(), "webhook-store-"));
const opened: { close: () => void }[] = [];
// Windows cannot delete an open SQLite file, so every handle closes before the directory is removed.
after(() => {
  for (const handle of opened) handle.close();
  rmSync(directory, { recursive: true, force: true });
});
const NOW = Date.parse("2026-12-07T20:00:00.000Z");
let files = 0;

function open(path: string, options: Parameters<typeof WebhookStore.open>[1] = {}): WebhookStore {
  const store = WebhookStore.open(path, options);
  opened.push(store);
  return store;
}

function shut(store: WebhookStore): void {
  opened.splice(opened.indexOf(store), 1);
  store.close();
}

const delivery = (eventKey: string, forcedIssueIds: readonly string[] = []): Delivery => ({
  sender: "linear", eventKey, deliveryId: `delivery-${eventKey}`, sentAt: NOW,
  hints: [{ projectRef: { connectionId: "linear-work", externalId: "project-a" }, forcedIssueIds }],
});

void test("a receipt and its project work survive a restart together, or neither is stored", async (context) => {
  await context.test("after a restart the pending project is still there and the same event is a duplicate", () => {
    const path = join(directory, `store-${files += 1}.sqlite`);
    const first = open(path);
    assert.equal(first.accept(delivery("event-1", ["issue-1"]), NOW), "accepted");
    shut(first);
    const reopened = open(path);
    assert.deepEqual(reopened.pending(), [{ projectRef: { connectionId: "linear-work", externalId: "project-a" }, generation: 1, forcedIssueIds: ["issue-1"] }]);
    assert.equal(reopened.accept(delivery("event-1"), NOW + 60 * 60_000), "duplicate");
  });

  await context.test("a crash after the receipt but before the commit leaves nothing, and the retry is accepted", () => {
    const path = join(directory, `store-${files += 1}.sqlite`);
    const crashing = open(path, { databaseFactory: (file) => {
      const database = new DatabaseSync(file);
      return Object.assign(database, { prepare: (sql: string) => {
        if (sql.startsWith("INSERT INTO pending")) throw new Error("process died");
        return DatabaseSync.prototype.prepare.call(database, sql);
      } });
    } });
    assert.throws(() => crashing.accept(delivery("event-1"), NOW), /process died/u);
    shut(crashing);
    const reopened = open(path);
    assert.deepEqual(reopened.pending(), []);
    assert.equal(reopened.accept(delivery("event-1"), NOW), "accepted");
  });

  await context.test("a store another handle is writing answers busy, and the retry is accepted once it lets go", () => {
    const path = join(directory, `store-${files += 1}.sqlite`);
    const store = open(path, { busyTimeoutMs: 0 });
    const holder = new DatabaseSync(path);
    opened.push(holder);
    holder.exec("BEGIN IMMEDIATE");
    assert.equal(store.accept(delivery("event-1"), NOW), "busy");
    holder.exec("ROLLBACK");
    assert.equal(store.accept(delivery("event-1"), NOW), "accepted");
  });

  await context.test("a served read removes only the signal it began after, and a project that still waits goes behind the others", () => {
    const store = open(join(directory, `store-${files += 1}.sqlite`));
    const signal = (externalId: string) => assert.equal(store.accept({ ...delivery(`${externalId}-${files += 1}`), hints: [{ projectRef: { connectionId: "linear-work", externalId }, forcedIssueIds: [] }] }, NOW), "accepted");
    const waiting = () => store.pending().map(({ projectRef: { externalId }, generation }) => `${externalId} ${generation}`);
    for (const externalId of ["c", "b", "a"]) signal(externalId);
    const [first, second] = store.pending();
    signal("c");
    assert.deepEqual([store.settle(first!, true), waiting()], [true, ["b 1", "a 1", "c 2"]]);
    assert.deepEqual([store.settle(second!, false), waiting()], [true, ["a 1", "c 2", "b 1"]]);
    assert.deepEqual([store.settle(second!, true), waiting()], [true, ["a 1", "c 2"]]);
  });

  await context.test("work over a project's forced-issue bound is refused whole, receipt included", () => {
    const store = open(join(directory, `store-${files += 1}.sqlite`));
    const tooMany = [...Array(WEBHOOK_STORE_LIMITS.forcedIssuesPerProject + 1).keys()].map((index) => `issue-${index}`);
    assert.equal(store.accept(delivery("event-1", tooMany), NOW), "full");
    assert.deepEqual(store.pending(), []);
    assert.equal(store.accept(delivery("event-1", ["issue-1"]), NOW), "accepted");
  });
});
