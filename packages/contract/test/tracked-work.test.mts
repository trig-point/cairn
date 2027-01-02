import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { classifyTransition, COUNTED_ROUND_RESULTS, parseFirstReviewPolicy, PATH_MATCH_KINDS, REVIEW_COUNT_RESULTS, REVIEW_MISSING_LIMITS, pullRequestReview, repositoryWorkflowSchema, scopeKey, sourceSnapshotSchemas, storedSnapshotSchemas, type Observation, type PullRequestReview, type ReviewRound, type RefreshScope, ticketApproach, type TicketApproach } from "../src/tracked-work.ts";

const ref = (externalId: string, connectionId = "linear-work") => ({ connectionId, externalId });
const completion = { sourceChangedAt: "2026-12-05T10:00:00.000Z", sequence: 3, startedAt: "2026-12-05T10:01:00.000Z" };
const mergeScope = { role: "merge", memberRef: ref("ISSUE-1"), completion, linkGeneration: 4 } as const;
const present = { issueRef: ref("ISSUE-1"), presence: "present", identifier: "CAI-1", title: "Read the board", url: "https://linear.app/cairn/issue/CAI-1", teamId: "team", workflowStateId: "done", workflowStateName: "Done", category: "completed", priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: completion.sourceChangedAt, completedAt: completion.sourceChangedAt } as const;
const revisions = [
  { repositoryRef: ref("cairn", "github"), revision: "b03e5a0" },
  { repositoryRef: ref("cairn", "github"), revision: "291b59b" },
  { repositoryRef: ref("tare", "github"), revision: "59dfba0" },
];

void test("Repository workflow accepts ordered post-merge states and ignores other sections", () => {
  const postMerge = { statuses: ["Awaiting deploy", "Awaiting proof"], onMerge: "Awaiting deploy", onDeploy: "Awaiting proof", onVerify: "Done" };
  assert.equal(repositoryWorkflowSchema.safeParse({ version: 1, postMerge }).success, true);
  assert.deepEqual(repositoryWorkflowSchema.parse({ version: 1, postMerge, verification: { any: "value" }, triggers: {} }), { version: 1, postMerge });
  assert.deepEqual(repositoryWorkflowSchema.parse({ version: 1 }), { version: 1 });
});

void test("Repository workflow accepts a merge-only transition", () => {
  assert.deepEqual(repositoryWorkflowSchema.safeParse({ version: 1, postMerge: { onMerge: "Done" } }).success, true);
  assert.deepEqual(repositoryWorkflowSchema.parse({ version: 1, postMerge: { statuses: [], onMerge: "Done" } }),
    { version: 1, postMerge: { statuses: [], onMerge: "Done" } });
  assert.equal(repositoryWorkflowSchema.safeParse({ version: 1, postMerge: { onMerge: "Done", onDeploy: "Done" } }).success, true);
  assert.equal(repositoryWorkflowSchema.safeParse({ version: 1, postMerge: { onMerge: "Done", onVerify: "Done" } }).success, true);
});

void test("Repository workflow rejects wrong versions and malformed post-merge settings", () => {
  const postMerge = { statuses: ["Awaiting deploy"], onMerge: "Awaiting deploy", onDeploy: "Done", onVerify: "Done" };
  for (const value of [{ version: 2, postMerge }, { version: 1, postMerge: { ...postMerge, unknown: true } },
    { version: 1, postMerge: { ...postMerge, statuses: [""] } }, { version: 1, postMerge: { ...postMerge, onMerge: 4 } },
    { version: 1, postMerge: { ...postMerge, onDeploy: null } }, { version: 1, postMerge: { ...postMerge, onVerify: "" } }]) {
    assert.equal(repositoryWorkflowSchema.safeParse(value).success, false);
  }
});

