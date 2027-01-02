import { parsePersonProof, personCheckCompleted, personCheckContentDigest } from "./person-check-http.ts";
import { isLiveOperator } from "./access/index.ts";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, posix } from "node:path";
import { DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";
import {
  DESIGN_DECISION_KEEP, END_DESIGN_DECISION, PERSON_CHECK_UNCHANGED, DIRECTOR_PANE_STATE_PROTOCOL_VERSION_MIN,
  APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND, OPERATOR_ANSWERS_PATH, OPERATOR_ASKS_PATH,
  checkEncodedPromptAttachments, normalizeRepositoryKey, operatorAskResultSchema, promptAttachmentProblemText, type EncodedPromptAttachment,
  type AskOperation, type DirectorSnapshot, type OperatorAsk, type OperatorAskRequestMessage, type OperatorAskResultMessage, type ErrorMessage,
} from "@cairn/contract";
import { machineRoleSchema, roleFaultCaseSchema, TERMINAL_RUN_COMMAND_CHARACTERS, type RoleReport } from "@cairn/contract/fleet";
import { openAskOutputs, removeOutput } from "./ask-output.ts";
import { typedPart } from "./answer-words.ts";
import { holdsKey } from "@cairn/corpus-core/secret-shapes";
import { applyPivotAnswer, DESIGN_DECISION_PIVOTS_SCHEMA, listDesignDecisionSummaries, pivotAnswerProblem } from "./design-decision-pivot-store.ts";
import { DESIGN_DECISIONS_SCHEMA } from "./design-decision-store.ts";
import { ASK_RUNS_SCHEMA, latestRun, runView, type AskRun } from "./ask-run-store.ts";
import { UPDATE_RUNS_SCHEMA } from "./machine-update-store.ts";
import { addCrewByDirector, countingCrews, crewTakenOff, DIRECTED_CREWS_SCHEMA, directorAddedCrews, readCrewRepositories, removeCrewByDirector,
  setCrewByOperator, writeCrewRepositories, type CrewHolders, type DirectorCrewStore } from "./directed-crews.ts";
import { repositoryNames, type RepositoryNames } from "./repository-names.ts";
import { askTransaction } from "./ask-transaction.ts";
import { ASK_IMAGE_SCHEMA, askImageStore, reconcileAskImages } from "./sent-images.ts";
import type { AdmittedCredential } from "@cairn/contract/fleet-revocation";
import { reviewRoundTarget, sendReviewReceipt, type ReviewRoundPort } from "./operator-review-round.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { HARNESS_SWITCH_SCHEMA, harnessSuccessors } from "./harness-successors.ts";

const askSchema = operatorAskResultSchema.shape.result.options[1].shape.ask;
const targetSchema = askSchema.pick({}).extend({ paneId: askSchema.shape.machine, sessionId: askSchema.shape.machine,
  occurrenceId: askSchema.shape.machine.optional(), name: askSchema.shape.deliveryAgent, agentId: askSchema.shape.deliveryAgent,
  cairnAgentId: askSchema.shape.deliveryAgent, agentKind: askSchema.shape.deliveryAgent });
const attemptDestination = askSchema.shape.machine.optional();
const designationSchema = operatorAskResultSchema.shape.result.options[4].shape.designation;
const directorSchema = askSchema.shape.directorDelivery.unwrap().extend({
  target: targetSchema.optional(), updatedAt: askSchema.shape.updatedAt, attemptDestination, pendingDesignation: designationSchema.unwrap().optional(),
});
const storedAskSchema = askSchema.extend({ owner: askSchema.shape.machine, postHash: askSchema.shape.title.regex(/^[0-9a-f]{64}$/u),
  reviewMachine: askSchema.shape.machine.optional(),
  reviewOwner: askSchema.shape.machine.optional(),
  /** The option clicked in the answer, or null for none. An answer without the field is from before it was kept. */
  answeredOption: askSchema.shape.title.nullable().optional(),
  /** When the operator answered; `updatedAt` moves again when the answer is sent once more. */
  answeredAt: askSchema.shape.updatedAt.optional(),
  /** The credential a stopped machine reported its fault with; only such an ask has one. */
  roleFaultOwner: askSchema.shape.machine.optional(),
  /** The role that ask is about; absent means host. */
  roleFaultRole: machineRoleSchema.optional(),
  /** Absent means the role's unnamed fault. */
  roleFaultCase: roleFaultCaseSchema.optional(),
  /** Set once the fault ends, so it can ask again even if the operator closed this ask. */
  roleFaultOver: askSchema.shape.retryableDelivery,
  /** The number in the host record of the host that took that report. */
  roleFaultHostNumber: askSchema.shape.reviewRound.unwrap().shape.pr.optional(),
  /** The host's word about a press. Only the signed-in operator may change it. */
  pressNotice: askSchema.shape.retryableDelivery,
  /** Set only when the signed-in operator dismissed a start-up ask, so the dismissal survives a restart. */
  operatorDismissed: askSchema.shape.retryableDelivery,
  /** The folder the agent was asked about, so a dismissal matches only that folder after a restart. */
  startupFolder: askSchema.shape.machine.optional(),
  reviewWriteStarted: askSchema.shape.retryableDelivery,
  reviewHostCounters: askSchema.shape.retryableDelivery,
  reviewClaimConflict: askSchema.shape.reviewRound.unwrap().shape.checkpoint.optional(),
  reviewAnsweredAt: askSchema.shape.reviewRound.unwrap().shape.checkpoint.optional(),
  reviewDestination: askSchema.shape.machine.regex(/^[0-9a-f]{64}$/u).optional(),
  target: targetSchema.optional(), directorDelivery: directorSchema.optional(), attemptDestination });
type StoredAsk = ReturnType<typeof storedAskSchema.parse>;
export type StartupAsk = Readonly<{ id: string; body: string; folder: string | undefined }> & Readonly<NonNullable<OperatorAsk["startup"]>>;
export type StartupAskWords = Readonly<{ id: string; title: string; machine: string; body: string; createdAt: string }>;
/** A start-up ask the operator dismissed: its start, the words it was worded from, and its folder. */
export type DismissedStartupAsk = NonNullable<OperatorAsk["startup"]> & Readonly<{ id: string; body: string; folder: string | undefined }>;
export type StartupAskPost = Readonly<{ id: string; machine: string; owner: string | undefined; crew: string | undefined; title: string; body: string;
  startup: NonNullable<OperatorAsk["startup"]>; folder?: string | undefined }>;
/** `hostNumber` belongs to a host stop only. */
export type RoleFaultCase = NonNullable<StoredAsk["roleFaultCase"]>;
export type RoleFaultAsk = Readonly<{ id: string; role: RoleReport["role"]; machine: string; owner: string; hostNumber?: number | undefined }>;
export type RoleFaultAskPost = RoleFaultAsk & Readonly<{ title: string; body: string; faultCase?: RoleFaultCase | undefined }>;
type CommandAskPost = Omit<StartupAskPost, "startup"> & Readonly<{ command?: NonNullable<OperatorAsk["command"]> }>;
const answerSummarySchema = operatorAskResultSchema.shape.result.options[2].shape.answers.element;
const answerSchema = operatorAskResultSchema.shape.result.options[3].shape.answer;
const storedAnswerSchema = answerSchema.extend({ owner: answerSchema.shape.machine, postHash: storedAskSchema.shape.postHash });
type StoredAnswer = ReturnType<typeof storedAnswerSchema.parse>;
type AnswerOperation = Extract<AskOperation, { action: "post-answer" | "get-answer" | "open-answer" | "list-answers" }>;
type DirectorOperation = Extract<AskOperation, { action: "get-director" | "set-director" | "set-directed" | "set-crew-repositories" }>;
/** `configured` is the list until the operator changes it. */
export type DirectedPorts = Readonly<{
  configured?: readonly string[] | undefined;
  holders?: CrewHolders | undefined;
  /** The repositories the host knows from the operator's tracked projects and the given ticked crews. */
  knownRepositories?: ((ticked: readonly string[]) => string[]) | undefined;
  /** The names of renamed repositories, for approvals of a review round. */
  repositoryNames?: (() => RepositoryNames) | undefined;
}>;
export type DirectorDesignation = NonNullable<DirectorSnapshot["designation"]>;
export type DirectorChange = Readonly<{ previous: DirectorDesignation | null; current: DirectorDesignation }>;
export type AskTarget = NonNullable<StoredAsk["target"]>;
export type DeliveryResult = Pick<OperatorAsk, "deliveryPane" | "deliveryAgent" | "deliveryReason" | "retryableDelivery" | "deliveryInputLine"> & {
  delivery: Exclude<NonNullable<OperatorAsk["delivery"]>, "sending">;
};
type DirectorDelivery = ReturnType<typeof directorSchema.parse>;
type AskPlan = Pick<StoredAsk, "directorDelivery" | "target" | "delivery" | "deliveryReason" | "deliveryPane" | "deliveryAgent" | "retryableDelivery">;
export type AskDelivery = {
  copiesCrew(crew: string): boolean;
  plan(ask: StoredAsk, designation: DirectorDesignation | null): AskPlan;
  directorState(designation: DirectorDesignation | null): DirectorSnapshot["state"];
  directorCandidates(): DirectorSnapshot["candidates"];
  selectDirector(ref: DirectorDesignation["ref"], occurrenceId: string): Omit<DirectorDesignation, "updatedAt"> | undefined;
  /** "starting" names a pane whose agent has no session yet. */
  resolve: (machine: string, pane: string) => { target: AskTarget; githubRepo?: string | undefined } | "starting" | undefined;
  send(ask: StoredAsk & { recipientTarget: AskTarget; answer: string; recipientMachine: string; director: boolean; attachments?: EncodedPromptAttachment[] }, signal: AbortSignal, manualRetry: boolean,
    saveRetryState: (phase: "sending" | "not-delivered" | "unconfirmed", destination?: string) => boolean,
    onLateDelivery: (result: DeliveryResult) => void, rebind: (owner: string | undefined) => boolean): Promise<DeliveryResult>;
  onError(this: void, error: Error): void;
};
const pageSize = 50;
const maxOpen = 256;
const maxUnread = 256;

function rebindAskOwner(db: DatabaseSync, ask: StoredAsk, owner: string): void {
  if (ask.owner === owner) return;
  // Review receipts still require the credential that verified the checkpoint.
  const reviewOwner = ask.reviewOwner ?? (ask.reviewRound === undefined ? undefined : ask.owner);
  if (reviewOwner === undefined) {
    db.prepare("UPDATE asks SET record = json_set(record, '$.owner', ?) WHERE id = ?").run(owner, ask.id);
  } else {
    db.prepare("UPDATE asks SET record = json_set(record, '$.owner', ?, '$.reviewOwner', ?) WHERE id = ?")
      .run(owner, reviewOwner, ask.id);
  }
  ask.owner = owner;
  ask.reviewOwner = reviewOwner;
}

/** The crew an ask is filed under when its sender has none. */
export const UNNAMED_CREW = "Director inbox";

export function openAsks(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA synchronous = EXTRA");
    // One commit for the whole schema. Deferred, so an existing store takes no write lock; close() rolls back on failure.
    db.exec("BEGIN; CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, position INTEGER NOT NULL UNIQUE, record TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS answers (id TEXT PRIMARY KEY, position INTEGER NOT NULL UNIQUE, unread INTEGER NOT NULL, record TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS rail_groups (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS director_designation (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL);" +
      DIRECTED_CREWS_SCHEMA + HARNESS_SWITCH_SCHEMA +
      "CREATE TABLE IF NOT EXISTS rail_group_imports (id TEXT PRIMARY KEY);" +
      "CREATE TABLE IF NOT EXISTS transport_reports (id TEXT PRIMARY KEY, payload TEXT);" + ASK_RUNS_SCHEMA + UPDATE_RUNS_SCHEMA + ASK_IMAGE_SCHEMA + DESIGN_DECISIONS_SCHEMA + DESIGN_DECISION_PIVOTS_SCHEMA +
      "CREATE INDEX IF NOT EXISTS review_pending ON asks (id) WHERE json_extract(record, '$.reviewReceipt') = 'pending'; COMMIT");
    migrateReviewClaims(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const reviewClaimColumns = "lower(json_extract(record, '$.reviewRound.repository')), " +
  "json_extract(record, '$.reviewRound.pr'), json_extract(record, '$.reviewRound.round')";
const activeReviewClaim = "json_extract(record, '$.reviewReceipt') IN ('pending','saved')";

function migrateReviewClaims(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'review_round_claims'").get() === undefined) {
    db.exec("BEGIN IMMEDIATE");
    db.exec(`WITH claims AS (SELECT id, count(*) OVER (PARTITION BY ${reviewClaimColumns}) AS duplicates,
      row_number() OVER (PARTITION BY ${reviewClaimColumns} ORDER BY position) AS position_in_round
      FROM asks WHERE ${activeReviewClaim})
      UPDATE asks SET record = json_set(record, '$.reviewClaimConflict',
        (SELECT position_in_round FROM claims WHERE claims.id = asks.id))
      WHERE id IN (SELECT id FROM claims WHERE duplicates > 1);
      CREATE UNIQUE INDEX IF NOT EXISTS review_round_claims ON asks (${reviewClaimColumns})
      WHERE ${activeReviewClaim} AND COALESCE(json_extract(record, '$.reviewClaimConflict'), 1) = 1;`);
    db.exec("COMMIT");
  }
  db.exec("DROP INDEX IF EXISTS review_active_approvals; DROP INDEX IF EXISTS review_approvals");
}

type DesignationCache = {
  version: StatementSync;
  read: StatementSync;
  stamp?: string;
  raw?: string | null;
  base: DirectorDesignation | null;
  designation: DirectorDesignation | null;
  report?: AskDelivery["onError"] | undefined;
  successors: ReturnType<typeof harnessSuccessors>;
};
const designationCache = new WeakMap<DatabaseSync, DesignationCache>();

function readDesignation(db: DatabaseSync, report?: AskDelivery["onError"]): DirectorDesignation | null {
  let saved = designationCache.get(db);
  if (saved === undefined) {
    const entry: DesignationCache = {
      version: db.prepare("SELECT data_version || ':' || schema_version || ':' || total_changes() AS stamp FROM pragma_data_version, pragma_schema_version"),
      read: db.prepare("SELECT record FROM director_designation WHERE id = 1"),
      base: null,
      designation: null,
      report,
      successors: harnessSuccessors(() => db, error => (entry.report ?? console.error)(error)),
    };
    saved = entry;
    designationCache.set(db, saved);
  }
  saved.report = report;
  const stamp = String(saved.version.get()?.stamp);
  if (stamp === saved.stamp) return saved.designation;
  const row = saved.read.get();
  const raw = row === undefined ? null : String(row.record);
  const base = raw === null ? null : raw === saved.raw ? saved.base : designationSchema.parse(JSON.parse(raw));
  const resolved = base === null ? { value: undefined, failed: false } : saved.successors.readSuccessor(base.ref);
  const designation = base === null ? null : resolved.value === undefined ? base : { ...base, ref: resolved.value.ref, label: resolved.value.name };
  // Never store a designation built on a failed switch read, so the next call retries under the same stamp.
  if (!db.isTransaction && !resolved.failed) Object.assign(saved, { stamp, raw, base, designation });
  return designation;
}

export function readStoredDirectorDesignation(path: string, report?: AskDelivery["onError"]): DirectorDesignation | null {
  const db = openAsks(path);
  try {
    return readDesignation(db, report);
  } finally {
    db.close();
  }
}

function writeDesignation(db: DatabaseSync, selected: Omit<DirectorDesignation, "updatedAt">, expected: string | null): DirectorDesignation | undefined {
  const designation = { ...selected, updatedAt: expected === null ? new Date().toISOString() : nextAskUpdate(expected) };
  const record = JSON.stringify(designation);
  const write = expected === null
    ? db.prepare("INSERT INTO director_designation VALUES (1, ?) ON CONFLICT DO NOTHING").run(record)
    : db.prepare("UPDATE director_designation SET record = ? WHERE id = 1 AND json_extract(record, '$.updatedAt') = ?").run(record, expected);
  return write.changes === 0 ? undefined : designation;
}

const readAsk = (record: SQLOutputValue | undefined) => storedAskSchema.parse(JSON.parse(String(record)));

/** An open ask that names a ticket, as the tracked work page joins it. */
export type TicketAsk = Readonly<{ id: string; title: string; ticket: string; createdAt: string }>;

/** Every open ask posted with `--ticket`, oldest first. An answered or withdrawn ask is not open. */
export function openTicketAsks(db: DatabaseSync): TicketAsk[] {
  return db.prepare("SELECT record FROM asks WHERE position < 0 AND json_extract(record, '$.ticket') IS NOT NULL ORDER BY position DESC").all()
    .flatMap(row => {
      const { id, title, ticket, createdAt } = readAsk(row.record);
      return ticket === undefined ? [] : [{ id, title, ticket, createdAt }];
    });
}

/** What the ready ticket notices need of an ask that names a ticket: null while it is open. */
export type TicketAskState = Readonly<{ ticket: string; settledAt: string | null }>;

/** The open asks that name a ticket, and those answered or withdrawn after `after`. A delivery retry counts as a new answer. */
export function ticketAskStates(db: DatabaseSync, after: string): TicketAskState[] {
  return db.prepare("SELECT record FROM asks WHERE json_extract(record, '$.ticket') IS NOT NULL AND (position < 0 OR json_extract(record, '$.updatedAt') > ?)").all(after)
    .map(row => readAsk(row.record)).map(({ ticket, status, updatedAt }) => ({ ticket: ticket!, settledAt: status === "open" ? null : updatedAt }));
}
const openCount = (db: DatabaseSync) => Number(db.prepare("SELECT count(*) AS total FROM asks WHERE position < 0").get()?.total);
const lastSettled = (db: DatabaseSync) => Number(db.prepare("SELECT coalesce(max(position), 0) AS last FROM asks WHERE position > 0").get()?.last);

const unreadCount = (db: DatabaseSync) => Number(db.prepare("SELECT count(*) AS total FROM answers WHERE unread = 1").get()?.total);

function listAsks(db: DatabaseSync, offset: number): OperatorAskResultMessage["result"] {
  const count = openCount(db);
  const last = lastSettled(db);
  const open = offset >= count ? [] : db.prepare("SELECT record FROM asks WHERE position < 0 ORDER BY position LIMIT ? OFFSET ?").all(pageSize, offset);
  // Consecutive settlement positions let deep history pages seek directly to their first row.
  const start = last - Math.max(0, offset - count);
  const settled = db.prepare("SELECT record FROM asks WHERE position BETWEEN 1 AND ? ORDER BY position DESC LIMIT ?").all(start, pageSize - open.length);
  return { kind: "list", openCount: count, nextOffset: count + last > offset + pageSize ? offset + pageSize : null,
    unreadAnswers: unreadCount(db),
    asks: [...open, ...settled].map(row => {
      const { id, crew, title, status, createdAt, machine } = readAsk(row.record);
      return { id, crew, title, status, createdAt, machine };
    }) };
}

const readAnswer = (record: SQLOutputValue | undefined) => storedAnswerSchema.parse(JSON.parse(String(record)));

function listAnswers(db: DatabaseSync, offset: number): OperatorAskResultMessage["result"] {
  const total = Number(db.prepare("SELECT count(*) AS total FROM answers").get()?.total);
  const rows = db.prepare("SELECT record FROM answers ORDER BY position DESC LIMIT ? OFFSET ?").all(pageSize, offset);
  return { kind: "answers", unreadCount: unreadCount(db), nextOffset: total > offset + pageSize ? offset + pageSize : null,
    answers: rows.map(row => answerSummarySchema.parse(readAnswer(row.record))) };
}

/** Lanes get the state and the exit code; the note and the terminal are for the operator. */
const askRunFor = (run: AskRun | undefined, operator: boolean) => {
  if (run === undefined) return undefined;
  const view = runView(run);
  return operator ? view : { id: view.id, state: view.state, ...(view.exitCode === undefined ? {} : { exitCode: view.exitCode }) };
};

const isAnswerOperation = (operation: AskOperation): operation is AnswerOperation =>
  operation.action === "post-answer" || operation.action === "get-answer" || operation.action === "open-answer" || operation.action === "list-answers";

// The pane only finds the repository, so one that names no live agent never refuses the answer.
function repositoryAtPosting(delivery: AskDelivery | undefined, machine: string, pane: string | undefined) {
  const resolved = pane === undefined ? undefined : delivery?.resolve(machine, pane);
  return repositoryField(resolved === "starting" ? undefined : resolved?.githubRepo);
}

function answerOperation(db: DatabaseSync, operation: Exclude<AnswerOperation, { action: "list-answers" }>, { operator, machine, owner, link, delivery }: Omit<AskAccess, "knowsMachine">):
  OperatorAskResultMessage["result"] | Pick<ErrorMessage, "code" | "message"> {
  const existing = db.prepare("SELECT record FROM answers WHERE id = ?").get(operation.id)?.record;
  const answer = existing === undefined ? undefined : readAnswer(existing);
  if (answer !== undefined && !operator && (answer.machine !== machine || owner === undefined)) {
    return { code: "not-found", message: "Answer not found" };
  }
  const rebind = () => {
    if (answer === undefined || operator || owner === undefined || answer.owner === owner) return;
    db.prepare("UPDATE answers SET record = json_set(record, '$.owner', ?) WHERE id = ?").run(owner, answer.id);
    answer.owner = owner;
  };
  const detail = (stored: StoredAnswer) => ({ kind: "answer" as const, link, answer: answerSchema.parse(stored) });
  if (operation.action === "post-answer") {
    if (machine === undefined || owner === undefined) return { code: "unauthorized", message: "Answer access denied" };
    if (link === null) return { code: "not-implemented", message: "Answer link unavailable" };
    const { id, crew, title, question, body } = operation;
    const postHash = createHash("sha256").update(JSON.stringify([crew, title, question, body])).digest("hex");
    if (answer !== undefined) {
      if (answer.postHash !== postHash) return { code: "validation-failed", message: "Answer ID already used" };
      rebind();
      return detail(answer);
    }
    if (unreadCount(db) >= maxUnread) return { code: "validation-failed", message: "Too many unread answers" };
    const posted: StoredAnswer = { id, machine, owner, postHash, crew, title, question, body, createdAt: new Date().toISOString(), readAt: null,
      ...repositoryAtPosting(delivery, machine, operation.pane) };
    db.prepare("INSERT INTO answers SELECT ?, coalesce(max(position), 0) + 1, 1, ? FROM answers").run(id, JSON.stringify(posted));
    return detail(posted);
  }
  if (answer === undefined) return { code: "not-found", message: "Answer not found" };
  rebind();
  if (operation.action === "get-answer" || answer.readAt !== null) return detail(answer);
  const read = { ...answer, readAt: new Date().toISOString() };
  db.prepare("UPDATE answers SET unread = 0, record = ? WHERE id = ?").run(JSON.stringify(read), answer.id);
  return detail(read);
}

type AnswerAccess = Pick<AskAccess, "operator" | "machine" | "owner" | "delivery"> & { origin: URL | undefined; current: boolean };

function answerRequest(open: () => DatabaseSync, operation: AnswerOperation, { origin, current, ...access }: AnswerAccess):
  OperatorAskResultMessage["result"] | Pick<ErrorMessage, "code" | "message"> {
  const permitted = operation.action === "post-answer" ? access.machine !== undefined
    : operation.action === "get-answer" ? access.operator || access.machine !== undefined : access.operator;
  if (!permitted || !current) return { code: "unauthorized", message: "Answer access denied" };
  const link = origin === undefined || operation.action === "list-answers" ? null : new URL(`${OPERATOR_ANSWERS_PATH}/${operation.id}`, origin).href;
  const db = open();
  return operation.action === "list-answers" ? listAnswers(db, operation.offset)
    : askTransaction(db, () => answerOperation(db, operation, { ...access, link }));
}

function answerReply(requestId: string, open: () => DatabaseSync, operation: AnswerOperation, access: AnswerAccess): ErrorMessage | OperatorAskResultMessage {
  const outcome = answerRequest(open, operation, access);
  return "code" in outcome ? { type: "error", requestId, ...outcome } : { type: "operator.ask.result", requestId, result: outcome };
}

function changeAsk(ask: StoredAsk, operation: Extract<AskOperation, { action: "update" | "withdraw" | "answer" }>, updatedAt: string): string | undefined {
  if (ask.status !== "open") return "Ask is closed";
  if (ask.decision !== undefined && operation.action === "update") return "A design decision question cannot be changed. Withdraw it.";
  if (ask.decision !== undefined && operation.action === "answer" && !ask.options.includes(operation.option ?? "")) {
    return `Choose ${ask.options.join(" or ")}`;
  }
  if (operation.action === "answer" && operation.updatedAt !== ask.updatedAt) return "Ask changed. Review it again.";
  ask.updatedAt = updatedAt;
  switch (operation.action) {
    case "update": ask.body = operation.body; break;
    case "withdraw": ask.status = "withdrawn"; break;
    case "answer": ask.status = "answered"; ask.answer = operation.answer; ask.answeredOption = operation.option ?? null; ask.answeredAt = updatedAt; break;
  }
  return undefined;
}


export function isCurrentLane(context: RouterHandlerContext): context is RouterHandlerContext & { laneAskOwner: string } {
  return context.laneAskOwner !== undefined && context.revoked?.aborted === false && context.laneCredentialCurrent?.() === true;
}

export function askOwner(credential: AdmittedCredential | undefined): string | undefined {
  return credential === undefined ? undefined
    : createHash("sha256").update(`${credential.credentialGeneration}:${credential.secretHash}`).digest("hex");
}

type KnowsMachine = (nodeId: string) => boolean;

type AskDisposition = AskHandler & {
  readImage(id: string): ReturnType<ReturnType<typeof askImageStore>["read"]>;
  close(): void;
  disconnect(context: RouterHandlerContext): void;
  openDatabase: () => DatabaseSync | undefined;
  openOutputs: () => DatabaseSync | undefined;
  readDirectorDesignation: () => DirectorDesignation | null;
  onDirectorChange: (listener: (change: DirectorChange) => void) => () => void;
  readDirectedCrews: () => string[];
  crewTakenOff: (agents: Parameters<typeof crewTakenOff>[1]) => boolean;
  /** Undefined once closed. */
  directorCrews: () => DirectorCrewStore | undefined;
  postInboxAsk(machine: string, owner: string, paneId: string, operation: Extract<AskOperation, { action: "post" }>): string | undefined;
  /** Saves the question and what `tie` writes beside it, or neither. */
  postDecisionAsk: (machine: string, owner: string, decision: string, operation: Extract<AskOperation, { action: "post" }>,
    tie: (db: DatabaseSync) => void) => string | undefined;
  openStartupAsks(): StartupAsk[];
  /** Oldest first. Undefined once closed, which is not an empty list. */
  readStartupAskWords: () => StartupAskWords[] | undefined;
  postStartupAsk(post: StartupAskPost): string | undefined;
  /** An ask the host itself raises, with a command the operator can run. A refusal comes back as words. */
  postCommandAsk(post: CommandAskPost): string | undefined;
  /** One ask for a case, whatever became of it: an ID already used changes nothing. A refusal comes back as words. */
  postRoleFaultAsk(post: RoleFaultAskPost): string | undefined;
  openRoleFaultAsks(): RoleFaultAsk[];
  /** One ask for one press; no agent and no local token can change or close it. A refusal comes back as words. */
  postPressAsk(post: Pick<StartupAskPost, "id" | "machine" | "title" | "body">): string | undefined;
  /** Ends every other fault of that machine in that role, then posts this ask. */
  replaceRoleFaultAsk(post: RoleFaultAskPost): string | undefined;
  endRoleFaults(role: RoleReport["role"], machine: string, faultCase?: RoleFaultCase): void;
  isRoleFaultOver(id: string): boolean;
  openAskIds(): string[];
  withdrawCommandAsk(id: string): void;
  withdrawStartupAsk(id: string): void;
  /** Start-up asks the operator dismissed, newest first. */
  dismissedStartupAsks(): DismissedStartupAsk[];
  /** Takes the operator-dismissal mark off one ask, because its question is over. */
  clearDismissedStartupAsk(id: string): void;
  moveStartupAsk(id: string, occurrenceId: string): void;
  rewordStartupAsk(id: string, body: string): void;
};

// The answers of the terminal operator's check; an import of its type would close a dependency cycle.
type CheckFolder = (nodeId: string, folder: string, requestId: string) => Promise<"resolved" | "invalid" | "unchecked">;

type AskHandler = Extract<RouterDispositionTable[OperatorAskRequestMessage["type"]], { kind: "handler" }>;
type AskImageStore = ReturnType<typeof askImageStore>;
type StagedImages = NonNullable<Awaited<ReturnType<AskImageStore["stage"]>>>;

type AskPageAddress = Readonly<{ origin: string | undefined; hostNodeId: string }>;

export function operatorAskDisposition(path: string, browserOrigin: string | AskPageAddress | undefined, hosted = true, delivery?: AskDelivery, review?: ReviewRoundPort,
  knowsMachine: KnowsMachine = () => false, outputPath = `${path}.output`, crews: DirectedPorts = {},
  checkFolder?: CheckFolder,
  imageOptions: { limit?: number; ready?: () => Promise<void>; afterOpen?: (start: () => void) => void } = {}): AskDisposition {
  const address = typeof browserOrigin === "string" ? browserOrigin : browserOrigin?.origin;
  const origin = address === undefined ? undefined : new URL(address);
  const originFor = (context: RouterHandlerContext): URL | undefined => {
    if (typeof browserOrigin !== "object" || origin?.protocol === "https:") return origin;
    if (context.laneNodeId !== undefined) return context.laneNodeId === browserOrigin.hostNodeId ? origin : undefined;
    return context.operatorAccess !== undefined && context.operatorAccess.assertion === undefined && isLiveOperator(context) ? origin : undefined;
  };
  const lifetime = new AbortController();
  const sending = new Set<string>();
  const subscribers = new Set<RouterHandlerContext>();
  const directorListeners = new Set<(change: DirectorChange) => void>();
  let db: DatabaseSync | undefined;
  let closed = !hosted;
  const store = () => db ??= openAsks(path);
  const { successor } = harnessSuccessors(store, delivery?.onError);
  const configured = crews.configured ?? [];
  const holders: CrewHolders = name => crews.holders?.(name) ?? [];
  const readDirectedCrews = () => countingCrews(store(), configured, holders, successor);
  const directorCrews = (): DirectorCrewStore | undefined => closed ? undefined : {
    repositories: () => readCrewRepositories(store()),
    add: (name, by, refs) => addCrewByDirector(store(), configured, name, by, refs, successor),
    remove: name => removeCrewByDirector(store(), configured, name),
  };
  const images = askImageStore(path, imageOptions.limit);
  let imagesWritable = hosted;
  const afterOpen = imageOptions.afterOpen ?? ((start: () => void) => start());
  if (hosted) afterOpen(() => {
    try { reconcileAskImages(path); }
    catch (error) {
      imagesWritable = false;
      delivery?.onError(new Error(`Answer image cleanup failed (${(error as NodeJS.ErrnoException).code ?? "unreadable"})`));
    }
  });
  let outputs: DatabaseSync | undefined;
  const outputStore = () => outputs ??= openAskOutputs(outputPath, store(), afterOpen, error => delivery?.onError(error instanceof Error ? error : new Error("Ask output cleanup failed", { cause: error })));

  const pendingReviews = new Set<string>();
  function flushReviewReceipts(): void {
    if (review === undefined || closed) return;
    const database = store();
    const rows = database.prepare("SELECT record FROM asks WHERE json_extract(record, '$.reviewReceipt') = 'pending' " +
      "AND json_extract(record, '$.reviewClaimConflict') IS NULL").all();
    for (const row of rows) {
      const ask = readAsk(row.record);
      if (pendingReviews.has(ask.id)) continue;
      const reviewMachine = ask.reviewMachine ?? ask.machine;
      const reviewOwner = ask.reviewOwner ?? ask.owner;
      if (ask.reviewDestination === undefined || ask.reviewAnsweredAt === undefined) {
        review.onError(new Error("Pending approval has no receipt scope"));
        if (ask.reviewWriteStarted === false) {
          database.prepare("UPDATE asks SET record = json_set(record, '$.reviewReceipt', 'unavailable') WHERE id = ?").run(ask.id);
        }
        continue;
      }
      pendingReviews.add(ask.id);
      const markWrite = (started: boolean) => database.prepare("UPDATE asks SET record = json_set(record, '$.reviewWriteStarted', json(?)) " +
        "WHERE id = ? AND json_extract(record, '$.reviewReceipt') = 'pending' AND json_extract(record, '$.reviewWriteStarted') = ?")
        .run(JSON.stringify(started), ask.id, Number(!started));
      void sendReviewReceipt(review, {
        nodeId: reviewMachine, owner: reviewOwner, destinationDigest: ask.reviewDestination, hostCounters: ask.reviewHostCounters === true,
      },
        ask, ask.reviewAnsweredAt, lifetime.signal, ask.reviewWriteStarted !== false, () => {
          if (markWrite(true).changes !== 1) throw new Error("Review approval no longer pending");
        }).then(state => {
          if (closed || state === "pending") return;
          if (state === "queued") { markWrite(false); return; }
          database.prepare("UPDATE asks SET record = json_set(record, '$.reviewReceipt', ?) WHERE id = ? AND json_extract(record, '$.reviewReceipt') = 'pending'")
            .run(state, ask.id);
        }).catch(error => review.onError(error)).finally(() => pendingReviews.delete(ask.id));
    }
  }
  const flush = () => { try { flushReviewReceipts(); } catch (error) { review?.onError(error); } };
  let retryReceipts: ReturnType<typeof setInterval> | undefined;
  if (review !== undefined && !closed) afterOpen(() => { retryReceipts = setInterval(flush, 5_000).unref(); queueMicrotask(flush); });

  function deliver(ask: StoredAsk, manualRetry: boolean, director = false, attachments?: EncodedPromptAttachment[]): void {
    const recipient = director ? ask.directorDelivery : ask;
    if (delivery === undefined || recipient?.target === undefined || recipient.machine === undefined || ask.answer === null) return;
    const message = { ...ask, recipientTarget: recipient.target, updatedAt: recipient.updatedAt, answer: ask.answer,
      recipientMachine: recipient.machine, director, ...(attachments === undefined ? {} : { attachments }) };
    const key = deliveryKey(ask.id, director);
    sending.add(key);
    const settle = (result: DeliveryResult | { delivery: "sending" }, final = true, destination?: string): boolean => {
      // An in-flight receipt can outlive the sidecar connection.
      const store = !closed && db !== undefined ? db : result.delivery === "delivered" || result.delivery === "not-delivered" ? openAsks(path) : undefined;
      if (store === undefined) return false;
      try {
        return askTransaction(store, () => {
          const latest = readAsk(store.prepare("SELECT record FROM asks WHERE id = ?").get(ask.id)?.record);
          const current = director ? latest.directorDelivery : latest;
          const other = director ? latest : latest.directorDelivery;
          if (current?.updatedAt !== recipient.updatedAt || (current.delivery !== "unconfirmed" && current.delivery !== "sending"
            && (current.delivery !== "not-delivered" || current.deliveryCheckedAt !== undefined))) return false;
          if (!final && current.delivery === result.delivery) return true;
          if (destination !== undefined && other?.attemptDestination === destination
            && (other.delivery === "unconfirmed" || other.delivery === "delivered")) return false;
          const deliveryReason = result.delivery === "not-delivered" && final ? result.deliveryReason ?? "Delivery failed"
            : result.delivery === "unconfirmed" ? ("deliveryReason" in result ? result.deliveryReason : undefined) ?? (attachments && "Image submission unconfirmed") : undefined;
          const updated = { ...current, ...result, deliveryReason, deliveryCheckedAt: final ? new Date().toISOString() : undefined,
            attemptDestination: destination ?? current.attemptDestination,
            deliveryInputLine: "deliveryInputLine" in result ? result.deliveryInputLine : undefined };
          const record = director ? { ...latest, directorDelivery: updated } : updated;
          store.prepare("UPDATE asks SET record = ? WHERE id = ?").run(JSON.stringify(record), ask.id);
          return true;
        });
      } finally { if (store !== db) store.close(); }
    };
    const rebind = (owner: string | undefined): boolean => {
      if (closed || owner === undefined) return false;
      const database = store();
      return askTransaction(database, () => {
        const row = database.prepare("SELECT record FROM asks WHERE id = ?").get(ask.id);
        if (row === undefined) return false;
        const latest = readAsk(row.record);
        const current = director ? latest.directorDelivery : latest;
        if (current?.updatedAt !== recipient.updatedAt || latest.machine !== ask.machine) return false;
        rebindAskOwner(database, latest, owner);
        return true;
      });
    };
    const reportError = (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      delivery.onError(attachments === undefined ? new Error(`Ask ${ask.id} delivery could not be settled: ${reason}`, { cause: error })
        : new Error(`Ask ${ask.id} image delivery could not be settled`));
    };
    void (async () => {
      try {
        settle(await delivery.send(message, lifetime.signal, manualRetry, (phase, destination) => settle({ delivery: phase }, false, destination), result => {
          try { settle(result); } catch (error) { reportError(error); }
        }, rebind));
      } catch (error) { reportError(error); }
      finally { sending.delete(key); }
    })();
  }

  const canSetDirector = (context: RouterHandlerContext) => context.operatorAccess !== undefined && isLiveOperator(context);

  /** Why the operator's change to the crew lists was refused, if it was. */
  function applyCrewChange(database: DatabaseSync, operation: DirectorOperation): string | undefined {
    if (operation.action === "set-directed") setCrewByOperator(database, configured, operation.crew, operation.directed, holders, successor);
    if (operation.action !== "set-crew-repositories") return undefined;
    const repositories = operation.repositories.map(normalizeRepositoryKey).filter(repository => repository !== undefined);
    if (repositories.length !== operation.repositories.length) return "Not a GitHub repository";
    writeCrewRepositories(database, repositories);
    return undefined;
  }

  function readCrewState(database: DatabaseSync) {
    const directed = countingCrews(database, configured, holders, successor);
    const crewAdds = directorAddedCrews(database, configured);
    const added = new Set(crewAdds.map(({ crew }) => crew));
    let known: string[] | undefined;
    const knownRepositories = () => known ??= crews.knownRepositories?.(directed.filter(name => !added.has(name))) ?? [];
    return { directed, crewAdds, crewRepositories: readCrewRepositories(database), knownRepositories };
  }

  function notifyDirectorListeners(previous: DirectorDesignation | null, current: DirectorDesignation): void {
    for (const listener of directorListeners) {
      try { listener({ previous, current }); }
      catch (error: unknown) {
        delivery?.onError(new Error("Director change listener failed", { cause: error }));
      }
    }
  }

  function handleDirector(requestId: string, operation: DirectorOperation, context: RouterHandlerContext): void {
    const fail = (code: ErrorMessage["code"], message: string) => context.send({ type: "error", requestId, code, message });
    if (closed || !isLiveOperator(context) || delivery === undefined) return fail("unauthorized", "Director designation unavailable");
    const canSet = canSetDirector(context);
    if (operation.action !== "get-director" && !canSet) return fail("unauthorized", "Operator sign-in (Access) required");

    const database = store();
    let designation = readDesignation(database, delivery.onError);
    if (operation.action === "set-director") {
      if ((designation?.updatedAt ?? null) !== operation.expected) return fail("validation-failed", "Director changed, reload");
      const selected = delivery.selectDirector(operation.ref, operation.occurrenceId);
      if (selected === undefined) return fail("not-found", "Director candidate unavailable");
      const saved = writeDesignation(database, selected, operation.expected);
      if (saved === undefined) return fail("validation-failed", "Director changed, reload");
      const previous = designation;
      designation = saved;
      notifyDirectorListeners(previous, saved);
    }
    const refused = applyCrewChange(database, operation);
    if (refused !== undefined) return fail("validation-failed", refused);
    const { knownRepositories, ...crewState } = readCrewState(database);

    const state = delivery.directorState(designation);
    let candidates: DirectorSnapshot["candidates"] | undefined;
    const snapshot = (allowed: boolean, version: number): DirectorSnapshot => ({
      kind: "director", designation, ...crewState, ...(allowed ? { knownRepositories: knownRepositories() } : {}),
      state: state === "Pane unavailable" && version < DIRECTOR_PANE_STATE_PROTOCOL_VERSION_MIN ? "Live" : state,
      canSet: allowed, candidates: allowed ? candidates ??= delivery.directorCandidates() : [],
    });
    subscribers.add(context);
    context.send({ type: "operator.ask.result", requestId, result: snapshot(canSet, context.version) });
    if (operation.action !== "get-director") {
      for (const subscriber of subscribers) {
        if (subscriber !== context && isLiveOperator(subscriber)) {
          subscriber.send({ type: "operator.ask.result", result: snapshot(canSetDirector(subscriber), subscriber.version) });
        }
      }
    }
  }

  function dispatchAskAnswer(ask: StoredAsk, manualRetry: boolean, attachments?: EncodedPromptAttachment[]): void {
    if (ask.reviewReceipt === "pending") flush();
    if (ask.delivery === "sending") deliver(ask, manualRetry, false, attachments);
    if (ask.directorDelivery?.delivery === "sending") deliver(ask, manualRetry, true, attachments);
  }

  const imageFailure = (error: unknown): AskFailure => {
    delivery?.onError(error instanceof AskImageStorageError ? error : new AskImageStorageError(error));
    return { code: "internal", message: "Answer images unavailable" };
  };
  function saveAskRequest(database: DatabaseSync, operation: StoredAskOperation, access: AskAccess, staged?: StagedImages): AskOutcome {
    try {
      return persistAsk(database, operation, access, sending, images, staged);
    } catch (error) {
      if (!(error instanceof AskImageStorageError)) throw error;
      return imageFailure(error);
    }
  }

  async function saveImageAnswer(database: DatabaseSync, operation: Extract<AskOperation, { action: "answer" }>,
    incoming: readonly EncodedPromptAttachment[], access: AskAccess, current: () => boolean): Promise<AskOutcome> {
    const problem = checkEncodedPromptAttachments(incoming);
    if (problem !== undefined) return { code: "validation-failed", message: promptAttachmentProblemText(problem) };
    if (!imagesWritable) return { code: "internal", message: "Answer images unavailable" };
    let staged: StagedImages | undefined;
    try {
      await imageOptions.ready?.();
      if (!current()) return { code: "unauthorized", message: "Ask access denied" };
      staged = await images.stage(database, incoming);
    }
    catch (error: unknown) { return imageFailure(error); }
    if (staged === undefined) return { code: "validation-failed", message: "Answer image store is full" };
    let keepImages = false;
    try {
      if (!current()) return { code: "unauthorized", message: "Ask access denied" };
      const outcome = saveAskRequest(database, operation, access, staged);
      keepImages = !("code" in outcome) && outcome.changed;
      finishAskWrite(outcome, false);
      return outcome;
    } finally {
      if (keepImages) void staged.finish(true);
      else await staged.finish(false).catch(imageFailure);
    }
  }

  async function handleAsk(request: OperatorAskRequestMessage & { operation: Exclude<AskOperation, AnswerOperation | DirectorOperation> }, context: RouterHandlerContext): Promise<void> {
    const { requestId, operation } = request;
    const fail = (code: ErrorMessage["code"], message: string) => context.send({ type: "error", requestId, code, message });
    const operator = isLiveOperator(context);
    const machine = context.laneNodeId;
    const owner = context.laneAskOwner;
    const current = () => !closed && (machine === undefined || isCurrentLane(context));
    const send = (result: OperatorAskResultMessage["result"]) => context.send({ type: "operator.ask.result", requestId, result });
    // The operator may dismiss a start-up card; every other change to one stays refused in prepareAsk.
    const startupWithdraw = operation.action === "withdraw" && operator && isStartupAsk(store(), operation.id);
    const failure = askRequestFailure(operation, context, operator, current, startupWithdraw);
    if (failure !== undefined) return fail(failure.code, failure.message);
    let verified: AskAccess["verified"];
    if (operation.action === "post" && (operation.reviewRound !== undefined || operation.reviewAnswers !== undefined)) {
      const result = await verifyReviewPost(operation, context, store, review);
      if (!current()) return fail("unauthorized", "Ask access denied");
      if (result !== undefined && "code" in result) return fail(result.code, result.message);
      verified = result;
    }
    const pending = checkPostFolder(operation, { store, knowsMachine, checkFolder, requestId, current });
    const folder = pending instanceof Promise ? await pending : pending;
    if ("code" in folder) return fail(folder.code, folder.message);
    const database = store();
    if (operation.action === "list") return send(listAsks(database, operation.offset));
    if (operation.action === "list-decisions") return send({ kind: "decisions", decisions: listDesignDecisionSummaries(database, operation.ended) });
    const callerOrigin = originFor(context);
    const link = callerOrigin === undefined ? null : new URL(`${OPERATOR_ASKS_PATH}/${operation.id}`, callerOrigin).href;
    const signedIn = operator && context.operatorAccess !== undefined;
    const access = { operator, signedIn, machine, owner, link, delivery, verified, knowsMachine,
      repositoryNames: crews.repositoryNames, stillOperator: () => isLiveOperator(context) };
    const outcome = await saveWithPerson(database, operation, context, access, current);
    if ("code" in outcome) return fail(outcome.code, outcome.message);
    send({ kind: "detail", link, ask: askDetail(database, outcome.ask, operator && isLiveOperator(context), machine), ...folder });
  }

  async function saveWithPerson(database: DatabaseSync, operation: StoredAskOperation, context: RouterHandlerContext,
    access: AskAccess, current: () => boolean): Promise<AskOutcome> {
    const save = async (personLive?: () => boolean) => {
      const checkedAccess = { ...access, stillOperator: () => isLiveOperator(context) && (personLive?.() ?? true),
        personLive: context.personWriteCheck === undefined ? undefined : personLive ?? (() => false) };
      if (operation.action === "answer" && operation.attachments !== undefined) {
        return saveImageAnswer(database, operation, operation.attachments, checkedAccess, () => current() && checkedAccess.stillOperator());
      }
      const outcome = saveAskRequest(database, operation, checkedAccess);
      finishAskWrite(outcome, operation.action === "retry");
      return outcome;
    };
    let outcome: AskOutcome | undefined;
    const row = operation.action === "answer" && operation.option !== DESIGN_DECISION_KEEP
      ? database.prepare("SELECT record FROM asks WHERE id = ?").get(operation.id) : undefined;
    if (operation.action === "answer" && row !== undefined && readAsk(row.record).decision !== undefined && context.personWriteCheck !== undefined) {
      const { personProof, ...fields } = operation;
      const proof = parsePersonProof(personProof);
      if (personProof !== undefined && proof === undefined) return { code: "unauthorized", message: PERSON_CHECK_UNCHANGED };
      const checked = await context.personWriteCheck(END_DESIGN_DECISION, personCheckContentDigest(fields), proof,
        async live => { outcome = await save(live); });
      if (!personCheckCompleted(checked) || outcome === undefined) return { code: "unauthorized", message: PERSON_CHECK_UNCHANGED };
    } else outcome = await save();
    return outcome;
  }

  function finishAskWrite(outcome: AskOutcome, retry: boolean): void {
    if ("code" in outcome || !outcome.changed) return;
    // A settled ask keeps no output.
    if (outcome.ask.status !== "open") {
      // The answer is committed, so it is still delivered. The next start removes what stays.
      try { removeOutput(outputStore(), outcome.ask.id); } catch (error: unknown) { delivery?.onError(new Error("Ask output not removed", { cause: error })); }
    }
    dispatchAskAnswer(outcome.ask, retry, outcome.attachments);
  }

  function askDetail(database: DatabaseSync, ask: StoredAsk, operator: boolean, callerMachine: string | undefined): OperatorAsk {
    const run = askRunFor(latestRun(database, ask.id), operator);
    const refs = operator ? images.refs(database, ask.id) : [];
    // Another machine must not receive an answer that holds a key, while the poster and operator still read it.
    const crossMachineKey = !operator && callerMachine !== ask.machine && ask.answer !== null && holdsKey(ask.answer);
    // The rows come from an agent's input line, so only the operator reads them.
    const shown = operator ? ask : { ...ask,
      ...(crossMachineKey ? { answer: "Answer withheld, it holds a key" } : {}),
      deliveryInputLine: undefined,
      directorDelivery: ask.directorDelivery && { ...ask.directorDelivery, deliveryInputLine: undefined } };
    const detail = askSchema.parse({ ...shown, run, answerImages: refs.length > 0 ? refs : undefined, deliveryPane: ask.deliveryPane ?? ask.target?.paneId });
    if (detail.directorDelivery?.delivery === "not-delivered" && delivery?.copiesCrew(ask.crew) !== true) {
      detail.directorDelivery.retryableDelivery = false;
    }
    return detail;
  }

  function postInboxAsk(machine: string, owner: string, paneId: string, operation: Extract<AskOperation, { action: "post" }>): string | undefined {
    if (closed) return "Operator asks unavailable";
    const database = store();
    if (database.prepare("SELECT 1 FROM asks WHERE id = ?").get(operation.id) !== undefined) return undefined;
    const crew = askSchema.shape.crew.safeParse(operation.crew);
    const ticket = askSchema.shape.ticket.safeParse(operation.ticket?.toUpperCase());
    const outcome = persistAsk(database, {
      ...operation, crew: crew.success ? crew.data : UNNAMED_CREW, ticket: ticket.data,
    }, {
      operator: false, machine, owner, link: `${OPERATOR_ASKS_PATH}/${operation.id}`, delivery, inboxPane: paneId, knowsMachine,
    }, sending);
    return "code" in outcome ? outcome.message : undefined;
  }

  /** Saves the question and what `tie` writes beside it, or neither. */
  function postDecisionAsk(machine: string, owner: string, decision: string, operation: Extract<AskOperation, { action: "post" }>,
    tie: (db: DatabaseSync) => void): string | undefined {
    if (closed) return "Operator asks unavailable";
    const database = store();
    return askTransaction(database, () => {
      // A relative link, so a host without a public web address can ask.
      const outcome = persistAsk(database, operation,
        { operator: false, machine, owner, link: `${OPERATOR_ASKS_PATH}/${operation.id}`, delivery, decision, knowsMachine }, sending);
      if ("code" in outcome) return outcome.message;
      tie(database);
      return undefined;
    });
  }

  function openStartupAsks(): StartupAsk[] {
    return closed ? [] : readStartupAsks(store());
  }

  function readStartupAskWords(): StartupAskWords[] | undefined {
    return closed ? undefined : readOpenRecords(store(), "$.startup", "$.roleFaultOwner")
      .map(({ id, title, machine, body, createdAt }) => ({ id, title, machine, body, createdAt }));
  }

  function postStartupAsk(post: StartupAskPost): string | undefined {
    return closed ? "Operator asks unavailable" : insertStartupAsk(store(), post);
  }

  function postCommandAsk(post: CommandAskPost): string | undefined {
    if (closed) return "Operator asks unavailable";
    return commandRefusal(post.command, knowsMachine) ?? insertHostAsk(store(), post, post.command === undefined ? {} : { command: post.command });
  }

  function postRoleFaultAsk({ owner, role, hostNumber, faultCase, ...post }: RoleFaultAskPost): string | undefined {
    if (closed) return "Operator asks unavailable";
    return hasAsk(store(), post.id) ? undefined : insertHostAsk(store(), { ...post, owner: undefined, crew: undefined },
      { roleFaultOwner: owner, roleFaultRole: role, roleFaultHostNumber: hostNumber, roleFaultCase: faultCase });
  }

  function postPressAsk(post: Pick<StartupAskPost, "id" | "machine" | "title" | "body">): string | undefined {
    if (closed) return "Operator asks unavailable";
    return hasAsk(store(), post.id) ? undefined : insertHostAsk(store(), { ...post, owner: undefined, crew: undefined }, { pressNotice: true });
  }

  function replaceRoleFaultAsk(post: RoleFaultAskPost): string | undefined {
    if (closed) return "Operator asks unavailable";
    return askTransaction(store(), () => {
      endFaults(store(), post.role, post.machine, post.faultCase, post.id);
      return postRoleFaultAsk(post);
    });
  }

  function openRoleFaultAsks(): RoleFaultAsk[] {
    return closed ? [] : readOpenRecords(store(), "$.roleFaultOwner").map(({ id, machine, roleFaultOwner, roleFaultRole = "host", roleFaultHostNumber }) =>
      ({ id, role: roleFaultRole, machine, owner: roleFaultOwner!, hostNumber: roleFaultHostNumber }));
  }

  function endRoleFaults(role: RoleReport["role"], machine: string, faultCase?: RoleFaultCase): void {
    if (!closed) askTransaction(store(), () => { endFaults(store(), role, machine, faultCase); });
  }

  function isRoleFaultOver(id: string): boolean {
    const row = closed ? undefined : store().prepare("SELECT record FROM asks WHERE id = ?").get(id);
    if (row === undefined) return false;
    const { status, roleFaultOver } = readAsk(row.record);
    return status === "withdrawn" || roleFaultOver === true;
  }

  function openAskIds(): string[] {
    return closed ? [] : store().prepare("SELECT id FROM asks WHERE position < 0").all().map(row => String(row.id));
  }

  function withdrawCommandAsk(id: string): void {
    if (!closed) changeCommandAsk(store(), id);
  }

  function withdrawStartupAsk(id: string): void {
    if (!closed) changeStartupAsk(store(), id, () => ({ status: "withdrawn" }));
  }

  function dismissedStartupAsks(): DismissedStartupAsk[] {
    return closed ? [] : readDismissedStartupAsks(store());
  }

  function clearDismissedStartupAsk(id: string): void {
    if (!closed) clearOperatorDismissed(store(), id);
  }

  function moveStartupAsk(id: string, occurrenceId: string): void {
    if (!closed) changeStartupAsk(store(), id, startup => ({ startup: { ...startup, occurrenceId } }));
  }

  function rewordStartupAsk(id: string, body: string): void {
    if (!closed) changeStartupAsk(store(), id, () => ({ body }));
  }

  return { kind: "handler", readImage(id) {
    if (closed) return undefined;
    try { return images.read(store(), id); }
    catch (error) {
      delivery?.onError(new Error(`Answer image unreadable (${(error as NodeJS.ErrnoException).code ?? "unknown"})`));
      return undefined;
    }
  },
    onDirectorChange: listener => { directorListeners.add(listener); return () => { directorListeners.delete(listener); }; },
    crewTakenOff: agents => {
      if (closed) throw new Error("the operator asks store is closed");
      return crewTakenOff(store(), agents, successor);
    },
    disconnect: context => { subscribers.delete(context); }, openDatabase: () => closed ? undefined : store(), openOutputs: () => closed ? undefined : outputStore(), readDirectorDesignation: () => closed ? null : readDesignation(store(), delivery?.onError), readDirectedCrews: () => closed ? [] : readDirectedCrews(), directorCrews, postInboxAsk, postDecisionAsk, openStartupAsks, readStartupAskWords, postStartupAsk, postCommandAsk, postRoleFaultAsk, openRoleFaultAsks, postPressAsk, replaceRoleFaultAsk, endRoleFaults, isRoleFaultOver, openAskIds, withdrawCommandAsk, withdrawStartupAsk, dismissedStartupAsks, clearDismissedStartupAsk, moveStartupAsk, rewordStartupAsk, close() { clearInterval(retryReceipts); closed = true; subscribers.clear(); directorListeners.clear(); lifetime.abort(); db?.close(); db = undefined; outputs?.close(); outputs = undefined; }, handle(request, context) {
    const { operation } = request;
    if (operation.action === "get-director" || operation.action === "set-director" || operation.action === "set-directed"
      || operation.action === "set-crew-repositories") return handleDirector(request.requestId, operation, context);
    if (!isAnswerOperation(operation)) return handleAsk({ ...request, operation }, context);
    const machine = context.laneNodeId;
    context.send(answerReply(request.requestId, store, operation, { operator: isLiveOperator(context), machine, owner: context.laneAskOwner, origin: originFor(context), delivery,
      current: !closed && (machine === undefined || isCurrentLane(context)) }));
  } };
}

/** What an answer does beside being saved. The typed words are kept without the chosen option that the page sends in front of them. */
function finishAnswer(db: DatabaseSync, ask: StoredAsk, access: AskAccess): void {
  if (ask.reviewReceipt === "pending") claimReviewApproval(db, ask, access.repositoryNames?.() ?? repositoryNames());
  if (ask.decision === undefined) return;
  const choice = ask.answeredOption!;
  const answer = ask.answer!;
  ask.decisionOutcome = applyPivotAnswer(db, ask.id, { choice, words: typedPart(answer, choice), at: ask.answeredAt! },
    { question: `${ask.title}\n\n${ask.body}`, answer });
}

/** Why the answer to a design decision question is not taken, checked again where it is written. */
function pivotRefusal(db: DatabaseSync, operation: StoredAskOperation, ask: StoredAsk, access: AskAccess): AskFailure | undefined {
  if (operation.action !== "answer" || ask.decision === undefined) return undefined;
  if (access.stillOperator?.() === false) return { code: "unauthorized", message: "Ask access denied" };
  if (ask.answeredOption !== DESIGN_DECISION_KEEP && access.personLive?.() === false) {
    return { code: "unauthorized", message: PERSON_CHECK_UNCHANGED };
  }
  if (holdsKey(typedPart(ask.answer!, ask.answeredOption!))) {
    return { code: "validation-failed", message: "The answer holds a key, so it is not taken. Send it without the key." };
  }
  const problem = pivotAnswerProblem(db, ask.id);
  return problem === undefined ? undefined : { code: "validation-failed", message: problem };
}

/** A round approved under another name of the repository is approved. The member's receipt keeps the name it gave. */
function claimReviewApproval(db: DatabaseSync, ask: StoredAsk, names: RepositoryNames): void {
  const scope = ask.reviewRound!;
  const claimed = db.prepare("SELECT id FROM asks WHERE (" + reviewClaimColumns + ") = (?, ?, ?) AND " + activeReviewClaim);
  const known = names.linkOf(scope.repository)?.names ?? [scope.repository];
  if (known.some(name => claimed.get(name.toLowerCase(), scope.pr, scope.round) !== undefined)) ask.reviewReceipt = "already-approved";
}

type AskAccess = { verified?: { reviewRound: NonNullable<OperatorAsk["reviewRound"]>; destinationDigest: string; reviewMachine: string; reviewOwner: string; hostCounters: boolean } | undefined; operator: boolean; signedIn?: boolean; machine: string | undefined; owner: string | undefined; link: string | null; delivery: AskDelivery | undefined; inboxPane?: string; knowsMachine: KnowsMachine; repositoryNames?: (() => RepositoryNames) | undefined; stillOperator?: () => boolean; personLive?: (() => boolean) | undefined; decision?: string };
type AskFailure = Pick<ErrorMessage, "code" | "message">;
type AskOutcome = { ask: StoredAsk; changed: boolean; attachments?: EncodedPromptAttachment[] } | AskFailure;
type StoredAskOperation = Exclude<AskOperation, { action: "list" | "list-decisions" } | AnswerOperation | DirectorOperation>;

function askRequestFailure(operation: AskOperation, { laneNodeId }: RouterHandlerContext, operator: boolean, current: () => boolean,
  startupWithdraw = false): AskFailure | undefined {
  const member = laneNodeId !== undefined;
  const operatorOnly = ["list", "list-decisions", "answer", "retry"].includes(operation.action);
  const allowed = operation.action === "get" ? operator || member : operatorOnly ? operator : member || startupWithdraw;
  return allowed && current() ? undefined : { code: "unauthorized", message: "Ask access denied" };
}

async function verifyReviewPost(operation: Extract<AskOperation, { action: "post" }>, context: RouterHandlerContext,
  store: () => DatabaseSync, review: ReviewRoundPort | undefined): Promise<AskAccess["verified"] | AskFailure> {
  if (operation.command !== undefined) return { code: "validation-failed", message: "A review round ask cannot hold a command" };
  if (operation.reviewRound === undefined) return { code: "validation-failed", message: "Review round required" };
  const { laneNodeId: nodeId, laneAskOwner: owner } = context;
  if (nodeId === undefined || owner === undefined) return { code: "unauthorized", message: "Ask access denied" };
  if (operation.reviewAnswers?.length !== 3) return { code: "validation-failed", message: "Three review answers required" };
  if (store().prepare("SELECT 1 FROM asks WHERE id = ?").get(operation.id) !== undefined) return undefined;
  const result = await reviewRoundTarget(review, { nodeId, owner }, operation.reviewRound);
  return "error" in result ? { code: "validation-failed", message: result.error } : result;
}

/** The open asks, oldest first, whose record has one of the two fields. */
function readOpenRecords(db: DatabaseSync, field: string, otherField = field): StoredAsk[] {
  return db.prepare("SELECT record FROM asks WHERE position < 0 AND coalesce(json_extract(record, ?), json_extract(record, ?)) IS NOT NULL ORDER BY position DESC").all(field, otherField)
    .map(row => readAsk(row.record));
}

// Only the sidecar creates, changes and withdraws start-up asks, so these have no caller to check.
// Oldest first, so the watcher keeps the newer of two asks for one terminal.
function readStartupAsks(db: DatabaseSync): StartupAsk[] {
  return readOpenRecords(db, "$.startup").map(ask => ({ id: ask.id, ...ask.startup!, body: ask.body, folder: ask.startupFolder }));
}

/** The newest dismissed ask per terminal; a watcher withdrawal carries no operatorDismissed mark. */
function readDismissedStartupAsks(db: DatabaseSync): DismissedStartupAsk[] {
  const seen = new Set<string>();
  const dismissed: DismissedStartupAsk[] = [];
  for (const row of db.prepare("SELECT record FROM asks WHERE position > 0 AND json_extract(record, '$.status') = 'withdrawn' " +
    "AND json_extract(record, '$.startup') IS NOT NULL AND json_extract(record, '$.operatorDismissed') = 1 ORDER BY position DESC").all()) {
    const ask = readAsk(row.record);
    const terminal = `${ask.startup!.nodeId}\0${ask.startup!.agentId}`;
    if (seen.has(terminal)) continue;
    seen.add(terminal);
    dismissed.push({ ...ask.startup!, id: ask.id, body: ask.body, folder: ask.startupFolder });
  }
  return dismissed;
}

/** A dismissal lives exactly as long as its question, so ending the question takes the mark off. */
function clearOperatorDismissed(db: DatabaseSync, id: string): void {
  askTransaction(db, () => {
    const row = db.prepare("SELECT record, position FROM asks WHERE id = ?").get(id);
    if (row === undefined) return;
    const ask = readAsk(row.record);
    if (ask.operatorDismissed !== true) return;
    saveAsk(db, { ...ask, operatorDismissed: undefined }, row.position, ask.status);
  });
}

function insertStartupAsk(db: DatabaseSync, post: StartupAskPost): string | undefined {
  return insertHostAsk(db, post, { startup: post.startup, ...(post.folder === undefined ? {} : { startupFolder: post.folder }) });
}

function changeCommandAsk(db: DatabaseSync, id: string): void {
  askTransaction(db, () => {
    const row = db.prepare("SELECT record, position FROM asks WHERE id = ?").get(id);
    if (row === undefined) return;
    const ask = readAsk(row.record);
    if (ask.startup !== undefined || ask.status !== "open") return;
    saveAsk(db, { ...ask, status: "withdrawn", updatedAt: nextAskUpdate(ask.updatedAt) }, row.position, "open");
  });
}

function endFaults(db: DatabaseSync, role: RoleReport["role"], machine: string, faultCase: RoleFaultCase | undefined, except = ""): void {
  for (const { record, position } of db.prepare("SELECT record, position FROM asks WHERE json_extract(record, '$.roleFaultRole') = ? " +
    "AND json_extract(record, '$.machine') = ? AND json_extract(record, '$.roleFaultCase') IS ? AND json_extract(record, '$.roleFaultOver') IS NULL AND id != ?")
    .all(role, machine, faultCase ?? null, except)) {
    const ask = readAsk(record);
    const change = ask.status === "open" ? { status: "withdrawn" as const, updatedAt: nextAskUpdate(ask.updatedAt) } : {};
    saveAsk(db, { ...ask, ...change, roleFaultOver: true }, position, ask.status);
  }
}

function insertHostAsk(db: DatabaseSync, { id, machine, owner, crew, title, body }: Omit<StartupAskPost, "startup">,
  subject: Pick<StoredAsk, "startup" | "startupFolder" | "command" | "roleFaultOwner" | "roleFaultRole" | "roleFaultHostNumber" | "roleFaultCase" | "pressNotice">): string | undefined {
  return askTransaction(db, () => {
    if (openCount(db) >= maxOpen) return "Too many open asks";
    const now = new Date().toISOString();
    const label = askSchema.shape.crew.safeParse(crew);
    const ask = storedAskSchema.parse({ id, machine, owner: owner ?? "sidecar", title, body, ...subject,
      postHash: createHash("sha256").update(JSON.stringify(subject.startup ?? subject.command ?? body)).digest("hex"),
      crew: label.success ? label.data : UNNAMED_CREW, options: [], status: "open", createdAt: now, updatedAt: now, answer: null });
    saveAsk(db, ask, undefined, undefined);
    return undefined;
  });
}

function changeStartupAsk(db: DatabaseSync, id: string,
  change: (startup: NonNullable<OperatorAsk["startup"]>) => Partial<StoredAsk>): void {
  askTransaction(db, () => {
    const row = db.prepare("SELECT record, position FROM asks WHERE id = ?").get(id);
    if (row === undefined) return;
    const ask = readAsk(row.record);
    if (ask.startup === undefined || ask.status !== "open") return;
    saveAsk(db, { ...ask, ...change(ask.startup), updatedAt: nextAskUpdate(ask.updatedAt) }, row.position, "open");
  });
}

function isStartupAsk(db: DatabaseSync, id: string): boolean {
  const row = db.prepare("SELECT record FROM asks WHERE id = ?").get(id);
  return row !== undefined && readAsk(row.record).startup !== undefined;
}

function hasAsk(db: DatabaseSync, id: string): boolean {
  return db.prepare("SELECT 1 FROM asks WHERE id = ?").get(id) !== undefined;
}

type FolderNote = { folderUnchecked?: true };

/** Asks a new post's machine for its command folder, so a wrong one reaches the poster and not the operator. */
function checkPostFolder(operation: AskOperation, { store, knowsMachine, checkFolder, requestId, current }: Readonly<{
  store: () => DatabaseSync; knowsMachine: KnowsMachine; checkFolder: CheckFolder | undefined; requestId: string; current: () => boolean;
}>): FolderNote | Promise<FolderNote | AskFailure> {
  if (operation.action !== "post" || operation.command === undefined || checkFolder === undefined
    || hasAsk(store(), operation.id) || commandRefusal(operation.command, knowsMachine) !== undefined) return {};
  const { id, command: { nodeId, folder } } = operation;
  return checkFolder(nodeId, folder, requestId).then((check) => {
    if (!current()) return { code: "unauthorized", message: "Ask access denied" };
    // The same post may have been stored during the wait, and it then replays whatever this check says.
    if (check === "invalid" && !hasAsk(store(), id)) return { code: "validation-failed", message: `Folder is invalid: ${folder}` };
    return check === "unchecked" ? { folderUnchecked: true } : {};
  });
}

class AskImageStorageError extends Error {
  constructor(error: unknown) {
    super(`Answer image store unavailable (${(error as NodeJS.ErrnoException | null)?.code ?? "unreadable"})`);
  }
}

function persistAsk(db: DatabaseSync, operation: StoredAskOperation, access: AskAccess, sending: ReadonlySet<string>, images?: AskImageStore, staged?: StagedImages): AskOutcome {
  return askTransaction(db, () => {
    const row = db.prepare("SELECT record, position FROM asks WHERE id = ?").get(operation.id);
    const existing = recoverQueuedAsk(row?.record, sending);
    const outcome = prepareAsk(db, existing, operation, access, sending.has(operation.id) || sending.has(deliveryKey(operation.id, true)));
    if ("code" in outcome) return outcome;
    if (existing !== undefined && existing.startup === undefined && !access.operator && access.owner !== undefined
      && existing.machine === access.machine) {
      rebindAskOwner(db, outcome.ask, access.owner);
    }
    if (!outcome.changed) return outcome;
    const refused = pivotRefusal(db, operation, outcome.ask, access);
    if (refused !== undefined) return refused;
    try {
      const attachments = operation.action === "answer" ? operation.attachments : operation.action === "retry" ? images?.load(db, operation.id) : undefined;
      if (attachments === null) return { code: "validation-failed", message: "Answer images are missing" };
      if (attachments?.length) {
        if (staged !== undefined && images?.save(db, operation.id, staged.images) !== true) return { code: "validation-failed", message: "Answer image store is full" };
        outcome.attachments = attachments;
      }
    } catch (error: unknown) {
      throw new AskImageStorageError(error);
    }
    if (operation.action === "answer") finishAnswer(db, outcome.ask, access);
    saveAsk(db, outcome.ask, row?.position, existing?.status);
    return outcome;
  });
}

function saveAsk(db: DatabaseSync, ask: StoredAsk, previous: SQLOutputValue | undefined, previousStatus: OperatorAsk["status"] | undefined): void {
  const position = ask.status !== "open" && previousStatus === "open" ? lastSettled(db) + 1 : previous ??
    Number(db.prepare("SELECT coalesce(min(position), 0) AS first FROM asks WHERE position < 0").get()?.first) - 1;
  db.prepare("INSERT INTO asks VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET position = excluded.position, record = excluded.record")
    .run(ask.id, position, JSON.stringify(ask));
}

function deliveryKey(id: string, director: boolean): string {
  return director ? `${id}:director` : id;
}

function recoverRecipient(recipient: Pick<OperatorAsk, "delivery" | "deliveryReason">, active: boolean): void {
  if (active) recipient.delivery = "sending";
  else if (recipient.delivery === "sending") {
    recipient.delivery = "not-delivered";
    recipient.deliveryReason = "Delivery interrupted";
  }
}

function recoverQueuedAsk(record: SQLOutputValue | undefined, sending: ReadonlySet<string>): StoredAsk | undefined {
  if (record === undefined) return undefined;
  const ask = readAsk(record);
  recoverRecipient(ask, sending.has(ask.id));
  if (ask.directorDelivery !== undefined) recoverRecipient(ask.directorDelivery, sending.has(deliveryKey(ask.id, true)));
  return ask;
}

function retryRecipient<TRecipient extends DirectorDelivery>(recipient: TRecipient, updatedAt: string): TRecipient | undefined {
  if (recipient.target === undefined || recipient.machine === undefined || recipient.delivery !== "not-delivered" || recipient.retryableDelivery === false) return undefined;
  return { ...recipient, updatedAt, delivery: "sending", deliveryReason: undefined, deliveryCheckedAt: undefined, retryableDelivery: undefined, deliveryInputLine: undefined };
}

function prepareRetry(ask: StoredAsk, updatedAt: string, sending: boolean, delivery?: AskDelivery): AskOutcome {
  if (sending || ask.status !== "answered") return { code: "validation-failed", message: "Answer cannot be retried" };
  const posting = retryRecipient(ask, updatedAt);
  const saved = ask.directorDelivery;
  const directorTime = saved === undefined ? updatedAt : nextAskUpdate(saved.updatedAt);
  const planned = saved?.pendingDesignation === undefined || saved.delivery !== "not-delivered" ? undefined
    : delivery?.plan({ ...ask, updatedAt: directorTime }, saved.pendingDesignation).directorDelivery;
  const director = delivery?.copiesCrew(ask.crew) !== true || saved === undefined ? undefined
    : planned?.delivery === "sending" ? planned : retryRecipient(saved, directorTime);
  if (posting === undefined && director === undefined) {
    return { code: "validation-failed", message: "Answer cannot be retried" };
  }
  return { ask: { ...(posting ?? ask), directorDelivery: director ?? ask.directorDelivery }, changed: true };
}

function nextAskUpdate(updatedAt: string): string {
  return new Date(Math.max(Date.now(), Date.parse(updatedAt) + 1)).toISOString();
}

function prepareAsk(db: DatabaseSync, existing: StoredAsk | undefined, operation: StoredAskOperation, access: AskAccess, sending: boolean): AskOutcome {
  // Any paired machine may read any ask, while changes stay with the posting machine or the operator.
  const machineRead = operation.action === "get" && access.machine !== undefined && access.owner !== undefined;
  if (existing !== undefined && !access.operator && !machineRead && (existing.machine !== access.machine || access.owner === undefined)) {
    return { code: "unauthorized", message: "Ask access denied" };
  }
  // Dismissing closes the card without answering; the signed-in operator is the only client allowed to.
  if (existing?.startup !== undefined && operation.action !== "get"
    && !(operation.action === "withdraw" && access.operator && access.signedIn === true)) {
    return { code: "validation-failed", message: "Answer in the agent's terminal" };
  }
  if (existing?.pressNotice === true && operation.action !== "get" && access.signedIn !== true) {
    return { code: "unauthorized", message: "Only the signed-in operator can close this" };
  }
  if (operation.action === "post") return postAsk(db, operation, access, existing);
  if (existing === undefined) return { code: "not-found", message: "Ask not found" };
  if (operation.action === "get") return { ask: existing, changed: false };
  const ask = { ...existing };
  const updatedAt = nextAskUpdate(ask.updatedAt);
  if (operation.action === "retry") return prepareRetry(ask, updatedAt, sending, access.delivery);
  const reason = changeAsk(ask, operation, updatedAt);
  if (reason !== undefined) return { code: "validation-failed", message: reason };
  if (operation.action === "withdraw" && ask.startup !== undefined) ask.operatorDismissed = true;
  if (operation.action === "answer" && ask.reviewRound !== undefined && operation.option === APPROVE_REVIEW_ROUND
    && ask.options.includes(APPROVE_REVIEW_ROUND)) {
    ask.reviewReceipt = "pending";
    ask.reviewWriteStarted = false;
    ask.reviewAnsweredAt = Date.parse(updatedAt);
  }
  if (operation.action === "answer") Object.assign(ask, access.delivery?.plan(ask, readDesignation(db, access.delivery.onError))
    ?? { delivery: "not-delivered", deliveryReason: ask.target === undefined ? "No posting agent" : "Answer delivery unavailable", retryableDelivery: false });
  return { ask, changed: true };
}

const repositoryField = (githubRepo: string | undefined) => githubRepo === undefined ? {} : { githubRepo };

function commandRefusal(command: OperatorAsk["command"], knowsMachine: KnowsMachine): string | undefined {
  if (command === undefined) return undefined;
  const { nodeId, folder, text } = command;
  if (!knowsMachine(nodeId)) return "Command machine is not known";
  // The named machine may run either OS, whatever the host runs.
  if (!posix.isAbsolute(folder) && !/^(?:[A-Za-z]:[\\/]|\\\\)/u.test(folder)) return "Command folder must be an absolute path";
  // UTF-16 units, as the connector counts them.
  return text.length > TERMINAL_RUN_COMMAND_CHARACTERS ? `Command must be at most ${TERMINAL_RUN_COMMAND_CHARACTERS.toLocaleString("en-US")} characters` : undefined;
}

// The pane is not part of the question: a repeat may not get it confirmed, and the stored one stays.
function askPostHash({ crew, title, body, options, ticket, reviewRound, reviewAnswers, command }: Extract<AskOperation, { action: "post" }>, pane?: string): string {
  // The ticket is a named object, so it never hashes like a pane string; an untagged post keeps its old hash.
  return createHash("sha256").update(JSON.stringify([crew, title, body, options, ...(pane === undefined ? [] : [pane]),
    ...(reviewRound === undefined ? [] : [reviewRound, reviewAnswers]), ...(ticket === undefined ? [] : [{ ticket }]),
    ...(command === undefined ? [] : [{ command: [command.nodeId, command.folder, command.text] }])])).digest("hex");
}

// A saved record that cannot be read back would fail every later read of the asks.
function withDecision(ask: StoredAsk, decision: StoredAsk["decision"]): AskOutcome {
  if (decision === undefined) return { ask, changed: true };
  const tied = { ...ask, decision };
  return storedAskSchema.safeParse(tied).success ? { ask: tied, changed: true } : { code: "validation-failed", message: "The question is too long" };
}

function reviewFields(verified: AskAccess["verified"], reviewAnswers: Extract<AskOperation, { action: "post" }>["reviewAnswers"],
  machine: string, owner: string): Partial<StoredAsk> {
  if (verified === undefined) return {};
  return {
    reviewRound: verified.reviewRound, reviewAnswers, reviewDestination: verified.destinationDigest,
    ...(verified.hostCounters ? { reviewHostCounters: true } : {}),
    ...(verified.reviewMachine === machine ? {} : { reviewMachine: verified.reviewMachine }),
    ...(verified.reviewOwner === owner ? {} : { reviewOwner: verified.reviewOwner }),
  };
}

function postAsk(db: DatabaseSync, operation: Extract<AskOperation, { action: "post" }>,
  { machine, owner, link, delivery, verified, inboxPane, knowsMachine, decision }: AskAccess, existing: StoredAsk | undefined): AskOutcome {
  const { id, crew, title, body, options, pane, ticket, reviewAnswers, command } = operation;
  if (machine === undefined || owner === undefined) return { code: "unauthorized", message: "Ask access denied" };
  if (link === null) return { code: "not-implemented", message: "Ask link unavailable" };
  const postHash = askPostHash(operation);
  // An ask stored by an earlier release has its pane in the hash.
  if (existing !== undefined) return [postHash, askPostHash(operation, pane)].includes(existing.postHash) ? { ask: existing, changed: false }
    : { code: "validation-failed", message: "Ask ID already used" };
  const refusal = commandRefusal(command, knowsMachine);
  if (refusal !== undefined) return { code: "validation-failed", message: refusal };
  if (openCount(db) >= maxOpen) return { code: "validation-failed", message: "Too many open asks" };
  const requestedPane = pane ?? inboxPane;
  const resolved = requestedPane === undefined ? undefined : delivery?.resolve(machine, requestedPane);
  if (pane !== undefined && resolved === "starting") return { code: "not-found", message: "Agent not started yet. Post again once it starts." };
  const bound = resolved === "starting" ? undefined : resolved;
  const target = bound?.target;
  if (pane !== undefined && target === undefined) return { code: "not-found", message: "Posting pane unavailable" };
  const choices = verified === undefined ? options : [...new Set([APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND, ...options])];
  if (!askSchema.shape.options.safeParse(choices).success) return { code: "validation-failed", message: "Too many review options" };
  const now = new Date().toISOString();
  const ask: StoredAsk = { id, machine, owner, postHash, crew, title, body, options: choices, ...(ticket === undefined ? {} : { ticket }),
    ...(command === undefined ? {} : { command }),
    // A pane-less post came through the inbox: its pane is the director's, and the text is the sender's.
    ...repositoryField(pane === undefined ? undefined : bound?.githubRepo),
    ...reviewFields(verified, reviewAnswers, machine, owner),
    status: "open", createdAt: now, updatedAt: now, answer: null, target,
    deliveryPane: target?.paneId, deliveryAgent: target?.name };
  return withDecision(ask, decision);
}
