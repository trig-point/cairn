import eslint from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import sonarjs from "eslint-plugin-sonarjs";
import globals from "globals";
import { createRequire } from "node:module";
import typescriptEslint from "typescript-eslint";

import noCallerKeyedPlainRecordRule from "./eslint-rules/no-caller-keyed-plain-record.mjs";
import noDuplicateWireStateRule from "./eslint-rules/no-duplicate-wire-state.mjs";
import windowsHideChildProcessRule from "./eslint-rules/windows-hide-child-process.mjs";
import childStdinErrorListenerRule from "./eslint-rules/child-stdin-error-listener.mjs";
import setupCommandLimitsRule, { setupCommandFiles } from "./eslint-rules/setup-command-limits.mjs";
import noAssertionFreeTestRule from "./eslint-rules/no-assertion-free-test.mjs";
import noInternalModuleMockRule from "./eslint-rules/no-internal-module-mock.mjs";
import noTestChildProcessRule from "./eslint-rules/no-test-child-process.mjs";
import noTestLayoutMatrixRule from "./eslint-rules/no-test-layout-matrix.mjs";
import noTestSleepRule from "./eslint-rules/no-test-sleep.mjs";
import noSwallowedErrorRule from "./eslint-rules/no-swallowed-error.mjs";
import noRoundedInoRule from "./eslint-rules/no-rounded-ino.mjs";
import webNodeImportClosureRule from "./scripts/web-node-import-closure-rule.mts";

const includeWebBoundaryFixtures =
  process.env.CAIRN_INCLUDE_WEB_BOUNDARY_FIXTURES === "1";
const includeEslintRuleFixtures =
  process.env.CAIRN_INCLUDE_ESLINT_RULE_FIXTURES === "1";
const loadConfig = createRequire(import.meta.url);
const webBoundaryInventory = loadConfig("./scripts/web-boundary-inventory.json");
const windowsHideAllowances = loadConfig("./scripts/windows-hide-allowances.json");
const setupCommandAllowances = loadConfig("./scripts/setup-command-allowances.json");
const testShapeAllowances = loadConfig("./scripts/test-shape-allowances.json");
const swallowedErrorAllowances = loadConfig("./scripts/no-swallowed-error-allowances.json");
const cairnPlugin = {
  rules: {
    "no-caller-keyed-plain-record": noCallerKeyedPlainRecordRule,
    "no-duplicate-wire-state": noDuplicateWireStateRule,
    "web-node-import-closure": webNodeImportClosureRule,
    "windows-hide-child-process": windowsHideChildProcessRule,
    "child-stdin-error-listener": childStdinErrorListenerRule,
    "setup-command-limits": setupCommandLimitsRule,
    "no-test-child-process": noTestChildProcessRule,
    "no-test-layout-matrix": noTestLayoutMatrixRule,
    "no-test-sleep": noTestSleepRule,
    "no-internal-module-mock": noInternalModuleMockRule,
    "no-assertion-free-test": noAssertionFreeTestRule,
    "no-swallowed-error": noSwallowedErrorRule,
    "no-rounded-ino": noRoundedInoRule,
  },
};

