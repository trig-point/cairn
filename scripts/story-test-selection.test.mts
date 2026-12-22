import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {   mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {   join, resolve } from "node:path";
import test from "node:test";
import { resolveCommandLaunch } from "./command-launch.mts";


import {

  planPackageSuite,
  planStorySuite,
  readStorybookModules,
  readWebTestInventory,
  type StatsReading,
  type WebTestInventory,
} from "./story-test-selection.mts";

const repositoryRoot = resolve(import.meta.dirname, "..");

/** Two screens, a story-visiting test for each, and the contract package the web app depends on. */
function fixtureInventory(): WebTestInventory {
  return {
    storyFiles: ["apps/web/src/chat/Chat.stories.tsx", "apps/web/src/rail/Rail.stories.tsx"],
    testFiles: [
      "apps/web/test/chat-copy.test.mts",
      "apps/web/test/chat-unit.test.mts",
      "apps/web/test/rail-layout.test.mts",
    ],
    storyBackedTests: new Map([
      ["apps/web/test/chat-copy.test.mts", ["apps/web/src/chat/Chat.stories.tsx"]],
      ["apps/web/test/rail-layout.test.mts", ["apps/web/src/rail/Rail.stories.tsx"]],
    ]),
    webPackageFolders: ["packages/contract/"],
  };
}

type FixtureModule = { readonly id?: string; readonly reasons?: readonly { readonly moduleName?: string }[] };

const storiesEntry = "/virtual:/@storybook/builder-vite/storybook-stories.js";

function importedBy(...importers: readonly string[]): { moduleName: string }[] {
  return importers.map((moduleName) => ({ moduleName }));
}

/** Stats shaped like Storybook's: relative and absolute ids, queries, a virtual entry, a package build. */
function fixtureModules(root: string): FixtureModule[] {
  const absoluteRail = join(root, "apps/web/src/rail/Rail.tsx");
  return [
    { id: storiesEntry, reasons: [] },
    { id: "./src/chat/Chat.stories.tsx", reasons: importedBy(storiesEntry) },
    { id: "./src/Chat/Chat.tsx", reasons: importedBy("./src/chat/Chat.stories.tsx") },
    { id: "./src/chat/copy.ts?raw", reasons: importedBy("./src/Chat/Chat.tsx") },
    { id: "./src/shared/format.ts", reasons: importedBy("./src/Chat/Chat.tsx", absoluteRail) },
    { id: "./src/rail/Rail.stories.tsx", reasons: importedBy(storiesEntry) },
    { id: absoluteRail, reasons: importedBy("./src/rail/Rail.stories.tsx") },
    { id: "./src/rail/icon.ts?url", reasons: importedBy(absoluteRail) },
    { id: "./../../packages/contract/dist/index.js", reasons: importedBy(absoluteRail) },
    { id: "./../../node_modules/react/index.js", reasons: importedBy(absoluteRail) },
    { id: "./src/theme.ts", reasons: importedBy("./.storybook/preview.tsx") },
    { id: "./src/styles.css", reasons: importedBy("./.storybook/preview.tsx") },
  ];
}

function readFixtureStats(modules: (root: string) => unknown): StatsReading {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "story-stats-")));
  try {
    const statsPath = join(root, "preview-stats.json");
    writeFileSync(statsPath, JSON.stringify({ modules: modules(root) }));
    return readStorybookModules(statsPath, root, fixtureInventory().storyFiles);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function fixturePlan(changed: readonly string[]) {
  return planStorySuite(fixtureInventory(), changed, readFixtureStats(fixtureModules));
}


void test("a changed module selects exactly the stories whose Storybook module set holds it", () => {
  assert.deepEqual(fixturePlan(["apps/web/src/chat/Chat.tsx"]).testFiles, ["test/chat-copy.test.mts"]);
  assert.deepEqual(fixturePlan(["apps/web/src/chat/copy.ts"]).testFiles, ["test/chat-copy.test.mts"]);
  assert.deepEqual(fixturePlan(["apps/web/src/rail/Rail.tsx"]).testFiles, ["test/rail-layout.test.mts"]);
  assert.deepEqual(fixturePlan(["apps/web/src/shared/format.ts"]).testFiles, ["test/chat-copy.test.mts", "test/rail-layout.test.mts"]);
  assert.deepEqual(fixturePlan(["apps/web/src/chat/Chat.tsx"]).lines.slice(1), [
    "  run test/chat-copy.test.mts: visits src/chat/Chat.stories.tsx, whose Storybook module set holds src/chat/Chat.tsx",
  ]);
});

void test("a workspace package's source change selects the stories whose module set holds its build", () => {
  assert.deepEqual(fixturePlan(["packages/contract/src/fleet.ts"]).testFiles, ["test/rail-layout.test.mts"]);
});

void test("a story-visiting test file runs with the stories it visits", () => {
  const plan = fixturePlan(["apps/web/src/rail/Rail.tsx"]);
  assert.deepEqual(plan.testFiles, ["test/rail-layout.test.mts"]);
  assert.deepEqual(plan.storybookStoryFiles, ["src/rail/Rail.stories.tsx"]);
});

void test("a selected story test's Storybook build also holds every story the change reaches", () => {
  const inventory: WebTestInventory = {
    ...fixtureInventory(),
    storyBackedTests: new Map([["apps/web/test/rail-layout.test.mts", ["apps/web/src/rail/Rail.stories.tsx"]]]),
  };
  const plan = planStorySuite(inventory, ["apps/web/src/shared/format.ts"], readFixtureStats(fixtureModules));
  assert.deepEqual(plan.testFiles, ["test/rail-layout.test.mts"]);
  assert.deepEqual(plan.storybookStoryFiles, ["src/chat/Chat.stories.tsx", "src/rail/Rail.stories.tsx"]);
});

void test("changed files no story's module set holds run no story test and say so", () => {
  const plan = fixturePlan([
    "apps/web/src/server-only.ts",
    "apps/web/test/chat-unit.test.mts",
    "packages/cli/src/index.ts",
    "packages/cli/README.md",
    "docs/notes.md",
  ]);
  assert.deepEqual(plan.testFiles, []);
  assert.deepEqual(plan.storybookStoryFiles, []);
  assert.deepEqual(plan.lines, ["Story tests: none. No story a story test visits has any of the 5 changed files in its Storybook module set."]);
});

void test("every changed file the build reads outside its module graph runs every story", () => {
  for (const changedFile of [
    "apps/web/src/chat/Chat.css",
    "apps/web/.env",
    "packages/contract/src/schema.json",
    "postcss.config.mjs",
    "apps/web/postcss.config.cjs",
    "apps/web/tailwind.config.ts",
    "apps/web/vite.config.ts",
    "apps/web/vite.shared.ts",
    ".browserslistrc",
    "tsconfig.json",
    "package.json",
    "pnpm-lock.yaml",
    "apps/web/.storybook/main.ts",
    "apps/web/.storybook/preview.tsx",
    "apps/web/test/support/static-server.mts",
    "apps/web/test/rail-layout.test.mts",
    ".github/workflows/ci.yml",
    "scripts/story-test-selection.mts",
  ]) {
    const plan = fixturePlan([changedFile]);
    assert.equal(plan.storybookStoryFiles, null, changedFile);
    assert.match(plan.lines[0] ?? "", /^Story tests: all 2 story files and 2 story test files\. .+ changed, and /u, changedFile);
  }
});

void test("stats that are missing, unreadable or incomplete run every story and say why", () => {
  const failures: readonly (readonly [string, (root: string) => unknown])[] = [
    ["lists no modules", () => []],
    ["has no dependency metadata", () => [{ id: "./src/chat/Chat.stories.tsx" }, { id: "./src/chat/hidden.ts" }]],
    ["has a reason without a moduleName", (root) => fixtureModules(root).map((statsModule) => ({ ...statsModule, reasons: [{}] }))],
    ["has a module without an id", (root) => [...fixtureModules(root), { reasons: [] }]],
    [
      "no module set for apps/web/src/rail/Rail.stories.tsx",
      (root) => fixtureModules(root).filter((statsModule) => statsModule.id?.includes("Rail.stories") !== true),
    ],
    [
      "not a current story file",
      (root) => [...fixtureModules(root), { id: "./src/gone/Gone.stories.tsx", reasons: importedBy(storiesEntry) }],
    ],
    [
      "no .storybook/preview module",
      (root) => fixtureModules(root).filter((statsModule) => !/theme|styles/u.test(statsModule.id ?? "")),
    ],
  ];
  for (const [expectedReason, modules] of failures) {
    const stats = readFixtureStats(modules);
    assert.equal(stats.ok, false, expectedReason);
    const plan = planStorySuite(fixtureInventory(), ["apps/web/src/chat/Chat.tsx"], stats);
    assert.equal(plan.storybookStoryFiles, null, expectedReason);
    assert.ok(plan.lines[0]?.includes(expectedReason), `${expectedReason}: ${plan.lines[0] ?? ""}`);
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "story-stats-")));
  try {
    const missing = readStorybookModules(join(root, "preview-stats.json"), root, []);
    assert.match(missing.ok ? "" : missing.reason, /does not exist/u);
    writeFileSync(join(root, "preview-stats.json"), "{ not json");
    const unreadable = readStorybookModules(join(root, "preview-stats.json"), root, []);
    assert.match(unreadable.ok ? "" : unreadable.reason, /is not JSON/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("the package plan and the full story plan together run every web test file exactly once", () => {
  const inventory = readWebTestInventory(repositoryRoot);
  const packageFiles = planPackageSuite(inventory).testFiles;
  const storyFiles = planStorySuite(inventory, undefined, { ok: false, reason: "not read" }).testFiles;
  const combined = [...packageFiles, ...storyFiles].sort();
  assert.deepEqual(combined, inventory.testFiles.map((testFile) => testFile.slice("apps/web/".length)).sort());
  assert.equal(new Set(combined).size, combined.length);
});

void test("on the live repository the plan is the answer of Storybook's own stats build", () => {
  const workDirectory = realpathSync(mkdtempSync(join(tmpdir(), "storybook-stats-")));
  try {
    const statsDirectory = join(workDirectory, "stats");
    mkdirSync(statsDirectory);
    const environment = { ...process.env };
    delete environment.CAIRN_STORYBOOK_STORY_FILES;
    const launch = resolveCommandLaunch("pnpm",
      ["--filter", "@cairn/web", "run", "build-storybook", "--output-dir", join(workDirectory, "static"), "--stats-json", statsDirectory]);
    execFileSync(launch.command, launch.args, { cwd: repositoryRoot, env: environment, stdio: "ignore", shell: launch.shell, windowsHide: true });
    const statsPath = join(statsDirectory, "preview-stats.json");
    const inventory = readWebTestInventory(repositoryRoot);
    const stats = readStorybookModules(statsPath, repositoryRoot, inventory.storyFiles);
    assert.equal(stats.ok, true, stats.ok ? "" : stats.reason);
    assert.deepEqual(planStorySuite(inventory, ["apps/web/src/app/pages/LoginPage.tsx"], stats).testFiles, ["test/touch-targets-stories.test.mts"]);
    const degraded = JSON.parse(readFileSync(statsPath, "utf8")) as { modules: { id: string; reasons?: unknown }[] };
    const loginModule = degraded.modules.find((statsModule) => statsModule.id.endsWith("/LoginPage.tsx"));
    assert.ok(loginModule !== undefined, "the stats list LoginPage.tsx");
    delete loginModule.reasons;
    writeFileSync(statsPath, JSON.stringify(degraded));
    const degradedStats = readStorybookModules(statsPath, repositoryRoot, inventory.storyFiles);
    assert.equal(degradedStats.ok, false);
    assert.equal(planStorySuite(inventory, ["apps/web/src/app/pages/LoginPage.tsx"], degradedStats).storybookStoryFiles, null);
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
});

void test("a browser package's story is in the inventory and reaches the Storybook build by a web-relative path", () => {
  const storyFile = "packages/chat-view/src/CodeBlockCopy.stories.tsx";
  assert.ok(readWebTestInventory(repositoryRoot).storyFiles.includes(storyFile));
  const testFile = "apps/web/test/copy.test.mts";
  const inventory: WebTestInventory = { storyFiles: [storyFile], testFiles: [testFile], storyBackedTests: new Map([[testFile, [storyFile]]]), webPackageFolders: ["packages/chat-view/"] };
  const stats: StatsReading = { ok: true, modules: { storyModules: new Map([[storyFile, new Set(["packages/chat-view/"])]]), previewModules: new Set() } };
  assert.deepEqual(planStorySuite(inventory, ["packages/chat-view/src/CodeBlockCopy.tsx"], stats).storybookStoryFiles, [`../../${storyFile}`]);
});
