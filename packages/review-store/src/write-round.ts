import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { normalizeAskedEffort } from "./round/format.ts";
import { REVIEW_SERVICE_VERSION } from "./version.ts";
import type { projectValidatedReviewRound } from "./round/projection.ts";

type Projection = Extract<ReturnType<typeof projectValidatedReviewRound>, { ok: true }>;

export function changeOneReviewRow(statement: StatementSync, ...values: SQLInputValue[]): void {
  const { changes } = statement.run(...values);
  if (changes !== 1 && changes !== 1n) throw new Error("SQLite skipped a review row");
}

export function insertReviewRound(database: DatabaseSync, projection: Projection, timestamp: string): void {
  const { round, roundKey: key, payloadJson, comparison, events, findings } = projection;
  const insertRound = database.prepare(`INSERT INTO review_round
    (round_key, correlation_id, repo, target_ref, version, selected_seat_ids_json, expected_seats,
      supersedes_round_key, recorded_at, adjudicator, comparable, comparability_reason, changed_files_json,
      payload_json, disposition, disposition_reason, surviving_requirements, warned_family_ids_json,
      review_service_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  changeOneReviewRow(insertRound,
    key, round.correlationId, round.repo, round.targetRef, round.version ?? null,
    round.selectedSeatIds === undefined ? null : JSON.stringify(round.selectedSeatIds),
    round.expectedSeats ?? null, round.supersedesRoundKey ?? null, timestamp, round.adjudicator ?? "claude-code",
    Number(comparison.comparable), comparison.reason, JSON.stringify(round.changedFiles), payloadJson,
    round.disposition ?? null, round.dispositionReason ?? null, round.survivingRequirements ?? null,
    round.warnedFamilyIds === undefined ? null : JSON.stringify([...round.warnedFamilyIds].sort((left, right) => left.localeCompare(right))),
    round.reviewServiceVersion === undefined ? REVIEW_SERVICE_VERSION : round.reviewServiceVersion,
  );

  const insertEvent = database.prepare(`INSERT INTO review_event
    (round_key, ordinal, component, seat_id, verdict, event_json) VALUES (?, ?, ?, ?, ?, ?)`);
  for (const [ordinal, event] of events.entries()) {
    const seatId = event.component.startsWith("critic:") ? event.component.slice("critic:".length) : null;
    changeOneReviewRow(insertEvent, key, ordinal, event.component, seatId, event.verdict, JSON.stringify(event));
  }

  insertSeats(database, projection);
  const insertFinding = database.prepare(`INSERT INTO review_finding
    (round_key, finding_id, assessment, severity, summary, found_by, locations_json, warned_family_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertSource = database.prepare(`INSERT INTO review_finding_source
    (round_key, finding_id, seat_id, role) VALUES (?, ?, ?, ?)`);
  for (const finding of findings) {
    changeOneReviewRow(
      insertFinding, key, finding.id, finding.assessment, finding.severity, finding.summary, finding.foundBy,
      JSON.stringify(finding.locations), finding.warnedFamilyId,
    );
    for (const source of finding.sources) changeOneReviewRow(insertSource, key, finding.id, source.seatId, source.role);
  }
}

function insertSeats(database: DatabaseSync, { round, roundKey: key, events }: Projection): void {
  const insertSeat = database.prepare(`INSERT INTO review_seat
    (round_key, seat_id, outcome_status, verdict, attribution, inspected_json, usage_json, cost_usd,
      started_at, duration_ms, duration_source, timed_out, has_inspected_scope, charges_model_quality,
      in_model_hit_rate, excluded_from_integrity, charges_harness, asked_effort)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const census of round.census) {
    const event = events.find((candidate) => candidate.component === `critic:${census.seatId}`);
    const score = event?.detail?.score;
    if (event === undefined || score === undefined) throw new Error(`Missing review event score for seat ${census.seatId}`);
    const usage = "usage" in census.outcome ? census.outcome.usage : null;
    const cost = usage?.costUnavailable != null ? null : census.costUsd ?? (usage?.pool === "dollars" ? usage.costUsd : null) ?? null;
    changeOneReviewRow(
      insertSeat, key, census.seatId, census.outcome.status, event.verdict, event.attribution ?? null, JSON.stringify(census.inspected),
      usage === null ? null : JSON.stringify(usage), cost, census.startedAt ?? null, census.durationMs ?? null,
      census.durationSource ?? null, census.timedOut === undefined ? null : Number(census.timedOut),
      Number(census.inspected.length > 0), Number(score.chargesModelQuality), Number(score.inModelHitRate),
      Number(score.excludedFromIntegrity), Number(score.chargesHarness), normalizeAskedEffort(census.askedEffort),
    );
  }
}
