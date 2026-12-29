import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { globSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  packagesFromSelection,
  packageTestFiles,
  emptyRun,
  parseTestCounts,
  renderHeader,
  renderRow,
  renderClosing,
  runLaunch,
  runPackages,
  reportPackages,
  parseArguments,
  type Ceiling,
  type RunOutput,
  type Launch,
} from "./package-task-report.mts";
import { macosTestPackages } from "./macos-test-packages.mts";
import { rerunFiles } from "./nightly-triage.mts";

const selection = JSON.stringify({
  tasks: [
    { task: "test", package: "@cairn/web", command: "vitest" },
    { task: "test", package: "@cairn/cli", command: "node --test" },
    { task: "test", package: "@cairn/contract", command: "node --test" },
    { task: "test", package: "@cairn/no-tests", command: "<NONEXISTENT>" },
    { task: "build", package: "@cairn/cli", command: "tsc" },
    { task: "typecheck", package: "@cairn/sidecar", command: "tsc --noEmit" },
  ],
});

void test("the selection yields packages with a real command for the task, minus exclusions", () => {
  assert.deepEqual(packagesFromSelection(selection, "test", new Set(["@cairn/web"])), ["@cairn/cli", "@cairn/contract"]);
  assert.deepEqual(packagesFromSelection(selection, "typecheck", new Set()), ["@cairn/sidecar"]);
  assert.deepEqual(packagesFromSelection(JSON.stringify({ tasks: [] }), "test", new Set()), []);
});

void test("--only keeps the named packages and refuses a name the selection does not run", () => {
  assert.deepEqual(packagesFromSelection(selection, "test", new Set(), new Set(["@cairn/cli"])), ["@cairn/cli"]);
  for (const name of ["@cairn/absent", "@cairn/no-tests"]) {
    assert.throws(() => packagesFromSelection(selection, "test", new Set(), new Set(["@cairn/cli", name])), /--only names no test task/u);
  }
  const base = ["--task", "test", "--selection", "selection.json", "--ceiling-minutes", "10", "--only", "@cairn/cli"];
  assert.doesNotThrow(() => parseArguments(base));
  assert.throws(() => parseArguments([...base, "--exclude", "@cairn/web"]), /cannot be combined/u);
});

const workspace = ["cli", "critic-harness", "notify"].map(name => ({ name: `@cairn/${name}`, directory: `packages/${name}`, dependencies: [] }));
const everyPackage = workspace.map(entry => entry.name);
const macosPullRequest = { GITHUB_EVENT_NAME: "pull_request", CAIRN_TEST_SELECTION: "pr" };

void test("a macOS pull request tests only changed packages, the one that started the job first", () => {
  const paths = ["packages/cli/src/index.ts", "packages/critic-harness/test/seat-launcher.test.mts", "docs/TESTING.md"];
  const tested = macosTestPackages(everyPackage, "test", macosPullRequest, "darwin", () => paths, () => workspace);
  assert.deepEqual(tested, ["@cairn/critic-harness", "@cairn/cli"]);
});

void test("an unreadable list of changed files fails the macOS pull request run", () => {
  assert.throws(() => macosTestPackages(everyPackage, "test", macosPullRequest, "darwin", () => null, () => workspace), /Cannot read the files this pull request changed/u);
});

void test("nightly, Linux, typecheck and pushes keep every package and never read the changed files", () => {
  const unread = (): never => assert.fail("read the changed files");
  for (const [task, environment, platform] of [
    ["test", { ...macosPullRequest, CAIRN_TEST_SELECTION: "nightly" }, "darwin"],
    ["test", macosPullRequest, "linux"],
    ["typecheck", macosPullRequest, "darwin"],
    ["test", { ...macosPullRequest, GITHUB_EVENT_NAME: "push" }, "darwin"],
  ] as const) {
    assert.deepEqual(macosTestPackages(everyPackage, task, environment, platform, unread, () => workspace), everyPackage);
  }
});

void test("a macOS trigger in a package without a test task passes with a warning that nothing was tested", () => {
  const tested = macosTestPackages(everyPackage, "test", macosPullRequest, "darwin", () => ["packages/plist-only/cairn.plist"], () => workspace);
  assert.deepEqual(tested, []);
  const run = emptyRun("test", true, false);
  assert.equal(run.code, 0);
  assert.match(run.stdout, /^::warning::.*macOS ran no tests/u);
  assert.match(run.summary, /macOS ran no tests/u);
});

