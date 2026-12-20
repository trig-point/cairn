-- Captured judge tables and guards from the retained revision-2 writer.
DROP TABLE review_finding_routing;
DROP TABLE review_finding_judgment;
DROP TABLE review_judge_run;
CREATE TABLE review_finding_routing (
  decision_id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_key TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  route TEXT NOT NULL CHECK (route IN ('publish', 'queue')),
  recommended_route TEXT NOT NULL CHECK (recommended_route IN ('publish', 'queue', 'suppress')),
  reason_code TEXT NOT NULL CHECK (
    reason_code IN (
      'judge-recommended-publish',
      'judge-recommended-queue',
      'judge-recommended-suppress',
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
  route TEXT NOT NULL CHECK (route IN ('publish', 'queue')),
  reason TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (round_key, finding_id, judge_version),
  FOREIGN KEY (round_key, finding_id)
    REFERENCES review_finding(round_key, finding_id) ON DELETE CASCADE
);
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
CREATE INDEX review_finding_routing_by_finding
  ON review_finding_routing (round_key, finding_id, decision_id);
CREATE INDEX review_finding_routing_by_route
  ON review_finding_routing (round_key, route, decision_id);
CREATE INDEX review_finding_judgment_by_version
  ON review_finding_judgment (judge_version, round_key);
CREATE INDEX review_judge_run_by_round
  ON review_judge_run (round_key, recorded_at);
CREATE UNIQUE INDEX review_judge_run_one_live_or_completed
  ON review_judge_run (round_key) WHERE status IN ('claimed', 'completed');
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
