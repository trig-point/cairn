import { stopText } from "./tracked-work-judge-start.ts";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { READINESS_STARTS_MAX_ROWS, type ReadinessStart, type ReadinessStarts } from "@cairn/contract/tracked-work-page";
import type { Lift, StartReason } from "@cairn/contract/lifted-stops";
import type { SessionTicketStore } from "./session-ticket-store.ts";
import type { Judgment, StartToJudge } from "./tracked-work-judge-start.ts";
import type { EarlierStart, Worked } from "./start-earlier-work.ts";
import type { AttemptProof } from "./spawn/reservations.ts";
import { writeTransaction } from "./tracked-work-store.ts";

export const READINESS_START_LIMITS = Object.freeze({ rows: 1_000, lookups: 100, busyMs: 50 });

export type StartVia = "web" | "command" | "host" | "service" | "setup" | "unknown";
export type StartOutcomeName = "started" | "not-sent" | "failed" | "unconfirmed";
export type StartFacts = Readonly<{
  /** Undefined for a start that no ID of the host's own names; the store then makes one. */
  startId: string | undefined;
  requestId: string | undefined;
  attemptId: string | undefined;
  via: StartVia;
  requesterNode: string | undefined;
  requesterName: string | undefined;
  nodeId: string;
  agentName: string;
  agentKind: string;
  resumeSessionId: string | undefined;
  ticket: string | undefined;
}>;
type ResumeTicket = Readonly<{ kind: "ticket"; key: string; from: "session" | "attempt" }>
  | Readonly<{ kind: "none" }> | Readonly<{ kind: "not-read"; cause: "session-history" | "attempts" | "conversation-unseen"; error?: unknown }>;
export type ResumeTicketLookup = (sessionId: string, beforeMs: number) => ResumeTicket;
type RefusedStartCause = "ticket-waits";
export type StartJudgmentAnswer = Readonly<{ ticket: string; judgment: Judgment }>;
export type RecordedStart = Readonly<{
  ended(outcome: StartOutcomeName): void;
  refused(cause: RefusedStartCause, reasons?: readonly StartReason[], ticket?: Extract<ResumeTicket, { kind: "ticket" }>): void;
  /** Resolves with this acceptance's judgment, or undefined when no answer can come. Undefined when not waiting. */
  waitForJudgment?: ((cancel: AbortSignal) => Promise<StartJudgmentAnswer | undefined>) | undefined;
}>;

type UnreadCause = "not-judged-yet" | "session-history" | "attempts" | "conversation-unseen" | "queue-full" | "host-stopped";
type WaitingTicket = Readonly<{ ticket: string; holding: readonly StartReason[]; unread: boolean; outcome: StartOutcomeName | null; refused: boolean; workBegan: boolean }>;
function waitingOf(row: Record<string, SQLOutputValue>): WaitingTicket {
  const holding = (JSON.parse(String(row.reasons)) as Readonly<Record<string, string>>[])
    .filter(({ kind }) => kind !== "finished").map((reason) => ({ ...reason, ...(reason.decisionId === undefined ? {} : { kind: "design-decision", words: reason.decisionWords ?? reason.words }), holds: true }) as unknown as StartReason & Readonly<{ liftId?: string }>);
  return {
    ticket: String(row.ticket),
    outcome: row.outcome as WaitingTicket["outcome"],
    holding,
    unread: (JSON.parse(String(row.unread_causes)) as unknown[]).length > 0,
    refused: row.refused === 1,
    workBegan: row.would_refuse === 0,
  };
}
type Judged = Readonly<{ ticket: string | null; from: "named" | "session" | "attempt" | null; answer: "no-ticket" | "not-read"; cause: UnreadCause | null }>;
type JudgmentWaiter = {
  readonly ref: Ref; readonly attemptId: string | undefined; ticket: string | undefined;
  written: boolean; settled: boolean;
  readonly promise: Promise<StartJudgmentAnswer | undefined>; readonly resolve: (answer: StartJudgmentAnswer | undefined) => void;
};
/** The row a queued start is written to, which is known only once it has been written. */
type Ref = { id: string; dropped?: true; wait?: JudgmentWaiter | undefined };
type Job = Readonly<{ kind: "begin"; ref: Ref; facts: StartFacts; atMs: number }> & { judged: Judged | undefined }
  | Readonly<{ kind: "end"; ref: Ref; outcome: StartOutcomeName; atMs: number }>
  | Readonly<{ kind: "refuse"; ref: Ref; attemptId: string; cause: RefusedStartCause; reasons?: readonly StartReason[] | undefined; ticket?: Extract<ResumeTicket, { kind: "ticket" }> | undefined; atMs: number }>
  | Readonly<{ kind: "settle"; attemptId: string; outcome: AttemptProof; atMs: number }>
  | { kind: "judged"; start: Pick<StartToJudge, "startId" | "attemptId">; judgment: Judgment };

