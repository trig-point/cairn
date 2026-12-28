#!/usr/bin/env node
// Checks an architecture model against the files in this checkout.
// Usage, from the repository root: node apps/web/test/support/check-architecture-model.mts [--write] <model.json>
// --write first puts the file into the one form the check accepts.
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { checkArchitectureModel, describeCheckedModel, type GroupedArchitectureModel } from "@cairn/contract/architecture";
import { mapFormProblem, writtenMap } from "./architecture-map-form.mts";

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
  const write = argv[0] === "--write";
  const [modelPath, ...rest] = write ? argv.slice(1) : argv;
  if (modelPath === undefined || rest.length > 0) {
    process.stderr.write("usage: node apps/web/test/support/check-architecture-model.mts [--write] <model.json>\n");
    return 1;
  }
  let text: string;
  let model: unknown;
  try {
    text = readFileSync(modelPath, "utf8");
    model = JSON.parse(text) as unknown;
  } catch (error) {
    process.stderr.write(`cannot read model ${modelPath}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (write) {
    text = writtenMap(model);
    writeFileSync(modelPath, text);
  }
  const repositoryRoot = process.cwd();
  const problems = checkArchitectureModel(model, (path) => readRepositoryFile(repositoryRoot, path));
  const formProblem = mapFormProblem(text);
  if (formProblem !== undefined) problems.push(formProblem);
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`FAIL: ${problem}\n`);
    process.stderr.write(`${problems.length} problem(s) in ${modelPath}\n`);
    return 1;
  }
  // No problems means the model has the grouped shape, and the counts line reads only its arrays.
  process.stdout.write(`${describeCheckedModel(model as GroupedArchitectureModel)}\n`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
