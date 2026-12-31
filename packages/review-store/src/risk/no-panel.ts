import type { DatabaseSync } from "node:sqlite";
import { requiredReviewLevel, type NoPanelRecord, type ReviewsInput } from "@cairn/contract/review-history-tools";
import { exactTableExists } from "../judge-owner.ts";
import { AmbiguousRepoError, resolveRepoSpellings } from "../repo-key.ts";
import { readRepoLinks } from "../repository-links.ts";
import { changeOneReviewRow } from "../write-round.ts";
import { readRiskAnswerWithin } from "./answers.ts";

const table = "review_no_panel";
const definition = `CREATE TABLE ${table} (
  node_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  merge_base TEXT NOT NULL,
  level TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  score_version INTEGER NOT NULL,
  rules_version INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (node_id, run_id)
) STRICT, WITHOUT ROWID`;

export function noPanelReader(database: DatabaseSync, pulls: ReviewsInput["pullRequests"]) {
  if (!pulls.some(({ noPanel }) => noPanel !== undefined) ||
    !exactTableExists(database, table, definition, "No-panel table is incompatible")) return () => undefined;
  const repositories = database.prepare(`SELECT DISTINCT repo FROM main.${table}`).all().map(({ repo }) => repo as string);
  const links = readRepoLinks(database);
  const match = database.prepare(`SELECT 1 FROM main.${table}
    WHERE repo IN (SELECT value FROM json_each(?)) AND pr = ? AND commit_sha = ? AND target_branch = ? AND level = 'none' LIMIT 1`);
  const spellings = new Map<string, string>();
  return ({ repository, number, noPanel }: ReviewsInput["pullRequests"][number]) => {
    if (noPanel === undefined) return undefined;
    let names = spellings.get(repository);
    if (names === undefined) {
      const resolved = resolveRepoSpellings(repository, repositories, links);
      if (!resolved.ok) throw new AmbiguousRepoError(resolved.basename, resolved.owners);
      names = JSON.stringify(resolved.spellings);
      spellings.set(repository, names);
    }
    return match.get(names, number, noPanel.head, noPanel.targetBranch) === undefined ? undefined : noPanel;
  };
}

/** Stores that this commit needs no panel, only where the host's own answer says so for exactly this change of text. */
export function recordNoPanelWithin(database: DatabaseSync, nodeId: string, input: NoPanelRecord, recordedAt: string) {
  const { runId, repository, commit, targetBranch, mergeBase, scoreVersion, rulesVersion, pr } = input;
  const scope = pr === undefined ? undefined : { pr, targetBranch, mergeBase };
  const held = readRiskAnswerWithin(database, { repository, commit, scoreVersion, rulesVersion, scope });
  if (held === undefined) return { ok: false as const, code: "PANEL_NEEDED" as const, problems: ["no answer is stored"] };
  const unverified = held.answer.fromHead ? "the answer was read at another commit"
    : held.mergeBase !== mergeBase ? "the answer was read against another merge base"
      : held.pr === null ? "no pull request is known for the commit"
        : held.base !== "" && held.base !== targetBranch ? "the answer was read against another branch" : undefined;
  const { required } = requiredReviewLevel({ level: held.level ?? undefined, reasons: [...held.answer.reasons] }, unverified);
  const problem = required === "none" ? undefined : unverified ?? "the stored level is not none for text";
  if (problem !== undefined) return { ok: false as const, code: "PANEL_NEEDED" as const, problems: [problem] };
  if (!exactTableExists(database, table, definition, "No-panel table is incompatible")) database.exec(definition);
  changeOneReviewRow(database.prepare(`INSERT INTO main.${table} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    nodeId, runId, repository, held.pr, commit, targetBranch, mergeBase, held.level, JSON.stringify(held.answer.reasons), scoreVersion, rulesVersion, recordedAt);
  return { ok: true as const, status: "recorded" as const, runId };
}
