import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { configureDurability, syncDirectory } from "@cairn/connector";
import { parsePullRequestRef, type TrackedWorkBoardSettingResultMessage } from "@cairn/contract";
import {
  BOARD_SETTING_FIELDS,
  BOARD_SETTING_LIMIT,
  BOARD_SETTING_OPERATOR_FROM_ROUND,
  DEPLOY_RECORD_CONNECTION_ID,
  boardSettingAuthorSchema,
  boardSettingChangeSchema,
  completionObservationSchema,
  doneCheckSchema,
  evidenceRoleSchema,
  externalRefSchema,
  initiativeRegistrationSchema,
  itemPatchSchema,
  keelSourceSchema,
  refreshScopeSchema,
  registrationSchema,
  scopeKey,
  sourceSnapshotSchemas,
  storedSnapshotSchemas,
  trackedActorSchema,
  workflowOverrideSchema,
  workflowSettingRecordSchema,
  TRACKED_STATES,
  type BoardSettingAuthor,
  type CompletionObservation,
  type EvidenceRole,
  type ExternalRef,
  type Observation,
  type RefreshResult,
  type RefreshScope,
  type ScopeFor,
  type SourceSnapshot,
  type StoredSnapshot,
  type TrackedActor,
  type TrackedItem,
  type TrackedState,
  type WorkflowOverride,
} from "@cairn/contract/tracked-work";
import { orchestratorNameSchema } from "@cairn/contract/tracked-work-page";
import { filedAddress, storedRepositoryNames } from "./repository-names.ts";
import { BOARD_EVIDENCE_TABLES, BOARD_RECORD_TABLES, BoardRecordError, checkedPass, readBoardCommits, readBoardEvidence, readBoardList, readBoardRecord, readBoardSteps, writePass, type BoardEvidence, type BoardListDraft, type BoardPass, type BoardRecord } from "./tracked-work-board-record.ts";
import type { ListedProject } from "./tracked-work-drivers.ts";
import { linearUuid, requestKey, sameLinearProject } from "./tracked-work-keys.ts";
import { PR_STATUS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { decodeOutsideEntries, encodeOutsideEntries, oneAnswerPerIssue, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { decodeRequirementsEntries, encodeRequirementsEntries, type RequirementsEntries } from "./tracked-work-ticket-requirements.ts";

export type TrackedWorkDatabase = Pick<DatabaseSync, "exec" | "close" | "isTransaction"> & {
  prepare(sql: string): Pick<StatementSync, "get" | "run" | "all">;
};

export type TrackedWorkStoreOptions = Readonly<{
  databaseFactory?: (path: string) => TrackedWorkDatabase;
  busyTimeoutMs?: number;
  platform?: NodeJS.Platform;
  now?: () => Date;
  newItemId?: () => string;
}>;

/** The write lock was held by another handle for the whole busy timeout; nothing was written, so the caller may retry. */
type Busy = Readonly<{ kind: "busy" }>;
type Invalid = Readonly<{ kind: "invalid"; message: string }>;

export type OpenResult = Readonly<{ kind: "opened"; store: TrackedWorkStore; created: boolean }> | Busy;
export type RegisterResult = Readonly<{ kind: "registered"; itemId: string; created: boolean }> | Invalid | Busy;
export type InitiativeRegisterResult = Readonly<{ kind: "registered"; initiativeId: string; created: boolean }> | Invalid | Busy;
export type StoredInitiative = Readonly<{ initiativeId: string; ref: ExternalRef; name: string | null; tier: string; addedBy?: TrackedActor }>;
export type SyncResult = Readonly<{ kind: "synced"; added: readonly string[]; removed: readonly string[] }> | Readonly<{ kind: "not-found" }> | Busy;
export type UpdateResult =
  | Readonly<{ kind: "updated" | "conflict"; item: TrackedItem }>
  | Readonly<{ kind: "not-found" }>
  | Invalid
  | Busy;

export type OrchestratorResult = Readonly<{ kind: "saved"; unchanged?: true }> | Readonly<{ kind: "not-found" }> | Invalid | Busy;
type WorkflowOverrideResult = Readonly<{ kind: "saved"; current: WorkflowOverride | null; previous: WorkflowOverride | null }> | Readonly<{ kind: "not-found" | "denied" }> | Invalid | Busy;

/** The board setting ready for use. It says for which projects the host works out next steps and is never permission to act. */
export type BoardSetting = TrackedWorkBoardSettingResultMessage["setting"];
type StoredBoardSetting = NonNullable<BoardSetting["previous"]>;
/** `denied`: the caller's proof had ended by the time of the write. `not-found`: a newly named project is not tracked. */
export type BoardSettingResult = Readonly<{ kind: "saved"; setting: BoardSetting }> | Readonly<{ kind: "not-found" | "denied" }> | Invalid | Busy;
const FIRST_BOARD_SETTING: StoredBoardSetting = {
  sequence: 0, listed: [], limit: BOARD_SETTING_LIMIT.first, operatorFromRound: BOARD_SETTING_OPERATOR_FROM_ROUND.first, unreadable: [], setAt: null, setBy: null,
};

/** Role, subject and scope are fixed when the refresh begins; the commit writes exactly this scope. */
export type RefreshTicket<Role extends EvidenceRole> = Readonly<{
  role: Role;
  subject: ExternalRef;
  scope: ScopeFor<Role>;
  scopeKey: string;
  sequence: number;
  startedAt: string;
  /** The tracked item this read serves; a commit is dropped once that item is removed. */
  itemId?: string;
}>;
/** `removed`: the item the read was for is gone, so no ticket was issued. */
export type BeginResult<Role extends EvidenceRole> = Readonly<{ kind: "begun"; ticket: RefreshTicket<Role> }> | Readonly<{ kind: "removed" }> | Busy;
type CheckWake = Readonly<{ kind: "wake"; address: string; head: string; episode: number; result: NonNullable<SourceSnapshot<"pr-status">["wakeResult"]>; waiting: boolean }>;
type CheckEvent = CheckWake | Readonly<{ kind: "restarted"; address: string; head: string; episode: number }>;
/** `filled`: this commit stored the item's canonical project ID where it was empty. */
export type CommitResult = Readonly<{ kind: "accepted"; filled?: true; checkEvent?: CheckEvent; checkError?: unknown }> | Readonly<{ kind: "superseded" | "removed" }> | Busy;
/** Derived state a project commit may carry; only that commit writes it, never registration or an input update. */
export type CommitOptions = Readonly<{ canonicalProjectId?: string; checkTick?: number }>;
export type StoredObservation<Role extends EvidenceRole> = Exclude<Observation<Role>, { outcome: "unread" }>;
export type ClearResult = Readonly<{ kind: "cleared"; before: number; after: number }> | Busy;
/** A read the store dropped as busy at begin or commit, keyed by `requestKey`. Held in memory only, so a restart drops it. */
export type LostAttempt = Readonly<{ itemId?: string }>;
export type DirectorSweepRecord = Readonly<{
  findings: readonly Readonly<{ key: string; seenAt: number; toldAt: number | null }>[];
  pending: Readonly<{ id: string; text: string; keys: readonly string[] }> | null;
}>;

const MIRROR_OUTCOMES = ["pending", "synced", "failed", "not-synchronized"] as const;
type MirrorOutcome = (typeof MIRROR_OUTCOMES)[number];
/** What a mirror writes for an item; any change to it is a new version. */
export type MirrorTuple = Readonly<{ targetStatusId: string | null; state: TrackedState; nextStep: string | null; stale: boolean }>;
/** A mutation sent and not yet settled by a readback: the version that sent it and the status or update ID it carried. */
type SentMarker = Readonly<{ version: number; id: string; at: string }>;
export type MirrorRow = Readonly<{
  itemId: string; version: number; step: number; desired: MirrorTuple; body: string; clientId: string; projectId: string | null;
  statusConfirmed: boolean; updateConfirmed: boolean; statusSent: SentMarker | null; updateSent: SentMarker | null;
  outcome: MirrorOutcome; reason: string | null; attempts: number;
  attemptedAt: string | null; confirmedAt: string | null; driftCheckedAt: string | null;
  confirmedTuple: MirrorTuple | null; progressAt: string | null; withdrawn: boolean;
}>;
/** The fields a checkpoint may change; version, desired tuple, body and client ID change only by staging a new version. */
export type MirrorChange = Partial<Omit<MirrorRow, "itemId" | "version" | "step" | "desired" | "body" | "clientId" | "withdrawn">>;
/** The mirror state the page reads. */
export type MirrorStatusRead = Readonly<{ outcome: MirrorOutcome; reason: string | null; version: number; attemptedAt: string | null; confirmedAt: string | null }>;
export type StageResult = Readonly<{ kind: "staged" | "unchanged"; row: MirrorRow }> | Readonly<{ kind: "not-found" }> | Busy;
export type CheckpointResult = Readonly<{ kind: "written"; row: MirrorRow }> | Readonly<{ kind: "conflict"; row: MirrorRow | undefined }> | Busy;

/** What was last seen on a ready ticket. A lane is kept with its machine, since only that machine can say the lane ended. */
export type WaitCover = Readonly<{ kind: "lane"; node: string; name: string }> | Readonly<{ kind: "pull-request"; id: string }>;
/** `since` is null until a pass confirms that nobody is on the ticket. `planKey` is the key the plan last named it by; a move to another team changes the ticket's own. */
export type ReadyWaitRow = Readonly<{ issueRef: ExternalRef; since: string | null; cover: WaitCover | null; planKey: string }>;

/**
 * A ticket seen outside its project's plan or, with `kind`, one told of as ready with nobody on it: then `outsideSince`
 * is the start of that wait, which tells it from the ticket's next wait. `crew` is the orchestrator last sent a message about it, `toldTimes` how
 * often a typed one named it to that crew, and `lastNoticeAt` the last message that was, or may have been, typed.
 * A `plan` row is about the project's unreadable plan: `issueId` is empty and `outsideSince` is the last good read.
 */
export type KeelNoticeRow = Readonly<{ kind?: "ready" | "plan"; issueId: string; outsideSince: string; crew: string | null; toldTimes: number; directorToldAt: string | null; lastNoticeAt: string | null }>;

export type RequiredCheckSource = "rule" | "protection";
/** `app` is the GitHub App the check must come from; null means any app. */
export type RequiredCheck = Readonly<{ name: string; app: number | null; sources: readonly RequiredCheckSource[] }>;
export type BranchChecks = Readonly<{ checks: readonly RequiredCheck[] }> | Readonly<{ failure: string }>;
/** `failure` stands for the branches the read could not name; an empty `checks` is GitHub saying nothing is required. */
export type RequiredChecksRead = Readonly<{ failure?: string; branches: ReadonlyMap<string, BranchChecks> }>;

type RequiredChecksList = Readonly<{ checks: readonly RequiredCheck[]; firstReadAt: string; readAt: string }>;
/** `earlier` is oldest first. `not-read` keeps the last list read, if there was one. */
export type StoredRequiredChecks = Readonly<{ earlier: readonly RequiredChecksList[] }> & (
  | Readonly<{ answer: "listed" | "nothing-required"; current: RequiredChecksList }>
  | Readonly<{ answer: "not-read"; failure: string; failedAt: string | null; current: RequiredChecksList | null }>);

/** The retained rows that name a repository: a project's keel link, completed members' PR links and PR merge reads. */
export const REPOSITORY_SOURCES = ["keel", "links", "merge"] as const;
type RepositorySource = (typeof REPOSITORY_SOURCES)[number];
type RepositoryRead = Readonly<{ repository: string; at: string }>;

/** The store sits beside the fleet state file. */
export function trackedWorkStorePath(statePath: string): string {
  return `${statePath}.tracked-work`;
}

/** A running sidecar holds a run lock here while it has the store open; a clear takes it first. */
export function trackedWorkHoldPath(storePath: string): string {
  return `${storePath}.hold`;
}

/** How long a write to the tracked-work or webhook store waits for another handle's lock before reporting busy. */
export const STORE_BUSY_TIMEOUT_MS = 500;
const SQLITE_BUSY = 5;
const BUSY: Busy = Object.freeze({ kind: "busy" });
const timestamp = completionObservationSchema.shape.startedAt;

const INITIATIVES_TABLE = `CREATE TABLE tracked_initiatives (
    initiative_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT,
    tier TEXT NOT NULL, registered_at TEXT NOT NULL,
    UNIQUE (connection_id, external_id)
  ) STRICT;`;

const SCHEMA = `
  CREATE TABLE tracked_items (
    item_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, external_id TEXT NOT NULL,
    words TEXT NOT NULL, tier TEXT NOT NULL, done_check TEXT NOT NULL, abandoned_at TEXT,
    registered_at TEXT NOT NULL, version INTEGER NOT NULL,
    UNIQUE (connection_id, external_id)
  ) STRICT;
  CREATE TABLE refresh_counter (id INTEGER PRIMARY KEY CHECK (id = 1), next INTEGER NOT NULL) STRICT;
  INSERT INTO refresh_counter VALUES (1, 0);
  CREATE TABLE observations (
    role TEXT NOT NULL, connection_id TEXT NOT NULL, external_id TEXT NOT NULL, scope_key TEXT NOT NULL, scope TEXT NOT NULL,
    sequence INTEGER NOT NULL, outcome TEXT NOT NULL, failure TEXT,
    started_at TEXT NOT NULL, read_at TEXT NOT NULL, source_changed_at TEXT,
    confirmed_sequence INTEGER, confirmed_outcome TEXT, confirmed_started_at TEXT, confirmed_read_at TEXT,
    confirmed_source_changed_at TEXT, confirmed_snapshot TEXT,
    good_sequence INTEGER, good_started_at TEXT, good_read_at TEXT, good_source_changed_at TEXT, good_snapshot TEXT,
    PRIMARY KEY (role, connection_id, external_id, scope_key)
  ) STRICT;
`;

const MIRRORS_TABLE = `
  CREATE TABLE mirrors (
    item_id TEXT PRIMARY KEY, version INTEGER NOT NULL, step INTEGER NOT NULL,
    desired TEXT NOT NULL, body TEXT NOT NULL, client_id TEXT NOT NULL, project_id TEXT,
    status_confirmed INTEGER NOT NULL, update_confirmed INTEGER NOT NULL, status_sent TEXT, update_sent TEXT,
    outcome TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL,
    attempted_at TEXT, confirmed_at TEXT, drift_checked_at TEXT, confirmed_tuple TEXT, progress_at TEXT, withdrawn_at TEXT
  ) STRICT;
`;
/**
 * The version 1 schema above, then one step per later version: the store's version is the step count plus one. A new
 * table or column is a step appended here, so two branches that each add one chain by stacking their steps in merge order.
 */
/** Each step moves the store up one version from 1; the test helpers build any older store from them. */
export const MIGRATIONS = [
  "ALTER TABLE tracked_items ADD COLUMN keel_source TEXT",
  MIRRORS_TABLE,
  `ALTER TABLE tracked_items ADD COLUMN initiative_id TEXT; ${INITIATIVES_TABLE}`,
  "ALTER TABLE tracked_items ADD COLUMN canonical_project_id TEXT",
  "CREATE TABLE keel_notices (item_id TEXT NOT NULL, issue_id TEXT NOT NULL, noticed_at TEXT NOT NULL, PRIMARY KEY (item_id, issue_id)) STRICT",
  "ALTER TABLE tracked_items ADD COLUMN orchestrator_name TEXT",
  "ALTER TABLE tracked_items ADD COLUMN added_by TEXT; ALTER TABLE tracked_items ADD COLUMN orchestrator_set_by TEXT",
  "CREATE TABLE outside_tickets (connection_id TEXT PRIMARY KEY, entries TEXT NOT NULL) STRICT",
  `CREATE TABLE ready_waits (item_id TEXT NOT NULL, connection_id TEXT NOT NULL, issue_id TEXT NOT NULL, since TEXT, covered_by TEXT,
    plan_key TEXT NOT NULL, PRIMARY KEY (item_id, connection_id, issue_id)) STRICT`,
  // An old row does not say who was told: its time counts as the director's, so only the crew hears of the ticket again.
  `ALTER TABLE keel_notices RENAME COLUMN noticed_at TO outside_since;
    ALTER TABLE keel_notices ADD COLUMN crew TEXT;
    ALTER TABLE keel_notices ADD COLUMN told_times INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE keel_notices ADD COLUMN director_told_at TEXT;
    ALTER TABLE keel_notices ADD COLUMN last_notice_at TEXT;
    UPDATE keel_notices SET director_told_at = outside_since, last_notice_at = outside_since`,
  "ALTER TABLE keel_notices ADD COLUMN kind TEXT NOT NULL DEFAULT 'outside'",
  "CREATE TABLE ticket_requirements (connection_id TEXT PRIMARY KEY, entries TEXT NOT NULL) STRICT",
  BOARD_RECORD_TABLES,
  `CREATE TABLE board_settings (sequence INTEGER PRIMARY KEY, projects TEXT NOT NULL, project_limit INTEGER NOT NULL,
    operator_from_round INTEGER NOT NULL, set_at TEXT NOT NULL, set_by TEXT NOT NULL) STRICT`,
  BOARD_EVIDENCE_TABLES,
  // Every project outside an initiative was tracked by itself.
  `ALTER TABLE tracked_items ADD COLUMN on_own INTEGER NOT NULL DEFAULT 0;
    UPDATE tracked_items SET on_own = 1 WHERE initiative_id IS NULL;
    ALTER TABLE tracked_initiatives ADD COLUMN added_by TEXT`,
  // Kept apart from the ticket rows, which go away or change crews while the hour still runs.
  "CREATE TABLE notice_hours (listener TEXT PRIMARY KEY, told_at TEXT NOT NULL) STRICT",
  // One row for each list a branch has had. An empty branch holds only why a repository with no list was not read.
  `CREATE TABLE required_checks (sequence INTEGER PRIMARY KEY, repository TEXT NOT NULL, branch TEXT NOT NULL, checks TEXT,
    first_read_at TEXT, read_at TEXT, failure TEXT, failed_at TEXT) STRICT`,
  "ALTER TABLE tracked_items ADD COLUMN workflow_override TEXT",
  "CREATE TABLE director_sweeps (director TEXT PRIMARY KEY, record TEXT NOT NULL CHECK (json_valid(record))) STRICT",
  `CREATE TABLE ticket_move_workflows (
    connection_id TEXT NOT NULL, project_id TEXT NOT NULL, first_seen TEXT NOT NULL,
    PRIMARY KEY (connection_id, project_id)
  ) STRICT;
  CREATE TABLE ticket_moves (
    connection_id TEXT NOT NULL, issue_id TEXT NOT NULL, trigger TEXT NOT NULL, pull_request TEXT NOT NULL,
    project_id TEXT NOT NULL, ticket_key TEXT NOT NULL, merged_at TEXT NOT NULL, revision TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pending', 'sent', 'accepted', 'settled')),
    target_id TEXT, decision_at REAL, source_at REAL, outcome TEXT CHECK (outcome IN ('target', 'left', 'cannot-tell')), failure TEXT, addresses TEXT,
    PRIMARY KEY (connection_id, issue_id, trigger, pull_request)
  ) STRICT;
  CREATE INDEX ticket_moves_by_project ON ticket_moves (connection_id, project_id)`,
  `CREATE TABLE pr_check_episodes (
    address TEXT NOT NULL, head TEXT NOT NULL, baseline INTEGER NOT NULL CHECK (baseline IN (0, 1)),
    finished INTEGER NOT NULL CHECK (finished IN (0, 1)), read_at TEXT NOT NULL, tick INTEGER, idle_tick INTEGER, failure_tick INTEGER,
    episode INTEGER NOT NULL, draft INTEGER NOT NULL,
    PRIMARY KEY (address, head)
  ) STRICT;
  CREATE INDEX pr_check_episodes_by_read ON pr_check_episodes (read_at);
  CREATE TABLE pr_check_wakes (
    address TEXT NOT NULL, head TEXT NOT NULL, episode INTEGER NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('passed', 'none', 'failed', 'unknown')),
    created_at TEXT NOT NULL, waiting INTEGER NOT NULL CHECK (waiting IN (0, 1)),
    PRIMARY KEY (address, head, episode)
  ) STRICT;
  INSERT OR IGNORE INTO pr_check_episodes
    SELECT lower(json_extract(confirmed_snapshot, '$.repositoryRef.externalId') || substr(external_id, instr(external_id, '#'))),
      json_extract(confirmed_snapshot, '$.headOid'), 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', confirmed_read_at), NULL, NULL, NULL,
      confirmed_sequence, json_extract(confirmed_snapshot, '$.draft')
    FROM observations WHERE role = 'pr-status' AND instr(external_id, '#') > 0
      AND json_extract(confirmed_snapshot, '$.state') = 'open'
      AND json_extract(confirmed_snapshot, '$.checks') IN ('passed', 'none', 'failed')
    ORDER BY confirmed_read_at DESC`,
  `CREATE TABLE deploy_sources (connection_id TEXT NOT NULL, project_id TEXT NOT NULL, repository TEXT NOT NULL, since TEXT NOT NULL, PRIMARY KEY (connection_id, project_id)) STRICT;
  CREATE TABLE release_repositories (repository TEXT PRIMARY KEY, seeded INTEGER NOT NULL CHECK (seeded IN (0, 1)), base_commit TEXT, read_at TEXT NOT NULL, problem TEXT) STRICT;
  CREATE TABLE handled_releases (repository TEXT NOT NULL, release_id TEXT NOT NULL, published_at TEXT NOT NULL, commit_oid TEXT NOT NULL, PRIMARY KEY (repository, release_id)) STRICT;
  CREATE TABLE release_commits (repository TEXT NOT NULL, release_id TEXT NOT NULL, commit_oid TEXT NOT NULL, PRIMARY KEY (repository, release_id, commit_oid)) STRICT; CREATE INDEX release_commits_by_commit ON release_commits (repository, commit_oid)`,
] as const;
export const SCHEMA_VERSION = MIGRATIONS.length + 1;
const RUNNING_FAILURE_WAIT_MS = 15 * 60_000;
const CHECK_EPISODE_KEEP_MS = 7 * 24 * 60 * 60_000;
/** The mirrors column each checkpoint field writes; a hand-written totality test pins it (CAI-1611). */
export const MIRROR_COLUMNS = {
  projectId: "project_id", statusConfirmed: "status_confirmed", updateConfirmed: "update_confirmed", statusSent: "status_sent",
  updateSent: "update_sent", outcome: "outcome", reason: "reason", attempts: "attempts", attemptedAt: "attempted_at",
  confirmedAt: "confirmed_at", driftCheckedAt: "drift_checked_at", confirmedTuple: "confirmed_tuple", progressAt: "progress_at",
} as const satisfies Record<keyof MirrorChange, string>;

const RETAINED_COLUMNS = [
  "confirmed_sequence", "confirmed_outcome", "confirmed_started_at", "confirmed_read_at", "confirmed_source_changed_at", "confirmed_snapshot",
  "good_sequence", "good_started_at", "good_read_at", "good_source_changed_at", "good_snapshot",
] as const;
const OBSERVATION_COLUMNS = [
  "role", "connection_id", "external_id", "scope_key", "scope",
  "sequence", "outcome", "failure", "started_at", "read_at", "source_changed_at",
  ...RETAINED_COLUMNS,
] as const;
type ObservationRow = Record<(typeof OBSERVATION_COLUMNS)[number], SQLInputValue>;
const UPSERT_OBSERVATION = `INSERT INTO observations (${OBSERVATION_COLUMNS.join(", ")})
  VALUES (${OBSERVATION_COLUMNS.map(() => "?").join(", ")})
  ON CONFLICT (role, connection_id, external_id, scope_key) DO UPDATE SET
  ${OBSERVATION_COLUMNS.slice(4).map((column) => `${column} = excluded.${column}`).join(", ")}`;
const SELECT_ITEMS = `SELECT tracked_items.*, tracked_initiatives.name AS initiative_name FROM tracked_items
  LEFT JOIN tracked_initiatives ON tracked_initiatives.initiative_id = tracked_items.initiative_id`;
const SELECT_OBSERVATION = "SELECT * FROM observations WHERE role = ? AND connection_id = ? AND external_id = ? AND scope_key = ?";
const SELECT_SUBJECT_OBSERVATIONS = "SELECT * FROM observations WHERE role = ? AND connection_id = ? AND external_id = ? ORDER BY sequence DESC";
const SELECT_ROLE_OBSERVATIONS = "SELECT * FROM observations WHERE role = ? ORDER BY sequence DESC, scope_key";
const SELECT_OBSERVATION_KEYS = "SELECT connection_id, external_id, scope_key, sequence FROM observations WHERE role = ? ORDER BY sequence DESC, scope_key";

type ObservationEntry = Readonly<{ key: string; row: Row }>;
type ParsedObservation = Readonly<{ row: Row; value: StoredObservation<EvidenceRole> }>;
type ObservationRows = Readonly<{
  subjects: Map<string, Map<string, ObservationEntry>>;
  parsed: Map<string, ParsedObservation>;
  prStatuses: Map<string, ObservationEntry>;
}>;
type CachedObservationRows = Readonly<{ version: number; changes: number; rows: ObservationRows }>;

export type TicketMoveTrigger = "merge" | "deploy";
type TicketMoveKey = Readonly<{ issue: ExternalRef; trigger: TicketMoveTrigger; pullRequest: ExternalRef }>;
export const HISTORY_WAIT_INTERVALS = 2;
export type TicketMoveState =
  | Readonly<{ kind: "pending"; since: number; failure: string | null }>
  | Readonly<{ kind: "sent" | "accepted"; targetId: string; since: number; sourceAt: number; failure: string | null }>
  | Readonly<{ kind: "settled"; outcome: "target"; targetId: string; sourceAt?: number }>
  | Readonly<{ kind: "settled"; outcome: "left" | "cannot-tell" }>;
export type TicketMove = TicketMoveKey & Readonly<{
  projectId: string; ticketKey: string; mergedAt: string; revision: string; state: TicketMoveState; addresses?: readonly string[];
}>;

export class TrackedWorkStore {
  readonly #database: TrackedWorkDatabase;
  readonly #now: () => Date;
  readonly #newItemId: () => string;
  readonly #issued = new WeakSet<object>();
  readonly #lost = new Map<string, LostAttempt>();
  readonly #observationStatements = new Map<string, ReturnType<TrackedWorkDatabase["prepare"]>>();
  // A local delete evicts its role before it runs: a replayed ticket can otherwise restore the same key and sequence.
  readonly #cachedObservationRows = new Map<EvidenceRole, CachedObservationRows>();
  #observationRead: Map<EvidenceRole, ObservationRows> | undefined;
  #membershipGeneration = 0;
  #outsideGeneration = 0;
  readonly #keelGenerations = new Map<string, number>();

  private constructor(database: TrackedWorkDatabase, options: TrackedWorkStoreOptions) {
    this.#database = database;
    this.#now = options.now ?? (() => new Date());
    this.#newItemId = options.newItemId ?? randomUUID;
  }

  /** Creates the schema on first open and moves an older store to the current version in one transaction; any other version is refused rather than read. */
  public static open(path: string, options: TrackedWorkStoreOptions = {}): OpenResult {
    const platform = options.platform ?? process.platform;
    const busyTimeoutMs = options.busyTimeoutMs ?? STORE_BUSY_TIMEOUT_MS;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) throw new RangeError("busyTimeoutMs must be a non-negative integer");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const database = (options.databaseFactory ?? ((file) => new DatabaseSync(file)))(path);
    try {
      database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      configureDurability(database, platform);
      let created = false;
      if (schemaVersion(database) === 0) {
        const setup = writeTransaction(database, () => {
          const version = schemaVersion(database);
          if (version === 0) {
            database.exec(SCHEMA);
            migrate(database, 1);
          }
          return version === 0;
        });
        if (typeof setup !== "boolean") {
          database.close();
          return BUSY;
        }
        created = setup;
        syncDirectory(dirname(path), platform);
      }
      const behind = (version: number): boolean => version >= 1 && version < SCHEMA_VERSION;
      if (behind(schemaVersion(database))) {
        const upgraded = writeTransaction(database, () => {
          const version = schemaVersion(database);
          if (behind(version)) migrate(database, version);
        });
        if (upgraded !== undefined) {
          database.close();
          return BUSY;
        }
      }
      if (schemaVersion(database) !== SCHEMA_VERSION) throw new Error("Tracked work store version unsupported");
      return { kind: "opened", store: new TrackedWorkStore(database, options), created };
    } catch (error) {
      database.close();
      if (isBusy(error)) return BUSY;
      throw error;
    }
  }

  public close(): void {
    this.#database.close();
  }

  /** Deletes only merge observations; items and every other role stay. */
  public clearMergeObservations(): ClearResult {
    const countMerge = (): number => Number(this.#database.prepare("SELECT count(*) AS total FROM observations WHERE role = ?").get(evidenceRoleSchema.enum.merge)?.total);
    return writeTransaction(this.#database, () => {
      const before = countMerge();
      this.#cachedObservationRows.delete(evidenceRoleSchema.enum.merge);
      this.#database.prepare("DELETE FROM observations WHERE role = ?").run(evidenceRoleSchema.enum.merge);
      return { kind: "cleared", before, after: countMerge() };
    });
  }

  /** One item per project: a repeat or concurrent registration returns the existing item ID and changes nothing but that it is now tracked on its own. Without `addedBy`, who added it reads as not recorded. */
  public register(input: unknown, addedBy: TrackedActor | null = null): RegisterResult {
    const parsed = registrationSchema.safeParse(input);
    if (!parsed.success) return invalid(parsed.error.issues);
    const { projectRef, words, tier, doneCheck, keelSource } = parsed.data;
    const registeredAt = this.#now().toISOString();
    return writeTransaction(this.#database, () => {
      const repeated = this.#projectRows(projectRef.connectionId).find((row) => sameLinearProject(row.ids, [projectRef.externalId]));
      if (repeated !== undefined) {
        this.#trackOnOwn(repeated.itemId);
        return { kind: "registered", itemId: repeated.itemId, created: false };
      }
      const inserted = this.#database.prepare(`INSERT INTO tracked_items
        (item_id, connection_id, external_id, words, tier, done_check, registered_at, version, keel_source, added_by, on_own)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1) ON CONFLICT (connection_id, external_id) DO NOTHING`)
        .run(this.#newItemId(), projectRef.connectionId, projectRef.externalId, words, tier, JSON.stringify(doneCheck), registeredAt,
          keelSource ? JSON.stringify(keelSource) : null, actorColumn(addedBy));
      const row = this.#database.prepare("SELECT item_id FROM tracked_items WHERE connection_id = ? AND external_id = ?")
        .get(projectRef.connectionId, projectRef.externalId);
      const itemId = text(row?.item_id);
      if (inserted.changes !== 1) this.#trackOnOwn(itemId);
      return { kind: "registered", itemId, created: inserted.changes === 1 };
    });
  }

  /** A repeat registration keeps the project on its own, so leaving its initiative, or the initiative's removal, no longer deletes it. */
  public keepItem(itemId: string): Busy | Readonly<{ kind: "registered"; itemId: string; created: false }> {
    return writeTransaction(this.#database, () => {
      this.#trackOnOwn(itemId);
      return { kind: "registered", itemId, created: false } as const;
    });
  }

  #trackOnOwn(itemId: string): void {
    this.#database.prepare("UPDATE tracked_items SET on_own = 1 WHERE item_id = ?").run(itemId);
  }

  #projectRows(connectionId: string) {
    return this.#database.prepare("SELECT item_id, external_id, canonical_project_id, initiative_id FROM tracked_items WHERE connection_id = ?").all(connectionId)
      .map((row) => ({ itemId: text(row.item_id), ids: [text(row.external_id), nullableText(row.canonical_project_id)], initiativeId: nullableText(row.initiative_id) }));
  }

  /** One tracked initiative per Linear initiative: a repeat returns the existing ID. Its projects arrive with `syncInitiative`. */
  public registerInitiative(input: unknown, addedBy: TrackedActor | null = null): InitiativeRegisterResult {
    const parsed = initiativeRegistrationSchema.safeParse(input);
    if (!parsed.success) return invalid(parsed.error.issues);
    const { initiativeRef, tier } = parsed.data;
    return writeTransaction(this.#database, () => {
      const inserted = this.#database.prepare(`INSERT INTO tracked_initiatives (initiative_id, connection_id, external_id, tier, registered_at, added_by)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (connection_id, external_id) DO NOTHING`)
        .run(this.#newItemId(), initiativeRef.connectionId, initiativeRef.externalId, tier, this.#now().toISOString(), actorColumn(addedBy));
      const row = this.#database.prepare("SELECT initiative_id FROM tracked_initiatives WHERE connection_id = ? AND external_id = ?")
        .get(initiativeRef.connectionId, initiativeRef.externalId);
      return { kind: "registered", initiativeId: text(row?.initiative_id), created: inserted.changes === 1 };
    });
  }

  public listInitiatives(): readonly StoredInitiative[] {
    return this.#database.prepare("SELECT * FROM tracked_initiatives ORDER BY registered_at, rowid").all().map(readInitiative);
  }

  public initiative(initiativeId: string): StoredInitiative | undefined {
    const row = this.#database.prepare("SELECT * FROM tracked_initiatives WHERE initiative_id = ?").get(initiativeId);
    return row === undefined ? undefined : readInitiative(row);
  }

  /**
   * Takes the listed projects into the initiative and lets go of the ones it no longer lists. A project that another
   * initiative holds stays there. Returns the item IDs added and deleted.
   */
  public syncInitiative(initiativeId: string, read: Readonly<{ name: string; projects: readonly ListedProject[] }>): SyncResult {
    const synced = writeTransaction(this.#database, (): SyncResult => {
      const initiative = this.initiative(initiativeId);
      if (initiative === undefined) return { kind: "not-found" };
      this.#database.prepare("UPDATE tracked_initiatives SET name = ? WHERE initiative_id = ?").run(read.name, initiativeId);
      const rows = this.#projectRows(initiative.ref.connectionId);
      const listed = new Set<string>();
      const added: string[] = [];
      const take = this.#database.prepare("UPDATE tracked_items SET initiative_id = ? WHERE item_id = ? AND initiative_id IS NULL");
      const insert = this.#database.prepare(`INSERT INTO tracked_items
        (item_id, connection_id, external_id, words, tier, done_check, registered_at, version, initiative_id, added_by, canonical_project_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?) ON CONFLICT (connection_id, external_id) DO NOTHING RETURNING item_id`);
      const registeredAt = this.#now().toISOString();
      for (const project of [...read.projects].sort((left, right) => (left.slugId < right.slugId ? -1 : 1))) {
        const tracked = rows.filter((row) => sameLinearProject(row.ids, [project.slugId, project.id]));
        for (const { itemId } of tracked) {
          listed.add(itemId);
          take.run(initiativeId, itemId);
        }
        if (tracked.length > 0 || project.finished) continue;
        const row = insert.get(this.#newItemId(), initiative.ref.connectionId, project.slugId, project.slugId, initiative.tier, JSON.stringify({ kind: "merged-prs" }), registeredAt, initiativeId, actorColumn({ kind: "initiative" }), linearUuid(project.id) ?? null);
        if (row !== undefined) added.push(text(row.item_id));
      }
      const dropped = rows.filter((row) => row.initiativeId === initiativeId && !listed.has(row.itemId)).map((row) => row.itemId);
      return { kind: "synced", added, removed: this.#leaveInitiative(dropped) };
    });
    if (synced.kind === "synced") this.#forgetLost(synced.removed);
    return synced;
  }

  /**
   * Removes a project with its project, membership and keel reads across every scope, or an initiative, whose projects
   * leave it as `#leaveInitiative` says. Links and merge reads carry no owner and are unreachable without a membership
   * row, so they stay. Returns whether it existed and the item IDs deleted.
   */
  public remove(id: string): Busy | Readonly<{ kind: "removed"; found: boolean; itemIds: readonly string[] }> {
    const removed = writeTransaction(this.#database, (): Readonly<{ kind: "removed"; found: boolean; itemIds: readonly string[] }> => {
      if (this.initiative(id) === undefined) {
        const found = this.#dropItem(id);
        return { kind: "removed", found, itemIds: found ? [id] : [] };
      }
      const members = this.#database.prepare("SELECT item_id FROM tracked_items WHERE initiative_id = ?").all(id).map((row) => text(row.item_id));
      // The projects leave first: an item reads its initiative's name through the initiative row.
      const itemIds = this.#leaveInitiative(members);
      this.#database.prepare("DELETE FROM tracked_initiatives WHERE initiative_id = ?").run(id);
      return { kind: "removed", found: true, itemIds };
    });
    if (removed.kind === "removed") this.#forgetLost(removed.itemIds);
    return removed;
  }

  /**
   * Inside a write transaction. A project tracked on its own, or one a person set something on, only loses its group and
   * is tracked on its own from then on; every other is deleted. Returns the deleted item IDs.
   */
  #leaveInitiative(itemIds: readonly string[]): string[] {
    if (itemIds.length === 0) return [];
    const setting = this.#readBoardSetting();
    // An unreadable list may name any of them.
    const inSetting = (itemId: string) => setting.unreadable.includes("projects") || (setting.previous !== null && "listed" in setting && setting.listed.includes(itemId));
    const keep = this.#database.prepare(`UPDATE tracked_items SET initiative_id = NULL, on_own = 1 WHERE item_id = ?
      AND (on_own = 1 OR orchestrator_name IS NOT NULL OR keel_source IS NOT NULL OR json_extract(workflow_override, '$.current') IS NOT NULL OR version > 1 OR ?)`);
    return itemIds.filter((itemId) => keep.run(itemId, inSetting(itemId) ? 1 : 0).changes === 0 && this.#dropItem(itemId));
  }

  #forgetLost(itemIds: readonly string[]): void {
    const gone = new Set(itemIds);
    for (const [key, lost] of this.#lost) if (lost.itemId !== undefined && gone.has(lost.itemId)) this.#lost.delete(key);
  }

  /** Inside a write transaction: true when the item existed. */
  #dropItem(itemId: string): boolean {
    const item = this.item(itemId);
    if (item === undefined) return false;
    const drop = this.#database.prepare("DELETE FROM observations WHERE role = ? AND connection_id = ? AND external_id = ?");
    for (const role of [evidenceRoleSchema.enum.project, evidenceRoleSchema.enum.membership, evidenceRoleSchema.enum.keel, evidenceRoleSchema.enum.workflow, evidenceRoleSchema.enum["workflow-teams"]]) {
      this.#cachedObservationRows.delete(role);
      if (drop.run(role, item.projectRef.connectionId, item.projectRef.externalId).changes === 0) continue;
      if (role !== evidenceRoleSchema.enum.keel) this.#membershipGeneration += 1;
      else this.#keelGenerations.set(refKey(item.projectRef), this.keelStamp(item.projectRef) + 1);
    }
    this.#database.prepare("DELETE FROM mirrors WHERE item_id = ?").run(itemId);
    this.#database.prepare("DELETE FROM keel_notices WHERE item_id = ?").run(itemId);
    this.#database.prepare("DELETE FROM ready_waits WHERE item_id = ?").run(itemId);
    this.#database.prepare("DELETE FROM tracked_items WHERE item_id = ?").run(itemId);
    return true;
  }

  /**
   * Bumped inside the transaction for every confirmed project or membership commit and every drop of those rows, never
   * on a failed read or a keel commit, so a cache built from those rows knows to rebuild. A rolled-back bump costs only
   * one rebuild.
   */
  public membershipStamp(): number {
    return this.#membershipGeneration;
  }

  /** Changes whenever one project's plan reads are written or dropped, so a plan is parsed once for each read. */
  public keelStamp(project: ExternalRef): number {
    return this.#keelGenerations.get(refKey(project)) ?? 0;
  }

  /** Changes whenever outside tickets are written or dropped, so a cache built from them knows to rebuild. */
  public outsideStamp(): number {
    return this.#outsideGeneration;
  }

  /** What Linear answered about the connection's plan tickets that no tracked project holds. */
  public outsideTickets(connectionId: string): OutsideEntries {
    return oneAnswerPerIssue(this.outsideTicketsAsStored(connectionId));
  }
  public outsideTicketConnections(): string[] {
    return this.#database.prepare("SELECT connection_id FROM outside_tickets").all().map(row => text(row.connection_id));
  }

  /** Only for asking Linear and storing its answers. Whoever judges or names a ticket takes `outsideTickets`. */
  public outsideTicketsAsStored(connectionId: string): OutsideEntries {
    const row = this.#database.prepare("SELECT entries FROM outside_tickets WHERE connection_id = ?").get(connectionId);
    return row === undefined ? new Map() : decodeOutsideEntries(text(row.entries));
  }

  public saveOutsideTickets(connectionId: string, entries: OutsideEntries): Busy | Readonly<{ kind: "saved" }> {
    return writeTransaction(this.#database, () => {
      this.#database.prepare("INSERT INTO outside_tickets VALUES (?, ?) ON CONFLICT (connection_id) DO UPDATE SET entries = excluded.entries").run(connectionId, encodeOutsideEntries(entries));
      this.#outsideGeneration += 1;
      return { kind: "saved" } as const;
    });
  }

  /** Drops the row of every connection not named; opens no write when there is none. */
  public keepOutsideTickets(connectionIds: ReadonlySet<string>): Busy | Readonly<{ kind: "kept" }> {
    return this.#keepConnectionRows("outside_tickets", connectionIds, () => { this.#outsideGeneration += 1; });
  }

  #keepConnectionRows(table: "outside_tickets" | "ticket_requirements", connectionIds: ReadonlySet<string>, dropped: () => void): Busy | Readonly<{ kind: "kept" }> {
    const gone = this.#database.prepare(`SELECT connection_id FROM ${table}`).all().map((row) => text(row.connection_id)).filter((connectionId) => !connectionIds.has(connectionId));
    if (gone.length === 0) return { kind: "kept" };
    return writeTransaction(this.#database, () => {
      for (const connectionId of gone) this.#database.prepare(`DELETE FROM ${table} WHERE connection_id = ?`).run(connectionId);
      dropped();
      return { kind: "kept" } as const;
    });
  }

  /** Whether each of the connection's tickets holds its approach check's requirements, as last read. */
  public ticketRequirements(connectionId: string): RequirementsEntries {
    const row = this.#database.prepare("SELECT entries FROM ticket_requirements WHERE connection_id = ?").get(connectionId);
    return row === undefined ? new Map() : decodeRequirementsEntries(text(row.entries));
  }

  public saveTicketRequirements(connectionId: string, entries: RequirementsEntries): Busy | Readonly<{ kind: "saved" }> {
    return writeTransaction(this.#database, () => {
      this.#database.prepare("INSERT INTO ticket_requirements VALUES (?, ?) ON CONFLICT (connection_id) DO UPDATE SET entries = excluded.entries").run(connectionId, encodeRequirementsEntries(entries));
      return { kind: "saved" } as const;
    });
  }

  public keepTicketRequirements(connectionIds: ReadonlySet<string>): Busy | Readonly<{ kind: "kept" }> {
    return this.#keepConnectionRows("ticket_requirements", connectionIds, () => {});
  }

  /** The project's tickets seen outside its plan, for which a row alone does not mean that anyone was told, the ready ones told of, and its plan row. */
  public keelNotices(itemId: string): readonly KeelNoticeRow[] {
    return this.#database.prepare("SELECT * FROM keel_notices WHERE item_id = ? ORDER BY issue_id").all(itemId).map(readNoticeRow);
  }

  /** One transaction for the project; `not-found` when the item was removed first, leaving no orphan row. */
  public saveKeelNotices(itemId: string, kept: readonly KeelNoticeRow[], gone: readonly string[] = []): Busy | Readonly<{ kind: "saved" | "not-found" }> {
    return writeTransaction(this.#database, () => {
      if (this.item(itemId) === undefined) return { kind: "not-found" } as const;
      const drop = this.#database.prepare("DELETE FROM keel_notices WHERE item_id = ? AND issue_id = ?");
      for (const issueId of gone) drop.run(itemId, issueId);
      const save = this.#database.prepare(`INSERT OR REPLACE INTO keel_notices
        (item_id, issue_id, outside_since, crew, told_times, director_told_at, last_notice_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const row of kept) save.run(itemId, row.issueId, row.outsideSince, row.crew, row.toldTimes, row.directorToldAt, row.lastNoticeAt, row.kind ?? "outside");
      return { kind: "saved" } as const;
    });
  }

  /** When a notice was last typed, or may have been, to one listener. */
  public noticeToldAt(listener: string): string | undefined {
    const row = this.#database.prepare("SELECT told_at FROM notice_hours WHERE listener = ?").get(listener);
    return row === undefined ? undefined : timestamp.parse(row.told_at);
  }

  public saveNoticeToldAt(listener: string, at: string): Busy | Readonly<{ kind: "saved" }> {
    return writeTransaction(this.#database, () => {
      this.#database.prepare("INSERT OR REPLACE INTO notice_hours VALUES (?, ?)").run(listener, at);
      return { kind: "saved" } as const;
    });
  }

  public directorSweep(director: string): DirectorSweepRecord {
    const row = this.#database.prepare("SELECT record FROM director_sweeps WHERE director = ?").get(director);
    if (row === undefined) return { findings: [], pending: null };
    const record = JSON.parse(String(row.record)) as DirectorSweepRecord;
    if (!Array.isArray(record.findings) || !record.findings.every(({ key, seenAt, toldAt }) => typeof key === "string"
      && Number.isFinite(seenAt) && (toldAt === null || Number.isFinite(toldAt)))) throw new Error("Invalid director sweep record");
    if (record.pending !== null && (typeof record.pending?.id !== "string" || typeof record.pending.text !== "string"
      || !Array.isArray(record.pending.keys) || !record.pending.keys.every((key) => typeof key === "string"))) throw new Error("Invalid director sweep pending notice");
    return record;
  }

  public saveDirectorSweep(director: string, record: DirectorSweepRecord): Busy | Readonly<{ kind: "saved" }> {
    return writeTransaction(this.#database, () => {
      this.#database.prepare("DELETE FROM director_sweeps WHERE director <> ?").run(director);
      this.#database.prepare("INSERT OR REPLACE INTO director_sweeps VALUES (?, ?)").run(director, JSON.stringify(record));
      return { kind: "saved" } as const;
    });
  }

  /** The project's ready tickets, each with the time it was first seen with nobody on it. */
  public readyWaits(itemId: string): readonly ReadyWaitRow[] {
    return this.#database.prepare("SELECT * FROM ready_waits WHERE item_id = ? ORDER BY connection_id, issue_id").all(itemId).map(readWaitRow);
  }

  /** One transaction for the project; `not-found` when the item was removed first, leaving no orphan row. */
  public saveReadyWaits(itemId: string, kept: readonly ReadyWaitRow[], gone: readonly ExternalRef[]): Busy | Readonly<{ kind: "saved" | "not-found" }> {
    return writeTransaction(this.#database, () => {
      if (this.item(itemId) === undefined) return { kind: "not-found" } as const;
      const drop = this.#database.prepare("DELETE FROM ready_waits WHERE item_id = ? AND connection_id = ? AND issue_id = ?");
      for (const { connectionId, externalId } of gone) drop.run(itemId, connectionId, externalId);
      const save = this.#database.prepare("INSERT OR REPLACE INTO ready_waits VALUES (?, ?, ?, ?, ?, ?)");
      for (const { issueRef, since, cover, planKey } of kept) save.run(itemId, issueRef.connectionId, issueRef.externalId, since, cover === null ? null : JSON.stringify(cover), planKey);
      return { kind: "saved" } as const;
    });
  }

  /** Writes one pass over the board's next steps whole; a busy store or a bad pass writes nothing. Removing a project leaves its entries, which the next pass ends. */
  public saveBoardPass(pass: BoardPass): Busy | Invalid | Readonly<{ kind: "saved" }> {
    try {
      const checked = checkedPass(pass);
      return writeTransaction(this.#database, () => {
        writePass(this.#database, checked);
        return { kind: "saved" } as const;
      });
    } catch (error) {
      if (error instanceof BoardRecordError) return { kind: "invalid", message: error.message };
      throw error;
    }
  }

  public boardRecord(): BoardRecord {
    return readBoardRecord(this.#database);
  }

  public boardEvidence(): BoardEvidence {
    return readBoardEvidence(this.#database);
  }

  public boardCommits(): ReturnType<typeof readBoardCommits> {
    return readBoardCommits(this.#database);
  }

  public boardSteps(sinceMs: number): ReturnType<typeof readBoardSteps> {
    return readBoardSteps(this.#database, sinceMs);
  }

  /** The next steps and stops of the projects the board setting names, or of one tracked project. Throws when the record cannot be read. */
  public boardList(itemId: string | undefined, onError: (error: unknown) => void):
    Readonly<{ kind: "read"; draft: BoardListDraft } | { kind: "not-found" | "setting-not-read" }> {
    let settingRead = true;
    const setting = this.boardSetting((error) => {
      settingRead = false;
      onError(error);
    });
    if (!settingRead) return { kind: "setting-not-read" };
    const projects = (itemId === undefined ? setting.listed : [itemId]).flatMap((id) => {
      const item = this.item(id);
      if (item === undefined) return [];
      const read = this.readObservation(item.projectRef, { role: "project" });
      const name = ("latest" in read ? read.confirmed?.snapshot?.name : undefined) ?? item.words;
      return [{ itemId: id, name, ref: item.projectRef, named: setting.projects.includes(id), overLimit: setting.listed.indexOf(id) >= setting.limit }];
    });
    if (itemId !== undefined && projects.length === 0) return { kind: "not-found" };
    return { kind: "read", draft: readBoardList(this.#database, {
      nowMs: this.#now().getTime(), projects, unreadable: setting.unreadable,
      skipped: setting.skipped.filter((id) => itemId === undefined || id === itemId),
    }) };
  }

  /** Applies the patch only if the stored version still equals `expectedVersion`. */
  public updateInputs(itemId: string, expectedVersion: number, patch: unknown): UpdateResult {
    const parsed = itemPatchSchema.safeParse(patch);
    if (!parsed.success) return invalid(parsed.error.issues);
    const { words, tier, doneCheck, abandoned, keelSource } = parsed.data;
    return writeTransaction(this.#database, (): UpdateResult => {
      const row = this.#database.prepare(`UPDATE tracked_items SET words = COALESCE(?, words), tier = COALESCE(?, tier),
        done_check = COALESCE(?, done_check), keel_source = CASE WHEN ? THEN ? ELSE keel_source END,
        abandoned_at = CASE ? WHEN 1 THEN COALESCE(abandoned_at, ?) WHEN 0 THEN NULL ELSE abandoned_at END,
        version = version + 1
        WHERE item_id = ? AND version = ? RETURNING *`).get(
        words ?? null, tier ?? null, doneCheck === undefined ? null : JSON.stringify(doneCheck),
        Number(keelSource !== undefined), keelSource ? JSON.stringify(keelSource) : null,
        abandoned === undefined ? null : Number(abandoned), this.#now().toISOString(), itemId, expectedVersion);
      if (row !== undefined) return { kind: "updated", item: this.item(itemId) ?? readItem(row) };
      const current = this.item(itemId);
      return current === undefined ? { kind: "not-found" } : { kind: "conflict", item: current };
    });
  }

  /** `version` stays, so an orchestrator's pending update never conflicts with it. Null clears the name and keeps who cleared it. */
  public setOrchestratorName(itemId: string, name: string | null, setBy: TrackedActor | null = null): OrchestratorResult {
    const parsed = orchestratorNameSchema.nullable().safeParse(name);
    if (!parsed.success) return invalid(parsed.error.issues);
    return writeTransaction(this.#database, (): OrchestratorResult => {
      const current = this.#database.prepare("SELECT orchestrator_name FROM tracked_items WHERE item_id = ?").get(itemId);
      if (current === undefined) return { kind: "not-found" };
      const previous = typeof current.orchestrator_name === "string" ? current.orchestrator_name : null;
      this.#database.prepare("UPDATE tracked_items SET orchestrator_name = ?, orchestrator_set_by = ? WHERE item_id = ?").run(parsed.data, actorColumn(setBy), itemId);
      return previous === parsed.data ? { kind: "saved", unchanged: true } : { kind: "saved" };
    });
  }

  public setWorkflowOverride(itemId: string, value: unknown, allowed: () => boolean = () => true): WorkflowOverrideResult {
    const parsed = workflowOverrideSchema.nullable().safeParse(value);
    if (!parsed.success) return invalid(parsed.error.issues);
    return writeTransaction(this.#database, (): WorkflowOverrideResult => {
      if (!allowed()) return { kind: "denied" };
      const item = this.item(itemId);
      if (item === undefined) return { kind: "not-found" };
      const previous = item.workflowOverride ?? null;
      if (isDeepStrictEqual(previous, parsed.data)) return { kind: "saved", ...this.workflowSetting(itemId)! };
      this.#database.prepare("UPDATE tracked_items SET workflow_override = ? WHERE item_id = ?").run(JSON.stringify({ current: parsed.data, previous }), itemId);
      return { kind: "saved", current: parsed.data, previous };
    });
  }

  public clearedWorkflowRepository(item: TrackedItem): boolean {
    return item.workflowOverride === null && this.workflowSetting(item.itemId)?.previous?.kind === "repository";
  }

  public workflowSetting(itemId: string): Readonly<{ current: WorkflowOverride | null; previous: WorkflowOverride | null }> | undefined {
    const row = this.#database.prepare("SELECT workflow_override FROM tracked_items WHERE item_id = ?").get(itemId);
    if (row === undefined) return undefined;
    if (row.workflow_override === null) return { current: null, previous: null };
    const record: unknown = JSON.parse(text(row.workflow_override));
    return workflowSettingRecordSchema.parse(record);
  }

  /** Read fresh each time. A setting that cannot be read names no project and every field, so a failure never starts work. */
  public boardSetting(onError: (error: unknown) => void): BoardSetting {
    try {
      return this.#readBoardSetting();
    } catch (error) {
      onError(error);
      return { ...FIRST_BOARD_SETTING, sequence: null, unreadable: [...BOARD_SETTING_FIELDS], projects: [], skipped: [], previous: null };
    }
  }

  /**
   * Adds one row; a field left out keeps its value. A change to the values already in force adds none, so a request sent
   * twice leaves `previous` as the way back. `mayChange` is asked inside the write, after any wait for the lock.
   */
  public changeBoardSetting(change: unknown, setBy: BoardSettingAuthor, mayChange: () => boolean = () => true): BoardSettingResult {
    const parsed = boardSettingChangeSchema.safeParse(change);
    if (!parsed.success) return invalid(parsed.error.issues);
    return writeTransaction(this.#database, (): BoardSettingResult => {
      if (!mayChange()) return { kind: "denied" };
      const current = this.#readBoardSetting();
      const { projects = current.listed, limit = current.limit, operatorFromRound = current.operatorFromRound } = parsed.data;
      // A project that was untracked since stays allowed, or the setting before could not be put back.
      const known = new Set([...current.listed, ...(current.previous?.listed ?? [])]);
      if (projects.some((itemId) => !known.has(itemId) && !this.#isTracked(itemId))) return { kind: "not-found" };
      const same = isDeepStrictEqual([projects, limit, operatorFromRound], [current.listed, current.limit, current.operatorFromRound]);
      if (same && current.unreadable.length === 0) return { kind: "saved", setting: current };
      this.#database.prepare("INSERT INTO board_settings (projects, project_limit, operator_from_round, set_at, set_by) VALUES (?, ?, ?, ?, ?)")
        .run(JSON.stringify(projects), limit, operatorFromRound, this.#now().toISOString(), JSON.stringify(boardSettingAuthorSchema.parse(setBy)));
      return { kind: "saved", setting: this.#readBoardSetting() };
    });
  }

  /** The limit cuts the list first, so no project moves up into the place of one that is no longer tracked. */
  #readBoardSetting(): BoardSetting {
    // Text that is not JSON reads as null, which no field accepts.
    const json = (column: string): string => `CASE WHEN json_valid(${column}) THEN ${column} ELSE 'null' END AS ${column}`;
    const [latest, before] = this.#database.prepare(`SELECT sequence, ${json("projects")}, project_limit, operator_from_round, set_at, ${json("set_by")}
      FROM board_settings ORDER BY sequence DESC LIMIT 2`).all();
    if (latest === undefined) return { ...FIRST_BOARD_SETTING, projects: [], skipped: [], previous: null };
    const setting = this.#readBoardSettingRow(latest);
    const within = setting.listed.slice(0, setting.limit);
    const projects = within.filter((itemId) => this.#isTracked(itemId));
    return { ...setting, projects, skipped: setting.listed.filter((itemId) => !this.#isTracked(itemId)), previous: before === undefined ? FIRST_BOARD_SETTING : this.#readBoardSettingRow(before) };
  }

  #readBoardSettingRow(row: Row): StoredBoardSetting {
    const sequence = positiveInteger(row.sequence);
    const unreadable: StoredBoardSetting["unreadable"] = [];
    const fallBack = <Value,>(field: (typeof unreadable)[number], value: Value): Value => {
      unreadable.push(field);
      return value;
    };
    const older = (column: "project_limit" | "operator_from_round", { first, min, max }: Readonly<{ first: number; min: number; max: number }>): number =>
      Number(this.#database.prepare(`SELECT ${column} AS value FROM board_settings WHERE sequence < ? AND ${column} BETWEEN ? AND ? ORDER BY sequence DESC LIMIT 1`)
        .get(sequence, min, max)?.value ?? first);
    const fields = boardSettingChangeSchema.shape;
    const projects = fields.projects.safeParse(JSON.parse(text(row.projects))).data;
    const limit = fields.limit.safeParse(row.project_limit).data;
    const operatorFromRound = fields.operatorFromRound.safeParse(row.operator_from_round).data;
    const setAt = timestamp.safeParse(row.set_at).data;
    const setBy = boardSettingAuthorSchema.safeParse(JSON.parse(text(row.set_by))).data;
    return {
      sequence,
      listed: projects ?? fallBack("projects", []),
      limit: limit ?? fallBack("limit", older("project_limit", BOARD_SETTING_LIMIT)),
      operatorFromRound: operatorFromRound ?? fallBack("operatorFromRound", older("operator_from_round", BOARD_SETTING_OPERATOR_FROM_ROUND)),
      setAt: setAt ?? fallBack("setAt", null),
      setBy: setBy === undefined ? fallBack("setBy", null) : setBy.kind === "director" ? { kind: setBy.kind, name: setBy.name } : setBy,
      unreadable,
    };
  }

  #isTracked(itemId: string): boolean {
    return this.#database.prepare("SELECT 1 FROM tracked_items WHERE item_id = ?").get(itemId) !== undefined;
  }

  public item(itemId: string): TrackedItem | undefined {
    const row = this.#database.prepare(`${SELECT_ITEMS} WHERE item_id = ?`).get(itemId);
    return row === undefined ? undefined : readItem(row);
  }

  public listItems(): readonly TrackedItem[] {
    return this.#database.prepare(`${SELECT_ITEMS} ORDER BY item_id`).all().map(readItem);
  }

  /** Takes the next sequence from the counter every handle on the file shares, so order holds across processes. */
  public beginRefresh<Scope extends RefreshScope>(subject: ExternalRef, scope: Scope, startedAt: string, itemId?: string): BeginResult<Scope["role"]> {
    const boundScope = structuredClone(refreshScopeSchema.parse(scope));
    const boundSubject = structuredClone(externalRefSchema.parse(subject));
    timestamp.parse(startedAt);
    if (boundScope.role === "deploy"
      && (boundSubject.connectionId !== DEPLOY_RECORD_CONNECTION_ID || boundSubject.externalId !== boundScope.targetKey)) {
      throw new Error("Deploy subject does not match its target");
    }
    const sequence = writeTransaction(this.#database, () => itemId !== undefined && this.item(itemId) === undefined ? "removed" as const
      : positiveInteger(this.#database.prepare("UPDATE refresh_counter SET next = next + 1 WHERE id = 1 RETURNING next").get()?.next));
    if (sequence === "removed") return { kind: "removed" };
    if (typeof sequence !== "number") {
      this.#lost.set(requestKey({ role: boundScope.role, subject: boundSubject, scope: boundScope }), itemId === undefined ? {} : { itemId });
      return sequence;
    }
    const ticket: RefreshTicket<Scope["role"]> = deepFreeze({
      role: boundScope.role,
      subject: boundSubject,
      scope: boundScope as ScopeFor<Scope["role"]>,
      scopeKey: scopeKey(boundScope),
      sequence,
      startedAt,
      ...(itemId === undefined ? {} : { itemId }),
    });
    this.#issued.add(ticket);
    return { kind: "begun", ticket };
  }

  /**
   * Writes the latest attempt and, for a confirmed result, the confirmed and last good results in one statement,
   * unless the row already holds this sequence or a newer one. A project commit for an item may also carry the
   * canonical project ID, stored only where it is still empty; anything but a UUID is dropped and reports no fill.
   */
  public commitRefresh<Role extends EvidenceRole>(ticket: RefreshTicket<Role>, result: RefreshResult<Role>, options: CommitOptions = {}): CommitResult {
    if (!this.#issued.has(ticket)) throw new Error("Refresh ticket not issued by this store");
    if (options.canonicalProjectId !== undefined && (ticket.role !== "project" || ticket.itemId === undefined)) {
      throw new Error("Only a project commit for a tracked item fills its canonical project ID");
    }
    const canonicalProjectId = linearUuid(options.canonicalProjectId);
    const attempt = readResult(ticket.role, result);
    if (ticket.role === "deploy" && attempt.snapshot !== null
      && (attempt.snapshot as SourceSnapshot<"deploy">).targetKey !== ticket.subject.externalId) {
      throw new Error("Deploy evidence does not match its target");
    }
    const committed = writeTransaction(this.#database, (): CommitResult => {
      if (ticket.itemId !== undefined && this.item(ticket.itemId) === undefined) return { kind: "removed" };
      const prior = this.#observationStatement(SELECT_OBSERVATION)
        .get(ticket.role, ticket.subject.connectionId, ticket.subject.externalId, ticket.scopeKey);
      if (prior !== undefined && positiveInteger(prior.sequence) >= ticket.sequence) return { kind: "superseded" };
      const previous = prior === undefined ? undefined : readObservation(prior, ticket.role);
      const times = { sequence: ticket.sequence, startedAt: ticket.startedAt, readAt: result.readAt, sourceChangedAt: attempt.sourceChangedAt };
      const row: ObservationRow = {
        role: ticket.role,
        connection_id: ticket.subject.connectionId,
        external_id: ticket.subject.externalId,
        scope_key: ticket.scopeKey,
        scope: ticket.scopeKey,
        ...timeColumns("", times),
        outcome: result.outcome,
        failure: attempt.failure,
        ...retained(prior),
      };
      if (result.outcome !== "failed") {
        const snapshot = attempt.snapshot === null ? null
          : JSON.stringify(stamp(ticket, attempt.snapshot, previous?.confirmed?.snapshot ?? null, previous?.lastGood?.snapshot ?? null));
        Object.assign(row, timeColumns("confirmed_", times), { confirmed_outcome: result.outcome, confirmed_snapshot: snapshot });
        if (snapshot !== null) Object.assign(row, timeColumns("good_", times), { good_snapshot: snapshot });
        if (ticket.role === "project" || ticket.role === "membership") this.#membershipGeneration += 1;
      }
      if (ticket.role === "keel") this.#keelGenerations.set(refKey(ticket.subject), this.keelStamp(ticket.subject) + 1);
      this.#database.prepare(UPSERT_OBSERVATION).run(...OBSERVATION_COLUMNS.map((column) => row[column]));
      if (ticket.role === "pr-status" || ticket.role === "merge") {
        return this.#commitCheckEpisode(ticket, attempt.snapshot, result, options.checkTick);
      }
      if (canonicalProjectId === undefined || ticket.itemId === undefined) return { kind: "accepted" };
      const filled = this.#database.prepare("UPDATE tracked_items SET canonical_project_id = ? WHERE item_id = ? AND canonical_project_id IS NULL")
        .run(canonicalProjectId, ticket.itemId).changes === 1;
      return filled ? { kind: "accepted", filled } : { kind: "accepted" };
    });
    const key = requestKey(ticket);
    if (committed.kind === "busy") this.#lost.set(key, ticket.itemId === undefined ? {} : { itemId: ticket.itemId });
    else if (committed.kind === "accepted") this.#lost.delete(key);
    return committed;
  }

  #commitCheckEpisode(ticket: RefreshTicket<EvidenceRole>, snapshot: SourceSnapshot<EvidenceRole> | null, result: RefreshResult<EvidenceRole>, tick?: number): CommitResult {
    this.#database.exec("SAVEPOINT check_wake");
    try {
      const checkEvent = this.#checkEpisode(ticket, snapshot, result.readAt, result.outcome, tick);
      this.#database.exec("RELEASE check_wake");
      return checkEvent === undefined ? { kind: "accepted" } : { kind: "accepted", checkEvent };
    } catch (checkError) {
      this.#database.exec("ROLLBACK TO check_wake; RELEASE check_wake");
      return { kind: "accepted", checkError };
    }
  }

  #checkEpisode(ticket: RefreshTicket<EvidenceRole>, snapshot: SourceSnapshot<EvidenceRole> | null, readAt: string, outcome: RefreshResult<EvidenceRole>["outcome"], tick = Date.parse(ticket.startedAt)): CheckEvent | undefined {
    const pull = parsePullRequestRef(ticket.subject.externalId);
    if (pull === undefined) return;
    const status = snapshot as SourceSnapshot<"pr-status" | "merge"> | null;
    const requested = `${pull.repository}#${pull.number}`;
    const reported = status === null ? undefined : parsePullRequestRef(`${status.repositoryRef.externalId}#${pull.number}`);
    const address = reported === undefined ? filedAddress(requested, storedRepositoryNames(this)) : `${reported.repository}#${reported.number}`;
    const latest = this.#observationStatement("SELECT * FROM pr_check_episodes WHERE address = ? ORDER BY read_at DESC LIMIT 1").get(address);
    if (latest !== undefined && Date.parse(readAt) < Date.parse(text(latest.read_at))) return;
    if (outcome === "absent" || (status !== null && (status.state !== "open" || status.archived === true))) {
      this.#observationStatement("DELETE FROM pr_check_episodes WHERE address = ?").run(address);
    } else if (ticket.role === "pr-status") {
      if (status !== null && "checksActivity" in status && status.checksActivity !== undefined) {
        return this.#advanceCheckEpisode(address, status, latest, ticket.sequence, new Date(readAt).toISOString(), tick);
      }
      this.#observationStatement("UPDATE pr_check_episodes SET idle_tick = NULL, failure_tick = NULL, read_at = ? WHERE address = ? AND head = ?")
        .run(new Date(readAt).toISOString(), address, latest?.head ?? null);
    }
    return undefined;
  }

  #advanceCheckEpisode(address: string, status: SourceSnapshot<"pr-status">, latest: Record<string, SQLOutputValue> | undefined, sequence: number, readAt: string, tick: number): CheckEvent | undefined {
    const head = status.headOid;
    if (typeof latest?.tick === "number" && tick <= latest.tick) return;
    const prior = latest?.head === head ? latest : this.#observationStatement("SELECT * FROM pr_check_episodes WHERE address = ? AND head = ?").get(address, head);
    const waiting = status.checksActivity === "running";
    const idle = status.checksActivity === "idle";
    const restarted = (prior?.finished === 1 && waiting) || (prior?.draft === 1 && !status.draft);
    const same = !restarted && latest?.head === head ? latest : undefined;
    const episode = restarted ? sequence : Number(prior?.episode ?? sequence);
    const result = status.wakeResult;
    const idleTick = idle && result !== undefined ? Number(same?.idle_tick ?? tick) : null;
    const failureTick = (idle || waiting) && result === "failed" ? Number(same?.failure_tick ?? tick) : null;
    const finished = idleTick !== null && tick - idleTick >= PR_STATUS_INTERVAL_MS;
    const baseline = !restarted && prior?.baseline === 1;
    this.#observationStatement("INSERT OR REPLACE INTO pr_check_episodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(address, head, Number(baseline), Number(finished || (!restarted && prior?.finished === 1)), readAt, tick, idleTick, failureTick, episode, Number(status.draft));
    if (restarted) return { kind: "restarted", address, head, episode };
    const overdue = waiting && failureTick !== null && tick - failureTick >= RUNNING_FAILURE_WAIT_MS;
    if (baseline || result === undefined || (!finished && !overdue)) return;
    const written = this.#observationStatement("INSERT OR IGNORE INTO pr_check_wakes VALUES (?, ?, ?, ?, ?, ?)")
      .run(address, head, episode, result, readAt, Number(waiting));
    return written.changes === 1 ? { kind: "wake", address, head, episode, result, waiting } : undefined;
  }

  public pruneCheckEpisodes(now: number): void {
    const before = new Date(now - CHECK_EPISODE_KEEP_MS).toISOString();
    const pruned = writeTransaction(this.#database, () => {
      this.#observationStatement(`DELETE FROM pr_check_wakes WHERE (address, head) IN
        (SELECT address, head FROM pr_check_episodes WHERE read_at < ?)
        OR (created_at < ? AND (address, head) NOT IN (SELECT address, head FROM pr_check_episodes))`).run(before, before);
      this.#observationStatement("DELETE FROM pr_check_episodes WHERE read_at < ?").run(before);
    });
    if (pruned?.kind === "busy") throw new Error("PR check expiry could not write to the store");
  }

  /** The reads this handle lost to a busy store since their last accepted commit; a copy, so a reader cannot change the record. */
  public lostAttempts(): ReadonlyMap<string, LostAttempt> {
    return new Map(this.#lost);
  }

  /**
   * The repositories one source's last good reads name, each at the time the host recorded that read: the source's own
   * time is when a ticket changed. Throws on a row it cannot read, so a partial read is never taken as the whole.
   */
  public repositoryReads(source: RepositorySource): readonly RepositoryRead[] {
    const role = source === "keel" ? "project" : source;
    return this.#database.prepare("SELECT good_read_at, good_snapshot FROM observations WHERE role = ? AND good_snapshot IS NOT NULL").all(role)
      .flatMap((row) => {
        const at = timestamp.parse(row.good_read_at);
        return snapshotRepositories(role, JSON.parse(text(row.good_snapshot))).map((repository) => ({ repository, at }));
      });
  }

  /**
   * Drops what a removed repository name could still be read by: the statuses filed under it, the open links that hold an
   * address under it, and the review token counts. Answers the tickets whose links went.
   */
  public dropFiledUnder(repositories: ReadonlySet<string>): Busy | Readonly<{ kind: "dropped"; tickets: readonly ExternalRef[] }> {
    const { "pr-status": status, "open-links": openLinks, "review-tokens": tokens } = evidenceRoleSchema.enum;
    const under = (address: string) => repositories.has(address.split("#")[0]!.split("~")[0]!.toLowerCase());
    return writeTransaction(this.#database, () => {
      const drop = this.#database.prepare("DELETE FROM observations WHERE role = ? AND connection_id = ? AND external_id = ?");
      const rows = this.#database.prepare("SELECT role, connection_id, external_id, confirmed_snapshot FROM observations WHERE role IN (?, ?, ?)").all(status, openLinks, tokens);
      const tickets: ExternalRef[] = [];
      for (const row of rows) {
        const [role, connectionId, externalId] = [text(row.role), text(row.connection_id), text(row.external_id)];
        if (role === status && !under(externalId)) continue;
        if (role === openLinks) {
          if (row.confirmed_snapshot === null) continue;
          const { links } = storedSnapshotSchemas["open-links"].parse(JSON.parse(text(row.confirmed_snapshot)));
          if (!links.some(({ prRef, addresses = [] }) => [prRef.externalId, ...addresses].some(under))) continue;
          tickets.push({ connectionId, externalId });
        }
        this.#cachedObservationRows.delete(evidenceRoleSchema.parse(role));
        drop.run(role, connectionId, externalId);
      }
      return { kind: "dropped", tickets } as const;
    });
  }

  /** Shares each role's rows for one synchronous read. */
  public withObservationRows<Value>(read: () => Value): Value {
    const previous = this.#observationRead;
    this.#observationRead = new Map();
    try {
      return read();
    } finally {
      this.#observationRead = previous;
    }
  }

  #observationStatement(sql: string): ReturnType<TrackedWorkDatabase["prepare"]> {
    const prepared = this.#observationStatements.get(sql);
    if (prepared !== undefined) return prepared;
    const statement = this.#database.prepare(sql);
    this.#observationStatements.set(sql, statement);
    return statement;
  }

  #observationRows(role: EvidenceRole, read: Map<EvidenceRole, ObservationRows>): ObservationRows {
    const loaded = read.get(role);
    if (loaded !== undefined) return loaded;
    if (this.#database.isTransaction) {
      const rows = this.#loadObservationRows(role);
      read.set(role, rows);
      return rows;
    }
    this.#database.exec("BEGIN");
    try {
      const version = Number(this.#observationStatement("PRAGMA data_version").get()!.data_version);
      const changes = Number(this.#observationStatement("SELECT total_changes() AS changes").get()!.changes);
      const cached = this.#cachedObservationRows.get(role);
      const rows = cached === undefined || cached.version !== version
        ? this.#loadObservationRows(role, cached?.rows.parsed)
        : cached.changes === changes ? cached.rows : this.#changedObservationRows(role, cached.rows);
      this.#database.exec("COMMIT");
      this.#cachedObservationRows.set(role, { version, changes, rows });
      read.set(role, rows);
      return rows;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #loadObservationRows(role: EvidenceRole, previous?: Map<string, ParsedObservation>): ObservationRows {
    const subjects: ObservationRows["subjects"] = new Map();
    const parsed: ObservationRows["parsed"] = new Map();
    const prStatuses: ObservationRows["prStatuses"] = new Map();
    for (const row of this.#observationStatement(SELECT_ROLE_OBSERVATIONS).all(role)) {
      const subject = refKey({ connectionId: text(row.connection_id), externalId: text(row.external_id) });
      const scope = text(row.scope_key);
      const key = JSON.stringify([subject, scope]);
      const prior = previous?.get(key);
      if (prior !== undefined && OBSERVATION_COLUMNS.every((column) => prior.row[column] === row[column])) parsed.set(key, prior);
      const entries = subjects.get(subject) ?? new Map<string, ObservationEntry>();
      const entry = { key, row };
      entries.set(scope, entry);
      subjects.set(subject, entries);
      if (role === "pr-status") indexPrStatus(prStatuses, entry);
    }
    return { subjects, parsed, prStatuses };
  }

  #changedObservationRows(role: EvidenceRole, cached: ObservationRows): ObservationRows {
    const subjects: ObservationRows["subjects"] = new Map();
    const parsed: ObservationRows["parsed"] = new Map();
    const prStatuses: ObservationRows["prStatuses"] = new Map();
    for (const row of this.#observationStatement(SELECT_OBSERVATION_KEYS).all(role)) {
      const connectionId = text(row.connection_id);
      const externalId = text(row.external_id);
      const subject = refKey({ connectionId, externalId });
      const scope = text(row.scope_key);
      const key = JSON.stringify([subject, scope]);
      const prior = cached.subjects.get(subject)?.get(scope);
      const value = prior !== undefined && prior.row.sequence === row.sequence ? prior.row
        : this.#observationStatement(SELECT_OBSERVATION).get(role, connectionId, externalId, scope);
      if (value === undefined) throw new Error("Tracked work observation disappeared during read");
      const entries = subjects.get(subject) ?? new Map<string, ObservationEntry>();
      const entry = { key, row: value };
      entries.set(scope, entry);
      subjects.set(subject, entries);
      if (role === "pr-status") indexPrStatus(prStatuses, entry);
      const priorParsed = cached.parsed.get(key);
      if (value === prior?.row && priorParsed !== undefined) parsed.set(key, priorParsed);
    }
    return { subjects, parsed, prStatuses };
  }

  public readObservation<Scope extends RefreshScope>(subject: ExternalRef, scope: Scope): Observation<Scope["role"]> {
    const key = scopeKey(scope);
    if (this.#observationRead !== undefined) {
      const { subjects, parsed } = this.#observationRows(scope.role, this.#observationRead);
      const entry = subjects.get(refKey(subject))?.get(key);
      return entry === undefined ? { outcome: "unread" } : parseObservationEntry(entry, scope.role, parsed) as StoredObservation<Scope["role"]>;
    }
    const row = this.#observationStatement(SELECT_OBSERVATION).get(scope.role, subject.connectionId, subject.externalId, key);
    return row === undefined ? { outcome: "unread" } : readObservation(row, scope.role) as Observation<Scope["role"]>;
  }

  public readPullRequestStatus(addresses: readonly string[]): Observation<"pr-status"> {
    if (this.#observationRead !== undefined) {
      const { prStatuses, parsed } = this.#observationRows("pr-status", this.#observationRead);
      let newest: ObservationEntry | undefined;
      for (const address of addresses) {
        const match = prStatuses.get(address.toLowerCase());
        if (match !== undefined && (newest === undefined || Number(match.row.confirmed_sequence) > Number(newest.row.confirmed_sequence))) {
          newest = match;
        }
      }
      return newest === undefined ? { outcome: "unread" } : parseObservationEntry(newest, "pr-status", parsed);
    }
    const row = this.#observationStatement(`SELECT * FROM observations WHERE role = 'pr-status'
      AND lower(external_id) IN (SELECT value FROM json_each(?)) AND confirmed_outcome = 'read'
      ORDER BY confirmed_sequence DESC LIMIT 1`).get(JSON.stringify(addresses.map(address => address.toLowerCase())));
    return row === undefined ? { outcome: "unread" } : readObservation(row, "pr-status");
  }

  /** Changes with every stored attempt to read the membership, failed ones too, and tells that without parsing the snapshot. */
  public membershipSequence(project: ExternalRef): number | undefined {
    const sequence = this.#database.prepare("SELECT sequence FROM observations WHERE role = 'membership' AND connection_id = ? AND external_id = ?")
      .get(project.connectionId, project.externalId)?.["sequence"];
    return typeof sequence === "number" ? sequence : undefined;
  }

  /** Every scope row of one subject, newest sequence first, so an earlier scope stays readable as last known evidence. */
  public listObservations<Role extends EvidenceRole>(role: Role, subject: ExternalRef): readonly StoredObservation<Role>[] {
    if (this.#observationRead !== undefined) {
      const { subjects, parsed } = this.#observationRows(role, this.#observationRead);
      const entries = subjects.get(refKey(subject));
      return entries === undefined ? [] : Array.from(entries.values(), (entry) => parseObservationEntry(entry, role, parsed));
    }
    return this.#observationStatement(SELECT_SUBJECT_OBSERVATIONS).all(role, subject.connectionId, subject.externalId).map((row) => readObservation(row, role));
  }

  /**
   * Records the desired tuple before any request. An equal tuple changes nothing, whatever the outcome; any other starts a
   * new version with a new client ID and frozen body. Sent markers, the pinned project and the last confirmed tuple carry over.
   */
  public stageMirror(itemId: string, tuple: MirrorTuple, body: string): StageResult {
    const desired = mirrorTuple(tuple);
    if (body === "") throw new Error("Mirror body is empty");
    return writeTransaction(this.#database, (): StageResult => {
      if (this.item(itemId) === undefined) return { kind: "not-found" };
      const prior = this.mirrorRow(itemId);
      if (prior !== undefined && !prior.withdrawn && isDeepStrictEqual(prior.desired, desired)) return { kind: "unchanged", row: prior };
      const unmapped = desired.targetStatusId === null;
      const row = this.#database.prepare(`INSERT INTO mirrors
        (item_id, version, step, desired, body, client_id, status_confirmed, update_confirmed, outcome, reason, attempts)
        VALUES (?, 1, 0, ?, ?, ?, 0, 0, ?, ?, 0)
        ON CONFLICT (item_id) DO UPDATE SET version = version + 1, step = 0, desired = excluded.desired, body = excluded.body,
        client_id = excluded.client_id, status_confirmed = 0, update_confirmed = 0, outcome = excluded.outcome, reason = excluded.reason,
        attempts = 0, attempted_at = NULL, withdrawn_at = NULL RETURNING *`)
        .get(itemId, JSON.stringify(desired), body, randomUUID(), unmapped ? "not-synchronized" : "pending", unmapped ? "state-not-mapped" : null);
      return { kind: "staged", row: readMirrorRow(row ?? {}) };
    });
  }

  /** Applies the change only while the row is still at `version` and `step`, and moves the step on; a stale caller gets the current row. */
  public checkpointMirror(itemId: string, version: number, step: number, change: MirrorChange): CheckpointResult {
    const entries = Object.entries(change).filter(([, value]) => value !== undefined) as [keyof MirrorChange, unknown][];
    return writeTransaction(this.#database, (): CheckpointResult => {
      const row = this.#database.prepare(`UPDATE mirrors SET step = step + 1${entries.map(([key]) => `, ${MIRROR_COLUMNS[key]} = ?`).join("")}
        WHERE item_id = ? AND version = ? AND step = ? RETURNING *`).get(...entries.map(([, value]) => columnValue(value)), itemId, version, step);
      // Reading the written row validates it; a bad change throws here and rolls back.
      return row === undefined ? { kind: "conflict", row: this.mirrorRow(itemId) } : { kind: "written", row: readMirrorRow(row) };
    });
  }

  /** Opt-out or untrack: deletes the row, or hides it until its sent markers settle when a mutation is still unresolved. */
  public withdrawMirror(itemId: string): Busy | Readonly<{ kind: "deleted" | "withdrawn" | "absent" }> {
    return writeTransaction(this.#database, () => {
      const row = this.mirrorRow(itemId);
      if (row === undefined) return { kind: "absent" } as const;
      if (row.statusSent === null && row.updateSent === null) {
        this.#database.prepare("DELETE FROM mirrors WHERE item_id = ?").run(itemId);
        return { kind: "deleted" } as const;
      }
      this.#database.prepare("UPDATE mirrors SET withdrawn_at = COALESCE(withdrawn_at, ?), step = step + 1 WHERE item_id = ?").run(this.#now().toISOString(), itemId);
      return { kind: "withdrawn" } as const;
    });
  }

  /**
   * Stores one repository's read. A failure keeps each branch's last list and its time, and a new list leaves the one
   * before it in place. `changes` names each branch whose list or failure is new.
   */
  public saveRequiredChecks(repository: string, read: RequiredChecksRead, at: string): Busy | Readonly<{ kind: "saved"; changes: readonly string[] }> {
    return writeTransaction(this.#database, () => {
      const changes: string[] = [];
      const known = this.#database.prepare("SELECT DISTINCT branch FROM required_checks WHERE repository = ? AND branch <> ''").all(repository).map((row) => text(row.branch));
      // The empty branch keeps the failure for a branch that has no row of its own.
      const answers = new Map(read.failure === undefined ? [] : ["", ...known].map((branch) => [branch, { failure: read.failure! }]));
      for (const [branch, answer] of new Map([...answers, ...read.branches])) this.#saveBranchChecks(repository, branch, answer, at, changes);
      if (read.failure === undefined) this.#database.prepare("DELETE FROM required_checks WHERE repository = ? AND branch = ''").run(repository);
      return { kind: "saved", changes } as const;
    });
  }

  #saveBranchChecks(repository: string, branch: string, answer: BranchChecks, at: string, changes: string[]): void {
    const latest = this.#database.prepare("SELECT * FROM required_checks WHERE repository = ? AND branch = ? ORDER BY sequence DESC LIMIT 1").get(repository, branch);
    const insert = this.#database.prepare("INSERT INTO required_checks (repository, branch, checks, first_read_at, read_at, failure, failed_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const where = branch === "" ? "" : ` at ${branch}`;
    if ("failure" in answer) {
      if (latest?.failure !== answer.failure) changes.push(`${where}: not read (${answer.failure})`);
      if (latest === undefined) insert.run(repository, branch, null, null, null, answer.failure, at);
      else this.#database.prepare("UPDATE required_checks SET failure = ?, failed_at = ? WHERE sequence = ?").run(answer.failure, at, latest.sequence!);
      return;
    }
    const checks = JSON.stringify(answer.checks);
    if (latest?.checks === checks) {
      this.#database.prepare("UPDATE required_checks SET read_at = ?, failure = NULL, failed_at = NULL WHERE sequence = ?").run(at, latest.sequence!);
      return;
    }
    changes.push(`${where}: ${answer.checks.length === 0 ? "nothing is required" : answer.checks.map(({ name, app, sources }) => `${name} (${app === null ? "any app" : `app ${app}`}, ${sources.join(" and ")})`).join(", ")}`);
    if (latest !== undefined && latest.checks === null) this.#database.prepare("DELETE FROM required_checks WHERE sequence = ?").run(latest.sequence!);
    insert.run(repository, branch, checks, at, at, null, null);
  }

  /** A branch never asked about reads as not read, with the repository's own failure if it has one. */
  public requiredChecks(repository: string, branch: string): StoredRequiredChecks {
    const select = this.#database.prepare("SELECT * FROM required_checks WHERE repository = ? AND branch = ? ORDER BY sequence");
    const rows = select.all(repository, branch);
    const lists = rows.filter((row) => row.checks !== null).map((row): RequiredChecksList =>
      ({ checks: JSON.parse(text(row.checks)) as RequiredCheck[], firstReadAt: text(row.first_read_at), readAt: text(row.read_at) }));
    const latest = rows.at(-1) ?? select.all(repository, "").at(-1);
    const current = lists.at(-1) ?? null;
    const earlier = lists.slice(0, -1);
    if (current !== null && latest?.failure === null) return { answer: current.checks.length === 0 ? "nothing-required" : "listed", current, earlier };
    return { answer: "not-read", failure: latest === undefined ? "never-read" : text(latest.failure), failedAt: latest === undefined ? null : text(latest.failed_at), current, earlier };
  }

  /** Repositories whose newest required-check read or failure is younger than `since`, ordered by name. */
  public recentRequiredCheckRepositories(since: string): readonly string[] {
    return this.#database.prepare(`SELECT repository FROM required_checks
      GROUP BY repository
      HAVING max(coalesce(read_at, '')) > ?1 OR max(coalesce(failed_at, '')) > ?1
      ORDER BY repository`).all(since).map((row) => text(row.repository));
  }

  /** Every mirror row, withdrawn ones included. */
  public listMirrors(): readonly MirrorRow[] {
    return this.#database.prepare("SELECT * FROM mirrors ORDER BY item_id").all().map(readMirrorRow);
  }

  public mirrorRow(itemId: string): MirrorRow | undefined {
    const row = this.#database.prepare("SELECT * FROM mirrors WHERE item_id = ?").get(itemId);
    return row === undefined ? undefined : readMirrorRow(row);
  }

  public recordMoveWorkflow(project: ExternalRef, firstSeen: string | null): boolean {
    const keys = [project.connectionId, project.externalId];
    return writeTransaction(this.#database, () => {
      if (firstSeen === null) this.#database.prepare("DELETE FROM ticket_move_workflows WHERE connection_id = ? AND project_id = ?").run(...keys);
      else this.#database.prepare("INSERT INTO ticket_move_workflows VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(...keys, firstSeen);
      return true;
    }) === true;
  }

  public moveWorkflowSince(project: ExternalRef): string | null {
    const row = this.#database.prepare("SELECT first_seen FROM ticket_move_workflows WHERE connection_id = ? AND project_id = ?").get(project.connectionId, project.externalId);
    return row === undefined ? null : text(row.first_seen);
  }

  public ticketMoveState(key: TicketMoveKey): TicketMoveState | undefined {
    const row = this.#database.prepare("SELECT * FROM ticket_moves WHERE connection_id = ? AND issue_id = ? AND trigger = ? AND pull_request = ?")
      .get(...ticketMoveKey(key));
    return row === undefined ? undefined : readTicketMoveState(row);
  }

  public saveTicketMove(move: TicketMove): boolean {
    const { state } = move;
    return writeTransaction(this.#database, () => this.#database.prepare(`INSERT INTO ticket_moves
      (connection_id, issue_id, trigger, pull_request, project_id, ticket_key, merged_at, revision, kind, target_id, decision_at, source_at, outcome, failure, addresses)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET project_id = excluded.project_id, ticket_key = excluded.ticket_key, kind = excluded.kind,
        target_id = excluded."target_id", decision_at = excluded."decision_at", outcome = excluded."outcome", failure = excluded."failure",
        source_at = excluded."source_at", addresses = excluded."addresses"
      WHERE ticket_moves.kind <> 'settled'`).run(...ticketMoveKey(move),
      move.projectId, move.ticketKey, move.mergedAt, move.revision, state.kind,
      "targetId" in state ? state.targetId : null, state.kind === "settled" ? null : state.since, "sourceAt" in state ? state.sourceAt : null,
      state.kind === "settled" ? state.outcome : null, state.kind === "settled" ? null : state.failure,
      move.addresses === undefined ? null : JSON.stringify(move.addresses)).changes === 1) === true;
  }

  public projectTicketMoves(project: ExternalRef, trigger: TicketMoveTrigger, pending = false): readonly TicketMove[] {
    return this.#database.prepare(`SELECT * FROM ticket_moves WHERE connection_id = ? AND project_id = ? AND trigger = ?${pending ? " AND kind <> 'settled'" : ""} ORDER BY ticket_key`)
      .all(project.connectionId, project.externalId, trigger).map((row) => ({
        issue: { connectionId: project.connectionId, externalId: text(row.issue_id) }, trigger,
        pullRequest: refFromKey(text(row.pull_request)), projectId: project.externalId, ticketKey: text(row.ticket_key),
        mergedAt: text(row.merged_at), revision: text(row.revision), state: readTicketMoveState(row),
        ...(row.addresses === null ? {} : { addresses: (JSON.parse(text(row.addresses)) as string[]).map(text) }),
      }));
  }

  public hasPendingTicketMoves(project: ExternalRef, trigger: TicketMoveTrigger, now: number, intervalMs: number): boolean {
    return this.#database.prepare(`SELECT 1 FROM ticket_moves JOIN ticket_move_workflows USING (connection_id, project_id)
      WHERE connection_id = ? AND project_id = ? AND trigger = ? AND kind <> 'settled' AND merged_at > first_seen AND decision_at > ? LIMIT 1`)
      .get(project.connectionId, project.externalId, trigger, now - intervalMs * HISTORY_WAIT_INTERVALS) !== undefined;
  }

  /** Null when the item is not mirrored or its row is withdrawn. */
  public readMirror(itemId: string): MirrorStatusRead | null {
    const row = this.mirrorRow(itemId);
    if (row === undefined || row.withdrawn) return null;
    return { outcome: row.outcome, reason: row.reason, version: row.version, attemptedAt: row.attemptedAt, confirmedAt: row.confirmedAt };
  }
}

type Row = Record<string, unknown>;

/** Returns the result only once COMMIT succeeds; a busy BEGIN or COMMIT rolls back and returns busy. */
export function writeTransaction<Result>(database: TrackedWorkDatabase, operation: () => Result): Result | Busy {
  try {
    database.exec("BEGIN IMMEDIATE");
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    if (isBusy(error)) return BUSY;
    throw error;
  }
}

export function isBusy(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number" && (error.errcode & 0xff) === SQLITE_BUSY;
}

/** Runs every step after `from` and records the current version, inside the caller's transaction. */
function migrate(database: TrackedWorkDatabase, from: number): void {
  for (const step of MIGRATIONS.slice(from - 1)) database.exec(step);
  database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

function schemaVersion(database: TrackedWorkDatabase): number {
  return Number(database.prepare("PRAGMA user_version").get()?.user_version);
}

function invalid(issues: readonly { path: readonly PropertyKey[]; message: string }[]): Invalid {
  const [issue] = issues;
  return { kind: "invalid", message: issue === undefined ? "Invalid input" : `${issue.path.map(String).join(".")}: ${issue.message}` };
}

type ReadTimes = Readonly<{ sequence: number; startedAt: string; readAt: string; sourceChangedAt: string | null }>;

type Prefix = "" | "confirmed_" | "good_";
type TimeColumns<Of extends Prefix> = Record<`${Of}sequence` | `${Of}started_at` | `${Of}read_at` | `${Of}source_changed_at`, SQLInputValue>;

function timeColumns<Of extends Prefix>(prefix: Of, times: ReadTimes): TimeColumns<Of> {
  return {
    [`${prefix}sequence`]: times.sequence,
    [`${prefix}started_at`]: times.startedAt,
    [`${prefix}read_at`]: times.readAt,
    [`${prefix}source_changed_at`]: times.sourceChangedAt,
  } as TimeColumns<Of>;
}

/** A failed attempt keeps the confirmed and last good results it found. */
function retained(prior: Row | undefined): Record<(typeof RETAINED_COLUMNS)[number], SQLInputValue> {
  return Object.fromEntries(RETAINED_COLUMNS.map((column) => [column, (prior?.[column] ?? null) as SQLInputValue])) as Record<(typeof RETAINED_COLUMNS)[number], SQLInputValue>;
}

type ValidatedResult = Readonly<{ failure: string | null; sourceChangedAt: string | null; snapshot: SourceSnapshot<EvidenceRole> | null }>;

function readResult(role: EvidenceRole, result: RefreshResult<EvidenceRole>): ValidatedResult {
  timestamp.parse(result.readAt);
  if (result.outcome === "failed") {
    if (typeof result.failure !== "string" || result.failure.trim() === "") throw new Error("Refresh failure needs a reason");
    return { failure: result.failure, sourceChangedAt: null, snapshot: null };
  }
  const sourceChangedAt = result.sourceChangedAt === null ? null : timestamp.parse(result.sourceChangedAt);
  if (result.outcome === "absent") return { failure: null, sourceChangedAt, snapshot: null };
  if (result.outcome !== "read") throw new Error("Unknown refresh outcome");
  return { failure: null, sourceChangedAt, snapshot: sourceSnapshotSchemas[role].parse(result.snapshot) };
}

/**
 * Adds what only the host can know: when it first saw each completion, since when each PR link has held, and history a read
 * dropped. Completion carries from the confirmed read, so an absence restarts it; history carries from the last good read.
 */
function stamp(
  ticket: RefreshTicket<EvidenceRole>,
  snapshot: SourceSnapshot<EvidenceRole>,
  previous: StoredSnapshot<EvidenceRole> | null,
  lastGood: StoredSnapshot<EvidenceRole> | null,
): StoredSnapshot<EvidenceRole> {
  if (ticket.role === "membership") {
    const earlier = new Map<string, CompletionObservation | null>();
    for (const member of (previous as StoredSnapshot<"membership"> | null)?.members ?? []) {
      if (member.presence === "present") earlier.set(refKey(member.issueRef), member.completion);
    }
    const good = new Map<string, StoredPresentMember>();
    for (const member of (lastGood as StoredSnapshot<"membership"> | null)?.members ?? []) {
      if (member.presence === "present") good.set(refKey(member.issueRef), member);
    }
    return {
      members: (snapshot as SourceSnapshot<"membership">).members.map((member) => {
        if (member.presence === "absent") return member;
        const prior = good.get(refKey(member.issueRef));
        const kept = prior === undefined ? undefined : retainedHistory(prior, member);
        const withHistory = kept === undefined ? member : { ...member, retainedHistory: kept };
        if (member.completedAt === null) return { ...withHistory, completion: null };
        const seen = earlier.get(refKey(member.issueRef));
        const unchanged = seen != null && Date.parse(seen.sourceChangedAt) === Date.parse(member.completedAt);
        return { ...withHistory, completion: unchanged ? seen : { sourceChangedAt: member.completedAt, sequence: ticket.sequence, startedAt: ticket.startedAt } };
      }),
    };
  }
  if (ticket.role === "links") {
    const generations = new Map((previous as StoredSnapshot<"links"> | null)?.links.map((link) => [refKey(link.prRef), link.linkGeneration]));
    return {
      links: (snapshot as SourceSnapshot<"links">).links.map((link) => ({
        ...link,
        linkGeneration: generations.get(refKey(link.prRef)) ?? ticket.sequence,
      })),
    };
  }
  return snapshot as StoredSnapshot<EvidenceRole>;
}

function snapshotRepositories(role: "project" | "links" | "merge", value: unknown): readonly string[] {
  if (role === "merge") return [storedSnapshotSchemas.merge.parse(value).repositoryRef.externalId];
  if (role === "links") return storedSnapshotSchemas.links.parse(value).links.map(({ prRef }) => prRef.externalId.split("#")[0]!);
  const { keelSource } = storedSnapshotSchemas.project.parse(value);
  return keelSource ? [keelSource.repository] : [];
}

function refKey(ref: ExternalRef): string {
  return JSON.stringify([ref.connectionId, ref.externalId]);
}

type StoredPresentMember = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type SourcePresentMember = Extract<SourceSnapshot<"membership">["members"][number], { presence: "present" }>;
type Transition = SourcePresentMember["transitions"][number];
type RetainedHistory = NonNullable<StoredPresentMember["retainedHistory"]>;

/**
 * Entries from earlier reads that this read does not carry, keyed by instant and states; the read's own entries are
 * stored as read. An entry this read repeats is dropped, unless the read lost its origin category and the earlier entry
 * knew it. Sorted by instant, then key, so identical reads store identical JSON.
 */
function retainedHistory(prior: StoredPresentMember, current: SourcePresentMember): RetainedHistory | undefined {
  const earlier = new Map<string, Transition>();
  for (const entry of [...prior.transitions, ...prior.retainedHistory?.transitions ?? []]) {
    const known = earlier.get(transitionKey(entry));
    if (known === undefined) earlier.set(transitionKey(entry), entry);
    else earlier.set(transitionKey(entry), known.fromCategory === null && entry.fromCategory !== null ? withNames(entry, known) : withNames(known, entry));
  }
  const read = new Map(current.transitions.map((entry) => [transitionKey(entry), entry]));
  const transitions = [...earlier].flatMap(([key, entry]): [string, Transition][] => {
    const repeated = read.get(key);
    if (repeated === undefined) return [[key, entry]];
    return repeated.fromCategory === null && entry.fromCategory !== null ? [[key, withNames(entry, repeated)]] : [];
  }).sort(([leftKey, left], [rightKey, right]) => Date.parse(left.changedAt) - Date.parse(right.changedAt) || compareText(leftKey, rightKey))
    .map(([, entry]) => entry);
  const completedAt = [prior.completedAt, prior.retainedHistory?.completedAt ?? null]
    .reduce<string | null>((latest, at) => (at !== null && (latest === null || Date.parse(at) > Date.parse(latest)) ? at : latest), null);
  const keptCompletion = completedAt !== null && (current.completedAt === null || Date.parse(current.completedAt) < Date.parse(completedAt)) ? completedAt : null;
  return transitions.length === 0 && keptCompletion === null ? undefined : { transitions, completedAt: keptCompletion };
}

/** The kept copy of one move takes the other copy's state names where it has none, so a copy stored before names were read never drops them. */
function withNames(kept: Transition, other: Transition): Transition {
  const fromStateName = kept.fromStateName ?? other.fromStateName;
  const toStateName = kept.toStateName ?? other.toStateName;
  return { ...kept, ...fromStateName == null ? {} : { fromStateName }, ...toStateName == null ? {} : { toStateName } };
}
const transitionKey = (entry: Transition): string => JSON.stringify([Date.parse(entry.changedAt), entry.fromStateId, entry.toStateId]);
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const storedActor = (value: unknown): TrackedActor => trackedActorSchema.parse(JSON.parse(text(value)));
const actorColumn = (actor: TrackedActor | null): string | null => (actor === null ? null : JSON.stringify(trackedActorSchema.parse(actor)));

function readItem(row: Row): TrackedItem {
  const registration = registrationSchema.parse({
    projectRef: { connectionId: row.connection_id, externalId: row.external_id },
    words: row.words,
    tier: row.tier,
    doneCheck: doneCheckSchema.parse(JSON.parse(text(row.done_check))),
  });
  const abandonedAt = nullableText(row.abandoned_at);
  return {
    ...registration,
    keelSource: row.keel_source === null ? null : keelSourceSchema.parse(JSON.parse(text(row.keel_source))),
    ...(row.workflow_override === null ? {} : { workflowOverride: workflowSettingRecordSchema.parse(JSON.parse(text(row.workflow_override))).current }),
    canonicalProjectId: row.canonical_project_id === null ? null : storedUuid(row.canonical_project_id),
    ...(row.initiative_id === null ? {} : { initiative: { initiativeId: text(row.initiative_id), name: text(row.initiative_name) } }),
    ...(row.orchestrator_name === null ? {} : { orchestratorName: orchestratorNameSchema.parse(row.orchestrator_name) }),
    ...(row.added_by === null ? {} : { addedBy: storedActor(row.added_by) }),
    ...(row.orchestrator_set_by === null ? {} : { orchestratorSetBy: storedActor(row.orchestrator_set_by) }),
    itemId: text(row.item_id),
    abandonment: abandonedAt === null ? null : { recordedAt: abandonedAt },
    registeredAt: text(row.registered_at),
    version: positiveInteger(row.version),
  };
}

function readNoticeRow(row: Row): KeelNoticeRow {
  const time = (value: unknown): string | null => value === null ? null : timestamp.parse(value);
  return {
    ...(row.kind === "ready" || row.kind === "plan" ? { kind: row.kind } : {}), issueId: text(row.issue_id), outsideSince: timestamp.parse(row.outside_since), crew: nullableText(row.crew), toldTimes: Number(row.told_times),
    directorToldAt: time(row.director_told_at), lastNoticeAt: time(row.last_notice_at),
  };
}

function readWaitRow(row: Row): ReadyWaitRow {
  const cover = row.covered_by === null ? null : JSON.parse(text(row.covered_by)) as Record<string, unknown>;
  return {
    issueRef: externalRefSchema.parse({ connectionId: row.connection_id, externalId: row.issue_id }),
    since: row.since === null ? null : timestamp.parse(row.since),
    cover: cover === null ? null : cover.kind === "lane" ? { kind: "lane", node: text(cover.node), name: text(cover.name) } : { kind: "pull-request", id: text(cover.id) },
    planKey: text(row.plan_key),
  };
}

function readInitiative(row: Row): StoredInitiative {
  return {
    initiativeId: text(row.initiative_id),
    ref: externalRefSchema.parse({ connectionId: row.connection_id, externalId: row.external_id }),
    name: nullableText(row.name),
    tier: text(row.tier),
    ...(row.added_by === null ? {} : { addedBy: storedActor(row.added_by) }),
  };
}

function indexPrStatus(statuses: ObservationRows["prStatuses"], entry: ObservationEntry): void {
  if (entry.row.confirmed_outcome !== "read") return;
  const address = text(entry.row.external_id).toLowerCase();
  const previous = statuses.get(address);
  if (previous === undefined || Number(entry.row.confirmed_sequence) > Number(previous.row.confirmed_sequence)) {
    statuses.set(address, entry);
  }
}

function parseObservationEntry<Role extends EvidenceRole>({ key, row }: ObservationEntry, role: Role, parsed: ObservationRows["parsed"]): StoredObservation<Role> {
  const previous = parsed.get(key);
  if (previous !== undefined) return previous.value as StoredObservation<Role>;
  // Parse on lookup so a damaged row fails only readers of its subject.
  const value = deepFreeze(readObservation(row, role));
  parsed.set(key, { row, value });
  return value;
}

function readObservation<Role extends EvidenceRole>(row: Row, role: Role): StoredObservation<Role> {
  const scope = refreshScopeSchema.parse(JSON.parse(text(row.scope)));
  if (scope.role !== role || scopeKey(scope) !== row.scope_key) throw new Error("Tracked work observation unreadable");
  const outcome = row.outcome;
  const failure = nullableText(row.failure);
  if ((outcome !== "read" && outcome !== "absent" && outcome !== "failed") || (outcome === "failed") !== (failure !== null)) {
    throw new Error("Tracked work observation unreadable");
  }
  const snapshotSchema = storedSnapshotSchemas[role];
  const confirmedOutcome = row.confirmed_outcome;
  let confirmed = null;
  if (hasRetained(row, "confirmed_")) {
    if (confirmedOutcome === "read") {
      confirmed = { ...readTimes(row, "confirmed_"), outcome: "read", snapshot: snapshotSchema.parse(JSON.parse(text(row.confirmed_snapshot))) };
    } else if (confirmedOutcome === "absent" && row.confirmed_snapshot === null) {
      confirmed = { ...readTimes(row, "confirmed_"), outcome: "absent", snapshot: null };
    } else throw new Error("Tracked work observation unreadable");
  }
  const lastGood = hasRetained(row, "good_")
    ? { ...readTimes(row, "good_"), snapshot: snapshotSchema.parse(JSON.parse(text(row.good_snapshot))) }
    : null;
  return { scope, latest: { ...readTimes(row, ""), outcome, failure }, confirmed, lastGood } as StoredObservation<Role>;
}

/** A retained result whose sequence is NULL while its other columns hold values is unreadable, never absent. */
function hasRetained(row: Row, prefix: "confirmed_" | "good_"): boolean {
  if (row[`${prefix}sequence`] !== null) return true;
  if (RETAINED_COLUMNS.some((column) => column.startsWith(prefix) && row[column] !== null)) throw new Error("Tracked work observation unreadable");
  return false;
}

function readTimes(row: Row, prefix: Prefix): ReadTimes {
  return {
    sequence: positiveInteger(row[`${prefix}sequence`]),
    startedAt: timestamp.parse(row[`${prefix}started_at`]),
    readAt: timestamp.parse(row[`${prefix}read_at`]),
    sourceChangedAt: row[`${prefix}source_changed_at`] === null ? null : timestamp.parse(row[`${prefix}source_changed_at`]),
  };
}

function ticketMoveKey({ issue, trigger, pullRequest }: TicketMoveKey) {
  return [issue.connectionId, issue.externalId, trigger, refKey(pullRequest)];
}

function refFromKey(key: string): ExternalRef {
  const [connectionId, externalId] = JSON.parse(key) as unknown[];
  return externalRefSchema.parse({ connectionId, externalId });
}

function readTicketMoveState(row: Row): TicketMoveState {
  switch (row.kind) {
    case "pending":
      if (typeof row.decision_at === "number") return { kind: row.kind, since: row.decision_at, failure: nullableText(row.failure) };
      break;
    case "sent":
    case "accepted":
      if (typeof row.decision_at === "number" && typeof row.source_at === "number") {
        return { kind: row.kind, targetId: text(row.target_id), since: row.decision_at, sourceAt: row.source_at, failure: nullableText(row.failure) };
      }
      break;
    case "settled":
      if (row.outcome === "target") return { kind: row.kind, outcome: row.outcome, targetId: text(row.target_id), ...(typeof row.source_at === "number" ? { sourceAt: row.source_at } : {}) };
      if (row.outcome === "left" || row.outcome === "cannot-tell") return { kind: row.kind, outcome: row.outcome };
      break;
  }
  throw new Error("Tracked work ticket move unreadable");
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Tracked work row unreadable");
  return value;
}

function storedUuid(value: unknown): string {
  if (linearUuid(value) !== value) throw new Error("Tracked work row unreadable");
  return text(value);
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function positiveInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("Tracked work row unreadable");
  return value;
}

function deepFreeze<Value>(value: Value): Value {
  if (typeof value === "object" && value !== null) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function columnValue(value: unknown): SQLInputValue {
  if (typeof value === "boolean") return Number(value);
  return typeof value === "object" && value !== null ? JSON.stringify(value) : value as SQLInputValue;
}

function mirrorTuple(value: unknown): MirrorTuple {
  const tuple = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const optionalText = (field: unknown): string | null => field === null ? null : typeof field === "string" && field !== "" ? field : unreadable();
  if (Object.keys(tuple).length !== 4 || typeof tuple.stale !== "boolean" || !(TRACKED_STATES as readonly unknown[]).includes(tuple.state)) return unreadable();
  return { targetStatusId: optionalText(tuple.targetStatusId), state: tuple.state as TrackedState, nextStep: optionalText(tuple.nextStep), stale: tuple.stale };
}

function sentMarker(value: unknown): SentMarker | null {
  if (value === null) return null;
  const marker = JSON.parse(text(value)) as Record<string, unknown>;
  return { version: positiveInteger(marker.version), id: text(marker.id), at: timestamp.parse(marker.at) };
}

function readMirrorRow(row: Row): MirrorRow {
  const outcome = (MIRROR_OUTCOMES as readonly unknown[]).includes(row.outcome) ? row.outcome as MirrorOutcome : unreadable();
  const reason = nullableText(row.reason);
  if ((reason !== null) !== (outcome === "failed" || outcome === "not-synchronized")) return unreadable();
  const flag = (value: unknown): boolean => value === 0 || value === 1 ? value === 1 : unreadable();
  const time = (value: unknown): string | null => value === null ? null : timestamp.parse(value);
  const step = row.step;
  const attempts = row.attempts;
  if (!Number.isSafeInteger(step) || (step as number) < 0 || !Number.isSafeInteger(attempts) || (attempts as number) < 0) return unreadable();
  return {
    itemId: text(row.item_id), version: positiveInteger(row.version), step: step as number,
    desired: mirrorTuple(JSON.parse(text(row.desired))), body: text(row.body), clientId: text(row.client_id), projectId: nullableText(row.project_id),
    statusConfirmed: flag(row.status_confirmed), updateConfirmed: flag(row.update_confirmed),
    statusSent: sentMarker(row.status_sent), updateSent: sentMarker(row.update_sent),
    outcome, reason, attempts: attempts as number,
    attemptedAt: time(row.attempted_at), confirmedAt: time(row.confirmed_at), driftCheckedAt: time(row.drift_checked_at),
    confirmedTuple: row.confirmed_tuple === null ? null : mirrorTuple(JSON.parse(text(row.confirmed_tuple))),
    progressAt: time(row.progress_at), withdrawn: time(row.withdrawn_at) !== null,
  };
}

function unreadable(): never {
  throw new Error("Tracked work mirror row unreadable");
}
