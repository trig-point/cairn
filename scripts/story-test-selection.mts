#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { isMainModule } from "./main-module.mts";

/**
 * Chooses which apps/web story tests a change needs from Storybook's own module graph: the
 * preview-stats.json that `storybook build --stats-json` writes, as Chromatic's TurboSnap does.
 *
 * Story tests are the web test files that visit a story. The `package` plan is every other web
 * test; the `story` plan is the story tests a change selects. A changed JS or TS module selects
 * the stories whose module set holds it, and a story test runs when it visits a selected story.
 * Anything else the build reads (stylesheets, assets, config, package files) runs every story
 * test, and so does a stats file that is missing or incomplete.
 */

const WEB_ROOT = "apps/web";
const { browserSourceRoots } = JSON.parse(readFileSync(new URL("./web-boundary-inventory.json", import.meta.url), "utf8")) as { browserSourceRoots: string[] };
const webPrefix = `${WEB_ROOT}/`;
const storyFilePattern = /\.stories\.[jt]sx?$/u;
const previewFilePattern = /^apps\/web\/\.storybook\/preview\.[jt]sx?$/u;

/** Repository files that decide how story tests are chosen or run. */
const GLOBAL_STORY_INPUTS: readonly string[] = [".github/workflows/ci.yml", "scripts/story-test-selection.mts"];

/** Files the build reads outside its module graph, matched by name anywhere in the repository. */
const BUILD_INPUT_NAMES =
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|tsconfig(?:\..+)?\.json|(?:postcss|tailwind|vite|babel)\.config\.[cm]?[jt]s|vite\.shared\.[cm]?[jt]s|\.postcssrc(?:\..+)?|\.babelrc(?:\..+)?|\.browserslistrc|browserslist)$/u;

const moduleExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export type StoryTestPlan = {
  readonly suite: "package" | "story";
  /** Web test files to run, relative to apps/web. */
  readonly testFiles: readonly string[];
  /** Story files the Storybook build must hold, relative to apps/web; null means every story. */
  readonly storybookStoryFiles: readonly string[] | null;
  /** Human-readable account of the choice, one line each. */
  readonly lines: readonly string[];
};

export type WebTestInventory = {
  /** Story files relative to the repository root. */
  readonly storyFiles: readonly string[];
  /** Web test files (test/*.test.mts) relative to the repository root. */
  readonly testFiles: readonly string[];
  /** Story-backed test file (repository-relative) to the story files whose stories it visits. */
  readonly storyBackedTests: ReadonlyMap<string, readonly string[]>;
  /** Workspace package folders the web app depends on, such as `packages/contract/`. */
  readonly webPackageFolders: readonly string[];
};

/** Storybook's module graph: each story file's module set and the preview's, as comparison keys. */
export type StorybookModules = {
  readonly storyModules: ReadonlyMap<string, ReadonlySet<string>>;
  readonly previewModules: ReadonlySet<string>;
};

export type StatsReading =
  | { readonly ok: true; readonly modules: StorybookModules }
  | { readonly ok: false; readonly reason: string };

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function parseSource(absolutePath: string): ts.SourceFile {
  return ts.createSourceFile(absolutePath, readFileSync(absolutePath, "utf8"), ts.ScriptTarget.Latest, true, scriptKindFor(absolutePath));
}

function toRepositoryPath(repositoryRoot: string, absolutePath: string): string | undefined {
  const relativePath = relative(repositoryRoot, absolutePath);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) return undefined;
  return relativePath.split(sep).join("/");
}

/** Storybook's id sanitizer (storybook/internal/csf `sanitize`), so story ids can be derived from titles. */
export function sanitizeStoryIdPart(text: string): string {
  return text
    .toLowerCase()
    .replace(/[ \u2019\u2013\u2014\u2015\u2032\u00bf'`~!@#$%^&*()_|+\-=?;:'",.<>{}[\]\\/]/giu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+/u, "")
    .replace(/-+$/u, "");
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  if (ts.isSatisfiesExpression(expression) || ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression)) {
    return unwrapExpression(expression.expression);
  }
  return expression;
}

function namedObjectLiterals(sourceFile: ts.SourceFile): Map<string, ts.ObjectLiteralExpression> {
  const objectLiterals = new Map<string, ts.ObjectLiteralExpression>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer === undefined ? undefined : unwrapExpression(declaration.initializer);
      if (ts.isIdentifier(declaration.name) && initializer !== undefined && ts.isObjectLiteralExpression(initializer)) {
        objectLiterals.set(declaration.name.text, initializer);
      }
    }
  }
  return objectLiterals;
}

