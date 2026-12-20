-- a22f0896 repaired the revision-4 test fixture with risk_tier already present.

PRAGMA foreign_keys = OFF;

DROP TABLE review_round;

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
      , risk_tier INTEGER, risk_score REAL, risk_context_json TEXT);

CREATE INDEX review_round_by_date ON review_round (recorded_at DESC);

CREATE INDEX review_round_by_repo_pr
        ON review_round (repo, correlation_id, recorded_at DESC);

CREATE UNIQUE INDEX review_round_by_superseded_round ON review_round (supersedes_round_key) WHERE supersedes_round_key IS NOT NULL;

PRAGMA foreign_keys = ON;
