import assert from "node:assert/strict";
import test from "node:test";
import { findTestCases } from "./test-cases.mts";
import { checkPrTests } from "../pr-tests-lines.mts";


const playwrightFixtures = ["@playwright/test", "../support/fixtures.mts"].map((specifier) => ({
  path: "packages/journeys/test/playwright.test.mts",
  before: "",
  after: `import { test } from "${specifier}";
test("@smoke spawn and chat", () => {});
test("@regression member messaging", () => {});`,
}));

void test("rejects Playwright cases without Tests rows", () => {
  for (const fixture of playwrightFixtures) {
    const errors = checkPrTests([fixture], "", () => false);
    assert.equal(errors.length, 2, fixture.after);
    assert.match(errors[0]!, /:2: @smoke spawn and chat: missing complete Tests: line/u);
    assert.match(errors[1]!, /:3: @regression member messaging: missing complete Tests: line/u);
  }
});

void test("accepts complete Tests rows for exact Playwright titles", () => {
  const body = `Tests:
- @smoke spawn and chat; requires smoke evidence; unchecked case; scripts/guardrails/lib/test-cases.test.mts; node:test fixtures do not cover Playwright; remove Playwright recognition
- @regression member messaging; requires regression evidence; unchecked case; scripts/guardrails/lib/test-cases.test.mts; node:test fixtures do not cover Playwright; remove Playwright recognition`;
  for (const fixture of playwrightFixtures) {
    assert.deepEqual(findTestCases({ path: fixture.path, source: fixture.after, readFile: () => undefined }), {
      cases: [{ identity: "@smoke spawn and chat", line: 2 }, { identity: "@regression member messaging", line: 3 }], notes: [],
    });
    assert.deepEqual(checkPrTests([fixture], body, (path) => path === "scripts/guardrails/lib/test-cases.test.mts"), []);
  }
});
