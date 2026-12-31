/** An empty revision 5 store, as the legacy writer made it at a22f0896. `revision-five-ddl.ts` holds the digest of each object. */
export const REVISION_FIVE_SCHEMA = `-- SQLite schema and revision captured from the legacy writer at a22f0896.
CREATE TABLE store_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

CREATE TABLE review_round (
        round_key TEXT PRIMARY KEY,
        correlation_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        version INTEGER,
        selected_seat_ids_json TEXT,
        expected_seats INTEGER,
        supersedes_round_key TEXT REFERENCES review_round(round_key),
        recorded_at TEXT NOT NULL,
        adjudicator TEXT NOT NULL,
        comparable INTEGER NOT NULL CHECK (comparable IN (0, 1)),
        comparability_reason TEXT NOT NULL,
        changed_files_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        disposition TEXT CHECK (disposition IS NULL OR disposition = 'needs-rewrite'),
        disposition_reason TEXT,
        surviving_requirements TEXT,
        warned_family_ids_json TEXT
      , risk_score REAL, risk_tier INTEGER, risk_context_json TEXT, review_service_version TEXT);

CREATE TABLE review_verdict_run (
        run_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL
      );

CREATE TABLE review_final_verdict (
        round_key TEXT PRIMARY KEY REFERENCES review_round(round_key) ON DELETE CASCADE,
        run_id TEXT NOT NULL UNIQUE REFERENCES review_verdict_run(run_id),
        verdict TEXT NOT NULL CHECK (verdict IN ('merge', 'fix', 'needs-rewrite', 'needs-seat')),
        degraded INTEGER NOT NULL CHECK (degraded = 0 OR (degraded = 1 AND verdict = 'merge')),
        artifacts_complete INTEGER NOT NULL CHECK (artifacts_complete IN (0, 1))
      );

CREATE TABLE review_publication_intent (
        round_key TEXT PRIMARY KEY REFERENCES review_final_verdict(round_key) ON DELETE CASCADE,
        status_id TEXT,
        comment_id TEXT
      );

CREATE TABLE review_panel_proof (
        run_id TEXT PRIMARY KEY REFERENCES review_verdict_run(run_id),
        proof_json TEXT NOT NULL
      );

CREATE TABLE review_publication_attempt (
        round_key TEXT NOT NULL REFERENCES review_publication_intent(round_key) ON DELETE CASCADE,
        step TEXT NOT NULL,
        owner_pid INTEGER, status_cutoff_ms INTEGER,
        PRIMARY KEY (round_key, step)
      );

CREATE INDEX review_round_by_repo_pr
        ON review_round (repo, correlation_id, recorded_at DESC);

CREATE INDEX review_round_by_date ON review_round (recorded_at DESC);

CREATE TABLE review_event (
        round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        component TEXT NOT NULL,
        seat_id TEXT,
        verdict TEXT NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (round_key, ordinal)
      );

CREATE TABLE review_seat (
        round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE,
        seat_id TEXT NOT NULL,
        outcome_status TEXT NOT NULL,
        verdict TEXT NOT NULL,
        attribution TEXT,
        inspected_json TEXT NOT NULL,
        usage_json TEXT,
        cost_usd REAL,
        started_at TEXT,
        duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
        duration_source TEXT CHECK (duration_source IS NULL OR duration_source IN ('reported', 'measured')),
        timed_out INTEGER CHECK (timed_out IS NULL OR timed_out IN (0, 1)),
        has_inspected_scope INTEGER NOT NULL CHECK (has_inspected_scope IN (0, 1)),
        charges_model_quality INTEGER NOT NULL CHECK (charges_model_quality IN (0, 1)),
        in_model_hit_rate INTEGER NOT NULL CHECK (in_model_hit_rate IN (0, 1)),
        excluded_from_integrity INTEGER NOT NULL CHECK (excluded_from_integrity IN (0, 1)),
        charges_harness INTEGER NOT NULL CHECK (charges_harness IN (0, 1)),
        asked_effort TEXT,
        PRIMARY KEY (round_key, seat_id)
      );

CREATE INDEX review_seat_by_seat ON review_seat (seat_id, outcome_status);

CREATE INDEX review_seat_by_verdict ON review_seat (verdict);

CREATE TABLE review_finding (
        round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE,
        finding_id TEXT NOT NULL,
        assessment TEXT NOT NULL CHECK (assessment IN ('accepted', 'false_positive', 'hallucination', 'unadjudicated')),
        severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
        summary TEXT NOT NULL,
        found_by TEXT NOT NULL,
        locations_json TEXT NOT NULL,
        warned_family_id TEXT,
        PRIMARY KEY (round_key, finding_id)
      );

CREATE INDEX review_finding_by_assessment ON review_finding (assessment);

CREATE TABLE review_finding_source (
        round_key TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('finder', 'corroborator')),
        PRIMARY KEY (round_key, finding_id, seat_id),
        FOREIGN KEY (round_key, finding_id)
          REFERENCES review_finding(round_key, finding_id) ON DELETE CASCADE,
        FOREIGN KEY (round_key, seat_id)
          REFERENCES review_seat(round_key, seat_id) ON DELETE CASCADE
      );

CREATE INDEX review_finding_source_by_seat
        ON review_finding_source (seat_id, round_key);

CREATE TABLE review_judge_run (
        judge_run_id TEXT PRIMARY KEY,
        round_key TEXT NOT NULL REFERENCES review_round(round_key) ON DELETE CASCADE,
        model TEXT NOT NULL,
        effort TEXT NOT NULL,
        cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
        cost_status TEXT NOT NULL DEFAULT 'known' CHECK (cost_status IN ('known', 'unknown')),
        cost_unavailable TEXT,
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
        updated_at TEXT NOT NULL,
        CHECK (
          (status = 'failed' AND failure_code IS NOT NULL) OR
          (status IN ('claimed', 'completed', 'skipped') AND failure_code IS NULL)
        )
      );

CREATE INDEX review_judge_run_by_round
        ON review_judge_run (round_key, recorded_at);

CREATE UNIQUE INDEX review_judge_run_one_live_or_completed
        ON review_judge_run (round_key) WHERE status IN ('claimed', 'completed');

CREATE TABLE review_finding_pair (
        round_key TEXT NOT NULL,
        finding_low TEXT NOT NULL,
        finding_high TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK (
          verdict IN ('exact-same', 'same-root-cause-family', 'not-same', 'not-compared')
        ),
        reason TEXT,
        matcher_version TEXT NOT NULL,
        computed_at TEXT NOT NULL,
        PRIMARY KEY (round_key, finding_low, finding_high),
        CHECK (finding_low < finding_high),
        FOREIGN KEY (round_key, finding_low)
          REFERENCES review_finding(round_key, finding_id) ON DELETE CASCADE,
        FOREIGN KEY (round_key, finding_high)
          REFERENCES review_finding(round_key, finding_id) ON DELETE CASCADE
      );

CREATE INDEX review_finding_pair_by_verdict
        ON review_finding_pair (round_key, verdict);

CREATE TABLE review_finding_identity_run (
        round_key TEXT PRIMARY KEY REFERENCES review_round(round_key) ON DELETE CASCADE,
        matcher_version TEXT NOT NULL,
        computed_at TEXT NOT NULL,
        candidate_pair_count INTEGER NOT NULL CHECK (candidate_pair_count >= 0)
      );

CREATE TABLE review_cluster_disposition (
        repo TEXT NOT NULL,
        cluster_key TEXT NOT NULL,
        identity_key_version TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('campaign', 'elimination', 'education_or_lint', 'dismiss')),
        applied_remedy TEXT,
        failed_fix_history_json TEXT,
        dismissal_reason TEXT,
        dismissal_expires_at TEXT,
        dismissed_at TEXT,
        severity_class TEXT CHECK (
          severity_class IS NULL OR severity_class IN ('concurrency', 'authorization', 'data-loss', 'cross-module')
        ),
        family_label TEXT,
        recorded_at TEXT NOT NULL,
        CHECK (
          (action = 'dismiss' AND dismissal_reason IS NOT NULL AND dismissal_expires_at IS NOT NULL)
          OR (action != 'dismiss' AND dismissal_reason IS NULL AND dismissal_expires_at IS NULL)
        ),
        PRIMARY KEY (repo, cluster_key)
      );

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

CREATE TABLE review_legacy_import (
        batch_id INTEGER NOT NULL,
        source_path TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        parsed_row_count INTEGER NOT NULL CHECK (parsed_row_count >= 0),
        PRIMARY KEY (batch_id, source_path),
        FOREIGN KEY (batch_id) REFERENCES review_legacy_batch(batch_id)
      );

CREATE TABLE review_legacy_row (
        batch_id INTEGER NOT NULL,
        row_key TEXT NOT NULL,
        logical_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL DEFAULT 1 CHECK (ordinal > 0),
        fingerprint TEXT NOT NULL,
        source_path TEXT NOT NULL,
        source_line INTEGER NOT NULL CHECK (source_line > 0),
        review_date TEXT NOT NULL,
        pr_label TEXT NOT NULL,
        correlation_id TEXT,
        repo TEXT NOT NULL,
        source_label TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        outcome_status TEXT NOT NULL CHECK (
          outcome_status IN ('reviewed', 'unavailable', 'no_output', 'config_error', 'harness_error', 'unknown')
        ),
        hits INTEGER,
        misses INTEGER,
        false_positives INTEGER,
        hallucinations INTEGER,
        unreachable INTEGER CHECK (unreachable IS NULL OR unreachable IN (0, 1)),
        notes TEXT NOT NULL,
        corroboration_state TEXT NOT NULL CHECK (
          corroboration_state IN ('corroborated', 'unique', 'unknown')
        ),
        extraction_confidence TEXT NOT NULL CHECK (
          extraction_confidence IN ('explicit', 'mixed', 'absent')
        ),
        extraction_reason TEXT NOT NULL,
        provenance_only INTEGER NOT NULL CHECK (provenance_only IN (0, 1)),
        counts_as_review INTEGER NOT NULL CHECK (counts_as_review IN (0, 1)),
        counts_toward_totals INTEGER NOT NULL CHECK (counts_toward_totals IN (0, 1)),
        cost_status TEXT NOT NULL CHECK (cost_status IN ('known', 'unmetered', 'unknown')),
        cost_usd REAL,
        usage_json TEXT,
        PRIMARY KEY (batch_id, row_key),
        UNIQUE (batch_id, logical_key),
        FOREIGN KEY (batch_id, source_path) REFERENCES review_legacy_import(batch_id, source_path)
      );

CREATE TABLE review_legacy_declared_total (
        batch_id INTEGER NOT NULL,
        source_path TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        source_label TEXT NOT NULL,
        reviews INTEGER NOT NULL,
        hits INTEGER NOT NULL,
        misses INTEGER,
        false_positives INTEGER NOT NULL,
        hallucinations INTEGER NOT NULL,
        unreachable INTEGER NOT NULL,
        PRIMARY KEY (batch_id, source_path, seat_id),
        FOREIGN KEY (batch_id, source_path) REFERENCES review_legacy_import(batch_id, source_path)
      );

CREATE TABLE review_legacy_reconciliation (
        batch_id INTEGER NOT NULL,
        seat_id TEXT NOT NULL,
        source_path TEXT NOT NULL,
        declared_json TEXT NOT NULL,
        observed_json TEXT NOT NULL,
        delta_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('matched', 'recorded-gap')),
        PRIMARY KEY (batch_id, seat_id),
        FOREIGN KEY (batch_id, source_path) REFERENCES review_legacy_import(batch_id, source_path)
      );

CREATE INDEX review_legacy_row_by_seat
        ON review_legacy_row (batch_id, seat_id, review_date);

CREATE INDEX review_legacy_row_by_repo_pr
        ON review_legacy_row (batch_id, repo, correlation_id, review_date);

CREATE UNIQUE INDEX review_round_by_superseded_round ON review_round (supersedes_round_key) WHERE supersedes_round_key IS NOT NULL;

CREATE INDEX review_cluster_disposition_by_family
          ON review_cluster_disposition (repo, family_label, cluster_key);

CREATE INDEX review_cluster_disposition_by_action
          ON review_cluster_disposition (repo, action, cluster_key);

CREATE TABLE review_finding_routing (
        decision_id INTEGER PRIMARY KEY AUTOINCREMENT,
        round_key TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        route TEXT NOT NULL CHECK (route IN ('publish', 'queue', 'nit')),
        recommended_route TEXT NOT NULL CHECK (recommended_route IN ('publish', 'queue', 'suppress', 'nit')),
        reason_code TEXT NOT NULL CHECK (
          reason_code IN (
            'judge-recommended-publish',
            'judge-recommended-queue',
            'judge-recommended-suppress',
            'judge-recommended-nit',
            'manual-override'
          )
        ),
        judge_version TEXT NOT NULL,
        ruleset_version TEXT NOT NULL,
        router_version TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'manual',
        operation TEXT NOT NULL DEFAULT 'review_routing_record',
        judge_run_id TEXT,
        FOREIGN KEY (round_key, finding_id)
          REFERENCES review_finding(round_key, finding_id),
        FOREIGN KEY (judge_run_id) REFERENCES review_judge_run(judge_run_id)
      );

CREATE TABLE review_finding_judgment (
        round_key TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        judge_version TEXT NOT NULL,
        ruleset_version TEXT NOT NULL,
        reasoning TEXT NOT NULL,
        confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
        rank INTEGER NOT NULL CHECK (rank >= 0),
        route TEXT NOT NULL CHECK (route IN ('publish', 'queue', 'nit')),
        reason TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (round_key, finding_id, judge_version),
        FOREIGN KEY (round_key, finding_id)
          REFERENCES review_finding(round_key, finding_id) ON DELETE CASCADE
      );

CREATE INDEX review_finding_routing_by_finding
        ON review_finding_routing (round_key, finding_id, decision_id);

CREATE INDEX review_finding_routing_by_route
        ON review_finding_routing (round_key, route, decision_id);

CREATE INDEX review_finding_judgment_by_version
        ON review_finding_judgment (judge_version, round_key);

CREATE TRIGGER review_finding_append_only
      BEFORE DELETE ON review_finding
      BEGIN
        SELECT RAISE(ABORT, 'review findings are append-only');
      END;

CREATE TRIGGER review_finding_routing_append_only_update
      BEFORE UPDATE ON review_finding_routing
      BEGIN
        SELECT RAISE(ABORT, 'review finding routing is append-only');
      END;

CREATE TRIGGER review_finding_routing_append_only_delete
      BEFORE DELETE ON review_finding_routing
      BEGIN
        SELECT RAISE(ABORT, 'review finding routing is append-only');
      END;

INSERT INTO store_meta VALUES ('schema_revision', '5');
`;