/** The object literal a CSF file default-exports, directly or through a named constant. */
function defaultExportedObject(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  const exportAssignment = sourceFile.statements.find(
    (statement): statement is ts.ExportAssignment => ts.isExportAssignment(statement) && !statement.isExportEquals,
  );
  if (exportAssignment === undefined) return undefined;
  const defaultExport = unwrapExpression(exportAssignment.expression);
  const metaObject = ts.isIdentifier(defaultExport)
    ? namedObjectLiterals(sourceFile).get(defaultExport.text)
    : defaultExport;
  return metaObject !== undefined && ts.isObjectLiteralExpression(metaObject) ? metaObject : undefined;
}

/** Reads the `title` of a CSF file's default export from its syntax tree. */
export function storyTitle(sourceFile: ts.SourceFile): string | undefined {
  const metaObject = defaultExportedObject(sourceFile);
  if (metaObject === undefined) return undefined;
  for (const property of metaObject.properties) {
    if (
      ts.isPropertyAssignment(property)
      && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
      && property.name.text === "title"
      && ts.isStringLiteralLike(property.initializer)
    ) {
      return property.initializer.text;
    }
  }
  return undefined;
}

/** Every string a file spells out: literals and the fixed parts of template literals. */
function stringTexts(sourceFile: ts.SourceFile): string[] {
  const texts: string[] = [];
  function visit(syntaxNode: ts.Node): void {
    if (
      ts.isStringLiteral(syntaxNode)
      || ts.isNoSubstitutionTemplateLiteral(syntaxNode)
      || ts.isTemplateHead(syntaxNode)
      || ts.isTemplateMiddle(syntaxNode)
      || ts.isTemplateTail(syntaxNode)
    ) {
      texts.push(syntaxNode.text);
    }
    ts.forEachChild(syntaxNode, visit);
  }
  visit(sourceFile);
  return texts;
}

function listFiles(directory: string, accept: (fileName: string) => boolean, recursive: boolean): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory() && recursive) found.push(...listFiles(entryPath, accept, recursive));
    else if (entry.isFile() && accept(entry.name)) found.push(entryPath);
  }
  return found;
}

type WorkspaceManifest = { readonly folder: string; readonly dependencyNames: readonly string[] };

function readWorkspaceManifests(repositoryRoot: string): Map<string, WorkspaceManifest> {
  const manifests = new Map<string, WorkspaceManifest>();
  for (const workspaceFolder of ["apps", "packages"]) {
    const folderPath = resolve(repositoryRoot, workspaceFolder);
    if (!existsSync(folderPath)) continue;
    for (const entry of readdirSync(folderPath, { withFileTypes: true })) {
      const manifestPath = join(folderPath, entry.name, "package.json");
      if (!entry.isDirectory() || !existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string } & Record<string, unknown>;
      if (manifest.name === undefined) continue;
      const dependencyNames = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
        .flatMap((field) => Object.keys((manifest[field] ?? {}) as Record<string, string>));
      manifests.set(manifest.name, { folder: `${workspaceFolder}/${entry.name}/`, dependencyNames });
    }
  }
  return manifests;
}

/** Workspace package folders the web app depends on, directly or through other workspace packages. */
function webPackageFolders(repositoryRoot: string): string[] {
  const manifests = readWorkspaceManifests(repositoryRoot);
  const webManifest = [...manifests.values()].find((manifest) => manifest.folder === webPrefix);
  const folders = new Set<string>();
  const queue = [...(webManifest?.dependencyNames ?? [])];
  for (let dependencyName = queue.shift(); dependencyName !== undefined; dependencyName = queue.shift()) {
    const manifest = manifests.get(dependencyName);
    if (manifest === undefined || folders.has(manifest.folder)) continue;
    folders.add(manifest.folder);
    queue.push(...manifest.dependencyNames);
  }
  return [...folders].sort();
}