export type StartFilter = Readonly<{ startId?: string | undefined; ticket?: string | undefined; wouldRefuse?: true | undefined }>;
export type StartsRead = Omit<ReadinessStarts, "readAt" | "leftOut"> & Readonly<{ matching: number }>;
const WHERE = `WHERE (?1 IS NULL OR start_id = ?1 OR request_id = ?1) AND (?2 IS NULL OR ticket = ?2) AND (?3 = 0 OR would_refuse = 1)`;

const SCHEMA_VERSION = 1;
// The next step of the readiness ledger writes its answers here: a changed table would send the file back on an undo.
const SCHEMA = `CREATE TABLE readiness_starts (
  start_id TEXT PRIMARY KEY NOT NULL, request_id TEXT, attempt_id TEXT, started_ms INTEGER NOT NULL, ended_ms INTEGER,
  via TEXT NOT NULL, requester_node TEXT, requester_name TEXT, node_id TEXT NOT NULL, agent_name TEXT NOT NULL,
  agent_kind TEXT NOT NULL, resumed INTEGER NOT NULL, ticket TEXT, ticket_from TEXT,
  outcome TEXT CHECK (outcome IN ('started', 'not-sent', 'failed', 'unconfirmed')),
  answer TEXT, would_refuse INTEGER, reasons TEXT NOT NULL DEFAULT '[]', unread_causes TEXT NOT NULL DEFAULT '[]', facts_at_ms INTEGER,
  CHECK (
    (answer IS NULL AND would_refuse IS NULL)
    OR (answer IS 'no-ticket' AND would_refuse IS 0)
    OR (answer IS 'clear' AND would_refuse IS 0)
    OR (answer IS 'waits' AND would_refuse IS 0)
    OR (answer IS 'waits' AND would_refuse IS 1)
    OR (answer IS 'not-read' AND would_refuse IS 0)
    OR (answer IS 'not-read' AND would_refuse IS NULL))
) STRICT;
CREATE INDEX readiness_starts_time ON readiness_starts (started_ms);
CREATE INDEX readiness_starts_attempt ON readiness_starts (attempt_id);
CREATE TABLE host_runs (started_ms INTEGER PRIMARY KEY NOT NULL, lost INTEGER NOT NULL) STRICT;
PRAGMA user_version = ${SCHEMA_VERSION};`;

// Created with IF NOT EXISTS on every open while user_version stays 1 so an update undo still reads the file.
const REFUSED_STARTS_SCHEMA = `CREATE TABLE IF NOT EXISTS refused_starts (start_id TEXT NOT NULL, attempt_id TEXT NOT NULL, refused_ms INTEGER NOT NULL, cause TEXT NOT NULL, PRIMARY KEY (start_id, attempt_id)) STRICT;`;

// A retry after "not sent" goes on in its row and keeps its time; an ID that comes back for another agent does not.
const BEGIN = `INSERT INTO readiness_starts (start_id, request_id, attempt_id, started_ms, via, requester_node, requester_name,
    node_id, agent_name, agent_kind, resumed, ticket, ticket_from, answer, would_refuse, unread_causes)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(start_id) DO UPDATE SET request_id = excluded.request_id, attempt_id = excluded.attempt_id, via = excluded.via,
    requester_node = excluded.requester_node, requester_name = excluded.requester_name, resumed = excluded.resumed,
    ticket = excluded.ticket, ticket_from = excluded.ticket_from, answer = excluded.answer, would_refuse = excluded.would_refuse,
    unread_causes = excluded.unread_causes, reasons = '[]', facts_at_ms = NULL, outcome = NULL, ended_ms = NULL
  WHERE outcome = 'not-sent' AND node_id = excluded.node_id AND agent_name = excluded.agent_name AND agent_kind = excluded.agent_kind`;

/**
 * The session's newest ticket the host saw, else its newest attempt's. Attempts stand in only for a history that was read.
 * "No ticket" needs something that says so: silence, or a conversation the host never saw, reads not read.
 */
