import { chmodSync, lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { APP_SURFACE_SQLITE_SUFFIX } from "@cairn/contract/host-state-list";
import { APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import { isPathInSectionScope, normalizeSectionScope } from "@cairn/corpus-core/section-scope";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity, securePrivateDirectory } from "@cairn/host-service";
import { askTransaction as inTransaction } from "../ask-transaction.ts";
import { openWalStore } from "../director-inbox.ts";
import { carriesSecret, type AppKeyRecord, type DailyTurnCount } from "./auth.ts";

const protectionSchema = "CREATE TABLE corpus_protection (id INTEGER PRIMARY KEY CHECK (id = 1), prefixes TEXT NOT NULL) STRICT; PRAGMA user_version = 4;";
const imageUsageSchema = `CREATE TABLE IF NOT EXISTS conversation_image_usage (
  conversationId TEXT PRIMARY KEY REFERENCES conversations, imageCount INTEGER NOT NULL, encodedBytes INTEGER NOT NULL) STRICT;`;
const digestColumn = "secretSha256 TEXT NOT NULL CHECK (length(secretSha256) = 64 AND secretSha256 NOT GLOB '*[^0-9a-f]*')";
// Keeping managed keys out of app_keys leaves them unusable after a binary rollback.
const managedKeySchema = `CREATE TABLE IF NOT EXISTS managed_app_keys (
  keyId TEXT PRIMARY KEY, ${digestColumn}, settingsJson TEXT NOT NULL CHECK (json_valid(settingsJson)),
  createdAt TEXT NOT NULL, revokedAt TEXT, lastUsedAt TEXT) STRICT;`;
const schema = `
CREATE TABLE corpus_sections (
  sectionId TEXT PRIMARY KEY, name TEXT NOT NULL, allowedPrefixesJson TEXT NOT NULL, includedPathsJson TEXT NOT NULL, excludedPrefixesJson TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL) STRICT;
CREATE TABLE app_definitions (
  appId TEXT NOT NULL, definitionVersion INTEGER NOT NULL, grantVersion INTEGER NOT NULL, definitionJson TEXT NOT NULL,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, deletedAt TEXT, PRIMARY KEY (appId, definitionVersion, grantVersion)) STRICT;
CREATE TABLE app_keys (
  keyId TEXT PRIMARY KEY, appId TEXT NOT NULL, label TEXT NOT NULL,
  ${digestColumn},
  createdAt TEXT NOT NULL, revokedAt TEXT, expiresAt TEXT) STRICT;
CREATE TABLE conversations (
  conversationId TEXT PRIMARY KEY, appId TEXT NOT NULL, appUserId TEXT NOT NULL, definitionVersion INTEGER NOT NULL,
  grantVersion INTEGER NOT NULL, workerNodeId TEXT NOT NULL, sourceHash TEXT, metadataJson TEXT, activeTurnId TEXT,
  lastTurnJson TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, deletedAt TEXT, contextNote TEXT) STRICT;
CREATE INDEX conversations_owner ON conversations (appId, appUserId, deletedAt);
CREATE TABLE event_sequences (conversationId TEXT PRIMARY KEY REFERENCES conversations, lastEventId INTEGER NOT NULL, sweptThrough INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE conversation_events (conversationId TEXT NOT NULL REFERENCES conversations, eventId INTEGER NOT NULL, eventJson TEXT NOT NULL,
  createdAt TEXT NOT NULL, PRIMARY KEY (conversationId, eventId)) STRICT;
CREATE INDEX events_retention ON conversation_events (createdAt);
CREATE TABLE purge_tombstones (conversationId TEXT PRIMARY KEY REFERENCES conversations, appId TEXT NOT NULL, workerNodeId TEXT NOT NULL,
  reason TEXT NOT NULL, createdAt TEXT NOT NULL, completedAt TEXT) STRICT;
CREATE TABLE idempotency_keys (
  appId TEXT NOT NULL, appUserId TEXT NOT NULL, conversationId TEXT NOT NULL REFERENCES conversations,
  operation TEXT NOT NULL, key TEXT NOT NULL, requestSha256 TEXT NOT NULL
    CHECK (length(requestSha256) = 64 AND requestSha256 NOT GLOB '*[^0-9a-f]*'),
  responseJson TEXT NOT NULL, PRIMARY KEY (appId, appUserId, conversationId, operation, key)) STRICT;
CREATE TABLE app_daily_usage (appId TEXT NOT NULL, utcDay TEXT NOT NULL, turnCount INTEGER NOT NULL CHECK (turnCount > 0), PRIMARY KEY (appId, utcDay)) STRICT;
${protectionSchema}`;
type Definition = { appId: string; definitionVersion: number; grantVersion: number; definitionJson: string; createdAt: string; updatedAt: string };
const managedKeySettings = APP_SETTINGS_SCHEMAS.managedKey;
type ManagedKeySettings = ReturnType<typeof managedKeySettings.parse>;
type ManagedKeyRow = { keyId: string; settingsJson: string | null; createdAt: string; revokedAt: string | null; lastUsedAt: string | null };
const managedKeyFields = "keyId, CASE WHEN json_valid(settingsJson) THEN settingsJson END AS settingsJson, createdAt, revokedAt, lastUsedAt";
const lastUseIntervalMilliseconds = 60_000;
function managedKeyView({ settingsJson, ...row }: ManagedKeyRow) {
  const settings = settingsJson === null ? null : managedKeySettings.safeParse(JSON.parse(settingsJson));
  return settings?.success === true ? { ...row, kind: "readable" as const, ...settings.data } : { ...row, kind: "unreadable" as const };
}
type Section = { sectionId: string; name: string; allowedPrefixesJson: string; includedPathsJson: string;
  excludedPrefixesJson: string; createdAt: string; updatedAt: string };
type Owner = [appId: string, appUserId: string, conversationId: string];
type Conversation = { conversationId: string; appId: string; appUserId: string; definitionVersion: number; grantVersion: number;
  workerNodeId: string; sourceHash: string | null; metadataJson: string | null; activeTurnId: string | null;
  lastTurnJson: string | null; createdAt: string; updatedAt: string; deletedAt: string | null; contextNote: string | null };
type PurgeReason = "deleted" | "expired" | "grant_narrowed" | "app_deleted";
type Tombstone = { conversationId: string; appId: string; workerNodeId: string; reason: PurgeReason; createdAt: string };
type EventRow = { eventId: number; eventJson: string; createdAt: string };
type ImageUsage = { imageCount: number; encodedBytes: number };
const owned = "appId = ? AND appUserId = ? AND conversationId = ? AND deletedAt IS NULL";
const definitionFields = "appId, definitionVersion, grantVersion, definitionJson, createdAt, updatedAt";
const eventSweepIntervalMilliseconds = 60 * 60_000, eventRetentionMilliseconds = 24 * eventSweepIntervalMilliseconds;
const imageSweepIntervalMilliseconds = 15 * 60_000, imageIdleMilliseconds = 24 * 60 * 60_000;
const grants = (definition: Definition) => APP_SURFACE_SCHEMAS.appDefinition.parse(JSON.parse(definition.definitionJson)).corpusGrants;
const prefixes = (json: string) => JSON.parse(json) as string[];
const covered = (path: string, rules: readonly string[]) => rules.some(rule => path === rule || path.startsWith(rule + "/"));
const replayableEvent = "NOT (json_extract(eventJson, '$.type') IS 'error' AND json_extract(eventJson, '$.code') IS 'key_revoked')";
function sectionNarrows(previous: Section, next: Section, protectedPrefixes: readonly string[]) {
  const scope = (section: Section, protection = protectedPrefixes) => normalizeSectionScope({
    canonicalNodeId: section.sectionId, allowedPrefixes: prefixes(section.allowedPrefixesJson),
    includedPaths: prefixes(section.includedPathsJson), excludedPrefixes: prefixes(section.excludedPrefixesJson) }, protection, section.sectionId);
  const before = scope(previous), after = scope(next); if (before.kind === "denied") return false;
  const denied = [...before.excludedPrefixes, ...before.protectedPrefixes];
  const excluded = after.kind === "allowed" ? after.excludedPrefixes.filter(path => !covered(path, denied)) : [];
  return before.includedPaths.some(path => isPathInSectionScope(before, path) && !isPathInSectionScope(after, path))
    || before.allowedPrefixes.some(path => {
      const folded = scope(previous, [path]);
      if (folded.kind === "denied" || covered(folded.protectedPrefixes[0]!, denied)) return false;
      return after.kind === "denied" || !covered(path, after.allowedPrefixes)
        || excluded.some(rule => covered(rule, folded.protectedPrefixes) || covered(folded.protectedPrefixes[0]!, [rule]));
    });
}
function checkedJson(json: string, extraSecrets?: readonly string[], kind = "response") {
  if (carriesSecret(json, extraSecrets)) throw new Error(`App surface ${kind} contains a secret`);
  const parsed: unknown = JSON.parse(json), values = [parsed];
  for (const value of values) {
    if (typeof value === "string" && carriesSecret(value, extraSecrets)) throw new Error(`App surface ${kind} contains a secret`);
    if (value !== null && typeof value === "object") for (const [key, child] of Object.entries(value)) values.push(key, child);
  }
  const canonical = JSON.stringify(parsed);
  if (carriesSecret(canonical, extraSecrets)) throw new Error(`App surface ${kind} contains a secret`);
  return canonical;
}
export function migrateAppSurface(db: DatabaseSync): void {
  inTransaction(db, () => {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) db.exec(schema);
    else if (version === 1 || version === 2 || version === 3) {
      if (version === 1) db.exec("ALTER TABLE app_definitions ADD COLUMN deletedAt TEXT");
      if (version < 3) db.exec("ALTER TABLE conversations ADD COLUMN contextNote TEXT");
      db.exec(`ALTER TABLE event_sequences ADD COLUMN sweptThrough INTEGER NOT NULL DEFAULT 0; ${protectionSchema}`);
    } else if (version !== 4) throw new Error("Unsupported app surface database version");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    if ([...schema.matchAll(/^CREATE TABLE (\w+)/gmu)].some(match => !tables.has(match[1]))) throw new Error("App surface database is missing tables");
    db.exec(imageUsageSchema + managedKeySchema);
  });
}

