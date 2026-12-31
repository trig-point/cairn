import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  MERGE_STOPS_SWITCH_TABLE, liftSchema, reasonsLeft, stopReasonKey, stopReasonOf, stopSubjectKey,
  type Lift, type MergeStopEntry, type MergeStopSubject, type StartReason, type StartStopSubject, type StartStopsSwitch, type StopReason, type StopSubject,
} from "@cairn/contract/lifted-stops";
import { openWalStore } from "./director-inbox.ts";
import { stopText } from "./tracked-work-judge-start.ts";
import { writeTransaction } from "./tracked-work-store.ts";

const SCHEMA = `CREATE TABLE IF NOT EXISTS lifts (id TEXT PRIMARY KEY NOT NULL, subject TEXT NOT NULL, record TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS lifts_subject ON lifts (subject);
  CREATE TABLE IF NOT EXISTS ${MERGE_STOPS_SWITCH_TABLE} (repository_id INTEGER PRIMARY KEY, repository TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))) STRICT;
  CREATE TABLE IF NOT EXISTS start_stops_switch (id INTEGER PRIMARY KEY AUTOINCREMENT, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), by TEXT NOT NULL, at TEXT NOT NULL) STRICT;`;

const SWITCH_RETRY_MS = 5_000;
type SwitchSchedule = (callback: () => void, delayMs: number) => () => void;
const defaultSwitchSchedule: SwitchSchedule = (callback, delayMs) => { const timer = setTimeout(callback, delayMs); timer.unref(); return () => clearTimeout(timer); };
type StoreOptions = Readonly<{ onDiagnostic?: ((message: string) => void) | undefined; retryMs?: number | undefined; schedule?: SwitchSchedule | undefined }>;

/** What still holds and can be lifted, and a digest of exactly that. */
export function stopDigest(subject: StopSubject, reasons: readonly StartReason[]): string {
  return digestOf(subject, reasons.flatMap((reason) => {
    const identity = reason.holds ? stopReasonOf(reason) : undefined;
    return identity === undefined ? [] : [identity];
  }));
}

/** The digest a lift's stored reasons had when they were shown. */
export function digestOf(subject: StopSubject, reasons: readonly StopReason[]): string {
  const keys = reasons.map(stopReasonKey);
  return createHash("sha256").update(JSON.stringify([stopSubjectKey(subject), [...new Set(keys)].sort()])).digest("hex");
}

type LiftInput = Readonly<{ subject: StartStopSubject; ticket: string; why: string; by: string; reasons: readonly StartReason[] }>;
type MergeLiftInput = Readonly<{ subject: MergeStopSubject; why: string; by: string; entries: readonly MergeStopEntry[] }>;

export class LiftedStopStore {
  readonly #path: string;
  readonly #now: () => number;
  readonly #onDiagnostic: ((message: string) => void) | undefined;
  readonly #retryMs: number;
  readonly #schedule: SwitchSchedule;
  readonly #listeners = new Set<(state: StartStopsSwitch) => void>();
  #database: DatabaseSync | undefined;
  #switchState: StartStopsSwitch = { state: "not-read", by: null, at: null };
  #switchReadLogged = false;
  #cancelRetry: (() => void) | undefined;
  #closed = false;

  public constructor(path: string, now: () => number = Date.now, options: StoreOptions = {}) {
    this.#path = path;
    this.#now = now;
    this.#onDiagnostic = options.onDiagnostic;
    this.#retryMs = options.retryMs ?? SWITCH_RETRY_MS;
    this.#schedule = options.schedule ?? defaultSwitchSchedule;
    this.#readStartStops();
  }

