import { roundKeyPrNumbers } from "../query-review.ts";
import { resolveRepoSpellings } from "../repo-key.ts";
import { commitOf, prNumber } from "../report-rounds.ts";
import { isStringArray } from "../round/format.ts";
import type { HistoryRead } from "../types.ts";
import { isProductionPath, type ChangedFile } from "./diff-facts.ts";

const DAY = 86_400_000;

function instant(value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error("Review round contains an invalid time");
  return parsed;
}

type Change = Readonly<{
  repository: string; earlierNames: readonly string[]; headSha: string; pr: number | undefined; at: number;
}>;

// Payloads are large, so a round is kept without its own and read again by key for its number.
function smallRounds(history: HistoryRead, at: number) {
  const rounds = [];
  for (const row of history.iterateRows("review_round")) {
    const recordedAt = instant(row.recorded_at);
    if (recordedAt >= at) continue;
    rounds.push({
      key: row.round_key, repo: row.repo, label: row.correlation_id, target: row.target_ref, recordedAt,
      replaces: row.supersedes_round_key, files: at - recordedAt <= 60 * DAY ? row.changed_files_json : undefined,
    });
  }
  return rounds;
}

type Round = ReturnType<typeof smallRounds>[number];

/** Which of the repository's names each stored spelling stands for. */
function spellingNames({ repository, earlierNames }: Change, rounds: readonly Round[]) {
  const stored = [...new Set(rounds.map((round) => round.repo))];
  return new Map([repository, ...earlierNames].flatMap((name) => {
    const resolution = resolveRepoSpellings(name, stored, []);
    if (!resolution.ok) throw new Error("Repository name is ambiguous");
    return resolution.spellings.map((spelling) => [spelling, name.trim().toLowerCase()] as const);
  }));
}

function ownNumber(history: HistoryRead, key: string, label: string) {
  const [row] = history.readRows("review_round", [key]);
  if (!row) throw new Error("Review round replaces a round that is not stored");
  const recorded = (JSON.parse(row.payload_json) as { pr?: unknown }).pr ?? null;
  const named = new Set(roundKeyPrNumbers(key));
  return prNumber(recorded, label) ?? (named.size === 1 ? [...named][0]! : null);
}

/** A correction without a number takes the nearest replaced round's, and counts from the first round's time. */
function numbered(history: HistoryRead, round: Round, names: ReadonlyMap<string, string>, byKey: ReadonlyMap<string, Round>,
  unstored: Set<string>) {
  let pr = ownNumber(history, round.key, round.label);
  let { recordedAt } = round;
  for (let key = pr === null ? round.replaces : null; key !== null;) {
    const earlier = byKey.get(key);
    // One broken chain must not leave every answer without history, so only this round is left out.
    if (!earlier) {
      unstored.add(round.key);
      return { pr: null, recordedAt };
    }
    if (names.get(earlier.repo) === names.get(round.repo)) pr ??= ownNumber(history, earlier.key, earlier.label);
    recordedAt = Math.min(recordedAt, earlier.recordedAt);
    key = earlier.replaces;
  }
  return { pr, recordedAt };
}

/** Other pull requests' rounds that touched one of `changed`, excluding review-bot sweeps and replaced rounds. */
function touchingRounds(history: HistoryRead, change: Change, changed: ReadonlySet<string>) {
  const rounds = smallRounds(history, change.at);
  const names = spellingNames(change, rounds);
  const own = change.repository.trim().toLowerCase();
  const byKey = new Map(rounds.map((round) => [round.key, round]));
  const replaced = new Set(rounds.filter((round) => names.has(round.repo)).map((round) => round.replaces));
  const counted = rounds.flatMap((round) => {
    const name = names.get(round.repo);
    return name === undefined || round.files === undefined || replaced.has(round.key) ||
      commitOf(round.target) === change.headSha || round.label.startsWith("backfill:") ? [] : [{ round, name, files: round.files }];
  });
  const unstored = new Set<string>();
  // Stops at the first one found, so only a few payloads are read.
  const recentRound = counted.some(({ round, name }) => {
    const { pr, recordedAt } = numbered(history, round, names, byKey, unstored);
    return pr !== null && change.at - recordedAt <= 60 * DAY && !(name === own && pr === change.pr);
  });
  const touching = counted.flatMap(({ round, name, files }) => {
    const paths: unknown = JSON.parse(files);
    if (!isStringArray(paths)) throw new Error("Review round contains invalid changed files");
    if (!paths.some((path) => changed.has(path))) return [];
    const { pr, recordedAt } = numbered(history, round, names, byKey, unstored);
    const age = change.at - recordedAt;
    if (pr === null || age > 60 * DAY || (name === own && pr === change.pr)) return [];
    // A number belongs to the name it was recorded under.
    return [{ key: round.key, pullRequest: `${name}#${pr}`, age, paths }];
  });
  return { recentRound, touching, unstored: [...unstored] };
}

export function historyFacts(history: HistoryRead, change: Change, files: readonly ChangedFile[]) {
  const names = files.map((file) => [file.filename, file.previousFilename]
    .filter((path): path is string => path !== undefined && isProductionPath(path)));
  const { recentRound, touching, unstored } = touchingRounds(history, change, new Set(names.flat()));
  const hot = new Set(touching
    .filter((round) => history.readRows("review_finding", [round.key])
      .some((finding) => finding.assessment === "accepted" && finding.severity === "high"))
    .flatMap((round) => round.paths));
  return {
    prs30: new Set(touching.filter((round) => round.age <= 30 * DAY).map((round) => round.pullRequest)).size,
    hot60: names.filter((paths) => paths.some((path) => hot.has(path))).length,
    recentRound,
    unstored,
  };
}
