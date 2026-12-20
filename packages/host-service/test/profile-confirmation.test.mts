import assert from "node:assert/strict";
import test from "node:test";
import { ProfileConfirmations } from "../src/index.ts";

type SeparationCheck = ConstructorParameters<typeof ProfileConfirmations>[0];

const OPERATOR = { email: "operator@example.invalid", isLive: () => true };
const REFUSAL = /Profile storage isolation is unverified/u;

async function confirmOnce(separation: SeparationCheck): Promise<{ confirmations: ProfileConfirmations; outcome: Promise<unknown>; commits: () => number }> {
  let commits = 0;
  const confirmations = new ProfileConfirmations(separation);
  const id = confirmations.stage({ inspect: () => Promise.resolve("preview"), commit: () => Promise.resolve(++commits), release: () => undefined });
  const { confirmation } = await confirmations.inspect(id, OPERATOR.email);
  return { confirmations, outcome: confirmations.confirm(id, OPERATOR, confirmation), commits: () => commits };
}

void test("an unanswered or unrecognised separation check refuses staging and confirmation", async () => {
  // A synchronous throw escapes the check's catch, so it refuses with its own error.
  const refusing: Array<[string, SeparationCheck, RegExp]> = [
    ["undefined callback", undefined, REFUSAL],
    ["a rejection", () => Promise.reject(new Error("unreadable root")), REFUSAL],
    ["a throw", () => { throw new Error("no uid"); }, /no uid/u],
    ["'true'", () => Promise.resolve("true" as never), REFUSAL],
    ["'not-isolated'", () => Promise.resolve("not-isolated" as never), REFUSAL],
    ["'isolated '", () => Promise.resolve("isolated " as never), REFUSAL],
  ];
  for (const [label, separation, refusal] of refusing) {
    const { confirmations, outcome, commits } = await confirmOnce(separation);
    await assert.rejects(outcome, refusal, label);
    await assert.rejects(confirmations.requireSeparation(), refusal, label);
    assert.equal(commits(), 0, label);
  }
});

void test("an isolated store and an accepted gap both confirm, and only the gap is flagged", async () => {
  for (const [separation, acceptedGap] of [["isolated", false], ["accepted-gap", true]] as const) {
    const { confirmations, outcome, commits } = await confirmOnce(() => Promise.resolve(separation));
    assert.equal(await confirmations.requireSeparation(), acceptedGap, separation);
    assert.equal(await outcome, 1, separation);
    assert.equal(commits(), 1, separation);
  }
});
