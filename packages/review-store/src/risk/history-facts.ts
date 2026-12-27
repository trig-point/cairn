import { labelPrNumbers } from "../query-review.ts";
import { resolveRepoSpellings } from "../repo-key.ts";
import { isPrNumber, isStringArray } from "../round/format.ts";
import type { HistoryRead } from "../types.ts";
import { isProductionPath, type ChangedFile } from "./diff-facts.ts";

const DAY = 86_400_000;

function instant(value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error("Review round contains an invalid time");
  return parsed;
}

function roundPr(payload: string, label: string): number | undefined {
  const recorded = (JSON.parse(payload) as { pr?: unknown }).pr;
  if (isPrNumber(recorded)) return recorded;
  const named = new Set(labelPrNumbers(label));
  return named.size === 1 ? [...named][0] : undefined;
}

type Change = Readonly<{ repository: string; headSha: string; pr: number | undefined; at: number }>;

/** Other pull requests' rounds of this repository before `at`, excluding review-bot sweeps and replaced rounds. */
function earlierRounds(history: HistoryRead, { repository, headSha, pr, at }: Change) {
  const rows = [...history.iterateRows("review_round")];
  const resolution = resolveRepoSpellings(repository, [...new Set(rows.map((row) => row.repo))]);
  if (!resolution.ok) throw new Error("Repository name is ambiguous");
  const replaced = new Set(rows.filter((row) => instant(row.recorded_at) < at).map((row) => row.supersedes_round_key));
  return rows.flatMap((row) => {
    const age = at - instant(row.recorded_at);
    if (age <= 0 || replaced.has(row.round_key) || row.target_ref === headSha || row.correlation_id.startsWith("backfill:") ||
        !resolution.spellings.includes(row.repo)) return [];
    const other = roundPr(row.payload_json, row.correlation_id);
    if (other === undefined || other === pr) return [];
    const paths: unknown = JSON.parse(row.changed_files_json);
    if (!isStringArray(paths)) throw new Error("Review round contains invalid changed files");
    return [{ key: row.round_key, pr: other, age, paths }];
  });
}

export function historyFacts(history: HistoryRead, change: Change, files: readonly ChangedFile[]) {
  const names = files.map((file) => [file.filename, file.previousFilename]
    .filter((path): path is string => path !== undefined && isProductionPath(path)));
  const changed = new Set(names.flat());
  const touching = earlierRounds(history, change)
    .filter((round) => round.age <= 60 * DAY && round.paths.some((path) => changed.has(path)));
  const hot = new Set(touching
    .filter((round) => history.readRows("review_finding", [round.key])
      .some((finding) => finding.assessment === "accepted" && finding.severity === "high"))
    .flatMap((round) => round.paths));
  return {
    prs30: new Set(touching.filter((round) => round.age <= 30 * DAY).map((round) => round.pr)).size,
    hot60: names.filter((paths) => paths.some((path) => hot.has(path))).length,
  };
}
