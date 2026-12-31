import type { DatabaseSync } from "node:sqlite";
import { ReviewHistoryError } from "./history-path.ts";
import { verifyRevisionFiveDdl } from "./revision-five-ddl.ts";

type Storage = "text" | "integer" | "real" | "blob";
type Column = Storage | `nullable ${Storage}`;
export type Table = { readonly key: readonly string[]; readonly columns: Readonly<Record<string, Column>> };

function defineTables<const Tables extends Readonly<Record<string, Table>>>(tables: Tables): Tables {
  return tables;
}

export const historySchema = defineTables({
  review_cluster_disposition: {
    key: ["repo", "cluster_key"],
    columns: {
      repo: "text", cluster_key: "text", identity_key_version: "text", action: "text",
      applied_remedy: "nullable text", failed_fix_history_json: "nullable text",
      dismissal_reason: "nullable text",
      dismissal_expires_at: "nullable text", dismissed_at: "nullable text",
      severity_class: "nullable text",
      family_label: "nullable text", recorded_at: "text",
    },
  },
  review_event: {
    key: ["round_key", "ordinal"],
    columns: {
      round_key: "text", ordinal: "integer", component: "text",
      seat_id: "nullable text", verdict: "text",
      event_json: "text",
    },
  },
  review_finding: {
    key: ["round_key", "finding_id"],
    columns: {
      round_key: "text", finding_id: "text", assessment: "text", severity: "text",
      summary: "text",
      found_by: "text", locations_json: "text", warned_family_id: "nullable text",
    },
  },
  review_finding_identity_run: {
    key: ["round_key"],
    columns: {
      round_key: "text", matcher_version: "text", computed_at: "text",
      candidate_pair_count: "integer",
    },
  },
  review_finding_judgment: {
    key: ["round_key", "finding_id", "judge_version"],
    columns: {
      round_key: "text", finding_id: "text", judge_version: "text",
      ruleset_version: "text", reasoning: "text",
      confidence: "real", rank: "integer", route: "text", reason: "text",
      evidence_ids_json: "text",
      recorded_at: "text",
    },
  },
  review_finding_pair: {
    key: ["round_key", "finding_low", "finding_high"],
    columns: {
      round_key: "text", finding_low: "text", finding_high: "text", verdict: "text",
      reason: "nullable text",
      matcher_version: "text", computed_at: "text",
    },
  },
  review_finding_routing: {
    key: ["decision_id"],
    columns: {
      decision_id: "integer", round_key: "text", finding_id: "text", route: "text",
      recommended_route: "text",
      reason_code: "text", judge_version: "text", ruleset_version: "text",
      router_version: "text",
      recorded_at: "text", actor: "text", operation: "text",
      judge_run_id: "nullable text",
    },
  },
  review_finding_source: {
    key: ["round_key", "finding_id", "seat_id"],
    columns: {
      round_key: "text", finding_id: "text", seat_id: "text", role: "text",
    },
  },
  review_judge_run: {
    key: ["judge_run_id"],
    columns: {
      judge_run_id: "text", round_key: "text", model: "text", effort: "text",
      cost_usd: "real",
      cost_status: "text", cost_unavailable: "nullable text", status: "text",
      failure_code: "nullable text",
      message: "text", recorded_at: "text", updated_at: "text",
    },
  },
  review_legacy_batch: {
    key: ["batch_id"],
    columns: {
      batch_id: "integer", created_at: "text", basis_volume: "nullable integer",
      superseded_by: "nullable integer",
      superseded_at: "nullable text",
    },
  },
  review_legacy_batch_transition: {
    key: ["transition_id"],
    columns: {
      transition_id: "integer", from_batch: "integer", to_batch: "integer",
      at: "text", kind: "text",
      accepted_widening_json: "text", accepted_dropped_seats_json: "text",
      accepted_shortfall_json: "text",
    },
  },
  review_legacy_declared_total: {
    key: ["batch_id", "source_path", "seat_id"],
    columns: {
      batch_id: "integer", source_path: "text", seat_id: "text", source_label: "text",
      reviews: "integer",
      hits: "integer", misses: "nullable integer", false_positives: "integer",
      hallucinations: "integer",
      unreachable: "integer",
    },
  },
  review_legacy_import: {
    key: ["batch_id", "source_path"],
    columns: {
      batch_id: "integer", source_path: "text", content_sha256: "text",
      imported_at: "text",
      parsed_row_count: "integer",
    },
  },
  review_legacy_reconciliation: {
    key: ["batch_id", "seat_id"],
    columns: {
      batch_id: "integer", seat_id: "text", source_path: "text",
      declared_json: "text", observed_json: "text",
      delta_json: "text", status: "text",
    },
  },
  review_legacy_row: {
    key: ["batch_id", "row_key"],
    columns: {
      batch_id: "integer", row_key: "text", logical_key: "text", ordinal: "integer",
      fingerprint: "text",
      source_path: "text", source_line: "integer", review_date: "text",
      pr_label: "text",
      correlation_id: "nullable text", repo: "text", source_label: "text",
      seat_id: "text", outcome_status: "text",
      hits: "nullable integer", misses: "nullable integer",
      false_positives: "nullable integer",
      hallucinations: "nullable integer", unreachable: "nullable integer",
      notes: "text",
      corroboration_state: "text", extraction_confidence: "text",
      extraction_reason: "text",
      provenance_only: "integer", counts_as_review: "integer",
      counts_toward_totals: "integer",
      cost_status: "text", cost_usd: "nullable real", usage_json: "nullable text",
    },
  },
  review_round: {
    key: ["round_key"],
    columns: {
      round_key: "text", correlation_id: "text", repo: "text", target_ref: "text",
      version: "nullable integer",
      selected_seat_ids_json: "nullable text", expected_seats: "nullable integer",
      supersedes_round_key: "nullable text", recorded_at: "text", adjudicator: "text",
      comparable: "integer",
      comparability_reason: "text", changed_files_json: "text", payload_json: "text",
      disposition: "nullable text",
      disposition_reason: "nullable text", surviving_requirements: "nullable text",
      warned_family_ids_json: "nullable text",
    },
  },
  review_seat: {
    key: ["round_key", "seat_id"],
    columns: {
      round_key: "text", seat_id: "text", outcome_status: "text", verdict: "text",
      attribution: "nullable text",
      inspected_json: "text", usage_json: "nullable text", cost_usd: "nullable real",
      started_at: "nullable text",
      duration_ms: "nullable integer", duration_source: "nullable text",
      timed_out: "nullable integer",
      has_inspected_scope: "integer", charges_model_quality: "integer",
      in_model_hit_rate: "integer",
      excluded_from_integrity: "integer", charges_harness: "integer",
    },
  },
});

