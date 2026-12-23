import assert from "node:assert/strict";
import test from "node:test";
import type { EvidenceRole } from "@cairn/contract/tracked-work";
import { FollowUpLedger, MAX_FOLLOW_UPS, retryable } from "../src/tracked-work-follow-ups.ts";
import { GITHUB_NO_ACCESS } from "@cairn/contract/tracked-work-page";
import { STORE_BUSY } from "../src/tracked-work-page.ts";

const failed = (role: EvidenceRole, failure: string) => retryable({ role, reason: "failed" }, failure);

void test("only the listed transient failures of a Linear read are read again before the poll, and every other string waits", () => {
  const transient = ["unreachable", "read-error", "no-outcome", "credential-store-unavailable", "http-500", "http-502", "http-503", "http-504"];
  const refusals = ["rate-limited", "hourly-request-budget", "hourly-points-budget", "request-budget", "points-budget", "points-budget-1500001", "http-400", "http-401", "http-404", "http-429", "http-501", "http-599", "http-600",
    "credential-unreadable", "connection-unknown", "duplicate-issue", "review-state-not-in-team", "snapshot-rejected", "aborted", "malformed-response", STORE_BUSY, "an unknown string", ""];
  for (const role of ["project", "membership", "links"] as const) {
    assert.deepEqual(transient.filter((failure) => !failed(role, failure)), [], role);
    assert.deepEqual(refusals.filter((failure) => failed(role, failure)), [], role);
  }
  assert.deepEqual(["membership-incomplete", "source-changed"].map((failure) => [failed("membership", failure), failed("project", failure), failed("links", failure)]), [[true, false, false], [true, false, false]]);
  for (const failure of [...transient, ...refusals, "membership-incomplete", "repository-unreadable", "forbidden", GITHUB_NO_ACCESS, "absence-unconfirmed", "ref-unreadable"]) {
    assert.equal(failed("merge", failure), false, `merge ${failure}`);
  }
  assert.equal(retryable({ role: "membership", reason: "failed" }, null), false);
});

void test("an unread, stale or inconsistent request is read again whatever the role", () => {
  for (const role of ["project", "membership", "links", "merge"] as const) {
    for (const reason of ["unread", "stale", "inconsistent"] as const) assert.equal(retryable({ role, reason }, null), true, `${role} ${reason}`);
  }
});

void test("a stale or inconsistent request whose stored read failed with an unlisted failure is not read again", () => {
  for (const [role, reason] of [["merge", "inconsistent"], ["links", "stale"], ["membership", "stale"]] as const) assert.equal(retryable({ role, reason }, "forbidden"), false, `${role} ${reason}`);
});

void test("the count is shared by every key of an item, only a poll resets it, and a key's wait grows until the evaluator stops naming it", () => {
  const ledger = new FollowUpLedger();
  const wait = (key: string, startedAt = 0) => ledger.dueAt("item", key, startedAt, 800);
  assert.deepEqual([wait("project"), wait("links")], [100, 100]);
  ledger.record("item", ["project"], 1_000);
  ledger.record("item", ["project", "links"], 2_000);
  assert.deepEqual([wait("project"), wait("links", 5_000), ledger.remaining("item")], [2_400, 5_200, MAX_FOLLOW_UPS - 2]);
  ledger.record("item", ["links"], 3_000);
  assert.deepEqual([ledger.remaining("item"), wait("project")], [0, 2_400]);
  ledger.poll("item");
  assert.deepEqual([ledger.remaining("item"), wait("project")], [MAX_FOLLOW_UPS, 2_400]);
  ledger.keep("item", new Set(["links"]));
  assert.deepEqual([wait("project"), wait("links")], [100, 3_400]);
  ledger.forget("item");
  assert.deepEqual([ledger.remaining("item"), wait("links")], [MAX_FOLLOW_UPS, 100]);
});
