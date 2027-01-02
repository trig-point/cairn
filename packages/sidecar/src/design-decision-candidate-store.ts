import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { githubMergeShaSchema, githubPullRequestRequestSchema } from "@cairn/contract";
import { DESIGN_DECISION_PROOFS_SUFFIX } from "@cairn/contract/host-state-list";
import { REVIEW_COMPANIES, type ReviewCompany } from "@cairn/contract/review-panel";
import { inTransaction, openWalStore, WAL_STORE_BUSY_TIMEOUT_MS } from "./director-inbox.ts";

export type ModelEvidence = "observed" | "codex-cli-pin";
type PullHead = Readonly<{ repository: string; number: number; head: string }>;
export type FollowsReading = PullHead & Readonly<{
  decisionId: string; revision: string; decisionHash: string; branch: string; baseTip: string; mergeBase: string; textHash: string;
  models: readonly [string, string]; readerFamilies: readonly [ReviewCompany, ReviewCompany]; authors: readonly string[];
  modelEvidence: readonly [ModelEvidence, ModelEvidence];
  votes: readonly ["follows", "follows"]; readAt: string;
}>;

const schema = `CREATE TABLE IF NOT EXISTS proofs (
  decision_id TEXT NOT NULL, repository TEXT NOT NULL, pull_number INTEGER NOT NULL, head_sha TEXT NOT NULL,
  merge_commit_sha TEXT NOT NULL, ticket_key TEXT NOT NULL, issue_id TEXT NOT NULL, decision_revision TEXT NOT NULL,
  decision_hash TEXT NOT NULL, merge_base_sha TEXT NOT NULL, text_hash TEXT NOT NULL, models TEXT NOT NULL,
  read_at TEXT NOT NULL, merged_at TEXT NOT NULL,
  PRIMARY KEY (decision_id, repository, pull_number, head_sha, merge_commit_sha, ticket_key, issue_id, decision_revision, decision_hash)
) STRICT;
CREATE TABLE IF NOT EXISTS follows_readings (
  repository TEXT NOT NULL, number INTEGER NOT NULL, head TEXT NOT NULL,
  input TEXT NOT NULL, decision_id TEXT NOT NULL, models TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (repository, number, head, input, decision_id, models)) STRICT;`;

function valid(reading: FollowsReading | null): reading is FollowsReading {
  if (!reading || !githubPullRequestRequestSchema.safeParse({ repository: reading.repository, number: reading.number }).success ||
      ![reading.head, reading.baseTip, reading.mergeBase].every(sha => githubMergeShaSchema.safeParse(sha).success) ||
      ![reading.decisionId, reading.branch].every(value => typeof value === "string" && value.length > 0) ||
      ![reading.revision, reading.readAt].every(value => typeof value === "string" && Number.isFinite(Date.parse(value))) ||
      ![reading.decisionHash, reading.textHash].every(value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value))) return false;
  return Array.isArray(reading.models) && reading.models.length === 2 && reading.models[0] !== reading.models[1] &&
    reading.models.every(model => typeof model === "string" && model.length > 0) &&
    Array.isArray(reading.modelEvidence) && reading.modelEvidence.length === 2 &&
    reading.modelEvidence.every((evidence, index) => evidence === "observed" ||
      (evidence === "codex-cli-pin" && reading.readerFamilies?.[index] === "openai")) &&
    Array.isArray(reading.votes) && reading.votes.length === 2 && reading.votes.every(vote => vote === "follows") &&
    Array.isArray(reading.authors) && reading.authors.every(author => typeof author === "string" && author.length > 0) &&
    Array.isArray(reading.readerFamilies) && reading.readerFamilies.length === 2 &&
    reading.readerFamilies.every(family => REVIEW_COMPANIES.includes(family) && !reading.authors.includes(family));
}

export const openDesignDecisionProofs = (path: string) => openWalStore(path, "design decision proofs", schema);

export function designDecisionCandidates(statePath: string, diagnostics: (error: unknown) => void, held = () => false) {
  const path = statePath + DESIGN_DECISION_PROOFS_SUFFIX;
  function use<Value>(open: () => DatabaseSync, operation: (db: DatabaseSync) => Value): Value | undefined {
    if (held()) return undefined;
    try {
      const db = open();
      try { return operation(db); } finally { db.close(); }
    } catch (error) { diagnostics(error); return undefined; }
  }
  return {
    put(input: string, readings: readonly FollowsReading[]): boolean {
      return use(() => openDesignDecisionProofs(path), db => inTransaction(db, () => {
        const insert = db.prepare("INSERT INTO follows_readings VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
        for (const reading of readings) {
          if (!valid(reading)) throw new Error("Invalid design decision candidate");
          insert.run(reading.repository.toLowerCase(), reading.number, reading.head, input, reading.decisionId,
            JSON.stringify(reading.models), JSON.stringify(reading));
        }
        return true;
      })) === true;
    },
    get(pull: PullHead, authors: readonly string[]): FollowsReading[] | undefined {
      if (held()) return undefined;
      if (!existsSync(path)) return [];
      const repository = pull.repository.toLowerCase();
      return use(() => new DatabaseSync(path, { readOnly: true, timeout: WAL_STORE_BUSY_TIMEOUT_MS }), db => db.prepare(
        "SELECT record FROM follows_readings WHERE repository = ? AND number = ? AND head = ?").all(repository, pull.number, pull.head)
        .map(row => {
          const reading = JSON.parse(String(row.record)) as FollowsReading | null;
          if (!valid(reading) || reading.repository.toLowerCase() !== repository || reading.number !== pull.number || reading.head !== pull.head) {
            throw new Error("Invalid stored design decision candidate");
          }
          return reading;
        }).filter(reading => reading.readerFamilies.every(family => !authors.includes(family))));
    },
  };
}
