import assert from "node:assert/strict";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

import { ciTestBudget, defaultTestConcurrency, main, packageTestOptions, readTestConcurrency, testEnvironment, testsWereGreen, vitestShard } from "./run-package-tests.mts";

const webVariables = ["CAIRN_WEB_TEST_CONCURRENCY", "CAIRN_TEST_CONCURRENCY"];

void test("package test options cap concurrency by default", () => {
  assert.deepEqual(packageTestOptions(["--test"], 150000, 4), ["--test", "--test-timeout=150000", "--test-concurrency=4"]);
  assert.equal(defaultTestConcurrency(undefined, 32), 4);
  assert.equal(readTestConcurrency({}), defaultTestConcurrency());
});

void test("only Windows CI moves test temp files to the runner's temp folder", () => {
  const runner = { CI: "true", RUNNER_TEMP: "D:\\a\\_temp", TEMP: "C:\\temp", TMP: "C:\\temp" };
  assert.deepEqual(testEnvironment(runner, "win32"), { ...runner, TEMP: runner.RUNNER_TEMP, TMP: runner.RUNNER_TEMP });
  assert.equal(testEnvironment(runner, "linux").TEMP, runner.TEMP);
  assert.equal(testEnvironment({ ...runner, CI: undefined }, "win32").TEMP, runner.TEMP);
});

void test("the default cap never exceeds one less than the CPU count", () => {
  for (const [cap, parallelism, expected] of [[4, 32, 4], [4, 5, 4], [4, 4, 3], [4, 2, 1], [4, 1, 1], [2, 4, 2], [2, 2, 1]] as const) {
    assert.equal(defaultTestConcurrency(cap, parallelism), expected, `cap ${cap} on ${parallelism} CPUs`);
  }
});

void test("the CI test budget keeps package tasks times files at the CPU count", () => {
  for (const [cpus, packages, filesPerPackage] of [[1, 1, 1], [2, 2, 1], [3, 3, 1], [4, 2, 2], [5, 2, 2], [7, 2, 3], [8, 2, 4], [16, 4, 4], [32, 8, 4]] as const) {
    assert.deepEqual(ciTestBudget(cpus, {}), { packages, filesPerPackage }, `${cpus} CPUs`);
  }
});

void test("the CI test budget never plans more package tasks than the run tests, and a lone package keeps the usual default", () => {
  for (const [cpus, packageCount, packages, filesPerPackage] of [[4, 1, 1, 3], [32, 1, 1, 4], [2, 1, 1, 1], [32, 2, 2, 4], [32, 16, 8, 4]] as const) {
    assert.deepEqual(ciTestBudget(cpus, {}, packageCount), { packages, filesPerPackage }, `${packageCount} packages on ${cpus} CPUs`);
  }
});

void test("the CI test budget keeps a set CAIRN_TEST_CONCURRENCY and fits the package count around it", () => {
  assert.deepEqual(ciTestBudget(4, { CAIRN_TEST_CONCURRENCY: "1" }), { packages: 4, filesPerPackage: 1 });
  assert.deepEqual(ciTestBudget(4, { CAIRN_TEST_CONCURRENCY: "8" }), { packages: 1, filesPerPackage: 8 });
  assert.throws(() => ciTestBudget(4, { CAIRN_TEST_CONCURRENCY: "0" }), /CAIRN_TEST_CONCURRENCY must be a positive integer, got "0"/u);
});

void test("an explicit --test-concurrency keeps the caller's value", () => {
  for (const explicit of [["--test-concurrency=1"], ["--test-concurrency", "1"]]) {
    assert.deepEqual(packageTestOptions(["--test", ...explicit], 150000, 4), ["--test", ...explicit, "--test-timeout=150000"]);
  }
});

void test("CAIRN_TEST_CONCURRENCY overrides the package default", () => {
  assert.equal(readTestConcurrency({ CAIRN_TEST_CONCURRENCY: "2" }), 2);
});

