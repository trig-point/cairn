import assert from "node:assert/strict";
import test from "node:test";
import { CLASS_CHANGE_ACTOR_MAX, CLASS_CHANGE_REASON_MAX, CLASS_CHANGES_SHOWN, type ExternalRef, type Observation, type PullRequestReview, type RefreshScope, type StoredSnapshot } from "../src/tracked-work.ts";
import { trackedWorkOrchestratorSetSchema } from "../src/generated/validators.ts";
import { MAX_TRACKED_WORK_REPLY_BYTES } from "../src/message-table.ts";
import {
  boardNumberLines,
  boardListLines,
  decodeBoardListTolerant,
  BOARD_ACTION_WORDS,
  BOARD_SEEN_WORDS,
  BOARD_SOURCE_WORDS,
  BOARD_STEP_WORDS,
  BOARD_STOP_WORDS,
  reviewTokenRowText,
  KEEL_NOT_READ_WORDS,
  MAX_RETAINED_CROSS_PROJECT_MEMBERS,
  READY_DOUBT_TEXT,
  TRACKED_WORK_NOT_REPORTING_REASONS,
  reviewRoundText,
  TRACKED_WORK_PAGE_MAX_BYTES,
  TRACKED_WORK_REQUEST_MAX_BYTES,
  TRACKED_WORK_SECTIONS,
  TRACKED_WORK_SLICE_FRAME_MAX_BYTES,
  TRACKED_WORK_SLICE_MAX_BYTES,
  TRACKED_WORK_SLICE_MAX_ROWS,
  TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES,
  TRACKED_WORK_SUMMARY_MAX_BYTES,
  decodeTrackedWorkPage,
  decodeTrackedWorkPageTolerant,
  type BoardNumbers,
  type ReviewTokenRow,
  decodeTrackedWorkSlice,
  decodeTrackedWorkSliceRequest,
  decodeTrackedWorkSummary,
  decodeTrackedWorkSummaryTolerant,
  encodeTrackedWorkSliceRequest,
  decodeTrackedWorkPageRequest,
  encodeTrackedWorkPageRequest,
  deriveSourceStatuses,
  encodeTrackedWorkPage,
  encodeTrackedWorkSummary,
  projectDetailSchema,
  summaryDetailSchema,
  projectStatusSchema,
  railEntrySchema,
  rowStateSchema,
  trackedWorkPageSchema,
  type SourceEvidence,
  type SubjectRow,
} from "../src/tracked-work-page.ts";
import type { ReviewRound } from "../src/tracked-work.ts";
import { trackedWorkSamplePage, webV1WorstCasePage } from "../src/tracked-work-page.testing.ts";

const sample = trackedWorkSamplePage();
const detailOf = (page: typeof sample) => {
  assert.equal(page.selection.kind, "project");
  return page.selection.detail;
};
const linear = (identifier: string) => ({ connectionId: "linear-personal", externalId: identifier });
const trackedTicket = { where: "tracked", identifier: "CAI-4295", itemId: "owner", projectName: "Review service",
  category: "completed", workflowStateName: "Done", url: "https://linear.app/cairn/issue/CAI-4295" } as const;

void test("the member drift flag accepts true or absence and rejects other values", () => {
  const detail = detailOf(sample);
  const member = detail.members![0]!;
  const parse = (flag: object) => projectDetailSchema.safeParse({ ...detail, members: [{ ...member, ...flag }] }).success;
  const summary = { ...detail, completed: null, pullRequests: null, keelNotes: { notInKeel: 1 }, notes: [] };
  const parseSummary = (flag: object) => summaryDetailSchema.safeParse({ ...summary, members: [{ ...member, ...flag }] }).success;
  assert.equal(parse({ keelDrift: true }), true);
  assert.equal(parseSummary({ keelDrift: true }), true);
  assert.equal(parse({}), true);
  assert.equal(parseSummary({}), true);
  assert.equal(parse({ keelDrift: false }), false);
  assert.equal(parseSummary({ keelDrift: false }), false);
  assert.equal(parse({ keelDrift: "yes" }), false);
});

void test("the not-read reasons are exactly these words", () => {
  assert.deepEqual(KEEL_NOT_READ_WORDS, {
    "never-read": "not read yet", "project-not-read": "project not read", "no-connection": "connection doesn't read this team",
    "hourly-limit": "Linear's hourly limit reached", failed: "read failed", "too-old": "last answer too old",
    "named-twice": "two tasks name this ticket",
  });
});

void test("CAI-6187: keel tickets are optional and every location has a strict payload", () => {
  const full = detailOf(webV1WorstCasePage);
  const keel = full.keel!;
  const parse = (fields: object) => projectDetailSchema.safeParse({ ...full, keel: { ...keel, tasks: [{ ...keel.tasks[0], ...fields }] } });
  assert.ok(parse({}).success);
  assert.ok(parse({ ticket: null }).success);
  for (const ticket of [trackedTicket, { ...trackedTicket, projectName: null }, { identifier: "CAI-1", where: "here" }, { identifier: "CAI-1", where: "external" }]) {
    assert.ok(parse({ ticket }).success, JSON.stringify(ticket));
    assert.equal(parse({ ticket: { ...ticket, issueRef: linear(ticket.identifier) } }).success, false);
  }
  for (const ticket of [{ ...trackedTicket, where: "elsewhere" }, { ...trackedTicket, category: "done" }, { ...trackedTicket, url: "file:///ticket" },
    { ...trackedTicket, identifier: "x".repeat(201) }, { ...trackedTicket, workflowStateName: "x".repeat(201) }, { ...trackedTicket, projectName: "x".repeat(501) }]) {
    assert.equal(parse({ ticket }).success, false, JSON.stringify(ticket));
  }
});

void test("CAI-8033: a blockedBy row may name its other project tracked or in Linear, and legacy rows stay valid", () => {
  const full = detailOf(sample);
  const [member] = full.members ?? [];
  assert.ok(member);
  const parse = (blockedBy: readonly object[]) => projectDetailSchema.safeParse({ ...full, members: [{ ...member, blockedBy }] });
  const base = { issueRef: linear("CAI-9"), identifier: "CAI-9", category: "unstarted", title: null, projectName: null, url: null } as const;
  assert.ok(parse([base]).success, "legacy row without the new fields");
  assert.ok(parse([{ ...base, projectName: "Billing", projectItemId: "billing" }]).success, "tracked other project");
  assert.ok(parse([{ ...base, projectName: "Side quest", projectUrl: "https://linear.app/cairn/project/side-quest" }]).success, "untracked Linear project");
  assert.equal(parse([{ ...base, projectUrl: "file:///project" }]).success, false, "a project address must be https");
  assert.equal(parse([{ ...base, itemId: "billing" }]).success, false, "unknown keys stay refused");
});

void test("CAI-6187: fifty retained completions and a tracked ticket on every worst-case task fit the summary and frame caps", () => {
  const full = detailOf(webV1WorstCasePage);
  const keel = full.keel!;
  const retained = Array.from({ length: MAX_RETAINED_CROSS_PROJECT_MEMBERS }, (_unused, index) => {
    const identifier = `CAI-${8000 + index}`;
    return { ...full.members![0]!, issueRef: linear(identifier), identifier, category: "completed", workflowStateName: "Done",
      completedAt: sample.readAt, stage: "done-without-pr" };
  });
  const list = { rows: retained.length, revision: "A".repeat(22) };
  const detail = { ...full, keel: { ...keel, tasks: keel.tasks.map((task) => ({ ...task, ticket: trackedTicket })) }, members: [...full.members!, ...retained],
    completed: { count: retained.length, list, latest: null }, pullRequests: { distinct: 0, list: { ...list, rows: 0 } }, keelNotes: { notInKeel: 0 }, notes: [] };
  const reply = (members: unknown) => ({ ...webV1WorstCasePage, selection: { kind: "project", detail: { ...detail, members } } });
  for (const [records, reasonLength] of [[8, 280], [CLASS_CHANGES_SHOWN, CLASS_CHANGE_REASON_MAX]] as const) {
    const record = { record: "matched", from: "standard", to: "judgment", changedAt: sample.readAt, actor: "a".repeat(CLASS_CHANGE_ACTOR_MAX), reason: "r".repeat(reasonLength) };
    const withHistory = retained.map((member) => ({ ...member, classChanges: { records: Array.from({ length: records }, () => record), earlier: 0, unreadableComments: 0 } }));
    const untrimmed = encodeTrackedWorkSummary(reply([...full.members!, ...withHistory]));
    assert.equal(untrimmed.ok ? "ok" : untrimmed.failure, "too-large");
  }
  const encoded = encodeTrackedWorkSummary(reply(detail.members));
  assert.ok(encoded.ok, encoded.ok ? "" : encoded.detail);
  assert.ok(byteLength(encoded.value) < TRACKED_WORK_SUMMARY_MAX_BYTES);
  const frame = { type: "tracked-work.summary.snapshot", requestId: "r".repeat(64), summary: encoded.value };
  assert.ok(byteLength(JSON.stringify(frame)) < TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES);
  const flagged = { ...full.members![0], inAnotherKeel: true };
  const decoded = decodeTrackedWorkSummary(JSON.stringify(reply([flagged, ...detail.members.slice(1)])));
  assert.ok(decoded.ok && decoded.value.selection.kind === "project");
  assert.equal(decoded.value.selection.detail.members?.[0]?.inAnotherKeel, true);
  const malformed = encodeTrackedWorkSummary(reply([{ ...flagged, inAnotherKeel: "yes" }, ...detail.members.slice(1)]));
  assert.equal(malformed.ok ? "ok" : malformed.failure, "invalid");
});

