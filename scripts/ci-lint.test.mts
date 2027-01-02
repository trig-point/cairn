import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { lintEngine, lintSelection, lintUnits, runLintUnits, type LintUnit } from "./ci-lint.mts";
import { readPackages } from "./ci-package-selection.mts";
const packages = [
  { name: "base", directory: "packages/base", dependencies: [] },
  { name: "consumer", directory: "packages/consumer", dependencies: ["base"] },
  { name: "other", directory: "packages/other", dependencies: [] },
];

await test("lint selection preserves full fallbacks and includes package and root dependents", () => {
  for (const [paths, expected] of [[null, true], [[], true], [[".nvmrc"], true], [["pnpm-workspace.yaml"], true], [["apps/web/vite.config.ts"], true], [["test-support/tool.mts"], true], [["scripts/eslint-baseline.json"], true], [["eslint.config.mjs"], true], [["eslint-rules/example.mjs"], true], [["pnpm-lock.yaml"], true], [["scripts/lane-allowlist.json"], false], [["ci/nightly-only.json"], true], [["scripts/web-boundary-inventory.json"], true], [["scripts/command-launch.mts"], true], [["scripts/ci-lint.mts"], true]] as [string[] | null, boolean][]) {
    assert.equal(lintSelection(paths, packages).full, expected, JSON.stringify(paths));
  }
  assert.deepEqual(lintSelection(["packages/base/src/index.ts"], packages), {
    full: false, files: ["packages/base/src/index.ts"],
    directories: ["packages/base", "packages/consumer", "scripts", "test-support"],
  });
  assert.deepEqual(lintSelection(["README.md"], packages).directories, []);
});

await test("affected typed lint rejects a floating promise and accepts its awaited form", async () => {
  const engine = lintEngine("typed");
  const rejected = await engine.lintText("Promise.resolve(1);\n", { filePath: "scripts/ci-lint.mts" });
  assert.ok(rejected.flatMap((entry) => entry.messages).some((message) => message.ruleId === "@typescript-eslint/no-floating-promises" && message.severity === 2));
  const accepted = await engine.lintText("await Promise.resolve(1);\n", { filePath: "scripts/ci-lint.mts" });
  assert.equal(accepted.flatMap((entry) => entry.messages).filter((message) => message.ruleId === "@typescript-eslint/no-floating-promises").length, 0);
});

await test("affected typed lint runs cairn/no-rounded-ino", async () => {
  const engine = lintEngine("typed");
  const rejected = await engine.lintText('import type { Stats } from "node:fs";\nexport const read = (stats: Stats) => stats.ino;\n', { filePath: "scripts/ci-lint.mts" });
  assert.ok(rejected.flatMap((entry) => entry.messages).some((message) => message.ruleId === "cairn/no-rounded-ino" && message.severity === 2));
  const accepted = await engine.lintText('import type { BigIntStats } from "node:fs";\nexport const read = (stats: BigIntStats) => stats.ino;\n', { filePath: "scripts/ci-lint.mts" });
  assert.equal(accepted.flatMap((entry) => entry.messages).filter((message) => message.ruleId === "cairn/no-rounded-ino").length, 0);
});

await test("affected lint keeps a stories file on its tsconfig when CI parses it twice", async () => {
  const [ci, story] = [process.env.CI, "apps/web/src/features/corpus/aidb-view.stories.tsx"];
  process.env.CI = "true";
  delete process.env.TSESTREE_SINGLE_RUN;
  try {
    await lintEngine("typed").lintFiles([story]);
    const [result] = await lintEngine("full").lintFiles([story]);
    assert.equal(result?.errorCount, 0, JSON.stringify(result?.messages.slice(0, 3)));
  } finally { if (ci === undefined) delete process.env.CI; else process.env.CI = ci; }
});

await test("full lint units cover every package once and the group ignores exactly the package directories", () => {
  const units = lintUnits(lintSelection(null, packages), packages);
  assert.deepEqual(units.map((unit) => unit.full), [["packages/base"], ["packages/consumer"], ["packages/other"], ["."]]);
  assert.deepEqual(units.at(-1)?.ignores, ["packages/base/**", "packages/consumer/**", "packages/other/**"]);
});

