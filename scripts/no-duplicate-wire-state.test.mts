import { createRequire } from "node:module";

import {  RuleTester } from "eslint";
import tseslint from "typescript-eslint";

import type { Rule } from "eslint";

const loadCommonJsModule = createRequire(import.meta.url);
const localRule = loadCommonJsModule(
  "../eslint-rules/no-duplicate-wire-state.mjs",
) as { default: Rule.RuleModule };

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { sourceType: "module" },
  },
});

ruleTester.run("no-duplicate-wire-state", localRule.default, {
  valid: [
    `type AgentAssignment = "waiting" | "blocked" | "question";`,
  ],
  invalid: [
    {
      code: `type AgentState = "waiting" | "blocked" | "question" | "running" | "starting";`,
      errors: [
        {
          messageId: "duplicateWireState",
          data: {
            name: "AgentState",
            states: "blocked, question, running, starting, waiting",
          },
        },
      ],
    },
  ],
});
