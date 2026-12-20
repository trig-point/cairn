INSERT INTO review_finding_identity_run (round_key, matcher_version, computed_at, candidate_pair_count)
VALUES ('main', 'fixture', '2026-01-02', 3), ('solo', 'fixture', '2026-01-03', 0);

INSERT INTO review_finding_pair (round_key, finding_low, finding_high, verdict, matcher_version, computed_at)
VALUES ('main', 'false', 'shared', 'exact-same', 'fixture', '2026-01-02'),
       ('main', 'shared', 'solo', 'exact-same', 'fixture', '2026-01-02'),
       ('main', 'hallucination', 'solo', 'same-root-cause-family', 'fixture', '2026-01-02');
