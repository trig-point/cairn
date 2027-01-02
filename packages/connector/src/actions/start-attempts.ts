import { isInsideRoot } from "@cairn/herdr-client";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { configureDurability, syncDirectory } from "../sqlite-durability.ts";
import { writeFileDurablyExclusive } from "../durable-write.ts";
import { endGeminiLaunch, GEMINI_RECHECK_MS } from "../gemini-windows-launcher.ts";
import type { DatabaseSync } from "node:sqlite";
import type { AgentEffortLevel } from "@cairn/contract";
import { isLaneTicketKey } from "@cairn/contract/fleet";
import type { MarkedAgentKind, AgentProfileIdentity, BulkMoveHoldResult, ManagedStartSettlement, RawAgentSnapshot, StartAttemptActionResult, StartResultReceipt, UplinkRefusalCode, WorkspaceCreateActionResult } from "@cairn/contract/fleet";
import type { ProcessIdentity } from "../agent-identities.ts";
import type { LaunchMarker, LaunchSample } from "../managed-pane-launch.ts";

type LaunchEvidence = LaunchMarker & Readonly<{
  notBeforeMs: number; leg: string;
  /** Saved for gateway launches, so one that never saved its conversation can be matched by folder. */
  folder?: string;
  requestedModel?: string;
  requestedEffort?: AgentEffortLevel;
  deadlineAtMs?: number;
  runtime?: Readonly<{ workspaceId: string; shell: ProcessIdentity; kind: MarkedAgentKind }>;
  ready?: Readonly<{ name: string; baseline: number | null }>;
}>;
export type ReadyProof = ProcessIdentity & Readonly<{ sequence: number; argvDigest: string }>;
export type LaunchProofTarget = Pick<WorkspaceCreateActionResult, "workspaceId" | "paneId" | "terminalId">;
type LaunchCandidate = { id: string; marker: LaunchEvidence; process: ProcessIdentity };
type CandidateScope = { generation: number; leg: string } | { daemonIdentity: string };
export type GeminiGatewayLane = LaunchProofTarget & Readonly<{ id: string; marker: LaunchMarker; currentDaemon: boolean;
  /** The running Herdr, for a launch that was saved without one: unread, never another Herdr. */
  unsavedDaemon?: string }>;
function gatewayLaneRows(database: DatabaseSync): string {
  const columns = database.prepare("PRAGMA table_info(launch_settlements)").all();
  const unendedMismatch = columns.some((column) => column.name === "model_mismatch")
    ? " OR (outcome = 'fenced' AND json_extract(model_mismatch, '$.agentEnded') = 0)"
    : "";
  return `
  FROM start_attempts AS attempts JOIN start_receipts USING (id)
  LEFT JOIN launch_settlements ON attempt = attempts.id
  WHERE pane = ? AND started = 1 AND refusal IS NULL
    AND (outcome IS NULL OR outcome = 'ready'${unendedMismatch}) AND json_type(result, '$.launch.childEnv') = 'object'
`;
}

const RECEIPT_SESSION = "COALESCE(json_extract(result, '$.result.sessionId'), json_extract(result, '$.expectedSessionId'))";
/** A receipt can name one conversation in each field, and both stay recorded. */
const RECEIPT_HOLDS = "? COLLATE NOCASE IN (json_extract(result, '$.result.sessionId'), json_extract(result, '$.expectedSessionId'))";

export type GeminiListedLane = Readonly<{ paneId: string; terminalId: string; conversation?: string }>;

function unclearGeminiIn(database: DatabaseSync, sessionId: string): "unrouted" | "unread" | undefined {
  const row = database.prepare("SELECT unrouted FROM gemini_unclear WHERE session = ? COLLATE NOCASE ORDER BY unrouted DESC LIMIT 1").get(sessionId);
  return row === undefined ? undefined : row.unrouted === 1 ? "unrouted" : "unread";
}

function gatewayConversationIn(database: DatabaseSync, sessionId: string): boolean {
  return database.prepare(`
    SELECT 1 FROM start_receipts
    WHERE json_type(result, '$.launch.childEnv') = 'object' AND ${RECEIPT_HOLDS}
    UNION ALL SELECT 1 FROM gemini_conversations WHERE session = ? COLLATE NOCASE LIMIT 1
  `).get(sessionId, sessionId) !== undefined;
}

/**
 * The route a conversation was first seen on, the one answer to "which route". An unrouted sighting
 * comes first: such a conversation has no route that can be trusted.
 */
function rememberedRouteIn(database: DatabaseSync, sessionId: string): "gateway" | "own-login" | "unrouted" | undefined {
  if (unclearGeminiIn(database, sessionId) === "unrouted") return "unrouted";
  if (gatewayConversationIn(database, sessionId)) return "gateway";
  const own = database.prepare(`
    SELECT 1 FROM gemini_own WHERE session = ? COLLATE NOCASE
    UNION ALL SELECT 1 FROM start_attempts JOIN start_receipts USING (id)
    WHERE started = 1 AND refusal IS NULL AND ${RECEIPT_HOLDS} LIMIT 1
  `).get(sessionId, sessionId);
  return own === undefined ? undefined : "own-login";
}

function gatewayPaneIn(database: DatabaseSync, paneId: string, terminalId?: string): boolean {
  return database.prepare(`SELECT 1 ${gatewayLaneRows(database)} AND json_extract(result, '$.terminalReleased') IS NOT 1
    AND terminal = COALESCE(?, terminal) LIMIT 1`).get(paneId, terminalId ?? null) !== undefined;
}

/** A listed conversation is decided by its records alone; only a lane listing none is judged by its terminal. */
export function readGeminiGatewayLane(database: DatabaseSync, { paneId, terminalId, conversation }: GeminiListedLane): boolean {
  return conversation === undefined ? gatewayPaneIn(database, paneId, terminalId)
    : unclearGeminiIn(database, conversation) !== "unrouted" && gatewayConversationIn(database, conversation);
}

function unsavedGatewayStartsIn(database: DatabaseSync) {
  return database.prepare(`
    SELECT pane, json_extract(result, '$.launch.folder') AS folder
    FROM start_attempts JOIN start_receipts USING (id)
      LEFT JOIN launch_settlements ON attempt = id
    WHERE started = 1 AND refusal IS NULL AND (outcome IS NULL OR outcome = 'ready' OR json_extract(result, '$.launch.ran') = 1)
      AND json_type(result, '$.launch.childEnv') = 'object' AND ${RECEIPT_SESSION} IS NULL
      AND id NOT IN (SELECT start FROM gemini_conversations)
  `).all();
}

export function readGeminiConversationRoute(database: DatabaseSync, sessionId: string, paneId: string, folder?: string): "gateway" | "own-login" | "unrecorded" {
  const known = rememberedRouteIn(database, sessionId);
  if (known !== undefined) return known === "unrouted" ? "unrecorded" : known;
  if (unclearGeminiIn(database, sessionId) === "unread") return "unrecorded";
  const asked = folder === undefined ? undefined : folderKey(folder);
  return unsavedGatewayStartsIn(database).some(start => start.pane === paneId
    || (asked !== undefined && typeof start.folder === "string" && folderKey(start.folder) === asked))
    ? "unrecorded" : "own-login";
}

export function readGeminiFolderDecides(database: DatabaseSync, sessionId: string): boolean {
  return unclearGeminiIn(database, sessionId) === undefined && rememberedRouteIn(database, sessionId) === undefined
    && unsavedGatewayStartsIn(database).some(start => typeof start.folder === "string");
}

/** The verified Cairn agent ID is kept beside the public receipt, so its launches can be read in order. */
export type AttemptReceipt = StartResultReceipt & Readonly<{ cairnAgentId?: string; daemonIdentity?: string }>;
type ProvisionalStartReceipt = AttemptReceipt & Readonly<{ launch?: LaunchEvidence }>;
export type FallbackStartWrite = Readonly<{
  requestId: string; attemptId: string; generation: number; paneId: string;
  terminalId: string; name: string; receipt: AttemptReceipt;
}>;
class FallbackCutoffError extends Error {}