/**
 * Finds the story files and web test files, which test files visit which stories (a test file is
 * story-backed when a string it spells out names a story id, `<sanitized title>--`), and the
 * workspace packages the web app depends on.
 */
export function readWebTestInventory(repositoryRoot: string): WebTestInventory {
  const webRoot = resolve(repositoryRoot, WEB_ROOT);
  const toPath = (absolutePath: string): string => toRepositoryPath(repositoryRoot, absolutePath) ?? absolutePath;
  const storyFiles = browserSourceRoots
    .flatMap((root) => listFiles(resolve(repositoryRoot, root), (fileName) => storyFilePattern.test(fileName), true))
    .map(toPath)
    .sort();
  const testFiles = listFiles(resolve(webRoot, "test"), (fileName) => fileName.endsWith(".test.mts"), false)
    .map(toPath)
    .sort();
  const storyIdPrefixes = storyFiles.map((storyFile) => {
    const title = storyTitle(parseSource(resolve(repositoryRoot, storyFile)));
    if (title === undefined) throw new Error(`${storyFile} has no literal title in its default export`);
    return { storyFile, idPrefix: `${sanitizeStoryIdPart(title)}--` };
  });
  const storyBackedTests = new Map<string, readonly string[]>();
  for (const testFile of testFiles) {
    const texts = stringTexts(parseSource(resolve(repositoryRoot, testFile)));
    const visitedStoryFiles = storyIdPrefixes
      .filter(({ idPrefix }) => texts.some((text) => text.includes(idPrefix)))
      .map(({ storyFile }) => storyFile);
    if (visitedStoryFiles.length > 0) storyBackedTests.set(testFile, visitedStoryFiles);
  }
  return { storyFiles, testFiles, storyBackedTests, webPackageFolders: webPackageFolders(repositoryRoot) };
}

/** The comparison key for a repository path: a workspace package's files share its folder, in lowercase. */
export function moduleKey(repositoryPath: string): string {
  const [workspaceFolder, packageFolder] = repositoryPath.split("/");
  const isOtherPackage = (workspaceFolder === "packages" || workspaceFolder === "apps")
    && packageFolder !== undefined
    && !repositoryPath.startsWith(webPrefix);
  return (isOtherPackage ? `${workspaceFolder}/${packageFolder}/` : repositoryPath).toLowerCase();
}

/**
 * A stats module id as a repository path. Ids are relative to apps/web or absolute, may carry a
 * query (`?raw`, `?url`) and may be virtual; virtual and installed modules have no path.
 */
export function statsModulePath(repositoryRoot: string, moduleId: string): string | undefined {
  const idWithoutQuery = (moduleId.split("?")[0] ?? moduleId).replace(/^\/@fs\//u, "/");
  if (idWithoutQuery.startsWith("\0") || idWithoutQuery.includes("virtual:")) return undefined;
  let absolutePath: string | undefined;
  if (idWithoutQuery.startsWith(".")) absolutePath = resolve(repositoryRoot, WEB_ROOT, idWithoutQuery);
  else if (isAbsolute(idWithoutQuery)) absolutePath = idWithoutQuery;
  const repositoryPath = absolutePath === undefined ? undefined : toRepositoryPath(repositoryRoot, absolutePath);
  return repositoryPath === undefined || repositoryPath.split("/").includes("node_modules") ? undefined : repositoryPath;
}

type StatsGraph = { readonly moduleIds: readonly string[]; readonly importedBy: ReadonlyMap<string, readonly string[]> };

/** Reads the module list and the import graph, or returns the first reason the stats cannot be trusted. */
function readStatsGraph(statsPath: string): StatsGraph | string {
  if (!existsSync(statsPath)) return `${statsPath} does not exist`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statsPath, "utf8"));
  } catch (error: unknown) {
    return `${statsPath} is not JSON (${error instanceof Error ? error.message : String(error)})`;
  }
  const modules = (parsed as { modules?: unknown } | null)?.modules;
  if (!Array.isArray(modules) || modules.length === 0) return `${statsPath} lists no modules`;
  const moduleIds: string[] = [];
  const importedBy = new Map<string, string[]>();
  for (const statsModule of modules as unknown[]) {
    const { id, reasons } = (statsModule ?? {}) as { id?: unknown; reasons?: unknown };
    if (typeof id !== "string") return `${statsPath} has a module without an id`;
    if (!Array.isArray(reasons)) return `module ${id} has no dependency metadata (reasons)`;
    for (const reason of reasons as unknown[]) {
      const importer = (reason as { moduleName?: unknown } | null)?.moduleName;
      if (typeof importer !== "string") return `module ${id} has a reason without a moduleName`;
      importedBy.set(importer, [...(importedBy.get(importer) ?? []), id]);
    }
    moduleIds.push(id);
  }
  return { moduleIds, importedBy };
}

