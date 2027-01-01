import { GITHUB_HOST } from "@cairn/contract/config";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ReviewRoundInput } from "./round/format.ts";
import { countOrNotRead, readStoredRun } from "./panel-runs.ts";
import { commitOf } from "./report-rounds.ts";
import { heldSeatId, reviewSeatCompany, sameReviewer, uncounted } from "./review-count.ts";
import type { HistoryRow } from "./types.ts";

type StoredPayload = Pick<ReviewRoundInput, "runs" | "declinedHolds" | "roundVerdict"> &
  Partial<Pick<ReviewRoundInput, "pr" | "census" | "findings">>;

const REVIEW_DOCUMENT_SOURCE = "host:reviews.db";
const sha256 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const text = (value: string | number) => String(value).replace(/\s+/gu, " ").replace(/[\\|`*_~<>&[\]]/gu, "\\$&");
const list = (values: readonly (string | number)[]) => values.map(text).join(", ") || "None";
const repository = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/u;
const tableHeading = ["| Seat or reviewer | Company | Models | Own verdict | Effective verdict | Decline reason |",
  "| --- | --- | --- | --- | --- | --- |"];
const seatVerdict = (value: string) => value === "pass" ? "SHIP" : value === "block" ? "HOLD" : value;
const modelLabel = (id: string, effort?: string | null) => effort ? `${id} (${effort})` : id;
const proofField = (key: string, value: string | number) => `${key}: ${JSON.stringify(value)}`;

function reviewPath(database: DatabaseSync, repo: string, roundKey: string): string {
  const root = database.prepare(`WITH RECURSIVE lineage(round_key, repo, supersedes_round_key) AS (
      SELECT round_key, repo, supersedes_round_key FROM main.review_round WHERE round_key = ?
      UNION
      SELECT parent.round_key, parent.repo, parent.supersedes_round_key FROM main.review_round AS parent
      JOIN lineage ON parent.round_key = lineage.supersedes_round_key
    ) SELECT round_key, repo FROM lineage WHERE supersedes_round_key IS NULL`).get(roundKey);
  if (typeof root?.round_key !== "string" || typeof root.repo !== "string" || !repository.test(repo)) {
    throw new Error("Review publication requires a GitHub owner/repository");
  }
  const destinationRepo = (repository.test(root.repo) ? root.repo : repo).toLowerCase().replace("/.", "/_.");
  return `_global/${destinationRepo}/pr-reviews/${sha256(root.round_key)}-pr-review.md`;
}

function renderSeats(seats: readonly HistoryRow<"review_seat">[], { census = [], declinedHolds = [] }: StoredPayload,
  runs: readonly NonNullable<ReturnType<typeof readStoredRun>>[], count: ReturnType<typeof countOrNotRead>): string[] {
  const lines = ["", "## Seat verdicts", "", ...tableHeading];
  for (const seat of seats) {
    const company = reviewSeatCompany(seat.seat_id);
    const entry = census.find((candidate) => candidate.seatId === seat.seat_id);
    const fromRuns = runs.flatMap((run) => {
      const own = run.seats.find((entry) => entry.seatId === seat.seat_id)
        ?? run.seats.find((entry) => sameReviewer(entry.seatId, seat.seat_id));
      return own === undefined ? [] : [{ run, own }];
    });
    const observed = entry && "observedModel" in entry.outcome ? entry.outcome.observedModel : undefined;
    const models = fromRuns.map(({ own }) => modelLabel(own.observedModel ?? own.askedModel, own.askedEffort));
    const model = [...new Set(models)].join(", ") || (observed ? modelLabel(observed, entry?.askedEffort) : "Unknown");
    const holds = fromRuns.filter(({ own }) => own.verdict === "HOLD");
    const reasons = holds.map(({ run, own }) => declinedHolds.find((hold) =>
      hold.machine === run.machine && hold.runId === run.runId &&
      heldSeatId(run.seats, hold.reviewer) === own.seatId)?.reason);
    const own = holds.length > 0 ? "HOLD" : fromRuns.some(({ own }) => own.verdict === "SHIP") ? "SHIP" : seatVerdict(seat.verdict);
    const declined = own === "HOLD" && reasons.length > 0 && reasons.every((reason) => reason !== undefined);
    lines.push(`| ${[seat.seat_id, company ?? "Unknown", model, own, declined ? "declined" : own, reasons.filter(Boolean).join(", ")].map(text).join(" | ")} |`);
  }
  if (count.reviewers.length > 0) {
    lines.push("", "## Counted reviewers", "", ...tableHeading);
    for (const voter of count.reviewers) {
      lines.push(`| ${[voter.reviewer, voter.company ?? "Unknown", voter.models.join(", "), voter.own, voter.effective, voter.reasons.join(", ")].map(text).join(" | ")} |`);
    }
  }
  return lines;
}

function renderFindings(findings: ReviewRoundInput["findings"]): string[] {
  const lines: string[] = [];
  for (const [heading, assessments] of [
    ["Accepted findings", ["accepted"]], ["False positives and hallucinations", ["false_positive", "hallucination"]],
    ["Unadjudicated findings", ["unadjudicated"]],
  ] as const) {
    const selected = findings.filter((finding) => (assessments as readonly string[]).includes(finding.assessment ?? "unadjudicated"));
    lines.push("", `## ${heading}`, "");
    if (selected.length === 0) lines.push("None.");
    for (const finding of selected) {
      lines.push(`- **${text(finding.severity)}** ${text(finding.summary)}`,
        `  - Assessment ${text(finding.assessment ?? "unadjudicated")}. Critical ${finding.critical === true ? "yes" : "no"}. Touches ${list(finding.touches ?? [])}.`,
        `  - Found by ${text(finding.foundBy)}. Corroborated by ${list(finding.corroboratedBy)}. Locations ${list(finding.locations)}.`,
        ...(finding.reason === undefined ? [] : [`  - Reason ${text(finding.reason)}`]));
    }
  }
  return lines;
}

