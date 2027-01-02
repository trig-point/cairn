import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { withSharedPowerShell } from "@cairn/host-service";
import { HOST_STATE, unlistedHostState } from "@cairn/contract/host-state-list";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import { mintKey } from "../src/app-surface/auth.ts";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";

async function migrateVersionFour(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "app-surface-v4-")), state = join(directory, "private", "fleet");
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = state + ".app-surface.sqlite";
  (await openAppSurfaceStore(state)).close();
  const probe = new DatabaseSync(path);
  try {
    assert.equal(probe.prepare("PRAGMA user_version").get()?.user_version, 4);
    probe.exec("DROP TABLE IF EXISTS conversation_image_usage");
    (await openAppSurfaceStore(state)).close();
    assert.equal(probe.prepare("PRAGMA user_version").get()?.user_version, 4);
    assert.equal(probe.prepare("SELECT count(*) AS rows FROM conversation_image_usage").get()?.rows, 0);
  } finally { probe.close(); }
}

async function reopenAppState(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "app-surface-"));
  const state = join(directory, "private", "fleet");
  const path = state + ".app-surface.sqlite";
  const at = "2026-12-30T12:00:00.000Z";
  const later = "2026-12-31T12:00:00.000Z";
  const appId = "app";
  const owner: [string, string, string] = [appId, "user", "chat"];
  let store = await openAppSurfaceStore(state);
  let closed = false;
  context.after(async () => { if (!closed) store.close(); await rm(directory, { recursive: true, force: true }); });
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(HOST_STATE.find(entry => entry.name === "app-surface")?.after, "kept");
  await mkdir(join(directory, "private", "app-agent-chats", "chat"), { recursive: true });
  assert.deepEqual(unlistedHostState({ fleet: state, connector: join(directory, "private") }), []);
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
  const workerSecret = 'worker"\\key\n';
  const escaped = JSON.stringify({ nested: [workerSecret] });
  assert.throws(() => store.appendEvent(owner, escaped, at, [workerSecret]), /contains a secret/u);
  assert.throws(() => store.recordIdempotency(owner, "turn", "escaped", requestHash, () => escaped, [workerSecret]), /contains a secret/u);
  store.recordIdempotency(owner, "turn", "escaped", requestHash, () => escaped);
  assert.throws(() => store.recordIdempotency(owner, "turn", "escaped", requestHash, repeat, [workerSecret]), /contains a secret/u);
  const keyShape = ["hwapp", "v1", "abc"].join("_");
  assert.throws(() => store.appendEvent(owner, JSON.stringify(keyShape), at), /event contains a secret/u);
  const shadowed = `{"value":${JSON.stringify(workerSecret)},"value":"ok"}`, clean = '{"value":"ok"}';
  assert.equal(store.appendEvent(owner, shadowed, at, [workerSecret]), 1);
  assert.equal((store.readEvents(owner, 0) as { events: { eventJson: string }[] }).events[0]?.eventJson, clean);
  assert.equal(store.recordIdempotency(owner, "turn", "shadowed", requestHash, () => shadowed, [workerSecret])?.responseJson, clean);
  assert.equal(store.recordIdempotency(owner, "turn", "shadowed", requestHash, repeat, [workerSecret])?.responseJson, clean);
  assert.throws(() => store.appendEvent(owner, `{"value":"${keyShape}","value":"ok"}`, at), /event contains a secret/u);
  assert.equal(store.sweepEvents(later), 1);
  assert.deepEqual(store.countTurn(appId, 1, new Date(at)), { kind: "counted" });
  store.close();
  store = await openAppSurfaceStore(state);
  assert.equal(store.appendEvent(owner, "{}", later), 2);
  assert.deepEqual(store.readEvents(owner, 1), { kind: "events", events: [{ eventId: 2, eventJson: "{}", createdAt: later }] });
  assert.deepEqual(store.countTurn(appId, 1, new Date(at)), { kind: "limit" });
  assert.deepEqual(store.countTurn(appId, 1, new Date(later)), { kind: "counted" });
  assert.equal(store.addDefinition({ ...definition, definitionVersion: 2, grantVersion: 2, updatedAt: later }, true, 1), true);
  assert.equal(store.addDefinition({ ...definition, definitionVersion: 3 }), false);
  assert.equal(store.addDefinition({ ...definition, definitionVersion: 3, grantVersion: 2 }, false, 1), false);
  assert.equal(store.getConversation(...owner), null);
  store.close();
  store = await openAppSurfaceStore(state);
  assert.equal(store.pendingPurges("worker")[0]?.reason, "grant_narrowed");
  assert.equal(store.completePurge("other", "worker", "chat", later), false);
  assert.equal(store.completePurge(appId, "worker", "chat", later), true);
  assert.deepEqual(store.pendingPurges("worker"), []);
  const recreated = { ...definition, appId: "recreated" };
  assert.equal(store.countTurn(recreated.appId, 1, new Date(at)).kind, "limit");
  assert.equal(store.addDefinition(recreated), true);
  assert.equal(store.deleteApp(recreated.appId, later), true);
  assert.equal(store.getDefinition(recreated.appId), null);
  assert.equal(store.countTurn(recreated.appId, 1, new Date(at)).kind, "limit");
  assert.equal(store.addDefinition(recreated), false);
  assert.equal(store.addDefinition({ ...recreated, definitionVersion: 2 }), true);
  assert.equal(store.addDefinition({ ...recreated, definitionVersion: 3 }, false, 1), false);
  const probe = new DatabaseSync(path);
  try {
    assert.equal(probe.prepare("SELECT count(*) AS count FROM idempotency_keys").get()?.count, 0);
    probe.exec("CREATE TRIGGER reject_orphan AFTER INSERT ON app_definitions BEGIN INSERT INTO event_sequences (conversationId, lastEventId) VALUES ('missing', 1); END");
    assert.throws(() => store.addDefinition({ ...definition, appId: "other" }), /FOREIGN KEY/u);
    probe.exec("BEGIN IMMEDIATE");
    assert.deepEqual(store.readEvents(owner, 0), null);
    probe.exec("ROLLBACK; DROP TABLE app_daily_usage");
    assert.equal(store.countTurn(appId, 1, new Date(later)).kind, "unavailable");
  } finally {
    probe.close();
  }
  store.close();
  closed = true;
  await assert.rejects(openAppSurfaceStore(state), /missing tables/u);
  if (process.platform !== "win32") {
    await chmod(directory, 0o755);
    await assert.rejects(openAppSurfaceStore(join(directory, "shared")), /directory must be private/u);
    assert.deepEqual(await readdir(directory), ["private"]);
  }
}