void test("firstReview parses path rules apart from postMerge so broken firstReview never blocks postMerge", () => {
  assert.deepEqual([...PATH_MATCH_KINDS], ["path", "prefix", "component", "name"]);
  const postMerge = { onMerge: "Done" };
  const rules = [
    { match: "prefix", pattern: "proof/", requirement: { kind: "github", workflowFile: ".github/workflows/way-back.yml", repository: "trig-point/cairn-install-ops", job: "way-back", step: "Run" } },
    { match: "path", pattern: "scripts/release.mts", requirement: { kind: "github", workflowFile: ".github/workflows/release.yml" } },
    { match: "component", pattern: "*auth*", requirement: { kind: "any" } },
    { match: "name", pattern: "*.md", requirement: { kind: "none" } },
  ] as const;
  assert.deepEqual(parseFirstReviewPolicy({ version: 1, postMerge }), { status: "absent" });
  assert.deepEqual(parseFirstReviewPolicy({ version: 1, postMerge, firstReview: rules }), { status: "valid", rules });
  assert.deepEqual(parseFirstReviewPolicy({ version: 1, postMerge: "broken", firstReview: rules }), { status: "valid", rules });
  assert.deepEqual(repositoryWorkflowSchema.parse({ version: 1, postMerge, firstReview: rules }), { version: 1, postMerge });
  assert.deepEqual(repositoryWorkflowSchema.parse({ version: 1, postMerge, firstReview: "broken" }), { version: 1, postMerge });
  for (const broken of [
    null, { version: 2, firstReview: rules }, { version: 1, firstReview: null }, { version: 1, firstReview: "bad" },
    { version: 1, firstReview: [{ match: "segment", pattern: "src", requirement: { kind: "any" } }] },
    { version: 1, firstReview: [{ match: "prefix", pattern: "src", requirement: { kind: "any" } }] },
    { version: 1, firstReview: [{ match: "path", pattern: " src/a.ts ", requirement: { kind: "any" } }] },
    { version: 1, firstReview: [{ match: "path", pattern: "../a.ts", requirement: { kind: "any" } }] },
    { version: 1, firstReview: [{ match: "path", pattern: "a.ts", requirement: { kind: "github", workflowFile: "/abs.yml" } }] },
    { version: 1, firstReview: [{ match: "path", pattern: "a.ts", requirement: { kind: "github", workflowFile: "a.yml", repository: "bad" } }] },
    { version: 1, firstReview: [{ match: "path", pattern: "a.ts", requirement: { kind: "any", extra: true } }] },
  ]) assert.equal(parseFirstReviewPolicy(broken).status, "invalid");
});

void test("CAI-5369: equal scopes share one key whatever their key order or deploy revision order", () => {
  const reordered = { linkGeneration: 4, completion: { startedAt: completion.startedAt, sequence: 3, sourceChangedAt: completion.sourceChangedAt }, memberRef: { externalId: "ISSUE-1", connectionId: "linear-work" }, role: "merge" } as const;
  assert.equal(scopeKey(reordered), scopeKey(mergeScope));
  const expected = scopeKey({ role: "deploy", targetKey: "host", revisions });
  fc.assert(fc.property(fc.shuffledSubarray(revisions, { minLength: revisions.length }), (shuffled) => {
    assert.equal(scopeKey({ role: "deploy", targetKey: "host", revisions: shuffled }), expected);
  }));
});

void test("CAI-5369: changing any one identity field of a scope changes its key, and a key parses back to itself", () => {
  const linksScope = { role: "links", completion } as const;
  const deployScope = { role: "deploy", targetKey: "host", revisions } as const;
  const oneRevisionDeploy = { role: "deploy", targetKey: "host", revisions: revisions.slice(0, 1) } as const;
  const later = "2026-12-05T11:00:00.000Z";
  const fieldChanges: readonly [RefreshScope, readonly string[], string, unknown][] = [
    [linksScope, ["completion"], "sourceChangedAt", later],
    [linksScope, ["completion"], "sequence", 9],
    [linksScope, ["completion"], "startedAt", later],
    [mergeScope, ["memberRef"], "connectionId", "linear-personal"],
    [mergeScope, ["memberRef"], "externalId", "ISSUE-2"],
    [mergeScope, ["completion"], "sourceChangedAt", later],
    [mergeScope, ["completion"], "sequence", 9],
    [mergeScope, ["completion"], "startedAt", later],
    [mergeScope, [], "linkGeneration", 9],
    [deployScope, [], "targetKey", "staging"],
    [oneRevisionDeploy, ["revisions", "0", "repositoryRef"], "connectionId", "gitlab"],
    [deployScope, ["revisions", "0", "repositoryRef"], "externalId", "other"],
    [deployScope, ["revisions", "0"], "revision", "abc1234"],
  ];
  for (const [scope, parents, field, value] of fieldChanges) {
    const changed = structuredClone(scope) as unknown as Record<string, unknown>;
    parents.reduce((node, step) => node[step] as Record<string, unknown>, changed)[field] = value;
    assert.notEqual(scopeKey(changed as unknown as RefreshScope), scopeKey(scope), `${scope.role} ${[...parents, field].join(".")}`);
  }
  const scopes: readonly RefreshScope[] = [{ role: "project" }, { role: "membership" }, linksScope, mergeScope, deployScope, { ...deployScope, revisions: revisions.slice(1) }];
  assert.equal(new Set(scopes.map(scopeKey)).size, scopes.length);
  for (const scope of scopes) {
    assert.equal(scopeKey(JSON.parse(scopeKey(scope)) as RefreshScope), scopeKey(scope), `${scope.role} roundtrip`);
    assert.throws(() => scopeKey({ ...scope, unexpected: true } as unknown as RefreshScope), `${scope.role} with an unexpected field`);
  }
});

