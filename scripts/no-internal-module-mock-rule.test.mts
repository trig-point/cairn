import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import {  RuleTester, type Rule } from "eslint";
import typescriptEslint from "typescript-eslint";

const load = createRequire(import.meta.url);
const rule = (load("../eslint-rules/no-internal-module-mock.mjs") as { default: Rule.RuleModule }).default;
RuleTester.describe = describe;
RuleTester.it = it;
const filename = join(process.cwd(), "packages/example/test/example.test.mts");
const tester = new RuleTester({ languageOptions: { parser: typescriptEslint.parser } });
const vi = 'import {vi} from "vitest";';

const accepted: [string, string][] = [
  ["external and test paths", `${vi} vi.mock("upstream"); vi.mock("./helper.mts"); vi.mock("../../core/test/helper.mts");`],
];
const rejected: [string, string, string?][] = [
  ["vi literal module", `${vi} vi.mock("@cairn/core");`],
];
tester.run("cairn/no-internal-module-mock", rule, {
  valid: [
    ...accepted.map(([name, code]) => ({name, code, filename})),
  ],
  invalid: [
    ...rejected.map(([name, code, path]) => ({name, code, filename: path === undefined ? filename : join(process.cwd(), path), errors: [{messageId: "banned"}]})),
  ],
});
