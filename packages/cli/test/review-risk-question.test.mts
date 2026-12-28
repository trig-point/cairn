import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { GIT_RELAY_PATH } from "@cairn/connector";
import { BACKUP_GITHUB_HTTPS_ORIGIN, BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { askRiskQuestion } from "../src/review-panel/risk-question.ts";

const head = "a".repeat(40);
const checkout = { head, remote: "origin", base: "main" };
const ssh = `git@${BACKUP_GITHUB_SSH_HOST}:Owner/Repo.git`;
const https = `${BACKUP_GITHUB_HTTPS_ORIGIN}/owner/repo`;
const git = (origin: string, holding: string) => (...args: string[]) =>
  Promise.resolve(args[0] === "config" ? `${origin}\n` : holding);

void test("a panel asks only about a commit that GitHub knows, and a failed question is one line", async (context: TestContext) => {
  const written: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => written.push(line) > 0);
  const asked: unknown[] = [];
  const ask = (question: unknown) => {
    asked.push(question);
    return Promise.resolve();
  };
  const signal = new AbortController().signal;
  await askRiskQuestion(git(ssh, "refs/remotes/origin/topic\n"), checkout, signal, ask);
  await askRiskQuestion(git(ssh, ""), checkout, signal, ask);
  await askRiskQuestion(git("/srv/mirror.git", "refs/remotes/origin/topic\n"), checkout, signal, ask);
  const question = { repo: "owner/repo", commit: head, base: "main" };
  assert.deepEqual([asked, written.splice(0)], [[question], ["Review panel: risk question not asked (remote origin is not a GitHub repository)\n"]]);
  // A lane's remote holds the relay's address.
  await askRiskQuestion(git(`http://127.0.0.1:4000${GIT_RELAY_PATH}Owner/Repo.git`, "refs/remotes/origin/topic\n"), checkout, signal, ask);
  assert.deepEqual([asked, written], [[question, question], []]);
  await askRiskQuestion(git(https, "refs/remotes/origin/topic\n"), checkout, signal,
    () => Promise.reject(new Error("no connector")));
  assert.deepEqual(written, ["Review panel: risk question not asked (no connector)\n"]);
});
