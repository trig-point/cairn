import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readPackages } from "./ci-package-selection.mts";
import { ADDED_WEB_GROUP_SIZE, formatQuickSummary, LEFT_FOR_BUNDLE_TIME, parseQuickFiles, planQuickCommands, planQuickTests, readQuickStepBudget, runQuickPlan } from "./quick-tests.mts";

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

void test("touched tests run first without deferring, added web tests group and unstarted added launches defer at the targets budget", () => {
  const targets = JSON.parse(readFileSync("ci/targets.json", "utf8")) as {
    prMinutes: Record<string, number>;
    setupMinutes: Record<string, number>;
    hangCeilingMs: number;
  };
  const budget = readQuickStepBudget();
  assert.equal(budget.limitMs, (targets.prMinutes["quick-tests"]! - targets.setupMinutes["quick-tests"]!) * 60_000);
  assert.equal(budget.reserveMs, targets.hangCeilingMs);
  assert.deepEqual(parseQuickFiles('["packages/cli/test/bin.test.mts"]'), { touched: ["packages/cli/test/bin.test.mts"], added: [] });
  assert.deepEqual(parseQuickFiles('{"touched":["a.test.mts"],"added":["b.test.mts"]}'), { touched: ["a.test.mts"], added: ["b.test.mts"] });
  assert.throws(() => parseQuickFiles('{"touched":"bad"}'), /CI_QUICK_FILES/u);

  const workspace = readPackages(process.cwd());
  const scriptsFor = (directory: string) => (JSON.parse(readFileSync(directory + "/package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  const touched = ["packages/cli/test/bin.test.mts"];
  const addedWeb = [
    "apps/web/test/a.test.mts", "apps/web/test/b.test.mts", "apps/web/test/c.test.mts",
    "apps/web/test/d.test.mts", "apps/web/test/e.test.mts", "apps/web/test/f.test.mts",
  ];
  const nightly = "packages/cli/test/admit.test.mts";
  const plan = planQuickTests(touched, workspace, scriptsFor, [nightly], [...addedWeb, "packages/cli/test/bin.test.mts"]);
  assert.equal(plan.launches.length, 3);
  assert.equal(plan.launches[0]!.added, false);
  assert.deepEqual(plan.launches[0]!.files, touched);
  assert.equal(plan.launches[1]!.added, true);
  assert.equal(plan.launches[1]!.files.length, ADDED_WEB_GROUP_SIZE);
  assert.equal(plan.launches[2]!.added, true);
  assert.equal(plan.launches[2]!.files.length, addedWeb.length - ADDED_WEB_GROUP_SIZE);

  // Build and typecheck consume the same step budget, leaving time for one added group before the reserve.
  let clock = 0;
  const started: string[] = [];
  runQuickPlan({
    commands: [["turbo", "run", "build"], ["turbo", "run", "typecheck"]],
    launches: plan.launches,
    deferred: plan.deferred,
    limitMs: budget.limitMs,
    reserveMs: budget.reserveMs,
    now: () => clock,
    runCommand: (command, args) => {
      started.push(`${command} ${args.join(" ")}`);
      if (command === "pnpm" && args[0] === "turbo") clock += (budget.limitMs - budget.reserveMs) / 2 - 40_000;
      else clock += 50_000;
    },
  });
  assert.equal(started.length, 4);
  assert.equal(plan.deferred.get(nightly), "Windows touched nightly-only tests");
  assert.equal(plan.deferred.has("apps/web/test/a.test.mts"), false);
  assert.equal(plan.deferred.get("apps/web/test/e.test.mts"), LEFT_FOR_BUNDLE_TIME);
  assert.equal(plan.deferred.get("apps/web/test/f.test.mts"), LEFT_FOR_BUNDLE_TIME);
  const summary = formatQuickSummary([...touched, ...addedWeb], plan.deferred, "linux");
  assert.match(summary, /apps\/web\/test\/e\.test\.mts: left for the bundle \(step time limit\)/u);
  assert.match(summary, /packages\/cli\/test\/admit\.test\.mts: Windows touched nightly-only tests/u);

  // Even when build and typecheck already exhaust the budget, touched tests still run.
  let exhaustedClock = 0;
  const exhaustedStarted: string[] = [];
  const exhaustedDeferred = new Map<string, string>();
  runQuickPlan({
    commands: [["turbo", "run", "build"]],
    launches: plan.launches,
    deferred: exhaustedDeferred,
    limitMs: budget.limitMs,
    reserveMs: budget.reserveMs,
    now: () => exhaustedClock,
    runCommand: (command, args) => {
      exhaustedStarted.push(`${command} ${args.join(" ")}`);
      exhaustedClock += budget.limitMs;
    },
  });
  assert.equal(exhaustedStarted.length, 2);
  assert.equal(exhaustedDeferred.has(touched[0]!), false);
  for (const webFile of addedWeb) assert.equal(exhaustedDeferred.get(webFile), LEFT_FOR_BUNDLE_TIME);
});

void test("a started added test that fails turns quick tests red and is not marked deferred", () => {
  const workspace = readPackages(process.cwd());
  const scriptsFor = (directory: string) => (JSON.parse(readFileSync(directory + "/package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
  const touched = ["packages/cli/test/bin.test.mts"];
  const added = ["packages/cli/test/seat-login.test.mts", "packages/cli/test/ship-review.test.mts"];
  const plan = planQuickTests(touched, workspace, scriptsFor, [], added);
  const started: string[] = [];
  const budget = readQuickStepBudget();
  assert.throws(() => runQuickPlan({
    commands: [],
    launches: plan.launches,
    deferred: plan.deferred,
    limitMs: budget.limitMs,
    reserveMs: budget.reserveMs,
    now: () => 0,
    runCommand: (_command, args) => {
      const target = args.at(-1)!;
      started.push(target);
      if (target.endsWith("seat-login.test.mts")) throw new Error("seat-login failed");
    },
  }), /seat-login failed/u);
  assert.deepEqual(started, ["test/bin.test.mts", "test/seat-login.test.mts"]);
  assert.equal(plan.deferred.has("packages/cli/test/seat-login.test.mts"), false);
  assert.equal(plan.deferred.has("packages/cli/test/ship-review.test.mts"), false);
});