function moduleClosure(repositoryRoot: string, graph: StatsGraph, entryId: string): Set<string> {
  const reached = new Set([entryId]);
  const queue = [entryId];
  for (let moduleId = queue.shift(); moduleId !== undefined; moduleId = queue.shift()) {
    for (const importedId of graph.importedBy.get(moduleId) ?? []) {
      if (reached.has(importedId)) continue;
      reached.add(importedId);
      queue.push(importedId);
    }
  }
  return new Set([...reached].flatMap((moduleId) => {
    const repositoryPath = statsModulePath(repositoryRoot, moduleId);
    return repositoryPath === undefined ? [] : [moduleKey(repositoryPath)];
  }));
}

/**
 * Reads each story file's module set and the preview's from preview-stats.json. The stats count
 * only when they are complete: every module carries its dependency metadata, every current story
 * file has a module set, the stats hold no other story, and the preview is there.
 */
export function readStorybookModules(statsPath: string, repositoryRoot: string, storyFiles: readonly string[]): StatsReading {
  const graph = readStatsGraph(statsPath);
  if (typeof graph === "string") return { ok: false, reason: graph };
  const storyModules = new Map<string, Set<string>>();
  const storyFileByKey = new Map(storyFiles.map((storyFile) => [storyFile.toLowerCase(), storyFile]));
  // Storybook lists the preview only as the importer of what it loads, so look among importers too.
  const previewIds = [...new Set([...graph.moduleIds, ...graph.importedBy.keys()])]
    .filter((moduleId) => previewFilePattern.test(statsModulePath(repositoryRoot, moduleId) ?? ""));
  if (previewIds.length === 0) return { ok: false, reason: "the stats hold no .storybook/preview module" };
  const previewModules = new Set(previewIds.flatMap((moduleId) => [...moduleClosure(repositoryRoot, graph, moduleId)]));
  for (const moduleId of graph.moduleIds) {
    const repositoryPath = statsModulePath(repositoryRoot, moduleId);
    if (repositoryPath !== undefined && storyFilePattern.test(repositoryPath)) {
      const storyFile = storyFileByKey.get(repositoryPath.toLowerCase());
      if (storyFile === undefined) return { ok: false, reason: `the stats hold ${repositoryPath}, which is not a current story file` };
      storyModules.set(storyFile, new Set([...(storyModules.get(storyFile) ?? []), ...moduleClosure(repositoryRoot, graph, moduleId)]));
    }
  }
  const missingStory = storyFiles.find((storyFile) => !storyModules.has(storyFile));
  if (missingStory !== undefined) return { ok: false, reason: `the stats hold no module set for ${missingStory}` };
  return { ok: true, modules: { storyModules, previewModules } };
}

function toWebPath(repositoryPath: string): string {
  return posix.relative(WEB_ROOT, repositoryPath);
}

/** The plan for build-test: every web test file that is not a story test. */
export function planPackageSuite(inventory: WebTestInventory): StoryTestPlan {
  const testFiles = inventory.testFiles.filter((testFile) => !inventory.storyBackedTests.has(testFile)).map(toWebPath);
  return {
    suite: "package",
    testFiles,
    storybookStoryFiles: [],
    lines: [
      `Web package tests: ${String(testFiles.length)} of ${String(inventory.testFiles.length)} test files; the ${String(inventory.storyBackedTests.size)} story test files run in the storybook job.`,
    ],
  };
}