/** Case and separators are folded on every platform: a false match only refuses a resume. */
function folderKey(path: string): string { return posix.normalize(path.replaceAll("\\", "/")).replace(/(?<=.)\/+$/u, "").toLowerCase(); }

function publicStartReceipt(value: unknown): StartResultReceipt | undefined {
  if (typeof value !== "string") return undefined;
  const { result, expectedSessionId } = JSON.parse(value) as ProvisionalStartReceipt;
  return { result, ...(expectedSessionId === undefined ? {} : { expectedSessionId }) };
}

export type ProfileLaunchSource = AgentProfileIdentity | Readonly<{ sessionId: string; digest: string }>;
type ProfileBinding = Readonly<{
  receipt: string; workspace: string; terminal: string; marker: string; cwd: string;
  source: string; expires: number; claimed: 0 | 1;
}>;
export const PROFILE_BINDING_LIMIT = 128;

type AttemptRow = Readonly<{
  generation: string | null;
  workspace: string | null;
  pane: string | null;
  terminal: string | null;
  revoked: 0 | 1;
  started: 0 | 1;
}>;

export class StartAttempts {
  // Feed generations can repeat when a new connector process starts.
  private readonly instance = randomUUID();
  private readonly path: string;
  public readonly launcherRoot: string;
  private readonly capacity: number;
  private database: DatabaseSync | undefined;
  private closed = false;
  private readonly onDiagnostic: (message: string, error: unknown) => void;
  private readonly liveWrites = new Set<string>();
  private recheck: NodeJS.Timeout | undefined;

  public constructor(stateRoot: string, nodeId: string, capacity = 100_000,
    onDiagnostic: (message: string, error: unknown) => void = () => undefined) {
    this.onDiagnostic = onDiagnostic;
    this.path = startAttemptsPath(stateRoot, nodeId);
    this.launcherRoot = join(stateRoot, `launchers-${createHash("sha256").update(nodeId).digest("hex")}`);
    this.capacity = capacity;
  }

  private open(): DatabaseSync {
    if (this.closed) throw new Error("Managed start store is closed");
    if (this.database !== undefined) return this.database;
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (sqlite === undefined) throw new Error("SQLite is unavailable");
    mkdirSync(dirname(this.path), { recursive: true });
    const database = new sqlite.DatabaseSync(this.path);
    try {
      configureDurability(database, process.platform);
      // The sidecar reads lane tickets from another process; in WAL, its reads never block these commits.
      database.exec("PRAGMA busy_timeout = 1000");
      const journal = database.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
      if (journal !== "wal") throw new Error(`SQLite journal mode did not take: WAL is required, got ${String(journal)}`);
      database.exec(`
        CREATE TABLE IF NOT EXISTS start_attempts (
          id TEXT PRIMARY KEY NOT NULL,
          generation TEXT,
          workspace TEXT,
          pane TEXT,
          terminal TEXT,
          revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
          started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
          CHECK ((workspace IS NULL AND pane IS NULL AND terminal IS NULL)
            OR (workspace IS NOT NULL AND pane IS NOT NULL AND terminal IS NOT NULL AND generation IS NOT NULL)),
          CHECK (generation IS NOT NULL OR revoked = 1),
          CHECK (started = 0 OR pane IS NOT NULL)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS gemini_conversations (
          session TEXT NOT NULL, start TEXT NOT NULL, PRIMARY KEY (session, start)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS gemini_own (
          session TEXT PRIMARY KEY NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS gemini_unclear (
          session TEXT PRIMARY KEY NOT NULL, unrouted INTEGER NOT NULL CHECK (unrouted IN (0, 1))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS bulk_move_hold (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), operation_id TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS unresolved_launches (
          id TEXT PRIMARY KEY NOT NULL, generation TEXT NOT NULL, pane TEXT NOT NULL,
          name TEXT NOT NULL, terminal TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS unresolved_launch_pane ON unresolved_launches(generation, pane);
        CREATE INDEX IF NOT EXISTS started_launch_target ON start_attempts(workspace, pane, terminal, generation, id)
          WHERE started = 1;
        CREATE INDEX IF NOT EXISTS started_launch_pane ON start_attempts(pane, workspace, terminal) WHERE started = 1;
        CREATE TABLE IF NOT EXISTS start_receipts (
          id TEXT PRIMARY KEY REFERENCES start_attempts(id), result TEXT, refusal TEXT, sample TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS launch_settlements (
          attempt TEXT PRIMARY KEY REFERENCES start_attempts(id), request TEXT NOT NULL UNIQUE,
          acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
          outcome TEXT CHECK (outcome IN ('ready', 'fenced', 'no-write'))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS profile_bindings (
          pane TEXT PRIMARY KEY, receipt TEXT NOT NULL UNIQUE, workspace TEXT NOT NULL, terminal TEXT NOT NULL,
          marker TEXT NOT NULL, cwd TEXT NOT NULL, source TEXT NOT NULL, expires INTEGER NOT NULL,
          claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0, 1))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS lane_ticket_changes (
          agent TEXT PRIMARY KEY NOT NULL, ticket TEXT NOT NULL, settlement INTEGER NOT NULL
        ) STRICT;
      `);
      const columns = database.prepare("PRAGMA table_info(launch_settlements)").all();
      if (!columns.some(column => column.name === "proof")) database.exec("ALTER TABLE launch_settlements ADD COLUMN proof TEXT");
      const launchColumns = database.prepare("PRAGMA table_info(unresolved_launches)").all();
      if (!launchColumns.some(column => column.name === "folder")) database.exec("ALTER TABLE unresolved_launches ADD COLUMN folder TEXT");
      if (!columns.some(column => column.name === "model_mismatch")) database.exec("ALTER TABLE launch_settlements ADD COLUMN model_mismatch TEXT");
      syncDirectory(dirname(this.path), process.platform);
      const instancePrefix = `${this.instance}:`;
      database.prepare("DELETE FROM unresolved_launches WHERE substr(generation, 1, length(?)) IS NOT ?")
        .run(instancePrefix, instancePrefix);
      this.endLeftLaunches(database);
    } catch (error: unknown) {
      database.close();
      throw error;
    }
    this.database = database;
    return database;
  }

  /** Ends what an earlier run left, and looks again at whatever has no outcome yet; only those, never this run's. */
  private endLeftLaunches(database: DatabaseSync, only?: ReadonlySet<string>): void {
    const left = endOwnLaunches(database, this.launcherRoot, this.onDiagnostic, only);
    if (left.size > 0) this.recheckLater(database, left);
  }

  /** Nothing catches what a timer throws, so a read that fails here is said and tried again. */
  private recheckLater(database: DatabaseSync, left: ReadonlySet<string>): void {
    this.recheck = setTimeout(() => {
      try { this.endLeftLaunches(database, left); }
      catch (error: unknown) {
        this.onDiagnostic("Unfinished launches could not be read.", error);
        this.recheckLater(database, left);
      }
    }, GEMINI_RECHECK_MS).unref();
  }

