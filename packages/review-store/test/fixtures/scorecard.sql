INSERT INTO review_round (round_key, correlation_id, repo, target_ref, recorded_at, adjudicator,
  comparable, comparability_reason, changed_files_json, payload_json, supersedes_round_key)
VALUES ('old', 'old', 'Owner/Repo', 'old', '2026-01-01', 'judge', 1, '', '[]', '{}', NULL),
       ('main', 'main', 'Owner/Repo', 'main', '2026-01-02', 'judge', 1, '', '[]', '{}', 'old'),
       ('solo', 'solo', 'repo', 'solo', '2026-01-03', 'judge', 0, '', '[]', '{}', NULL),
       ('failures', 'failures', 'Owner/Repo', 'failures', '2026-01-04', 'judge', 0, '', '[]', '{}', NULL),
       ('other', 'other', 'other/project', 'other', '2026-01-02', 'judge', 1, '', '[]', '{}', NULL),
       ('empty', 'empty', 'owner/repo', 'empty', '2026-01-05', 'judge', 0, '', '[]', '{}', NULL);

INSERT INTO review_seat (round_key, seat_id, outcome_status, verdict, inspected_json, cost_usd,
  timed_out, has_inspected_scope, charges_model_quality, in_model_hit_rate, excluded_from_integrity, charges_harness)
VALUES ('old', 'codex', 'reviewed', 'ship', '["file"]', 50, 0, 1, 1, 1, 0, 0),
       ('main', 'codex', 'reviewed', 'ship', '["file"]', 2.5, 0, 1, 1, 1, 0, 0),
       ('main', 'CodeRabbit', 'reviewed', 'revise', '["file"]', NULL, 0, 1, 1, 1, 0, 0),
       ('main', 'sonnet:example', 'reviewed', 'ship', '[]', 1, 0, 0, 1, 1, 0, 0),
       ('solo', 'codex', 'reviewed', 'ship', '["file"]', 1, 0, 1, 1, 1, 0, 0),
       ('solo', 'coderabbit', 'under_delivered', 'revise', '["file"]', 0, 0, 1, 1, 1, 0, 0),
       ('other', 'codex', 'reviewed', 'ship', '["file"]', 10, 0, 1, 1, 1, 0, 0),
       ('failures', 'codex', 'unavailable', 'ship', '[]', NULL, NULL, 0, 0, 0, 1, 0),
       ('failures', 'timeout', 'no_output', 'ship', '[]', NULL, 1, 0, 0, 0, 1, 0),
       ('failures', 'config', 'config_error', 'ship', '[]', NULL, 0, 0, 0, 0, 1, 0),
       ('failures', 'truncated', 'truncated', 'ship', '[]', NULL, 0, 0, 0, 0, 1, 0),
       ('failures', 'harness', 'harness_error', 'ship', '[]', NULL, NULL, 0, 0, 0, 1, 1),
       ('failures', 'eval', 'eval_void', 'ship', '[]', NULL, 0, 0, 0, 0, 1, 1);

INSERT INTO review_finding (round_key, finding_id, assessment, severity, summary, found_by, locations_json)
VALUES ('main', 'shared', 'accepted', 'low', 'shared finding', 'codex', '[]'),
       ('main', 'solo', 'accepted', 'low', 'unique finding', 'CodeRabbit', '[]'),
       ('main', 'false', 'false_positive', 'low', 'false positive', 'codex', '[]'),
       ('main', 'hallucination', 'hallucination', 'low', 'hallucination', 'codex', '[]'),
       ('main', 'excluded', 'accepted', 'low', 'unscoped finding', 'sonnet:example', '[]'),
       ('solo', 'solo', 'accepted', 'low', 'solo finding', 'codex', '[]'),
       ('solo', 'false', 'false_positive', 'low', 'solo false positive', 'codex', '[]');

INSERT INTO review_finding_source (round_key, finding_id, seat_id, role)
SELECT round_key, finding_id, found_by, 'finder' FROM review_finding
UNION ALL SELECT 'main', 'shared', 'CodeRabbit', 'corroborator';
