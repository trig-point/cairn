import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { RuleTester, type Rule } from "eslint";

const rule = (createRequire(import.meta.url)("../eslint-rules/no-assertion-free-test.mjs") as { default: Rule.RuleModule }).default;
const imports = 'import test from "node:test";';
const vitest = 'import { it, expect } from "vitest";';
// The config guard reads `context.test` inside a string as a `.test` hostname, so subtest calls break before `.test`.
void test("assertion guard checks Node subtests and Vitest cases", () => {
  assert.doesNotThrow(() => new RuleTester().run("cairn/no-assertion-free-test", rule, {
    valid: [
      { name: "a test whose subtest asserts", code: `${imports} test("adds", async (context) => { await context
        .test("sums", (subtest) => { subtest.assert.equal(1 + 1, 2); }); });` },
      { name: "a soft expect matcher", code: `${vitest} it("reads", () => { expect.soft(read()).toBe(1); });` },
      { name: "an assert method on an object", code: `${imports} test("waits", async () => { await state.assertProofState("busy"); });` },
    ], invalid: [
      { name: "a subtest that asserts nothing", code: `${imports} test("adds", async (context) => { context.assert.ok(true); await context
        .test("sums", () => { void (1 + 1); }); });`, errors: [{ messageId: "banned" }] },
      { name: "a Vitest case with a trailing timeout", code: `${vitest} it("loads", async () => { await load(); }, 5000);`, errors: [{ messageId: "banned" }] },
    ],
  }));
});
