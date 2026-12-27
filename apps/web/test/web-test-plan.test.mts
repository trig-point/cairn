import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

import {
  isBrowserTestFile,
  needsStorybookBuild,
  readWebTestPlan,
  recordEmptyPlan,
  splitWebTestFiles,
  WEB_TEST_PLAN_ENV,
  WEB_TEST_SHARD_ENV,
} from "./support/web-test-plan.mts";

const webRoot = resolve(import.meta.dirname, "..");

void test("explicit test files build Storybook only when one is a story test", () => {
  const cases: ReadonlyArray<readonly [readonly string[], boolean]> = [
    [["test/web-test-plan.test.mts"], false],
    [["test/web-test-plan.test.mts", "test/spawn-form-copy.test.mts"], true],
    [["./test/touch-targets-stories.test.mts"], true],
  ];
  for (const [requestedTestFiles, expected] of cases) {
    assert.equal(needsStorybookBuild(webRoot, requestedTestFiles, undefined), expected, requestedTestFiles.join(" "));
  }
});

void test("the shards together hold every planned file once, with browser files spread evenly", () => {
  const isBrowserFile = (testFile: string): boolean => testFile.includes("browser");
  const weights = new Map([["test/browser-long-a.test.mts", 900], ["test/browser-long-c.test.mts", 800]]);
  const weightOf = (testFile: string): number => weights.get(testFile) ?? 10;
  // Dealt alternately in plan order, both long files would land in the first shard.
  const longInOneShard = ["test/browser-long-a.test.mts", "test/browser-b.test.mts", "test/browser-long-c.test.mts", "test/browser-d.test.mts"];
  const plans: ReadonlyArray<readonly string[]> = [
    [],
    ["test/browser-a.test.mts"],
    ["test/browser-a.test.mts", "test/browser-b.test.mts", "test/browser-c.test.mts", "test/model-a.test.mts", "test/model-b.test.mts"],
    ["test/model-a.test.mts", "test/model-b.test.mts", "test/browser-a.test.mts", "test/model-c.test.mts"],
    longInOneShard,
  ];
  for (const testFiles of plans) {
    for (const count of [2, 3]) {
      const label = `${testFiles.join(" ")} in ${String(count)}`;
      const shards = splitWebTestFiles(testFiles, isBrowserFile, weightOf, count);
      assert.equal(shards.length, count, label);
      assert.deepEqual(shards.flat().toSorted(), testFiles.toSorted(), label);
      assert.equal(new Set(shards.flat()).size, shards.flat().length, label);
      const sizes = shards.map((shard) => shard.length);
      const browserSizes = shards.map((shard) => shard.filter(isBrowserFile).length);
      assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `${label}: sizes ${sizes.join(",")}`);
      assert.ok(browserSizes[0] === Math.max(...browserSizes) && browserSizes[0] - Math.min(...browserSizes) <= 1, `${label}: browser ${browserSizes.join(",")}`);
      for (const shard of shards) assert.deepEqual(shard, testFiles.filter((testFile) => shard.includes(testFile)), "shard keeps plan order");
    }
  }
  const longPerShard = splitWebTestFiles(longInOneShard, isBrowserFile, weightOf, 2).map((shard) => shard.filter((testFile) => weights.has(testFile)).length);
  assert.deepEqual(longPerShard, [1, 1], "the heavy files are spread over the shards");
  // Dealt by name, or without looking at the shard loads, these pair up as 900 with 400.
  const unequal = new Map([["test/browser-a.test.mts", 900], ["test/browser-b.test.mts", 500], ["test/browser-c.test.mts", 400], ["test/browser-d.test.mts", 100]]);
  assert.deepEqual(
    splitWebTestFiles([...unequal.keys()], isBrowserFile, (testFile) => unequal.get(testFile)!, 2),
    [["test/browser-a.test.mts", "test/browser-d.test.mts"], ["test/browser-b.test.mts", "test/browser-c.test.mts"]],
    "the heaviest of each group goes to the lightest shard",
  );
});