void test("CAI-5410: both samples parse for every selection, and the worst case fits the reply limit", () => {
  for (const project of [null, ...sample.rail.map((entry) => entry.itemId), "not-on-the-rail"]) {
    assert.ok(trackedWorkPageSchema.safeParse(trackedWorkSamplePage(project)).success, String(project));
  }
  assert.equal(trackedWorkSamplePage("not-on-the-rail").selection.kind, "missing");
  assert.deepEqual(sample.rail.map((entry) => entry.status.word), ["in-progress", "blocked", "done", "not-started", "not-read-yet"]);
  const encoded = encodeTrackedWorkPage(webV1WorstCasePage);
  assert.ok(encoded.ok, encoded.ok ? "" : encoded.detail);
  assert.equal(detailOf(webV1WorstCasePage).keel?.tasks.length, 304);
  const detail = detailOf(webV1WorstCasePage);
  const key = (ref: ExternalRef) => JSON.stringify([ref.connectionId, ref.externalId]);
  assert.deepEqual(detail.members!.filter(({ keelDrift }) => keelDrift === true).map(({ issueRef }) => key(issueRef)).sort(), detail.keelNotes.notInKeel.map(key).sort());
  assert.deepEqual(webV1WorstCasePage.sources, {
    linear: { state: "connected", oldestConfirmedAt: "2026-12-05T23:50:00Z", failedOrUnread: 0 },
    github: { state: "not-read-yet", oldestConfirmedAt: null, failedOrUnread: 0 }, // no member is completed, so no merge read is current
  });
});

void test("CAI-5693: a page carries one line per silent machine with one of six reason codes, and refuses any other code", () => {
  assert.deepEqual(TRACKED_WORK_NOT_REPORTING_REASONS, [
    "offline", "never-connected", "connector-too-old", "roster-not-sent", "roster-stale", "host-not-set-up",
  ]);
  const silent = { machine: "linux-host", reason: "offline" };
  assert.ok(trackedWorkPageSchema.safeParse({ ...sample, notReporting: [silent] }).success);
  for (const reason of ["revoked", "Offline. Start the machine or its Cairn connector.", ""]) {
    assert.equal(trackedWorkPageSchema.safeParse({ ...sample, notReporting: [{ ...silent, reason }] }).success, false, reason);
  }
  assert.equal(trackedWorkPageSchema.safeParse({ ...sample, notReporting: [{ ...silent, text: "extra" }] }).success, false, "no free text rides along");
});

void test("CAI-8032: idle needs its reason and ready-to-deploy takes no reason, while both carry their counts", () => {
  assert.ok(projectStatusSchema.safeParse({ word: "idle", reason: "No active lane or open PR" }).success);
  assert.ok(projectStatusSchema.safeParse({ word: "idle", reason: "Ready tickets waiting for a lane", blocked: 2, needYou: 1, notConnected: ["studio"] }).success);
  assert.equal(projectStatusSchema.safeParse({ word: "idle" }).success, false, "idle without its reason");
  assert.equal(projectStatusSchema.safeParse({ word: "idle", reason: "x", notConnected: [] }).success, false, "notConnected is never an empty list");
  assert.ok(projectStatusSchema.safeParse({ word: "ready-to-deploy" }).success);
  assert.ok(projectStatusSchema.safeParse({ word: "ready-to-deploy", needYou: 2 }).success);
  assert.equal(projectStatusSchema.safeParse({ word: "ready-to-deploy", reason: "merged" }).success, false, "ready-to-deploy has no reason field");
});

void test("CAI-5410: a project status is never in review or waiting on a read, while a ticket row state can be in review", () => {
  for (const word of ["in-review", "unreachable", "waiting-for-deploy"]) assert.equal(projectStatusSchema.safeParse({ word }).success, false, word);
  assert.equal(rowStateSchema.parse("in-review"), "in-review");
  assert.equal(projectStatusSchema.safeParse({ word: "blocked" }).success, false, "blocked needs its reason");
});

void test("CAI-6644: a ticket row may wait on a run", () => {
  assert.equal(rowStateSchema.safeParse("waiting-on-run").success, true);
});

void test("CAI-6286: a lane's row state on the page is never a CI state, which the web takes from the pull requests", () => {
  const detail = detailOf(sample);
  const withRowState = (rowState: string) => projectDetailSchema.safeParse({ ...detail, assignments: detail.assignments.map((assignment) => ({ ...assignment, rowState })) }).success;
  assert.deepEqual(["idle", "in-ci", "ci-failed"].map(withRowState), [true, false, false]);
});

void test("CAI-5410: each source has one status, and a source not read yet shows no time", () => {
  const withSources = (sources: object) => trackedWorkPageSchema.safeParse({ ...sample, sources }).success;
  const { linear: linearStatus, github: githubStatus } = sample.sources;
  assert.ok(withSources({ linear: linearStatus, github: githubStatus }));
  assert.equal(withSources({ linear: linearStatus }), false, "GitHub has no status");
  const time = sample.readAt;
  assert.equal(withSources({ linear: { state: "not-read-yet", oldestConfirmedAt: time, failedOrUnread: 0 }, github: githubStatus }), false, "not read yet with a time");
  assert.equal(withSources({ linear: { state: "connected", oldestConfirmedAt: time, failedOrUnread: 1 }, github: githubStatus }), false, "connected with a failure");
  assert.equal(withSources({ linear: { state: "partial", oldestConfirmedAt: time, failedOrUnread: 0 }, github: githubStatus }), false, "partial with nothing failed");
});

void test("CAI-5410: a confirmed empty membership and a membership not read yet are different values", () => {
  assert.deepEqual(detailOf(trackedWorkSamplePage("antigravity")).members, []);
  assert.equal(detailOf(trackedWorkSamplePage("muse")).members, null);
});

void test("CAI-5410: a rail entry carrying ticket or keel bodies is refused", () => {
  const [entry] = sample.rail;
  assert.ok(railEntrySchema.safeParse(entry).success);
  assert.equal(railEntrySchema.safeParse({ ...entry, members: detailOf(sample).members }).success, false);
  assert.equal(railEntrySchema.safeParse({ ...entry, keel: { sections: [], tasks: [], criticalPath: [] } }).success, false);
});

/**
 * Read by hand from the json keel block of openspec/changes/cross-machine-control-plane/tasks.md at 2c5285b3e (main): a
 * task maps to the ticket its block row names, and a null block ticket maps to nothing, whatever the task line names.
 * Every non-null block ticket is listed.
 */
const PREVIEW_TICKET: Readonly<Record<string, string | null>> = {
  "1.5": null, // its line names CAI-1374 as landing history
  "6.3": null, // never CAI-1648, the ticket for 10.13's subject
  "5.8": null, // its line names two tickets
  "9.1": null, // its line names CAI-2024
  "16.1": null, // its line names CAI-2856
  "9.8": "CAI-3283",
  "11.13": "CAI-3278", // CAI-2224 is Done
  "11.17": "CAI-3280",
  "14.6": "CAI-3277",
  "14.7": "CAI-3281",
  "14.9": "CAI-3282",
  "16.13": "CAI-3279",
  "17.9": "CAI-3545",
  "20.1": "CAI-3246",
  "20.2": "CAI-3474",
  "20.3": "CAI-3479",
  "20.4": "CAI-3496",
  "22.2": "CAI-3224",
  "22.3": "CAI-3180",
  "22.5": "CAI-3250",
  "22.6": "CAI-3288",
  "22.7": "CAI-3300",
};

void test("CAI-5410: the preview maps keel tasks by the keel block rule and keeps historical tasks as task numbers", () => {
  const worst = detailOf(webV1WorstCasePage);
  const mapped = new Map(worst.taskMapping.map((row) => [row.task, row.issueRef.externalId]));
  for (const [task, ticket] of Object.entries(PREVIEW_TICKET)) assert.equal(mapped.get(task) ?? null, ticket, task);
  assert.deepEqual([...mapped.keys()].sort(), Object.entries(PREVIEW_TICKET).filter(([, ticket]) => ticket !== null).map(([task]) => task).sort(), "only block tickets map");
  const members = new Map((worst.members ?? []).map((member) => [member.identifier, member]));
  assert.equal(members.has("CAI-1648"), false, "no member for 6.3");
  assert.equal(members.has("CAI-2224"), false, "no member for 11.13's Done ticket");
  const titles = new Map(worst.keel?.tasks.map((task) => [task.task, task.title]));
  for (const row of worst.taskMapping) assert.equal(members.get(row.issueRef.externalId)?.title, titles.get(row.task), row.task);
});

const byteLength = (json: string) => new TextEncoder().encode(json).byteLength;

