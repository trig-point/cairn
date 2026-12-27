import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import * as ts from "typescript";

import { WEB_TEST_PROGRESS_FILE } from "./web-test-progress.mts";

import { planPackageSuite, readWebTestInventory } from "../../../../scripts/story-test-selection.mts";

/** Names a plan file written by `scripts/story-test-selection.mts`. */
export const WEB_TEST_PLAN_ENV = "CAIRN_WEB_TEST_PLAN";
/** Turbo passes RUNNER_TEMP but not custom variables, so build-test leaves its plan here. */
export const RUNNER_TEMP_PLAN_FILE = "cairn-web-test-plan.json";
/** The story files the Storybook build holds, as a JSON array; `.storybook/main.ts` reads it. */
export const STORYBOOK_STORY_FILES_ENV = "CAIRN_STORYBOOK_STORY_FILES";
/** Runs one part of the plan, as `<shard>/<count>` (for example `1/2`). */
export const WEB_TEST_SHARD_ENV = "CAIRN_WEB_TEST_SHARD";
/** The progress file's text when the plan holds no test file, so CI can tell it from a run that never started. */
export const EMPTY_PLAN_PROGRESS = "No web test files are planned for this run.";

export type WebTestPlan = {
  readonly source: string;
  readonly suite: "package" | "story";
  readonly testFiles: readonly string[];
  readonly storybookStoryFiles: readonly string[] | null;
  readonly lines: readonly string[];
};

function readStringList(value: unknown, field: string, source: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`Web test plan ${source} has no string list in ${field}`);
  }
  return value as string[];
}

function readNullableStringList(value: unknown, field: string, source: string): string[] | null {
  return value === null ? null : readStringList(value, field, source);
}

/**
 * Returns the plan named by CAIRN_WEB_TEST_PLAN, else the one build-test leaves in RUNNER_TEMP,
 * else undefined (run every web test). A named plan that is missing or malformed throws.
 * With CAIRN_WEB_TEST_SHARD set, returns that shard's part of the plan, and throws when there is no plan.
 */
