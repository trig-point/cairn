import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { VERIFICATION_PACKETS_SUFFIX } from "@cairn/contract/host-state-list";
import {
  absent, IDENTITY_ROLES, isDigestRef, malformed, mintVerificationPacket, parseInstant, verifyVerificationPacket,
  type NonEvidence, type VerificationPayload, type VerificationSubject,
} from "@cairn/readiness";

const HOST_PROVENANCE = "host-observed";
const TABLE = `CREATE TABLE verification_packets (
  packet_digest TEXT PRIMARY KEY, step_kind TEXT NOT NULL, step_key TEXT NOT NULL,
  repository TEXT NOT NULL, pull_number INTEGER NOT NULL, head_sha TEXT NOT NULL, base_tip TEXT NOT NULL,
  provenance_tier TEXT NOT NULL CHECK (provenance_tier IN ('${HOST_PROVENANCE}', 'forge-attested', 'isolated-runner', 'agent-submitted')),
  payload_digest TEXT NOT NULL, statement_wire_bytes BLOB NOT NULL, canonical_payload_bytes BLOB NOT NULL,
  minted_at TEXT NOT NULL, recorded_at TEXT NOT NULL
) STRICT`;
const insertConflict = "WHEN EXISTS (SELECT 1 FROM verification_packets WHERE packet_digest = NEW.packet_digest OR rowid = NEW.rowid)";
const guards = ["UPDATE", "DELETE", "INSERT"].map(action => ({
  name: `verification_packets_no_${action.toLowerCase()}`,
  sql: `CREATE TRIGGER verification_packets_no_${action.toLowerCase()} BEFORE ${action} ON verification_packets
  ${action === "INSERT" ? insertConflict : ""}
  BEGIN SELECT RAISE(ABORT, 'verification_packets is append-only'); END`,
}));
const FROM_SUBJECT = `FROM verification_packets
  WHERE repository = ? AND pull_number = ? AND head_sha = ? AND base_tip = ?`;
const MOST_RECENT = "ORDER BY recorded_at DESC, rowid DESC";

type Row = Record<string, SQLOutputValue>;
type Reading = ReturnType<typeof verifyVerificationPacket>;
export type RealRunReading =
  | (Extract<Reading, { accepted: true }> & Readonly<{ headSha: string }>)
  | Extract<Reading, { accepted: false }>;
type Identities = Parameters<typeof mintVerificationPacket>[1]["identities"];

function subjectKey(subject: VerificationSubject) {
  return [subject.repository, subject.pullNumber ?? 0, subject.headSha, subject.baseTip] as const;
}

function rowSubject(row: Row): VerificationSubject | undefined {
  if (typeof row.repository !== "string" || row.repository.length === 0 ||
    typeof row.pull_number !== "number" || !Number.isSafeInteger(row.pull_number) || row.pull_number < 1 ||
    typeof row.head_sha !== "string" || typeof row.base_tip !== "string") return undefined;
  return { repository: row.repository, pullNumber: row.pull_number, headSha: row.head_sha, baseTip: row.base_tip };
}

function rejected(nonEvidence: NonEvidence): Extract<Reading, { accepted: false }> {
  return { accepted: false, nonEvidence };
}

// Version 1 is the first shipped schema, so there is no earlier database format to migrate.
function checkSchema(database: DatabaseSync): void {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'verification_packets'");
  const trigger = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?");
  if (table.get()?.sql !== TABLE || guards.some(({ name, sql }) => trigger.get(name)?.sql !== sql)) {
    throw new Error("Verification packet schema or append-only triggers changed");
  }
}

function readRow(row: Row, subject: VerificationSubject, now: string): Reading {
  const ref = String(row.packet_digest);
  const invalid = () => rejected(malformed(ref, "field-type", "Verification packet row metadata is invalid"));
  if (!isDigestRef(ref) || !(row.statement_wire_bytes instanceof Uint8Array) ||
    !(row.canonical_payload_bytes instanceof Uint8Array) || row.provenance_tier !== HOST_PROVENANCE) return invalid();
  const result = verifyVerificationPacket(row.statement_wire_bytes, row.canonical_payload_bytes, { subject, now, expectedPacketDigest: ref });
  if (!result.accepted) return result;
  if (result.payloadDigest !== row.payload_digest || result.payload.stepKind !== row.step_kind ||
    result.payload.stepKey !== row.step_key || result.statement.mintedAt !== row.minted_at ||
    result.statement.mintedAt !== row.recorded_at) return invalid();
  return result;
}

export class VerificationPacketsStore {
  readonly #database: DatabaseSync;
  readonly #now: () => string;

