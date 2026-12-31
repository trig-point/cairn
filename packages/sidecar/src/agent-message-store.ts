import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { inTransaction, openWalStore } from "./director-inbox.ts";
import type { AgentRoleRef } from "./sender-identity.ts";

/** Raised with every change to the table, so an older program leaves a newer file alone. */
const FORM = 1;
/** Limits on messages that still hold their text. A notice to a sender is not counted: it is the only word they get. */
export const AGENT_MESSAGE_LIMITS = { perTarget: 32, count: 500, bytes: 8 * 1024 * 1024 } as const;

/** `trying`: a try runs now. `unconfirmed`: one ended without proof. */
export type AgentMessageState = "held" | "trying" | "unconfirmed" | "delivered" | "given-up";

/** `needsText`: the message must still hold its text for the move. `dropsText`: the move deletes it. */
export const AGENT_MESSAGE_MOVES = {
  attempt: { from: ["held"], to: "trying", needsText: true, dropsText: false },
  untyped: { from: ["trying"], to: "held", needsText: true, dropsText: false },
  // Also from `unconfirmed`, for the notice a restart finds still owed.
  unproven: { from: ["trying", "unconfirmed"], to: "unconfirmed", needsText: false, dropsText: true },
  // Proof can arrive after the try ended without it.
  proven: { from: ["trying", "unconfirmed"], to: "delivered", needsText: false, dropsText: true },
  posted: { from: ["held"], to: "delivered", needsText: true, dropsText: true },
  abandon: { from: ["held"], to: "given-up", needsText: true, dropsText: true },
} as const satisfies Record<string, Readonly<{ from: readonly AgentMessageState[]; to: AgentMessageState; needsText: boolean; dropsText: boolean }>>;

export type AgentMessageMove = keyof typeof AGENT_MESSAGE_MOVES;

/** What a repeat of an ID must match: who sends, the target as written, the text and the flags. */
export type AgentMessageRequest = Readonly<{ id: string; senderKey: string; written: string; question: boolean; text: string }>;
export type NewAgentMessage = AgentMessageRequest & Readonly<{
  /** One key for each target, for its limit. */
  targetKey: string;
  sender: Readonly<Record<string, unknown>>;
  target: Readonly<Record<string, unknown>>;
}>;
export type SavedAgentMessage = Omit<NewAgentMessage, "text"> & Readonly<{
  text: string | undefined;
  state: AgentMessageState;
  reason: string | undefined;
  /** The sender was told "pending", so it waits for the host. */
  toldPending: boolean;
  notice: boolean;
  createdAt: number;
}>;

export type AgentMessageInbox = Readonly<{ kind: "director" | "orchestrator"; ref: AgentRoleRef }>;

export type AgentMessageAnswer = Readonly<{ kind: "saved"; state: AgentMessageState; reason: string | undefined }> | Readonly<{ kind: "differs" }>;
export type AgentMessageHeard = Readonly<{ kind: "saved"; state: Exclude<AgentMessageState, "held" | "trying"> | "pending"; reason: string | undefined }>
  | Readonly<{ kind: "differs" }>;
export type AgentMessageAccepted = Readonly<{ kind: "held" }> | Readonly<{ kind: "full"; reason: string }> | AgentMessageAnswer;

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Throws one line for a file that this program cannot read. No row changes, though closing may fold its -wal into it. */
function refuseUnknownForm(path: string): void {
  if (!existsSync(path) || statSync(path).size === 0) return;
  let form: unknown;
  let tables: unknown;
  try {
    const db = new DatabaseSync(path);
    try {
      form = db.prepare("PRAGMA user_version").get()?.user_version;
      tables = db.prepare("SELECT count(*) AS tables FROM sqlite_master").get()?.tables;
    } finally { db.close(); }
  } catch (error) {
    throw new Error("The host's saved messages cannot be read.", { cause: error });
  }
  if (form !== FORM && !(form === 0 && tables === 0)) throw new Error("The host's saved messages are in a form this version of Cairn does not know.");
}

