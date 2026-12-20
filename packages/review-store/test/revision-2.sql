CREATE TABLE review_cluster_disposition (repo TEXT NOT NULL, cluster_key TEXT NOT NULL, identity_key_version TEXT NOT NULL, action TEXT NOT NULL,
  applied_remedy TEXT, failed_fix_history_json TEXT, dismissal_reason TEXT, dismissal_expires_at TEXT, dismissed_at TEXT, severity_class TEXT,
  family_label TEXT, recorded_at TEXT NOT NULL, PRIMARY KEY (repo, cluster_key));
CREATE TABLE review_event (round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE, ordinal INTEGER NOT NULL, component TEXT NOT NULL, seat_id TEXT, verdict TEXT NOT NULL,
  event_json TEXT NOT NULL, PRIMARY KEY (round_key, ordinal));
CREATE TABLE review_finding (round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE, finding_id TEXT NOT NULL, assessment TEXT NOT NULL, severity TEXT NOT NULL, summary TEXT NOT NULL,
  found_by TEXT NOT NULL, locations_json TEXT NOT NULL, warned_family_id TEXT, PRIMARY KEY (round_key, finding_id));
CREATE TABLE review_finding_identity_run (round_key TEXT, matcher_version TEXT NOT NULL, computed_at TEXT NOT NULL, candidate_pair_count INTEGER NOT NULL,
  PRIMARY KEY (round_key));
CREATE TABLE review_finding_judgment (round_key TEXT NOT NULL, finding_id TEXT NOT NULL, judge_version TEXT NOT NULL, ruleset_version TEXT NOT NULL,
  reasoning TEXT NOT NULL, confidence REAL NOT NULL, rank INTEGER NOT NULL, route TEXT NOT NULL, reason TEXT NOT NULL, evidence_ids_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL, PRIMARY KEY (round_key, finding_id, judge_version));
CREATE TABLE review_finding_pair (round_key TEXT NOT NULL, finding_low TEXT NOT NULL, finding_high TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT,
  matcher_version TEXT NOT NULL, computed_at TEXT NOT NULL, PRIMARY KEY (round_key, finding_low, finding_high));
CREATE TABLE review_finding_routing (decision_id INTEGER, round_key TEXT NOT NULL, finding_id TEXT NOT NULL, route TEXT NOT NULL,
  recommended_route TEXT NOT NULL, reason_code TEXT NOT NULL, judge_version TEXT NOT NULL, ruleset_version TEXT NOT NULL, router_version TEXT NOT NULL,
  recorded_at TEXT NOT NULL, actor TEXT NOT NULL, operation TEXT NOT NULL, judge_run_id TEXT, PRIMARY KEY (decision_id));
CREATE TABLE review_finding_source (round_key TEXT NOT NULL, finding_id TEXT NOT NULL, seat_id TEXT NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY (round_key, finding_id, seat_id),
  FOREIGN KEY (round_key, finding_id) REFERENCES review_finding(round_key, finding_id) ON DELETE CASCADE,
  FOREIGN KEY (round_key, seat_id) REFERENCES review_seat(round_key, seat_id) ON DELETE CASCADE);
CREATE TABLE review_judge_run (judge_run_id TEXT, round_key TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, cost_usd REAL NOT NULL,
  cost_status TEXT NOT NULL, cost_unavailable TEXT, status TEXT NOT NULL, failure_code TEXT, message TEXT NOT NULL, recorded_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, PRIMARY KEY (judge_run_id));
CREATE TABLE review_legacy_batch (
  batch_id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  basis_volume INTEGER,
  superseded_by INTEGER,
  superseded_at TEXT,
  FOREIGN KEY (superseded_by) REFERENCES review_legacy_batch(batch_id)
);
CREATE INDEX review_legacy_batch_active
  ON review_legacy_batch (superseded_by, batch_id);
CREATE UNIQUE INDEX review_legacy_batch_single_active
  ON review_legacy_batch ((1)) WHERE superseded_by IS NULL;

CREATE TABLE review_legacy_batch_transition (
  transition_id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_batch INTEGER NOT NULL,
  to_batch INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('supersede', 'reactivate')),
  accepted_widening_json TEXT NOT NULL,
  accepted_dropped_seats_json TEXT NOT NULL DEFAULT '[]',
  accepted_shortfall_json TEXT NOT NULL DEFAULT '[]',
  FOREIGN KEY (from_batch) REFERENCES review_legacy_batch(batch_id),
  FOREIGN KEY (to_batch) REFERENCES review_legacy_batch(batch_id)
);
CREATE TRIGGER review_legacy_batch_transition_append_only_update
BEFORE UPDATE ON review_legacy_batch_transition
BEGIN
  SELECT RAISE(ABORT, 'legacy batch transitions are append-only');