void test("CAI-5410: a reply one UTF-8 byte over the limit is refused, and one at the limit is accepted", () => {
  assert.equal(TRACKED_WORK_PAGE_MAX_BYTES, 1_835_008, "the published limit, written out");
  assert.ok(MAX_TRACKED_WORK_REPLY_BYTES < 4_194_304, "the reply fits the uplink's frame");
  const json = JSON.stringify({ ...sample, tiers: sample.tiers.map((tier) => ({ ...tier, label: `${tier.label} €` })) });
  const outcome = (bytes: number) => {
    const decoded = decodeTrackedWorkPage(json + " ".repeat(bytes - byteLength(json)));
    return decoded.ok ? "ok" : decoded.failure;
  };
  assert.equal(outcome(1_835_008), "ok");
  assert.equal(outcome(1_835_009), "too-large");
});

void test("CAI-5519: a page the size of the real 1,190-ticket Web V1 project encodes, though it is over the old 512 KiB limit", () => {
  const template = detailOf(sample);
  const sized = <Row,>(build: (padding: string) => Row, bytes: number) => build("x".repeat(bytes - byteLength(JSON.stringify(build("")))));
  const member = sized((title) => ({ ...template.members![0]!, title: `T${title}` }), 497 - 1);
  const pullRequest = sized((name) => ({ prRef: linear("PR"), issueRef: member.issueRef, name: `P${name}`, url: null, merge: null }), 232 - 1);
  const note = sized((externalId) => ({ code: "linked-pr-missing", subject: { connectionId: "linear", externalId: `N${externalId}` } }), 199);
  const detail = { ...template, members: Array(1190).fill(member), pullRequests: Array(1196).fill(pullRequest), notes: Array(726).fill(note) };
  const encoded = encodeTrackedWorkPage({ ...sample, selection: { kind: "project", detail } });
  assert.ok(encoded.ok, encoded.ok ? "" : encoded.detail);
  assert.ok(byteLength(encoded.value) > 1_000_000, `${byteLength(encoded.value)} bytes, the measured reply was 1,015,463`);
});

void test("the words for a pull request's last review round, for each state of the read and each judged commit", () => {
  const round = (judged: "current-commit" | "other-commit" | "current-commit-unknown", number = 2, result: ReviewRound["result"] = "SHIP") =>
    ({ state: "round", judged, round: { number, result, commit: "a".repeat(40), at: "2026-12-06T10:00:00.000Z", worst: "none", touches: [] as [] } }) as const;
  const failed = (review: ReturnType<typeof round> | { state: "none" } | null) =>
    ({ state: "failed", failure: "offline", lastGood: review === null ? null : { review, ageMs: 600_000 } }) as const;
  const cases: readonly (readonly [PullRequestReview, string])[] = [
    [{ state: "not-read" }, "Not read yet"],
    [{ state: "none" }, "No review yet"],
    [failed(null), "Could not be read"],
    [failed(round("current-commit")), "Round 2: SHIP (could not be read again)"],
    [failed({ state: "none" }), "No review yet (could not be read again)"],
    [round("current-commit"), "Round 2: SHIP"],
    [round("other-commit", 1, "HOLD"), "Round 1: HOLD, not the current commit"],
    [round("current-commit-unknown"), "Round 2: SHIP, current commit unknown"],
    [round("current-commit", 3, "not-recorded"), "Round 3: result not recorded"],
    [round("current-commit", 3, "no-result"), "Round 3: no result"],
    [round("other-commit", 3, "findings-not-recorded"), "Round 3: findings not recorded, not the current commit"],
  ];
  assert.deepEqual(cases.map(([review]) => reviewRoundText(review)), cases.map(([, words]) => words));
});

void test("CAI-5467: a reply decodes with or without notSetUp, and an unknown section or field is still refused", () => {
  assert.deepEqual(TRACKED_WORK_SECTIONS, ["lanes", "assignments", "asks", "keel", "mirror", "reviewRounds", "merge", "directors"]);
  const outcome = (page: unknown) => {
    const decoded = decodeTrackedWorkPage(JSON.stringify(page));
    return decoded.ok ? decoded.value.notSetUp ?? "absent" : decoded.failure;
  };
  assert.equal(outcome(sample), "absent");
  assert.deepEqual(outcome({ ...sample, notSetUp: ["lanes", "keel"] }), ["lanes", "keel"]);
  assert.deepEqual(outcome({ ...sample, notSetUp: [] }), []);
  assert.equal(outcome({ ...sample, notSetUp: ["director"] }), "invalid");
  assert.equal(outcome({ ...sample, notSetUpLater: [] }), "invalid");
});

void test("CAI-5467: the largest valid request fits its bound, a longer one is refused, and the reply cap holds the worst escaped page", () => {
  const worst = "\u0001".repeat(200);
  const largest = { directors: { scope: "director", director: { name: worst, node: worst } }, project: worst };
  const encoded = encodeTrackedWorkPageRequest(largest);
  assert.ok(encoded.ok && byteLength(encoded.value) <= TRACKED_WORK_REQUEST_MAX_BYTES);
  assert.equal(decodeTrackedWorkPageRequest(encoded.value).ok, true);
  assert.equal(decodeTrackedWorkPageRequest(`${encoded.value}${" ".repeat(TRACKED_WORK_REQUEST_MAX_BYTES)}`).ok, false);
  const reply = { type: "tracked-work.page.snapshot", requestId: "r".repeat(64), page: '"'.repeat(TRACKED_WORK_PAGE_MAX_BYTES) };
  assert.equal(byteLength(JSON.stringify(reply)), MAX_TRACKED_WORK_REPLY_BYTES);
});

void test("CAI-5521: the summary and slice codecs hold their published caps, and refuse an unknown note, a long slice or an oversized request", () => {
  assert.deepEqual([TRACKED_WORK_SUMMARY_MAX_BYTES, TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES, TRACKED_WORK_SLICE_MAX_BYTES, TRACKED_WORK_SLICE_FRAME_MAX_BYTES, TRACKED_WORK_SLICE_MAX_ROWS],
    [393_216, 491_520, 131_072, 196_608, 50], "the published caps, written out");
  const full = detailOf(sample);
  const list = { rows: 0, revision: "A".repeat(22) };
  const { members } = full;
  const detail = { ...full, completed: { count: 0, list, latest: null }, pullRequests: { distinct: 0, list }, keelNotes: { notInKeel: full.keelNotes.notInKeel.length }, notes: [] };
  const summary = JSON.stringify({ ...sample, selection: { kind: "project", detail } });
  const worst = "\u0001".repeat(200);
  const request = { directors: { scope: "director", director: { name: worst, node: worst } }, project: worst, list: "pull-requests", revision: list.revision, cursor: `t1_${"c".repeat(200)}` };
  const slice = (rows: number) => JSON.stringify({ request, readAt: sample.readAt, result: { kind: "completed", rows: Array(rows).fill(members![0]), nextCursor: null } });
  const padded = (json: string, size: number) => json + " ".repeat(size - byteLength(json));
  const outcome = (decoded: { ok: boolean; failure?: string }) => (decoded.ok ? "ok" : decoded.failure);
  const encodedRequest = encodeTrackedWorkSliceRequest(request);
  assert.ok(encodedRequest.ok && byteLength(encodedRequest.value) <= TRACKED_WORK_REQUEST_MAX_BYTES, "the largest slice request fits");
  const cases: readonly [string, () => { ok: boolean; failure?: string }, string][] = [
    ["a summary at its cap", () => decodeTrackedWorkSummary(padded(summary, TRACKED_WORK_SUMMARY_MAX_BYTES)), "ok"],
    ["a summary one byte over", () => decodeTrackedWorkSummary(padded(summary, TRACKED_WORK_SUMMARY_MAX_BYTES + 1)), "too-large"],
    ["a review note grouped by team", () => decodeTrackedWorkSummary(summary.replace('"notes":[]', '"notes":[{"code":"review-state-not-set","teamId":"web","members":3}]')), "ok"],
    ["an unknown note", () => decodeTrackedWorkSummary(summary.replace('"notes":[]', '"notes":[{"code":"other","teamId":"web","members":3}]')), "invalid"],
    ["a slice of the most rows at its cap", () => decodeTrackedWorkSlice(padded(slice(TRACKED_WORK_SLICE_MAX_ROWS), TRACKED_WORK_SLICE_MAX_BYTES)), "ok"],
    ["a slice one byte over", () => decodeTrackedWorkSlice(padded(slice(1), TRACKED_WORK_SLICE_MAX_BYTES + 1)), "too-large"],
    ["a slice one row over", () => decodeTrackedWorkSlice(slice(TRACKED_WORK_SLICE_MAX_ROWS + 1)), "invalid"],
    ["a slice request without a revision", () => decodeTrackedWorkSliceRequest(JSON.stringify({ ...request, revision: undefined })), "invalid"],
    ["a slice request over its cap", () => decodeTrackedWorkSliceRequest(padded(encodedRequest.ok ? encodedRequest.value : "", TRACKED_WORK_REQUEST_MAX_BYTES + 1)), "too-large"],
  ];
  for (const [name, decode, expected] of cases) assert.equal(outcome(decode()), expected, name);
});

