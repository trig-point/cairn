#!/usr/bin/env node
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import type { Linter } from "eslint";
import { isMainModule } from "./main-module.mts";

type FixtureProof = {
  fileName: string;
  ruleId: string;
  expectedSeverity: "error" | "warn";
  expectedHits?: number;
  control?: { ruleSetting: Linter.RuleEntry; expectedHits: number };
  productionPaths?: string[];
};

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtureDirectory = join(repositoryRoot, "scripts", "__eslint_rule_fixtures__");
export const fixtureProofs: FixtureProof[] = [
  { fileName: "workspace-mock.mts", ruleId: "cairn/no-internal-module-mock", expectedSeverity: "error", expectedHits: 1 },
  { fileName: "test-shape-no-assertion.mts", ruleId: "cairn/no-assertion-free-test", expectedSeverity: "error", expectedHits: 1 },
  {
    fileName: "test-layout-matrix-browser.mts",
    ruleId: "cairn/no-test-layout-matrix",
    expectedSeverity: "error",
    expectedHits: 1,
    control: { ruleSetting: "off", expectedHits: 0 },
  },
  {
    fileName: "test-layout-matrix-accepted.mts",
    ruleId: "cairn/no-test-layout-matrix",
    expectedSeverity: "error",
    expectedHits: 0,
    control: {
      ruleSetting: ["error", { layout: "apps/web/test/layout-range-browser.test.mts", files: {
        "scripts/__eslint_rule_fixtures__/test-layout-matrix-accepted.mts": { count: 1, reason: "control" },
      } }],
      expectedHits: 1,
    },
  },
  {
    fileName: "test-shape-sleep.mts",
    ruleId: "cairn/no-test-sleep",
    expectedSeverity: "error",
    expectedHits: 1,
  },
  {
    fileName: "../../test-support/__eslint_rule_fixtures__/timer-helper.mts",
    ruleId: "cairn/no-test-sleep",
    expectedSeverity: "error",
    expectedHits: 1,
  },
  {
    fileName: "test-shape-child-process.mts",
    ruleId: "cairn/no-test-child-process",
    expectedSeverity: "error",
    expectedHits: 1,
  },
  {
    fileName: "web-node-import-closure.fixture.mts",
    ruleId: "cairn/web-node-import-closure",
    expectedSeverity: "error",
    expectedHits: 1,
  },
  {
    fileName: "no-base-to-string.mts",
    ruleId: "@typescript-eslint/no-base-to-string",
    expectedSeverity: "error",
  },
  {
    fileName: "restrict-template-expressions.mts",
    ruleId: "@typescript-eslint/restrict-template-expressions",
    expectedSeverity: "error",
  },
  {
    fileName: "prefer-nullish-coalescing.mts",
    ruleId: "@typescript-eslint/prefer-nullish-coalescing",
    expectedSeverity: "error",
  },
  {
    fileName: "react-hooks-exhaustive-deps.tsx",
    ruleId: "react-hooks/exhaustive-deps",
    expectedSeverity: "warn",
  },
  {
    fileName: "no-caller-keyed-plain-record.mts",
    ruleId: "cairn/no-caller-keyed-plain-record",
    expectedSeverity: "warn",
  },
  {
    fileName: "no-duplicate-wire-state.mts",
    ruleId: "cairn/no-duplicate-wire-state",
    expectedSeverity: "error",
  },
  {
    fileName: "sonarjs-cognitive-complexity.mts",
    ruleId: "sonarjs/cognitive-complexity",
    expectedSeverity: "warn",
  },
  {
    fileName: "sonarjs-cognitive-complexity.mjs",
    ruleId: "sonarjs/cognitive-complexity",
    expectedSeverity: "warn",
  },
  {
    fileName: "sonarjs-no-identical-functions.mts",
    ruleId: "sonarjs/no-identical-functions",
    expectedSeverity: "error",
  },
  {
    fileName: "child-stdin-error-listener.mts",
    ruleId: "cairn/child-stdin-error-listener",
    expectedSeverity: "error",
    expectedHits: 1,
    productionPaths: ["packages/host-service/src/windows-private-publication.ts", "scripts/check-eslint-rule-fixtures.mts"],
  },
  {
    fileName: "no-swallowed-error.mts",
    ruleId: "cairn/no-swallowed-error",
    expectedSeverity: "error",
    expectedHits: 3,
    productionPaths: ["packages/cli/src/corpus-init.ts", "apps/web/src/app/auth.ts", "scripts/ci-lint.mts"],
  },
  {
    fileName: "preserve-caught-error.mts",
    ruleId: "preserve-caught-error",
    expectedSeverity: "error",
    expectedHits: 1,
    productionPaths: ["packages/cli/src/corpus-init.ts", "apps/web/src/app/auth.ts", "scripts/ci-lint.mts"],
  },
  {
    fileName: "preserve-caught-error-accepted.mts",
    ruleId: "preserve-caught-error",
    expectedSeverity: "error",
    expectedHits: 0,
    control: { ruleSetting: ["error", { requireCatchParameter: true }], expectedHits: 1 },
  },
  {
    fileName: "windows-hide-child-process.mts",
    ruleId: "cairn/windows-hide-child-process",
    expectedSeverity: "error",
    expectedHits: 8,
  },
  {
    fileName: "windows-hide-child-process-allowed.mts",
    ruleId: "cairn/windows-hide-child-process",
    expectedSeverity: "error",
    expectedHits: 0,
    control: {
      ruleSetting: ["error", { allowances: { "scripts/__eslint_rule_fixtures__/windows-hide-child-process-allowed.mts": { count: 1, category: "posix-only", reason: "control" } } }],
      expectedHits: 1,
    },
  },
];