END;
CREATE TRIGGER review_legacy_batch_transition_append_only_delete
BEFORE DELETE ON review_legacy_batch_transition
BEGIN
  SELECT RAISE(ABORT, 'legacy batch transitions are append-only');
END;
CREATE TABLE review_legacy_declared_total (batch_id INTEGER NOT NULL, source_path TEXT NOT NULL, seat_id TEXT NOT NULL, source_label TEXT NOT NULL,
  reviews INTEGER NOT NULL, hits INTEGER NOT NULL, misses INTEGER, false_positives INTEGER NOT NULL, hallucinations INTEGER NOT NULL,
  unreachable INTEGER NOT NULL, PRIMARY KEY (batch_id, source_path, seat_id));
CREATE TABLE review_legacy_import (batch_id INTEGER NOT NULL, source_path TEXT NOT NULL, content_sha256 TEXT NOT NULL, imported_at TEXT NOT NULL,
  parsed_row_count INTEGER NOT NULL, PRIMARY KEY (batch_id, source_path));
CREATE TABLE review_legacy_reconciliation (batch_id INTEGER NOT NULL, seat_id TEXT NOT NULL, source_path TEXT NOT NULL, declared_json TEXT NOT NULL,
  observed_json TEXT NOT NULL, delta_json TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (batch_id, seat_id));
CREATE TABLE review_legacy_row (batch_id INTEGER NOT NULL, row_key TEXT NOT NULL, logical_key TEXT NOT NULL, ordinal INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, source_path TEXT NOT NULL, source_line INTEGER NOT NULL, review_date TEXT NOT NULL, pr_label TEXT NOT NULL,
  correlation_id TEXT, repo TEXT NOT NULL, source_label TEXT NOT NULL, seat_id TEXT NOT NULL, outcome_status TEXT NOT NULL, hits INTEGER, misses INTEGER,
  false_positives INTEGER, hallucinations INTEGER, unreachable INTEGER, notes TEXT NOT NULL, corroboration_state TEXT NOT NULL,
  extraction_confidence TEXT NOT NULL, extraction_reason TEXT NOT NULL, provenance_only INTEGER NOT NULL, counts_as_review INTEGER NOT NULL,
  counts_toward_totals INTEGER NOT NULL, cost_status TEXT NOT NULL, cost_usd REAL, usage_json TEXT, PRIMARY KEY (batch_id, row_key));
CREATE TABLE review_round (round_key TEXT, correlation_id TEXT NOT NULL, repo TEXT NOT NULL, target_ref TEXT NOT NULL, version INTEGER,
  selected_seat_ids_json TEXT, expected_seats INTEGER, supersedes_round_key TEXT REFERENCES review_round(round_key), recorded_at TEXT NOT NULL, adjudicator TEXT NOT NULL,
  comparable INTEGER NOT NULL, comparability_reason TEXT NOT NULL, changed_files_json TEXT NOT NULL, payload_json TEXT NOT NULL, disposition TEXT,
  disposition_reason TEXT, surviving_requirements TEXT, warned_family_ids_json TEXT, PRIMARY KEY (round_key));
CREATE TABLE review_seat (round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE, seat_id TEXT NOT NULL, outcome_status TEXT NOT NULL, verdict TEXT NOT NULL, attribution TEXT,
  inspected_json TEXT NOT NULL, usage_json TEXT, cost_usd REAL, started_at TEXT, duration_ms INTEGER, duration_source TEXT, timed_out INTEGER,
  has_inspected_scope INTEGER NOT NULL, charges_model_quality INTEGER NOT NULL, in_model_hit_rate INTEGER NOT NULL,
  excluded_from_integrity INTEGER NOT NULL, charges_harness INTEGER NOT NULL, PRIMARY KEY (round_key, seat_id));
CREATE TABLE store_meta (key TEXT, value TEXT NOT NULL, PRIMARY KEY (key));
CREATE UNIQUE INDEX review_round_by_superseded_round ON review_round (supersedes_round_key) WHERE supersedes_round_key IS NOT NULL;
CREATE TRIGGER review_finding_append_only BEFORE DELETE ON review_finding
BEGIN
  SELECT RAISE(ABORT, 'review findings are append-only');
END;