  private existingDatabase(): DatabaseSync | undefined {
    if (this.database !== undefined) return this.database;
    try { statSync(this.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    return this.open();
  }

  private get(id: string): AttemptRow | undefined {
    return this.open().prepare("SELECT * FROM start_attempts WHERE id = ?").get(id) as AttemptRow | undefined;
  }

  public sourceHold(): string | null {
    const row = this.open().prepare("SELECT operation_id FROM bulk_move_hold WHERE singleton = 1").get();
    return row === undefined ? null : String(row.operation_id);
  }

  public holdSource(operationId: string): boolean {
    this.open().prepare("INSERT OR IGNORE INTO bulk_move_hold VALUES (1, ?)").run(operationId);
    return this.sourceHold() === operationId;
  }

  public journalLaunch(id: string, generation: number, pane: string, name: string, consume?: () => boolean, attempt?: string, folder?: string): string {
    const database = this.open();
    database.exec("BEGIN IMMEDIATE");
    try {
      if (this.sourceHold() !== null) return "source-held";
      if (consume?.() === false) return "not-authorized";
      const inserted = database.prepare(`
        INSERT INTO unresolved_launches (id, generation, pane, name, folder)
        SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM unresolved_launches) < ?
      `).run(id, this.generation(generation), pane, name, folder ?? null, this.capacity);
      if (inserted.changes !== 1) throw new Error("Launch evidence store is full");
      if (attempt !== undefined) database.prepare("INSERT INTO launch_settlements (attempt, request) VALUES (?, ?)").run(attempt, id);
      database.exec("COMMIT");
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
    }
    this.liveWrites.add(id);
    return "ok";
  }

  public endLaunchWrite(id: string, sent: boolean, acknowledgedTerminal?: string): void {
    this.liveWrites.delete(id);
    if (!sent) this.settleLaunch(id, "no-write");
    else if (acknowledgedTerminal !== undefined) {
      this.open().prepare("UPDATE unresolved_launches SET terminal = ? WHERE id = ?").run(acknowledgedTerminal, id);
    }
  }

  private matchesFallbackWrite(database: DatabaseSync, write: FallbackStartWrite): boolean {
    const result = database.prepare(`
      SELECT 1 FROM start_attempts AS attempt
      JOIN start_receipts AS receipt ON receipt.id = attempt.id
      JOIN launch_settlements AS settlement ON settlement.attempt = attempt.id
      JOIN unresolved_launches AS journal ON journal.id = settlement.request
      WHERE attempt.id = ? AND attempt.generation = ? AND attempt.pane = ? AND attempt.terminal = ?
        AND attempt.started = 1 AND attempt.revoked = 0 AND receipt.result = ? AND receipt.refusal IS NULL
        AND settlement.request = ? AND settlement.acknowledged = 0 AND settlement.outcome IS NULL AND settlement.proof IS NULL
        AND journal.generation = attempt.generation AND journal.pane = attempt.pane AND journal.name = ?
        AND journal.terminal IS NULL
    `).get(write.attemptId, this.generation(write.generation), write.paneId, write.terminalId,
      JSON.stringify(write.receipt), write.requestId, write.name);
    return result !== undefined && !this.liveWrites.has(write.requestId);
  }

  public rearmFallbackWrite(write: FallbackStartWrite, expired: () => boolean): string {
    let refusal = "not-authorized";
    try {
      const committed = this.writeReceipt(database => {
        if (this.sourceHold() !== null) { refusal = "source-held"; return false; }
        if (!this.matchesFallbackWrite(database, write)) return false;
        database.prepare("UPDATE start_receipts SET sample = NULL WHERE id = ?").run(write.attemptId);
        if (expired()) throw new FallbackCutoffError();
        return true;
      });
      if (!committed) return refusal;
    } catch (error) {
      if (error instanceof FallbackCutoffError) return "budget-expired";
      throw error;
    }
    this.liveWrites.add(write.requestId);
    return "ok";
  }

  public releaseFallbackWrite(requestId: string): void {
    this.liveWrites.delete(requestId);
  }

  public sealFallbackWrite(write: FallbackStartWrite, code: UplinkRefusalCode): boolean {
    return this.writeReceipt(database => {
      if (!this.matchesFallbackWrite(database, write)) {
        return database.prepare(`
          SELECT 1 FROM launch_settlements JOIN start_receipts ON start_receipts.id = launch_settlements.attempt
          WHERE attempt = ? AND request = ? AND outcome = 'no-write' AND refusal = ? AND result IS NULL
        `).get(write.attemptId, write.requestId, code) !== undefined;
      }
      database.prepare("UPDATE start_attempts SET revoked = 1 WHERE id = ?").run(write.attemptId);
      database.prepare("UPDATE start_receipts SET result = NULL, sample = NULL, refusal = ? WHERE id = ?").run(code, write.attemptId);
      database.prepare("UPDATE launch_settlements SET outcome = 'no-write' WHERE request = ?").run(write.requestId);
      database.prepare("DELETE FROM unresolved_launches WHERE id = ?").run(write.requestId);
      return true;
    });
  }

  public acknowledgeLaunch(requestId: string): void {
    this.open().prepare("UPDATE launch_settlements SET acknowledged = 1 WHERE request = ?").run(requestId);
  }

  public settleLaunch(id: string, outcome: "ready" | "fenced" | "no-write", ran = false): boolean {
    return this.writeReceipt(database => {
      const deleted = database.prepare(`
        DELETE FROM unresolved_launches WHERE id = ?
          AND NOT EXISTS (SELECT 1 FROM launch_settlements WHERE request = ? AND outcome IS NOT NULL)
      `).run(id, id);
      if (deleted.changes !== 1) return false;
      database.prepare("UPDATE launch_settlements SET outcome = ? WHERE request = ?").run(outcome, id);
      if (ran) database.prepare(MARK_LAUNCH_RAN).run(id);
      return true;
    });
  }

  public launchSettlement(id: string): ManagedStartSettlement | undefined {
    const row = this.open().prepare("SELECT outcome, model_mismatch FROM launch_settlements WHERE attempt = ?").get(id);
    if (typeof row?.model_mismatch === "string") {
      const saved = JSON.parse(row.model_mismatch) as Readonly<{ requestedModel: string; actualModel: string; agentEnded: boolean }>;
      return { kind: "model-mismatch", attemptId: id, ...saved };
    }
    if (row?.outcome === "fenced" || row?.outcome === "no-write") return { kind: row.outcome, attemptId: id };
    return undefined;
  }

  /** Records that agy reported running another model, so retries and restarts never report ready. */
  public settleModelMismatch(
    attemptId: string,
    marker: LaunchMarker,
    mismatch: Readonly<{ requestedModel: string; actualModel: string; agentEnded: boolean }>,
  ): boolean {
    return this.writeReceipt(database => {
      const row = database.prepare(`
        SELECT request, outcome FROM launch_settlements JOIN start_receipts ON attempt = id
        WHERE attempt = ? AND json_extract(result, '$.launch.link') = ? AND json_extract(result, '$.launch.script') = ?
          AND json_extract(result, '$.launch.argvDigest') = ?
      `).get(attemptId, marker.link, marker.script, marker.argvDigest);
      if (row === undefined || row.outcome !== null) return false;
      const requestId = String(row.request);
      database.prepare("DELETE FROM unresolved_launches WHERE id = ?").run(requestId);
      database.prepare("UPDATE launch_settlements SET outcome = 'fenced', model_mismatch = ? WHERE attempt = ?")
        .run(JSON.stringify(mismatch), attemptId);
      database.prepare(MARK_LAUNCH_RAN).run(requestId);
      return true;
    });
  }

  /** Marks an already-saved model-mismatch refusal as ended once the proven process is gone. */
  public markModelMismatchEnded(attemptId: string): boolean {
    return this.writeReceipt(database => {
      const row = database.prepare("SELECT model_mismatch FROM launch_settlements WHERE attempt = ? AND model_mismatch IS NOT NULL").get(attemptId);
      if (typeof row?.model_mismatch !== "string") return false;
      const saved = JSON.parse(row.model_mismatch) as Readonly<{ requestedModel: string; actualModel: string; agentEnded: boolean }>;
      if (saved.agentEnded) return true;
      database.prepare("UPDATE launch_settlements SET model_mismatch = ? WHERE attempt = ?")
        .run(JSON.stringify({ ...saved, agentEnded: true }), attemptId);
      return true;
    });
  }

  /** True once an agent.start was consumed and nothing has proved it was never written. */
  public launchMayBeWritten(id: string): boolean {
    return this.get(id)?.started === 1 && this.launchSettlement(id) === undefined;
  }

  public settleUnmarkedStart(requestId: string, attemptId: string): void {
    // Inventory stays unresolved until the daemon lists the agent as interactive.
    this.open().prepare(`
      UPDATE launch_settlements SET outcome = 'ready'
      WHERE request = ? AND attempt = ? AND acknowledged = 1 AND outcome IS NULL AND proof IS NULL
        AND EXISTS (SELECT 1 FROM start_receipts WHERE id = ? AND refusal IS NULL
          AND result IS NOT NULL AND json_type(result, '$.launch') IS NULL)
    `).run(requestId, attemptId, attemptId);
  }

  public settleFencedLaunch(requestId: string, attemptId: string, marker: LaunchMarker): boolean {
    const matching = this.open().prepare(`
      SELECT 1 FROM launch_settlements JOIN start_receipts ON attempt = id
      WHERE request = ? AND attempt = ?
        AND json_extract(result, '$.launch.link') = ?
        AND json_extract(result, '$.launch.script') = ?
        AND json_extract(result, '$.launch.argvDigest') = ?
    `).get(requestId, attemptId, marker.link, marker.script, marker.argvDigest);
    return matching !== undefined && this.settleLaunch(requestId, "fenced");
  }

  /** For a launch only this connector settles, once its process has ended or never ran. */
  public settleEndedLaunch(requestId: string, ran: boolean): void {
    if (!this.closed) this.settleLaunch(requestId, "fenced", ran);
  }

  /** Settles ready with its proof, or returns the matching proof an earlier settle committed. */
  public settleReadyLaunch(attemptId: string, marker: LaunchMarker, proof: ReadyProof, modelUnchecked = false): ReadyProof | undefined {
    const committed = this.writeReceipt(database => {
      const row = database.prepare(`
        SELECT request, outcome, result FROM launch_settlements JOIN start_receipts ON attempt = id
        WHERE attempt = ? AND json_extract(result, '$.launch.link') = ? AND json_extract(result, '$.launch.script') = ?
          AND json_extract(result, '$.launch.argvDigest') = ?
      `).get(attemptId, marker.link, marker.script, marker.argvDigest);
      if (row === undefined || row.outcome !== null || proof.argvDigest !== marker.argvDigest) return false;
      if (database.prepare("DELETE FROM unresolved_launches WHERE id = ?").run(String(row.request)).changes !== 1) return false;
      database.prepare("UPDATE launch_settlements SET outcome = 'ready', proof = ? WHERE attempt = ?").run(JSON.stringify(proof), attemptId);
      if (modelUnchecked && typeof row.result === "string") {
        const saved = JSON.parse(row.result) as ProvisionalStartReceipt;
        database.prepare("UPDATE start_receipts SET result = ? WHERE id = ?")
          .run(JSON.stringify({ ...saved, result: { ...saved.result, modelUnchecked: true } }), attemptId);
      }
      return true;
    });
    const stored = this.readyProof(attemptId);
    return committed || (stored !== undefined && stored.pid === proof.pid && stored.startedAtMs === proof.startedAtMs) ? stored : undefined;
  }

  /** A ready outcome written without a proof (the pinned Claude paths) is never reported. */
  public readyProof(attemptId: string): ReadyProof | undefined {
    const row = this.open().prepare("SELECT proof FROM launch_settlements WHERE attempt = ? AND outcome = 'ready'").get(attemptId);
    return typeof row?.proof === "string" ? JSON.parse(row.proof) as ReadyProof : undefined;
  }

  /** Best effort and outside the launch journal: a failure leaves the lane's ticket unknown. */
  public recordTicket(attemptId: string, ticket: string): void {
    if (!isLaneTicketKey(ticket)) return;
    const database = this.open();
    const columns = database.prepare("PRAGMA table_info(start_attempts)").all();
    if (!columns.some(column => column.name === "ticket")) database.exec("ALTER TABLE start_attempts ADD COLUMN ticket TEXT");
    database.prepare("UPDATE start_attempts SET ticket = ? WHERE id = ? AND ticket IS NULL").run(ticket, attemptId);
  }

  /** Keeps the newest launch journaled so far beside the ticket, so only a launch after this change can replace it. */
  public setLaneTicket(cairnAgentId: string, ticket: string): void {
    this.writeReceipt(database => database.prepare(`
      INSERT INTO lane_ticket_changes (agent, ticket, settlement)
      SELECT ?, ?, COALESCE(MAX(rowid), 0) FROM launch_settlements WHERE true
      ON CONFLICT(agent) DO UPDATE SET ticket = excluded.ticket, settlement = excluded.settlement
    `).run(cairnAgentId, ticket).changes === 1);
  }

  public canRetireLauncher(requestId: string): boolean {
    return !this.closed && this.open().prepare("SELECT 1 FROM unresolved_launches WHERE id = ?").get(requestId) === undefined;
  }

  public observeLaunches(generation: number, agents: readonly RawAgentSnapshot[]): void {
    const settle = this.open().prepare(`
      DELETE FROM unresolved_launches WHERE generation = ? AND pane = ? AND name = ? AND terminal = ?
        AND (SELECT COUNT(*) FROM unresolved_launches WHERE generation = ? AND pane = ?) = 1
    `);
    const daemon = this.generation(generation);
    for (const agent of agents) {
      if (agent.interactive_ready === true && typeof agent.name === "string") {
        settle.run(daemon, agent.pane_id, agent.name, agent.terminal_id, daemon, agent.pane_id);
      }
    }
  }

  public unconfirmedStartInCopy(root: string): boolean {
    const rows = this.open().prepare("SELECT folder FROM unresolved_launches WHERE folder IS NOT NULL").all();
    return rows.some(({ folder }) => typeof folder === "string" && isInsideRoot(root, folder));
  }

  public inventoryReason(): BulkMoveHoldResult["inventory"]["reason"] {
    if (this.liveWrites.size !== 0) return "start-in-flight";
    // An upgraded connector can inherit daemon writes outside this journal.
    // A restarted connector can also have dropped the prior instance's rows.
    return this.open().prepare("SELECT 1 FROM unresolved_launches LIMIT 1").get() === undefined
      ? "coverage-unproven" : "start-unconfirmed";
  }

  public canCreate(id: string): boolean {
    return this.get(id) === undefined;
  }

  private generation(daemonGeneration: number): string {
    return `${this.instance}:${daemonGeneration}`;
  }

  // A retry has no expiry. Keep even revoked IDs and refuse new records at the limit.
  public consumeCreate(id: string, daemonGeneration: number): boolean {
    const result = this.open().prepare(`
      INSERT INTO start_attempts (id, generation)
      SELECT ?, ? WHERE (SELECT COUNT(*) FROM start_attempts) < ?
      ON CONFLICT(id) DO NOTHING
    `).run(id, this.generation(daemonGeneration), this.capacity);
    if (result.changes === 0 && this.canCreate(id)) throw new Error("Managed start store is full");
    return result.changes === 1;
  }

  public bind(id: string, daemonGeneration: number, pane: WorkspaceCreateActionResult): void {
    const result = this.open().prepare(`
      UPDATE start_attempts SET workspace = ?, pane = ?, terminal = ?
      WHERE id = ? AND generation = ? AND workspace IS NULL
    `).run(pane.workspaceId, pane.paneId, pane.terminalId, id, this.generation(daemonGeneration));
    if (result.changes !== 1) throw new Error("Managed start create binding was lost");
  }

  public hasAvailablePane(paneId: string, generation: number): boolean {
    return this.existingDatabase()?.prepare(
      "SELECT 1 FROM start_attempts WHERE pane = ? AND generation = ? AND started = 0 AND revoked = 0 LIMIT 1",
    ).get(paneId, this.generation(generation)) !== undefined;
  }

  public canStart(id: string, daemonGeneration: number, paneId: string, terminalId: string): boolean {
    const row = this.get(id);
    return row?.generation === this.generation(daemonGeneration) && row.pane === paneId
      && row.terminal === terminalId && row.revoked === 0 && row.started === 0;
  }

  private writeReceipt(operation: (database: DatabaseSync) => boolean): boolean {
    const database = this.open();
    database.exec("BEGIN IMMEDIATE");
    try {
      const written = operation(database);
      database.exec("COMMIT");
      return written;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  public consumeStart(id: string, daemonGeneration: number, paneId: string, terminalId: string, receipt: ProvisionalStartReceipt): boolean {
    const consume = (database: DatabaseSync): boolean => {
      const start = database.prepare(`
        UPDATE start_attempts SET started = 1
        WHERE id = ? AND generation = ? AND pane = ? AND terminal = ? AND revoked = 0 AND started = 0
      `).run(id, this.generation(daemonGeneration), paneId, terminalId);
      if (start.changes !== 1) return false;
      database.prepare("INSERT INTO start_receipts (id, result) VALUES (?, ?)").run(id, JSON.stringify(receipt));
      return true;
    };
    const database = this.open();
    return database.isTransaction ? consume(database) : this.writeReceipt(consume);
  }

  public settleStart(id: string, result: StartResultReceipt["result"]): void {
    const saved = this.open().prepare(`
      UPDATE start_receipts SET result = json_set(result, '$.result', json(?))
      WHERE id = ? AND result IS NOT NULL AND refusal IS NULL
        AND EXISTS (SELECT 1 FROM start_attempts WHERE id = ? AND pane = ? AND terminal = ?)
    `).run(JSON.stringify(result), id, id, result.paneId, result.agentId);
    if (saved.changes !== 1) throw new Error("Managed start result could not be recorded");
  }

  public sampleStart(id: string, generation: number, pane: string, process: ProcessIdentity | undefined,
    verified = false, sampledAtMs?: number, daemonIdentity?: string): void {
    if (this.closed) return;
    this.open().prepare(`
      UPDATE start_receipts SET sample = ? WHERE id = ? AND sample IS NULL
        AND EXISTS (SELECT 1 FROM start_attempts WHERE id = ? AND generation = ? AND pane = ? AND started = 1)
    `).run(JSON.stringify({ launchIdentity: verified ? "verified" : "unavailable", process, sampledAtMs, daemonIdentity }), id, id, this.generation(generation), pane);
  }

  public launchCandidates(target: LaunchProofTarget, generation: number, leg: string): LaunchCandidate[] | undefined {
    return this.readLaunchCandidates(target, { generation, leg });
  }

  /** `unsaved` also finds this terminal's launch that was saved without its Herdr, as Windows can leave one. */
  public geminiGatewayLane(target: LaunchProofTarget, daemonIdentity: string, session?: string, unsaved = false): GeminiGatewayLane | undefined {
    const database = this.existingDatabase();
    if (database === undefined) return undefined;
    const row = database.prepare(`
      SELECT attempts.id, terminal, daemon = ? AS currentDaemon, daemon IS NULL AS daemonUnsaved,
        CASE WHEN length(CAST(result AS BLOB)) <= 65536 THEN result END AS result
      FROM (
        SELECT attempts.id, attempts.terminal, attempts.rowid AS receiptOrder, start_receipts.result,
          COALESCE(json_extract(sample, '$.daemonIdentity'), json_extract(result, '$.daemonIdentity')) AS daemon,
          json_extract(result, '$.terminalReleased') AS released,
          json_extract(result, '$.result.sessionId') AS bound, json_extract(result, '$.expectedSessionId') AS expected
        ${gatewayLaneRows(database)} AND workspace = ?
      ) AS attempts
      WHERE (terminal = ? AND (daemon = ? OR ? AND daemon IS NULL) AND released IS NOT 1) OR ? COLLATE NOCASE IN (bound, expected)
        OR id IN (SELECT start FROM gemini_conversations WHERE session = ? COLLATE NOCASE)
      ORDER BY (terminal = ? AND (daemon = ? OR ? AND daemon IS NULL) AND released IS NOT 1) DESC, receiptOrder DESC LIMIT 1
    `).get(daemonIdentity, target.paneId, target.workspaceId, target.terminalId, daemonIdentity, Number(unsaved), session ?? null,
      session ?? null, target.terminalId, daemonIdentity, Number(unsaved));
    if (row === undefined) return undefined;
    const receipt = (typeof row.result === "string" ? JSON.parse(row.result) : undefined) as ProvisionalStartReceipt | undefined;
    if (typeof row.id !== "string" || typeof row.terminal !== "string" || receipt?.launch?.childEnv === undefined) {
      throw new Error("Unreadable Gemini gateway receipt");
    }
    return { ...target, id: row.id, terminalId: row.terminal, marker: receipt.launch,
      currentDaemon: row.currentDaemon === 1, ...(unsaved && row.daemonUnsaved === 1 && { unsavedDaemon: daemonIdentity }) };
  }

  /** Never replaces a saved identity. The sample is what the launch proof reads; the receipt stands until there is one. */
  public saveGeminiLaunchDaemon(id: string, daemonIdentity: string): void {
    this.open().prepare(`
      UPDATE start_receipts SET result = json_set(result, '$.daemonIdentity', ?),
        sample = CASE WHEN sample IS NULL THEN NULL ELSE json_set(sample, '$.daemonIdentity', ?) END
      WHERE id = ? AND COALESCE(json_extract(sample, '$.daemonIdentity'), json_extract(result, '$.daemonIdentity')) IS NULL
    `).run(daemonIdentity, daemonIdentity, id);
  }

  /** The gateway lane this terminal was started by, wherever the pane has moved to since. */
  public geminiTerminalLane(terminalId: string, selector: string | Readonly<{ argvDigest: string }>): Pick<GeminiGatewayLane, "id" | "marker"> | undefined {
    const windows = typeof selector !== "string";
    const rows = this.existingDatabase()?.prepare(`
      SELECT attempts.id, CASE WHEN length(CAST(result AS BLOB)) <= 65536 THEN result END AS result
      FROM start_attempts AS attempts JOIN start_receipts USING (id)
      LEFT JOIN launch_settlements ON attempt = attempts.id
      WHERE terminal = ? AND started = 1 AND refusal IS NULL
        AND (outcome IS NULL OR outcome = 'ready') AND json_type(result, '$.launch.childEnv') = 'object'
        AND ${windows ? "json_extract(result, '$.launch.argvDigest')" :
          "COALESCE(json_extract(sample, '$.daemonIdentity'), json_extract(result, '$.daemonIdentity'))"} = ?
        AND json_extract(result, '$.terminalReleased') IS NOT 1
      ORDER BY attempts.rowid DESC LIMIT ${windows ? 2 : 1}
    `).all(terminalId, windows ? selector.argvDigest : selector);
    if (rows?.length !== 1) return undefined;
    const [row] = rows;
    if (row === undefined) return undefined;
    const receipt = (typeof row.result === "string" ? JSON.parse(row.result) : undefined) as ProvisionalStartReceipt | undefined;
    if (typeof row.id !== "string" || receipt?.launch?.childEnv === undefined) throw new Error("Unreadable Gemini gateway receipt");
    return { id: row.id, marker: receipt.launch };
  }

  public hasGeminiGatewayLane(paneId: string): boolean {
    const database = this.existingDatabase();
    return database !== undefined && gatewayPaneIn(database, paneId);
  }

  public runsOnGeminiGateway(lane: GeminiListedLane): boolean {
    const database = this.existingDatabase();
    return database !== undefined && readGeminiGatewayLane(database, lane);
  }

  /** Reads every pane and needs no socket identity, so a conversation is found wherever it began. Throws on an unreadable store. */
  public geminiGatewayConversation(sessionId: string): boolean {
    const database = this.existingDatabase();
    return database !== undefined && gatewayConversationIn(database, sessionId);
  }

  public hasStartRecords(): boolean {
    return this.existingDatabase() !== undefined;
  }

  /** Never decided by terminal, which changes on upgrade and is released by own-login starts. */
  public geminiConversationRoute(sessionId: string, paneId: string, folder?: string): "gateway" | "own-login" | "unrecorded" {
    const database = this.existingDatabase();
    return database === undefined ? "own-login" : readGeminiConversationRoute(database, sessionId, paneId, folder);
  }

  /** False for a recorded conversation, which gets its answer whatever folder is asked from. */
  public geminiFolderDecides(sessionId: string): boolean {
    const database = this.existingDatabase();
    return database !== undefined && readGeminiFolderDecides(database, sessionId);
  }

  public rememberedGeminiRoute(sessionId: string): "gateway" | "own-login" | "unrouted" | undefined {
    const database = this.existingDatabase();
    return database === undefined ? undefined : rememberedRouteIn(database, sessionId);
  }

  /** For an agy shown not to be a gateway one. A conversation first seen on the gateway stays there. */
  public rememberOwnGeminiConversation(sessionId: string): boolean {
    sessionId = sessionId.toLowerCase();
    const known = this.rememberedGeminiRoute(sessionId);
    if (known !== undefined) return known !== "unrouted";
    this.open().prepare("INSERT OR IGNORE INTO gemini_own (session) VALUES (?)").run(sessionId);
    this.open().prepare("DELETE FROM gemini_unclear WHERE session = ? COLLATE NOCASE AND unrouted = 0").run(sessionId);
    return true;
  }

  /** True once an own-login start has taken this terminal back from its latest gateway lane. */
  public releasedGeminiTerminal(target: LaunchProofTarget): boolean {
    return this.existingDatabase()?.prepare(`
      SELECT json_extract(result, '$.terminalReleased') AS released
      FROM start_attempts JOIN start_receipts USING (id)
      WHERE workspace = ? AND pane = ? AND terminal = ? AND json_type(result, '$.launch.childEnv') = 'object'
      ORDER BY start_attempts.rowid DESC LIMIT 1
    `).get(target.workspaceId, target.paneId, target.terminalId)?.released === 1;
  }

  /** An own-login start takes the terminal back; the gateway conversations stay recorded by ID. */
  public releaseGeminiTerminal(target: LaunchProofTarget): void {
    this.existingDatabase()?.prepare(`
      UPDATE start_receipts SET result = json_set(result, '$.terminalReleased', json('true'))
      WHERE id IN (SELECT id FROM start_attempts WHERE workspace = ? AND pane = ? AND terminal = ?)
        AND json_type(result, '$.launch.childEnv') = 'object'
    `).run(target.workspaceId, target.paneId, target.terminalId);
  }

  /** False for a conversation first seen on the own sign-in, or unrouted: neither becomes a gateway one. */
  public recordGeminiGatewayConversation(id: string, sessionId: string): boolean {
    sessionId = sessionId.toLowerCase();
    const known = this.rememberedGeminiRoute(sessionId);
    if (known !== undefined && known !== "gateway") return false;
    if (!this.geminiLaneHolds(id, sessionId)) {
      this.writeReceipt(database => {
        this.bindGeminiGatewaySession(id, sessionId);
        // Kept here too, because settling the start replaces the receipt's result.
        database.prepare("INSERT OR IGNORE INTO gemini_conversations (session, start) VALUES (?, ?)").run(sessionId, id);
        return true;
      });
    }
    this.open().prepare("DELETE FROM gemini_unclear WHERE session = ? COLLATE NOCASE AND unrouted = 0").run(sessionId);
    return true;
  }

  /** An unrouted sighting stays; one left by a failed read lasts until the lane is verified. */
  public recordUnclearGeminiConversation(sessionId: string, unrouted: boolean): void {
    sessionId = sessionId.toLowerCase();
    const known = this.rememberedGeminiRoute(sessionId);
    if (known !== undefined && known !== "unrouted") return;
    this.open().prepare(`
      INSERT INTO gemini_unclear (session, unrouted) VALUES (?, ?)
      ON CONFLICT(session) DO UPDATE SET unrouted = max(unrouted, excluded.unrouted)
    `).run(sessionId, Number(unrouted));
  }

  private unclearGeminiConversation(sessionId: string): "unrouted" | "unread" | undefined {
    const database = this.existingDatabase();
    return database === undefined ? undefined : unclearGeminiIn(database, sessionId);
  }

  /** The ticket of this gateway conversation's lane whose counting launch is latest; never an older lane's. */
  public geminiConversationTicket(sessionId: string): string | undefined {
    const database = this.open();
    const agents = database.prepare(`
      SELECT DISTINCT json_extract(result, '$.cairnAgentId') AS agent FROM start_attempts JOIN start_receipts USING (id)
      WHERE started = 1 AND refusal IS NULL AND json_type(result, '$.launch.childEnv') = 'object'
        AND (${RECEIPT_HOLDS} OR id IN (SELECT start FROM gemini_conversations WHERE session = ? COLLATE NOCASE))
    `).all(sessionId, sessionId).flatMap(({ agent }) => typeof agent === "string" ? [agent] : []);
    const newest = [...readLaneReadings(database, agents).values()].sort((left, right) => right.launch - left.launch)[0];
    return newest?.ticket;
  }

  public geminiLaneHolds(id: string, sessionId: string): boolean {
    return this.existingDatabase()?.prepare(`
      SELECT 1 FROM start_receipts WHERE id = ? AND ${RECEIPT_HOLDS}
      UNION ALL SELECT 1 FROM gemini_conversations WHERE start = ? AND session = ? COLLATE NOCASE LIMIT 1
    `).get(id, sessionId, id, sessionId) !== undefined;
  }

  private bindGeminiGatewaySession(id: string, sessionId: string): void {
    this.open().prepare(`
      UPDATE start_receipts SET result = json_set(result, '$.result.sessionId', ?)
      WHERE id = ? AND refusal IS NULL AND json_type(result, '$.result.sessionId') = 'null'
        AND ${RECEIPT_SESSION} IS NULL AND json_type(result, '$.launch.childEnv') = 'object'
    `).run(sessionId, id);
  }

  public geminiCaptureCandidates(target: LaunchProofTarget, daemonIdentity: string): LaunchCandidate[] | undefined {
    return this.readLaunchCandidates(target, { daemonIdentity });
  }

  private readLaunchCandidates(target: LaunchProofTarget,
    proof: CandidateScope): LaunchCandidate[] | undefined {
    const capture = "daemonIdentity" in proof;
    if (this.closed) return undefined;
    try {
      const database = capture ? this.existingDatabase() : this.database;
      if (database === undefined) return undefined;
      const rowLimit = 1024;
      const byteLimit = 65536;
      const generationFilter = capture ? "" : "AND generation = ?";
      const scope = capture ? [] : [this.generation(proof.generation)];
      const ids = database.prepare(`
        SELECT CASE WHEN length(CAST(id AS BLOB)) <= 128 THEN id END AS id
        FROM start_attempts
        WHERE workspace = ? AND pane = ? AND terminal = ? ${generationFilter} AND started = 1
        ORDER BY start_attempts.id LIMIT ?
      `).all(target.workspaceId, target.paneId, target.terminalId, ...scope, rowLimit + 1);
      if (ids.length > rowLimit) return undefined;
      const read = database.prepare(`
        SELECT attempts.id, length(CAST(result AS BLOB)) + length(CAST(sample AS BLOB)) AS bytes,
          CASE WHEN length(CAST(result AS BLOB)) <= ? THEN result END AS result,
          CASE WHEN length(CAST(sample AS BLOB)) <= ? THEN sample END AS sample
        FROM start_attempts AS attempts JOIN start_receipts USING (id)
          LEFT JOIN launch_settlements ON attempt = attempts.id
        WHERE attempts.id = ? AND workspace = ? AND pane = ? AND terminal = ?
          ${generationFilter} AND started = 1 AND refusal IS NULL AND sample IS NOT NULL
          AND (outcome IS NULL OR outcome = 'ready')
      `);
      const candidates: LaunchCandidate[] = [];
      let remaining = byteLimit;
      for (const { id } of ids) {
        if (typeof id !== "string") return undefined;
        const row = read.get(remaining, remaining, id, target.workspaceId, target.paneId, target.terminalId,
          ...scope);
        if (row === undefined) continue;
        if (typeof row.bytes !== "number" || row.bytes > remaining
          || typeof row.result !== "string" || typeof row.sample !== "string") return undefined;
        remaining -= row.bytes;
        const candidate = launchCandidate(id, row.result, row.sample, proof);
        if (candidate === null) continue;
        if (candidate === undefined || candidates.length === 16) return undefined;
        candidates.push(candidate);
      }
      return candidates;
    } catch (error: unknown) {
      if (capture) throw error;
      return undefined;
    }
  }

  public verifiedSample(id: string, generation: number, leg: string): { marker: LaunchEvidence; process: ProcessIdentity; sampledAtMs?: number } | undefined {
    const row = this.open().prepare(`
      SELECT result, sample FROM start_receipts JOIN start_attempts USING (id)
      WHERE id = ? AND generation = ? AND started = 1 AND refusal IS NULL AND sample IS NOT NULL
    `).get(id, this.generation(generation));
    if (typeof row?.result !== "string" || typeof row.sample !== "string") return undefined;
    const marker = (JSON.parse(row.result) as ProvisionalStartReceipt).launch;
    const sample = JSON.parse(row.sample) as { launchIdentity: LaunchSample["launchIdentity"] | "unavailable"; process?: ProcessIdentity; sampledAtMs?: number };
    if (marker?.leg !== leg || sample.launchIdentity !== "verified" || sample.process === undefined
      || sample.process.startedAtMs < marker.notBeforeMs) return undefined;
    return { marker, process: sample.process, ...(sample.sampledAtMs === undefined ? {} : { sampledAtMs: sample.sampledAtMs }) };
  }

  /** Open Gemini launch request across connector restarts; undefined without a verified process, once settled, or past deadline. */
  public geminiRequestedLaunch(id: string, nowMs: number): Readonly<{
    marker: LaunchEvidence;
    requestedModel: string;
    requestedEffort?: AgentEffortLevel;
    process: ProcessIdentity;
  }> | undefined {
    const row = this.open().prepare(`
      SELECT result, sample FROM start_receipts
      JOIN start_attempts USING (id)
      LEFT JOIN launch_settlements ON attempt = id
      WHERE id = ? AND started = 1 AND refusal IS NULL AND result IS NOT NULL
        AND outcome IS NULL AND proof IS NULL
    `).get(id);
    if (typeof row?.result !== "string" || typeof row.sample !== "string") return undefined;
    const marker = (JSON.parse(row.result) as ProvisionalStartReceipt).launch;
    if (marker?.runtime?.kind !== "gemini" || typeof marker.requestedModel !== "string") return undefined;
    if (typeof marker.deadlineAtMs !== "number" || nowMs > marker.deadlineAtMs) return undefined;
    const sample = JSON.parse(row.sample) as { launchIdentity?: string; process?: ProcessIdentity };
    if (sample.launchIdentity !== "verified" || sample.process === undefined
      || sample.process.startedAtMs < marker.notBeforeMs) return undefined;
    return {
      marker,
      requestedModel: marker.requestedModel,
      ...(marker.requestedEffort === undefined ? {} : { requestedEffort: marker.requestedEffort }),
      process: sample.process,
    };
  }

  /** Recorded launch process of an unended model-mismatch refusal, for rechecking whether it has exited. */
  public geminiMismatchProcess(id: string): Readonly<{ process: ProcessIdentity; argvDigest: string }> | undefined {
    const row = this.open().prepare(`
      SELECT result, sample, model_mismatch FROM start_receipts
      JOIN start_attempts USING (id)
      JOIN launch_settlements ON attempt = id
      WHERE id = ? AND started = 1 AND refusal IS NULL AND result IS NOT NULL AND model_mismatch IS NOT NULL
    `).get(id);
    if (typeof row?.result !== "string" || typeof row.sample !== "string" || typeof row.model_mismatch !== "string") return undefined;
    const mismatch = JSON.parse(row.model_mismatch) as Readonly<{ agentEnded?: boolean }>;
    if (mismatch.agentEnded === true) return undefined;
    const marker = (JSON.parse(row.result) as ProvisionalStartReceipt).launch;
    const sample = JSON.parse(row.sample) as { launchIdentity?: string; process?: ProcessIdentity };
    if (marker === undefined || sample.launchIdentity !== "verified" || sample.process === undefined
      || sample.process.startedAtMs < marker.notBeforeMs) return undefined;
    return { process: sample.process, argvDigest: marker.argvDigest };
  }

  public refuse(id: string, generation: number, create: boolean, code: UplinkRefusalCode, noWriteRequest?: string): void {
    this.writeReceipt(database => {
      if (create) database.prepare(`
        INSERT INTO start_attempts (id, revoked)
        SELECT ?, 1 WHERE (SELECT COUNT(*) FROM start_attempts) < ? ON CONFLICT(id) DO NOTHING
      `).run(id, this.capacity);
      const revoked = database.prepare(`
        UPDATE start_attempts SET revoked = 1
        WHERE id = ? AND (generation = ? OR (? = 1 AND generation IS NULL)) AND (workspace IS NULL) = ?
      `).run(id, this.generation(generation), Number(create), Number(create));
      if (revoked.changes !== 1) return false;
      database.prepare(`
        INSERT INTO start_receipts (id, refusal) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET refusal = excluded.refusal
      `).run(id, code);
      if (noWriteRequest !== undefined) database.prepare(`
        INSERT INTO launch_settlements (attempt, request, outcome) VALUES (?, ?, 'no-write')
        ON CONFLICT(attempt) DO NOTHING
      `).run(id, noWriteRequest);
      return true;
    });
  }

  public read(id: string, revoke: boolean, daemonGeneration: number): StartAttemptActionResult {
    const database = this.open();
    if (revoke) {
      const updated = database.prepare("UPDATE start_attempts SET revoked = 1 WHERE id = ?").run(id);
      if (updated.changes === 0) {
        const inserted = database.prepare(`
          INSERT INTO start_attempts (id, revoked)
          SELECT ?, 1 WHERE (SELECT COUNT(*) FROM start_attempts) < ?
          ON CONFLICT(id) DO UPDATE SET revoked = 1
        `).run(id, this.capacity);
        if (inserted.changes !== 1) throw new Error("Managed start store is full");
      }
    }
    const row = this.get(id);
    if (row === undefined) return { kind: "missing" };
    const stored = database.prepare("SELECT result, refusal FROM start_receipts WHERE id = ?").get(id);
    const refusal = typeof stored?.refusal === "string" ? stored.refusal as UplinkRefusalCode : undefined;
    if (row.workspace === null || row.pane === null || row.terminal === null) {
      if (refusal !== undefined) return { kind: "revoked", refusal };
      return { kind: row.generation === null ? "revoked" : "create-unconfirmed" };
    }
    const pane = { workspaceId: row.workspace, paneId: row.pane, terminalId: row.terminal };
    if (refusal !== undefined) return { kind: "bound", pane, start: "revoked", refusal };
    const start = row.started === 1 ? "consumed"
      : row.revoked === 1 || row.generation !== this.generation(daemonGeneration) ? "revoked" : "available";
    const receipt = publicStartReceipt(stored?.result);
    return { kind: "bound", pane, start, ...(receipt === undefined ? {} : { receipt }) };
  }

  public profilePanes(): string[] {
    return this.open().prepare("SELECT pane FROM profile_bindings").all().map(row => String(row.pane));
  }

  public profileBinding(pane: string): ProfileBinding | undefined {
    return this.open().prepare("SELECT * FROM profile_bindings WHERE pane = ?").get(pane) as ProfileBinding | undefined;
  }

  public bindProfile(pane: WorkspaceCreateActionResult, marker: string, cwd: string, source: ProfileLaunchSource, expires: number): string {
    const receipt = randomUUID();
    this.open().prepare(`
      INSERT INTO profile_bindings (pane, receipt, workspace, terminal, marker, cwd, source, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pane) DO UPDATE SET receipt = excluded.receipt, workspace = excluded.workspace,
        terminal = excluded.terminal, marker = excluded.marker, cwd = excluded.cwd,
        source = excluded.source, expires = excluded.expires, claimed = 0
    `)
      .run(pane.paneId, receipt, pane.workspaceId, pane.terminalId, marker, cwd, JSON.stringify(source), expires);
    return receipt;
  }

  public setProfileClaim(receipt: string, claimed: boolean): boolean {
    return this.open().prepare("UPDATE profile_bindings SET claimed = ? WHERE receipt = ? AND claimed = ?")
      .run(Number(claimed), receipt, Number(!claimed)).changes === 1;
  }

  public forgetProfiles(panes: readonly string[]): void {
    if (panes.length !== 0) this.open().prepare(`DELETE FROM profile_bindings WHERE pane IN (${panes.map(() => "?").join(", ")})`).run(...panes);
  }

  public close(): void {
    this.closed = true;
    clearTimeout(this.recheck);
    this.database?.close();
    this.database = undefined;
  }
}

function launchCandidate(id: string, result: string, value: string, proof: CandidateScope): LaunchCandidate | null | undefined {
  const sample = JSON.parse(value) as { launchIdentity?: unknown; process?: ProcessIdentity; daemonIdentity?: string };
  if (sample.launchIdentity === "unavailable") return null;
  if (sample.launchIdentity !== "verified") return undefined;
  const marker = (JSON.parse(result) as ProvisionalStartReceipt).launch;
  const process = sample.process;
  if (typeof marker?.leg !== "string" || typeof marker.link !== "string" || !marker.link
    || typeof marker.argvDigest !== "string" || !/^[a-f0-9]{64}$/.test(marker.argvDigest)
    || !Number.isFinite(marker.notBeforeMs) || marker.notBeforeMs <= 0
    || !process || !Number.isSafeInteger(process.pid) || process.pid <= 0
    || !Number.isFinite(process.startedAtMs) || process.startedAtMs < marker.notBeforeMs) return undefined;
  if ("daemonIdentity" in proof ? marker.childEnv === undefined || sample.daemonIdentity !== proof.daemonIdentity : marker.leg !== proof.leg) return null;
  return { id, marker, process };
}

// A launch that ran may have made a conversation, which must stay unknown rather than read as own sign-in.
const MARK_LAUNCH_RAN = "UPDATE start_receipts SET result = json_set(result, '$.launch.ran', 1) WHERE id = ?";

export function startAttemptsPath(stateRoot: string, nodeId: string): string {
  return join(stateRoot, `start-attempts-${createHash("sha256").update(nodeId).digest("hex")}.sqlite`);
}

/**
 * Each ID's newest launch in journal order that is not proven ineffective decides its ticket, and
 * only a ready one with a recorded key supplies it. An older key never stands in for a newer launch.
 * A changed ticket wins until such a launch is journaled after the change.
 */
export function readLaneTickets(database: DatabaseSync, cairnAgentIds: readonly string[]): ReadonlyMap<string, string> {
  return new Map([...readLaneReadings(database, cairnAgentIds)]
    .flatMap(([agent, { ticket }]) => ticket === undefined ? [] : [[agent, ticket] as const]));
}

/**
 * How the script in this launcher folder ended, or undefined while it can still run or be running. Fences one that
 * never ran. A folder that is gone says nothing, so it counts as having run.
 */
function launcherEnd(folder: string): "never-ran" | "ran" | undefined {
  if (!existsSync(folder)) return "ran";
  const owner = join(folder, "pid");
  if (writeFileDurablyExclusive(owner, "fenced:restart\n", 0o600).written) return "never-ran";
  const claim = readFileSync(owner, "utf8");
  if (claim.startsWith("fenced:")) return "never-ran";
  const pid = Number(claim);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "ran";
    // Another user's process holds the number; anything else is unexpected.
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  return undefined;
}

/**
 * No host reads back a launch the connector made its own attempt for (its attempt is its request),
 * so one an earlier run left unfinished is ended here, or it would count for its lane for good.
 */
function endOwnLaunches(database: DatabaseSync, launcherRoot: string, onDiagnostic: (message: string, error: unknown) => void,
  only?: ReadonlySet<string>): Set<string> {
  const unended = new Set<string>();
  const left = database.prepare(`
    SELECT settlement.request AS request, settlement.attempt AS attempt, json_extract(receipt.result, '$.launch.link') AS link,
      json_extract(receipt.result, '$.launch.script') AS script
    FROM launch_settlements AS settlement JOIN start_receipts AS receipt ON receipt.id = settlement.attempt
    WHERE settlement.attempt = settlement.request AND settlement.outcome IS NULL
  `).all();
  const windowsRoot = join(dirname(launcherRoot), "gemini-windows");
  for (const { request, attempt, link, script } of left) {
    // Only a folder directly under the root is ever removed, so a wrong link cannot take the root with it.
    const folder = typeof link === "string" && dirname(dirname(link)) === launcherRoot ? dirname(link) : undefined;
    // On Windows the link is agy itself; what belongs to the launch are its files beside the arguments file.
    const argumentsFile = typeof script === "string" && dirname(script) === windowsRoot ? script : undefined;
    if (folder === undefined && argumentsFile === undefined || only !== undefined && !only.has(String(request))) continue;
    if (!endOwnLaunch(database, { request: String(request), attempt: String(attempt), folder, argumentsFile }, onDiagnostic)) {
      unended.add(String(request));
    }
  }
  return unended;
}

/** Settles one launch that is over; false while it has no outcome. Each on its own, so none keeps the connector from starting. */
function endOwnLaunch(database: DatabaseSync,
  { request, attempt, folder, argumentsFile }: Readonly<{ request: string; attempt: string; folder: string | undefined; argumentsFile: string | undefined }>,
  onDiagnostic: (message: string, error: unknown) => void): boolean {
  try {
    const end = folder === undefined ? endGeminiLaunch(argumentsFile!, error => { onDiagnostic("A Gemini launch process could not be checked.", error); }) : launcherEnd(folder);
    if (end === undefined) return false;
    if (end === "ran") database.prepare(MARK_LAUNCH_RAN).run(attempt);
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
    database.prepare("UPDATE launch_settlements SET outcome = 'fenced' WHERE request = ?").run(request);
    return true;
  } catch (error: unknown) {
    onDiagnostic("An unfinished launch could not be ended at start.", error);
    return false;
  }
}

/** The one rule for which launch counts: each agent's newest, by journal order, and the ticket it reads now. */
function readLaneReadings(database: DatabaseSync, cairnAgentIds: readonly string[]) {
  const readings = new Map<string, Readonly<{ launch: number; ticket: string | undefined }>>();
  const names = new Set(database.prepare(`
    SELECT name FROM pragma_table_info('start_attempts') UNION ALL SELECT name FROM sqlite_schema WHERE name = 'lane_ticket_changes'
  `).all().map(row => row.name));
  // A store file its writer has not filled yet holds no launches.
  if (cairnAgentIds.length === 0 || !names.has("id")) return readings;
  // The first ticketed start adds the ticket column, and only a writer adds the change table.
  const launchTicket = names.has("ticket") ? "attempt.ticket" : "NULL";
  const changes = names.has("lane_ticket_changes") ? "lane_ticket_changes" : "(SELECT NULL AS agent, NULL AS ticket, NULL AS settlement)";
  // One statement reads launches and changes from one snapshot.
  const rows = database.prepare(`
    WITH asked AS MATERIALIZED (SELECT value AS agent FROM json_each(?)),
    launches AS (
      SELECT json_extract(receipt.result, '$.cairnAgentId') AS agent, settlement.rowid AS launch, settlement.outcome, ${launchTicket} AS ticket,
        row_number() OVER (PARTITION BY json_extract(receipt.result, '$.cairnAgentId') ORDER BY settlement.rowid DESC) AS newest
      FROM launch_settlements AS settlement
        JOIN start_receipts AS receipt ON receipt.id = settlement.attempt
        JOIN start_attempts AS attempt ON attempt.id = settlement.attempt
      WHERE (settlement.outcome IS NULL OR settlement.outcome = 'ready')
        AND json_extract(receipt.result, '$.cairnAgentId') IN (SELECT agent FROM asked)
    )
    SELECT asked.agent, COALESCE(launches.launch, 0) AS launch, CASE
      WHEN change.settlement >= COALESCE(launches.launch, 0) THEN change.ticket
      WHEN launches.outcome = 'ready' THEN launches.ticket
    END AS ticket
    FROM asked LEFT JOIN launches ON launches.agent = asked.agent AND newest = 1
      LEFT JOIN ${changes} AS change ON change.agent = asked.agent
  `).all(JSON.stringify([...new Set(cairnAgentIds)]));
  for (const { agent, launch, ticket } of rows) {
    if (typeof agent === "string") readings.set(agent, { launch: Number(launch), ticket: isLaneTicketKey(ticket) ? ticket : undefined });
  }
  return readings;
}
