#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  baselineProblems,
  readBaseSignatures,
  readCommittedSignatures,
  type BaseSignatures,
} from "./baseline-utils.mts";
import {
  knipIssueSignatures,
  readKnipReport,
  type KnipReport,
} from "./knip-report.mts";
import { resolveCommandLaunch } from "./command-launch.mts";
import { isMainModule } from "./main-module.mts";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const baselinePath = "scripts/knip-baseline.json";
const baseReference = process.env.KNIP_BASELINE_BASE_REF ?? "origin/main";

export function knipBaselineProblems(
  currentSignatures: string[],
  committedSignatures: string[],
  baseSignatures: BaseSignatures,
): string[] {
  return baselineProblems(currentSignatures, committedSignatures, baseSignatures);
}

function main(): void {
  const launch = resolveCommandLaunch("pnpm", ["exec", "knip", "--reporter", "json"]);
  const knipRun = spawnSync(launch.command, launch.args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: launch.shell,
    windowsHide: true,
  });
  const report: KnipReport = readKnipReport(knipRun);
  const currentSignatures = knipIssueSignatures(report);
  const committedSignatures = readCommittedSignatures(repositoryRoot, baselinePath);
  const baseSignatures = readBaseSignatures(repositoryRoot, baselinePath, baseReference);
  const problems = knipBaselineProblems(currentSignatures, committedSignatures, baseSignatures);

  if (problems.length > 0) {
    process.stderr.write(`Knip shrink-only baseline failed:\n  - ${problems.join("\n  - ")}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `Knip shrink-only baseline passed: issues=${report.issues.length}, findings=${currentSignatures.length}\n`,
  );
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    main();
  } catch (error: unknown) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