void test("CAI-5369: a merge scope names one member and a deploy scope a nonempty set of distinct revisions", () => {
  const refused: readonly [string, unknown][] = [
    ["merge scope over a member list", { role: "merge", members: [{ memberRef: ref("ISSUE-1"), completion, linkGeneration: 4 }] }],
    ["empty deploy revision set", { role: "deploy", targetKey: "host", revisions: [] }],
    ["repeated deploy revision", { role: "deploy", targetKey: "host", revisions: [revisions[0], revisions[1], revisions[0]] }],
    ["link scope without its completion", { role: "links" }],
  ];
  for (const [name, scope] of refused) assert.throws(() => scopeKey(scope as RefreshScope), name);
});

void test("CAI-5369: a merged PR needs its delivered revision and a member's completion matches its category", () => {
  assert.equal(sourceSnapshotSchemas.membership.safeParse({ members: [present, { issueRef: ref("ISSUE-1", "linear-personal"), presence: "absent" }] }).success, true);
  assert.equal(storedSnapshotSchemas.membership.safeParse({ members: [{ ...present, completion }] }).success, true);
  const completedWithoutFraction = { ...present, sourceChangedAt: "2026-12-05T10:00:00Z", completedAt: "2026-12-05T10:00:00Z" };
  assert.equal(storedSnapshotSchemas.membership.safeParse({ members: [{ ...completedWithoutFraction, completion }] }).success, true, "one completion instant written two ways");
  const refused: readonly [string, boolean][] = [
    ["merged without a revision", sourceSnapshotSchemas.merge.safeParse({ repositoryRef: ref("cairn", "github"), state: "merged" }).success],
    ["completed without a time", sourceSnapshotSchemas.membership.safeParse({ members: [{ ...present, completedAt: null }] }).success],
    ["started with a time", sourceSnapshotSchemas.membership.safeParse({ members: [{ ...present, category: "started" }] }).success],
    ["reader-supplied completion", sourceSnapshotSchemas.membership.safeParse({ members: [{ ...present, completion }] }).success],
    ["stored completion missing", storedSnapshotSchemas.membership.safeParse({ members: [{ ...present, completion: null }] }).success],
    ["stored completion from an earlier completion", storedSnapshotSchemas.membership.safeParse({ members: [{ ...present, completion: { ...completion, sourceChangedAt: "2026-12-04T10:00:00.000Z" } }] }).success],
    ["stored completion a millisecond from the completion time", storedSnapshotSchemas.membership.safeParse({ members: [{ ...completedWithoutFraction, completion: { ...completion, sourceChangedAt: "2026-12-05T10:00:00.001Z" } }] }).success],
    ["reader-supplied link generation", sourceSnapshotSchemas.links.safeParse({ links: [{ prRef: ref("7", "github"), linkGeneration: 1 }] }).success],
    ["one issue both present and absent", sourceSnapshotSchemas.membership.safeParse({ members: [present, { issueRef: ref("ISSUE-1"), presence: "absent" }] }).success],
    ["one stored issue both present and absent", storedSnapshotSchemas.membership.safeParse({ members: [{ ...present, completion }, { issueRef: ref("ISSUE-1"), presence: "absent" }] }).success],
    ["one PR read twice", sourceSnapshotSchemas.links.safeParse({ links: [{ prRef: ref("7", "github") }, { prRef: ref("7", "github") }] }).success],
    ["one PR with two generations", storedSnapshotSchemas.links.safeParse({ links: [1, 2].map((linkGeneration) => ({ prRef: ref("7", "github"), linkGeneration })) }).success],
  ];
  for (const [name, accepted] of refused) assert.equal(accepted, false, name);
});