void test("CAI-5430: the page and the summary decode every keel note, and refuse one missing its task or with an unknown reason", () => {
  const keelNotes = [
    { code: "keel-check-unavailable", read: "keel", reason: "failed", failure: "keel-rejected:duplicate-ticket" },
    { code: "keel-check-unavailable", read: "membership", reason: "behind-membership", failure: null },
    { code: "ticket-not-in-keel", subject: linear("CAI-7") },
    { code: "task-without-ticket", task: "1.3" },
    { code: "keel-ticket-not-member", task: "1.4", ticket: "CAI-9" },
    { code: "task-state-disagrees", task: "1.2", subject: linear("CAI-2"), checked: true },
    { code: "wait-missing-from-keel", task: "1.2", subject: linear("CAI-2"), ticket: "CAI-2" },
    { code: "wait-missing-from-keel", task: "1.3", subject: linear("CAI-3"), ticket: "CAI-3", trigger: true },
    { code: "dependency-disagrees", task: "1.2", ticket: "CAI-2", blocker: "CAI-1", planHasReverse: true },
  ];
  const full = detailOf(sample);
  const list = { rows: 0, revision: "A".repeat(22) };
  const summaryDetail = { ...full, completed: { count: 0, list, latest: null }, pullRequests: { distinct: 0, list }, keelNotes: { notInKeel: 0 } };
  const decode = (notes: readonly unknown[]) => [
    decodeTrackedWorkPage(JSON.stringify({ ...sample, selection: { kind: "project", detail: { ...full, notes } } })).ok,
    decodeTrackedWorkSummary(JSON.stringify({ ...sample, selection: { kind: "project", detail: { ...summaryDetail, notes } } })).ok,
  ];
  assert.deepEqual(decode(keelNotes), [true, true]);
  assert.deepEqual(decode([{ code: "task-without-ticket" }]), [false, false], "a task note without its task");
  assert.deepEqual(decode([{ ...keelNotes[0], reason: "slow" }]), [false, false], "an unknown reason");
});

const at = (minute: number) => new Date(Date.UTC(2026, 11, 6, 14, minute)).toISOString();
const NOW = Date.parse(at(60));
const freshness = { now: NOW, staleAfterMs: { project: 1_800_000, membership: 1_800_000, links: 1_800_000, merge: 1_800_000, keel: 1_800_000 } };
type Stored<Role extends "project" | "membership" | "links" | "merge"> = Exclude<Observation<Role>, { outcome: "unread" }>;
const attempt = (readAt: string, sequence = 1) => ({ sequence, startedAt: readAt, readAt, sourceChangedAt: null });

function readRow<Role extends "project" | "membership" | "links" | "merge">(scope: Extract<RefreshScope, { role: Role }>, snapshot: StoredSnapshot<Role>, readAt: string): Stored<Role> {
  const times = attempt(readAt);
  return { scope, latest: { ...times, outcome: "read", failure: null }, confirmed: { ...times, outcome: "read", snapshot }, lastGood: { ...times, snapshot } };
}
const failedLater = <Row extends Stored<"project" | "membership" | "links" | "merge">>(row: Row, failedAt: string): Row =>
  ({ ...row, latest: { ...attempt(failedAt, 2), outcome: "failed", failure: "502 Bad Gateway" } });
const neverConfirmed = <Row extends Stored<"project" | "membership" | "links" | "merge">>(row: Row, failedAt: string): Row =>
  ({ ...failedLater(row, failedAt), confirmed: null, lastGood: null });

const project = { name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work" };
const completion = (minute: number) => ({ sourceChangedAt: at(minute), sequence: 1, startedAt: at(minute) });
function completedMember(identifier: string, minute = 30): StoredSnapshot<"membership">["members"][number] {
  return {
    issueRef: linear(identifier), presence: "present", identifier, title: `Ship ${identifier}`, url: `https://linear.app/cairn/issue/${identifier}`,
    teamId: "team", workflowStateId: "done", workflowStateName: "Done", category: "completed",
    priorityRank: null, transitions: [], blockedBy: [], sourceChangedAt: at(minute), completedAt: at(minute), completion: completion(minute),
  };
}
const pr = (number: number): ExternalRef => ({ connectionId: "github", externalId: `trig-point/cairn#${number}` });
const repository = { connectionId: "github", externalId: "trig-point/cairn" };
const linksScope = (minute = 30) => ({ role: "links", completion: completion(minute) }) as const;
const mergeScope = (identifier: string, minute = 30) => ({ role: "merge", memberRef: linear(identifier), completion: completion(minute), linkGeneration: 1 }) as const;

/** One item: project and membership read at 14:40, member CAI-1 completed with links to `prs` read at 14:45, each merge read at 14:50. */
function evidence(prs: readonly number[] = [1]) {
  const linkRow: SubjectRow<"links"> = {
    subject: linear("CAI-1"),
    observation: readRow(linksScope(), { links: prs.map((number) => ({ prRef: pr(number), linkGeneration: 1 })) }, at(45)),
  };
  return {
    items: [{
      project: readRow({ role: "project" }, project, at(40)),
      membership: readRow({ role: "membership" }, { members: [completedMember("CAI-1")] }, at(40)),
    }],
    links: [linkRow],
    merges: prs.map((number): SubjectRow<"merge"> => ({ subject: pr(number), observation: readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "open" }, at(50)) })),
  } satisfies SourceEvidence;
}
const statuses = (input: SourceEvidence) => deriveSourceStatuses(input, freshness);

void test("CAI-5410: with zero scopes, or only unread ones, a source is not read yet with no time", () => {
  assert.deepEqual(statuses({ items: [], links: [], merges: [] }), {
    linear: { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 },
    github: { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 },
  });
  const unread = { outcome: "unread" } as const;
  assert.deepEqual(statuses({ items: [{ project: unread, membership: unread }], links: [], merges: [] }).linear,
    { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 2 });
  assert.deepEqual(statuses(evidence()).github, { state: "connected", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 0 });
});

void test("the last read is the newest current confirmation, including absence", () => {
  const base = evidence([1, 2, 3, 4]);
  const [old, absent, failed, refused] = base.merges;
  assert.ok(old && absent && failed && refused);
  const [item] = base.items;
  assert.ok(item);
  const absence = { ...attempt(at(52), 2), outcome: "absent", snapshot: null } as const;
  const newer = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "open" }, at(56));
  const merges = [old, { ...absent, observation: { ...absent.observation, latest: { ...absence, failure: null }, confirmed: absence } },
    { ...refused, observation: refusedLater(newer) }];
  const input = { ...base, items: [{ ...item, project: readRow({ role: "project" }, project, at(10)) }], merges };
  assert.equal(statuses(input).github.lastReadAt, at(52));
  const sources = statuses({ ...input, merges: [...merges, { ...failed, observation: failedLater(newer, at(57)) }] });
  assert.deepEqual(sources, {
    linear: { state: "stale", oldestConfirmedAt: at(10), lastReadAt: at(45), failedOrUnread: 0 },
    github: { state: "partial", oldestConfirmedAt: at(50), lastReadAt: at(56), failedOrUnread: 1 },
  });
});

void test("CAI-5410: a source whose reads all failed before any confirmation is partial with no time", () => {
  const [item] = evidence().items;
  assert.ok(item);
  const failed = { project: neverConfirmed(item.project, at(55)), membership: neverConfirmed(item.membership, at(55)) };
  assert.deepEqual(statuses({ items: [failed], links: [], merges: [] }), {
    linear: { state: "partial", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 2 },
    github: { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 },
  });
});

const refusedLater = <Row extends Stored<"merge">>(row: Row): Row => ({ ...row, latest: { ...attempt(at(58), 2), outcome: "failed", failure: "no-access" } });

void test("CAI-6641: refused reads beside good ones leave the source connected with nothing to count, however old their copy", () => {
  const base = evidence([1, 2, 3]);
  const [good, stale, never] = base.merges;
  const old = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "open" }, at(0));
  const merges = [good!, { ...stale!, observation: refusedLater(old) }, { ...never!, observation: { ...refusedLater(old), confirmed: null, lastGood: null } }];
  assert.deepEqual(statuses({ ...base, merges }).github, { state: "connected", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 0 });
});

void test("CAI-6641: a source with nothing but refused reads is not read yet, with no time and nothing to count", () => {
  const base = evidence([1, 2]);
  const merges = base.merges.map((row) => ({ ...row, observation: refusedLater(row.observation) }));
  assert.deepEqual(statuses({ ...base, merges }).github, { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 });
});

void test("CAI-6641: a real failure beside a refused read still makes the source partial and counts once", () => {
  const base = evidence([1, 2, 3]);
  const [good, refused, broken] = base.merges;
  const merges = [good!, { ...refused!, observation: refusedLater(refused!.observation) }, { ...broken!, observation: failedLater(broken!.observation, at(58)) }];
  assert.deepEqual(statuses({ ...base, merges }).github, { state: "partial", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 1 });
});

void test("CAI-5410: failed or unread reads beside successes make a partial source that keeps the oldest shown confirmation", () => {
  const base = evidence([1, 2]);
  const [item] = base.items;
  assert.ok(item);
  const input = { ...base, items: [{ ...item, project: failedLater(item.project, at(58)) }], merges: base.merges.slice(0, 1) };
  assert.deepEqual(statuses(input), {
    linear: { state: "partial", oldestConfirmedAt: at(40), lastReadAt: at(45), failedOrUnread: 1 },
    github: { state: "partial", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 1 },
  });
});

