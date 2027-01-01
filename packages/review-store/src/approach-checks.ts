import type { DatabaseSync } from "node:sqlite";
import { parseReviewSeatId } from "@cairn/contract";
import type { ApproachRecord, ApproachRecorded } from "@cairn/contract/review-history-tools";
import type { ApproachCheck, SourceSnapshot } from "@cairn/contract/tracked-work";
import { exactTableExists } from "./judge-owner.ts";
import { changeOneReviewRow } from "./write-round.ts";

const table = "review_approach_check";
/** One row for each ticket a run names. The columns after the key are the same in every row of a run. */
const definition = `CREATE TABLE ${table} (
  run_id TEXT NOT NULL,
  ticket TEXT NOT NULL,
  seats_json TEXT NOT NULL,
  complete INTEGER NOT NULL,
  ended_at TEXT NOT NULL,
  PRIMARY KEY (run_id, ticket)
) STRICT, WITHOUT ROWID`;
const tableExists = (database: DatabaseSync) => exactTableExists(database, table, definition, "Approach check table is incompatible");

type Row = { run_id: string; ticket: string; seats_json: string; complete: number; ended_at: string };
export type ApproachWriteResult = ApproachRecorded | { readonly ok: false; readonly code: "RUN_CONFLICT"; readonly problems: string[] };

/** Writes every ticket of one run inside the caller's transaction; the first write adds the table. */
export function recordApproachWithin(database: DatabaseSync, { runId, tickets, seats, complete, endedAt, modelSettings }: ApproachRecord): ApproachWriteResult {
  if (!tableExists(database)) database.exec(definition);
  const payload = modelSettings === undefined ? seats : { seats, modelSettings };
  const rows = tickets.map((ticket) => [runId, ticket, JSON.stringify(payload), Number(complete), endedAt] as const);
  const stored = database.prepare(`SELECT run_id, ticket, seats_json, complete, ended_at FROM main.${table} WHERE run_id = ? ORDER BY ticket`).all(runId);
  if (stored.length > 0) {
    return JSON.stringify(stored.map((row) => Object.values(row))) === JSON.stringify(rows)
      ? { ok: true, status: "already_recorded", runId, tickets }
      : { ok: false, code: "RUN_CONFLICT", problems: [`run ${runId} is already recorded with different content`] };
  }
  for (const row of rows) changeOneReviewRow(database.prepare(`INSERT INTO main.${table} VALUES (?, ?, ?, ?, ?)`), ...row);
  return { ok: true, status: "recorded", runId, tickets };
}

/** Approved only when the run was complete and every asked seat approved. */
function checkOf({ run_id: runId, seats_json: json, complete, ended_at: at }: Row): ApproachCheck {
  const payload = JSON.parse(json) as ApproachRecord["seats"] | Pick<ApproachRecord, "seats" | "modelSettings">;
  const stored: Pick<ApproachRecord, "seats" | "modelSettings"> = Array.isArray(payload)
    ? { seats: payload } : payload;
  const { seats, modelSettings } = stored;
  const missing = seats.flatMap((seat) => {
    if ("word" in seat) return [];
    const identity = parseReviewSeatId(seat.seatId, "approach");
    return identity?.kind === "reviewer" && identity.optionalWithoutVerdict ? [{ seatId: seat.seatId, noWord: seat.noWord }] : [];
  });
  const asked = seats.length - missing.length;
  const requirements = seats.flatMap((seat) => "word" in seat && seat.word === "APPROVE WITH REQUIREMENTS"
    ? [{ seatId: seat.seatId, count: seat.requirements ?? "not-recorded" as const }] : []);
  const approved = seats.filter((seat) => "word" in seat && (seat.word === "APPROVE" || seat.word === "APPROVE WITH REQUIREMENTS")).length;
  const reviewers = seats.filter((seat) => seat.askedModel !== undefined || seat.askedEffort !== undefined || seat.observedModel !== undefined)
    .map(({ seatId, askedModel, askedEffort, observedModel }) => ({ seatId, ...(askedModel !== undefined && { askedModel }),
      ...(askedEffort !== undefined && { askedEffort }), ...(observedModel !== undefined && { observedModel }) }));
  return { runId, approved, asked, at, ...(modelSettings !== undefined && { modelSettings }),
    ...(reviewers.length > 0 && { reviewers }), ...(requirements.length > 0 && { requirements }), ...(missing.length > 0 && { missing }),
    result: complete !== 1 || asked === 0 || approved < asked ? "not-approved"
      : requirements.length > 0 ? "approved-with-requirements" : "approved" };
}

/** Each asked ticket's last check, by the time the run ended. */
export function queryLastApproachChecks(database: DatabaseSync, tickets: readonly string[]): SourceSnapshot<"reviews">["tickets"] {
  const rows = tickets.length === 0 || !tableExists(database) ? [] : database.prepare(`SELECT run_id, ticket, seats_json, complete, ended_at
    FROM main.${table} WHERE ticket IN (SELECT value FROM json_each(?)) ORDER BY ended_at, run_id`).all(JSON.stringify(tickets)) as Row[];
  const last = new Map(rows.map((row) => [row.ticket, checkOf(row)]));
  return tickets.map((ticket) => ({ ticket, check: last.get(ticket) ?? null }));
}
