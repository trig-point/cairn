#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  baselineProblems,
  readBaseSignatures,
  readCommittedSignatures,
} from "./baseline-utils.mts";
import { resolveCommandLaunch } from "./command-launch.mts";

type EslintMessage = {
  fatal?: boolean;
  message: string;
  ruleId: string | null;
  severity: number;
};

type EslintFileResult = {
  filePath: string;
  messages: EslintMessage[];
};

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const baselinePath = "scripts/eslint-baseline.json";
const baseReference = process.env.LINT_BASELINE_BASE_REF ?? "origin/main";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEslintMessage(value: unknown): value is EslintMessage {
  return (
    isRecord(value) &&
    typeof value.message === "string" &&
    (typeof value.ruleId === "string" || value.ruleId === null) &&
    typeof value.severity === "number" &&
    (value.fatal === undefined || typeof value.fatal === "boolean")
  );
}

function isEslintFileResult(value: unknown): value is EslintFileResult {
  return (
    isRecord(value) &&
    typeof value.filePath === "string" &&
    Array.isArray(value.messages) &&
    value.messages.every((message) => isEslintMessage(message))
  );
}

function parseReport(rawReport: string): EslintFileResult[] {
  const parsedReport: unknown = JSON.parse(rawReport) as unknown;
  if (!Array.isArray(parsedReport) || parsedReport.length === 0) {
    throw new Error("ESLint reported no files; the baseline gate cannot succeed empty");
  }

  if (!parsedReport.every((fileResult) => isEslintFileResult(fileResult))) {
    throw new Error("ESLint returned an invalid JSON report");
  }
  return parsedReport;
}

function normalizedPath(filePath: string): string {
  return relative(repositoryRoot, filePath).split(sep).join("/");
}

// Full-repository ESLint exceeds 6 GB; keep this heap limit aligned with the CI lint job.
const ESLINT_HEAP_FLAG = "--max-old-space-size=8192";

function eslintNodeOptions(inherited: string | undefined): string {
  return [inherited, ESLINT_HEAP_FLAG].filter((option) => option !== undefined && option.length > 0).join(" ");
}

function main(): void {
  const affected = process.argv.includes("--affected");
  const argumentsList = process.argv.slice(2).filter((argument) => argument !== "--affected");
  if (argumentsList.length !== 0 && (argumentsList.length !== 2 || argumentsList[0] !== "--report" || !argumentsList[1])) {
    throw new Error("Usage: check-eslint-baseline.mts [--report <path>] [--affected]");
  }
  const reportPath = argumentsList[1];
  const launch = resolveCommandLaunch("pnpm", ["exec", "eslint", ".", "--format", "json"]);
  const eslintRun = reportPath === undefined ? spawnSync(launch.command, launch.args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: eslintNodeOptions(process.env.NODE_OPTIONS) },
    shell: launch.shell,
    windowsHide: true,
  }) : { stdout: readFileSync(reportPath, "utf8"), stderr: "", status: 0, signal: null, error: undefined };
  if (eslintRun.error) {
    throw eslintRun.error;
  }
  const stdout = eslintRun.stdout.trim();
  if (stdout.length === 0 || stdout === "undefined") {
    throw new Error(`ESLint produced no JSON output (exit status: ${eslintRun.status ?? "none"}, signal: ${eslintRun.signal ?? "none"}): ${eslintRun.stderr.trim()}`);
  }

  let report: EslintFileResult[];
  try {
    report = parseReport(eslintRun.stdout);
  } catch (error) {
    if (error instanceof SyntaxError) {
      const stdoutPreview = Buffer.from(eslintRun.stdout, "utf8")
        .subarray(0, 500)
        .toString("utf8");
      process.stderr.write(
        [
          "ESLint JSON report parsing failed:",
          `  exit status: ${eslintRun.status ?? "null"}`,
          `  signal: ${eslintRun.signal ?? "none"}`,
          "  stdout (first 500 bytes):",
          stdoutPreview,
          "  stderr:",
          eslintRun.stderr,
          "",
        ].join("\n"),
      );
    }
    throw error;
  }
  const messages = report.flatMap((result) => result.messages);
  const fatalMessages = messages.filter((message) => message.fatal === true);
  if (fatalMessages.length > 0) {
    throw new Error(`ESLint reported ${fatalMessages.length} fatal error(s)`);
  }

  const errorCount = messages.filter((message) => message.severity === 2).length;
  if (errorCount > 0) {
    throw new Error(`ESLint error tier has ${errorCount} error(s)`);
  }
  if (eslintRun.status !== 0) {
    throw new Error(`ESLint exited ${eslintRun.status ?? "without a status"}: ${eslintRun.stderr.trim()}`);
  }

  const currentSignatures = report
    .flatMap((fileResult) =>
      fileResult.messages
        .filter((message) => message.severity === 1)
        .map(
          (message) =>
            `${normalizedPath(fileResult.filePath)} :: ${message.ruleId ?? "unclassified"} :: ${message.message.replace(/\s+/gu, " ").trim()}`,
        ),
    )
    .sort();
  const committedSignatures = readCommittedSignatures(repositoryRoot, baselinePath);
  const baseSignatures = readBaseSignatures(repositoryRoot, baselinePath, baseReference);
  const problems = baselineProblems(currentSignatures, committedSignatures, baseSignatures,
    affected ? new Set(report.map((result) => normalizedPath(result.filePath))) : undefined);

  if (problems.length > 0) {
    process.stderr.write(`ESLint shrink-only baseline failed:\n  - ${problems.join("\n  - ")}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `ESLint shrink-only baseline passed: files=${report.length}, warnings=${currentSignatures.length}\n`,
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
