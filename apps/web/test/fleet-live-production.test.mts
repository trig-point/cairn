import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

const appRoot = resolve(import.meta.dirname, "..");
const productionEntryPath = resolve(appRoot, "src/main.tsx");
const fixtureSourcePath = resolve(appRoot, "src/shared/fleet/fixtureSource.ts");
const sourceExtensions = [".ts", ".tsx", ".mts", ".js", ".jsx"] as const;

function importSpecifiers(sourceText: string): string[] {
  const importPattern = /\b(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/gu;
  const dynamicImportPattern = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu;
  const staticSpecifiers = Array.from(sourceText.matchAll(importPattern), (importMatch) => importMatch[1]);
  const dynamicSpecifiers = Array.from(sourceText.matchAll(dynamicImportPattern), (importMatch) => importMatch[1]);
  return [...staticSpecifiers, ...dynamicSpecifiers]
    .filter((specifier): specifier is string => specifier !== undefined);
}

async function existingSourcePath(candidatePath: string): Promise<string | undefined> {
  try {
    const candidateStats = await stat(candidatePath);
    return candidateStats.isFile() ? candidatePath : undefined;
  } catch {
    return undefined;
  }
}

async function resolveLocalImport(
  importerPath: string,
  specifier: string,
): Promise<string | undefined> {
  if (!specifier.startsWith(".")) {
    return undefined;
  }
  // Resolve future path aliases here.
  const importPath = resolve(dirname(importerPath), specifier);
  const extension = extname(importPath);
  const extensionlessPath = extension === ".js" || extension === ".jsx"
    ? importPath.slice(0, -extension.length)
    : importPath;
  const candidates = [
    importPath,
    ...sourceExtensions.map((sourceExtension) => `${extensionlessPath}${sourceExtension}`),
    ...sourceExtensions.map((sourceExtension) => (
      join(extensionlessPath, `index${sourceExtension}`)
    )),
  ];
  for (const candidatePath of candidates) {
    const resolvedPath = await existingSourcePath(candidatePath);
    if (resolvedPath !== undefined) {
      return resolvedPath;
    }
  }
  return undefined;
}

async function collectStaticImportGraph(entryPath: string): Promise<Set<string>> {
  const visitedPaths = new Set<string>();
  const pendingPaths = [entryPath];
  while (pendingPaths.length > 0) {
    const currentPath = pendingPaths.pop();
    if (currentPath === undefined || visitedPaths.has(currentPath)) {
      continue;
    }
    visitedPaths.add(currentPath);
    const sourceText = await readFile(currentPath, "utf8");
    for (const specifier of importSpecifiers(sourceText)) {
      const importedPath = await resolveLocalImport(currentPath, specifier);
      if (importedPath !== undefined && !visitedPaths.has(importedPath)) {
        pendingPaths.push(importedPath);
      }
    }
  }
  return visitedPaths;
}

async function assertFixtureNotReachable(
  entryPath: string,
  forbiddenPath: string,
): Promise<void> {
  const productionGraph = await collectStaticImportGraph(entryPath);
  if (productionGraph.has(forbiddenPath)) {
    throw new Error(`fixture source reached production entry: ${forbiddenPath}`);
  }
}

void test("the production entry graph does not reach the fixture source", async () => {
  await assertFixtureNotReachable(productionEntryPath, fixtureSourcePath);
});

void test("the production fixture fence fails on a scratch App.tsx import", async () => {
  const scratchRoot = await mkdtemp(join(tmpdir(), "cairn-web-live-production-"));
  const scratchEntryPath = join(scratchRoot, "main.tsx");
  const scratchAppDirectory = join(scratchRoot, "app");
  const scratchAppIndexPath = join(scratchAppDirectory, "index.ts");
  const scratchAppPath = join(scratchAppDirectory, "App.tsx");
  const scratchFixturePath = join(scratchRoot, "fixtureSource.ts");
  try {
    await mkdir(scratchAppDirectory, { recursive: true });
    await writeFile(
      scratchEntryPath,
      'import "./app";\nexport const scratchEntry = true;\n',
      "utf8",
    );
    await writeFile(
      scratchAppIndexPath,
      'import "./App.js";\nexport const scratchApp = true;\n',
      "utf8",
    );
    await writeFile(
      scratchAppPath,
      'import "../fixtureSource.js";\nexport const scratchAppComponent = true;\n',
      "utf8",
    );
    await writeFile(
      scratchFixturePath,
      "export const scratchFixture = true;\n",
      "utf8",
    );
    await assert.rejects(
      () => assertFixtureNotReachable(scratchEntryPath, scratchFixturePath),
      /fixture source reached production entry/u,
    );
  } finally {
    await rm(scratchRoot, { force: true, recursive: true });
  }
});