export function resumeTicketLookup(sessions: Pick<SessionTicketStore, "forSession">,
  attempts: Readonly<{ newestTicketOfSession(sessionId: string, beforeMs: number): string | null | undefined }> | undefined): ResumeTicketLookup {
  return (sessionId, beforeMs) => {
    const history = sessions.forSession(sessionId);
    if (history.kind !== "read") return { kind: "not-read", cause: "session-history" };
    const seen = history.rows.filter(({ firstSeenMs }) => firstSeenMs < beforeMs);
    for (const { reading } of seen.toReversed()) {
      if (reading.kind === "ticket") return { kind: "ticket", key: reading.key, from: "session" };
    }
    try {
      const key = attempts?.newestTicketOfSession(sessionId, beforeMs);
      // An attempt that knows the conversation but saved no word on its ticket overrules the history's "none".
      if (key === "silent") return { kind: "not-read", cause: "conversation-unseen" };
      if (typeof key === "string") return { kind: "ticket", key, from: "attempt" };
      if (key === null || seen.some(({ reading }) => reading.kind === "none")) return { kind: "none" };
      return { kind: "not-read", cause: seen.length === 0 ? "conversation-unseen" : "session-history" };
    } catch (error: unknown) {
      return { kind: "not-read", cause: "attempts", error };
    }
  };
}

const unread = (cause: UnreadCause): Judged => ({ ticket: null, from: null, answer: "not-read", cause });
const withTicket = (ticket: string, from: NonNullable<Judged["from"]>): Judged => ({ ticket, from, answer: "not-read", cause: "not-judged-yet" });
const NO_TICKET: Judged = { ticket: null, from: null, answer: "no-ticket", cause: null };

// The one rule for an outcome: open < unconfirmed < not-sent or failed < started, and a word replaces only a weaker one.
const rank = (word: string) => `CASE coalesce(${word}, '') WHEN '' THEN 0 WHEN 'unconfirmed' THEN 1 WHEN 'started' THEN 3 ELSE 2 END`;
const outcomeOf = (rows: string) => `UPDATE readiness_starts SET outcome = ?1, ended_ms = ?2 WHERE ${rows} AND ${rank("?1")} > ${rank("outcome")}`;
const OUTCOME_OF_START = outcomeOf("start_id = ?3");
const OUTCOME_OF_ATTEMPT = outcomeOf("attempt_id = ?3");
const OUTCOME_LEFT_OPEN = outcomeOf("outcome IS NULL AND started_ms < ?3");

type StoreOptions = Readonly<{
  path: string;
  lookup: ResumeTicketLookup;
  /** What the attempts prove, asked once for the rows a host before this one left unconfirmed. */
  proofs?: (() => ReadonlyMap<string, AttemptProof>) | undefined;
  now?: () => number;
  afterOpen?: (start: () => void) => void;
  schedule?: (drain: () => void) => void;
  limits?: typeof READINESS_START_LIMITS;
  onDiagnostic?: ((message: string, error: unknown) => void) | undefined;
}>;

/**
 * Records every agent start. A start only puts a job in memory here, so writing the file never holds it up when the
 * start switch is off; with the switch on, a start can wait for its judgment up to the start-stop limit, and a file
 * that cannot be opened or written releases the wait and is tried again later.
 */
export class ReadinessStartStore {
  readonly #options: StoreOptions;
  readonly #now: () => number;
  readonly #limits: typeof READINESS_START_LIMITS;
  readonly #hostStartedMs: number;
  readonly #jobs: Job[] = [];
  readonly #open = new Set<Ref>();
  readonly #waiters = new Set<JudgmentWaiter>();
  readonly #reported = new Set<string>();
  #database: DatabaseSync | undefined;
  #judge: ((start: StartToJudge) => void) | undefined;
  /** Written before the judge was there; the host starts taking starts before tracked work is up. */
  readonly #unjudged: StartToJudge[] = [];
  #scheduled = false;
  #held = false;
  #closed = false;
  #lost = 0;