void test("CAI-5480: a stored member of any category may carry retained history, which is never empty and never comes from a reader", () => {
  const canceled = { ...present, workflowStateId: "dropped", workflowStateName: "Dropped", category: "canceled", completedAt: null, completion: null } as const;
  const move = { fromStateId: "done", fromCategory: "completed", toStateId: "dropped", toCategory: "canceled", changedAt: "2026-12-05T11:00:00.000Z" } as const;
  const kept = (retainedHistory: unknown) => storedSnapshotSchemas.membership.safeParse({ members: [{ ...canceled, retainedHistory }] }).success;
  assert.deepEqual([kept({ transitions: [], completedAt: completion.sourceChangedAt }), kept({ transitions: [move], completedAt: null })], [true, true]);
  assert.deepEqual([
    kept({ transitions: [], completedAt: null }),
    kept({ transitions: [move], completedAt: null, extra: true }),
    sourceSnapshotSchemas.membership.safeParse({ members: [{ ...present, retainedHistory: { transitions: [move], completedAt: null } }] }).success,
  ], [false, false, false], "empty, an unknown field, or supplied by a reader");
});

void test("CAI-5910: a transition parses with both state names, with null names, and without names as stored before they were read", () => {
  const move = { fromStateId: "doing", fromCategory: "started", toStateId: "review", toCategory: "started", changedAt: "2026-12-05T11:00:00.000Z" } as const;
  const shapes = [move, { ...move, fromStateName: "In Progress", toStateName: "In Review" }, { ...move, fromStateName: null, toStateName: null }];
  for (const [schema, stored] of [[sourceSnapshotSchemas.membership, present], [storedSnapshotSchemas.membership, { ...present, completion }]] as const) {
    const parsed = shapes.map((transition) => schema.parse({ members: [{ ...stored, transitions: [transition] }] }).members[0]);
    assert.deepEqual(parsed.map((member) => (member?.presence === "present" ? member.transitions[0] : null)), shapes);
  }
});