void test("CAI-5410: one old confirmation makes the source stale and is the time it shows, however recent the others are", () => {
  const base = evidence();
  const [item] = base.items;
  assert.ok(item);
  const input = { ...base, items: [{ ...item, project: readRow({ role: "project" }, project, at(10)) }] };
  assert.deepEqual(statuses(input).linear, { state: "stale", oldestConfirmedAt: at(10), lastReadAt: at(45), failedOrUnread: 0 });
  assert.deepEqual(statuses(base).linear, { state: "connected", oldestConfirmedAt: at(40), lastReadAt: at(45), failedOrUnread: 0 });
});

void test("CAI-5733: a merged PR's old merge read never dates a source that also has a failed read", () => {
  const base = evidence([1, 2]);
  const [first, second] = base.merges;
  assert.ok(first && second);
  const merged = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "merged", deliveredRevision: "abc123" }, at(1));
  const input = { ...base, merges: [{ ...first, observation: merged }, { ...second, observation: neverConfirmed(second.observation, at(58)) }] };
  assert.deepEqual(statuses(input).github, { state: "partial", oldestConfirmedAt: null, lastReadAt: at(1), failedOrUnread: 1 });
  const closed = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "closed-unmerged" }, at(1));
  assert.deepEqual(statuses({ ...base, merges: [{ ...first, observation: closed }, second] }).github, { state: "connected", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 0 });
});

void test("CAI-5733: a source with a failed read still says stale when a read that can go stale is past its limit", () => {
  const base = evidence();
  const [item] = base.items;
  assert.ok(item);
  const oldProjectFailedMembership = { ...item, project: readRow({ role: "project" }, project, at(10)), membership: failedLater(item.membership, at(58)) };
  assert.deepEqual(statuses({ ...base, items: [oldProjectFailedMembership] }).linear, { state: "stale", oldestConfirmedAt: at(10), lastReadAt: at(45), failedOrUnread: 1 });
});

void test("CAI-5733: a stale open PR dates the source and keeps its failed count beside an old merged PR and a never confirmed one", () => {
  const base = evidence([1, 2, 3]);
  const [merged, open, unconfirmed] = base.merges;
  assert.ok(merged && open && unconfirmed);
  const mergedRead = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "merged", deliveredRevision: "abc123" }, at(1));
  const openRead = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "open" }, at(10));
  const merges = [{ ...merged, observation: mergedRead }, { ...open, observation: openRead }, { ...unconfirmed, observation: neverConfirmed(unconfirmed.observation, at(58)) }];
  assert.deepEqual(statuses({ ...base, merges }).github, { state: "stale", oldestConfirmedAt: at(10), lastReadAt: at(10), failedOrUnread: 1 });
});

void test("CAI-5733: a PR confirmed missing still ages the source beside an old merged PR", () => {
  const base = evidence([1, 2]);
  const [merged, missing] = base.merges;
  assert.ok(merged && missing);
  const mergedRead = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "merged", deliveredRevision: "abc123" }, at(1));
  const absence = { ...attempt(at(10), 2), outcome: "absent", snapshot: null } as const;
  const absentRead = { ...missing.observation, latest: { ...absence, failure: null }, confirmed: absence };
  const merges = [{ ...merged, observation: mergedRead }, { ...missing, observation: absentRead }];
  assert.deepEqual(statuses({ ...base, merges }).github, { state: "stale", oldestConfirmedAt: at(10), lastReadAt: at(10), failedOrUnread: 0 });
});

void test("CAI-5279: an item's own refresh interval decides whether its project and membership reads are stale", () => {
  const base = evidence();
  const [item] = base.items;
  assert.ok(item);
  const own = (staleAfterMs: number | null) => statuses({ ...base, items: [{ ...item, staleAfterMs: { project: staleAfterMs, membership: staleAfterMs } }] }).linear.state;
  assert.deepEqual([own(60_000), own(null), own(3_600_000)], ["stale", "connected", "connected"]);
});

void test("CAI-5410: a removed member's old failure and an earlier completion's failure never count", () => {
  const base = evidence();
  const [currentLinks] = base.links;
  assert.ok(currentLinks);
  const removedLinks = { subject: linear("CAI-2"), observation: neverConfirmed(readRow(linksScope(), { links: [{ prRef: pr(9), linkGeneration: 1 }] }, at(20)), at(21)) };
  const earlierCompletion = { subject: linear("CAI-1"), observation: neverConfirmed(readRow(linksScope(5), { links: [] }, at(6)), at(7)) };
  const removedMerge = { subject: pr(9), observation: neverConfirmed(readRow(mergeScope("CAI-2"), { repositoryRef: repository, state: "open" }, at(22)), at(23)) };
  const input = { ...base, links: [removedLinks, earlierCompletion, currentLinks], merges: [...base.merges, removedMerge] };
  assert.deepEqual(statuses(input), statuses(base));
  assert.deepEqual(Object.values(statuses(input)).map((status) => status.state), ["connected", "connected"]);
});

void test("CAI-5410: a PR confirmed missing counts as confirmed at its absence, never at its older snapshot", () => {
  const base = evidence();
  const [merge] = base.merges;
  assert.ok(merge);
  const snapshotAt = readRow(mergeScope("CAI-1"), { repositoryRef: repository, state: "open" }, at(5));
  const absence = { ...attempt(at(50), 2), outcome: "absent", snapshot: null } as const;
  const missing = { ...snapshotAt, latest: { ...absence, failure: null }, confirmed: absence };
  assert.deepEqual(statuses({ ...base, merges: [{ ...merge, observation: missing }] }).github,
    { state: "connected", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 0 });
});

void test("CAI-5410: a project confirmed gone counts only its project read, whatever membership, links and merges it kept", () => {
  const base = evidence();
  const [item] = base.items;
  assert.ok(item);
  const absence = { ...attempt(at(55), 2), outcome: "absent", snapshot: null } as const;
  const gone = { ...item.project, latest: { ...absence, failure: null }, confirmed: absence };
  assert.deepEqual(statuses({ ...base, items: [{ ...item, project: gone }] }), {
    linear: { state: "connected", oldestConfirmedAt: at(55), lastReadAt: at(55), failedOrUnread: 0 },
    github: { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 },
  });
});

void test("both board codecs keep last-read times and strip unknown keys from every source status", () => {
  const variants = [
    { state: "connected", oldestConfirmedAt: at(40), lastReadAt: at(50), failedOrUnread: 0 },
    { state: "stale", oldestConfirmedAt: at(10), lastReadAt: at(50), failedOrUnread: 0 },
    { state: "partial", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 1 },
    { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 },
  ];
  for (const status of variants) {
    const frame = { ...sample, selection: { kind: "none" }, sources: { linear: status, github: { ...status, futureField: at(55) } } };
    const json = JSON.stringify(frame);
    assert.equal(decodeTrackedWorkPage(json).ok, false);
    assert.equal(decodeTrackedWorkSummary(json).ok, false);
    for (const decode of [decodeTrackedWorkPageTolerant, decodeTrackedWorkSummaryTolerant]) {
      const decoded = decode(json);
      assert.ok(decoded.ok, decoded.ok ? "" : decoded.detail);
      assert.deepEqual(decoded.value.sources, { linear: status, github: status });
    }
  }
});

void test("CAI-5559: an older reader skips a section and fields a newer server adds, and still refuses a bad known value", () => {
  type Loose = { readAt: string; notSetUp: unknown[]; sources: { github: Record<string, unknown> }; selection: { detail: { pullRequests: [Record<string, unknown>]; members: [Record<string, unknown>] } } };
  const looseCopy = (page: unknown) => JSON.parse(JSON.stringify(page)) as Loose;
  const newer = looseCopy({ ...sample, notSetUp: ["keel", "deploys", "merge"] });
  newer.sources.github.noAccess = "none";
  newer.selection.detail.pullRequests[0].futureField = "A value";
  // As a tab from before CAI-5462 drops a member's classChanges.
  newer.selection.detail.members[0].laterHistory = { records: [] };
  const decoded = decodeTrackedWorkPageTolerant(JSON.stringify(newer));
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.detail);
  assert.deepEqual(decoded.value, { ...sample, notSetUp: ["keel", "merge"] });
  assert.equal(decodeTrackedWorkPage(JSON.stringify(newer)).ok, false, "the strict decode still refuses it");

  const failureOf = (change: (page: Loose) => void) => {
    const page = looseCopy(newer);
    change(page);
    const result = decodeTrackedWorkPageTolerant(JSON.stringify(page));
    return result.ok ? "ok" : result.failure;
  };
  assert.equal(failureOf((page) => { page.readAt = "yesterday"; }), "invalid");
  assert.equal(failureOf((page) => { page.sources.github.state = "elsewhere"; }), "invalid");
  assert.equal(failureOf((page) => { page.notSetUp.push(7); }), "invalid");
  assert.equal(failureOf((page) => { page.selection.detail.pullRequests[0].url = "not a link"; }), "invalid");
  assert.equal(failureOf((page) => { page.selection.detail.members[0].classChanges = { records: [{ record: "later", changedAt: at(1) }], earlier: 0, unreadableComments: 0 }; }), "invalid");
});