  public constructor(options: StoreOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#limits = options.limits ?? READINESS_START_LIMITS;
    this.#hostStartedMs = this.#now();
    if (options.afterOpen === undefined) { this.#schedule(); return; }
    this.#held = true;
    this.#openDatabase();
    options.afterOpen(() => {
      this.#database?.close();
      this.#database = undefined;
      this.#held = false;
      this.#schedule();
    });
  }

  /** Hears of each written start with a ticket, once. Rows of an earlier host are never judged. */
  public judgeWith(judge: (start: StartToJudge) => void): void {
    this.#judge = judge;
    for (const start of this.#unjudged.splice(0)) judge(start);
  }

  public judged(start: Pick<StartToJudge, "startId" | "attemptId">, judgment: Judgment): void {
    if (this.#closed || this.#jobs.filter(job => job.kind === "judged").length >= this.#limits.rows) {
      this.#settleWaitFor(start, undefined);
      return;
    }
    this.#jobs.push({ kind: "judged", start, judgment });
    this.#schedule();
  }

  /** Earlier work on these tickets. Rows started by this host that end at or after `beforeMs` read "no" (reservations' live time
   * still says "yes" when up sooner); earlier-run and unconfirmed rows stay "unread". */
  public workedOn({ startId, keys, beforeMs }: EarlierStart): Worked {
    const database = this.#closed ? undefined : this.#openDatabase();
    if (database === undefined) return "unread";
    const rows = database.prepare(`SELECT outcome, started_ms, ended_ms FROM readiness_starts
      WHERE ticket IN (SELECT value FROM json_each(?)) AND started_ms < ? AND start_id <> ?`).all(JSON.stringify(keys), beforeMs, startId);
    if (rows.some(({ outcome, ended_ms: ended }) => outcome === "started" && ended !== null && Number(ended) < beforeMs)) return "yes";
    return rows.some(({ outcome, started_ms: started, ended_ms: ended }) =>
      outcome === "unconfirmed" || outcome === "started" && (ended === null || Number(started) < this.#hostStartedMs)) ? "unread" : "no";
  }

  public accepted(facts: StartFacts, waitForJudgment = false): RecordedStart {
    const ref: Ref = { id: facts.startId ?? randomUUID() };
    const { waiting, lookups } = this.#pendingCounts();
    let waiter: JudgmentWaiter | undefined;
    if (this.#closed || waiting >= this.#limits.rows) {
      this.#lost += 1;
      ref.dropped = true;
    } else {
      const judged = this.#initialJudgment(facts, lookups);
      if (waitForJudgment) waiter = this.#createWaiter(ref, facts, judged);
      this.#open.add(ref);
      this.#jobs.push({ kind: "begin", ref, facts, atMs: this.#now(), judged });
      this.#schedule();
    }
    const closeRef = (job: Job) => {
      if (ref.dropped === true || !this.#open.delete(ref)) return;
      if (ref.wait !== undefined) this.#settleWait(ref.wait, undefined);
      this.#jobs.push(job);
      this.#schedule();
    };
    const awaitJudgment = !waitForJudgment ? undefined : (cancel: AbortSignal) => this.#awaitWaiter(waiter, cancel);
    return {
      ended: (outcome) => closeRef({ kind: "end", ref, outcome, atMs: this.#now() }),
      refused: (cause, reasons, ticket) => closeRef({ kind: "refuse", ref, attemptId: facts.attemptId ?? "", cause, reasons, ticket, atMs: this.#now() }),
      ...(awaitJudgment === undefined ? {} : { waitForJudgment: awaitJudgment }),
    };
  }

  #pendingCounts(): Readonly<{ waiting: number; lookups: number }> {
    let waiting = 0;
    let lookups = 0;
    for (const job of this.#jobs) {
      if (job.kind !== "begin") continue;
      waiting += 1;
      if (job.judged === undefined) lookups += 1;
    }
    return { waiting, lookups };
  }

  #initialJudgment(facts: StartFacts, lookups: number): Judged | undefined {
    if (facts.ticket !== undefined) return withTicket(facts.ticket, "named");
    if (facts.resumeSessionId === undefined) return NO_TICKET;
    return lookups >= this.#limits.lookups ? unread("queue-full") : undefined;
  }

  #createWaiter(ref: Ref, facts: StartFacts, judged: Judged | undefined): JudgmentWaiter | undefined {
    if (this.#judge === undefined || (judged !== undefined && judged.ticket === null)) return undefined;
    const deferred = Promise.withResolvers<StartJudgmentAnswer | undefined>();
    const waiter: JudgmentWaiter = { ref, attemptId: facts.attemptId, ticket: judged?.ticket ?? undefined, written: false, settled: false, promise: deferred.promise, resolve: deferred.resolve };
    ref.wait = waiter;
    this.#waiters.add(waiter);
    return waiter;
  }

  #awaitWaiter(waiter: JudgmentWaiter | undefined, cancel: AbortSignal): Promise<StartJudgmentAnswer | undefined> {
    if (waiter === undefined) return Promise.resolve(undefined);
    if (waiter.settled) return waiter.promise;
    if (cancel.aborted) { this.#settleWait(waiter, undefined); return waiter.promise; }
    const onAbort = () => { this.#settleWait(waiter, undefined); };
    cancel.addEventListener("abort", onAbort, { once: true });
    return waiter.promise.finally(() => { cancel.removeEventListener("abort", onAbort); });
  }

  /** A later proof about one attempt. */
  public settled(attemptId: string, outcome: AttemptProof): void {
    // Over the cap a proof simply goes: its row stays unconfirmed.
    if (this.#closed || this.#jobs.filter(job => job.kind === "settle").length >= this.#limits.rows) return;
    this.#jobs.push({ kind: "settle", attemptId, outcome, atMs: this.#now() });
    this.#schedule();
  }

  /** For each ticket whose newest judged start since `sinceMs` waits, returns the holds, their lifts and whether a source was unread. */
  public waitingTickets(sinceMs: number): Readonly<{ state: "read" | "not-read"; rows: readonly WaitingTicket[] }> {
    const rows = this.#query((database) => database.prepare(`WITH judged AS (
        SELECT rowid, start_id, attempt_id, started_ms, ticket, answer, would_refuse, reasons, unread_causes,
          ROW_NUMBER() OVER (PARTITION BY ticket ORDER BY started_ms DESC, rowid DESC) AS judged_rank
        FROM readiness_starts
        WHERE ticket IS NOT NULL AND answer IN ('clear', 'waits') AND started_ms >= ?1
      ), latest_any AS (
        SELECT ticket, start_id, attempt_id, outcome,
          ROW_NUMBER() OVER (PARTITION BY ticket ORDER BY started_ms DESC, rowid DESC) AS any_rank
        FROM readiness_starts
        WHERE ticket IS NOT NULL AND started_ms >= ?1
      )
      SELECT j.ticket, j.answer, j.would_refuse, a.outcome, j.reasons, j.unread_causes,
        (j.start_id = a.start_id
          AND coalesce(j.attempt_id, '') = coalesce(a.attempt_id, '')
          AND EXISTS(SELECT 1 FROM refused_starts r WHERE r.start_id = j.start_id AND r.attempt_id = coalesce(j.attempt_id, ''))) AS refused
      FROM judged j
      JOIN latest_any a ON a.ticket = j.ticket AND a.any_rank = 1
      WHERE j.judged_rank = 1 AND j.answer = 'waits'
      ORDER BY j.started_ms DESC, j.rowid DESC`).all(sinceMs).map(waitingOf));
    return rows === undefined ? { state: "not-read", rows: [] } : { state: "read", rows };
  }

  /** True when an agent started with the lift, null when one may run or its judgment is missing. Undefined when the store is unread. */
  public liftsStarted(lifts: readonly Lift[]): ReadonlyMap<string, true | null> | undefined {
    return this.#query((database) => {
      const started = new Map(database.prepare(`SELECT reason.value ->> 'liftId' AS lift, max(outcome IS 'started') AS started
        FROM readiness_starts, json_each(reasons) AS reason
        WHERE (outcome IS NULL OR outcome IN ('started', 'unconfirmed')) AND lift IS NOT NULL GROUP BY lift`).all()
        .map(({ lift, started }) => [String(lift), started === 1 ? true : null] as const));
      const unknown = new Map(database.prepare(`SELECT ticket, max(started_ms) AS newest FROM readiness_starts
        WHERE ticket IS NOT NULL AND (outcome IS NULL OR outcome IN ('started', 'unconfirmed'))
          AND answer IS NOT 'clear' AND answer IS NOT 'waits' GROUP BY ticket`).all().map(({ ticket, newest }) => [String(ticket), Number(newest)]));
      for (const lift of lifts) {
        if (lift.subject.kind !== "start" || lift.ticket === undefined) continue;
        const newest = unknown.get(lift.ticket);
        if (newest !== undefined && newest >= Date.parse(lift.at) && !started.has(lift.id)) started.set(lift.id, null);
      }
      return started;
    });
  }

  #query<Result>(read: (database: DatabaseSync) => Result): Result | undefined {
    this.drain();
    const database = this.#closed ? undefined : this.#openDatabase();
    if (database === undefined) return undefined;
    try {
      return read(database);
    } catch (error: unknown) {
      this.#report("read", error);
      return undefined;
    }
  }

  /** Newest first, filtered before anything is cut. What still waits is written first. */
  public read({ startId, ticket, wouldRefuse }: StartFilter): StartsRead {
    this.drain();
    const unread: StartsRead = { state: "not-read", rows: [], matching: 0, lost: this.#lost, waiting: this.#jobs.length, recordingSince: [] };
    const database = this.#closed ? undefined : this.#openDatabase();
    if (database === undefined) return unread;
    try {
      const filter = [startId ?? null, ticket ?? null, wouldRefuse === true ? 1 : 0] as const;
      const runs = database.prepare("SELECT * FROM host_runs ORDER BY started_ms DESC").all();
      return {
        state: "read",
        rows: database.prepare(`SELECT * FROM readiness_starts ${WHERE} ORDER BY started_ms DESC, rowid DESC LIMIT ${READINESS_STARTS_MAX_ROWS}`)
          .all(...filter).map(startOf),
        matching: Number(database.prepare(`SELECT COUNT(*) AS n FROM readiness_starts ${WHERE}`).get(...filter)!.n),
        lost: runs.reduce((sum, run) => sum + Number(run.lost), this.#lost),
        waiting: this.#jobs.length,
        recordingSince: runs.slice(0, 10).map(run => isoOf(Number(run.started_ms))),
      };
    } catch (error: unknown) {
      this.#report("read", error);
      return unread;
    }
  }

  public close(): void {
    if (this.#closed) return;
    for (const job of this.#jobs) if (job.kind === "begin") job.judged ??= unread("host-stopped");
    for (const ref of this.#open) this.#jobs.push({ kind: "end", ref, outcome: "unconfirmed", atMs: this.#now() });
    this.#open.clear();
    this.drain();
    for (const waiter of [...this.#waiters]) this.#settleWait(waiter, undefined);
    this.#closed = true;
    this.#database?.close();
    this.#database = undefined;
  }

  /** Writes what waits. The host also calls this on a timer, so a locked file is not left until the next start. */
  public drain(): void {
    if (this.#closed || this.#held) return;
    // Lookups first: they read other stores, which must not happen inside this file's write lock.
    for (const job of this.#jobs) {
      if (job.kind !== "begin") continue;
      job.judged ??= this.#judgeResume(job.facts.resumeSessionId!, job.atMs);
      if (job.judged.ticket === null && job.ref.wait !== undefined) this.#settleWait(job.ref.wait, undefined);
    }
    const database = this.#openDatabase();
    if (database === undefined) { this.#releasePendingWaits(); return; }
    const ids = new Map<Ref, string>();
    const written: { start: StartToJudge; ref: Ref }[] = [];
    const judgedWritten: { start: Pick<StartToJudge, "startId" | "attemptId">; judgment: Judgment }[] = [];
    try {
      const busy = writeTransaction(database, () => {
        for (const job of this.#jobs) {
          this.#write(database, job, ids);
          if (job.kind === "judged") judgedWritten.push({ start: job.start, judgment: job.judgment });
          if (job.kind !== "begin" || job.judged!.ticket === null) continue;
          written.push({ ref: job.ref, start: { startId: ids.get(job.ref) ?? job.ref.id, attemptId: job.facts.attemptId,
            ticket: job.judged!.ticket, acceptedMs: job.atMs, resumeSessionId: job.facts.resumeSessionId } });
        }
        if (this.#lost > 0) database.prepare("UPDATE host_runs SET lost = lost + ? WHERE started_ms = ?").run(this.#lost, this.#hostStartedMs);
      });
      if (busy !== undefined) throw new Error("the file is locked");
    } catch (error: unknown) { this.#releasePendingWaits(); this.#report("written", error); return; }
    this.#afterDrain(ids, written, judgedWritten);
  }

  #afterDrain(ids: ReadonlyMap<Ref, string>, written: readonly { start: StartToJudge; ref: Ref }[],
    judgedWritten: readonly { start: Pick<StartToJudge, "startId" | "attemptId">; judgment: Judgment }[]): void {
    for (const [ref, id] of ids) ref.id = id;
    this.#jobs.length = 0;
    this.#lost = 0;
    this.#reported.delete("written");
    for (const { start, ref } of written) if (ref.wait !== undefined) { ref.wait.written = true; ref.wait.ticket = start.ticket; }
    for (const { start, judgment } of judgedWritten) this.#settleWaitFor(start, judgment);
    for (const { start, ref } of written) {
      if (this.#judge !== undefined) this.#judge(start);
      else {
        if (ref.wait !== undefined) this.#settleWait(ref.wait, undefined);
        if (this.#unjudged.length < this.#limits.rows) this.#unjudged.push(start);
      }
    }
  }

  #settleWait(waiter: JudgmentWaiter, answer: StartJudgmentAnswer | undefined): void {
    if (waiter.settled) return;
    waiter.settled = true;
    this.#waiters.delete(waiter);
    waiter.resolve(answer);
  }

  #settleWaitFor(start: Pick<StartToJudge, "startId" | "attemptId">, judgment: Judgment | undefined): void {
    for (const waiter of [...this.#waiters]) {
      if (!waiter.written || waiter.ref.id !== start.startId || waiter.attemptId !== start.attemptId) continue;
      this.#settleWait(waiter, judgment === undefined || waiter.ticket === undefined ? undefined : { ticket: waiter.ticket, judgment });
    }
  }

  #releasePendingWaits(): void {
    for (const job of this.#jobs) {
      if (job.kind === "begin" && job.ref.wait !== undefined) this.#settleWait(job.ref.wait, undefined);
      if (job.kind === "judged") this.#settleWaitFor(job.start, undefined);
    }
  }

  #write(database: DatabaseSync, job: Job, ids: Map<Ref, string>): void {
    if (job.kind === "judged") {
      const { answer, wouldRefuse, reasons, unread, factsAt } = job.judgment;
      // The attempt too: a retry that went on in the row is judged for itself.
      database.prepare(`UPDATE readiness_starts SET answer = ?, would_refuse = ?, reasons = ?, unread_causes = ?, facts_at_ms = ?
        WHERE start_id = ? AND attempt_id IS ? AND NOT EXISTS (SELECT 1 FROM json_each(readiness_starts.reasons) WHERE json_extract(value, '$.decisionId') IS NOT NULL)`).run(answer, wouldRefuse === null ? null : wouldRefuse ? 1 : 0, JSON.stringify(reasons),
        JSON.stringify(unread), factsAt, job.start.startId, job.start.attemptId ?? null);
      return;
    }
    if (job.kind === "settle") {
      database.prepare(OUTCOME_OF_ATTEMPT).run(job.outcome, job.atMs, job.attemptId);
      return;
    }
    if (job.kind === "refuse") {
      const startId = ids.get(job.ref) ?? job.ref.id;
      database.prepare(OUTCOME_OF_START).run("not-sent", job.atMs, startId);
      if (job.reasons !== undefined) {
        const compatible = job.reasons.map(reason => stringFields(reason.kind !== "design-decision" ? reason
          : { ...reason, kind: "wait", where: "description", decisionWords: reason.words, words: stopText(reason) }));
        database.prepare("UPDATE readiness_starts SET answer = 'waits', would_refuse = 1, reasons = ?, unread_causes = '[]', facts_at_ms = ?, ticket = COALESCE(?, ticket), ticket_from = COALESCE(?, ticket_from) WHERE start_id = ?")
          .run(JSON.stringify(compatible), job.atMs, job.ticket?.key ?? null, job.ticket?.from ?? null, startId);
      }
      database.prepare("INSERT OR IGNORE INTO refused_starts (start_id, attempt_id, refused_ms, cause) VALUES (?, ?, ?, ?)")
        .run(startId, job.attemptId, job.atMs, job.cause);
      return;
    }
    if (job.kind === "end") {
      database.prepare(OUTCOME_OF_START).run(job.outcome, job.atMs, ids.get(job.ref) ?? job.ref.id);
      return;
    }
    const { facts, ref } = job;
    const judged = job.judged!;
    const begin = database.prepare(BEGIN);
    const insert = (id: string) => begin.run(id, facts.requestId ?? null, facts.attemptId ?? null, job.atMs, facts.via,
      facts.requesterNode ?? null, facts.requesterName ?? null, facts.nodeId, facts.agentName, facts.agentKind,
      facts.resumeSessionId === undefined ? 0 : 1, judged.ticket, judged.from, judged.answer,
      judged.answer === "no-ticket" ? 0 : null, JSON.stringify(judged.cause === null ? [] : [{ kind: judged.cause }]));
    if (insert(ref.id).changes === 1) return;
    const other = randomUUID();
    insert(other);
    ids.set(ref, other);
  }

  #judgeResume(sessionId: string, beforeMs: number): Judged {
    try {
      const found = this.#options.lookup(sessionId, beforeMs);
      if (found.kind === "not-read") {
        if (found.error !== undefined) this.#report("read", found.error);
        return unread(found.cause);
      }
      return found.kind === "none" ? NO_TICKET : withTicket(found.key, found.from);
    } catch (error: unknown) {
      this.#report("read", error);
      return unread("session-history");
    }
  }

  /** Tried again on every use until it succeeds. The version is read before anything is written, so an unknown file stays as it is. */
  #openDatabase(): DatabaseSync | undefined {
    if (this.#database !== undefined) return this.#database;
    let database: DatabaseSync | undefined;
    try {
      const { path } = this.#options;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
      const opened = new DatabaseSync(path);
      database = opened;
      opened.exec(`PRAGMA busy_timeout = ${this.#limits.busyMs}`);
      const version = opened.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== SCHEMA_VERSION) throw new Error(`version ${String(version)} is not supported`);
      opened.exec("PRAGMA journal_mode = WAL");
      // Read before the write lock is taken, like every look into another store.
      const proofs = this.#held ? undefined : this.#attemptProofs();
      const busy = writeTransaction(opened, () => {
        if (version === 0) opened.exec(SCHEMA);
        opened.exec(REFUSED_STARTS_SCHEMA);
        if (this.#held) return;
        // "Recording since": a host that died shows as a gap before this line.
        opened.prepare("INSERT OR IGNORE INTO host_runs VALUES (?, 0)").run(this.#hostStartedMs);
        opened.prepare(OUTCOME_LEFT_OPEN).run("unconfirmed", null, this.#hostStartedMs);
        // A proof a host before this one heard but never wrote. One transaction, so the open costs one commit.
        if (proofs !== undefined) this.#prove(opened, proofs);
      });
      if (busy !== undefined) throw new Error("the file is locked");
      this.#reported.delete("opened");
      this.#database = opened;
      return opened;
    } catch (error: unknown) {
      database?.close();
      this.#report("opened", error);
      return undefined;
    }
  }

  #attemptProofs(): ReadonlyMap<string, AttemptProof> | undefined {
    try {
      return this.#options.proofs?.();
    } catch (error: unknown) {
      this.#report("read", error);
      return undefined;
    }
  }

  #prove(database: DatabaseSync, proofs: ReadonlyMap<string, AttemptProof>): void {
    const waiting = database.prepare("SELECT attempt_id FROM readiness_starts WHERE outcome = 'unconfirmed' AND attempt_id IS NOT NULL").all();
    const prove = database.prepare(OUTCOME_OF_ATTEMPT);
    for (const { attempt_id: attemptId } of waiting) {
      const proof = proofs.get(String(attemptId));
      if (proof !== undefined) prove.run(proof, this.#now(), attemptId!);
    }
  }

  #schedule(): void {
    if (this.#scheduled || this.#closed || this.#held) return;
    this.#scheduled = true;
    const run = () => {
      this.#scheduled = false;
      this.drain();
    };
    if (this.#options.schedule === undefined) setImmediate(run).unref();
    else this.#options.schedule(run);
  }

  #report(failure: "opened" | "read" | "written", error: unknown): void {
    if (this.#reported.has(failure)) return;
    this.#reported.add(failure);
    this.#options.onDiagnostic?.(`Agent starts at ${this.#options.path} could not be ${failure}`, error);
  }
}

const isoOf = (ms: number) => new Date(ms).toISOString();

const stringFields = <Reason extends { kind: string }>(reason: Reason) => ({ ...Object.fromEntries(Object.entries(reason).filter(([, value]) => typeof value === "string")), kind: reason.kind });

function startOf(row: Record<string, SQLOutputValue>): ReadinessStart {
  const text = (column: string) => row[column] as string | null;
  const time = (column: string) => row[column] === null ? null : isoOf(Number(row[column]));
  return {
    startId: text("start_id")!, requestId: text("request_id"), startedAt: isoOf(Number(row.started_ms)), endedAt: time("ended_ms"),
    via: text("via") as ReadinessStart["via"], requesterNode: text("requester_node"), requesterName: text("requester_name"),
    nodeId: text("node_id")!, agentName: text("agent_name")!, agentKind: text("agent_kind")!, resumed: row.resumed === 1,
    ticket: text("ticket"), ticketFrom: text("ticket_from") as ReadinessStart["ticketFrom"],
    outcome: text("outcome") as ReadinessStart["outcome"], answer: text("answer") as ReadinessStart["answer"],
    wouldRefuse: row.would_refuse === null ? null : row.would_refuse === 1,
    reasons: (JSON.parse(text("reasons")!) as ReadinessStart["reasons"]).map(stringFields),
    unreadCauses: JSON.parse(text("unread_causes")!) as ReadinessStart["unreadCauses"],
    factsAt: time("facts_at_ms"),
  };
}
