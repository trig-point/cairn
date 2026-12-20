INSERT INTO review_legacy_batch (batch_id, created_at, basis_volume, superseded_by, superseded_at) VALUES
  (2, '2026-01-02T00:00:00.000Z', 3, NULL, NULL),
  (1, '2026-01-01T00:00:00.000Z', NULL, 2, '2026-01-02T00:00:00.000Z');
INSERT INTO review_legacy_batch_transition (from_batch, to_batch, at, kind, accepted_widening_json) VALUES (1, 2, '2026-01-02T00:00:00.000Z', 'supersede', '[]');
INSERT INTO review_legacy_import (batch_id, source_path, content_sha256, imported_at, parsed_row_count) VALUES
  (1, 'scorecards/pr-review.md', 'aa', '2026-01-01T00:00:00.000Z', 1),
  (1, 'scorecards/pr-review-v2-rollover.md', 'bb', '2026-01-01T00:00:00.000Z', 0),
  (2, 'scorecards/pr-review-v3-rollover.md', 'cc', '2026-01-02T00:00:00.000Z', 2),
  (2, 'scorecards/pr-review-vnext.md', 'dd', '2026-01-02T00:00:00.000Z', 0);
INSERT INTO review_legacy_reconciliation (batch_id, seat_id, source_path, declared_json, observed_json, delta_json, status) VALUES
  (2, 'codex', 'scorecards/pr-review-v3-rollover.md', '{"reviews":2,"hits":1}', '{"reviews":2,"hits":1}', '{"reviews":0,"hits":0}', 'matched'),
  (2, 'claude', 'scorecards/pr-review-v3-rollover.md', '{"reviews":3}', '{"reviews":1}', '{"reviews":2}', 'shortfall');
INSERT INTO review_legacy_row (batch_id, row_key, logical_key, ordinal, fingerprint, source_path, source_line, review_date, pr_label, correlation_id, repo, source_label, seat_id, outcome_status, hits, misses, false_positives, hallucinations, unreachable, notes, corroboration_state, extraction_confidence, extraction_reason, provenance_only, counts_as_review, counts_toward_totals, cost_status, cost_usd, usage_json) VALUES
  (1, 'old', 'old', 0, 'f0', 'scorecards/pr-review.md', 4, '2025-12-30', 'PR #1', NULL, 'owner/project', 'Codex', 'codex', 'reviewed', 1, 0, 0, 0, NULL, '', 'single', 'high', 'parsed', 0, 1, 1, 'unknown', NULL, NULL),
  (2, 'b', 'b', 1, 'f2', 'scorecards/pr-review-v3-rollover.md', 9, '2026-01-01', 'PR #3', 'pr:3', 'owner/project', 'Claude', 'claude', 'unreachable', NULL, NULL, NULL, NULL, 1, 'timed out', 'none', 'low', 'missing counts', 1, 0, 0, 'known', 0.25, '{"inputTokens":10}'),
  (2, 'a', 'a', 0, 'f1', 'scorecards/pr-review-v3-rollover.md', 8, '2026-01-01', 'PR #2', NULL, 'owner/project', 'Codex', 'codex', 'reviewed', 2, 1, 0, 0, 0, 'ok', 'corroborated', 'high', 'parsed', 0, 1, 1, 'unknown', NULL, NULL);
