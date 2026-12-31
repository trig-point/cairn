import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readPackages } from "./ci-package-selection.mts";
import { planQuickCommands, planQuickTests } from "./quick-tests.mts";

void test("quick CI builds typechecked and tested packages before typechecking", () => {
  const workspace = readPackages(process.cwd());
  const selected = ["@cairn/contract", "@cairn/host-service"];
  const launches = [{ directory: "packages/host-service" }, { directory: "apps/web" }];

  assert.deepEqual(planQuickCommands(selected, launches, workspace), [
    ["turbo", "run", "build", "--filter=@cairn/contract...", "--filter=@cairn/host-service...", "--filter=@cairn/web^..."],
    ["turbo", "run", "typecheck", "--filter=@cairn/contract", "--filter=@cairn/host-service"],
  ]);
});

void test("touched files use their package runner without launching the rest of its suite", () => {
  const files = ["packages/cli/test/bin.test.mts", "packages/corpus-core/eval/judge-seats.test.ts", "apps/web/test/layout.test.mts", "packages/journeys/test/gateway.test.mts"];
  const workspace = readPackages(process.cwd());
  const scriptsFor = (directory: string) => (JSON.parse(readFileSync(directory + "/package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  const [cli, evaluation, web, journeys] = planQuickTests(files, workspace, scriptsFor).launches;
  assert.deepEqual(cli?.args.filter(arg => arg.endsWith(".test.mts")), ["test/bin.test.mts"]);
  assert.ok(cli?.args.includes("--experimental-test-module-mocks"));
  assert.deepEqual(evaluation?.args, ["exec", "vitest", "run", "--config", "eval/vitest.config.ts", "eval/judge-seats.test.ts"]);
  assert.deepEqual(web?.args, ["run", "test:direct", "test/layout.test.mts"]);
  assert.deepEqual(journeys?.args.filter(arg => arg.endsWith(".test.mts")), ["test/gateway.test.mts"]);
  assert.throws(() => planQuickTests(["packages/cli/../outside.test.mts"], workspace, scriptsFor), /Invalid quick test path/u);

});


void test("the quick plan names Playwright and nightly-only files with the jobs that run them", () => {
  const journey = "packages/journeys/test/pr.test.mts";
  const nightly = "packages/cli/test/admit.test.mts";
  assert.doesNotThrow(() => readFileSync(journey));
  assert.doesNotThrow(() => readFileSync(nightly));
  const plan = planQuickTests([journey, nightly], readPackages(process.cwd()), directory =>
    (JSON.parse(readFileSync(directory + "/package.json", "utf8")) as { scripts: Record<string, string> }).scripts, [nightly]);
  assert.deepEqual(plan.launches, []);
  assert.equal(plan.deferred.get(journey), "web-tests (PR Playwright journeys) or nightly journeys");
  assert.equal(plan.deferred.get(nightly), "Windows touched nightly-only tests");
});