const metadata = { key: ["key"], columns: { key: "text", value: "text" } } as const;

export const revision5Schema = defineTables({
  ...historySchema,
  store_meta: metadata,
  review_round: {
    ...historySchema.review_round,
    columns: {
      ...historySchema.review_round.columns,
      risk_score: "nullable real", risk_tier: "nullable integer", risk_context_json: "nullable text",
      review_service_version: "nullable text",
    },
  },
  review_seat: {
    ...historySchema.review_seat,
    columns: {
      ...historySchema.review_seat.columns,
      asked_effort: "nullable text",
    },
  },
  review_verdict_run: {
    key: ["run_id"],
    columns: { run_id: "text", snapshot_json: "text" },
  },
  review_final_verdict: {
    key: ["round_key"],
    columns: {
      round_key: "text", run_id: "text", verdict: "text", degraded: "integer", artifacts_complete: "integer",
    },
  },
  review_publication_intent: {
    key: ["round_key"],
    columns: { round_key: "text", status_id: "nullable text", comment_id: "nullable text" },
  },
  review_panel_proof: {
    key: ["run_id"],
    columns: { run_id: "text", proof_json: "text" },
  },
  review_publication_attempt: {
    key: ["round_key", "step"],
    columns: { round_key: "text", step: "text", owner_pid: "nullable integer", status_cutoff_ms: "nullable integer" },
  },
});

/** The revisions this build changes by itself when it opens the history. An update from one of them saves the history first. */
export const REVIEW_HISTORY_CHANGED_FROM: readonly string[] = ["2", "5"];

/** The newest revision this build reads and writes; revision 2 is still read. */
export const REVIEW_HISTORY_REVISION = "5";

