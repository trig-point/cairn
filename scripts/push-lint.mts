#!/usr/bin/env node
import { ESLint } from "eslint";
import typescriptEslint from "typescript-eslint";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { baselineProblems, ESLINT_BASELINE_PATH, readBaseSignatures, readCommittedSignatures, repositoryPath, warningSignature } from "./baseline-utils.mts";
import { isMainModule } from "./main-module.mts";
import { FINDINGS_EXIT, READ_PREFIX } from "./push-checks.mts";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/** The repository's ESLint config without type information: type rules need built packages, and report errors without them. */
export function untypedEngine(cwd = repositoryRoot): ESLint {
  return new ESLint({
    cwd,
    warnIgnored: false,
    errorOnUnmatchedPattern: false,
    overrideConfig: [
      { files: ["**/*.{ts,tsx,mts,cts}"], ...typescriptEslint.configs.disableTypeChecked },
      { linterOptions: { reportUnusedDisableDirectives: "off" } },
    ] as NonNullable<ESLint.Options["overrideConfig"]>,
  });
}

/** One "file:line: rule" per error, and per warning the ESLint baseline does not allow. */
export function lintFindings(results: ESLint.LintResult[], baseReference: string): string[] {
  const findings: string[] = [];
  const warnings: { signature: string; finding: string }[] = [];
  const linted = new Set<string>();
  for (const result of results) {
    for (const message of result.messages) {
      const path = repositoryPath(repositoryRoot, result.filePath);
      const finding = `${path}:${message.line}: ${message.ruleId ?? "parse error"}`;
      if (message.severity === 2) findings.push(finding);
      else warnings.push({ signature: warningSignature(repositoryRoot, result.filePath, message), finding });
    }
    linted.add(repositoryPath(repositoryRoot, result.filePath));
  }
  // baselineProblems throws on a repeated signature, which would lose this run's errors.
  const problems = baselineProblems([...new Set(warnings.map((warning) => warning.signature))].sort(), readCommittedSignatures(repositoryRoot, ESLINT_BASELINE_PATH),
    readBaseSignatures(repositoryRoot, ESLINT_BASELINE_PATH, baseReference), linted)
    .filter((problem) => [...linted].some((path) => problem.includes(`${path} :: `)));
  const refused = warnings.filter((warning) => problems.some((problem) => problem.includes(warning.signature))).map((warning) => `${warning.finding} (new warning)`);
  // A baseline problem that names no warning here, such as a cleared row, is still CI's failure.
  if (problems.length > 0 && refused.length === 0) return [...findings, ...problems.map((problem) => `${ESLINT_BASELINE_PATH}: ${problem}`)];
  return [...findings, ...new Set(refused)];
}

async function main(): Promise<void> {
  const files = readFileSync(0, "utf8").split("\0").filter((path) => path.length > 0);
  const results = await untypedEngine().lintFiles(files);
  const findings = lintFindings(results, process.env.LINT_BASELINE_BASE_REF ?? "origin/main");
  for (const finding of findings) process.stdout.write(`${finding}\n`);
  // ESLint returns no result for a file its config ignores.
  process.stdout.write(`${READ_PREFIX}${results.length}\n`);
  if (findings.length > 0) process.exitCode = FINDINGS_EXIT;
}

if (isMainModule(process.argv[1], import.meta.url)) await main();
