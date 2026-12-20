PRAGMA foreign_keys = OFF;

DROP TABLE review_judge_run;

CREATE TABLE review_judge_run (
          judge_run_id TEXT PRIMARY KEY,
          round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE,
          model TEXT NOT NULL,
          effort TEXT NOT NULL,
          cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
          cost_status TEXT NOT NULL DEFAULT 'known' CHECK (cost_status IN ('known', 'unknown')),
          status TEXT NOT NULL CHECK (status IN ('claimed', 'completed', 'failed', 'skipped')),
          failure_code TEXT CHECK (
            failure_code IS NULL OR failure_code IN (
              'abandoned',
              'registry_missing',
              'revision_unavailable',
              'evidence_failed',
              'budget_exhausted',
              'transport_failed',
              'invalid_scorer_output',
              'persistence_failed'
            )
          ),
          message TEXT NOT NULL CHECK (length(trim(message)) > 0),
          recorded_at TEXT NOT NULL,
          updated_at TEXT NOT NULL, cost_unavailable TEXT,
          CHECK (
            (status = 'failed' AND failure_code IS NOT NULL) OR
            (status IN ('claimed', 'completed', 'skipped') AND failure_code IS NULL)
          )
        );

CREATE INDEX review_judge_run_by_round
          ON review_judge_run (round_key, recorded_at);

CREATE UNIQUE INDEX review_judge_run_one_live_or_completed
          ON review_judge_run (round_key) WHERE status IN ('claimed', 'completed');

DROP TABLE review_round;

CREATE TABLE review_round (
        round_key TEXT PRIMARY KEY,
        correlation_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        adjudicator TEXT NOT NULL,
        comparable INTEGER NOT NULL CHECK (comparable IN (0, 1)),
        comparability_reason TEXT NOT NULL,
        changed_files_json TEXT NOT NULL,
        payload_json TEXT NOT NULL
      , disposition TEXT, disposition_reason TEXT, surviving_requirements TEXT, warned_family_ids_json TEXT, version INTEGER, selected_seat_ids_json TEXT, expected_seats INTEGER, supersedes_round_key TEXT REFERENCES review_round(round_key), risk_score REAL, risk_tier INTEGER, risk_context_json TEXT);

CREATE INDEX review_round_by_date ON review_round (recorded_at DESC);

CREATE INDEX review_round_by_repo_pr
        ON review_round (repo, correlation_id, recorded_at DESC);

CREATE UNIQUE INDEX review_round_by_superseded_round ON review_round (supersedes_round_key) WHERE supersedes_round_key IS NOT NULL;

DROP TABLE review_seat;

CREATE TABLE review_seat (
        round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE,
        seat_id TEXT NOT NULL,
        outcome_status TEXT NOT NULL,
        verdict TEXT NOT NULL,
        attribution TEXT,
        inspected_json TEXT NOT NULL,
        usage_json TEXT,
        cost_usd REAL,
        has_inspected_scope INTEGER NOT NULL CHECK (has_inspected_scope IN (0, 1)),
        charges_model_quality INTEGER NOT NULL CHECK (charges_model_quality IN (0, 1)),
        in_model_hit_rate INTEGER NOT NULL CHECK (in_model_hit_rate IN (0, 1)),
        excluded_from_integrity INTEGER NOT NULL CHECK (excluded_from_integrity IN (0, 1)),
        charges_harness INTEGER NOT NULL CHECK (charges_harness IN (0, 1)), started_at TEXT, duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0), duration_source TEXT CHECK (duration_source IS NULL OR duration_source IN ('reported', 'measured')), timed_out INTEGER CHECK (timed_out IS NULL OR timed_out IN (0, 1)),
        PRIMARY KEY (round_key, seat_id)
      );

CREATE INDEX review_seat_by_seat ON review_seat (seat_id, outcome_status);

CREATE INDEX review_seat_by_verdict ON review_seat (verdict);

ALTER TABLE review_legacy_import RENAME TO review_legacy_import_rebuilding;
ALTER TABLE review_legacy_import_rebuilding RENAME TO review_legacy_import;

PRAGMA foreign_keys = ON;