export function hasReviewSeatAskedEffortColumn(database: DatabaseSync): boolean {
  const columns = database.prepare("SELECT name FROM pragma_table_info('review_seat', 'main')").all();
  return columns.some((column) => column.name === "asked_effort");
}

export function ensureReviewSeatAskedEffortColumn(database: DatabaseSync): void {
  if (hasReviewSeatAskedEffortColumn(database)) return;
  database.exec("ALTER TABLE main.review_seat ADD COLUMN asked_effort TEXT");
}

export function hasReviewRoundServiceVersionColumn(database: DatabaseSync): boolean {
  const columns = database.prepare("SELECT name FROM pragma_table_info('review_round', 'main')").all();
  return columns.some((column) => column.name === "review_service_version");
}

export function ensureReviewRoundServiceVersionColumn(database: DatabaseSync): void {
  if (hasReviewRoundServiceVersionColumn(database)) return;
  database.exec("ALTER TABLE main.review_round ADD COLUMN review_service_version TEXT");
}

/** Revision 2 round columns for a store whose writer already added review_service_version. */
export function historyRoundTableWithServiceVersion(): Table {
  return {
    key: historySchema.review_round.key,
    columns: { ...historySchema.review_round.columns, review_service_version: "nullable text" },
  };
}

/** Revision 5 round columns for a store written before review_service_version existed. */
export function reviewRoundTableWithoutServiceVersion(): Table {
  return {
    key: revision5Schema.review_round.key,
    columns: Object.fromEntries(Object.entries(revision5Schema.review_round.columns)
      .filter(([column]) => column !== "review_service_version")),
  };
}

export function verifySchema(database: DatabaseSync): "2" | typeof REVIEW_HISTORY_REVISION {
  const table = database.prepare("SELECT type FROM pragma_table_list(?) WHERE schema = 'main'");
  const columns = database.prepare("SELECT name, pk, upper(type) AS type, [notnull] AS required FROM pragma_table_info(?, 'main')");
  const verify = (name: string, expectedKey: readonly string[], expectedColumns: Readonly<Record<string, string>>) => {
    const actual = columns.all(name);
    const key = actual.filter((column) => Number(column.pk) > 0)
      .sort((left, right) => Number(left.pk) - Number(right.pk)).map((column) => column.name);
    const declared = new Map(actual.map((column) => [column.name, column]));
    const askedEffort = name === "review_seat" ? declared.get("asked_effort") : undefined;
    const serviceVersion = name === "review_round" ? declared.get("review_service_version") : undefined;
    if (table.get(name)?.type !== "table" || key.length !== expectedKey.length ||
        expectedKey.some((column, index) => key[index] !== column) ||
        (askedEffort !== undefined && askedEffort.type !== "TEXT") ||
        (serviceVersion !== undefined && serviceVersion.type !== "TEXT") ||
        Object.entries(expectedColumns).some(([column, storage]) => {
          const definition = declared.get(column);
          if (definition === undefined && ((name === "review_seat" && column === "asked_effort") ||
            (name === "review_round" && column === "review_service_version"))) return false;
          return definition?.type !== storage.replace("nullable ", "").toUpperCase() ||
            (!storage.startsWith("nullable ") && !expectedKey.includes(column) && definition.required !== 1);
        })) {
      throw new ReviewHistoryError("incompatible", `Review history table ${name} is incompatible`);
    }
  };

  verify("store_meta", metadata.key, metadata.columns);
  const revision = database.prepare("SELECT value, typeof(value) AS storage FROM main.store_meta WHERE key = ?").all("schema_revision");
  const value = revision[0]?.value;
  if (revision.length !== 1 || (value !== "2" && value !== REVIEW_HISTORY_REVISION) || revision[0]?.storage !== "text") {
    throw new ReviewHistoryError("incompatible", "Review history schema revision is unsupported");
  }
  const schema = value === REVIEW_HISTORY_REVISION ? revision5Schema : historySchema;
  for (const [name, { key, columns: expected }] of Object.entries(schema)) verify(name, key, expected);
  if (value === REVIEW_HISTORY_REVISION) verifyRevisionFiveDdl(database);
  return value;
}