function regexAlternatives(values) {
  return values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

const browserSourceFiles = webBoundaryInventory.browserSourceRoots.map((root) => `${root}/**/*.{ts,tsx,mts,cts}`);

const browserNodeBuiltinImportPattern =
  `^(?:node:)?(?:${regexAlternatives(webBoundaryInventory.nodeBuiltins)})(?:/.*)?$`;

const warningRules = {
  "no-warning-comments": [
    "warn",
    { terms: ["TODO", "FIXME"], location: "anywhere" },
  ],
};

export default typescriptEslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/.turbo/**",
      "**/storybook-static/**",
      "apps/desktop-windows/target/**",
      "apps/desktop-windows/app/**",
      "apps/desktop-windows/gen/**",
      ...(includeWebBoundaryFixtures
        ? []
        : ["**/__boundary_fixtures__/**"]),
      ...(includeEslintRuleFixtures
        ? []
        : ["scripts/__eslint_rule_fixtures__/**", "test-support/__eslint_rule_fixtures__/**"]),
    ],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
  {
    files: ["**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/{test,tests,__tests__}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/vitest.setup.{ts,mts}",
      ...(includeEslintRuleFixtures ? ["scripts/__eslint_rule_fixtures__/test-shape-child-process.mts", "scripts/__eslint_rule_fixtures__/workspace-mock.mts", "scripts/__eslint_rule_fixtures__/test-shape-no-assertion.mts"] : [])],
    plugins: { cairn: cairnPlugin },
    rules: {
      "cairn/no-test-child-process": ["error", testShapeAllowances["no-test-child-process"]],
      "cairn/no-internal-module-mock": ["error", testShapeAllowances["no-internal-module-mock"]],
      "cairn/no-assertion-free-test": ["error", testShapeAllowances["no-assertion-free-test"]],
    },
  },
  {
    files: ["**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/{test,tests,__tests__,test-support}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "**/vitest.setup.{ts,mts}",
      ...(includeEslintRuleFixtures ? ["scripts/__eslint_rule_fixtures__/test-shape-sleep.mts"] : [])],
    plugins: { cairn: cairnPlugin },
    rules: {
      "cairn/no-test-sleep": ["error", testShapeAllowances["no-test-sleep"]],
    },
  },
  eslint.configs.recommended,
  {
    files: ["apps/web/{test,tests}/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", "apps/web/src/**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
      "packages/chat-view/{src,test}/**/*.{ts,tsx,mts}",
      ...(includeEslintRuleFixtures ? ["scripts/__eslint_rule_fixtures__/test-layout-matrix*.mts"] : [])],
    plugins: { cairn: cairnPlugin },
    rules: { "cairn/no-test-layout-matrix": ["error", testShapeAllowances["no-test-layout-matrix"]] },
  },
  ...typescriptEslint.configs.recommendedTypeChecked,
  {
    files: [
      "packages/*/src/**/*.{ts,tsx,mts,cts}",
      "apps/*/src/**/*.{ts,tsx,mts,cts}",
      "scripts/*.mts",
      ...(includeEslintRuleFixtures ? ["scripts/__eslint_rule_fixtures__/no-swallowed-error.mts", "scripts/__eslint_rule_fixtures__/preserve-caught-error.mts", "scripts/__eslint_rule_fixtures__/preserve-caught-error-accepted.mts"] : []),
    ],
    ignores: ["packages/*/src/**/*.{test,spec}.*", "apps/*/src/**/*.{test,spec}.*", "scripts/*.test.mts"],
    plugins: { cairn: cairnPlugin },
    rules: {
      "cairn/no-swallowed-error": ["error", { allowances: swallowedErrorAllowances }],
      "cairn/no-rounded-ino": "error",
      "preserve-caught-error": "error",
    },
  },
  {
    // macOS/Linux-only modules where ino fits within JS safe integer range.
    files: [
      "packages/cli/src/herdr-signing/discard.ts",
      "packages/cli/src/herdr-signing/state.ts",
      "packages/cli/src/herdr-signing/swap.ts",
      "packages/cli/src/uninstall-herdr-signing.ts",
      "packages/connector/src/claude-profile-install.ts",
      "packages/critic-harness/src/judge-subscription-seat.ts",
    ],
    rules: {
      "cairn/no-rounded-ino": "off",
    },
  },
  {
    files: setupCommandFiles,
    rules: {
      "cairn/setup-command-limits": ["error", setupCommandAllowances],
      "preserve-caught-error": ["error", { requireCatchParameter: true }],
    },
  },
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            "apps/web/test/scaffold.test.mts",
            "apps/web/vite.config.ts",
            "apps/web/vite.shared.ts",
            "apps/web/product-name.vite.ts",
            "apps/desktop-windows/build-app.mts",
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      ...warningRules,
      "cairn/no-caller-keyed-plain-record": "warn",
      "react-hooks/exhaustive-deps": "warn",
      "sonarjs/cognitive-complexity": ["warn", 20],
      "sonarjs/no-identical-functions": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/prefer-nullish-coalescing": [
        "error",
        { ignorePrimitives: { string: true } },
      ],
      "@typescript-eslint/prefer-promise-reject-errors": "error",
    },
    plugins: {
      cairn: cairnPlugin,
      "react-hooks": reactHooks,
      sonarjs,
    },
  },
  {
    files: [
      "apps/**/*.{ts,tsx,mts,cts}",
      "packages/**/*.{ts,tsx,mts,cts}",
      ...(includeEslintRuleFixtures
        ? [
            "scripts/__eslint_rule_fixtures__/no-duplicate-wire-state.mts",
            "scripts/__eslint_rule_fixtures__/no-duplicate-wire-state-ui.mts",
          ]
        : []),
    ],
    ignores: ["packages/contract/**"],
    rules: {
      "cairn/no-duplicate-wire-state": "error",
    },
  },
  {
    // Carried from aidb-standalone 0e66c913; remove when the file is next edited (CAI-1903).
    files: [
      "packages/core/src/topic-parser.ts",
      "packages/corpus-core/src/chunk.ts",
      "packages/corpus-core/src/labels.ts",
      "packages/corpus-core/src/read.ts",
    ],
    rules: {
      "sonarjs/cognitive-complexity": "off",
    },
  },
  {
    files: ["scripts/__eslint_rule_fixtures__/**/*.tsx"],
    ...typescriptEslint.configs.disableTypeChecked,
  },
  {
    files: ["**/__boundary_fixtures__/**/*.{ts,tsx,mts,cts}"],
    ...typescriptEslint.configs.disableTypeChecked,
  },
  {
    // Stories are excluded from apps/web/tsconfig.json so Storybook
    // types don't leak Node globals into the browser program. Typed lint
    // reads them through the Storybook program instead.
    files: ["apps/web/src/**/*.stories.tsx"],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ["apps/web/.storybook/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["packages/chat-view/src/**/*.stories.tsx"],
    ignores: ["**/__boundary_fixtures__/**"],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ["packages/chat-view/tsconfig.stories.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: browserSourceFiles,
    rules: {
      "no-restricted-globals": [
        "error",
        ...webBoundaryInventory.nodeGlobals.map((globalName) => ({
          name: globalName,
          message:
            "browser source must not use Node globals; resolve external facts through @cairn/contract config",
        })),
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex:
                "^(?:express|hono|next|ws)(?:/.*)?$|^@tanstack/react-start(?:/.*)?$",
              message:
                "browser source cannot import server-capable packages",
            },
            {
              regex: "^@cairn/contract/config(?:/.*)?$",
              message:
                "browser source cannot import the Node-only contract config module",
            },
            {
              regex: browserNodeBuiltinImportPattern,
              message: "browser source cannot import Node server built-ins",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "apps/web/src/features/*/index.{ts,tsx,mts,cts}",
      ...(includeWebBoundaryFixtures
        ? [
            "apps/web/src/__boundary_fixtures__/feature-barrel-export-star.ts",
            "apps/web/src/__boundary_fixtures__/feature-barrel-explicit-export.ts",
          ]
        : []),
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "ExportAllDeclaration",
          message: "feature barrels must use explicit exports",
        },
      ],
    },
  },
  {
    files: [
      "apps/web/test/**/*.test.mts",
      "packages/chat-view/test/**/*.test.mts",
      ...(includeEslintRuleFixtures
        ? ["scripts/__eslint_rule_fixtures__/**/*.fixture.mts"]
        : []),
    ],
    plugins: { cairn: cairnPlugin },
    rules: {
      "cairn/web-node-import-closure": "error",
    },
  },
  {
    // Code the Windows hosts run: a launch without a final `windowsHide: true` opens a console window.
    files: [
      "packages/*/src/**/*.{ts,tsx,mts,cts}",
      "packages/cli/test/**/*.mts",
      "packages/cli/smoke/**/*.mts",
      "scripts/*.mts",
      "apps/web/test/support/command-launch.mts",
      ...(includeEslintRuleFixtures
        ? ["scripts/__eslint_rule_fixtures__/windows-hide-child-process*.mts"]
        : []),
    ],
    ignores: ["packages/*/src/**/*.test.*", "scripts/*.test.mts"],
    plugins: { cairn: cairnPlugin },
    rules: {
      "cairn/windows-hide-child-process": ["error", { allowances: windowsHideAllowances }],
    },
  },
  {
    files: [
      "packages/*/src/**/*.{ts,tsx,mts,cts}",
      "scripts/*.mts",
      ...(includeEslintRuleFixtures ? ["scripts/__eslint_rule_fixtures__/child-stdin-error-listener.mts"] : []),
    ],
    ignores: ["packages/*/src/**/*.test.*", "scripts/*.test.mts"],
    plugins: { cairn: cairnPlugin },
    rules: { "cairn/child-stdin-error-listener": "error" },
  },
  {
    // A `??` default in a measurement turns "could not read it" into a passing value.
    files: [
      "apps/web/test/rail-drag-step.property.test.mts",
      "apps/web/test/touch-targets*.mts",
      "apps/web/test/support/touch-targets.mts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "LogicalExpression[operator='??']",
          message: "assert the value is present instead of falling back to a default",
        },
      ],
    },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...typescriptEslint.configs.disableTypeChecked,
    languageOptions: {
      ...typescriptEslint.configs.disableTypeChecked.languageOptions,
      globals: globals.node,
    },
    rules: {
      ...typescriptEslint.configs.disableTypeChecked.rules,
      ...warningRules,
      "sonarjs/cognitive-complexity": ["warn", 20],
    },
    plugins: {
      sonarjs,
    },
  },
);