function row(found: Record<string, unknown>): SavedAgentMessage {
  return {
    id: String(found.id), senderKey: String(found.sender_key), written: String(found.written), question: found.question === 1,
    targetKey: String(found.target_key), sender: JSON.parse(String(found.sender)) as Record<string, unknown>,
    target: JSON.parse(String(found.target)) as Record<string, unknown>,
    text: typeof found.text === "string" ? found.text : undefined, state: found.state as AgentMessageState,
    reason: typeof found.reason === "string" ? found.reason : undefined, toldPending: found.pending === 1,
    notice: found.notice === 1, createdAt: Number(found.created_at),
  };
}

/** Messages between agents, written through to disk before a call returns. */
export class AgentMessageStore {
  readonly #db: DatabaseSync;
  readonly #nowMs: () => number;

  public constructor(path: string, nowMs: () => number = Date.now) {
    refuseUnknownForm(path);
    this.#db = openWalStore(path, "agent messages", `
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, sender_key TEXT NOT NULL, written TEXT NOT NULL, question INTEGER NOT NULL, hash TEXT NOT NULL,
        target_key TEXT NOT NULL, sender TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, text TEXT,
        pending INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0, notice INTEGER NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS messages_with_text ON messages (target_key) WHERE text IS NOT NULL;
      PRAGMA user_version = ${String(FORM)};
      COMMIT;`);
    this.#nowMs = nowMs;
  }

  /** The answer an ID already has. Asked before anything else, so a repeat never reads as a new refusal. */
  public answered({ id, senderKey, written, question, text }: AgentMessageRequest): AgentMessageAnswer | undefined {
    const found = this.#db.prepare("SELECT sender_key, written, question, hash, state, reason FROM messages WHERE id = ?").get(id);
    if (found === undefined) return undefined;
    if (found.sender_key !== senderKey || found.written !== written || (found.question === 1) !== question || found.hash !== digest(text)) {
      return { kind: "differs" };
    }
    return { kind: "saved", state: found.state as AgentMessageState, reason: typeof found.reason === "string" ? found.reason : undefined };
  }

  /** What the sender is told now, saved in the same write, so that a later end knows whether a line is owed. */
  public hear(request: AgentMessageRequest): AgentMessageHeard | undefined {
    return inTransaction(this.#db, (): AgentMessageHeard | undefined => {
      const answer = this.answered(request);
      if (answer?.kind !== "saved") return answer;
      if (answer.state === "held" || answer.state === "trying") {
        this.toldPending(request.id);
        return { kind: "saved", state: "pending", reason: undefined };
      }
      this.told(request.id);
      return { kind: "saved", state: answer.state, reason: answer.reason };
    });
  }

  public targetOf(id: string): Readonly<Record<string, unknown>> {
    return JSON.parse(String(this.#db.prepare("SELECT target FROM messages WHERE id = ?").get(id)?.target ?? "{}")) as Record<string, unknown>;
  }

  /** A message that is stored elsewhere, kept so a repeat answers "delivered". It is never typed, so no limit holds it. */
  public posted(message: NewAgentMessage): void {
    inTransaction(this.#db, () => {
      if (this.answered(message) !== undefined) return;
      this.#insert(message, false);
      this.#db.prepare("UPDATE messages SET state = ?, text = NULL, told = 1 WHERE id = ?").run(AGENT_MESSAGE_MOVES.posted.to, message.id);
    });
  }

  public accept(message: NewAgentMessage): AgentMessageAccepted {
    return inTransaction(this.#db, (): AgentMessageAccepted => {
      const known = this.answered(message);
      if (known !== undefined) return known;
      const full = this.#full(message);
      if (full !== undefined) return { kind: "full", reason: full };
      this.#insert(message, false);
      return { kind: "held" };
    });
  }

  /** Keep the destination across a restart between committing to the inbox and dropping the legacy text. */
  public pinInbox(id: string, destination: AgentMessageInbox): boolean {
    return this.#db.prepare(`UPDATE messages SET target = json_set(target, '$.inbox', json(?))
      WHERE id = ? AND state = 'held' AND json_type(target, '$.inbox') IS NULL`).run(JSON.stringify(destination), id).changes === 1;
  }

  /**
   * Returns false, and changes nothing, unless the message stands where the move starts. A `notice` is saved in the
   * same write if the sender is owed one, so that line is neither lost nor repeated.
   */
  public move(id: string, name: AgentMessageMove, { reason, notice }: Readonly<{ reason?: string; notice?: NewAgentMessage }> = {}): boolean {
    const { from, to, needsText, dropsText } = AGENT_MESSAGE_MOVES[name];
    return inTransaction(this.#db, () => {
      const moved = this.#db.prepare(`UPDATE messages SET state = ?, reason = ?${dropsText ? ", text = NULL" : ""}
        WHERE id = ? AND state IN (${from.map(() => "?").join()})${needsText ? " AND text IS NOT NULL" : ""}`).run(to, reason ?? null, id, ...from).changes > 0;
      // Read here, not from the caller's copy: the sender may have been told "pending" since.
      if (moved && notice !== undefined && this.#db.prepare("SELECT pending FROM messages WHERE id = ?").get(id)?.pending === 1) {
        this.#insert(notice, true);
        this.told(id);
      }
      return moved;
    });
  }

  public toldPending(id: string): void {
    this.#db.prepare("UPDATE messages SET pending = 1 WHERE id = ?").run(id);
  }

  /** A host that stopped lost its answers, so every sender not yet told of an end is owed a line about it. */
  public answersLost(): void {
    this.#db.prepare("UPDATE messages SET pending = 1 WHERE told = 0 AND state IN ('held', 'trying', 'unconfirmed')").run();
  }

  /** The sender has the end of it, so a restart owes them nothing. */
  public told(id: string): void {
    this.#db.prepare("UPDATE messages SET told = 1 WHERE id = ?").run(id);
  }

  /** Tries that ended without proof, or were cut off, whose sender has no word of it. */
  public untold(): SavedAgentMessage[] {
    return this.#db.prepare("SELECT * FROM messages WHERE state IN ('trying', 'unconfirmed') AND told = 0 ORDER BY rowid").all().map(row);
  }

  /** Drops messages made before `before` that ended, hold no text and owe their sender nothing. */
  public purge(before: number): void {
    this.#db.prepare("DELETE FROM messages WHERE created_at < ? AND text IS NULL AND (state != 'unconfirmed' OR told = 1)").run(before);
  }

  /** Messages still to be typed, and those with a try still running, oldest first. */
  public open(): SavedAgentMessage[] {
    return this.#db.prepare("SELECT * FROM messages WHERE text IS NOT NULL ORDER BY rowid").all().map(row);
  }

  public close(): void {
    this.#db.close();
  }

  #full({ targetKey, text }: NewAgentMessage): string | undefined {
    const counted = "text IS NOT NULL AND notice = 0";
    const target = this.#db.prepare(`SELECT count(*) AS count FROM messages WHERE ${counted} AND target_key = ?`).get(targetKey);
    if (Number(target?.count) >= AGENT_MESSAGE_LIMITS.perTarget) return "too many messages are waiting for this agent";
    const all = this.#db.prepare(`SELECT count(*) AS count, coalesce(sum(length(CAST(text AS BLOB))), 0) AS bytes FROM messages WHERE ${counted}`).get();
    return Number(all?.count) >= AGENT_MESSAGE_LIMITS.count || Number(all?.bytes) + Buffer.byteLength(text) > AGENT_MESSAGE_LIMITS.bytes
      ? "too many messages are waiting on the host" : undefined;
  }

  #insert({ id, senderKey, written, question, text, targetKey, sender, target }: NewAgentMessage, notice: boolean): void {
    this.#db.prepare(`INSERT INTO messages (id, sender_key, written, question, hash, target_key, sender, target, state, text, notice, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?)`).run(id, senderKey, written, Number(question), digest(text), targetKey,
      JSON.stringify(sender), JSON.stringify(target), text, Number(notice), this.#nowMs());
  }
}