export function readWebTestPlan(environment: NodeJS.ProcessEnv, webRoot = resolve(import.meta.dirname, "../..")): WebTestPlan | undefined {
  const namedPlan = environment[WEB_TEST_PLAN_ENV];
  const runnerTemp = environment.RUNNER_TEMP;
  const shardSetting = environment[WEB_TEST_SHARD_ENV] === "" ? undefined : environment[WEB_TEST_SHARD_ENV];
  let source: string;
  if (namedPlan !== undefined && namedPlan.length > 0) {
    source = namedPlan;
  } else if (runnerTemp !== undefined && runnerTemp.length > 0 && existsSync(join(runnerTemp, RUNNER_TEMP_PLAN_FILE))) {
    source = join(runnerTemp, RUNNER_TEMP_PLAN_FILE);
  } else if (shardSetting !== undefined) {
    throw new Error(`${WEB_TEST_SHARD_ENV} is set but no web test plan was found`);
  } else {
    return undefined;
  }
  const parsed: unknown = JSON.parse(readFileSync(source, "utf8")) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Web test plan ${source} is not an object`);
  }
  const fields = parsed as Record<string, unknown>;
  if (fields.suite !== "package" && fields.suite !== "story") {
    throw new Error(`Web test plan ${source} has an unknown suite`);
  }
  const plan: WebTestPlan = {
    source,
    suite: fields.suite,
    testFiles: readStringList(fields.testFiles, "testFiles", source),
    storybookStoryFiles: readNullableStringList(fields.storybookStoryFiles, "storybookStoryFiles", source),
    lines: readStringList(fields.lines, "lines", source),
  };
  return shardSetting === undefined ? plan : shardWebTestPlan(plan, parseWebTestShard(shardSetting), isBrowserTestFile(webRoot), testFileWeight(webRoot));
}

/**
 * Whether the run needs a Storybook build: a plan that holds story files, a run of every test, or
 * explicit test files (relative to apps/web) where at least one is not a package test.
 */
export function needsStorybookBuild(webRoot: string, requestedTestFiles: readonly string[], plan: WebTestPlan | undefined): boolean {
  if (plan !== undefined) return plan.storybookStoryFiles?.length !== 0;
  if (requestedTestFiles.length === 0) return true;
  const packageTests = new Set(planPackageSuite(readWebTestInventory(resolve(webRoot, "../.."))).testFiles);
  return requestedTestFiles.some((file) => !packageTests.has(relative(webRoot, resolve(webRoot, file)).replaceAll("\\", "/")));
}

export type WebTestShard = { readonly shard: number; readonly count: number };

/** Reads `<shard>/<count>`, where both are whole numbers and 1 <= shard <= count. */
export function parseWebTestShard(setting: string): WebTestShard {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(setting);
  const shard = Number(match?.[1]), count = Number(match?.[2]);
  if (match === null || shard > count) throw new Error(`${WEB_TEST_SHARD_ENV} must look like 1/2, not ${JSON.stringify(setting)}`);
  return { shard, count };
}

/** One plus the number of times a test file says `await`, so that a file without any still weighs something. */
function testFileWeight(webRoot: string): (testFile: string) => number {
  return (testFile) => 1 + (readFileSync(resolve(webRoot, testFile), "utf8").match(/\bawait\b/gu)?.length ?? 0);
}

// One browser file per shard in each group, heaviest to the lightest shard; a short last group goes to the first.
// The weight stands in for run time. Lines did not: shards with equal lines took 233 and 676 file seconds.
function dealBrowserFiles(browserFiles: readonly string[], weightOf: (testFile: string) => number, count: number): Map<string, number> {
  const heaviestFirst = browserFiles
    .map((testFile) => ({ testFile, weight: weightOf(testFile) }))
    .toSorted((left, right) => right.weight - left.weight || (left.testFile < right.testFile ? -1 : 1));
  const loads = Array.from({ length: count }, () => 0);
  const dealt = new Map<string, number>();
  for (let start = 0; start < heaviestFirst.length; start += count) {
    const group = heaviestFirst.slice(start, start + count);
    const lightestFirst = loads.slice(0, group.length).map((load, shardIndex) => ({ load, shardIndex }))
      .toSorted((left, right) => left.load - right.load || left.shardIndex - right.shardIndex);
    for (const [position, { testFile, weight }] of group.entries()) {
      const { shardIndex } = lightestFirst[position]!;
      dealt.set(testFile, shardIndex);
      loads[shardIndex]! += weight;
    }
  }
  return dealt;
}

/**
 * Splits test files into `count` shards with no timing data: browser test files are dealt by weight
 * first, then the rest continue the deal round-robin, so shard sizes and browser-file counts each
 * differ by at most one. Each shard keeps the files in plan order.
 */
export function splitWebTestFiles(testFiles: readonly string[], isBrowserFile: (testFile: string) => boolean, weightOf: (testFile: string) => number, count: number): string[][] {
  const browserFiles = testFiles.filter(isBrowserFile);
  const dealt = dealBrowserFiles(browserFiles, weightOf, count);
  for (const [position, testFile] of testFiles.filter((testFile) => !isBrowserFile(testFile)).entries()) {
    dealt.set(testFile, (browserFiles.length + position) % count);
  }
  return Array.from({ length: count }, (_, shardIndex) => testFiles.filter((testFile) => dealt.get(testFile) === shardIndex));
}

/** One shard of a plan. Story selections stay whole, so every shard's Storybook build sees every planned story. */
export function shardWebTestPlan(plan: WebTestPlan, { shard, count }: WebTestShard, isBrowserFile: (testFile: string) => boolean, weightOf: (testFile: string) => number): WebTestPlan {
  const testFiles = splitWebTestFiles(plan.testFiles, isBrowserFile, weightOf, count)[shard - 1]!;
  const browserFiles = testFiles.filter(isBrowserFile).length;
  const plannedBrowserFiles = plan.testFiles.filter(isBrowserFile).length;
  return {
    ...plan,
    testFiles,
    lines: [
      ...plan.lines,
      `Web test shard ${String(shard)} of ${String(count)}: ${String(testFiles.length)} of ${String(plan.testFiles.length)} test files, ${String(browserFiles)} of ${String(plannedBrowserFiles)} browser test files.`,
    ],
  };
}

// The module names a file loads at run time: a type-only import or re-export is erased and loads nothing.
function runtimeImports(modulePath: string): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly !== true && ts.isStringLiteral(node.moduleSpecifier)) names.push(node.moduleSpecifier.text);
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) names.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) names.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(modulePath, readFileSync(modulePath, "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
  return names;
}

/**
 * A test file (relative to webRoot) is a browser test when it loads Playwright at run time, directly or
 * through modules in the test folder. Imports are read with TypeScript's parser.
 */
export function isBrowserTestFile(webRoot: string): (testFile: string) => boolean {
  const testFolder = resolve(webRoot, "test");
  // Only true results are cached: a false result can depend on a cycle member that was still unfinished.
  const reachesPlaywright = new Set<string>();
  const visit = (modulePath: string, visiting: Set<string>): boolean => {
    if (reachesPlaywright.has(modulePath)) return true;
    if (visiting.has(modulePath)) return false;
    visiting.add(modulePath);
    const imports = runtimeImports(modulePath);
    const reaches = imports.some((name) => name === "playwright" || name === "playwright-core")
      || imports.some((name) => {
        if (!name.startsWith(".")) return false;
        const target = resolve(dirname(modulePath), name);
        return target.startsWith(testFolder) && existsSync(target) && visit(target, visiting);
      });
    if (reaches) reachesPlaywright.add(modulePath);
    return reaches;
  };
  return (testFile) => visit(resolve(webRoot, testFile), new Set());
}

/** Leaves the progress file the CI report step reads, for a plan with no test file to run. */
export function recordEmptyPlan(runnerTemp: string | undefined): void {
  if (runnerTemp !== undefined && runnerTemp.length > 0) writeFileSync(join(runnerTemp, WEB_TEST_PROGRESS_FILE), `${EMPTY_PLAN_PROGRESS}\n`);
}