void test("the web suite defaults to 2 and prefers CAIRN_WEB_TEST_CONCURRENCY", () => {
  assert.equal(readTestConcurrency({}, webVariables, 2), 2);
  assert.equal(readTestConcurrency({ CAIRN_TEST_CONCURRENCY: "3" }, webVariables, 2), 3);
  assert.equal(readTestConcurrency({ CAIRN_WEB_TEST_CONCURRENCY: "1", CAIRN_TEST_CONCURRENCY: "3" }, webVariables, 2), 1);
});

void test("a malformed concurrency override refuses and names the variable", () => {
  for (const value of ["0", "-2", "four", "1.5"]) {
    assert.throws(() => readTestConcurrency({ CAIRN_TEST_CONCURRENCY: value }), new RegExp(`^Error: CAIRN_TEST_CONCURRENCY must be a positive integer, got "${value}"$`, "u"));
    assert.throws(() => readTestConcurrency({ CAIRN_WEB_TEST_CONCURRENCY: value }, webVariables, 2), /^Error: CAIRN_WEB_TEST_CONCURRENCY must be a positive integer/u);
  }
});

void test("a shard runs only its share of the package's files, and a shard with none of them says so and runs nothing", (context) => {
  const root = mkdtempSync(join(tmpdir(), "run-package-tests-shard-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const marks = join(root, "marks");
  for (const name of ["first", "second"]) {
    const source = [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import test from "node:test";',
      `void test("${name}", () => { writeFileSync(join(process.env.SHARD_FIXTURE_MARKS ?? "", "${name}"), ""); });`,
    ].join("\n");
    writeFileSync(join(root, `${name}.test.mts`), `${source}\n`);
  }
  const environment: NodeJS.ProcessEnv = { ...process.env, SHARD_FIXTURE_MARKS: marks, RUNNER_TEMP: join(root, "runner"), npm_package_name: "@cairn/shard-fixture" };
  delete environment.NODE_TEST_CONTEXT;
  context.mock.property(process, "env", environment);
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { written.push(String(chunk)); return write(chunk); });
  const pattern = `${root.replaceAll("\\", "/")}/*.test.mts`;
  const runShard = (shard: string) => {
    rmSync(marks, { recursive: true, force: true });
    mkdirSync(marks);
    written.length = 0;
    const exit = main(["--test", "--test-reporter=dot", pattern], { ...environment, CAIRN_TEST_SHARD: shard });
    return { exit, ran: readdirSync(marks).sort(), printed: written.join("") };
  };
  const first = runShard("1/2");
  assert.deepEqual([first.exit, first.ran], [0, ["first"]]);
  const plans = join(root, "runner", "test-file-plan");
  assert.deepEqual((JSON.parse(readFileSync(join(plans, readdirSync(plans)[0]!), "utf8")) as string[]).map((file) => basename(file)), ["first.test.mts"]);
  const second = runShard("2/2");
  assert.deepEqual([second.exit, second.ran], [0, ["second"]]);
  const empty = runShard("3/3");
  assert.deepEqual([empty.exit, empty.ran], [0, []]);
  assert.match(empty.printed, /^CAIRN_TEST_SHARD_EMPTY 3\/3$/mu);
  assert.doesNotMatch(first.printed + second.printed, /CAIRN_TEST_SHARD_EMPTY/u);
});

function vitestSuite(context: TestContext, names: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), "run-package-tests-vitest-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  for (const name of names) writeFileSync(join(root, "src", `${name}.test.ts`), "");
  return root;
}

void test("six Vitest shards together run each file once, and an unsharded run keeps the suite's patterns", (context) => {
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const root = vitestSuite(context, names);
  const include = ["src/**/*.test.ts"];
  const shards = [1, 2, 3, 4, 5, 6].flatMap((index) => vitestShard(include, { CAIRN_TEST_SHARD: `${String(index)}/6` }, root).include);
  assert.deepEqual(shards.sort(), names.map((name) => `src/${name}.test.ts`));
  assert.deepEqual(vitestShard(include, {}, root), { include });
  assert.deepEqual(vitestShard(include, { CAIRN_TEST_SHARD: "" }, root), { include });
});

