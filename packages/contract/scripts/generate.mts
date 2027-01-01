#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generatedDirectory, findGeneratedDrift, renderGeneratedFiles } from "./generator.mts";

async function main(argumentsList: readonly string[]): Promise<void> {
  const expectedFiles = renderGeneratedFiles();
  if (argumentsList.length > 1 || (argumentsList.length === 1 && argumentsList[0] !== "--check")) {
    throw new Error(`Unknown generator arguments: ${argumentsList.join(" ")}`);
  }
  if (argumentsList[0] === "--check") {
    const differences = findGeneratedDrift(expectedFiles);
    if (differences.length > 0) {
      throw new Error(`Generated contract artifacts are stale:\n${differences.join("\n")}`);
    }
  } else {
    mkdirSync(generatedDirectory, { recursive: true });
    for (const [fileName, content] of expectedFiles) {
      writeFileSync(join(generatedDirectory, fileName), content, "utf8");
    }
  }
  const { checkCommandReference, commandReferencePath, renderCommandReference } = await import("./command-reference.mts");
  const expectedCommandReference = renderCommandReference();
  if (argumentsList[0] === "--check") {
    if (!checkCommandReference(readFileSync(commandReferencePath, "utf8"), expectedCommandReference)) {
      throw new Error("Generated contract artifacts are stale:\ndocs/wiki/commands.md: differs from fresh generation");
    }
    process.stdout.write("Generated contract artifacts are up to date\n");
  } else {
    writeFileSync(commandReferencePath, expectedCommandReference, "utf8");
    process.stdout.write(`Generated ${expectedFiles.size} contract artifacts and command reference\n`);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