function planAllStories(inventory: WebTestInventory, reason: string): StoryTestPlan {
  const testFiles = [...inventory.storyBackedTests.keys()].map(toWebPath).sort();
  return {
    suite: "story",
    testFiles,
    storybookStoryFiles: null,
    lines: [
      `Story tests: all ${String(inventory.storyFiles.length)} story files and ${String(testFiles.length)} story test files. ${reason}`,
    ],
  };
}

function isPackageTestFile(inventory: WebTestInventory, changedFile: string): boolean {
  return inventory.testFiles.includes(changedFile) && !inventory.storyBackedTests.has(changedFile);
}

/** Why one changed file runs every story, or undefined when the module graph can place it. */
function externalReason(inventory: WebTestInventory, changedFile: string): string | undefined {
  if (GLOBAL_STORY_INPUTS.includes(changedFile)) return "it decides how story tests are chosen or run";
  if (BUILD_INPUT_NAMES.test(basename(changedFile).toLowerCase())) return "the build reads it outside the module graph";
  if (changedFile.startsWith(`${webPrefix}.storybook/`)) return "it is Storybook's configuration";
  if (storyFilePattern.test(changedFile) && !inventory.storyFiles.includes(changedFile)) {
    return "it is not a current story file, so the stories it held are unknown";
  }
  if (changedFile.startsWith(`${webPrefix}test/`)) {
    return isPackageTestFile(inventory, changedFile) ? undefined : "it is part of the story test harness";
  }
  const inWebBuild = changedFile.startsWith(webPrefix)
    || inventory.webPackageFolders.some((packageFolder) => changedFile.startsWith(packageFolder));
  if (inWebBuild && !moduleExtensions.has(extname(changedFile).toLowerCase())) {
    return "it is not a JS or TS module, so the module graph cannot show which stories use it";
  }
  return undefined;
}

function selectStories(
  inventory: WebTestInventory,
  modules: StorybookModules,
  changed: readonly string[],
): Map<string, string> {
  const storyReaches = new Map<string, string>();
  for (const storyFile of inventory.storyFiles) {
    const storyModules = modules.storyModules.get(storyFile);
    const changedFile = changed.find((candidate) => storyModules?.has(moduleKey(candidate)) === true);
    if (changedFile !== undefined) storyReaches.set(storyFile, changedFile);
  }
  return storyReaches;
}

/**
 * The plan for the storybook job. With no changed-file list, every story test runs. Otherwise, a
 * changed file outside the module graph runs every story test; a changed module selects the stories
 * whose module set holds it, and a story-visiting test runs when it visits a selected story.
 */