await test("PR lint units give each affected package and its dependents their own unit, and the changed files stay with their package", () => {
  const root = mkdtempSync(join(tmpdir(), "cairn-ci-lint-plan-"));
  try {
    const changed = "packages/base/src/index.ts";
    for (const path of [changed, "packages/consumer/src/index.ts", "packages/other/src/index.ts", "scripts/tool.mts", "test-support/tool.mts"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "export {};\n");
    }
    const units = lintUnits(lintSelection([changed, "scripts/lane-allowlist.json"], packages), packages, root);
    assert.deepEqual(units.map((unit) => [unit.typed, unit.full]), [
      [["packages/base"], [changed]],
      [["packages/consumer"], []],
      [["scripts", "test-support"], []],
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

await test("a violation in one package is reported by its per-package run as the single-pass run reports it", async () => {
  const root = resolve(import.meta.dirname, "..");
  const probe = "packages/notify/ci-lint-probe.ts";
  writeFileSync(resolve(root, probe), "Promise.resolve(1);\nexport {};\n");
  try {
    const unit = lintUnits(lintSelection(null, readPackages(root)), readPackages(root)).find((entry) => entry.full[0] === "packages/notify");
    assert.ok(unit, "no unit covers packages/notify");
    const found = (await runLintUnits([unit], root)).full.find((result) => result.filePath === resolve(root, probe));
    assert.ok(found, "the per-package run did not report the probe file");
    const shape = (messages: { ruleId: string | null; line: number; severity: number }[]) => messages.map((message) => `${message.ruleId}:${message.line}:${message.severity}`);
    assert.deepEqual(shape(found.messages), ["@typescript-eslint/no-floating-promises:1:2"]);
    const [single] = await lintEngine("full", root).lintFiles([probe]);
    assert.deepEqual(shape(found.messages), shape(single?.messages ?? []));
  } finally { rmSync(resolve(root, probe), { force: true }); }
});

// Stands in for the lint child, so that a test decides how each unit's child ends.
const STAND_IN = `
import { existsSync, writeFileSync } from "node:fs";
const [spec, output] = process.argv.slice(3);
const [name] = JSON.parse(spec).full;
const write = () => writeFileSync(output, JSON.stringify({ typed: [], full: [{ filePath: name }] }));
const until = (path) => new Promise((done) => { const look = () => existsSync(path) ? done() : setImmediate(look); look(); });
if (name === "killed") process.kill(process.pid, "SIGKILL");
if (name === "waits") await new Promise(() => setInterval(() => {}, 1000));
if (name === "first") { await until("second-ended"); console.log("from first"); write(); }
if (name === "second") { console.log("from second"); write(); writeFileSync("second-ended", ""); }
`;

async function withStandIn(names: string[], run: (units: LintUnit[], root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "cairn-ci-lint-pool-"));
  try {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts/ci-lint.mts"), STAND_IN);
    await run(names.map((name) => ({ typed: [], full: [name], ignores: [] })), root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

/** Takes the lines that begin so out of the report and returns them. */
function printedLines(context: TestContext, start: string): string[] {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = Buffer.from(chunk).toString();
    if (!text.startsWith(start)) return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    lines.push(text.trim());
    return true;
  });
  return lines;
}

await test("a lint child that is killed names its unit and ends the other child", async (context) => {
  const started = printedLines(context, "unit ");
  await withStandIn(["waits", "killed", "third"], async (units, root) => {
    await assert.rejects(runLintUnits(units, root), /ESLint child failed for killed/u);
    assert.deepEqual(started, ["unit waits: started", "unit killed: started"]);
  });
});

await test("a lint child that writes no result is an error that names its unit", async () => {
  await withStandIn(["silent"], async (units, root) => {
    await assert.rejects(runLintUnits(units, root), /ESLint child wrote no result for silent/u);
  });
});

await test("results and output keep the order of the units when the later child ends first", async (context) => {
  const printed = printedLines(context, "from ");
  await withStandIn(["first", "second"], async (units, root) => {
    const results = await runLintUnits(units, root);
    assert.deepEqual(results.full.map((result) => result.filePath), ["first", "second"]);
    assert.deepEqual(printed, ["from first", "from second"]);
  });
});
