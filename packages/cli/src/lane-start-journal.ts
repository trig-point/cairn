import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import { isResumeSessionId } from "@cairn/contract";
import { DatabaseSync } from "node:sqlite";
import { agentProfileIdentitySchema, type AgentProfileIdentity } from "@cairn/contract/fleet";
import type { PlacementRequest } from "./lane-placement.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS pending_starts (
    intent TEXT PRIMARY KEY, start_id TEXT NOT NULL, settled_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lane_start_requests (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    intent TEXT NOT NULL, start_id TEXT NOT NULL UNIQUE, ticket TEXT NOT NULL,
    profile TEXT NOT NULL, settlement INTEGER, settled_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS lane_start_settlements (sequence INTEGER PRIMARY KEY AUTOINCREMENT) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS lane_start_pending ON lane_start_requests(intent) WHERE settlement IS NULL;
  CREATE INDEX IF NOT EXISTS lane_start_history ON lane_start_requests(intent, settlement);
  CREATE TRIGGER IF NOT EXISTS protect_lane_start BEFORE INSERT ON pending_starts
    WHEN EXISTS (SELECT 1 FROM lane_start_requests WHERE intent = NEW.intent)
    BEGIN SELECT RAISE(ABORT, 'lane-start-upgrade-required'); END;
  PRAGMA user_version = 1;
`;

export type SavedLaneStart =
  | { startId: string; kind: "legacy" }
  | { startId: string; kind: "recorded"; identity: AgentProfileIdentity | null };

function readStartId(value: unknown): string {
  if (typeof value !== "string" || !isResumeSessionId(value)) throw new Error("lane-start-state-unavailable");
  return value;
}

function transaction<TResult>(database: DatabaseSync, mode: "BEGIN" | "BEGIN IMMEDIATE", operation: () => TResult): TResult {
  database.exec(mode);
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function openLaneStartJournal(stateRoot: string, source: string, request: PlacementRequest, ticket: string, invokedAt: number) {
  const { startId, confirmation, ...placement } = request.placement;
  void startId; void confirmation;
  const parseIdentity = (value: unknown): AgentProfileIdentity | null => {
    if (request.kind !== "muse" && request.kind !== "gemini" && request.resumeSessionId === undefined) return agentProfileIdentitySchema.parse(value);
    if (value !== null) throw new Error("lane-start-state-unavailable");
    return null;
  };
  // The validated request keeps the original journal key readable during upgrades; `oneShot: false` was saved as `keepOpen: false`.
  const keyed = Object.fromEntries(Object.entries({ ...request, placement, profile: undefined, ticket: undefined })
    .map(([field, value]) => [field === "oneShot" && value === false ? "keepOpen" : field, value]));
  const intent = createHash("sha256").update(JSON.stringify([source, keyed])).digest("hex");
  const database = new DatabaseSync(join(stateRoot, "lane-starts.sqlite"));
  try {
    database.exec("PRAGMA busy_timeout = 500; PRAGMA synchronous = FULL;");
    if (process.platform === "darwin") database.exec("PRAGMA fullfsync = ON;");
    const synchronous = database.prepare("PRAGMA synchronous").get()?.synchronous;
    const fullfsync = database.prepare("PRAGMA fullfsync").get()?.fullfsync;
    if (synchronous !== 2 || (process.platform === "darwin" && fullfsync !== 1)) {
      throw new Error("lane-start-state-unavailable");
    }
    const version = database.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) {
      transaction(database, "BEGIN IMMEDIATE", () => database.exec(SCHEMA));
      if (process.platform !== "win32") {
        const directory = openSync(stateRoot, "r");
        try { fsyncSync(directory); }
        finally { closeSync(directory); }
      }
    } else if (version !== 1) throw new Error("lane-start-state-unavailable");

    const watermark = database.prepare("SELECT COALESCE(MAX(sequence), 0) AS sequence FROM lane_start_settlements");
    const modern = database.prepare(`SELECT start_id, ticket, profile FROM lane_start_requests
      WHERE intent = ? AND (settlement > ? OR settled_at >= ? OR settlement IS NULL)
      ORDER BY settlement IS NULL, settlement LIMIT 1`);
    const legacy = database.prepare(`SELECT start_id FROM pending_starts
      WHERE intent = ? AND (settled_at IS NULL OR settled_at >= ?)`);
    const lookup = (sequence: number): SavedLaneStart | undefined => {
      const row = modern.get(intent, sequence, invokedAt);
      if (row !== undefined) {
        if (row.ticket !== ticket) throw new Error("lane-start-ticket-mismatch");
        if (typeof row.profile !== "string") throw new Error("lane-start-state-unavailable");
        return { startId: readStartId(row.start_id), kind: "recorded", identity: parseIdentity(JSON.parse(row.profile)) };
      }
      const previous = legacy.get(intent, invokedAt);
      if (previous === undefined) return undefined;
      return { startId: readStartId(previous.start_id), kind: "legacy" };
    };
    const { sequence, saved } = transaction(database, "BEGIN", () => {
      const sequence = watermark.get()?.sequence;
      if (typeof sequence !== "number") throw new Error("lane-start-state-unavailable");
      return { sequence, saved: lookup(sequence) };
    });
    return {
      saved,
      mark: (attemptId: string, identity: AgentProfileIdentity | null) => transaction(database, "BEGIN IMMEDIATE", () => {
        const previous = lookup(sequence);
        if (previous !== undefined) return { kind: "replay" as const, saved: previous };
        const snapshot = parseIdentity(identity);
        database.prepare("INSERT INTO lane_start_requests (intent, start_id, ticket, profile) VALUES (?, ?, ?, ?)")
          .run(intent, attemptId, ticket, JSON.stringify(snapshot));
        return { kind: "marked" as const, startId: attemptId, identity: snapshot };
      }),
      settle: (attemptId: string, settledAt: number) => transaction(database, "BEGIN IMMEDIATE", () => {
        const next = database.prepare("INSERT INTO lane_start_settlements DEFAULT VALUES").run().lastInsertRowid;
        if (database.prepare("UPDATE lane_start_requests SET settlement = ?, settled_at = ? WHERE intent = ? AND start_id = ? AND settlement IS NULL")
          .run(next, settledAt, intent, attemptId).changes !== 1) throw new Error("lane-start-state-unavailable");
      }),
      clear: (attemptId: string) => {
        if (database.prepare("DELETE FROM lane_start_requests WHERE intent = ? AND start_id = ? AND settlement IS NULL")
          .run(intent, attemptId).changes !== 1) throw new Error("lane-start-state-unavailable");
      },
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