  /** The in-memory switch state read at host start and updated right after each save. */
  public startStops(): StartStopsSwitch { return this.#switchState; }

  public onStartStopsChange(listener: (state: StartStopsSwitch) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Appends a row; the highest ID counts, and memory updates only after the write commits. */
  public setStartStops(enabled: boolean, by: string): StartStopsSwitch {
    const at = new Date(this.#now()).toISOString();
    this.#write(() => { this.#open().prepare("INSERT INTO start_stops_switch (enabled, by, at) VALUES (?, ?, ?)").run(enabled ? 1 : 0, by, at); });
    this.#setSwitchState({ state: enabled ? "on" : "off", by, at });
    return this.#switchState;
  }

  /** Oldest first. Throws when the file can't be read, which is never "nothing was lifted". */
  public list(subject?: StopSubject): Lift[] {
    const key = subject === undefined ? null : stopSubjectKey(subject);
    return this.#open().prepare("SELECT record FROM lifts WHERE ?1 IS NULL OR subject = ?1 ORDER BY rowid").all(key)
      .map(({ record }) => liftSchema.parse(JSON.parse(String(record))));
  }

  /** Stores what still holds, or answers the lift that already covers all of it; undefined when nothing can be lifted. */
  public lift({ subject, ticket, why, by, reasons }: LiftInput): Lift | undefined {
    return this.#write(() => {
      const { left, lifted } = reasonsLeft(reasons.filter(({ holds }) => holds), this.list(subject));
      const shown = left.flatMap((reason) => {
        const identity = stopReasonOf(reason);
        return identity === undefined ? [] : [{ reason: identity, text: stopText(reason) }];
      });
      if (shown.length === 0) return lifted.at(-1)?.lift;
      const record: Lift = { id: randomUUID(), subject, ticket, reasons: shown, why, by, at: new Date(this.#now()).toISOString() };
      this.#open().prepare("INSERT INTO lifts VALUES (?, ?, ?)").run(record.id, stopSubjectKey(subject), JSON.stringify(record));
      return record;
    });
  }

  /** Stores unlifted merge reasons for one commit, or answers the lift that already covers all of them; undefined when none can be lifted. */
  public liftMerge({ subject, why, by, entries }: MergeLiftInput): Lift | undefined {
    const normalized: MergeStopSubject = { ...subject, repository: subject.repository.toLowerCase(), commit: subject.commit.toLowerCase() };
    return this.#write(() => {
      const covering = new Map<string, Lift>();
      for (const lift of this.list(normalized)) {
        if (lift.takenBack !== undefined) continue;
        for (const { reason } of lift.reasons) covering.set(stopReasonKey(reason), lift);
      }
      const shown: MergeStopEntry[] = [];
      let existing: Lift | undefined;
      for (const entry of entries) {
        const covered = covering.get(stopReasonKey(entry.reason));
        if (covered === undefined) shown.push(entry);
        else existing = covered;
      }
      if (shown.length === 0) return existing;
      const record: Lift = { id: randomUUID(), subject: normalized, reasons: shown, why, by, at: new Date(this.#now()).toISOString() };
      this.#open().prepare("INSERT INTO lifts VALUES (?, ?, ?)").run(record.id, stopSubjectKey(normalized), JSON.stringify(record));
      return record;
    });
  }

  /** The first take-back stands; `changed` is true only when this call transitioned an active lift. */
  public takeBackWithStatus(id: string, by: string): Readonly<{ lift: Lift; changed: boolean }> | undefined {
    return this.#write(() => {
      const row = this.#open().prepare("SELECT record FROM lifts WHERE id = ?").get(id);
      if (row === undefined) return undefined;
      const lift = liftSchema.parse(JSON.parse(String(row.record)));
      if (lift.takenBack !== undefined) return { lift, changed: false };
      const record: Lift = { ...lift, takenBack: { at: new Date(this.#now()).toISOString(), by } };
      this.#open().prepare("UPDATE lifts SET record = ? WHERE id = ?").run(JSON.stringify(record), id);
      return { lift: record, changed: true };
    });
  }

  /** The first take-back stands; a second one answers the same record. */
  public takeBack(id: string, by: string): Lift | undefined {
    return this.takeBackWithStatus(id, by)?.lift;
  }

  public mergeStops(repositoryId: number): boolean {
    return this.#open().prepare(`SELECT enabled FROM ${MERGE_STOPS_SWITCH_TABLE} WHERE repository_id = ?`).get(repositoryId)?.enabled === 1;
  }

  public listMergeStops() {
    return this.#open().prepare(`SELECT repository_id, enabled FROM ${MERGE_STOPS_SWITCH_TABLE} ORDER BY repository_id`).all()
      .map((row) => ({ repositoryId: Number(row.repository_id), enabled: row.enabled === 1 }));
  }
  public hasMergeStops(repository: string, id?: number): boolean {
    return this.#open().prepare(`SELECT 1 FROM ${MERGE_STOPS_SWITCH_TABLE} WHERE repository = ? AND (? IS NULL OR repository_id = ?)`).get(repository, id ?? null, id ?? null) !== undefined;
  }
  public setMergeStops(repositoryId: number, enabled: boolean, repository: string): void {
    this.#write(() => this.#open().prepare(`INSERT INTO ${MERGE_STOPS_SWITCH_TABLE} (repository_id, enabled, repository) VALUES (?, ?, ?)
      ON CONFLICT(repository_id) DO UPDATE SET enabled = excluded.enabled, repository = excluded.repository`).run(repositoryId, Number(enabled), repository.toLowerCase()));
  }

  public close(): void {
    this.#closed = true;
    this.#cancelRetry?.();
    this.#cancelRetry = undefined;
    this.#listeners.clear();
    this.#database?.close();
    this.#database = undefined;
  }

  #readStartStops(): void {
    if (this.#closed) return;
    try {
      const row = this.#open().prepare("SELECT enabled, by, at FROM start_stops_switch ORDER BY id DESC LIMIT 1").get();
      this.#setSwitchState(row === undefined ? { state: "off", by: null, at: null }
        : { state: row.enabled === 1 ? "on" : "off", by: String(row.by), at: String(row.at) });
    } catch (error: unknown) {
      if (!this.#switchReadLogged) {
        this.#switchReadLogged = true;
        this.#onDiagnostic?.(`Start stops switch could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.#cancelRetry?.();
      this.#cancelRetry = this.#schedule(() => { this.#cancelRetry = undefined; this.#readStartStops(); }, this.#retryMs);
    }
  }

  #setSwitchState(next: StartStopsSwitch): void {
    this.#cancelRetry?.();
    this.#cancelRetry = undefined;
    this.#switchReadLogged = false;
    this.#switchState = next;
    for (const listener of [...this.#listeners]) listener(this.#switchState);
  }

  #write<Result>(operation: () => Result): Result {
    const result = writeTransaction(this.#open(), operation);
    if ((result as Readonly<{ kind?: unknown }> | undefined)?.kind === "busy") throw new Error("the lifted stops are locked");
    return result as Result;
  }

  #open(): DatabaseSync {
    return this.#database ??= openWalStore(this.#path, "lifted stops", SCHEMA);
  }
}