void test("the report counts both the regular and serial Node test batches", () => {
  const output = "ℹ tests 8\nℹ pass 7\nℹ fail 0\nℹ cancelled 0\nℹ skipped 1\n"
    + "ℹ tests 3\nℹ pass 1\nℹ fail 2\nℹ cancelled 0\nℹ skipped 0\n";
  assert.deepEqual(parseTestCounts(output), { tests: 11, pass: 8, fail: 2, cancelled: 0, skipped: 1 });
});

void test("each package gets its own outcome, and a test run that counts no tests is not a pass", async () => {
  const runs = new Map<string, RunOutput>([
    ["@cairn/a", { exitCode: 0, timedOut: false, output: "ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\n" }],
    ["@cairn/b", { exitCode: 1, timedOut: false, output: "ℹ tests 3\nℹ pass 1\nℹ fail 2\n" }],
    ["@cairn/c", { exitCode: null, timedOut: true, output: "started\n" }],
    ["@cairn/d", { exitCode: 0, timedOut: false, output: "" }],
    ["@cairn/e", { exitCode: 0, timedOut: false, output: "ℹ tests 0\nℹ pass 0\n" }],
  ]);
  const reported: string[] = [];
  let now = 0;
  const runPackage = (packageName: string): Promise<RunOutput> => {
    now += 2_000;
    const run = runs.get(packageName);
    assert.ok(run);
    return Promise.resolve(run);
  };
  const results = await runPackages([...runs.keys()], runPackage, { requireTests: true, onResult: (result) => { reported.push(`${result.packageName} ${result.outcome}`); return Promise.resolve(); }, clock: () => now });
  assert.deepEqual(reported, ["@cairn/a passed", "@cairn/b failed", "@cairn/c timed out", "@cairn/d no tests", "@cairn/e no tests"]);
  assert.equal(
    renderHeader("test") + results.map(renderRow).join("") + renderClosing(results),
    [
      "### test by package",
      "",
      "| Package | Result | Tests | Pass | Fail | Cancelled | Skipped | Seconds |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| @cairn/a | passed | 2 | 2 | 0 | 0 | 0 | 2 |",
      "| @cairn/b | failed (exit 1) | 3 | 1 | 2 |  |  | 2 |",
      "| @cairn/c | timed out |  |  |  |  |  | 2 |",
      "| @cairn/d | no tests |  |  |  |  |  | 2 |",
      "| @cairn/e | no tests | 0 | 0 |  |  |  | 2 |",
      "",
      "1 of 5 passed.",
      "",
    ].join("\n"),
  );
});

const script = fileURLToPath(new URL("package-task-report.mts", import.meta.url));

const touchedLaunches = new Map<string, Launch>([
  ["@cairn/first", { command: "first", args: [], shell: false }],
  ["@cairn/second", { command: "second", args: [], shell: false }],
]);

async function runTouchedFixture(firstMinutes: number, firstExit = 0, timing: Parameters<typeof reportPackages>[2] = { budgetMinutes: 14 }, launches = touchedLaunches) {
  const minute = 60_000;
  let now = 0;
  let output = "";
  const launched: string[] = [];
  const ceilings: number[] = [];
  const expiredAt: number[] = [];
  let expiry: { at: number; expire: () => void } | undefined;
  const exit = await reportPackages(launches, "Touched nightly-only tests", timing, {
    requireTests: true,
    clock: () => now,
    write: (text) => { output += text; },
    ceilingFactory: (milliseconds) => (expire) => {
      ceilings.push(milliseconds / minute);
      expiry = { at: now + milliseconds, expire };
      return () => { expiry = undefined; };
    },
    launch: (launch, ceiling) => {
      launched.push(launch.command);
      let timedOut = false;
      const cancel = ceiling(() => { timedOut = true; });
      now += (launch.command === "first" ? firstMinutes : 1) * minute;
      if (launch.command !== "first" && expiry && now >= expiry.at) {
        expiredAt.push(now / minute);
        expiry.expire();
      }
      cancel();
      const exitCode = timedOut ? null : launch.command === "first" ? firstExit : 0;
      return Promise.resolve({ exitCode, timedOut, output: "tests 1\n" });
    },
  });
  return { launched, ceilings, expiredAt, output, exit };
}

