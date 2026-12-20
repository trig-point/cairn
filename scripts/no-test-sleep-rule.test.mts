import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { RuleTester, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";

const load = createRequire(import.meta.url);
const rule = (load("../eslint-rules/no-test-sleep.mjs") as { default: Rule.RuleModule }).default;
RuleTester.describe = describe;
RuleTester.it = it;
const filename = join(process.cwd(), "packages/example/test/example.test.mts");
const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser } });
const validRows = [
  ["unrelated polling helper", "waitFor(() => ready);"],
] as const;
const invalidRows = [
  ["global timeout", "setTimeout(callback, 1);", "banned"],
] as const;

tester.run("cairn/no-test-sleep", rule, {
  valid: [
    ...validRows.map(([name, code]) => ({ name, code, filename })),
  ],
  invalid: [
    ...invalidRows.map(([name, code, messageId]) => ({ name, code, filename, errors: [{ messageId }] })),
  ],
});
