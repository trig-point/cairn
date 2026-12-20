INSERT INTO review_legacy_batch (batch_id, created_at, basis_volume, superseded_by, superseded_at) VALUES
  (4292, '2026-01-01T00:00:00.000Z', 3, NULL, NULL),
  (4293, '2026-01-01T00:00:00.000Z', 4, 4292, '2026-01-01T00:00:00.000Z');
INSERT INTO review_legacy_import (batch_id, source_path, content_sha256, imported_at, parsed_row_count) VALUES
  (4292, '_global/scorecard-v3-preview.md', 'fake', '2026-01-01T00:00:00.000Z', 2),
  (4292, '_global/scorecard-v2-preview.md', 'fake', '2026-01-01T00:00:00.000Z', 1);
INSERT INTO review_legacy_reconciliation (batch_id, seat_id, source_path, declared_json, observed_json, delta_json, status) VALUES
  (4292, 'gemini', '_global/scorecard-v3-preview.md',
  '{"reviews":2,"hits":3,"misses":2,"falsePositives":0,"hallucinations":0,"unreachable":0}',
  '{"reviews":2,"hits":3,"misses":2,"falsePositives":0,"hallucinations":0,"unreachable":0}',
  '{"reviews":0,"hits":0,"misses":0,"falsePositives":0,"hallucinations":0,"unreachable":0}', 'matched');
