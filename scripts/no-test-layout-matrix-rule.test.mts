import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import {  RuleTester, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";

const load = createRequire(import.meta.url);
const rule = (load("../eslint-rules/no-test-layout-matrix.mjs") as { default: Rule.RuleModule }).default;
RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser } });
const file = "apps/web/test/example-browser.test.mts";
const filename = join(process.cwd(), file);
const layout = "apps/web/test/layout-range-browser.test.mts";
const options = [{ layout }];
const matrix = "for (const entry of cases) { page.setViewportSize(entry); }";
const invalidRows: [string, string][] = [
  ["renamed iterable with a setter", matrix],
];
const validRows: [string, string][] = [
  ["ordinary browser data", "for (const entry of records) { check(entry); }"],
];

tester.run("cairn/no-test-layout-matrix", rule, {
  valid: [
    ...validRows.map(([name, code]) => ({ name, code, filename, options })),
  ],
  invalid: [
    ...invalidRows.map(([name, code]) => ({ name, code, filename: name.startsWith("browser import") ? join(process.cwd(), "apps/web/test/example.test.mts") : filename, options, errors: [{ messageId: "matrix" }] })),
  ],
});
