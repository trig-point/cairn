import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as checkpoint } from "node:timers/promises";
import { GIT_RELAY_PATH } from "@cairn/connector";
import { BACKUP_GITHUB_HTTPS_ORIGIN, BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { askRiskQuestion, readRiskAnswer } from "../src/review-panel/risk-question.ts";

const head = "a".repeat(40);
const ssh = `git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git`;
const https = `${BACKUP_GITHUB_HTTPS_ORIGIN}/owner/repo`;
const baseCommit = "c".repeat(40);
const checkout = (originUrl: string) => ({ head, remote: "origin", base: "main", baseCommit, originUrl });

void test("a panel asks about its commit by the address it has read, and a failed question is one line", async (context: TestContext) => {
  const written: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => written.push(line) > 0);
  const asked: unknown[] = [];
  const ask = (question: unknown) => {
    asked.push(question);
    return Promise.resolve();
  };
  const signal = new AbortController().signal;
  await askRiskQuestion(checkout(ssh), signal, ask);
  await askRiskQuestion(checkout("/srv/mirror.git"), signal, ask);
  const question = { repo: "owner/repo", commit: head, base: "main", baseCommit };
  assert.deepEqual([asked, written.splice(0)], [[question], ["Review panel: risk question not asked (remote origin is not a GitHub repository)\n"]]);
  // A lane's remote holds the relay's address.
  await askRiskQuestion(checkout(`http://127.0.0.1:4000${GIT_RELAY_PATH}Owner/Repo.git`), signal, ask);
  assert.deepEqual([asked, written], [[question, question], []]);
  await askRiskQuestion({ ...checkout(ssh), remote: "fork" }, signal, ask);
  assert.deepEqual([asked.length, written.splice(0)], [2, ["Review panel: risk question not asked (base remote fork is not origin)\n"]]);
  await askRiskQuestion(checkout(https), signal, () => Promise.reject(new Error("no connector")));
  assert.deepEqual(written, ["Review panel: risk question not asked (no connector)\n"]);
});

void test("a calculation still running is asked for again until its answer comes", async () => {
  const stop = new AbortController();
  const { signal } = stop;
  const question = { repo: "owner/repo", commit: head, base: "main", baseCommit };
  const answers = [{ state: "calculating", picksPanel: true }, { state: "answered", picksPanel: true, level: "quick" }];
  const clock = Promise.withResolvers<void>();
  const pause = Promise.withResolvers<number>();
  const reading = readRiskAnswer(question, signal, () => Promise.resolve(answers.shift()), signal, milliseconds => {
    pause.resolve(milliseconds);
    return clock.promise;
  });
  try {
    assert.equal(await Promise.race([pause.promise, checkpoint()]), 500);
    assert.equal(answers.length, 1);
    clock.resolve();
    assert.equal((await reading).level, "quick");
    assert.equal(answers.length, 0);
  } finally {
    stop.abort();
    clock.resolve();
    await Promise.allSettled([reading]);
  }
});
