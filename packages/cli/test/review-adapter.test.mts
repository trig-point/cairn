import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildPanelEnvelope } from "../src/review-panel/panel-envelope.ts";
import { noPanelEnvelope } from "../src/review-panel/panel-choice.ts";
import { adaptReviewEnvelope } from "../src/review-panel/review-adapter.ts";

interface CapturedReview {
  envelope: { selectedSeatIds: string[]; seats: { id: string; outcome: unknown }[]; billing: { chargedPools: string[] } };
  transcripts: { "codex-exec-review": string; glm: string };
  accepted: unknown;
  malformed: unknown;
  missing: unknown;
  disagreement: unknown;
  incomplete: unknown;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/pinned-review.json", import.meta.url), "utf8")) as CapturedReview;
const { envelope, transcripts, accepted, malformed, missing, disagreement, incomplete } = fixture;

void test("maps every seat and verdict from the pinned adapter", () => {
  assert.deepEqual(adaptReviewEnvelope(envelope, transcripts), accepted);
});

void test("keeps typed Muse failures out of version ten envelopes", () => {
  for (const status of ["signed_out", "quota_exhausted"] as const) {
    const nonMuse = structuredClone(envelope);
    nonMuse.seats[1]!.outcome = { status, reason: "Muse could not review" };
    assert.equal(adaptReviewEnvelope({ ...nonMuse, version: 11 }, { ...transcripts, glm: "" }).ok, false);
    for (const seatId of ["musewonder-1.0", "muse-ember-1.1", "review.muse.high.muse-wonder-2.0"] as const) {
      const changed = structuredClone(nonMuse);
      changed.seats[1]!.id = changed.selectedSeatIds[1] = seatId;
      const captures = { "codex-exec-review": transcripts["codex-exec-review"], [seatId]: "" };
      assert.equal(adaptReviewEnvelope(changed, captures).ok, false);
      const parsed = adaptReviewEnvelope({ ...changed, version: 11 }, captures);
      if (!parsed.ok) assert.fail(parsed.rejection.reason);
      assert.deepEqual(parsed.value.seats[1]?.state, { kind: status, reason: "Muse could not review" });
      assert.deepEqual(parsed.value.inventory.unavailable, [{ kind: "unavailable", seat: seatId, reason: "Muse could not review" }]);
    }
  }
});

void test("refuses a reordered seat roster like the pinned adapter", () => {
  assert.deepEqual(adaptReviewEnvelope({ ...envelope, selectedSeatIds: [...envelope.selectedSeatIds].reverse() }, transcripts), malformed);
});

void test("refuses a missing transcript like the pinned adapter", () => {
  assert.deepEqual(adaptReviewEnvelope(envelope, { "codex-exec-review": transcripts["codex-exec-review"] }), missing);
});

void test("refuses a reviewed seat when its transcript disagrees with the envelope", () => {
  assert.deepEqual(adaptReviewEnvelope(envelope, { ...transcripts, "codex-exec-review": "VERDICT: HOLD\n" }), disagreement);
});

void test("preserves under-delivery and the seat's dispatch evidence", () => {
  const changed = structuredClone(envelope);
  changed.seats[1]!.outcome = {
    status: "under_delivered", verdict: null, text: "Partial review", reason: "Findings were incomplete",
    announcedCount: 2, deliveredCount: 1, usage: null, observedModel: "glm-served",
  };
  assert.deepEqual(adaptReviewEnvelope(changed, { ...transcripts, glm: "Partial review" }), incomplete);
});

void test("accepts per-tool call counts on a reviewed seat and refuses a negative count", () => {
  for (const [toolCalls, ok] of [[{ cairn_search: 2, read_file: 0 }, true], [{ cairn_search: -1 }, false], [[2], false]] as const) {
    const changed = structuredClone(envelope);
    changed.seats[0]!.outcome = { ...(changed.seats[0]!.outcome as object), toolCalls };
    assert.equal(adaptReviewEnvelope(changed, transcripts).ok, ok, JSON.stringify(toolCalls));
  }
});

void test("returns a refusal when a thrown value cannot be inspected", () => {
  const thrownValue = new Proxy(new Error("unreadable"), {
    get() { throw new Error("getter failed"); },
    getPrototypeOf() { throw new Error("prototype lookup failed"); },
  });
  const input = { ...envelope, get version(): never { throw thrownValue; } };
  assert.deepEqual(adaptReviewEnvelope(input, transcripts), {
    ok: false, rejection: { kind: "unreadable-input", reason: "review adapter input could not be read: <unreadable thrown value>" },
  });
});

void test("accepts the no-vote mark on a seat and refuses any other weight", () => {
  for (const [voteWeight, ok] of [[0, true], [1, false]] as const) {
    const changed = structuredClone(envelope);
    Object.assign(changed.seats[1]!, { voteWeight });
    assert.equal(adaptReviewEnvelope(changed, transcripts).ok, ok, String(voteWeight));
  }
});

void test("takes the notSetUp mark on a seat and refuses any other value", () => {
  for (const [notSetUp, ok] of [[true, true], [false, false]] as const) {
    const changed = structuredClone(envelope);
    Object.assign(changed.seats[1]!, { voteWeight: 0, notSetUp });
    assert.equal(adaptReviewEnvelope(changed, transcripts).ok, ok, String(notSetUp));
  }
});

void test("reports blank pool entries before unknown pool names", () => {
  const input = { ...envelope, billing: { ...envelope.billing, chargedPools: ["unknown", ""] } };
  assert.deepEqual(adaptReviewEnvelope(input, transcripts), {
    ok: false, rejection: { kind: "invalid-billing-field", field: "billing.chargedPools.1",
      reason: "billing.chargedPools must contain non-empty strings" },
  });
});

void test("reads a serialized stall through the review adapter", () => {
  const seat = { id: "gemini-4-neon", displayName: "Gemini", model: "gemini-4-neon", metered: true, transport: "agentic-harness" } as const;
  const serialized = buildPanelEnvelope([{
    seat, startedAt: "2026-12-10T00:00:00.000Z", durationMs: 600_000, durationSource: "measured", timedOut: false,
    idleStalls: ["tool", "provider"], outcome: { status: "no_output", reason: "Seat stalled waiting for a provider reply", usage: null },
  }], {
    targetBranch: "main", baseRef: "refs/remotes/origin/main", snapshot: { headSha: "a".repeat(40), treeClean: true },
    billing: { detected: "personal", requested: "personal", overridden: false, useGateway: false, chargedPools: [], warnings: [] },
    selectedSeatIds: [seat.id], expectedSeats: 1,
  });
  const record: unknown = JSON.parse(JSON.stringify(serialized));
  const parsed = adaptReviewEnvelope(record, { [seat.id]: "" });
  if (!parsed.ok) assert.fail(parsed.rejection.reason);
  assert.deepEqual(serialized.seats[0]?.outcome.idleStalls, ["tool", "provider"]);
  assert.equal(parsed.value.inventory.unavailable[0]?.seat, seat.id);
});

void test("reads a stopped round's envelope and refuses a blank stop reason", () => {
  assert.deepEqual(adaptReviewEnvelope({ ...envelope, stopReason: "Review budget expired" }, transcripts), accepted);
  assert.equal(adaptReviewEnvelope({ ...envelope, stopReason: " " }, transcripts).ok, false);
  assert.deepEqual(adaptReviewEnvelope({ ...envelope, filesNotInPatch: ["generated.ts"] }, transcripts), accepted);
  assert.equal(adaptReviewEnvelope({ ...envelope, filesNotInPatch: [""] }, transcripts).ok, false);
});

void test("a result of no panel is refused as a review, also with every field of one", () => {
  const change = { runId: "no-panel-1", repository: "owner/repo", commit: "a".repeat(40), targetBranch: "main", mergeBase: "b".repeat(40), scoreVersion: 1, rulesVersion: 2 };
  const none = noPanelEnvelope(change, { level: "none", reasons: ["harmless-text"], scoreVersion: 1, rulesVersion: 2 });
  const alone = adaptReviewEnvelope(none, {});
  assert.equal(alone.ok, false);
  const dressed = adaptReviewEnvelope({ ...envelope, panelStatus: none.panelStatus }, transcripts);
  assert.ok(!dressed.ok);
  assert.deepEqual([dressed.rejection.field, dressed.rejection.reason], ["panelStatus", "panelStatus must be passed or failed"]);
});
