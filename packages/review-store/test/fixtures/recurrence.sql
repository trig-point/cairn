INSERT INTO review_round
  (round_key, correlation_id, repo, target_ref, supersedes_round_key, recorded_at, adjudicator,
   comparable, comparability_reason, changed_files_json, payload_json)
VALUES
  ('before', 'pr:1', 'Owner/Project', 'head-a', NULL, '2026-01-01T00:00:00.000Z', 'test', 1, '', '[]', '{}'),
  ('duplicate', 'pr:1', 'project', 'head-b', NULL, '2026-01-04T00:00:00.000Z', 'test', 1, '', '[]', '{}'),
  ('after', 'pr:2', 'owner/project', 'head-c', NULL, '2026-01-08T00:00:00.000Z', 'test', 1, '', '[]', '{}'),
  ('warned', 'pr:3', 'Owner/Project', 'head-d', NULL, '2026-01-09T00:00:00.000Z', 'test', 1, '', '[]', '{}'),
  ('replace', 'pr:3', 'Owner/Project', 'head-e', 'warned', '2026-01-10T00:00:00.000Z', 'test', 1, '', '[]', '{}'),
  ('owner-one', 'pr:4', 'owner/shared', 'head-f', NULL, '2026-01-11T00:00:00.000Z', 'test', 1, '', '[]', '{}'),
  ('owner-two', 'pr:5', 'another/shared', 'head-g', NULL, '2026-01-11T00:00:00.000Z', 'test', 1, '', '[]', '{}');
INSERT INTO review_seat
  (round_key, seat_id, outcome_status, verdict, inspected_json, has_inspected_scope, charges_model_quality,
   in_model_hit_rate, excluded_from_integrity, charges_harness)
VALUES ('before', 'primary', 'reviewed', 'block', '[]', 1, 1, 1, 0, 0),
       ('before', 'secondary', 'reviewed', 'block', '[]', 1, 1, 1, 0, 0),
       ('duplicate', 'secondary', 'reviewed', 'block', '[]', 1, 1, 1, 0, 0);
INSERT INTO review_finding VALUES
  ('before', 'site', 'accepted', 'high', 'First summary', 'primary', '["src/Ａ.ts:1","src/A.ts:1"]', NULL),
  ('before', 'summary', 'accepted', 'low', '  Shared   SUMMARY  ', 'primary', '[]', NULL),
  ('duplicate', 'same-site', 'accepted', 'high', 'Another summary', 'secondary', '["src/A.ts:1"]', NULL),
  ('duplicate', 'same-site-again', 'accepted', 'high', 'Third summary', 'secondary', '["src/A.ts:1"]', NULL),
  ('after', 'site', 'accepted', 'high', 'Different summary', 'primary', '[" src/A.ts:1 "]', NULL),
  ('after', 'summary', 'accepted', 'low', 'Shared summary', 'primary', '[" "]', NULL),
  ('after', 'different-case', 'accepted', 'low', 'Different site', 'primary', '["src/a.ts:1"]', NULL),
  ('after', 'rejected', 'false_positive', 'high', 'Rejected', 'primary', '["src/A.ts:1"]', NULL),
  ('warned', 'superseded', 'accepted', 'high', 'Old round', 'primary', '["src/old.ts:1"]', NULL),
  ('replace', 'warned', 'accepted', 'high', 'Already warned', 'primary', '["src/A.ts:1"]', 'site-family');
INSERT INTO review_finding_source VALUES
  ('before', 'site', 'primary', 'finder'),
  ('before', 'site', 'secondary', 'corroborator'),
  ('duplicate', 'same-site', 'secondary', 'finder');
INSERT INTO review_cluster_disposition VALUES
  ('project', 'exact:v1:location:["src/A.ts:1"]', 'exact:v1', 'campaign',
   'older remedy', NULL, NULL, NULL, NULL, NULL, 'older-family', '2026-01-02T00:00:00.000Z'),
  ('Owner/Project', 'exact:v1:location:["src/A.ts:1"]', 'exact:v1', 'dismiss',
   'latest remedy', '["first fix"]', 'Watch next PR', '2026-01-20T00:00:00.000Z',
   '2026-01-05T00:00:00.000Z', 'concurrency', 'site-family', '2026-01-05T00:00:00.000Z'),
  ('Owner/Project', 'exact:v1:summary:shared summary', 'exact:v1', 'dismiss',
   NULL, NULL, 'Already considered', '2026-02-01T00:00:00.000Z',
   '2026-01-09T00:00:00.000Z', NULL, NULL, '2026-01-09T00:00:00.000Z');
