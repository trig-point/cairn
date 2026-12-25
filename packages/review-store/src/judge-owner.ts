import type { DatabaseSync } from "node:sqlite";
import { reviewBootIdentity } from "@cairn/critic-harness";
import type { JudgeOwner, JudgePreflightReply } from "@cairn/contract/judge-history";
import { ReviewHistoryError, type JudgeClock } from "./history-path.ts";

export const ownerTable = "review_judge_claim_owner";
export const judgeLeaseMilliseconds = 3_600_000;
export const ownerDefinition = `CREATE TABLE ${ownerTable} (
  round_key TEXT PRIMARY KEY,
  judge_run_id TEXT NOT NULL UNIQUE,
  caller_node_id TEXT NOT NULL,
  claim_operation_id TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID`;

export const accountTable = "review_judge_account";
/** `account` is the login that was checked before the claim. */
export const accountDefinition = `CREATE TABLE ${accountTable} (
  judge_run_id TEXT PRIMARY KEY,
  account TEXT NOT NULL
) STRICT, WITHOUT ROWID`;

export const choiceTable = "review_judge_choice";
export const choiceDefinition = `CREATE TABLE ${choiceTable} (
  judge_run_id TEXT PRIMARY KEY,
  claude_room INTEGER,
  codex_room INTEGER
) STRICT, WITHOUT ROWID`;

export const judgeRefusal = (code: string, message: string) => ({ ok: false as const, code, message });

export function hostJudgeClock(): JudgeClock {
  return { wallMs: Date.now(), elapsedMs: Number(process.hrtime.bigint() / 1_000_000n), bootId: reviewBootIdentity() };
}

export function prepareHostJudgeClock(): typeof hostJudgeClock {
  reviewBootIdentity();
  return hostJudgeClock;
}

export function exactTableExists(database: DatabaseSync, table: string, definition: string, incompatible: string): boolean {
  const row = database.prepare("SELECT type, sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE").get(table);
  if (row === undefined) return false;
  if (row.type !== "table" || row.sql !== definition || database.prepare(
    "SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE",
  ).get(table)) throw new ReviewHistoryError("incompatible", incompatible);
  return true;
}

export const ownerTableExists = (database: DatabaseSync): boolean =>
  exactTableExists(database, ownerTable, ownerDefinition, "Judge claim owner table is incompatible");

export const accountTableExists = (database: DatabaseSync): boolean =>
  exactTableExists(database, accountTable, accountDefinition, "Judge account table is incompatible");

export const choiceTableExists = (database: DatabaseSync): boolean =>
  exactTableExists(database, choiceTable, choiceDefinition, "Judge choice table is incompatible");

export function checkJudgeOwner(database: DatabaseSync, callerNodeId: string, owner: JudgeOwner,
  clock: JudgeClock): JudgePreflightReply | ReturnType<typeof judgeRefusal> {
  if (ownerTableExists(database) && database.prepare(`SELECT 1 FROM main.${ownerTable} AS owner
    JOIN main.review_judge_run AS run ON run.judge_run_id = owner.judge_run_id AND run.round_key = owner.round_key
    WHERE owner.round_key = ? AND owner.judge_run_id = ? AND owner.caller_node_id = ?
      AND owner.claim_operation_id = ? AND owner.boot_id = ? AND owner.expires_at_ms >= ? AND run.status = 'claimed'`)
    .get(owner.roundKey, owner.judgeRunId, callerNodeId, owner.claimOperationId, clock.bootId, clock.elapsedMs)) {
    return { ok: true, status: "live", callerNodeId, ...owner };
  }
  return judgeRefusal("JUDGE_LEASE_NOT_HELD", "Judge claim is no longer held");
}

export function judgeLeaseAge(database: DatabaseSync, roundKey: string, clock: () => JudgeClock) {
  if (!ownerTableExists(database)) return undefined;
  const lease = database.prepare(`SELECT judge_run_id, boot_id, expires_at_ms FROM main.${ownerTable} WHERE round_key = ?`).get(roundKey);
  if (!lease || typeof lease.expires_at_ms !== "number") return undefined;
  const { bootId, elapsedMs } = clock();
  if (lease.boot_id !== bootId) return { judgeRunId: lease.judge_run_id, stale: true };
  const milliseconds = elapsedMs - lease.expires_at_ms + judgeLeaseMilliseconds;
  return { judgeRunId: lease.judge_run_id, ageSeconds: Math.max(0, milliseconds) / 1000, stale: milliseconds > judgeLeaseMilliseconds };
}
