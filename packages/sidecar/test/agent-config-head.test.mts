import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";

import { AGENT_CONFIG_HEAD_POLL_MS, AGENT_CONFIG_HEAD_READ_MS, startAgentConfigHeadPoll } from "../src/agent-config-head.ts";
import type { RepositoryMapSource } from "../src/architecture-maps.ts";

const commitA = "a".repeat(40);
type Reply = Awaited<ReturnType<RepositoryMapSource["head"]>>;
const found: Reply = { kind: "commit", commit: commitA };
const refused: Reply = { kind: "could-not-check", reason: "over the hourly share" };

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function poll(context: TestContext) {
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
  const reads: Array<{ repository: string; signal: AbortSignal; answer: (reply: Reply) => void }> = [];
  const stopping = new AbortController();
  const onPoll = mock.fn();
  const logged = mock.fn();
  const running = startAgentConfigHeadPoll({ stopping: stopping.signal, onPoll, diagnostics: logged,
    source: { head: (repository, signal) => new Promise((answer) => { reads.push({ repository, signal, answer }); }) } });
  const answer = async (reply: Reply): Promise<void> => { reads.at(-1)?.answer(reply); await settled(); };
  const tick = (milliseconds = AGENT_CONFIG_HEAD_POLL_MS): void => context.mock.timers.tick(milliseconds);
  return { ...running, reads, stopping, onPoll, logged, answer, tick };
}

void test("the second failed poll in a row drops the head, and one failure between successes does not", async (context) => {
  const { head, reads, onPoll, logged, answer, tick } = poll(context);
  const lines = (): number => logged.mock.callCount();
  assert.equal(reads[0]?.repository, "trig-point/agent-config");
  tick(500);
  await answer(found);
  assert.deepEqual(head(), { commit: commitA, requestedAt: 1_000 });
  for (const [reply, logLines] of [[refused, 1], [found, 1], [refused, 2]] as const) {
    tick();
    await answer(reply);
    assert.equal(head()?.commit, commitA);
    assert.equal(lines(), logLines);
  }
  tick();
  await answer(refused);
  assert.equal(head(), undefined);
  assert.equal(lines(), 2);
  assert.equal(onPoll.mock.callCount(), 5);
  tick();
  await answer(refused);
  assert.equal(lines(), 2, "one line per run of failures");
});

void test("one read runs at a time, and each is aborted before the next is due", async (context) => {
  const { reads, answer, tick } = poll(context);
  tick();
  assert.equal(reads.length, 1, "no second read while the first is open");
  assert.equal(reads[0]?.signal.aborted, true);
  assert.ok(AGENT_CONFIG_HEAD_READ_MS < AGENT_CONFIG_HEAD_POLL_MS);
  await answer(refused);
  tick();
  assert.equal(reads.length, 2);
  tick(AGENT_CONFIG_HEAD_READ_MS - 1);
  assert.equal(reads[1]?.signal.aborted, false);
  tick(1);
  assert.equal(reads[1]?.signal.aborted, true);
});

void test("closing aborts the open read and ends the poll", async (context) => {
  const { head, reads, stopping, onPoll, answer, tick } = poll(context);
  const cleared = context.mock.fn(globalThis.clearInterval);
  globalThis.clearInterval = cleared;
  stopping.abort();
  assert.equal(cleared.mock.callCount(), 1);
  assert.equal(reads[0]?.signal.aborted, true);
  await answer(found);
  tick();
  assert.equal(reads.length, 1);
  assert.equal(onPoll.mock.callCount(), 0);
  assert.equal(head()?.commit, commitA);
});