void test("a two-package touched selection whose first package nearly fills the budget still runs the second with the time left", async () => {
  const result = await runTouchedFixture(13);
  assert.deepEqual(result.launched, ["first", "second"]);
  assert.deepEqual(result.ceilings, [14, 1]);
  assert.deepEqual(result.expiredAt, [14]);
  assert.match(result.output, /\| @cairn\/first \| passed \|/u);
  assert.match(result.output, /\| @cairn\/second \| timed out \|/u);
  assert.match(result.output, /@cairn\/second .*: timed out at the shared 14-minute budget/u);
  assert.equal(result.exit, 1);
});

void test("a package whose turn comes after the deadline is not started and fails the run", async () => {
  const result = await runTouchedFixture(14);
  assert.deepEqual(result.launched, ["first"]);
  assert.deepEqual(result.ceilings, [14]);
  assert.match(result.output, /\| @cairn\/first \| passed \|/u);
  assert.match(result.output, /\| @cairn\/second \| not started \|/u);
  assert.match(result.output, /@cairn\/second .*: not started \(shared 14-minute budget expired\)/u);
  assert.equal(result.exit, 1);
});

void test("a shared budget under a per-package ceiling still gives the package it cuts off, and every later one, a row", async () => {
  const three = new Map([...touchedLaunches, ["@cairn/third", { command: "third", args: [], shell: false }]]);
  const result = await runTouchedFixture(10, 0, { ceilingMinutes: 11, budgetMinutes: 11 }, three);
  assert.deepEqual(result.launched, ["first", "second"]);
  assert.deepEqual(result.ceilings, [11, 1]);
  assert.match(result.output, /@cairn\/second .*: timed out at the shared 11-minute budget/u);
  assert.match(result.output, /\| @cairn\/second \| timed out \|/u);
  assert.match(result.output, /\| @cairn\/third \| not started \|/u);
  assert.match(result.output, /\n1 of 3 passed\.\n/u);
  assert.equal(result.exit, 1);
  const ceilingOnly = await runTouchedFixture(1, 0, { ceilingMinutes: 11, budgetMinutes: 20 });
  assert.deepEqual(ceilingOnly.ceilings, [11, 11]);
  assert.equal(ceilingOnly.exit, 0);
});

void test("a package whose shard held none of its files passes, while an exit 0 that counted no tests still does not", async () => {
  const runs = new Map<string, RunOutput>([
    ["@cairn/empty", { exitCode: 0, timedOut: false, output: "CAIRN_TEST_SHARD_EMPTY 2/6\n" }],
    ["@cairn/quoted", { exitCode: 0, timedOut: false, output: "note: CAIRN_TEST_SHARD_EMPTY 2/6\n" }],
    ["@cairn/mixed", { exitCode: 0, timedOut: false, output: "CAIRN_TEST_SHARD_EMPTY 2/6\n Tests  3 passed (3)\n" }],
  ]);
  const results = await runPackages([...runs.keys()], (packageName) => Promise.resolve(runs.get(packageName)), { requireTests: true });
  assert.deepEqual(results.map((result) => result.outcome), ["empty shard", "no tests", "passed"]);
  assert.equal(renderClosing(results), "\n2 of 3 passed.\n");
});

/** `tests: null` is a run that never printed its closing counts. */
type PartRun = Readonly<{ files?: readonly string[]; exitCode?: number; tests?: number | null; fail?: number; timedOut?: boolean }>;

/** Runs one package split in two; each part answers with the files and counts given for it. */
async function runSplitFixture(first: PartRun, second: PartRun) {
  const files = ["test/a.test.mts", "test/b.test.mts"];
  const answers = new Map([["1/2", first], ["2/2", second]]);
  let output = "";
  let now = 0;
  const ceilings: number[] = [];
  const launches = new Map<string, Launch>([["@cairn/cli", {
    command: "pnpm", args: [], shell: false, env: { KEPT: "yes" }, split: { shards: [{ index: 1, total: 2 }, { index: 2, total: 2 }], files },
  }]]);
  const exit = await reportPackages(launches, "test", { ceilingMinutes: 10 }, {
    requireTests: true,
    clock: () => now,
    write: (text) => { output += text; },
    ceilingFactory: (milliseconds) => () => { ceilings.push(milliseconds / 60_000); return () => undefined; },
    launch: (launch, ceiling) => {
      ceiling(() => undefined)();
      assert.equal(launch.env?.KEPT, "yes");
      const part = answers.get(launch.env.CAIRN_TEST_SHARD!)!;
      now += 300_000;
      const timedOut = part.timedOut ?? false;
      const tests = part.tests === undefined ? 3 : part.tests;
      return Promise.resolve({
        exitCode: timedOut ? null : part.exitCode ?? 0, timedOut, output: "", ...(part.files === undefined ? {} : { finishedFiles: part.files }),
        counts: tests === null ? undefined : { tests, pass: tests - (part.fail ?? 0), fail: part.fail ?? 0, cancelled: 0, skipped: 0 },
      });
    },
  });
  return { exit, output, ceilings };
}