void test("CAI-5565: the PR title and the no-access owners are optional page fields, so the page without them stays valid and a reply with them decodes", () => {
  type Loose = { selection: { detail: { noAccess?: string[]; pullRequests: [Record<string, unknown>] } } };
  const plain = JSON.parse(JSON.stringify(sample)) as Loose;
  assert.equal(decodeTrackedWorkPage(JSON.stringify(plain)).ok, true);
  const extended = JSON.parse(JSON.stringify(sample)) as Loose;
  extended.selection.detail.pullRequests[0].title = "Wire the merge phase";
  extended.selection.detail.noAccess = ["acme"];
  const decoded = decodeTrackedWorkPage(JSON.stringify(extended));
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.detail);
  assert.deepEqual(decoded.value, extended);
  extended.selection.detail.pullRequests[0].title = "two\nlines";
  assert.equal(decodeTrackedWorkPage(JSON.stringify(extended)).ok, false);
});

void test("CAI-5426: a keel read counts as a GitHub read, a failed attempt makes GitHub partial, and an item with no keel source adds none", () => {
  const scope = { role: "keel", repository: "trig-point/cairn", changeId: "tracked-work-items" } as const;
  const snapshot = { sections: [], tasks: [] };
  const times = attempt(at(40));
  const accepted: Observation<"keel"> = { scope, latest: { ...times, outcome: "read", failure: null }, confirmed: { ...times, outcome: "read", snapshot }, lastGood: { ...times, snapshot } };
  const failedAfter: Observation<"keel"> = { ...accepted, latest: { ...attempt(at(55), 2), outcome: "failed", failure: "keel-truncated" } };
  const base = evidence([1]);
  const status = (keel?: Observation<"keel">) => statuses({ ...base, items: [{ ...base.items[0]!, ...keel === undefined ? {} : { keel } }] });
  const github = [status(), status(accepted), status(failedAfter), status({ outcome: "unread" })].map((result) => result.github);
  assert.deepEqual(github, [
    { state: "connected", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 0 },
    { state: "connected", oldestConfirmedAt: at(40), lastReadAt: at(50), failedOrUnread: 0 },
    { state: "partial", oldestConfirmedAt: at(40), lastReadAt: at(50), failedOrUnread: 1 },
    { state: "partial", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 1 },
  ]);
  assert.deepEqual(status(failedAfter).linear, status().linear);
});

void test("CAI-5735: a keel read that failed with keel-not-found leaves the GitHub source connected, and any other keel failure still counts", () => {
  const scope = { role: "keel", repository: "trig-point/tare", changeId: "tracked-work-items" } as const;
  const keelFailed = (failure: string): Observation<"keel"> => ({ scope, latest: { ...attempt(at(55)), outcome: "failed", failure }, confirmed: null, lastGood: null });
  const base = evidence([1]);
  const github = (failure: string) => statuses({ ...base, items: [{ ...base.items[0]!, keel: keelFailed(failure) }] }).github;
  assert.deepEqual(github("keel-not-found"), { state: "connected", oldestConfirmedAt: at(50), lastReadAt: at(50), failedOrUnread: 0 });
  assert.deepEqual([github("keel-truncated"), github("forbidden")].map(({ state }) => state), ["partial", "partial"]);
});

void test("CAI-5735: a keel that was accepted once and then fails with keel-not-found still counts as a failed GitHub read", () => {
  const scope = { role: "keel", repository: "trig-point/cairn", changeId: "tracked-work-items" } as const;
  const snapshot = { sections: [], tasks: [] };
  const times = attempt(at(40));
  const archived: Observation<"keel"> = {
    scope, latest: { ...attempt(at(55), 2), outcome: "failed", failure: "keel-not-found" },
    confirmed: { ...times, outcome: "read", snapshot }, lastGood: { ...times, snapshot },
  };
  const base = evidence([1]);
  assert.deepEqual(statuses({ ...base, items: [{ ...base.items[0]!, keel: archived }] }).github, { state: "partial", oldestConfirmedAt: at(40), lastReadAt: at(50), failedOrUnread: 1 });
});

void test("CAI-5779: free lanes is known with a nonnegative safe count or unknown with none, and a part is uppercase letters or absent", () => {
  type Loose = { freeLanes?: unknown; selection: { detail: { keel: { tasks: Record<string, unknown>[] } } } };
  const outcome = (change: (page: Loose) => void) => {
    const page = JSON.parse(JSON.stringify(webV1WorstCasePage)) as Loose;
    change(page);
    return decodeTrackedWorkPage(JSON.stringify(page)).ok;
  };
  const withPart = (part: unknown) => (page: Loose) => { page.selection.detail.keel.tasks[0]!.part = part; };
  for (const [name, change, decodes] of [
    ["a legacy page without either field", () => undefined, true],
    ["known 0", (page: Loose) => { page.freeLanes = { kind: "known", count: 0 }; }, true],
    ["known 12", (page: Loose) => { page.freeLanes = { kind: "known", count: 12 }; }, true],
    ["unknown", (page: Loose) => { page.freeLanes = { kind: "unknown" }; }, true],
    ["unknown with a count", (page: Loose) => { page.freeLanes = { kind: "unknown", count: 3 }; }, false],
    ["a negative count", (page: Loose) => { page.freeLanes = { kind: "known", count: -1 }; }, false],
    ["a fractional count", (page: Loose) => { page.freeLanes = { kind: "known", count: 1.5 }; }, false],
    ["a count past the safe range", (page: Loose) => { page.freeLanes = { kind: "known", count: Number.MAX_SAFE_INTEGER + 2 }; }, false],
    ["part AB", withPart("AB"), true],
    ["an empty part", withPart(""), false],
    ["a null part", withPart(null), false],
    ["a lowercase part", withPart("a"), false],
  ] as const) {
    assert.equal(outcome(change), decodes, name);
  }
});

void test("CAI-5428: the name bound keeps an exact name in the frame and on the rail, and refuses a blank, two-line or 201-character one in both", () => {
  const inFrame = (name: string) => trackedWorkOrchestratorSetSchema.safeParse({ type: "tracked-work.orchestrator.set", requestId: "r1", version: "1", itemId: "tracker", name });
  const onRail = (name: string) => railEntrySchema.safeParse({ ...sample.rail[0], namedOrchestrator: { name, state: "unknown" } });
  for (const name of [" providers orch ", "n".repeat(200)]) assert.deepEqual([inFrame(name).data?.name, onRail(name).data?.namedOrchestrator?.name], [name, name]);
  for (const name of ["", " ", "two\nlines", "n".repeat(201)]) assert.deepEqual([inFrame(name).success, onRail(name).success], [false, false], JSON.stringify(name));
});

void test("CAI-5428: a full rail of named orchestrators and a lane orchestrator on every worst-case ticket fit the summary cap", () => {
  const { keelNotes, pullRequests, notes, ...full } = detailOf(webV1WorstCasePage);
  assert.ok(keelNotes !== undefined && pullRequests !== undefined && notes !== undefined);
  const leader = { agentId: "a".repeat(200), name: "n".repeat(200), node: "h".repeat(200) };
  const rail = Array.from({ length: 30 }, (_unused, index) => ({ ...webV1WorstCasePage.rail[0]!, itemId: `item-${index}`, orchestrator: leader, namedOrchestrator: { name: leader.name, state: "running" } }));
  const list = { rows: 0, revision: "A".repeat(22) };
  const encoded = encodeTrackedWorkSummary({ ...webV1WorstCasePage, rail, selection: { kind: "project", detail: { ...full, assignments: full.assignments.map((assignment) => ({ ...assignment, orchestrator: leader })),
    completed: { count: 0, list, latest: null }, pullRequests: { distinct: 0, list }, keelNotes: { notInKeel: 0 }, notes: [] } } });
  assert.ok(encoded.ok, encoded.ok ? "" : encoded.detail);
  const decoded = decodeTrackedWorkSummary(encoded.value);
  assert.ok(decoded.ok && decoded.value.rail.every((entry) => entry.namedOrchestrator?.state === "running"));
});

void test("the reasons why a wait cannot be told hold exactly these words", () => {
  assert.deepEqual(READY_DOUBT_TEXT, {
    "readiness-not-confirmed": "plan or tickets not up to date",
    "lanes-not-read": "lanes not read",
    "machine-list-not-current": "a machine's lane list is not up to date",
    "last-lane-machine-not-reporting": "its last lane's machine is not reporting",
    "lane-ticket-not-read": "a lane's ticket was not read",
    "host-just-started": "Harborwall just started",
    "pull-requests-not-read": "pull requests not read yet",
    "pull-requests-refused": "pull request read limit reached",
    "pull-requests-failed": "pull request read failed",
    "pull-requests-too-old": "pull requests not up to date",
  });
});

const NUMBER = { state: "measured", medianMs: 48 * 60_000, slowestTenthMs: 180 * 60_000, measured: 41, total: 46, noOpeningTime: 2, timesNotKnown: 0, noAccess: 1, notRead: 2, incomplete: false, oldestReadAt: "2026-12-25T18:06:00.000Z" } as const;

