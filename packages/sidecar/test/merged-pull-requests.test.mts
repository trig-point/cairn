import assert from "node:assert/strict";
import { test } from "node:test";
import { createMergedPullRequestsRead } from "../src/merged-pull-requests.ts";

const node = { number: 7, headRefName: "agent/x", headRefOid: "a".repeat(40), baseRefName: "main", createdAt: "2026-01-02T03:04:05Z", isCrossRepository: false };
type Reader = NonNullable<Parameters<typeof createMergedPullRequestsRead>[0]>;
const reader = (reply: unknown, sent: string[] = []): Reader => ({
  names: () => ({ present: () => undefined }) as unknown as ReturnType<Reader["names"]>,
  sendCall: (owner, call) => { sent.push(owner); assert.match(call.query, /pageInfo\s*\{\s*hasNextPage\s*\}/u); assert.deepEqual([call.variables.b0, call.variables.b1], ["agent/x", "agent/y"]); return Promise.resolve(reply as never); },
});
const read = (reply: unknown, sent?: string[]) => createMergedPullRequestsRead(reader(reply, sent))("Owner/Repo", ["agent/x", "agent/y"]);
const answer = (nodes: unknown[], errors: unknown[] = [], hasNextPage: unknown = false) =>
  ({ data: { repository: { nameWithOwner: "Owner/Repo", b0: { nodes, pageInfo: { hasNextPage } }, b1: { nodes: [], pageInfo: { hasNextPage: false } } } }, errors });

void test("merged pull requests are read with one call, forks left out", async () => {
  const sent: string[] = [];
  assert.deepEqual(await read(answer([node, { ...node, number: 8, isCrossRepository: true }]), sent),
    { kind: "read", pulls: [{ number: 7, head: node.headRefOid, base: "main", branch: "agent/x", createdAt: node.createdAt }], truncatedBranches: [] });
  assert.deepEqual(sent, ["owner"]);
});

void test("merged pull requests are unread, never none, when GitHub gives no full answer", async () => {
  for (const reply of [{ failure: "rate-limited", record: true }, answer([], [{ type: "FORBIDDEN" }]), answer([{ ...node, headRefOid: null }]), answer([], [], null),
    { data: { repository: null }, errors: [] }]) {
    assert.deepEqual(await read(reply), { kind: "unread" });
  }
  assert.deepEqual(await createMergedPullRequestsRead(undefined)("owner/repo", ["agent/x"]), { kind: "unread" });
});

void test("only the branches with more merged pull requests are marked incomplete", async () => {
  const result = await read(answer([node], [], true));
  assert.equal(result.kind, "read");
  assert.deepEqual(result.truncatedBranches, ["agent/x"]);
  assert.equal(result.pulls.length, 1);
});
