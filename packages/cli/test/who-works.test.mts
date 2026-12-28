import assert from "node:assert/strict";
import test from "node:test";
import type { PullRequestAgentResultMessage } from "@cairn/contract";
import { unknownWorkerLine, whoWorks, type WhoWorksAsk } from "../src/review-panel/who-works.ts";

type Answer = PullRequestAgentResultMessage["result"];
const git = () => Promise.resolve("git@github.com:owner/repo.git\n");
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
  assert.match(start!, /^Or start a lane, then name it: cairn lane start /u);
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
  assert.deepEqual(await record((_asked, signal) => Promise.reject(signal.reason), AbortSignal.abort()), unknown("the host did not answer in time"));
  assert.equal(unknownWorkerLine({ commit: "c", askedAt: "t", state: "not-known", reason: "m5 is not connected" }),
    "Review panel: who works on the pull request is not known: m5 is not connected");
});
