#!/usr/bin/env node
// Checks an architecture model against the files in this checkout.
// Usage, from the repository root: node apps/web/test/support/check-architecture-model.mts <model.json>
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import type { ArchitectureModel } from "../../src/features/architecture/model.ts";
import { checkArchitectureModel, describeCheckedModel } from "../../src/features/architecture/model-check.ts";

const MISSING_FILE_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

function readRepositoryFile(repositoryRoot: string, path: string): string | undefined {
  const fullPath = resolve(repositoryRoot, path);
  const insideRoot = relative(repositoryRoot, fullPath);
  // A pointer names a repository path, so anything outside the checkout counts as missing.
  if (path.includes("\\") || isAbsolute(path) || insideRoot.startsWith("..") || isAbsolute(insideRoot)) return undefined;
  try {
    return readFileSync(fullPath, "utf8");
  } catch (error) {
    if (MISSING_FILE_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

function main(argv: readonly string[]): number {
  const modelPath = argv[0];
  if (modelPath === undefined || argv.length > 1) {
    process.stderr.write("usage: node apps/web/test/support/check-architecture-model.mts <model.json>\n");
    return 1;
  }
  let model: unknown;
  try {
    model = JSON.parse(readFileSync(modelPath, "utf8")) as unknown;
  } catch (error) {
    process.stderr.write(`cannot read model ${modelPath}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const repositoryRoot = process.cwd();
  const problems = checkArchitectureModel(model, (path) => readRepositoryFile(repositoryRoot, path));
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`FAIL: ${problem}\n`);
    process.stderr.write(`${problems.length} problem(s) in ${modelPath}\n`);
    return 1;
  }
  // No problems means boxes, connections and every pointers list are arrays, which is all the counts line reads.
  process.stdout.write(`${describeCheckedModel(model as ArchitectureModel)}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