await withSharedPowerShell(async () => {
  await test("opening a version 4 database adds image usage without changing the version", migrateVersionFour);
  await test("app state keeps ownership, event counters, and pending purges across reopen", reopenAppState);
  await test("managed key last use is throttled and cannot advance after expiry or revocation", async context => {
    const directory = await mkdtemp(join(tmpdir(), "app-surface-managed-"));
    const state = join(directory, "private", "fleet");
    context.after(() => rm(directory, { recursive: true, force: true }));
    const time = (seconds: number) => new Date(Date.UTC(2026, 11, 31, 12, 0, seconds));
    const settings = APP_SETTINGS_SCHEMAS.managedKey.parse({ name: "Test key", expiresAt: time(120).toISOString() });
    const store = await openAppSurfaceStore(state);
    let keyId: string;
    try {
      const minted = mintKey(settings, time(0), record => store.addManagedKey(record));
      assert.ok(minted);
      keyId = minted.keyId;
      assert.equal(store.getManagedKey(keyId)?.lastUsedAt, null);
      assert.equal(store.recordManagedKeyUse("missing", time(0)), false);
      assert.equal(store.recordManagedKeyUse(keyId, time(0)), true);
      assert.equal(store.recordManagedKeyUse(keyId, time(59)), false);
      assert.equal(store.getManagedKey(keyId)?.lastUsedAt, time(0).toISOString());
      assert.equal(store.recordManagedKeyUse(keyId, time(60)), true);
      assert.equal(store.recordManagedKeyUse(keyId, time(120)), false);
      assert.equal(store.revokeManagedKey(keyId, time(120).toISOString()), true);
    } finally { store.close(); }
    const reopened = await openAppSurfaceStore(state);
    try {
      assert.equal(reopened.getManagedKey(keyId)?.revokedAt, time(120).toISOString());
      assert.equal(reopened.getManagedKey(keyId)?.lastUsedAt, time(60).toISOString());
      assert.equal(reopened.editManagedKey(keyId, { ...settings, expiresAt: null }), false);
      assert.equal(reopened.getKey(keyId), null);
      const live = mintKey({ ...settings, expiresAt: null }, time(120), record => reopened.addManagedKey(record));
      assert.ok(live);
      assert.equal(reopened.revokeManagedKey(live.keyId, time(120).toISOString()), true);
      assert.equal(reopened.recordManagedKeyUse(live.keyId, time(121)), false);
      const probe = new DatabaseSync(state + ".app-surface.sqlite");
      try {
        probe.exec("PRAGMA ignore_check_constraints = ON");
        for (const settingsJson of [JSON.stringify({ ...settings, futurePermission: true }), "{"]) {
          const unreadable = mintKey({ ...settings, expiresAt: null }, time(121), record => reopened.addManagedKey(record));
          assert.ok(unreadable);
          assert.equal(reopened.recordManagedKeyUse(unreadable.keyId, time(122)), true);
          probe.prepare("UPDATE managed_app_keys SET settingsJson = ? WHERE keyId = ?").run(settingsJson, unreadable.keyId);
          const list = reopened.listManagedKeys();
          const view = { kind: "unreadable", keyId: unreadable.keyId, createdAt: time(121).toISOString(),
            lastUsedAt: time(122).toISOString(), revokedAt: null };
          assert.deepEqual(list.find(row => row.keyId === unreadable.keyId), view);
          assert.ok(list.some(row => row.keyId === live.keyId && row.kind === "readable"));
          assert.equal(reopened.getManagedKey(unreadable.keyId), null);
          assert.equal(reopened.getKey(unreadable.keyId), null);
          assert.equal(reopened.recordManagedKeyUse(unreadable.keyId, time(182)), false);
          assert.equal(reopened.editManagedKey(unreadable.keyId, { ...settings, expiresAt: null }), true);
          assert.equal(reopened.listManagedKeys().find(row => row.keyId === unreadable.keyId)?.kind, "readable");
          probe.prepare("UPDATE managed_app_keys SET settingsJson = ? WHERE keyId = ?").run(settingsJson, unreadable.keyId);
          assert.equal(reopened.revokeManagedKey(unreadable.keyId, time(183).toISOString()), true);
          assert.deepEqual(reopened.listManagedKeys().find(row => row.keyId === unreadable.keyId),
            { ...view, revokedAt: time(183).toISOString() });
        }
      } finally { probe.close(); }
    } finally { reopened.close(); }
  });
});