export function planStorySuite(
  inventory: WebTestInventory,
  changedFiles: readonly string[] | undefined,
  stats: StatsReading,
): StoryTestPlan {
  if (changedFiles === undefined) return planAllStories(inventory, "No pull request base; every story test runs.");
  const changed = [...new Set(changedFiles)].sort();
  for (const changedFile of changed) {
    const reason = externalReason(inventory, changedFile);
    if (reason !== undefined) return planAllStories(inventory, `${changedFile} changed, and ${reason}.`);
  }
  if (!stats.ok) return planAllStories(inventory, `Storybook's module graph cannot be trusted: ${stats.reason}.`);
  const previewChange = changed.find((changedFile) => stats.modules.previewModules.has(moduleKey(changedFile)));
  if (previewChange !== undefined) {
    return planAllStories(inventory, `${previewChange} changed, and .storybook/preview loads it, so every story renders it.`);
  }
  const storyReaches = selectStories(inventory, stats.modules, changed);
  const testReasons = new Map<string, string>();
  const storybookStoryFiles = new Set<string>();
  for (const [testFile, visitedStoryFiles] of inventory.storyBackedTests) {
    const selectedVisit = visitedStoryFiles.find((storyFile) => storyReaches.has(storyFile));
    const changedFile = selectedVisit === undefined ? undefined : storyReaches.get(selectedVisit);
    if (selectedVisit === undefined || changedFile === undefined) continue;
    testReasons.set(testFile, `visits ${toWebPath(selectedVisit)}, whose Storybook module set holds ${toWebPath(changedFile)}`);
    for (const storyFile of visitedStoryFiles) storybookStoryFiles.add(storyFile);
  }
  if (testReasons.size === 0) {
    return {
      suite: "story",
      testFiles: [],
      storybookStoryFiles: [],
      lines: [`Story tests: none. No story a story test visits has any of the ${String(changed.length)} changed files in its Storybook module set.`],
    };
  }
  const lines = [`Story tests: ${String(testReasons.size)} of ${String(inventory.storyBackedTests.size)} story-visiting test files run.`];
  for (const [testFile, reason] of [...testReasons].sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`  run ${toWebPath(testFile)}: ${reason}`);
  }
  // The touch-target sweep scans every story the build holds, so the build keeps every reached story.
  for (const storyFile of storyReaches.keys()) storybookStoryFiles.add(storyFile);
  return {
    suite: "story",
    testFiles: [...testReasons.keys()].map(toWebPath).sort(),
    storybookStoryFiles: [...storybookStoryFiles].map(toWebPath).sort(),
    lines,
  };
}

function changedFilesSince(repositoryRoot: string, baseRevision: string): string[] {
  const output = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", `${baseRevision}...HEAD`],
    { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, windowsHide: true },
  );
  return output.split("\0").filter((filePath) => filePath.length > 0);
}

function readOption(argumentsList: readonly string[], name: string): string | undefined {
  const optionIndex = argumentsList.indexOf(name);
  return optionIndex === -1 ? undefined : argumentsList[optionIndex + 1];
}

function planAgainstBase(
  repositoryRoot: string,
  inventory: WebTestInventory,
  baseRevision: string,
  statsPath: string | undefined,
): StoryTestPlan {
  let changedFiles: string[];
  try {
    changedFiles = changedFilesSince(repositoryRoot, baseRevision);
  } catch (error: unknown) {
    const diffFailure = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return planAllStories(inventory, `The diff against ${baseRevision} failed (${diffFailure ?? "unknown error"}); every story test runs.`);
  }
  const stats: StatsReading = statsPath === undefined
    ? { ok: false, reason: "no --stats file was given" }
    : readStorybookModules(statsPath, repositoryRoot, inventory.storyFiles);
  return planStorySuite(inventory, changedFiles, stats);
}

function publishPlan(plan: StoryTestPlan, outputPath: string): void {
  writeFileSync(outputPath, `${JSON.stringify(plan, null, 2)}\n`);
  for (const line of plan.lines) process.stdout.write(`${line}\n`);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath !== undefined && summaryPath.length > 0) {
    appendFileSync(summaryPath, `${plan.lines.join("\n")}\n`);
  }
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile !== undefined && outputFile.length > 0) {
    appendFileSync(outputFile, `run=${plan.testFiles.length > 0 ? "true" : "false"}\n`);
  }
}

function main(argumentsList: readonly string[]): void {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const suite = readOption(argumentsList, "--suite");
  const outputPath = readOption(argumentsList, "--out");
  const baseRevision = readOption(argumentsList, "--base");
  if ((suite !== "package" && suite !== "story") || outputPath === undefined) {
    throw new Error(
      "usage: story-test-selection.mts --suite package|story --out <plan.json> [--base <revision> --stats <preview-stats.json>]",
    );
  }
  const inventory = readWebTestInventory(repositoryRoot);
  let plan: StoryTestPlan;
  if (suite === "package") {
    plan = planPackageSuite(inventory);
  } else if (baseRevision === undefined || baseRevision.length === 0) {
    plan = planStorySuite(inventory, undefined, { ok: false, reason: "not read" });
  } else {
    plan = planAgainstBase(repositoryRoot, inventory, baseRevision, readOption(argumentsList, "--stats"));
  }
  publishPlan(plan, outputPath);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2));
}
