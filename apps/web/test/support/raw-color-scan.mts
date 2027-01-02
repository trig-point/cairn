import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { relative, resolve } from "node:path";

const rawColorPattern = /#[0-9a-f]{3,8}\b|rgba?\s*\(|hsla?\s*\(|oklch\s*\(/giu;
const rawTailwindColorPattern = /(?<![a-zA-Z0-9_-])(?:[a-z0-9-]+:)*(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|accent|caret|shadow)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950))(?:\s*\/\s*\d{1,3})?(?![a-zA-Z0-9_-])/giu;

export function findRawColorLiterals(sourceText: string): string[] {
  return [
    ...[...sourceText.matchAll(rawColorPattern)].map(matchResult => matchResult[0]),
    ...[...sourceText.matchAll(rawTailwindColorPattern)].map(matchResult => matchResult[0]),
  ];
}

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const sourceRoot = resolve(repositoryRoot, "apps/web/src");
const inventory = JSON.parse(readFileSync(resolve(repositoryRoot, "scripts/web-boundary-inventory.json"), "utf8")) as { browserSourceRoots: string[] };
export const browserSourceRoots = inventory.browserSourceRoots.map((root) => resolve(repositoryRoot, root));
const tokenStylesheetPaths = new Set([
  resolve(sourceRoot, "styles.css"),
  resolve(sourceRoot, "features/corpus/ui/corpus-desktop.css"),
]);
// topic-color derives a topic's colour at runtime through culori. Its oklch() hits are
// function calls, not literals, and its prose quotes an example hex to explain the input.
const colourDerivationPaths = new Set([
  resolve(sourceRoot, "features/corpus/adapters/topic-color.ts"),
]);
const boundaryFixtureDirectoryName = "__boundary_fixtures__";
function isBoundaryFixturePath(sourcePath: string): boolean {
  const relativePath = relative(sourceRoot, sourcePath);
  return relativePath === boundaryFixtureDirectoryName || relativePath.startsWith(`${boundaryFixtureDirectoryName}/`);
}

export async function collectSourceFiles(directoryPath: string, includeBoundaryFixtures = process.env.CAIRN_INCLUDE_WEB_BOUNDARY_FIXTURES === "1"): Promise<string[]> {
  const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
  const sourceFilePaths: string[] = [];

  for (const directoryEntry of directoryEntries) {
    const entryPath = resolve(directoryPath, directoryEntry.name);
    if (directoryEntry.isDirectory()) {
      if (!includeBoundaryFixtures && isBoundaryFixturePath(entryPath)) {
        continue;
      }
      sourceFilePaths.push(...await collectSourceFiles(entryPath, includeBoundaryFixtures));
      continue;
    }

    if (
      directoryEntry.isFile()
      && !tokenStylesheetPaths.has(entryPath)
      && !colourDerivationPaths.has(entryPath)
    ) {
      sourceFilePaths.push(entryPath);
    }
  }

  return sourceFilePaths;
}
