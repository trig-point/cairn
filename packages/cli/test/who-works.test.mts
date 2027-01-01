import assert from "node:assert/strict";
import test from "node:test";
import type { PullRequestAgentResultMessage } from "@cairn/contract";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { pullRequestAgentRecord } from "@cairn/contract/review-history-tools";
import { parseLaneStartArguments } from "../src/lane-start.ts";
import { unknownWorkerLine, whoWorks, type WhoWorksAsk } from "../src/review-panel/who-works.ts";

type Answer = PullRequestAgentResultMessage["result"];
const git = () => Promise.resolve(`${GITHUB_WEB_ORIGIN}/owner/repo.git\n`);
const target = { git, baseRemote: "origin", targetBranch: "main", head: "a".repeat(40) };
const answer = (state: Extract<Answer, { kind: "answer" }>["state"], more: object = {}): Answer =>
  ({ kind: "answer", repository: "owner/repo", number: 5, state, agents: [], ...more });
const asked = (ask: WhoWorksAsk, signal = new AbortController().signal) => whoWorks(target, signal, ask);
const record = async (ask: WhoWorksAsk, signal?: AbortSignal) => {
  const found = await asked(ask, signal);
  assert.ok(found.kind === "start");
  const { state, agent, ticket, reason } = found.record;
  return [state, agent, ticket, reason];
};

void test("a pull request nobody works on is refused with the command that names an agent, then the one that starts a lane", async () => {
  const found = await asked(() => Promise.resolve(answer("nobody")));
  assert.ok(found.kind === "nobody");
  const [first, name, start] = found.message.split("\n");
  assert.deepEqual([first, name], ["Nobody works on owner/repo#5.", "Name an agent: cairn lane pull-request 5 <agent> --repository owner/repo"]);
  const filled = new Map([["<name>", "builder-1"], ["<node>", "m1"], ["<model>", "claude-model"], ["<effort>", "high"], ["<checkout>", "/tmp/checkout"], ["<file>", "brief.md"]]);
  const words = start!.split("cairn lane ")[1]!.split(" ").map((word) => filled.get(word) ?? word);
  assert.partialDeepStrictEqual(parseLaneStartArguments(words, {}), { name: "builder-1", nodeId: "m1", briefPath: "brief.md" });
});

void test("an orchestrator is kept as one, with how it was found", async () => {
  const agents = [{ name: "readiness-orch", node: "m5" }];
  assert.deepEqual(await record(() => Promise.resolve(answer("orchestrator", { agents }))), ["orchestrator", "readiness-orch", undefined, undefined]);
  assert.deepEqual(await record(() => Promise.resolve(answer("worker", { agents: [{ name: "builder", node: "m1", ticket: "CAI-1" }] }))),
    ["worker", "builder", "CAI-1", undefined]);
});

void test("whatever keeps the answer away starts the round and says why", async () => {
  const unknown = (reason: string) => ["not-known", undefined, undefined, reason];
  assert.deepEqual(await record(() => Promise.reject(new Error("the host is away"))), unknown("the host is away"));
  assert.deepEqual(await record(() => Promise.resolve({ kind: "error", code: "unavailable", detail: "Pull request agents unavailable" })),
    unknown("Pull request agents unavailable"));
  assert.deepEqual(await record(() => Promise.resolve(answer("not-known", { reason: "GitHub was not read (failed)" }))), unknown("GitHub was not read (failed)"));
  assert.deepEqual(await record((_asked, signal) => { signal.throwIfAborted(); return Promise.resolve(answer("nobody")); }, AbortSignal.abort()), unknown("the host did not answer in time"));
  assert.equal(unknownWorkerLine({ commit: "c", askedAt: "t", state: "not-known", reason: "m5 is not connected" }),
    "Review panel: who works on the pull request is not known: m5 is not connected");
  const agents = [{ name: "builder", node: "m1", ticket: "CAI-1" }];
  assert.deepEqual(await record(() => Promise.resolve(answer("not-known", { agents, reason: "links are old" }))), ["not-known", "builder", "CAI-1", "links are old"]);
  assert.equal(unknownWorkerLine({ commit: "c", askedAt: "t", state: "not-known", reason: "links are old", agent: "builder" }),
    "Review panel: who works on the pull request is not known: links are old (lane builder)");
});

void test("round records keep unknown authorship and read older records without it", async () => {
  const old = { commit: "commit", askedAt: "time", state: "worker", agent: "builder" };
  assert.deepEqual(pullRequestAgentRecord.parse(JSON.parse(JSON.stringify(old))), old);
  for (const [reply, reason] of [
    [answer("worker", { authorship: { kind: "not-known", reason: "Unrecognized model" } }), "Unrecognized model"],
    [{ kind: "error", code: "unavailable", detail: "Host unavailable" } as const, "Host unavailable"],
  ] as const) {
    const found = await asked(() => Promise.resolve(reply));
    assert.equal(found.kind, "start");
    assert.deepEqual(pullRequestAgentRecord.parse(JSON.parse(JSON.stringify(found.record))).authorship, { kind: "not-known", reason });
  }
});

void test("missing authorship and blank host failures each record an unknown reason", async () => {
  for (const [ask, reason] of [
    [() => Promise.resolve(answer("worker")), "The host did not report author companies"],
    [() => Promise.reject(new Error(" ")), "the host was not asked"],
  ] as const) {
    const found = await asked(ask);
    assert.equal(found.kind, "start");
    assert.deepEqual(found.record.authorship, { kind: "not-known", reason });
  }
});
