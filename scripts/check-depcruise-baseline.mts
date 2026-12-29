#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  baselineProblems,
  readBaseSignatures,
  readCommittedSignatures,
} from "./baseline-utils.mts";
import {
  dependencyViolationSignature,
  readDependencyReport,
} from "./depcruise-report.mts";
import { resolveCommandLaunch } from "./command-launch.mts";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const baselinePath = "scripts/dependency-cruiser-baseline.json";
const baseReference = process.env.DEPCRUISE_BASELINE_BASE_REF ?? "origin/main";

function main(): void {
  const candidateRoots = ["scripts", "apps", "packages"];
  const sourceRoots = candidateRoots.filter((sourceRoot) =>
    existsSync(join(repositoryRoot, sourceRoot)),
  );
  if (sourceRoots.length === 0) {
    throw new Error("dependency-cruiser found no source roots");
  }

  const launch = resolveCommandLaunch("pnpm", [
    "exec",
    "depcruise",
    ...sourceRoots,
    "--config",
    ".dependency-cruiser.cjs",
    "--output-type",
    "json",
  ]);
  const depcruiseRun = spawnSync(launch.command, launch.args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: launch.shell,
    windowsHide: true,
  });
  const report = readDependencyReport(depcruiseRun);

  const currentSignatures = report.summary.violations
    .map((violation) => dependencyViolationSignature(violation))
    .sort();
  const committedSignatures = readCommittedSignatures(repositoryRoot, baselinePath);
  const baseSignatures = readBaseSignatures(repositoryRoot, baselinePath, baseReference);
  const problems = baselineProblems(currentSignatures, committedSignatures, baseSignatures);

  if (problems.length > 0) {
    process.stderr.write(
      `dependency-cruiser shrink-only baseline failed:\n  - ${problems.join("\n  - ")}\nA new exported package name also belongs in tsconfig.depcruise.json.\n`,
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `dependency-cruiser shrink-only baseline passed: modules=${report.modules.length}, violations=${currentSignatures.length}\n`,
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