void test("a number above the projects reads in one line, with its reasons and oldest read apart", () => {
  const none = { measured: 0, total: 0, noOpeningTime: 0, timesNotKnown: 0, noAccess: 0, notRead: 0, incomplete: false, oldestReadAt: null };
  const base = "Last 7 days, pull requests linked to a ticket";
  const cases: readonly [BoardNumbers["openToMerge"], string, string][] = [
    [NUMBER, "48 min median, 3 h slowest tenth (41 of 46)", `${base}. Left out: 2 with no opening time, 1 in a repository without access, 2 not read. Oldest read 2026-12-25T18:06:00.000Z`],
    [{ ...NUMBER, medianMs: 90 * 60_000, slowestTenthMs: 60 * 3_600_000, incomplete: true }, "1.5 h median, 2.5 d slowest tenth (41 of 46, incomplete)",
      `${base}. Left out: 2 with no opening time, 1 in a repository without access, 2 not read. Some reads are missing or old. Oldest read 2026-12-25T18:06:00.000Z`],
    [{ ...none, state: "too-few", measured: 4, total: 5, timesNotKnown: 1 }, "too few to tell (4 of 5)", `${base}. Left out: 1 with times not known`],
    [{ ...none, state: "none-merged" }, "none merged", base],
    [{ ...none, state: "not-read", incomplete: true }, "not read", `${base}. Some reads are missing or old`],
  ];
  for (const [openToMerge, value, rest] of cases) assert.deepEqual(boardNumberLines({ openToMerge }, (time) => time), [{ line: `Opening to merge: ${value}`, detail: rest, ...(value === "not read" ? { notRead: true } : {}) }]);
  assert.deepEqual([boardNumberLines({}, String), boardNumberLines(undefined, String)], [[], []]);
});

void test("a reader skips a number it does not know and keeps the ones it does", () => {
  const newer = JSON.stringify({ ...sample, numbers: { openToMerge: NUMBER, stopsByType: { state: "measured" } } });
  const decoded = decodeTrackedWorkPageTolerant(newer);
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.detail);
  assert.deepEqual(decoded.value.numbers, { openToMerge: NUMBER });
  assert.equal(decodeTrackedWorkPage(newer).ok, false);
});

void test("the review tokens read in one line with what is left out and not counted, and each pull request in one", () => {
  const counts = { measured: 41, total: 46, repositoryNotKnown: 1, noRound: 2, noCounts: 0, noPool: 1, notRead: 1, runsCounted: 120, runs: 130, unnamedRounds: 3, mergeNoAccess: 97, mergeNotRead: 2, incomplete: true, readAt: "2026-12-25T18:06:00.000Z" };
  const base = "Last 7 days, merged pull requests linked to a ticket. Left out: 1 in a repository the review store does not know, 2 with no review round, 1 with new input not known, 1 not read. " +
    "Merge not known: 97 in a repository without access, 2 not read. Counted 120 of 130 seat runs. Rounds that name no pull request: 3. Not counted: the judge, Claude's cache writes, seats without a meter. Some reads are missing or old. Read 2026-12-25T18:06:00.000Z";
  const value = (median: number, atLeast = false) => ({ median, atLeast });
  const lines: [BoardNumbers["reviewTokens"], string][] = [
    [{ ...counts, state: "measured", newInput: value(1_200_000), cachedInput: value(8_400_000), output: value(60_000) }, ", median: 1.2M new, 8.4M cached, 60k out (41 of 46, incomplete)"],
    [{ ...counts, state: "measured", newInput: value(999_950, true), cachedInput: value(999, true), output: value(0, true) }, ", median: at least 1M new, 999 cached, 0 out (41 of 46, incomplete)"],
    [{ ...counts, state: "too-few" }, ": too few to tell (41 of 46, incomplete)"], [{ ...counts, state: "none-merged" }, ": none merged"], [{ ...counts, state: "not-read" }, ": not read"],
  ];
  for (const [reviewTokens, words] of lines) assert.deepEqual(boardNumberLines({ reviewTokens }, (time) => time), [{ line: `Review tokens${words}`, detail: base, ...(words === ": not read" ? { notRead: true } : {}) }]);
  const row: ReviewTokenRow = { repository: "owner/repo", number: 7, mergedAt: null, rounds: 2, counted: 8, uncounted: 0, withoutPool: 1, newInput: 1_500, cachedInput: 20, output: 3, gap: null };
  const rows: [Partial<ReviewTokenRow>, string][] = [
    [{}, "at least 1.5k new, 20 cached, 3 out (8 of 8 seat runs)"], [{ uncounted: 1, withoutPool: 0 }, "at least 1.5k new, at least 20 cached, at least 3 out (8 of 9 seat runs)"],
    [{ newInput: null, gap: "no-pool" }, "unknown new, 20 cached, 3 out (8 of 8 seat runs)"], [{ gap: "no-round" }, "no review round"], [{ gap: "repository-not-known" }, "in a repository the review store does not know"],
  ];
  for (const [change, words] of rows) assert.equal(reviewTokenRowText({ ...row, ...change }), `owner/repo#7  ${words}`);
});

void test("the build tokens read in one line with what is left out and not counted, and beside the review counts of each pull request", () => {
  const value = (median: number, atLeast: boolean) => ({ median, atLeast });
  const counts = { measured: 12, total: 20, leftOut: [{ gap: "several-tickets", pullRequests: 1 }, { gap: "no-session", pullRequests: 7 }], sessions: 15, inFull: 13, notInFull: [{ gap: "machine-off", sessions: 2 }],
    mergeNoAccess: 0, mergeNotRead: 1, incomplete: false, readAt: "2026-12-25T18:06:00.000Z" } satisfies Partial<BoardNumbers["buildTokens"]>;
  const detail = "Last 7 days, merged pull requests linked to a ticket. Left out: 1 with several tickets, 7 with no session known. Merge not known: 1 not read. Counted in full: 13 of 15 sessions. " +
    "Not in full: 2 on a machine that is off or needs an update. Not counted: Codex sub-agents, codex exec runs, reviews. Read 2026-12-25T18:06:00.000Z";
  assert.deepEqual(boardNumberLines({ buildTokens: { ...counts, state: "measured", newInput: value(1_200_000, true), cachedInput: value(84_000_000, true), output: value(60_000, true) } }, (time) => time),
    [{ line: "Build tokens, median: at least 1.2M new, 84M cached, 60k out (12 of 20)", detail }]);
  const row: ReviewTokenRow = { repository: "owner/repo", number: 7, mergedAt: null, rounds: 0, counted: 0, uncounted: 0, withoutPool: 0, newInput: null, cachedInput: null, output: null, gap: "no-round" };
  const build: NonNullable<ReviewTokenRow["build"]> = { gap: null, sessions: 2, inFull: 1, notInFull: ["machine-off"], newInput: 1_500, cachedInput: 20, output: 3 };
  const rows: [Partial<typeof build>, string][] = [[{}, "at least 1.5k new, at least 20 cached, at least 3 out (1 of 2 sessions in full, on a machine that is off or needs an update)"],
    [{ inFull: 2, notInFull: [] }, "1.5k new, 20 cached, 3 out (2 of 2 sessions in full)"], [{ gap: "no-session", notInFull: [] }, "no session known"]];
  for (const [change, words] of rows) assert.equal(reviewTokenRowText({ ...row, build: { ...build, ...change } }), `owner/repo#7  no review round. Build: ${words}`);
});

void test("the board's words for what it saw and for its sources hold exactly these pairs", () => {
  assert.deepEqual([BOARD_SEEN_WORDS, BOARD_SOURCE_WORDS].map((words) => Object.entries(words)), [
    [["lane-first-seen", "Lane first seen"], ["lane-last-seen", "Lane last seen"], ["round-started", "Review round started"], ["round-recorded", "Review round recorded"], ["last-round", "Last review round, started or recorded"], ["check-ended", "Approach check ended"], ["commit-seen", "Commit first seen"], ["merged", "Merged"], ["merge-seen", "Seen merged"]],
    [["lanes", "Lanes"], ["pull-requests", "Pull requests"], ["rounds", "Review rounds"], ["checks", "Approach checks"]]]);
});