  constructor(statePath: string, now = () => new Date().toISOString()) {
    this.#now = now;
    const path = statePath + VERIFICATION_PACKETS_SUFFIX;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    const database = this.#database = new DatabaseSync(path);
    try {
      database.exec("PRAGMA busy_timeout = 0; PRAGMA recursive_triggers = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
      this.#transaction(() => {
        const version = database.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 0 && database.prepare("SELECT name FROM sqlite_master LIMIT 1").get() === undefined) {
          database.exec([TABLE, ...guards.map(({ sql }) => sql), "PRAGMA user_version = 1"].join(";"));
        } else if (version !== 1) {
          throw new Error("Unknown verification packet schema version");
        }
        checkSchema(database);
      });
    } catch (error) {
      database.close();
      throw error;
    }
  }

  append(payload: VerificationPayload, identities: Identities, observedAt: string, renewStale = false): Reading {
    return this.#transaction(() => {
      checkSchema(this.#database);
      const now = this.#now();
      const packet = mintVerificationPacket(payload, { identities, observedAt, mintedAt: now });
      const step = [...subjectKey(packet.payload.subject), packet.payload.stepKind, packet.payload.stepKey] as const;
      const existing = this.#database.prepare(`SELECT * ${FROM_SUBJECT} AND step_kind = ? AND step_key = ? ${MOST_RECENT} LIMIT 1`).get(...step);
      if (existing !== undefined && (payload.stepKind === "test_step" || existing.payload_digest === packet.payloadDigest)) {
        const kept = readRow(existing, packet.payload.subject, now);
        const verified = !kept.accepted && kept.nonEvidence.state === "stale" &&
          typeof existing.recorded_at === "string" && parseInstant(existing.recorded_at) !== undefined
          ? readRow(existing, packet.payload.subject, existing.recorded_at) : kept;
        if (!verified.accepted) return verified;
        if (IDENTITY_ROLES.some(role => role !== "invocationId" && verified.statement.identities[role] !== identities[role])) return rejected(malformed(verified.packetDigest, "field-type", "Verification packet producer identities differ"));
        if (payload.stepKind === "test_step" && verified.statement.observedAt > observedAt) return kept;
        if (existing.payload_digest === packet.payloadDigest && verified.statement.identities.invocationId === packet.statement.identities.invocationId &&
          (kept.accepted || !renewStale || kept.nonEvidence.state !== "stale")) return kept;
      }
      const checked = verifyVerificationPacket(packet.wireBytes, packet.payloadBytes, { subject: packet.payload.subject, now, identities, expectedPacketDigest: packet.packetDigest });
      if (!checked.accepted) return checked;
      this.#database.prepare(`INSERT INTO verification_packets
        (repository, pull_number, head_sha, base_tip, step_kind, step_key, payload_digest, packet_digest,
         provenance_tier, statement_wire_bytes, canonical_payload_bytes, minted_at, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...step, packet.payloadDigest, packet.packetDigest, HOST_PROVENANCE, packet.wireBytes, packet.payloadBytes, now, now);
      return checked;
    });
  }

  readForSubject(subject: VerificationSubject, expectedDigests?: readonly string[]): readonly Reading[] {
    try {
      return this.#transaction(() => {
        checkSchema(this.#database);
        const now = this.#now();
        if (expectedDigests === undefined) {
          return this.#database.prepare(`SELECT * FROM (SELECT *,
            row_number() OVER (PARTITION BY step_kind, step_key ${MOST_RECENT}) AS position ${FROM_SUBJECT})
            WHERE position = 1 ORDER BY step_kind, step_key`).all(...subjectKey(subject)).map(row => readRow(row, subject, now));
        }
        const rows = this.#database.prepare(`SELECT * ${FROM_SUBJECT}`).all(...subjectKey(subject));
        const byDigest = new Map(rows.map(row => [row.packet_digest, row]));
        return expectedDigests.map(ref => {
          const row = byDigest.get(ref);
          return row === undefined ? rejected(absent(ref, "No packet for the requested subject")) : readRow(row, subject, now);
        });
      }, "BEGIN");
    } catch (error) {
      return [rejected(malformed("verification-packets", "storage-unreadable", error instanceof Error ? error.message : "Packet store unavailable"))];
    }
  }

  readRealRuns(pullNumber: number, repositories: readonly string[]): readonly RealRunReading[] {
    try {
      return this.#transaction(() => {
        checkSchema(this.#database);
        const names = [...new Set(repositories.map(name => name.toLowerCase()).filter(name => name.length > 0))];
        if (!Number.isSafeInteger(pullNumber) || pullNumber < 1 || names.length === 0) return [];
        const now = this.#now();
        const placeholders = names.map(() => "?").join(", ");
        const rows = this.#database.prepare(`SELECT * FROM (SELECT *,
          row_number() OVER (PARTITION BY step_key ${MOST_RECENT}) AS position
          FROM verification_packets
          WHERE step_kind = 'real_run' AND pull_number = ? AND lower(repository) IN (${placeholders}))
          WHERE position = 1 ORDER BY step_key`).all(pullNumber, ...names);
        return rows.map((row): RealRunReading => {
          const subject = rowSubject(row);
          if (subject === undefined) {
            return rejected(malformed(String(row.packet_digest), "field-type", "Verification packet row subject is invalid"));
          }
          const verified = readRow(row, subject, now);
          return verified.accepted ? { ...verified, headSha: verified.payload.subject.headSha } : verified;
        });
      }, "BEGIN");
    } catch (error) {
      return [rejected(malformed("verification-packets", "storage-unreadable", error instanceof Error ? error.message : "Packet store unavailable"))];
    }
  }

  close(): void {
    this.#database.close();
  }

  #transaction<Result>(operation: () => Result, begin: "BEGIN" | "BEGIN IMMEDIATE" = "BEGIN IMMEDIATE"): Result {
    this.#database.exec(begin);
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
    }
  }
}
