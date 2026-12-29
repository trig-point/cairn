import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readPackages } from "./ci-package-selection.mts";
import { quickTestLaunches } from "./quick-tests.mts";

void test("touched files use their package runner without launching the rest of its suite", () => {
  const files = ["packages/cli/test/bin.test.mts", "packages/corpus-core/eval/judge-seats.test.ts", "apps/web/test/layout.test.mts", "packages/journeys/test/gateway.test.mts"];
  const workspace = readPackages(process.cwd());
  const scriptsFor = (directory: string) => (JSON.parse(readFileSync(directory + "/package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  const [cli, evaluation, web, journeys] = quickTestLaunches(files, workspace, scriptsFor);
  assert.deepEqual(cli?.args.filter(arg => arg.endsWith(".test.mts")), ["test/bin.test.mts"]);
  assert.ok(cli?.args.includes("--experimental-test-module-mocks"));
  assert.deepEqual(evaluation?.args, ["exec", "vitest", "run", "--config", "eval/vitest.config.ts", "eval/judge-seats.test.ts"]);
  assert.deepEqual(web?.args, ["run", "test:direct", "test/layout.test.mts"]);
  assert.deepEqual(journeys?.args.filter(arg => arg.endsWith(".test.mts")), ["test/gateway.test.mts"]);
  assert.throws(() => quickTestLaunches(["packages/cli/../outside.test.mts"], workspace, scriptsFor), /Invalid quick test path/u);
  assert.throws(() => quickTestLaunches(["packages/journeys/test/unknown.test.ts"], workspace, scriptsFor), /No package test runner/u);
});
