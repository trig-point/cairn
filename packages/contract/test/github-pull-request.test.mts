import assert from "node:assert/strict";
import test from "node:test";
import { GITHUB_WEB_ORIGIN } from "../src/config-values.ts";
import { githubPullRequestRequestSchema, githubPullRequestResponseSchema } from "../src/github-pull-request.ts";

void test("a pull request reply holds only its fixed fields, and counts come only with a read rollup", () => {
  const pullRequest = { title: "Look up one pull request", state: "open", checks: { state: "none" }, reviewDecision: "none" };
  const reply = { outcome: "read", pullRequest, readAt: "2026-12-22T12:00:00.000Z" };
  assert.deepEqual(githubPullRequestResponseSchema.parse(reply), reply);
  const counts = { passed: 1, failed: 0, skipped: 0, running: 0 };
  for (const extra of [{ ...pullRequest, body: "private" }, { ...pullRequest, mergedAt: reply.readAt }, { ...pullRequest, checks: { state: "unknown", counts } }]) {
    assert.equal(githubPullRequestResponseSchema.safeParse({ ...reply, pullRequest: extra }).success, false);
  }
});

void test("a pull request request names a repository as owner and name, never an address", () => {
  const accepted = (repository: string, number = 1) => githubPullRequestRequestSchema.safeParse({ repository, number }).success;
  assert.deepEqual(
    [accepted("Trig-Point/Cairn"), accepted(`${GITHUB_WEB_ORIGIN}/trig-point/cairn`), accepted("trig-point/cairn.git"), accepted("cairn"), accepted("trig-point/cairn", 0), accepted("trig-point/cairn", 1.5)],
    [true, false, false, false, false, false],
  );
});