export function renderAidbPrReview(database: DatabaseSync, round: HistoryRow<"review_round">, seats: readonly HistoryRow<"review_seat">[],
  required: Parameters<typeof countOrNotRead>[2]) {
  const { round_key: roundKey, repo, correlation_id: correlationId, target_ref: targetRef, recorded_at: recordedAt,
    review_service_version: version } = round;
  // A delayed retry of a superseded write must never replace its correction.
  if (database.prepare("SELECT 1 FROM main.review_round WHERE supersedes_round_key = ?").get(roundKey)) return undefined;
  const path = reviewPath(database, repo, roundKey);
  const payload = JSON.parse(round.payload_json) as StoredPayload;
  const { pr, runs = [], findings = [], roundVerdict } = payload;
  const runId = runs[0]?.runId ?? correlationId;
  const storedRuns = runs.map(({ machine, runId }) => {
    const stored = readStoredRun(database, machine, runId);
    if (stored === undefined) throw new Error("Review publication could not read the recorded panel run");
    return stored;
  });
  const [storedRun] = storedRuns;
  const count = storedRun === undefined ? uncounted("not-recorded", "No stored panel run")
    : countOrNotRead(database, storedRun, required);
  if (count.result === "not-read") throw new Error(`Review count could not be read: ${count.missing.join(", ")}`);
  const result = storedRun === undefined && roundVerdict !== undefined ? (roundVerdict === "SHIP" ? "passed" : "held") : count.result;
  const lines = [
    "---", "kind: pr-review", proofField("repo", repo), ...(pr === undefined ? [] : [proofField("pr", pr)]),
    proofField("commit", targetRef), proofField("round_key", roundKey), proofField("run_id", correlationId),
    ...(version == null ? [] : [proofField("review_service_version", version)]),
    proofField("result", result), proofField("recorded_at", recordedAt), `source: ${REVIEW_DOCUMENT_SOURCE}`, "---",
    "", `# PR review for ${text(repo)}`, "",
    ...(pr === undefined ? [] : [`- PR [#${pr}](https://${GITHUB_HOST}/${repo}/pull/${pr})`]),
    `- Commit ${text(commitOf(targetRef))}`, `- Review service version ${text(version ?? "Not recorded")}`,
    `- reviews.db round key ${text(roundKey)}`, `- reviews.db run ID ${text(runId)} (correlation ID ${text(correlationId)})`,
    ...(runs.length > 0 ? [`- Panel runs ${list(runs.map((entry) => `${entry.machine}/${entry.runId}`))}`] : []),
    "", "## Counted result", "", `- Result ${result}`,
    `- Own votes ${count.own.ship} ship, ${count.own.hold} hold`, `- Counted votes ${count.counted.ship} ship, ${count.counted.hold} hold`,
    `- Open holds ${list(count.openHolds.map((hold) => `${hold.reviewer} (${hold.machine}/${hold.runId})`))}`,
    `- Missing ${list(count.missing)}`,
  ];
  lines.push(...renderSeats(seats, payload, storedRuns, count), ...renderFindings(findings));
  const markdown = lines.join("\n") + "\n";
  return { path, markdown, sha256: sha256(markdown) };
}