void test("CAI-5369: both snapshot maps cover every role, with shared source links and distinct stored shapes", () => {
  const prRef = ref("7", "github");
  const prStatus = { repositoryRef: ref("cairn", "github"), state: "open", draft: false, checks: "pending", headOid: "a".repeat(40) };
  const reviews = { pullRequests: [{ repository: "trig-point/cairn", number: 7, round: null }], tickets: [{ ticket: "CAI-1", check: null }] };
  const reviewTokens = { unnamedRounds: [], pullRequests: [{ repository: "trig-point/cairn", number: 7, rounds: 0, counted: 0, uncounted: 0, withoutPool: 0, newInput: null, cachedInput: null, output: null }] };
  const buildSession = { nodeId: "box", agentKind: "claude", sessionId: "s1", spans: [[0, 1]], counts: null, gap: "machine-off", unknownTime: false, final: false, askedAt: null };
  const buildTokens = { pullRequests: [{ repository: "trig-point/cairn", number: 7, sessions: [buildSession] }] };
  const fixtures = {
    project: [{ name: "Tracked work board", url: "https://linear.app/cairn/project/tracked" }, { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked" }],
    membership: [{ members: [present] }, { members: [{ ...present, completion }] }],
    links: [{ links: [{ prRef }] }, { links: [{ prRef, linkGeneration: 1 }] }],
    merge: [{ repositoryRef: ref("cairn", "github"), state: "open" }, { repositoryRef: ref("cairn", "github"), state: "open" }],
    deploy: [{ targetKey: "host", coverage: [] }, { targetKey: "host", coverage: [] }],
    keel: [{ sections: [], tasks: [] }, { sections: [], tasks: [] }],
    workflow: [{ version: 1 }, { version: 1 }],
    "workflow-teams": [{ teams: [] }, { teams: [] }],
    "open-links": [{ links: [{ prRef }] }, { links: [{ prRef }] }],
    "pr-status": [prStatus, prStatus],
    reviews: [reviews, reviews],
    "review-tokens": [reviewTokens, reviewTokens],
    "build-tokens": [buildTokens, buildTokens],
  } as const;
  const roles = ["project", "membership", "links", "merge", "deploy", "keel", "workflow", "workflow-teams", "open-links", "pr-status", "reviews", "review-tokens", "build-tokens"] as const;
  for (const [column, schemas] of [sourceSnapshotSchemas, storedSnapshotSchemas].entries()) {
    assert.deepEqual(Object.keys(schemas).sort(), [...roles].sort());
    for (const role of roles) {
      for (const fixtureRole of roles) {
        const parsed = schemas[role].safeParse(fixtures[fixtureRole][column]).success;
        const sharedSourceLinks = column === 0 && [role, fixtureRole].includes("links") && [role, fixtureRole].includes("open-links");
        assert.equal(parsed, role === fixtureRole || sharedSourceLinks, `${column === 0 ? "source" : "stored"} ${role} schema, ${fixtureRole} fixture`);
      }
    }
  }
});

void test("the stored review read answers not read yet, none, a round against the head commit, or could not be read", () => {
  const [head, older] = ["a".repeat(40), "b".repeat(40)];
  const round: ReviewRound = { number: 2, result: "HOLD", commit: head, at: "2026-12-05T10:00:00.000Z", worst: "none", touches: [] };
  const good = { sequence: 1, startedAt: "2026-12-05T11:00:00.000Z", readAt: "2026-12-05T11:00:00.000Z", sourceChangedAt: null,
    snapshot: { pullRequests: [{ repository: "Owner/Repo", number: 7, round }, { repository: "Owner/Repo", number: 8, round: null }] } };
  const scope = { role: "reviews" } as const;
  const read = { scope, latest: { ...good, outcome: "read", failure: null }, confirmed: { ...good, outcome: "read" }, lastGood: good } as const;
  const failed = { ...read, latest: { ...read.latest, sequence: 2, outcome: "failed", failure: "data-host-unavailable" } } as const;
  const failure = "data-host-unavailable";
  const cases: [string, Observation<"reviews">, number, string | null, PullRequestReview][] = [
    ["no read yet", { outcome: "unread" }, 7, head, { state: "not-read" }],
    ["not in the list", read, 9, head, { state: "not-read" }],
    ["no round", read, 8, head, { state: "none" }],
    ["the current commit", read, 7, head, { state: "round", round, judged: "current-commit" }],
    ["another commit", read, 7, older, { state: "round", round, judged: "other-commit" }],
    ["no confirmed head", read, 7, null, { state: "round", round, judged: "current-commit-unknown" }],
    ["a failed read", failed, 7, head, { state: "failed", failure, lastGood: { review: { state: "round", round, judged: "current-commit" }, ageMs: 600_000 } }],
    ["only failed reads", { ...failed, confirmed: null, lastGood: null }, 7, head, { state: "failed", failure, lastGood: null }],
  ];
  for (const [name, evidence, number, commit, expected] of cases) {
    assert.deepEqual(pullRequestReview(evidence, { repository: "owner/repo", number }, commit, Date.parse("2026-12-05T11:10:00.000Z")), expected, name);
  }
});

void test("a ticket's approach check reads not read yet, none, the check, or could not be read, and a row stored without tickets still reads", () => {
  const check = { runId: "approach-1", result: "approved", approved: 3, asked: 3, at: "2026-12-05T10:00:00.000Z" } as const;
  const row = (tickets: object) => {
    const good = { sequence: 1, startedAt: "2026-12-05T11:00:00.000Z", readAt: "2026-12-05T11:00:00.000Z", sourceChangedAt: null,
      snapshot: storedSnapshotSchemas.reviews.parse({ pullRequests: [], ...tickets }) };
    return { scope: { role: "reviews" }, latest: { ...good, outcome: "read", failure: null }, confirmed: { ...good, outcome: "read" }, lastGood: good } as const;
  };
  const read = row({ tickets: [{ ticket: "CAI-1", check }, { ticket: "CAI-2", check: null }] });
  const counted = { ...check, result: "approved-with-requirements" as const, requirements: [{ seatId: "codex", count: 2 }, { seatId: "muse-wonder", count: "not-recorded" as const }] };
  const failed = { ...read, latest: { ...read.latest, outcome: "failed", failure: "busy" } } as const;
  const cases: [string, Observation<"reviews">, string, TicketApproach][] = [
    ["no read yet", { outcome: "unread" }, "CAI-1", { state: "not-read" }],
    ["a row stored without tickets", row({}), "CAI-1", { state: "not-read" }],
    ["not asked for", read, "CAI-3", { state: "not-read" }],
    ["no check", read, "CAI-2", { state: "none" }],
    ["a check", read, "CAI-1", { state: "check", check }],
    ["a check with requirement counts", row({ tickets: [{ ticket: "CAI-1", check: counted }] }), "CAI-1", { state: "check", check: counted }],
    ["a failed read", failed, "CAI-1", { state: "failed", failure: "busy", lastGood: { review: { state: "check", check }, ageMs: 600_000 } }],
  ];
  for (const [name, evidence, ticket, expected] of cases) assert.deepEqual(ticketApproach(evidence, ticket, Date.parse("2026-12-05T11:10:00.000Z")), expected, name);
});

void test("CAI-5376: a reopen needs a terminal-to-open move and a same-category move adds no event", () => {
  const cases = [
    ["completed", "started", "reopen"], ["canceled", "backlog", "reopen"], ["unstarted", "canceled", "cancel"],
    ["backlog", "started", "start"], [null, "started", "start"], ["started", "completed", "complete"],
    ["completed", "completed", "other"], ["canceled", "canceled", "other"], ["started", "backlog", "other"],
  ] as const;
  for (const [fromCategory, toCategory, kind] of cases) assert.equal(classifyTransition({ fromCategory, toCategory }), kind, `${fromCategory} to ${toCategory}`);
});

void test("a round says every answer of the review count but a failed read, and a stored row from before reads as before", () => {
  assert.deepEqual({ ...COUNTED_ROUND_RESULTS }, { passed: "SHIP", held: "HOLD", "no-result": "no-result",
    "findings-not-recorded": "findings-not-recorded", "not-recorded": "not-recorded" });
  assert.deepEqual([...REVIEW_COUNT_RESULTS], [...Object.keys(COUNTED_ROUND_RESULTS), "not-read"]);
  const stored = { number: 2, result: "SHIP", commit: "a".repeat(40), at: "2026-12-28T12:00:00.000Z" };
  const row = (round: object) => ({ pullRequests: [{ repository: "owner/repo", number: 7, round }] });
  assert.deepEqual(storedSnapshotSchemas.reviews.parse(row(stored)), row({ ...stored, worst: "not-recorded", touches: ["not-recorded"] }));
  const counted = { ...stored, result: "no-result", worst: "none", touches: [], missing: ["two companies"] };
  assert.deepEqual(sourceSnapshotSchemas.reviews.parse({ ...row(counted), tickets: [] }).pullRequests[0]!.round, counted);
  for (const missing of [Array.from({ length: REVIEW_MISSING_LIMITS.entries + 1 }, () => "x"), ["x".repeat(REVIEW_MISSING_LIMITS.characters + 1)]]) {
    assert.equal(sourceSnapshotSchemas.reviews.safeParse({ ...row({ ...counted, missing }), tickets: [] }).success, false);
  }
});

void test("a HOLD on the current head overrides a no-review decision", () => {
  const head = "a".repeat(40), targetBranch = "main";
  const readAt = "2026-12-05T11:00:00.000Z";
  const round: ReviewRound = { number: 1, result: "HOLD", commit: head, at: readAt, worst: "high", touches: [] };
  const pull = { repository: "owner/repo", number: 7 };
  const good = { sequence: 1, startedAt: readAt, readAt, sourceChangedAt: null,
    snapshot: { pullRequests: [{ ...pull, round, noPanel: { head, targetBranch } }] } };
  const evidence: Observation<"reviews"> = { scope: { role: "reviews" }, latest: { ...good, outcome: "read", failure: null },
    confirmed: { ...good, outcome: "read" }, lastGood: good };
  assert.deepEqual(pullRequestReview(evidence, pull, head, Date.parse(readAt), targetBranch),
    { state: "round", round, judged: "current-commit" });
});
