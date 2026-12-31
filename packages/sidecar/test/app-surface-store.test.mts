import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { HOST_STATE, unlistedHostState } from "@cairn/contract/host-state-list";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";

void test("app state keeps ownership, event counters, and pending purges across reopen", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "app-surface-"));
  const state = join(directory, "fleet");
  const path = state + ".app-surface.sqlite";
  const at = "2026-12-30T12:00:00.000Z";
  const later = "2026-12-31T12:00:00.000Z";
  const appId = "app";
  const owner: [string, string, string] = [appId, "user", "chat"];
  let store = await openAppSurfaceStore(state);
  context.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(HOST_STATE.find(entry => entry.name === "app-surface")?.after, "kept");
  await mkdir(join(directory, "app-agent-chats", "chat"), { recursive: true });
  assert.deepEqual(unlistedHostState({ fleet: state, connector: directory }), []);
  const definition = { appId, definitionVersion: 1, grantVersion: 1, definitionJson: "{}", createdAt: at, updatedAt: at };
  store.addDefinition(definition);
  const chat = { ...definition, conversationId: "chat", appUserId: "user", workerNodeId: "worker", sourceHash: null, metadataJson: null };
  assert.equal(store.addConversation(chat), true);
  for (const other of [["other", "user", "chat"], [appId, "other", "chat"]] as const) {
    assert.equal(store.getConversation(...other), null);
    assert.equal(store.appendEvent([...other], "{}", at), null);
    assert.equal(store.deleteConversation([...other], "deleted", at), false);
  }
  const requestHash = createHash("sha256").update("request").digest("hex");
  const write = () => '{"turnId":"turn"}';
  const repeat = () => assert.fail("a recorded request ran twice");
  assert.equal(store.recordIdempotency(owner, "turn", "once", requestHash, write)?.kind, "recorded");
  assert.deepEqual(store.recordIdempotency(owner, "turn", "once", requestHash, repeat), { kind: "replay", responseJson: write() });
  assert.equal(store.recordIdempotency(owner, "turn", "once", "a".repeat(64), repeat)?.kind, "conflict");
  const keyShape = ["hwapp", "v1", "abc"].join("_");
  assert.throws(() => store.appendEvent(owner, JSON.stringify(keyShape), at), /event contains a secret/u);
  assert.equal(store.appendEvent(owner, "{}", at), 1);
  assert.equal(store.sweepEvents(later), 1);
  assert.deepEqual(store.countTurn(appId, 1, new Date(at)), { kind: "counted" });
  store.close();
  store = await openAppSurfaceStore(state);
  assert.equal(store.appendEvent(owner, "{}", later), 2);
  assert.deepEqual(store.readEvents(owner, 1), { kind: "cursor_expired" });
  assert.deepEqual(store.countTurn(appId, 1, new Date(at)), { kind: "limit" });
  assert.deepEqual(store.countTurn(appId, 1, new Date(later)), { kind: "counted" });
  store.addDefinition({ ...definition, grantVersion: 2, updatedAt: later }, true);
  assert.equal(store.getConversation(...owner), null);
  store.close();
  store = await openAppSurfaceStore(state);
  assert.equal(store.pendingPurges("worker")[0]?.reason, "grant_narrowed");
  assert.equal(store.completePurge("other", "worker", "chat", later), false);
  assert.equal(store.completePurge(appId, "worker", "chat", later), true);
  assert.deepEqual(store.pendingPurges("worker"), []);
  const probe = new DatabaseSync(path);
  try {
    assert.equal(probe.prepare("SELECT count(*) AS count FROM idempotency_keys").get()?.count, 0);
    probe.exec("DROP TABLE app_daily_usage");
    assert.equal(store.countTurn(appId, 1, new Date(later)).kind, "unavailable");
  } finally {
    probe.close();
  }
});