void test("a split package runs each part under its own ceiling and reports one row with the sums above a row per part", async () => {
  const result = await runSplitFixture({ files: ["test/a.test.mts"] }, { files: ["test/b.test.mts"] });
  assert.equal(result.exit, 0);
  assert.deepEqual(result.ceilings, [10, 10]);
  assert.ok(result.output.includes([
    "| @cairn/cli | passed | 6 | 6 | 0 | 0 | 0 | 600 |",
    "| @cairn/cli part 1 of 2 | passed | 3 | 3 | 0 | 0 | 0 | 300 |",
    "| @cairn/cli part 2 of 2 | passed | 3 | 3 | 0 | 0 | 0 | 300 |",
    "",
    "1 of 1 passed.",
  ].join("\n")), result.output);
});

void test("a split package is red when its parts did not finish every file exactly once, though every part passed", async () => {
  const cases: [PartRun, PartRun, string][] = [
    [{ files: ["test/a.test.mts"] }, { files: ["test/c.test.mts"] }, "test/b.test.mts finished in no part"],
    [{ files: ["test/a.test.mts", "test/b.test.mts"] }, { files: ["test/b.test.mts"] }, "test/b.test.mts finished more than once, in parts 1 and 2"],
    [{ files: ["test/a.test.mts"] }, {}, "the list of files that part 2 finished could not be read"],
  ];
  for (const [first, second, problem] of cases) {
    const result = await runSplitFixture(first, second);
    assert.equal(result.exit, 1, problem);
    assert.ok(result.output.includes(`@cairn/cli parts: ${problem}\n`), result.output);
    assert.match(result.output, /\| @cairn\/cli \| incomplete parts \|/u);
  }
});

void test("a part cut off by its ceiling leaves the package timed out, still runs the next part and names the files without a result", async () => {
  const result = await runSplitFixture({ files: [], timedOut: true, tests: null }, { files: ["test/b.test.mts"] });
  assert.equal(result.exit, 1);
  assert.ok(result.output.includes("| @cairn/cli | timed out |  |  |  |  |  | 600 |\n"), result.output);
  assert.match(result.output, /\| @cairn\/cli part 2 of 2 \| passed \|/u);
  assert.match(result.output, /@cairn\/cli parts: test\/a\.test\.mts finished in no part\n/u);
});

void test("a split package has no counts when one part has none, so it is red though every part ended with 0 and named its files", async () => {
  for (const tests of [null, 0]) {
    const result = await runSplitFixture({ files: ["test/a.test.mts"] }, { files: ["test/b.test.mts"], tests });
    assert.equal(result.exit, 1, String(tests));
    assert.ok(result.output.includes("| @cairn/cli | no tests |  |  |  |  |  | 600 |\n"), result.output);
  }
});

void test("the Nightly's second try runs a file that failed in one part once and explains the package's red with it", async (context) => {
  context.mock.method(process.stdout, "write", () => true);
  const { output } = await runSplitFixture({ files: ["test/a.test.mts"] }, { files: ["test/b.test.mts"], exitCode: 1, fail: 1 });
  assert.match(output, /\| @cairn\/cli \| failed \(exit 1\) \| 6 \| 5 \| 1 \|/u);
  const failure = "::group::@cairn/cli test\nTEST_FILE_FINISHED test/b.test.mts failed ms=5\ntest at test/b.test.mts:1:1\nAssertionError [ERR_ASSERTION]: wrong\n::endgroup::\n";
  const rerun: string[] = [];
  const result = await rerunFiles("macos", failure + output, (args) => { rerun.push(args.at(-1)!); return Promise.resolve({ code: 0, log: "" }); });
  assert.deepEqual(rerun, ["test/b.test.mts"]);
  assert.deepEqual(result.failures.map((entry) => [entry.file, entry.rerun?.outcome, entry.reason]), [["packages/cli/test/b.test.mts", "passed", undefined]]);
});