async function pathsWithRuleOff(eslint: ESLint, proof: FixtureProof): Promise<string[]> {
  const offPaths: string[] = [];
  for (const path of proof.productionPaths ?? []) {
    const severity = [((await eslint.calculateConfigForFile(join(repositoryRoot, path))) as Linter.Config).rules?.[proof.ruleId]].flat()[0];
    if (severity !== proof.expectedSeverity && severity !== (proof.expectedSeverity === "error" ? 2 : 1)) offPaths.push(path);
  }
  return offPaths;
}

export async function checkEslintRuleFixtures(configPath?: string): Promise<void> {
  process.env.CAIRN_INCLUDE_ESLINT_RULE_FIXTURES = "1";
  const eslint = new ESLint({ cwd: repositoryRoot, overrideConfigFile: configPath });
  const reports = await eslint.lintFiles(fixtureProofs.map(proof => join(fixtureDirectory, proof.fileName)));
  const failures: string[] = [];
  for (const proof of fixtureProofs) {
    const fixturePath = join(fixtureDirectory, proof.fileName);
    const results = reports.filter(result => result.filePath === fixturePath);
    const result = results[0];
    if (results.length !== 1 || result === undefined || result.fatalErrorCount > 0) {
      failures.push(`fixture=${proof.fileName}: ESLint did not lint the fixture: ${JSON.stringify(results)}`);
      continue;
    }
    const messages = result.messages.filter(message => message.ruleId === proof.ruleId);
    const expectedSeverity = proof.expectedSeverity === "error" ? 2 : 1;
    if ((proof.expectedHits === undefined ? messages.length === 0 : messages.length !== proof.expectedHits)
        || messages.some(message => message.severity !== expectedSeverity)) {
      failures.push(`fixture=${proof.fileName}: ESLint rule fixture did not report ${proof.ruleId} with severity=${proof.expectedSeverity} hits=${String(proof.expectedHits ?? "positive")}: ${JSON.stringify(result.messages)}`);
      continue;
    }
    if (proof.control !== undefined) {
      const controlEslint = new ESLint({
        cwd: repositoryRoot,
        overrideConfigFile: configPath,
        overrideConfig: { rules: { [proof.ruleId]: proof.control.ruleSetting } },
      });
      const controlResults = await controlEslint.lintFiles([fixturePath]);
      const controlMessages = controlResults.flatMap(controlResult => controlResult.messages.filter(message => message.ruleId === proof.ruleId));
      if (controlMessages.length !== proof.control.expectedHits || controlMessages.some(message => message.severity !== expectedSeverity)) {
        failures.push(`fixture=${proof.fileName}: ESLint rule fixture did not report ${proof.ruleId} in acceptance control: ${JSON.stringify(controlResults)}`);
        continue;
      }
    }
    const offPaths = await pathsWithRuleOff(eslint, proof);
    if (offPaths.length > 0) {
      failures.push(`fixture=${proof.fileName}: ${proof.ruleId} is not ${proof.expectedSeverity} for ${offPaths.join(", ")}`);
      continue;
    }
    process.stdout.write(`ESLint rule fixture passed: fixture=${proof.fileName} rule=${proof.ruleId} severity=${proof.expectedSeverity} hits=${String(messages.length)}\n`);
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const commandArguments = process.argv.slice(2);
  if (commandArguments.length !== 0 && (commandArguments.length !== 2 || commandArguments[0] !== "--config")) {
    throw new Error("usage: node scripts/check-eslint-rule-fixtures.mts [--config <path>]");
  }
  await checkEslintRuleFixtures(commandArguments[1]);
}
