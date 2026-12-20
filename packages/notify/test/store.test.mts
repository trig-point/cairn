import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { NotificationStore } from "../src/store.ts";
import { NOTIFICATION_LIMITS as limits } from "../src/limits.ts";
import { assertOwnerOnlyMode, event, sandbox } from "./support.mts";

void test("source IDs and thread folds survive restart; account boundaries and retention reset are explicit", async (context) => sandbox(async (root) => {
  const path = join(root, "queue.db");
  let store = new NotificationStore(path);
  assert.equal(store.enqueue(event({ threadId: "thread" }), 0), "queued");
  assert.equal(store.enqueue(event(), 1), "duplicate");
  assert.equal(store.enqueue(event({ sourceId: "message-2", threadId: "thread" }), 2), "thread-folded");
  assert.equal(store.enqueue(event({ account: "other", threadId: "thread" }), 3), "queued");
  assert.equal(store.enqueue(event({ source: "slack", threadId: "thread" }), 4), "queued");
  store.remove(store.due(0, new Set())[0]!.key);
  store.close();
  store = new NotificationStore(path);
  try {
    assert.equal(store.enqueue(event(), 5), "duplicate");
    assert.equal(store.enqueue(event({ sourceId: "message-2" }), 6), "duplicate");
    assert.equal(store.enqueue(event({ sourceId: "message-3", threadId: "thread" }), limits.threadMilliseconds), "queued");
    assert.equal(store.enqueue(event(), limits.duplicateMilliseconds), "queued");
    assert.equal(store.usage().entries, 4);
    await assertOwnerOnlyMode(context, path);
  } finally { store.close(); }
}));

void test("queue capacity refuses without poisoning source deduplication, then accepts after space is freed", async () => sandbox((root) => {
  const store = new NotificationStore(join(root, "queue.db"));
  try {
    for (let index = 0; index < limits.queueEntries; index += 1) assert.equal(store.enqueue(event({ sourceId: String(index) }), 0), "queued");
    assert.equal(store.enqueue(event({ sourceId: "overflow" }), 0), "queue-full");
    assert.ok(store.usage().bytes <= limits.queueBytes);
    const first = store.due(0, new Set())[0]!;
    store.remove(first.key);
    assert.equal(store.enqueue(event({ sourceId: "overflow" }), 0), "queued");
    assert.equal(store.enqueue(event({ sourceId: "overflow" }), 0), "duplicate");
  } finally { store.close(); }
}));
