import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { RuleTester, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";

const load = createRequire(import.meta.url);
const rule = (load("../eslint-rules/no-test-child-process.mjs") as { default: Rule.RuleModule }).default;

RuleTester.describe = describe;
RuleTester.it = it;

const filename = join(process.cwd(), "packages/example/test/example.test.mts");
const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser } });

const validRows = [
  ["unrelated literal loads", "require(\"node:fs\"); import(path);"],
];

const invalidRows = [
  ["direct launch", "import {spawn} from \"node:child_process\"; spawn(\"git\", [], {windowsHide:true});", "banned"],
];

tester.run("cairn/no-test-child-process", rule, {
  valid: [
    ...validRows.map(([name, code]) => ({ name: name!, code: code!, filename })),
  ],
  invalid: [
    ...invalidRows.map(([name, code, messageId, hits]) => ({
      name: name!, code: code!, filename,
      errors: Array.from({ length: Number(hits ?? 1) }, () => ({ messageId: messageId! })),
    })),
  ],
});