void test("the files a split package must finish are the ones its own test script names", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  assert.deepEqual(packageTestFiles("@cairn/cli", root).sort(), globSync("test/*.test.mts", { cwd: join(root, "packages/cli") }).map((file) => file.replaceAll("\\", "/")).sort());
  assert.throws(() => packageTestFiles("@cairn/absent", root), /not a workspace package/u);
});

void test("a failing touched file fails the step", async () => {
  const result = await runTouchedFixture(1, 1);
  assert.deepEqual(result.launched, ["first", "second"]);
  assert.match(result.output, /\| @cairn\/first \| failed \(exit 1\) \|/u);
  assert.match(result.output, /\| @cairn\/second \| passed \|/u);
  assert.equal(result.exit, 1);
});

function runScript(argumentList: readonly string[], summary: string, entrypoint = script, cwd = process.cwd()): Promise<{ code: number; stdout: string; stderr: string }> {
  const environment: NodeJS.ProcessEnv = { ...process.env, GITHUB_STEP_SUMMARY: summary, GITHUB_JOB: "windows", CI_RUNNER_ROUTES: "", RUNNER_NAME: "junction-fixture" };
  delete environment.NODE_TEST_CONTEXT;
  delete environment.RUNNER_TEMP;
  delete environment.CAIRN_TOUCHED_NIGHTLY_TESTS;
  // Keeps a run of this file inside a macOS pull request job from filtering the fixtures.
  delete environment.GITHUB_EVENT_NAME;
  return new Promise((resolve) => {
    execFile(process.execPath, [entrypoint, ...argumentList], { cwd, env: environment, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
}

void test("the command fails an empty selection unless told to expect one, and exits 2 on bad input", async () => {
  const directory = await mkdtemp(join(tmpdir(), "package-task-report-"));
  try {
    const empty = join(directory, "empty.json");
    const summary = join(directory, "summary.md");
    const linked = join(directory, "scripts");
    await symlink(fileURLToPath(new URL(".", import.meta.url)), linked, process.platform === "win32" ? "junction" : "dir");
    await writeFile(empty, JSON.stringify({ tasks: [] }));
    const fixed = ["--task", "test", "--selection", empty, "--ceiling-minutes", "1"];
    assert.equal((await runScript(fixed, summary, join(linked, "package-task-report.mts"))).code, 1);
    assert.equal((await runScript([...fixed, "--allow-empty"], summary)).code, 0);
    assert.equal(await readFile(summary, "utf8"), "### test by package\n\nNo package has a test task in the selection.\n\n".repeat(2));
    assert.equal((await runScript([...fixed, "--budget-minutes", "5", "--allow-empty"], summary)).code, 0);
    await writeFile(empty, "{}");
    const refused = await runScript(["--task", "test", "--selection", empty, "--ceiling-minutes", "1"], summary);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /no tasks list/u);
    assert.equal((await runScript(["--task", "test"], summary)).code, 2);
    const nightly = await runScript(["--touched-nightly-only", "--budget-minutes", "14"], summary);
    assert.equal(nightly.code, 2);
    assert.match(nightly.stderr, /No touched nightly-only test files selected/u);
    const oldNightly = await runScript(["--touched-nightly-only", "--ceiling-minutes", "14"], summary);
    assert.equal(oldNightly.code, 2);
    assert.match(oldNightly.stderr, /usage: --touched-nightly-only --budget-minutes/u);
    const budgetTask = await runScript([...fixed, "--budget-minutes", "0"], summary);
    assert.equal(budgetTask.code, 2);
    assert.match(budgetTask.stderr, /unknown or malformed argument --budget-minutes 0/u);
    const progress = await runScript([], summary, join(linked, "test-file-progress.mts"));
    assert.equal(progress.code, 1);
    assert.match(progress.stderr, /RUNNER_TEMP is not set/u);
    const runner = await runScript(["report"], summary, join(linked, "ci-runner.mts"));
    assert.equal(runner.code, 0);
    assert.ok((await readFile(summary, "utf8")).endsWith("CI runner: self-hosted: route job failed, using the fallback (runner junction-fixture)\n"));
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "@cairn/empty-report-fixture", private: true, packageManager: "pnpm@11.2.2", scripts: { test: "node --test --test-reporter=spec" } }));
    await writeFile(empty, JSON.stringify({ tasks: [{ task: "test", package: "@cairn/empty-report-fixture", command: "node --test --test-reporter=spec" }] }));
    const result = await runScript(["--task", "test", "--selection", empty, "--ceiling-minutes", "1"], summary, script, directory);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /no tests \| 0/u);
    assert.match(await readFile(summary, "utf8"), /0 of 1 passed/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const node = { command: process.execPath, shell: false } as const;
const neverExpires: Ceiling = () => () => undefined;

void test("the report keeps both batch summaries beyond the diagnostic output limit", async () => {
  const first = "ℹ tests 3\r\nℹ pass 2\r\nℹ fail 0\r\nℹ cancelled 0\r\nℹ skipped 1\r\n";
  const second = "ℹ tests 8\nℹ pass 8\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0";
  const child = String.raw`process.stdout.write(${JSON.stringify(first)});
    process.stderr.write('diagnostic text\n'.repeat(5000));
    process.stdout.write('verbose serial output\n'.repeat(3500));
    process.stdout.write(${JSON.stringify(second)});`;
  const run = await runLaunch({ ...node, args: ["-e", child] }, neverExpires, () => undefined);
  assert.equal(run.output.length, 65_536);
  assert.ok(!run.output.includes(first));
  const [result] = await runPackages(["@cairn/cli"], () => Promise.resolve(run), { requireTests: true });
  assert.equal(result?.outcome, "passed");
  assert.deepEqual(result?.counts, { tests: 11, pass: 10, fail: 0, cancelled: 0, skipped: 1 });
});

void test("a launch reports its exit code and output", async () => {
  const run = await runLaunch({ ...node, args: ["-e", "console.log('ℹ tests 1'); process.exit(3)"] }, neverExpires, () => undefined);
  assert.equal(run.exitCode, 3);
  assert.equal(run.timedOut, false);
  assert.equal(run.output, "ℹ tests 1\n");
  assert.deepEqual(run.finishedFiles, []);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
    return false;
  }
}

void test("an expired ceiling kills the launch and its child, and says it timed out", async () => {
  let expire: (() => void) | undefined;
  const ceiling: Ceiling = (onExpire) => {
    expire = onExpire;
    return () => undefined;
  };
  // The parent starts a grandchild that idles forever; the kill must take down both.
  const child = [
    "const { spawn } = require('node:child_process');",
    "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', windowsHide: true });",
    "console.log('started ' + grandchild.pid);",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  let grandchildPid: number | undefined;
  const run = await runLaunch({ ...node, args: ["-e", child] }, ceiling, (chunk) => {
    const match = /started (\d+)/u.exec(chunk);
    if (match?.[1] !== undefined && expire !== undefined) {
      grandchildPid = Number(match[1]);
      expire();
    }
  });
  assert.equal(run.timedOut, true);
  assert.notEqual(run.exitCode, 0);
  assert.ok(grandchildPid !== undefined);
  // A killed grandchild can linger as a zombie until init reaps it, so poll for it to go rather than check once.
  while (isAlive(grandchildPid)) await new Promise((resolve) => setTimeout(resolve, 10));
});

void test("a launch names the files its reporter finished, also behind text without a line end", async () => {
  const child = "process.stdout.write('TEST_FILE_FINISHED test/a.test.mts passed ms=5\\nloose textTEST_FILE_FINISHED test/b c.test.mts failed ms=7\\nTEST_FILE_STARTED test/d.test.mts\\n')";
  const run = await runLaunch({ ...node, args: ["-e", child] }, neverExpires, () => undefined);
  assert.deepEqual(run.finishedFiles, ["test/a.test.mts", "test/b c.test.mts"]);
});

void test("macOS queue tests include earlier bundle changes and use the full set when the base is missing", () => {
  const queue = { ...macosPullRequest, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/mergify/merge-queue/example", TURBO_SCM_BASE: "1".repeat(40) };
  const paths = ["packages/cli/src/index.ts", "packages/critic-harness/test/seat-launcher.test.mts"];
  const selection = (base: string, changed: string[]) => macosTestPackages(everyPackage, "test", { ...queue, TURBO_SCM_BASE: base }, "darwin", () => changed, () => workspace);
  assert.deepEqual(selection(queue.TURBO_SCM_BASE, paths), ["@cairn/critic-harness", "@cairn/cli"]);
  assert.deepEqual(selection("", []), everyPackage);
});
