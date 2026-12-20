import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { lintEngine, lintSelection, lintUnits, runLintUnits } from "./ci-lint.mts";
import { readPackages } from "./ci-package-selection.mts";
const packages = [
  { name: "base", directory: "packages/base", dependencies: [] },
  { name: "consumer", directory: "packages/consumer", dependencies: ["base"] },
  { name: "other", directory: "packages/other", dependencies: [] },
];

await test("lint selection preserves full fallbacks and includes package and root dependents", () => {
  for (const [paths, expected] of [[null, true], [[], true], [[".nvmrc"], true], [["pnpm-workspace.yaml"], true], [["apps/web/vite.config.ts"], true], [[".githooks/check.mts"], true], [["test-support/tool.mts"], true], [["scripts/eslint-baseline.json"], true], [["eslint.config.mjs"], true], [["eslint-rules/example.mjs"], true], [["pnpm-lock.yaml"], true], [["scripts/lane-allowlist.json"], false], [["ci/nightly-only.json"], true], [["scripts/web-boundary-inventory.json"], true], [["scripts/command-launch.mts"], true], [["scripts/ci-lint.mts"], true]] as [string[] | null, boolean][]) {
    assert.equal(lintSelection(paths, packages).full, expected, JSON.stringify(paths));
  }
  assert.deepEqual(lintSelection(["packages/base/src/index.ts"], packages), {
    full: false, files: ["packages/base/src/index.ts"],
    directories: ["packages/base", "packages/consumer", "scripts", ".githooks", "test-support"],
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
    for (const path of [changed, "packages/consumer/src/index.ts", "packages/other/src/index.ts", "scripts/tool.mts", ".githooks/check.mts", "test-support/tool.mts"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "export {};\n");
    }
    const units = lintUnits(lintSelection([changed, "scripts/lane-allowlist.json"], packages), packages, root);
    assert.deepEqual(units.map((unit) => [unit.typed, unit.full]), [
      [["packages/base"], [changed]],
      [["packages/consumer"], []],
      [["scripts", ".githooks", "test-support"], []],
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
    const found = runLintUnits([unit], root).full.find((result) => result.filePath === resolve(root, probe));
    assert.ok(found, "the per-package run did not report the probe file");
    const shape = (messages: { ruleId: string | null; line: number; severity: number }[]) => messages.map((message) => `${message.ruleId}:${message.line}:${message.severity}`);
    assert.deepEqual(shape(found.messages), ["@typescript-eslint/no-floating-promises:1:2"]);
    const [single] = await lintEngine("full", root).lintFiles([probe]);
    assert.deepEqual(shape(found.messages), shape(single?.messages ?? []));
  } finally { rmSync(resolve(root, probe), { force: true }); }
});