void test("a shard setting picks its part of the plan, and a bad setting or a missing plan is refused", () => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-web-test-shard-"));
  try {
    mkdirSync(join(directory, "test", "support"), { recursive: true });
    writeFileSync(join(directory, "test", "support", "page.mts"), 'import { chromium } from "playwright";\nexport const browser = chromium;\n');
    writeFileSync(join(directory, "test", "page.test.mts"), 'import { browser } from "./support/page.mts";\nvoid browser;\n');
    writeFileSync(join(directory, "test", "model-a.test.mts"), 'import assert from "node:assert/strict";\nvoid assert;\n');
    writeFileSync(join(directory, "test", "model-b.test.mts"), 'import test from "node:test";\nvoid test;\n');
    writeFileSync(join(directory, "test", "support", "page-types.mts"), 'import type { Page } from "playwright";\nexport type { Browser } from "playwright";\nexport const pageLabel = (page: Page | undefined): string => String(page);\n');
    writeFileSync(join(directory, "test", "typed.test.mts"), 'import { pageLabel } from "./support/page-types.mts";\nvoid pageLabel;\n');
    writeFileSync(join(directory, "test", "support", "cycle-a.mts"), 'import { cycleB } from "./cycle-b.mts";\nimport { browser } from "./page.mts";\nexport const cycleA = (): unknown[] => [cycleB, browser];\n');
    writeFileSync(join(directory, "test", "support", "cycle-b.mts"), 'import { cycleA } from "./cycle-a.mts";\nexport const cycleB = (): unknown => cycleA;\n');
    writeFileSync(join(directory, "test", "cycle-a.test.mts"), 'import { cycleA } from "./support/cycle-a.mts";\nvoid cycleA;\n');
    writeFileSync(join(directory, "test", "cycle-b.test.mts"), 'import { cycleB } from "./support/cycle-b.mts";\nvoid cycleB;\n');
    const isBrowserFile = isBrowserTestFile(directory);
    assert.deepEqual([isBrowserFile("test/page.test.mts"), isBrowserFile("test/typed.test.mts")], [true, false], "a type-only Playwright import loads nothing at run time");
    assert.deepEqual([isBrowserFile("test/cycle-a.test.mts"), isBrowserFile("test/cycle-b.test.mts")], [true, true], "a module in an import cycle keeps its path to Playwright");
    const planFile = join(directory, "plan.json");
    writeFileSync(planFile, JSON.stringify({ suite: "package", testFiles: ["test/model-a.test.mts", "test/model-b.test.mts", "test/page.test.mts"], storybookStoryFiles: [], lines: ["Web package tests: 3 files."] }));
    const first = readWebTestPlan({ [WEB_TEST_PLAN_ENV]: planFile, [WEB_TEST_SHARD_ENV]: "1/2" }, directory);
    const second = readWebTestPlan({ [WEB_TEST_PLAN_ENV]: planFile, [WEB_TEST_SHARD_ENV]: "2/2" }, directory);
    assert.deepEqual([first?.testFiles, second?.testFiles], [["test/model-b.test.mts", "test/page.test.mts"], ["test/model-a.test.mts"]]);
    assert.deepEqual(first?.storybookStoryFiles, [], "story selection stays whole");
    assert.equal(first?.lines.at(-1), "Web test shard 1 of 2: 2 of 3 test files, 1 of 1 browser test files.");
    assert.equal(readWebTestPlan({ [WEB_TEST_PLAN_ENV]: planFile }, directory)?.testFiles.length, 3, "no shard setting runs the whole plan");
    // Awaits and lines rank these differently, and the last file has no await at all.
    const browserFiles = ([["a", 9, 30], ["b", 5, 40], ["c", 4, 20], ["d", 0, 10]] as const).map(([name, awaits, padding]) => {
      const testFile = `test/weight-${name}.test.mts`;
      writeFileSync(join(directory, testFile), `import { browser } from "./support/page.mts";\n${"await browser;\n".repeat(awaits)}${"void 0;\n".repeat(padding)}`);
      return testFile;
    });
    writeFileSync(planFile, JSON.stringify({ suite: "package", testFiles: browserFiles, storybookStoryFiles: [], lines: [] }));
    const weighed = ["1/2", "2/2"].map((setting) => readWebTestPlan({ [WEB_TEST_PLAN_ENV]: planFile, [WEB_TEST_SHARD_ENV]: setting }, directory)?.testFiles);
    assert.deepEqual(weighed, [["test/weight-a.test.mts", "test/weight-d.test.mts"], ["test/weight-b.test.mts", "test/weight-c.test.mts"]], "browser files are weighed by their awaits");
    for (const setting of ["0/2", "3/2", "1", "a/2"]) {
      assert.throws(() => readWebTestPlan({ [WEB_TEST_PLAN_ENV]: planFile, [WEB_TEST_SHARD_ENV]: setting }, directory), /must look like 1\/2/u, setting);
    }
    assert.throws(() => readWebTestPlan({ [WEB_TEST_SHARD_ENV]: "1/2" }, directory), /no web test plan was found/u);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

void test("an empty plan leaves a progress line that is not the never-started line", () => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-web-test-empty-"));
  try {
    const workflow = parse(readFileSync(resolve(webRoot, "../../.github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: { name?: string; run?: string }[] }> };
    const report = workflow.jobs["web-tests"]?.steps.find((step) => step.name === "Report unfinished web test files")?.run ?? "";
    const accepted = /grep -Fxq '(?<line>[^']*)' "\$\{RUNNER_TEMP\}\/(?<file>[^"]+)"; then\n\s*echo 'No web test files are planned for this shard\.'/u.exec(report)?.groups;
    assert.ok(accepted, "ci.yml's report step has an empty-plan branch");
    recordEmptyPlan(directory);
    assert.equal(readFileSync(join(directory, accepted.file!), "utf8"), `${accepted.line!}\n`, "the runner writes the line ci.yml accepts, to the file it reads");
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
