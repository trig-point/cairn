import { createRequire } from "node:module";

import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";

import type { Rule } from "eslint";

const loadCommonJsModule = createRequire(import.meta.url);
const localRule = loadCommonJsModule(
  "../eslint-rules/no-caller-keyed-plain-record.mjs",
) as { default: Rule.RuleModule };

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { sourceType: "module" },
  },
});

ruleTester.run("no-caller-keyed-plain-record", localRule.default, {
  valid: [
    `
      function build(input) {
        const record = Object.create(null);
        for (const [key, value] of Object.entries(input)) {
          record[key] = value;
        }
        return record;
      }
    `,
  ],
  invalid: [
    {
      code: `
        function buildVerdicts(input: Record<string, string>): Record<string, string> {
          const verdictsBySeat: Record<string, string> = {};
          for (const [key, value] of Object.entries(input)) {
            verdictsBySeat[key] = value;
          }
          return verdictsBySeat;
        }
      `,
      errors: [{ messageId: "dynamicIndexOnPlainRecord", data: { name: "verdictsBySeat" } }],
    },
  ],
});
