#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./main-module.mts";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const defaultBuildOutput = join(repositoryRoot, "apps/web/dist");
const sourceFileExtensions = new Set([".cjs", ".html", ".js", ".mjs"]);
const forbiddenEntryPathPatterns = [
  /(?:^|\/)server(?:\/|[._-])/u,
  /(?:^|\/)(?:entry-server|server-entry|ssr)(?:[./_-]|$)/u,
];
// Constructing a server is the anchor. A bare `.listen(` is not: an LSP message reader
// registers its observers that way, and one ships inside the browser-only mermaid bundle.
const serverConstructionPattern = /\b(?:createServer|createSecureServer)\s*\(/u;
const serverListenerPattern = /\.\s*listen\s*\(/u;
// Both tracked work samples use this placeholder Linear workspace, so it marks either one in a chunk.
const trackedWorkSampleMarker = "cairn-tracked-work-sample";

function listOutputFiles(directoryPath: string): string[] {
  return readdirSync(directoryPath, { withFileTypes: true }).flatMap(
    (directoryEntry) => {
      const entryPath = join(directoryPath, directoryEntry.name);
      if (directoryEntry.isDirectory()) {
        return listOutputFiles(entryPath);
      }
      if (directoryEntry.isFile()) {
        return [entryPath];
      }
      return [];
    },
  );
}

function buildOutputProblems(buildOutputPath: string): string[] {
  if (!existsSync(buildOutputPath)) {
    return [`build output directory is missing: ${buildOutputPath}`];
  }
  if (!statSync(buildOutputPath).isDirectory()) {
    return [`build output path is not a directory: ${buildOutputPath}`];
  }

  const outputFiles = listOutputFiles(buildOutputPath);
  if (outputFiles.length === 0) {
    return [`build output directory is empty: ${buildOutputPath}`];
  }

  const problems: string[] = [];
  for (const outputFile of outputFiles) {
    const relativeOutputPath = relative(buildOutputPath, outputFile).split("\\").join("/");
    if (forbiddenEntryPathPatterns.some((pattern) => pattern.test(relativeOutputPath))) {
      problems.push(`server entry path found: ${relativeOutputPath}`);
      continue;
    }

    const fileExtension = relativeOutputPath.slice(relativeOutputPath.lastIndexOf("."));
    if (!sourceFileExtensions.has(fileExtension)) {
      continue;
    }

    let outputContent: string;
    try {
      outputContent = readFileSync(outputFile, "utf8");
    } catch (error) {
      problems.push(
        `could not inspect build output ${relativeOutputPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }

    if (outputContent.includes(trackedWorkSampleMarker)) {
      problems.push(`tracked work sample data found: ${relativeOutputPath}`);
    }
    if (serverConstructionPattern.test(outputContent)) {
      problems.push(
        serverListenerPattern.test(outputContent)
          ? `server listener artifact found: ${relativeOutputPath}`
          : `server construction found: ${relativeOutputPath}`,
      );
    }
  }

  return problems;
}

// Only the Chat View package uses this class, so the built styles include it only if Tailwind scanned the package.
export function assertPackageStylesBuilt(buildOutputPath = defaultBuildOutput): void {
  const built = listOutputFiles(buildOutputPath).filter((file) => file.endsWith(".css"));
  if (!built.some((file) => readFileSync(file, "utf8").includes(".\\!border-transparent"))) {
    throw new Error("built styles lack the Chat View package's classes: check the @source line in apps/web/src/styles.css");
  }
}

export function assertWebStaticBuild(buildOutputPath = defaultBuildOutput): void {
  const problems = buildOutputProblems(buildOutputPath);
  if (problems.length > 0) {
    throw new Error(`static-only web build assertion failed:\n  - ${problems.join("\n  - ")}`);
  }

  process.stdout.write(
    `static-only web build assertion passed: files=${listOutputFiles(buildOutputPath).length}\n`,
  );
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try {
    assertWebStaticBuild();
    assertPackageStylesBuilt();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
