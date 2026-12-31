import { GITHUB_HOST } from "@cairn/contract/config";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isObject, type ReviewRoundInput } from "./round/format.ts";
import { countOrNotRead, readStoredRun } from "./panel-runs.ts";
import { commitOf } from "./report-rounds.ts";
import { reviewSeatCompany, sameReviewer, uncounted } from "./review-count.ts";
import type { HistoryRow } from "./types.ts";

export type AidbReviewPublication =
  | Readonly<{ status: "published"; path: string; sha256: string; publishedAt: string }>
  | Readonly<{ status: "failed"; error: string; attemptedAt: string }>;

export function recordAidbPublication(database: DatabaseSync, roundKey: string, publication: AidbReviewPublication): void {
  database.exec(`CREATE TABLE IF NOT EXISTS review_aidb_publication (
    round_key TEXT PRIMARY KEY REFERENCES review_round(round_key) ON DELETE CASCADE,
    receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json))
  ) STRICT`);
  database.prepare(`INSERT INTO review_aidb_publication VALUES (?, ?)
    ON CONFLICT (round_key) DO UPDATE SET receipt_json = excluded.receipt_json`).run(roundKey, JSON.stringify(publication));
}

type StoredPayload = Pick<ReviewRoundInput, "runs" | "declinedHolds" | "roundVerdict"> &
  Partial<Pick<ReviewRoundInput, "pr" | "census" | "findings">>;

function parseReceipt(json: string): AidbReviewPublication {
  const receipt: unknown = JSON.parse(json);
  if (isObject(receipt)) {
    if (receipt.status === "published" && typeof receipt.path === "string" && typeof receipt.sha256 === "string"
        && /^[0-9a-f]{64}$/u.test(receipt.sha256) && typeof receipt.publishedAt === "string") {
      return { status: receipt.status, path: receipt.path, sha256: receipt.sha256, publishedAt: receipt.publishedAt };
    }
    if (receipt.status === "failed" && typeof receipt.error === "string" && typeof receipt.attemptedAt === "string") {
      return { status: receipt.status, error: receipt.error, attemptedAt: receipt.attemptedAt };
    }
  }
  throw new Error("Invalid stored AIDB review receipt");
}

export function aidbReviewFields(database: DatabaseSync, round: HistoryRow<"review_round">, payload: unknown) {
  const exists = database.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = 'review_aidb_publication' AND type = 'table'").get();
  const receipt = exists && database.prepare("SELECT receipt_json FROM main.review_aidb_publication WHERE round_key = ?").get(round.round_key);
  const first: unknown = isObject(payload) && Array.isArray(payload.runs) ? payload.runs[0] : undefined;
  const runId = isObject(first) && typeof first.runId === "string" ? first.runId : undefined;
  return {
    ...(runId === undefined ? {} : { runId }),
    ...(round.review_service_version == null ? {} : { reviewServiceVersion: round.review_service_version }),
    ...(typeof receipt?.receipt_json === "string" ? { aidbReview: parseReceipt(receipt.receipt_json) } : {}),
  };
}

const REVIEW_DOCUMENT_SOURCE = "host:reviews.db";
const sha256 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const text = (value: string | number) => String(value).replace(/\s+/gu, " ").replace(/[\\|`*_~<>&[\]]/gu, "\\$&");
const list = (values: readonly (string | number)[]) => values.map(text).join(", ") || "None";
const repository = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
const tableHeading = [
  "| Seat or reviewer | Company | Models | Own verdict | Effective verdict | Decline reason |",
  "| --- | --- | --- | --- | --- | --- |",
];
const proofField = (key: string, value: string | number) => `${key}: ${JSON.stringify(value)}`;

function reviewPath(database: DatabaseSync, repo: string, roundKey: string): string {
  const root = database.prepare(`WITH RECURSIVE lineage(round_key, repo, supersedes_round_key) AS (
      SELECT round_key, repo, supersedes_round_key FROM main.review_round WHERE round_key = ?
      UNION
      SELECT parent.round_key, parent.repo, parent.supersedes_round_key FROM main.review_round AS parent
      JOIN lineage ON parent.round_key = lineage.supersedes_round_key
    ) SELECT round_key, repo FROM lineage WHERE supersedes_round_key IS NULL`).get(roundKey);
  if (typeof root?.round_key !== "string" || typeof root.repo !== "string" ||
      !repository.test(root.repo) || !repository.test(repo)) {
    throw new Error("Review publication requires a GitHub owner/repository");
  }
  return `_global/${root.repo.toLowerCase()}/pr-reviews/${sha256(root.round_key)}-pr-review.md`;
}

function renderSeats(seats: readonly HistoryRow<"review_seat">[], { census = [], declinedHolds = [] }: StoredPayload,
  storedRun: ReturnType<typeof readStoredRun>, count: ReturnType<typeof countOrNotRead>): string[] {
  const lines = ["", "## Seat verdicts", "", ...tableHeading];
  for (const seat of seats) {
    const company = reviewSeatCompany(seat.seat_id);
    const fromRun = storedRun?.seats.find((entry) => sameReviewer(entry.seatId, seat.seat_id));
    const outcome = census.find((entry) => entry.seatId === seat.seat_id)?.outcome;
    const models = [fromRun?.askedModel, fromRun?.observedModel, outcome && "observedModel" in outcome ? outcome.observedModel : undefined];
    const model = [...new Set(models)].filter((name) => name !== undefined).join(", ");
    const reason = declinedHolds.find((hold) => sameReviewer(hold.reviewer, seat.seat_id))?.reason;
    const own = fromRun?.verdict ?? (seat.verdict === "pass" ? "SHIP" : seat.verdict === "block" ? "HOLD" : seat.verdict);
    lines.push(`| ${[seat.seat_id, company ?? "Unknown", model || "Unknown", own, reason === undefined ? own : "declined", reason ?? ""].map(text).join(" | ")} |`);
  }
  if (count.reviewers.length > 0) {
    lines.push("", "## Counted reviewers", "", ...tableHeading);
    for (const voter of count.reviewers) {
      lines.push(`| ${[voter.reviewer, voter.company, voter.models.join(", "), voter.own, voter.effective, voter.reasons.join(", ")].map(text).join(" | ")} |`);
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
  const [run] = runs;
  const runId = run?.runId ?? correlationId;
  const storedRun = run === undefined ? undefined : readStoredRun(database, run.machine, run.runId);
  if (run && !storedRun) throw new Error("Review publication could not read the recorded panel run");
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
  lines.push(...renderSeats(seats, payload, storedRun, count), ...renderFindings(findings));
  const markdown = lines.join("\n") + "\n";
  return { path, markdown, sha256: sha256(markdown) };
}