export async function openAppSurfaceStore(statePath: string) {
  const path = resolve(statePath + APP_SURFACE_SQLITE_SUFFIX), directory = dirname(path);
  await securePrivateDirectory(directory);
  const privatePath = async (file: string, kind: "file" | "directory") => {
    const stat = lstatSync(file, { bigint: true });
    return (kind === "directory" ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n) && (process.platform === "win32"
      ? isPrivateNativeReading(await inspectNativeFile(file, kind), file, nativeHandleIdentity(stat))
      : (process.getuid === undefined || stat.uid === BigInt(process.getuid())) && (stat.mode & 0o077n) === 0n);
  };
  if (!await privatePath(directory, "directory")) throw new Error("App surface SQLite directory must be private");
  const files = ["", "-wal", "-shm", "-journal"].map(suffix => path + suffix);
  const exists = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  const existing = new Set(files.filter(exists));
  for (const file of existing) if (!await privatePath(file, "file")) {
    throw new Error("App surface SQLite files must be private");
  }
  const db = openWalStore(path, "app surface", "");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    if (!await privatePath(path, "file")) throw new Error("App surface SQLite file must be private");
    migrateAppSurface(db);
    if (process.platform !== "win32") for (const file of files.filter(file => !existing.has(file) && exists(file))) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("App surface SQLite file must be private");
      chmodSync(file, 0o600);
    }
    return storeOperations(db);
  } catch (error) {
    db.close();
    throw error;
  }
}
function storeOperations(db: DatabaseSync) {
  let turnsRecovered = false, nextEventSweep = 0, nextImageSweep = 0;
  const getConversation = (...owner: Owner) => (db.prepare(`SELECT * FROM conversations WHERE ${owned}`).get(...owner) as Conversation | undefined) ?? null;
  function purge(chat: Conversation, reason: PurgeReason, at: string) {
    db.prepare(`UPDATE conversations SET deletedAt = ?, updatedAt = ?, activeTurnId = NULL, lastTurnJson = NULL, metadataJson = NULL, contextNote = NULL
      WHERE ${owned}`).run(at, at, chat.appId, chat.appUserId, chat.conversationId);
    db.prepare("INSERT INTO purge_tombstones VALUES (?, ?, ?, ?, ?, NULL)").run(chat.conversationId, chat.appId, chat.workerNodeId, reason, at);
    db.prepare("DELETE FROM idempotency_keys WHERE appId = ? AND appUserId = ? AND conversationId = ?").run(chat.appId, chat.appUserId, chat.conversationId);
    db.prepare("DELETE FROM conversation_events WHERE conversationId = ?").run(chat.conversationId);
    db.prepare("DELETE FROM conversation_image_usage WHERE conversationId = ?").run(chat.conversationId);
  }
  function releaseImages(conversationId: string, { imageCount, encodedBytes }: ImageUsage) {
    db.prepare("UPDATE conversation_image_usage SET imageCount = imageCount - ?, encodedBytes = encodedBytes - ? WHERE conversationId = ?")
      .run(imageCount, encodedBytes, conversationId);
  }
  const readProtection = () => db.prepare("SELECT prefixes FROM corpus_protection WHERE id = 1").get() as { prefixes: string } | undefined;
  function narrow(sectionId: string | null, at: string) {
    const definitions = db.prepare(`SELECT ${definitionFields} FROM app_definitions WHERE deletedAt IS NULL ORDER BY definitionVersion DESC, grantVersion DESC`).all() as Definition[];
    const affected = definitions.filter(row => grants(row).some(grant => sectionId === null || grant.sectionId === sectionId));
    for (const appId of new Set(affected.map(row => row.appId))) {
      const latest = definitions.find(row => row.appId === appId)!;
      db.prepare("INSERT INTO app_definitions VALUES (?, ?, ?, ?, ?, ?, NULL)")
        .run(appId, latest.definitionVersion, latest.grantVersion + 1, latest.definitionJson, latest.createdAt, at);
      const chats = db.prepare("SELECT * FROM conversations WHERE appId = ? AND deletedAt IS NULL").all(appId) as Conversation[];
      for (const chat of chats) if (affected.some(row => row.appId === appId && row.definitionVersion === chat.definitionVersion
        && row.grantVersion === chat.grantVersion)) purge(chat, "grant_narrowed", at);
    }
  }
  return {
    close: () => db.close(),
    putSection: (section: Section) => inTransaction(db, () => {
      const previous = db.prepare("SELECT * FROM corpus_sections WHERE sectionId = ?").get(section.sectionId) as Section | undefined;
      db.prepare(`INSERT INTO corpus_sections VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (sectionId) DO UPDATE SET
        name = excluded.name, allowedPrefixesJson = excluded.allowedPrefixesJson, includedPathsJson = excluded.includedPathsJson,
        excludedPrefixesJson = excluded.excludedPrefixesJson, updatedAt = excluded.updatedAt`).run(
        section.sectionId, section.name, section.allowedPrefixesJson, section.includedPathsJson, section.excludedPrefixesJson, section.createdAt, section.updatedAt);
      if (previous !== undefined && sectionNarrows(previous, section, prefixes(readProtection()?.prefixes ?? "[]"))) narrow(section.sectionId, section.updatedAt);
    }),
    listSections: () => db.prepare("SELECT * FROM corpus_sections ORDER BY sectionId").all() as Section[],
    deleteSection: (sectionId: string, at = new Date().toISOString()) => inTransaction(db, () => {
      if (db.prepare("DELETE FROM corpus_sections WHERE sectionId = ?").run(sectionId).changes === 0) return false;
      narrow(sectionId, at); return true;
    }),
    syncProtectedPrefixes: (next: readonly string[], at: string) => inTransaction(db, () => {
      const normalized = normalizeSectionScope({ canonicalNodeId: "host", allowedPrefixes: ["scope"] }, next, "host");
      if (normalized.kind === "denied") throw new Error("Invalid protected prefixes");
      const { protectedPrefixes: rules } = normalized, saved = readProtection(), previous = prefixes(saved?.prefixes ?? "[]");
      if (saved !== undefined && (rules.some(path => !covered(path, previous)) || (rules.length === 0 && previous.length > 0))) narrow(null, at);
      db.prepare("INSERT INTO corpus_protection VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET prefixes = excluded.prefixes").run(JSON.stringify(rules));
    }),
    addDefinition(input: Omit<Definition, "grantVersion"> & { grantVersion?: number }, narrowsGrants = false, expectedDefinitionVersion?: number) {
      return inTransaction(db, () => {
        const current = db.prepare("SELECT definitionVersion, grantVersion, deletedAt FROM app_definitions WHERE appId = ? ORDER BY definitionVersion DESC, grantVersion DESC LIMIT 1").get(input.appId);
        const definition = { ...input, grantVersion: input.grantVersion ?? Number(current?.grantVersion ?? 1) + Number(narrowsGrants) };
        if ((expectedDefinitionVersion !== undefined && (current?.deletedAt !== null || current.definitionVersion !== expectedDefinitionVersion)) ||
            (current !== undefined && (definition.definitionVersion <= Number(current.definitionVersion) || definition.grantVersion < Number(current.grantVersion))) ||
            (narrowsGrants && current?.grantVersion === definition.grantVersion)) return false;
        db.prepare("INSERT INTO app_definitions VALUES (?, ?, ?, ?, ?, ?, NULL)").run(
          definition.appId, definition.definitionVersion, definition.grantVersion, definition.definitionJson, definition.createdAt, definition.updatedAt);
        if (!narrowsGrants) return true;
        const chats = db.prepare("SELECT * FROM conversations WHERE appId = ? AND grantVersion < ? AND deletedAt IS NULL").all(
          definition.appId, definition.grantVersion) as Conversation[];
        for (const chat of chats) purge(chat, "grant_narrowed", definition.updatedAt);
        return true;
      });
    },
    listDefinitions: () => db.prepare(`SELECT ${definitionFields} FROM app_definitions WHERE deletedAt IS NULL ORDER BY appId, definitionVersion DESC, grantVersion DESC`).all() as Definition[],
    getDefinition(appId: string, definitionVersion?: number, grantVersion?: number) {
      return (db.prepare(`SELECT ${definitionFields} FROM app_definitions WHERE appId = ? AND deletedAt IS NULL AND definitionVersion = coalesce(?, definitionVersion)
        AND grantVersion = coalesce(?, grantVersion) ORDER BY definitionVersion DESC, grantVersion DESC LIMIT 1`).get(
        appId, definitionVersion ?? null, grantVersion ?? null) as Definition | undefined) ?? null;
    },
    addKey(key: AppKeyRecord) {
      return db.prepare(`INSERT INTO app_keys SELECT ?, ?, ?, ?, ?, NULL, ?
        WHERE EXISTS (SELECT 1 FROM app_definitions WHERE appId = ? AND deletedAt IS NULL)`).run(
        key.keyId, key.appId, key.label, key.secretSha256, key.createdAt, key.expiresAt, key.appId).changes !== 0;
    },
    getKey: (keyId: string) => (db.prepare("SELECT * FROM app_keys WHERE keyId = ?").get(keyId) as (AppKeyRecord & { revokedAt: string | null }) | undefined) ?? null,
    listKeys: (appId: string) => db.prepare("SELECT keyId, appId, label, createdAt, revokedAt, expiresAt FROM app_keys WHERE appId = ?").all(appId) as
      (Omit<AppKeyRecord, "secretSha256"> & { revokedAt: string | null })[],
    revokeKey: (appId: string, keyId: string, at: string) =>
      db.prepare("UPDATE app_keys SET revokedAt = ? WHERE appId = ? AND keyId = ? AND revokedAt IS NULL").run(at, appId, keyId).changes !== 0,
    addManagedKey({ keyId, secretSha256, createdAt, ...settings }: ManagedKeySettings & Pick<AppKeyRecord, "keyId" | "secretSha256" | "createdAt">) {
      return db.prepare("INSERT INTO managed_app_keys (keyId, secretSha256, settingsJson, createdAt) VALUES (?, ?, ?, ?)")
        .run(keyId, secretSha256, JSON.stringify(managedKeySettings.parse(settings)), createdAt).changes === 1;
    },
    getManagedKey(keyId: string) {
      const row = db.prepare(`SELECT ${managedKeyFields}, secretSha256 FROM managed_app_keys WHERE keyId = ?`).get(keyId) as
        (ManagedKeyRow & { secretSha256: string }) | undefined;
      if (row === undefined) return null;
      const { secretSha256, ...view } = row;
      const key = managedKeyView(view);
      return key.kind === "unreadable" ? null : { ...key, secretSha256 };
    },
    listManagedKeys: () => (db.prepare(`SELECT ${managedKeyFields} FROM managed_app_keys ORDER BY createdAt, keyId`).all() as ManagedKeyRow[])
      .map(managedKeyView),
    editManagedKey: (keyId: string, settings: ManagedKeySettings) =>
      db.prepare("UPDATE managed_app_keys SET settingsJson = ? WHERE keyId = ? AND revokedAt IS NULL")
        .run(JSON.stringify(managedKeySettings.parse(settings)), keyId).changes === 1,
    revokeManagedKey: (keyId: string, at: string) =>
      db.prepare("UPDATE managed_app_keys SET revokedAt = ? WHERE keyId = ? AND revokedAt IS NULL").run(at, keyId).changes === 1,
    recordManagedKeyUse(keyId: string, now: Date) {
      return inTransaction(db, () => {
        const key = this.getManagedKey(keyId);
        if (key === null || key.revokedAt !== null || (key.expiresAt !== null && Date.parse(key.expiresAt) <= now.getTime())) return false;
        const cutoff = new Date(now.getTime() - lastUseIntervalMilliseconds).toISOString();
        return db.prepare("UPDATE managed_app_keys SET lastUsedAt = ? WHERE keyId = ? AND (lastUsedAt IS NULL OR lastUsedAt <= ?)")
          .run(now.toISOString(), keyId, cutoff).changes === 1;
      });
    },
    getConversation,
    purgeNode(owner: Owner) {
      return db.prepare(`SELECT workerNodeId FROM conversations JOIN purge_tombstones USING (conversationId, appId, workerNodeId)
        WHERE conversations.appId = ? AND appUserId = ? AND conversationId = ? AND deletedAt IS NOT NULL AND completedAt IS NULL`).get(...owner)?.workerNodeId as string | undefined;
    },
    recoverTurns(at: string): void {
      if (turnsRecovered) return;
      const orphaned = db.prepare("SELECT * FROM conversations WHERE activeTurnId IS NOT NULL AND deletedAt IS NULL").all() as
        (Conversation & { activeTurnId: string })[];
      for (const { appId, appUserId, conversationId, activeTurnId: turnId, updatedAt } of orphaned) this.appendEvent([appId, appUserId, conversationId],
        JSON.stringify({ type: "turn_done", turnId, reason: "failed" }), at, undefined, { turnId, status: "failed" }, updatedAt);
      turnsRecovered = true;
    },
    listConversations: (appId: string, appUserId: string) => db.prepare(
      "SELECT * FROM conversations WHERE appId = ? AND appUserId = ? AND deletedAt IS NULL ORDER BY createdAt, conversationId").all(appId, appUserId) as Conversation[],
    operatorConversations: () => db.prepare(`SELECT appId, appUserId, conversationId, workerNodeId, activeTurnId, updatedAt
      FROM conversations WHERE deletedAt IS NULL ORDER BY createdAt, conversationId`).all() as Pick<Conversation, "appId" | "appUserId" | "conversationId" | "workerNodeId" | "activeTurnId" | "updatedAt">[],
    purgeConversations: (appId: string, appUserId: string | null, at: string) => inTransaction(db, () => {
      const chats = db.prepare("SELECT * FROM conversations WHERE appId = ? AND appUserId = coalesce(?, appUserId) AND deletedAt IS NULL").all(appId, appUserId) as Conversation[];
      for (const chat of chats) purge(chat, "deleted", at);
      return chats.length;
    }),
    addConversation(chat: Omit<Conversation, "deletedAt" | "lastTurnJson" | "activeTurnId" | "contextNote"> & { contextNote?: string | null }) {
      return db.prepare(`INSERT INTO conversations SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?
        WHERE (?, ?) = (SELECT definitionVersion, grantVersion FROM app_definitions WHERE appId = ? AND deletedAt IS NULL
          ORDER BY definitionVersion DESC, grantVersion DESC LIMIT 1)`).run(chat.conversationId, chat.appId, chat.appUserId, chat.definitionVersion,
        chat.grantVersion, chat.workerNodeId, chat.sourceHash, chat.metadataJson, chat.createdAt, chat.updatedAt, chat.contextNote ?? null,
        chat.definitionVersion, chat.grantVersion, chat.appId).changes !== 0;
    },
    activeTurnCounts(appId: string) {
      const row = db.prepare(`SELECT count(CASE WHEN appId = ? THEN 1 END) AS app, count(*) AS total
        FROM conversations WHERE deletedAt IS NULL AND activeTurnId IS NOT NULL`).get(appId);
      return [Number(row?.app), Number(row?.total)] as const;
    },
    eventTurnId(owner: Owner, type: "tool_call" | "question", id: string) {
      return db.prepare(`SELECT json_extract(eventJson, '$.turnId') AS turnId FROM conversation_events
        WHERE conversationId = (SELECT conversationId FROM conversations WHERE ${owned}) AND json_extract(eventJson, '$.type') = ?
        AND json_extract(eventJson, ?) = ? ORDER BY eventId DESC LIMIT 1`).get(...owner, type, type === "tool_call" ? "$.callId" : "$.questionId", id)?.turnId as string | undefined;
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
        return db.prepare("UPDATE app_definitions SET deletedAt = ?, definitionJson = '{}' WHERE appId = ? AND deletedAt IS NULL").run(at, appId).changes !== 0;
      });
    },
    pendingPurges: (workerNodeId?: string) => db.prepare(
      "SELECT * FROM purge_tombstones WHERE workerNodeId = coalesce(?, workerNodeId) AND completedAt IS NULL ORDER BY createdAt").all(workerNodeId ?? null) as Tombstone[],
    completePurge: (appId: string, workerNodeId: string, conversationId: string, at: string) => db.prepare(
      "UPDATE purge_tombstones SET completedAt = ? WHERE appId = ? AND workerNodeId = ? AND conversationId = ? AND completedAt IS NULL"
    ).run(at, appId, workerNodeId, conversationId).changes !== 0,
    appendEvent(owner: Owner, eventJson: string, createdAt: string, extraSecrets?: readonly string[],
      terminal?: { turnId: string; status: "completed" | "tool_ended_turn" | "stopped" | "failed" }, updatedAt = createdAt) {
      return inTransaction(db, () => {
        if (getConversation(...owner) === null) return null;
        const canonical = checkedJson(eventJson, extraSecrets, "event");
        if (terminal !== undefined && db.prepare(`UPDATE conversations SET activeTurnId = NULL, lastTurnJson = ?, updatedAt = ?
          WHERE ${owned} AND activeTurnId = ?`).run(JSON.stringify({ ...terminal, finishedAt: createdAt }),
          updatedAt, ...owner, terminal.turnId).changes === 0) return null;
        const conversationId = owner[2];
        const sequence = db.prepare(`INSERT INTO event_sequences (conversationId, lastEventId) VALUES (?, 1) ON CONFLICT (conversationId)
          DO UPDATE SET lastEventId = lastEventId + 1 RETURNING lastEventId`).get(conversationId) as { lastEventId: number };
        db.prepare("INSERT INTO conversation_events VALUES (?, ?, ?, ?)").run(conversationId, sequence.lastEventId, canonical, createdAt);
        return sequence.lastEventId;
      });
    },
    readEvents(owner: Owner, afterEventId: number) {
      const rows = db.prepare(`SELECT events.eventId, events.eventJson, events.createdAt,
        (? > 0 AND ? < sequence.sweptThrough) AS expired
        FROM (SELECT conversationId FROM conversations WHERE ${owned}) AS chat
        LEFT JOIN event_sequences AS sequence USING (conversationId)
        LEFT JOIN conversation_events AS events ON events.conversationId = chat.conversationId AND events.eventId > ? AND ${replayableEvent}
        ORDER BY events.eventId`).all(afterEventId, afterEventId, ...owner, afterEventId);
      if (rows.length === 0) return null;
      if (rows[0]?.expired === 1) return { kind: "cursor_expired" as const };
      return { kind: "events" as const, events: rows.flatMap(({ eventId, eventJson, createdAt }) => eventId === null ? [] : [{ eventId, eventJson, createdAt } as EventRow]) };
    },
    sweepEvents: (before: string) => inTransaction(db, () => {
      db.prepare(`UPDATE event_sequences SET sweptThrough = max(sweptThrough, expired.eventId)
        FROM (SELECT conversationId, max(eventId) AS eventId FROM conversation_events WHERE createdAt < ? AND ${replayableEvent} GROUP BY conversationId) AS expired
        WHERE event_sequences.conversationId = expired.conversationId`).run(before);
      return db.prepare("DELETE FROM conversation_events WHERE createdAt < ?").run(before).changes;
    }),
    sweepExpiredEvents(now: Date) {
      const time = now.getTime(); if (time < nextEventSweep) return;
      this.sweepEvents(new Date(time - eventRetentionMilliseconds).toISOString());
      nextEventSweep = time + eventSweepIntervalMilliseconds;
    },
    sweepIdleImageConversations(now: Date) {
      const time = now.getTime();
      if (time < nextImageSweep) return 0;
      const at = now.toISOString(), before = new Date(time - imageIdleMilliseconds).toISOString();
      this.recoverTurns(at);
      const expired = inTransaction(db, () => {
        const chats = db.prepare(`SELECT chat.*, definition.definitionJson FROM conversations AS chat
          JOIN app_definitions AS definition USING (appId, definitionVersion, grantVersion)
          WHERE chat.deletedAt IS NULL AND chat.activeTurnId IS NULL AND chat.updatedAt < ?
            AND definition.deletedAt IS NULL
            AND CASE WHEN json_valid(definitionJson) THEN json_type(definitionJson, '$.images') = 'object' ELSE 0 END`)
          .all(before) as (Conversation & { definitionJson: string })[];
        let count = 0;
        for (const chat of chats) {
          const pinned = APP_SURFACE_SCHEMAS.appDefinition.safeParse(JSON.parse(chat.definitionJson));
          if (!pinned.success || pinned.data.images === undefined) continue;
          purge(chat, "expired", at); count++;
        }
        return count;
      });
      nextImageSweep = time + imageSweepIntervalMilliseconds;
      return expired;
    },
    reserveImages(conversationId: string, usage: ImageUsage, limits: { maxImagesPerConversation: number; maxEncodedImageBytesPerConversation: number }) {
      return db.prepare(`INSERT INTO conversation_image_usage SELECT ?, ?, ? WHERE ? <= ? AND ? <= ?
        ON CONFLICT (conversationId) DO UPDATE SET imageCount = imageCount + excluded.imageCount, encodedBytes = encodedBytes + excluded.encodedBytes
        WHERE imageCount + excluded.imageCount <= ? AND encodedBytes + excluded.encodedBytes <= ?`).run(
        conversationId, usage.imageCount, usage.encodedBytes, usage.imageCount, limits.maxImagesPerConversation,
        usage.encodedBytes, limits.maxEncodedImageBytesPerConversation, limits.maxImagesPerConversation,
        limits.maxEncodedImageBytesPerConversation).changes !== 0;
    },
    releaseImages,
    recordIdempotency(owner: Owner, operation: string, key: string, requestSha256: string, respond: () => string | null, extraSecrets?: readonly string[]) {
      return inTransaction(db, () => {
        if (getConversation(...owner) === null) return null;
        const previous = db.prepare(`SELECT requestSha256, responseJson FROM idempotency_keys
          WHERE appId = ? AND appUserId = ? AND conversationId = ? AND operation = ? AND key = ?`).get(...owner, operation, key);
        if (previous !== undefined) return previous.requestSha256 === requestSha256
          ? { kind: "replay" as const, responseJson: checkedJson(previous.responseJson as string, extraSecrets) } : { kind: "conflict" as const };
        const response = respond();
      if (response === null) return null;
      const responseJson = checkedJson(response, extraSecrets);
        db.prepare("INSERT INTO idempotency_keys VALUES (?, ?, ?, ?, ?, ?, ?)").run(...owner, operation, key, requestSha256, responseJson);
        return { kind: "recorded" as const, responseJson };
      });
    },
    forgetIdempotency(owner: Owner, operation: string, key: string, hash: string, unusedImages?: ImageUsage) {
      inTransaction(db, () => {
        const deleted = db.prepare(`DELETE FROM idempotency_keys WHERE appId = ? AND appUserId = ? AND conversationId = ?
          AND operation = ? AND key = ? AND requestSha256 = ?`).run(...owner, operation, key, hash);
        if (deleted.changes !== 0 && unusedImages !== undefined) releaseImages(owner[2], unusedImages);
      });
    },
    countTurn(appId: string, limit: number, now: Date): DailyTurnCount {
      if (!Number.isSafeInteger(limit) || limit <= 0) return { kind: "limit" };
      try {
        // The check and increment must share one SQLite write.
        const result = db.prepare(`INSERT INTO app_daily_usage SELECT ?, ?, 1
          WHERE EXISTS (SELECT 1 FROM app_definitions WHERE appId = ? AND deletedAt IS NULL)
          ON CONFLICT (appId, utcDay) DO UPDATE SET turnCount = turnCount + 1 WHERE turnCount < ?`).run(
          appId, now.toISOString().slice(0, 10), appId, limit);
        return { kind: result.changes === 0 ? "limit" : "counted" };
      } catch (error) {
        return { kind: "unavailable", error };
      }
    },
  };
}
