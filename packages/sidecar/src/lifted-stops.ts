import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { liftSchema, reasonsLeft, stopReasonKey, stopReasonOf, stopSubjectKey, type Lift, type StartReason, type StopReason, type StopSubject } from "@cairn/contract/lifted-stops";
import { openWalStore } from "./director-inbox.ts";
import { writeTransaction } from "./tracked-work-store.ts";

const SCHEMA = `CREATE TABLE IF NOT EXISTS lifts (id TEXT PRIMARY KEY NOT NULL, subject TEXT NOT NULL, record TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS lifts_subject ON lifts (subject);`;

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

export function stopText(reason: StartReason): string {
  switch (reason.kind) {
    case "plan-task": return `Waits for ${reason.ticket ?? `task ${reason.task}`} in the plan ${reason.change}`;
    case "blocker": return `Blocked by ${reason.ticket}`;
    case "wait": return `Waits for: ${reason.words}`;
    case "finished": return "The ticket is finished";
  }
}

type LiftInput = Readonly<{ subject: StopSubject; ticket: string; why: string; by: string; reasons: readonly StartReason[] }>;

export class LiftedStopStore {
  readonly #path: string;
  readonly #now: () => number;
  #database: DatabaseSync | undefined;

  public constructor(path: string, now: () => number = Date.now) {
    this.#path = path;
    this.#now = now;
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

  /** The first take-back stands; a second one answers the same record. */
  public takeBack(id: string, by: string): Lift | undefined {
    return this.#write(() => {
      const row = this.#open().prepare("SELECT record FROM lifts WHERE id = ?").get(id);
      if (row === undefined) return undefined;
      const lift = liftSchema.parse(JSON.parse(String(row.record)));
      if (lift.takenBack !== undefined) return lift;
      const record: Lift = { ...lift, takenBack: { at: new Date(this.#now()).toISOString(), by } };
      this.#open().prepare("UPDATE lifts SET record = ? WHERE id = ?").run(JSON.stringify(record), id);
      return record;
    });
  }

  public close(): void {
    this.#database?.close();
    this.#database = undefined;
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
