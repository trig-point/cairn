import assert from "node:assert/strict";
import test from "node:test";
import { githubCommitRequestSchema, githubCommitResponseSchema } from "../src/github-commit.ts";

void test("a commit request names a commit by 7 to 40 hex characters and nothing else", () => {
  const accepted = (commit: string, extra = {}) => githubCommitRequestSchema.safeParse({ repository: "trig-point/cairn", commit, ...extra }).success;
  assert.deepEqual(
    [accepted("f94e08c"), accepted("F94E08C4F9D7364E3B93073FC2E4FD36658E1734"), accepted("f94e08"), accepted("a".repeat(41)), accepted("main"), accepted("f94e08c^"), accepted("f94e08c:README.md"), accepted("f94e08c", { owner: "x" })],
    [true, true, false, false, false, false, false, false],
  );
});

void test("a commit reply holds only its first line, author and date", () => {
  const commit = { firstLine: "", author: null, authoredAt: "2026-12-22T15:59:33-05:00" };
  const reply = { outcome: "read", commit, readAt: "2026-12-22T21:00:00.000Z" };
  assert.deepEqual(githubCommitResponseSchema.parse(reply), reply);
  for (const extra of [{ email: "someone@example.com" }, { message: "the rest" }, { diff: "+line" }]) {
    assert.equal(githubCommitResponseSchema.safeParse({ ...reply, commit: { ...commit, ...extra } }).success, false);
  }
});
