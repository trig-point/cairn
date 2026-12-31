import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { APP_SURFACE_SQLITE_SUFFIX } from "@cairn/contract/host-state-list";
import { inspectNativeFile, isPrivateNativeReading, securePrivateDirectory } from "@cairn/host-service";
import { askTransaction as inTransaction } from "../ask-transaction.ts";
import { openWalStore } from "../director-inbox.ts";
import { carriesSecret } from "./auth.ts";

const schema = `
CREATE TABLE corpus_sections (
  sectionId TEXT PRIMARY KEY, name TEXT NOT NULL, allowedPrefixesJson TEXT NOT NULL,
  includedPathsJson TEXT NOT NULL, excludedPrefixesJson TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
) STRICT;
CREATE TABLE app_definitions (
  appId TEXT NOT NULL, definitionVersion INTEGER NOT NULL, grantVersion INTEGER NOT NULL, definitionJson TEXT NOT NULL,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, PRIMARY KEY (appId, definitionVersion, grantVersion)
) STRICT;
CREATE TABLE app_keys (
  keyId TEXT PRIMARY KEY, appId TEXT NOT NULL, label TEXT NOT NULL,
  secretSha256 TEXT NOT NULL CHECK (length(secretSha256) = 64 AND secretSha256 NOT GLOB '*[^0-9a-f]*'),
  createdAt TEXT NOT NULL, revokedAt TEXT, expiresAt TEXT
) STRICT;
CREATE TABLE conversations (
  conversationId TEXT PRIMARY KEY, appId TEXT NOT NULL, appUserId TEXT NOT NULL, definitionVersion INTEGER NOT NULL,
  grantVersion INTEGER NOT NULL, workerNodeId TEXT NOT NULL, sourceHash TEXT, metadataJson TEXT, activeTurnId TEXT,
  lastTurnJson TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, deletedAt TEXT
) STRICT;
CREATE INDEX conversations_owner ON conversations (appId, appUserId, deletedAt);
CREATE TABLE event_sequences (
  conversationId TEXT PRIMARY KEY REFERENCES conversations, lastEventId INTEGER NOT NULL
) STRICT;
CREATE TABLE conversation_events (
  conversationId TEXT NOT NULL REFERENCES conversations, eventId INTEGER NOT NULL, eventJson TEXT NOT NULL,
  createdAt TEXT NOT NULL, PRIMARY KEY (conversationId, eventId)
) STRICT;
CREATE INDEX events_retention ON conversation_events (createdAt);
CREATE TABLE purge_tombstones (
  conversationId TEXT PRIMARY KEY REFERENCES conversations, appId TEXT NOT NULL, workerNodeId TEXT NOT NULL,
  reason TEXT NOT NULL, createdAt TEXT NOT NULL, completedAt TEXT
) STRICT;
CREATE TABLE idempotency_keys (
  appId TEXT NOT NULL, appUserId TEXT NOT NULL, conversationId TEXT NOT NULL REFERENCES conversations,
  operation TEXT NOT NULL, key TEXT NOT NULL, requestSha256 TEXT NOT NULL
    CHECK (length(requestSha256) = 64 AND requestSha256 NOT GLOB '*[^0-9a-f]*'),
  responseJson TEXT NOT NULL, PRIMARY KEY (appId, appUserId, conversationId, operation, key)
) STRICT;
CREATE TABLE app_daily_usage (
  appId TEXT NOT NULL, utcDay TEXT NOT NULL, turnCount INTEGER NOT NULL CHECK (turnCount > 0), PRIMARY KEY (appId, utcDay)
) STRICT;
PRAGMA user_version = 1;`;