void test("the board's step, stop and action words hold exactly these pairs, each at most 12 words", () => {
  const expected = [
    [["approach-check", "Run the approach check"], ["copy-requirements", "Copy the check's requirements into the ticket"], ["start-build", "Start the build"], ["start-review-round", "Start a review round"], ["send-findings-back", "Send the findings back to the lane"], ["clear-to-merge", "Clear to merge"], ["clean-up", "Clean up after the merge"], ["nothing-to-do", "Nothing to do"]],
    [["tickets-not-read", "Ticket not read"], ["plan-not-read", "Plan not read"], ["earlier-task-not-read", "Earlier task not read"], ["questions-not-read", "Questions not read"], ["lanes-not-read", "Lanes not read"], ["lane-state-unknown", "Lane state unknown"], ["lane-not-visible", "Lane's machine not connected"], ["pull-requests-not-read", "Pull requests not read"], ["checks-not-read", "Checks not read"], ["review-not-read", "Review not read"], ["review-too-old", "Review read out of date"], ["review-result-not-recorded", "Review result not recorded"], ["review-worst-not-recorded", "Worst finding not recorded"], ["review-touches-not-recorded", "What the findings touch is not recorded"], ["review-findings-not-recorded", "Findings not recorded"], ["class-not-read", "Ticket class not read"], ["approach-not-read", "Approach check not read"], ["requirements-not-recorded", "Check requirements not looked for"], ["merge-not-read", "Merge not read"], ["start-not-confirmed", "Lane start not confirmed"], ["same-stop-again", "Same stop came back after clearing"], ["waits-for-task", "Waits for an earlier task"], ["waits-for-event", "Waits for an event"], ["waits-for-blocker", "Waits for a blocking ticket"], ["checks-pending", "Checks still running"], ["two-lanes", "Two lanes on one ticket"], ["two-pull-requests", "Two open pull requests"], ["operator-question", "Question for the operator"], ["lane-asks", "Lane asks a question"], ["lane-blocked", "Lane is blocked"], ["lane-without-pull-request", "Lane has no pull request"], ["started-without-work", "Started, but nobody is working"], ["pull-request-closed", "Pull request closed without merge"], ["no-lane", "No lane"], ["findings-without-lane", "Findings open and no lane"], ["failed-checks-without-lane", "Checks failed and no lane"], ["no-checks", "No checks ran"], ["hold-without-findings", "Review holds without findings"], ["head-not-reviewed", "New commits not reviewed"], ["round-needs-operator", "Next review round needs the operator"], ["step-needs-operator", "Next step needs the operator"], ["draft", "Pull request is a draft"], ["review-no-result", "Review has no result"], ["not-in-plan", "Not in the plan"], ["no-pull-request-task", "Task needs no pull request"], ["no-class", "No ticket class"], ["class-label-differs", "Class label differs from the plan"], ["approach-not-approved", "Approach not approved"], ["open-after-finish", "Pull request open on a finished ticket"], ["finished-without-merge", "Finished without a merge"], ["not-covered", "No rule covers this ticket"], ["waits-for-description", "Ticket description says it waits"]],
    [["read-linear", "Get Linear read again"], ["read-plan", "Get the plan read again"], ["read-earlier-ticket", "Get the earlier ticket read"], ["read-questions", "Get the questions read again"], ["read-lanes", "Get the lanes read again"], ["look-at-lane", "Look at the lane"], ["connect-machine", "Connect the machine"], ["read-pull-requests", "Get the pull requests read again"], ["read-checks", "Get the checks read again"], ["read-reviews", "Get the reviews read again"], ["record-round", "Record the review round in full"], ["run-reviewers", "Run the missing reviewers"], ["look-for-requirements", "Look for the check's requirements"], ["read-merge", "Get the merge read again"], ["confirm-or-end-start", "Confirm the start or end it"], ["find-cause", "Find why the stop came back"], ["finish-earlier-task", "Finish the earlier task"], ["take-event-out-of-plan", "Take the event out of the plan"], ["finish-blocker", "Finish the blocking ticket"], ["wait-for-checks", "Wait for the checks"], ["close-one-lane", "Close one lane"], ["close-one-pull-request", "Close one pull request"], ["answer-question", "Answer the question"], ["answer-lane", "Answer the lane"], ["unblock-lane", "Unblock the lane"], ["look-at-ticket", "Look at the ticket"], ["start-fix-lane", "Name or start an agent"], ["start-checks", "Start the checks"], ["decide-on-hold", "Decide on the hold"], ["decide-on-new-commits", "Decide whether to review the new commits"], ["ask-operator", "Ask the operator"], ["mark-ready-or-close", "Mark it ready or close it"], ["add-to-plan", "Add it to the plan"], ["do-task-by-hand", "Do the task by hand"], ["set-class", "Set the ticket class"], ["correct-label", "Correct the class label"], ["run-new-check", "Run a new approach check"], ["merge-or-close", "Merge or close the pull request"], ["judge-ticket", "Judge the ticket yourself"], ["take-wait-out-of-ticket", "Take the wait out of the ticket"]],
  ];
  assert.deepEqual([BOARD_STEP_WORDS, BOARD_STOP_WORDS, BOARD_ACTION_WORDS].map((words) => Object.entries(words)), expected);
  assert.deepEqual(expected.flat().filter(([, words]) => words!.split(" ").length > 12), []);
});

void test("the board list is read with a type this version does not know, which keeps its own name in the lines", () => {
  const entry = { ticket: "CAI-1", kind: "stop", name: "a-later-type", action: "a-later-action", since: "2026-12-25T18:06:00.000Z", later: true };
  const read = decodeBoardListTolerant(JSON.stringify({ readAt: "2026-12-25T19:00:00.000Z", unreadable: ["limit"], skipped: ["item-9"], damaged: ["entry 4"], damagedLeftOut: 2,
    projects: [{ itemId: "item-1", name: "Board", named: true, recordedMs: 7 * 86_400_000 - 3_600_000, recordedPercent: 1, leftOut: 3, entries: [entry, { ...entry, ticket: null, kind: "step", name: "toString", action: null }] },
      { itemId: "item-2", name: "Other", named: false, overLimit: false }, { itemId: "item-3", name: "Third", named: false, overLimit: true }],
    stops: [{ group: "waits", types: [] }, { group: "decision", types: [{ type: "draft", count: 2 }, { type: "a-later-type", count: 1 }] }] }));
  if (!read.ok) return assert.fail(read.detail);
  assert.deepEqual(boardListLines(read.value, (timestamp) => timestamp), [
    "Board setting fields that fell back: limit",
    "Named but no longer on the board: item-9",
    "Board (item-1)",
    "  Recorded 6.9 d of the last 7 days (1%)",
    "  CAI-1  Stop: a-later-type, since 2026-12-25T18:06:00.000Z. To clear: a-later-action",
    "  Whole project  Step: toString, since 2026-12-25T18:06:00.000Z",
    "  3 more left out",
    "Other (item-2)",
    "  The board setting does not name this project",
    "Third (item-3)",
    "  Over the limit",
    "Stops in the last 7 days:",
    "  Waits: none",
    "  Needs a decision",
    "    2  Pull request is a draft",
    "    1  a-later-type",
    "A change between two passes a minute apart can go unseen. A stop shorter than 5 minutes is not counted.",
    "Entries that cannot be read: entry 4 and 2 more",
  ]);
  assert.deepEqual(boardListLines({ ...read.value, unreadable: [], skipped: [], projects: [], damaged: [] }, String), ["The board setting names no project"]);
  const unread = { ...read.value, unreadable: ["projects"], skipped: [], damaged: [], projects: [{ itemId: "item-1", name: "Board", named: false as const, overLimit: false }] };
  assert.deepEqual(boardListLines(unread, String), ["Board setting fields that fell back: projects"]);
});

void test("CAI-6971: the director wait and reviewed at merge lines say what was counted, and not read or no director instead of zeros", () => {
  const wait = { state: "read", markedSince: "T0", answered: 12, medianMs: 4 * 60_000, longestMs: 2 * 3_600_000, open: 2, oldestOpenMs: 3 * 3_600_000, notJudged: 1, detail: "Host words." } as const;
  const none = { ...wait, markedSince: null, answered: 0, medianMs: null, longestMs: null, open: 0, oldestOpenMs: null, notJudged: 0 };
  const gaps = { noAccess: 0, notRead: 0, incomplete: false };
  const counts = { state: "read", atReviewed: 10, atOther: 2, neverReviewed: 1, commitNotKnown: 3, resultNotRecorded: 4, ...gaps } as const;
  const zero = { ...counts, atReviewed: 0, atOther: 0, neverReviewed: 0, commitNotKnown: 0, resultNotRecorded: 0 };
  const merged = "Last 7 days, merged pull requests linked to a ticket";
  const cases: readonly [BoardNumbers, string, string][] = [
    [{ directorWait: wait }, "Director waits: 12 answered, median 4 min, longest 2 h, 2 open, oldest 3 h, 1 not judged", "Last 7 days. Not judged: 1. Questions marked since T0. Host words."],
    [{ directorWait: none }, "Director waits: no question marked yet", "Last 7 days. Not judged: 0. No question marked yet. Host words."],
    [{ directorWait: { ...none, markedSince: "T0" } }, "Director waits: none seen, marked since T0", "Last 7 days. Not judged: 0. Questions marked since T0. Host words."],
    [{ directorWait: { state: "no-director" } }, "Director waits: no director", "No director is named"],
    [{ directorWait: { state: "not-read" } }, "Director waits: not read", "The stored messages could not be read"],
    [{ reviewedAtMerge: counts }, "Reviewed at merge: 10 yes, 2 other commit, 1 no round, 7 not known (of 20 seen)", `${merged}. Commit not known: 3. Result not recorded: 4`],
    [{ reviewedAtMerge: { ...zero, commitNotKnown: 3, resultNotRecorded: 2 } }, "Reviewed at merge: not known for 5 (of 5 seen)", `${merged}. Commit not known: 3. Result not recorded: 2`],
    [{ reviewedAtMerge: zero }, "Reviewed at merge: none merged (all linked ones read)", `${merged}. Commit not known: 0. Result not recorded: 0`],
    [{ reviewedAtMerge: { ...counts, noAccess: 1, notRead: 2, incomplete: true } }, "Reviewed at merge: 10 yes, 2 other commit, 1 no round, 7 not known (of 20 seen, incomplete)",
      `${merged}. Commit not known: 3. Result not recorded: 4. In a repository without access: 1. Not read: 2. Some reads are missing or old`],
    [{ reviewedAtMerge: { ...zero, incomplete: true } }, "Reviewed at merge: none seen (incomplete)", `${merged}. Commit not known: 0. Result not recorded: 0. Some reads are missing or old`],
    [{ reviewedAtMerge: { state: "not-read", ...gaps } }, "Reviewed at merge: not read", merged],
  ];
  for (const [numbers, line, detail] of cases) assert.deepEqual(boardNumberLines(numbers, (time) => time), [{ line, detail, ...(line.endsWith(": not read") ? { notRead: true } : {}) }]);
});