void test("a Vitest shard with none of the suite's files says so and may pass", (context) => {
  const root = vitestSuite(context, ["only"]);
  const written: string[] = [];
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
  const shard = vitestShard(["src/**/*.test.ts"], { CAIRN_TEST_SHARD: "2/6" }, root);
  context.mock.restoreAll();
  assert.deepEqual(shard, { include: [], passWithNoTests: true });
  assert.deepEqual(written, ["CAIRN_TEST_SHARD_EMPTY 2/6\n"]);
});

void test("a Vitest suite with no files at all is not allowed to pass, sharded or not, and a malformed shard refuses", (context) => {
  const root = vitestSuite(context, []);
  const include = ["src/**/*.test.ts"];
  assert.deepEqual(vitestShard(include, {}, root), { include });
  assert.deepEqual(vitestShard(include, { CAIRN_TEST_SHARD: "2/6" }, root), { include });
  assert.throws(() => vitestShard(include, { CAIRN_TEST_SHARD: "7/6" }, root), /CAIRN_TEST_SHARD must be index\/total/u);
});

type Scripts = Readonly<Record<string, string>>;

/** Which parts of a package's test script ignore CAIRN_TEST_SHARD, and which Vitest configs it runs. */
function readTestScript(scripts: Scripts, name = "test", seen = new Set<string>()): { unsharded: string[]; configs: string[] } {
  const found = { unsharded: [] as string[], configs: [] as string[] };
  for (const part of (scripts[name] ?? "").split("&&").map((text) => text.trim())) {
    const vitest = /^vitest run(?: --config (\S+))?$/u.exec(part);
    // heavy.mts runs the `:direct` partner, so that is the text the shard rule is about.
    const waited = /^node \S*scripts\/heavy\.mts (\S+)$/u.exec(part)?.[1];
    const nested = waited === undefined ? /^pnpm (\S+)$/u.exec(part)?.[1] : `${waited}:direct`;
    if (vitest) found.configs.push(vitest[1] ?? "vitest.config.ts");
    else if (nested !== undefined && scripts[nested] !== undefined && !seen.has(nested)) {
      const inner = readTestScript(scripts, nested, seen.add(nested));
      found.unsharded.push(...inner.unsharded);
      found.configs.push(...inner.configs);
    } else if (!/^node (?:\S*scripts\/run-package-tests\.mts(?: .*)?|\S+\.smoke\.mts)$/u.test(part)) found.unsharded.push(part);
  }
  return found;
}

/** Loads the config once per shard and returns what is wrong with the split, if anything. */
async function shardSplitProblem(context: TestContext, directory: string, config: string): Promise<string | undefined> {
  const url = pathToFileURL(resolve(directory, config)).href;
  const home = process.cwd();
  const includes: string[][] = [];
  try {
    for (const shard of ["", "1/2", "2/2"]) {
      context.mock.property(process, "env", { ...process.env, CAIRN_TEST_SHARD: shard });
      process.chdir(directory);
      const loaded = await import(`${url}?shard=${shard}`) as { default: { test?: { include?: string[] } } };
      includes.push(globSync(loaded.default.test?.include ?? []).map((file) => file.replaceAll("\\", "/")).sort());
      process.chdir(home);
      context.mock.restoreAll();
    }
  } finally {
    process.chdir(home);
    context.mock.restoreAll();
  }
  const [all, first, second] = includes as [string[], string[], string[]];
  if (all.length === 0) return "names no test files in test.include";
  return [...first, ...second].sort().join() === all.join() ? undefined : "does not split its files with vitestShard";
}

/** Packages the sharded Windows PR job leaves out; only these may use a runner of their own. */
function unshardedPackages(workflow: string): string[] {
  const line = workflow.split("\n").find((text) => text.includes("package-task-report.mts --task test") && text.includes("--budget-minutes"));
  assert.ok(line, "ci.yml no longer has the sharded Windows test line");
  return [...line.matchAll(/--exclude '([^']+)'/gu)].map((match) => match[1]!);
}