type Definition = {
  appId: string; definitionVersion: number; grantVersion: number; definitionJson: string; createdAt: string; updatedAt: string;
};
type Section = {
  sectionId: string; name: string; allowedPrefixesJson: string; includedPathsJson: string;
  excludedPrefixesJson: string; createdAt: string; updatedAt: string;
};
type Key = { keyId: string; appId: string; label: string; secretSha256: string; createdAt: string; expiresAt: string | null };
type Owner = [appId: string, appUserId: string, conversationId: string];
type Conversation = {
  conversationId: string; appId: string; appUserId: string; definitionVersion: number; grantVersion: number;
  workerNodeId: string; sourceHash: string | null; metadataJson: string | null; activeTurnId: string | null;
  lastTurnJson: string | null; createdAt: string; updatedAt: string; deletedAt: string | null;
};
type PurgeReason = "deleted" | "expired" | "grant_narrowed" | "app_deleted";
type Tombstone = { conversationId: string; appId: string; workerNodeId: string; reason: PurgeReason; createdAt: string };
type EventRow = { eventId: number; eventJson: string; createdAt: string };
const owned = "appId = ? AND appUserId = ? AND conversationId = ? AND deletedAt IS NULL";

export async function openAppSurfaceStore(statePath: string) {
  const path = resolve(statePath + APP_SURFACE_SQLITE_SUFFIX);
  await securePrivateDirectory(dirname(path));
  for (const file of [path, path + "-wal", path + "-shm", path + "-journal"]) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform === "win32"
      ? !isPrivateNativeReading(await inspectNativeFile(file, "file"), file)
      : stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) {
      throw new Error("App surface SQLite files must be private");
    }
  }
  const db = openWalStore(path, "app surface", "");
  try {
    inTransaction(db, () => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) db.exec(schema);
      else if (version !== 1) throw new Error("Unsupported app surface database version");
    });
    return storeOperations(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function storeOperations(db: DatabaseSync) {
  const getConversation = (...owner: Owner) => (db.prepare(`SELECT * FROM conversations WHERE ${owned}`).get(...owner) as Conversation | undefined) ?? null;
  function purge(chat: Conversation, reason: PurgeReason, at: string) {
    db.prepare(`UPDATE conversations SET deletedAt = ?, updatedAt = ?, activeTurnId = NULL, lastTurnJson = NULL, metadataJson = NULL
      WHERE ${owned}`).run(at, at, chat.appId, chat.appUserId, chat.conversationId);
    db.prepare("INSERT INTO purge_tombstones VALUES (?, ?, ?, ?, ?, NULL)").run(chat.conversationId, chat.appId, chat.workerNodeId, reason, at);
    db.prepare("DELETE FROM idempotency_keys WHERE appId = ? AND appUserId = ? AND conversationId = ?").run(chat.appId, chat.appUserId, chat.conversationId);
    db.prepare("DELETE FROM conversation_events WHERE conversationId = ?").run(chat.conversationId);
  }
  return {
    close: () => db.close(),
    putSection(section: Section) {
      db.prepare(`INSERT INTO corpus_sections VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (sectionId) DO UPDATE SET
        name = excluded.name, allowedPrefixesJson = excluded.allowedPrefixesJson, includedPathsJson = excluded.includedPathsJson,
        excludedPrefixesJson = excluded.excludedPrefixesJson, updatedAt = excluded.updatedAt`).run(
        section.sectionId, section.name, section.allowedPrefixesJson, section.includedPathsJson, section.excludedPrefixesJson, section.createdAt, section.updatedAt);
    },
    listSections: () => db.prepare("SELECT * FROM corpus_sections ORDER BY sectionId").all() as Section[],
    deleteSection: (sectionId: string) => db.prepare("DELETE FROM corpus_sections WHERE sectionId = ?").run(sectionId).changes !== 0,
    addDefinition(definition: Definition, narrowsGrants = false) {
      inTransaction(db, () => {
        db.prepare("INSERT INTO app_definitions VALUES (?, ?, ?, ?, ?, ?)").run(
          definition.appId, definition.definitionVersion, definition.grantVersion, definition.definitionJson, definition.createdAt, definition.updatedAt);
        if (!narrowsGrants) return;
        const chats = db.prepare("SELECT * FROM conversations WHERE appId = ? AND grantVersion < ? AND deletedAt IS NULL").all(
          definition.appId, definition.grantVersion) as Conversation[];
        for (const chat of chats) purge(chat, "grant_narrowed", definition.updatedAt);
      });
    },
    listDefinitions: () => db.prepare("SELECT * FROM app_definitions ORDER BY appId, definitionVersion DESC, grantVersion DESC").all() as Definition[],
    getDefinition(appId: string, definitionVersion?: number, grantVersion?: number) {
      return (db.prepare(`SELECT * FROM app_definitions WHERE appId = ? AND definitionVersion = coalesce(?, definitionVersion)
        AND grantVersion = coalesce(?, grantVersion) ORDER BY definitionVersion DESC, grantVersion DESC LIMIT 1`).get(
        appId, definitionVersion ?? null, grantVersion ?? null) as Definition | undefined) ?? null;
    },
    addKey(key: Key) {
      return db.prepare(`INSERT INTO app_keys SELECT ?, ?, ?, ?, ?, NULL, ?
        WHERE EXISTS (SELECT 1 FROM app_definitions WHERE appId = ?)`).run(
        key.keyId, key.appId, key.label, key.secretSha256, key.createdAt, key.expiresAt, key.appId).changes !== 0;
    },
    getKey: (keyId: string) => (db.prepare("SELECT * FROM app_keys WHERE keyId = ?").get(keyId) as (Key & { revokedAt: string | null }) | undefined) ?? null,
    listKeys: (appId: string) => db.prepare("SELECT keyId, appId, label, createdAt, revokedAt, expiresAt FROM app_keys WHERE appId = ?").all(appId) as
      (Omit<Key, "secretSha256"> & { revokedAt: string | null })[],
    revokeKey: (appId: string, keyId: string, at: string) =>
      db.prepare("UPDATE app_keys SET revokedAt = ? WHERE appId = ? AND keyId = ? AND revokedAt IS NULL").run(at, appId, keyId).changes !== 0,
    getConversation,
    listConversations: (appId: string, appUserId: string) => db.prepare(
      "SELECT * FROM conversations WHERE appId = ? AND appUserId = ? AND deletedAt IS NULL ORDER BY createdAt, conversationId").all(appId, appUserId) as Conversation[],
    addConversation(chat: Omit<Conversation, "deletedAt" | "lastTurnJson" | "activeTurnId">) {
      return db.prepare(`INSERT INTO conversations SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL
        WHERE (?, ?) = (SELECT definitionVersion, grantVersion FROM app_definitions WHERE appId = ?
          ORDER BY definitionVersion DESC, grantVersion DESC LIMIT 1)`).run(chat.conversationId, chat.appId, chat.appUserId, chat.definitionVersion,
        chat.grantVersion, chat.workerNodeId, chat.sourceHash, chat.metadataJson, chat.createdAt, chat.updatedAt,
        chat.definitionVersion, chat.grantVersion, chat.appId).changes !== 0;
    },
    updateTurn(owner: Owner, expected: string | null, active: string | null, lastTurnJson: string | null, at: string) {
      return db.prepare(`UPDATE conversations SET activeTurnId = ?, lastTurnJson = ?, updatedAt = ?
        WHERE ${owned} AND activeTurnId IS ?`).run(active, lastTurnJson, at, ...owner, expected).changes !== 0;
    },
    deleteConversation(owner: Owner, reason: PurgeReason, at: string) {
      return inTransaction(db, () => {
        const chat = getConversation(...owner);
        if (chat === null) return false;
        purge(chat, reason, at);
        return true;
      });
    },
    deleteApp(appId: string, at: string) {
      return inTransaction(db, () => {
        const chats = db.prepare("SELECT * FROM conversations WHERE appId = ? AND deletedAt IS NULL").all(appId) as Conversation[];
        for (const chat of chats) purge(chat, "app_deleted", at);
        db.prepare("UPDATE app_keys SET revokedAt = ? WHERE appId = ? AND revokedAt IS NULL").run(at, appId);
        return db.prepare("DELETE FROM app_definitions WHERE appId = ?").run(appId).changes !== 0;
      });
    },
    pendingPurges: (workerNodeId: string) => db.prepare(
      "SELECT * FROM purge_tombstones WHERE workerNodeId = ? AND completedAt IS NULL ORDER BY createdAt").all(workerNodeId) as Tombstone[],
    completePurge: (appId: string, workerNodeId: string, conversationId: string, at: string) => db.prepare(
      "UPDATE purge_tombstones SET completedAt = ? WHERE appId = ? AND workerNodeId = ? AND conversationId = ? AND completedAt IS NULL"
    ).run(at, appId, workerNodeId, conversationId).changes !== 0,
    appendEvent(owner: Owner, eventJson: string, createdAt: string, extraSecrets?: readonly string[]) {
      return inTransaction(db, () => {
        if (getConversation(...owner) === null) return null;
        if (carriesSecret(eventJson, extraSecrets)) throw new Error("App surface event contains a secret");
        const conversationId = owner[2];
        const sequence = db.prepare(`INSERT INTO event_sequences VALUES (?, 1) ON CONFLICT (conversationId)
          DO UPDATE SET lastEventId = lastEventId + 1 RETURNING lastEventId`).get(conversationId) as { lastEventId: number };
        db.prepare("INSERT INTO conversation_events VALUES (?, ?, ?, ?)").run(conversationId, sequence.lastEventId, eventJson, createdAt);
        return sequence.lastEventId;
      });
    },
    readEvents(owner: Owner, afterEventId: number) {
      return inTransaction(db, () => {
        if (getConversation(...owner) === null) return null;
        const conversationId = owner[2];
        const cursor = db.prepare("SELECT lastEventId FROM event_sequences WHERE conversationId = ?").get(conversationId);
        if (afterEventId > 0 && cursor !== undefined && afterEventId <= Number(cursor.lastEventId) &&
          db.prepare("SELECT 1 FROM conversation_events WHERE conversationId = ? AND eventId = ?").get(conversationId, afterEventId) === undefined) {
          return { kind: "cursor_expired" as const };
        }
        return { kind: "events" as const, events: db.prepare(
          "SELECT eventId, eventJson, createdAt FROM conversation_events WHERE conversationId = ? AND eventId > ? ORDER BY eventId"
        ).all(conversationId, afterEventId) as EventRow[] };
      });
    },
    sweepEvents: (before: string) => db.prepare("DELETE FROM conversation_events WHERE createdAt < ?").run(before).changes,
    recordIdempotency(owner: Owner, operation: string, key: string, requestSha256: string, respond: () => string) {
      return inTransaction(db, () => {
        if (getConversation(...owner) === null) return null;
        const previous = db.prepare(`SELECT requestSha256, responseJson FROM idempotency_keys
          WHERE appId = ? AND appUserId = ? AND conversationId = ? AND operation = ? AND key = ?`).get(...owner, operation, key);
        if (previous !== undefined) return previous.requestSha256 === requestSha256
          ? { kind: "replay" as const, responseJson: previous.responseJson as string } : { kind: "conflict" as const };
        const responseJson = respond();
        db.prepare("INSERT INTO idempotency_keys VALUES (?, ?, ?, ?, ?, ?, ?)").run(...owner, operation, key, requestSha256, responseJson);
        return { kind: "recorded" as const, responseJson };
      });
    },
    countTurn(appId: string, limit: number, now: Date) {
      if (!Number.isSafeInteger(limit) || limit <= 0) return { kind: "limit" as const };
      try {
        // The check and increment must share one SQLite write.
        const result = db.prepare(`INSERT INTO app_daily_usage SELECT ?, ?, 1
          WHERE EXISTS (SELECT 1 FROM app_definitions WHERE appId = ?)
          ON CONFLICT (appId, utcDay) DO UPDATE SET turnCount = turnCount + 1 WHERE turnCount < ?`).run(
          appId, now.toISOString().slice(0, 10), appId, limit);
        return { kind: result.changes === 0 ? "limit" as const : "counted" as const };
      } catch (error) {
        return { kind: "unavailable" as const, error };
      }
    },
  };
}

export type AppSurfaceStore = Awaited<ReturnType<typeof openAppSurfaceStore>>;