void test("every package test runner obeys CAIRN_TEST_SHARD", async (context) => {
  const exempt = unshardedPackages(readFileSync(".github/workflows/ci.yml", "utf8"));
  const { packages: folders } = parse(readFileSync("pnpm-workspace.yaml", "utf8")) as { packages: string[] };
  const problems: string[] = [];
  const suites: string[] = [];
  for (const manifest of folders.flatMap((folder) => globSync(`${folder}/package.json`))) {
    const directory = resolve(manifest, "..");
    const { name, scripts = {} } = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; scripts?: Scripts };
    const script = scripts.test === undefined ? { unsharded: [], configs: [] } : readTestScript(scripts);
    if (!exempt.includes(name)) problems.push(...script.unsharded.map((part) => `${name}: "${part}" runs without the shard helpers`));
    const onDisk = globSync("{,*/}vitest*.config.{ts,mts,js,mjs}", { cwd: directory, exclude: ["node_modules/**"] });
    for (const config of new Set([...script.configs, ...onDisk].map((file) => file.replaceAll("\\", "/")))) {
      const suite = `${name} ${config}`;
      suites.push(suite);
      const problem = existsSync(join(directory, config)) ? await shardSplitProblem(context, directory, config) : "does not exist";
      if (problem !== undefined) problems.push(`${suite} ${problem}`);
    }
  }
  assert.deepEqual(problems, []);
  for (const known of ["@cairn/core vitest.config.ts", "@cairn/corpus-core vitest.config.ts", "@cairn/corpus-core eval/vitest.config.ts", "@cairn/mcp vitest.config.ts"]) assert.ok(suites.includes(known), `not discovered: ${known}`);
});

void test("a test script or Vitest config that skips the shard helpers is reported", async (context) => {
  const runner = "node ../../scripts/run-package-tests.mts --test test/*.test.mts";
  assert.deepEqual(readTestScript({ test: `vitest run && pnpm more`, more: runner }), { unsharded: [], configs: ["vitest.config.ts"] });
  assert.deepEqual(readTestScript({ test: `node --test test/*.test.mts && ${runner}` }).unsharded, ["node --test test/*.test.mts"]);
  assert.throws(() => unshardedPackages("run: pnpm test"), /no longer has the sharded Windows test line/u);
  const root = vitestSuite(context, ["a", "b"]);
  writeFileSync(join(root, "plain.config.mjs"), 'export default { test: { include: ["src/**/*.test.ts"] } };\n');
  assert.equal(await shardSplitProblem(context, root, "plain.config.mjs"), "does not split its files with vitestShard");
  const helpers = pathToFileURL(resolve("scripts/run-package-tests.mts")).href;
  writeFileSync(join(root, "sharded.config.mjs"), `import { vitestShard } from "${helpers}";\nexport default { test: vitestShard(["src/**/*.test.ts"]) };\n`);
  assert.equal(await shardSplitProblem(context, root, "sharded.config.mjs"), undefined);
  assert.equal(process.env.CAIRN_TEST_SHARD?.includes("2/2") ?? false, false);
});

const cutOff = 'writeFileSync(join(process.env.NODE_V8_COVERAGE, "coverage-1-1700000000000-0.json"), "{\\"result\\":[");';

/** Runs one probe file through main() with coverage on; returns what the run left behind. */
function coverageRun(context: TestContext, body: string, runnerModule?: string) {
  const root = mkdtempSync(join(tmpdir(), "run-package-tests-coverage-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const source = ['import { writeFileSync } from "node:fs";', 'import { join } from "node:path";', 'import { after, describe, test } from "node:test";', body];
  writeFileSync(join(root, "probe.test.mts"), `${source.join("\n")}\n`);
  const environment: NodeJS.ProcessEnv = { ...process.env, CAIRN_COVERAGE_DIR: join(root, "coverage"), RUNNER_TEMP: join(root, "runner"), npm_package_name: "@cairn/coverage-probe" };
  for (const name of ["NODE_TEST_CONTEXT", "CAIRN_NIGHTLY_FAILURES_FILE", "CAIRN_TEST_SHARD"]) delete environment[name];
  context.mock.property(process, "env", environment);
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { written.push(String(chunk)); return write(chunk); });
  const reporter = new URL("./test-file-progress.mts", import.meta.url).href;
  // --import does not reach the node --test runner, but a reporter is loaded in it.
  const extra = runnerModule === undefined ? [] : [`--test-reporter=${pathToFileURL(join(root, "runner.mjs")).href}`, "--test-reporter-destination=stdout"];
  if (runnerModule !== undefined) writeFileSync(join(root, "runner.mjs"), runnerModule);
  const exit = main(["--test", `--test-reporter=${reporter}`, "--test-reporter-destination=stdout", ...extra, `${root.replaceAll("\\", "/")}/*.test.mts`], environment);
  const left = globSync("**/node-test.*", { cwd: join(root, "coverage") }).map((file) => basename(file)).sort();
  return { exit, left, printed: written.join("") };
}

void test("a cut-off coverage file leaves a green run green and says coverage was not measured", (context) => {
  const run = coverageRun(context, `void test("green", () => { ${cutOff} });`);
  assert.deepEqual([run.exit, run.left], [0, ["node-test.not-measured"]]);
  assert.match(run.printed, /^Coverage not measured: the tests passed, but the V8 coverage file coverage-1-1700000000000-0\.json was cut off/mu);
});

for (const [name, body] of [
  ["a failed test", `void test("cut", () => { ${cutOff} }); void test("red", () => { throw new Error("red"); });`],
  ["a crashed test file", `${cutOff} process.exit(3);`],
  ["a failed suite hook that no count shows", `describe("suite", () => { after(() => { throw new Error("hook"); }); test("cut", () => { ${cutOff} }); });`],
] as const) {
  void test(`a cut-off coverage file does not excuse ${name}`, (context) => {
    const run = coverageRun(context, body);
    assert.equal(run.exit, 1);
    assert.doesNotMatch(run.printed, /Coverage not measured/u);
    assert.ok(!run.left.includes("node-test.not-measured"));
  });
}

void test("a green run whose lcov file is empty with no cut-off coverage file stays red", (context) => {
  const run = coverageRun(context, 'void test("green", () => { writeFileSync(join(process.env.NODE_V8_COVERAGE, "coverage-1-1700000000000-0.json"), "{}"); });');
  assert.equal(run.exit, 1);
  assert.ok(!run.left.includes("node-test.not-measured"));
});

const guardUrl = new URL("./test-process-guard.mts", import.meta.url).href;
/** A runner module that loads the guard with its own folder, then fails it as `failure` says. */
const guardedRunner = (failure: string) => [
  'import { writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  "delete process.env.CAIRN_TEST_PROCESS_GUARD_DIR;",
  `const { failRun } = await import(${JSON.stringify(guardUrl)});`,
  failure,
  "export default async function* (source) { for await (const event of source) void event; }",
].join("\n");

for (const [name, failure] of [
  ["from its exit listener, after the verdict", 'writeFileSync(join(process.env.CAIRN_TEST_PROCESS_GUARD_DIR, "unowned.log"), "docker info\\n");'],
  ["before the verdict is written", "failRun();"],
] as const) {
  void test(`a cut-off coverage file does not excuse a guard failure in the runner ${name}`, (context) => {
    const run = coverageRun(context, `void test("green", () => { ${cutOff} });`, guardedRunner(failure));
    assert.deepEqual([run.exit, run.left.includes("node-test.not-measured")], [1, false]);
    assert.doesNotMatch(run.printed, /Coverage not measured/u);
  });
}

void test("a guard failure signed by a test child leaves the cut-off run excused", (context) => {
  const run = coverageRun(context, `void test("green", async () => { ${cutOff} (await import(${JSON.stringify(guardUrl)})).failRun(); process.exitCode = 0; });`);
  assert.deepEqual([run.exit, run.left], [0, ["node-test.not-measured"]]);
});

void test("a green verdict another process wrote is not green", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "run-package-tests-verdict-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const verdict = join(directory, "verdict.json");
  writeFileSync(verdict, JSON.stringify({ pid: 41, green: true }));
  assert.deepEqual([testsWereGreen(verdict, 41), testsWereGreen(verdict, 42)], [true, false]);
});
