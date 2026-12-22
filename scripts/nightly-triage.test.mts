import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import test from "node:test";
import { collect, isEntryPoint, fingerprint, failedFiles, rerunFiles, triage, markdown, readTextFailures, readPlaywrightFailures, report, type Failure, type TriageInput, type Job } from "./nightly-triage.mts";
import { testEnvironment } from "./run-package-tests.mts";

const captured = readFileSync(new URL("./fixtures/nightly-triage/windows.txt", import.meta.url), "utf8");
const windows: Omit<Job, "log" | "failures"> = JSON.parse(readFileSync(new URL("./fixtures/nightly-triage/windows.json", import.meta.url), "utf8")) as Omit<Job, "log" | "failures">;
const file = "packages/cli/test/corpus-init.test.mts";
const failure: Failure = { file, step: "Test by package", assertion: "cairn corpus init refused: CORPUS_TOOL_UNAVAILABLE: git", expected: "0", actual: "1",
  command: ["node", "--test", file], rerun: { outcome: "failed", commit: "b44b804533cc88b2b78575db293474e11bb73198", machine: windows.runner_name! } };
function input(): TriageInput {
  return { run: 41852438079, commit: failure.rerun!.commit, recentRuns: [41852438079, 41787311163],
    commits: [{ sha: failure.rerun!.commit, files: [file] }], register: [],
    jobs: [{ ...windows, log: captured, failures: [structuredClone(failure)] }] };
}

void test("a real failure includes captured assertion, rerun and relevant commits", () => {
  assert.deepEqual(failedFiles(captured), [file]);
  const result = triage(input());
  assert.equal(result.proposals[0]?.kind, "real");
  assert.equal(result.proposals[0]?.failures[0]?.expected, "0");
  assert.deepEqual(result.proposals[0]?.touching, [failure.rerun!.commit]);
  assert.equal(fingerprint(file, "at 2026-11-04T15:00:00Z http://localhost:1234 /tmp/abc/x"),
    fingerprint(file, "at 2026-11-05T16:00:00Z http://localhost:5678 /tmp/def/y"));
  assert.equal(fingerprint(file, "open D:\\a\\_temp\\cairn-abc\\x"), fingerprint(file, "open D:\\a\\_temp\\cairn-def\\y"));
  assert.equal(fingerprint(file, "open 'D:\\\\a\\\\_temp\\\\cairn-abc'"), fingerprint(file, "open 'D:\\\\a\\\\_temp\\\\cairn-def'"));
});
void test("a second flake on another commit within seven nightlies proposes once", () => {
  const source = input(); source.jobs[0]!.failures[0]!.rerun!.outcome = "passed";
  const first = triage(source);
  assert.deepEqual([first.register.length, first.proposals, first.unclassified], [1, [], []]);
  assert.match(markdown(source, first), /Recorded flake:/u);
  for (const [run, commit, expected] of [[41787311163, "older", ["flake"]], [41787311163, source.commit, []], [1, "older", []]] as const) {
    source.register = [{ run, commit, fingerprint: fingerprint(file, failure.assertion!) }];
    assert.deepEqual(triage(source).proposals.map(proposal => proposal.kind), expected);
  }
});
void test("a dead runner produces infrastructure keyed by job and step", () => {
  const source = input(); source.jobs = [{ name: "windows", runner_name: null, conclusion: "failure", steps: [], log: "", failures: [] }];
  const result = triage(source);
  assert.equal(result.proposals[0]?.kind, "infrastructure");
  assert.equal(result.proposals[0]?.cause, "windows: runner unavailable");
});
void test("one first failing step across many tests produces one cause", () => {
  for (const kind of ["real", "incident"] as const) {
    const source = input(), original = source.jobs[0]!;
    if (kind === "real") original.failures.push({ ...failure, file: "packages/cli/test/admit.test.mts" });
    else source.jobs.push({ ...original, name: "macos", steps: [{ name: "Different test step", conclusion: "failure" }], failures: [{ ...failure, step: "Different test step" }] });
    const result = triage(source);
    assert.deepEqual(result.proposals.map(proposal => proposal.kind), [kind]);
    if (kind === "real") assert.equal(result.proposals[0]?.failures.length, 2);
  }
});
void test("missing evidence stays unclassified instead of real or flake", () => {
  for (const field of ["commits", "assertion", "expected", "actual", "command", "rerun", "machine", "commit"]) {
    const source = input();
    if (field === "commits") source.commits = null;
    else if (field === "machine" || field === "commit") source.jobs[0]!.failures[0]!.rerun![field] = "wrong";
    else delete (source.jobs[0]!.failures[0] as unknown as Record<string, unknown>)[field];
    assert.equal(triage(source).unclassified.length, 1, field);
    assert.deepEqual(triage(source).proposals, [], field);
  }
});
void test("supported files rerun only once using their original package directory", async (context) => {
  const markers: string[] = [];
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { markers.push(String(chunk)); return true; });
  const calls: unknown[] = [];
  const result = await rerunFiles("windows", captured + captured, (...args) => { calls.push(args); return Promise.resolve({ code: 0, log: "passed" }); });
  assert.equal(calls.length, 1);
  // The rerun must see the same temp folders as the run that failed.
  assert.deepEqual((calls[0] as unknown[])[2], testEnvironment());
  assert.match(markers[0]!, /rerun pending/u);
  assert.match(markers[1]!, /"outcome":"passed"/u);
  assert.equal(result.failures[0]?.file, file);
  assert.equal(result.failures[0]?.rerun?.outcome, "passed");
  assert.equal(result.failures[0]?.expected, "0");
  assert.equal(result.failures[0]?.actual, "1");
  assert.equal((calls[0] as [string[]])[0][1], pathToFileURL(resolve("scripts/test-process-guard.mts")).href);
  assert.ok(markers.every((entry) => entry.startsWith("\nNIGHTLY_TRIAGE_RESULT ")));
  assert.equal((calls[0] as [string[], string])[1], resolve("packages/cli"));
  for (const name of ["install-inventory.test.mts", "install-macos.test.mts", "gateway-supervisor.test.mts"]) {
    const log = captured.replaceAll("\\", "/").replaceAll("@cairn/cli", "@cairn/journeys").replaceAll("packages/cli/test/corpus-init.test.mts", `packages/journeys/test/${name}`).replaceAll("test/corpus-init.test.mts", `test/${name}`);
    let reruns = 0;
    const variant = await rerunFiles("journeys", log, () => { reruns++; return Promise.resolve({ code: 0, log: "passed" }); });
    assert.equal(reruns, 1, name);
    assert.equal(variant.failures[0]?.rerun?.outcome, "passed");
  }
  const absent = await rerunFiles("macos-install", captured, () => assert.fail("unknown jobs must never rerun"));
  assert.match(absent.reason!, /macos-install.*not.*rerunnable/u);
  const skipped = { ...input(), jobs: [{ ...windows, name: "macos-install", log: "", failures: [], reason: absent.reason }] };
  assert.match(triage(skipped).notes.join("\n"), /not rerun.*macos-install/u);
  for (const log of ["::group::@cairn/core test\n FAIL src/example.test.ts\n", "::group::@cairn/journeys test\n  1) [chromium] › test/spawn-chat.test.mts:1:1\n", "test at packages/cli/test/error.test.mts:1:1\nError: thrown"]) {
    const variant = await rerunFiles("journeys", log, () => { assert.fail("unsupported runner must preserve original artifacts"); });
    assert.equal(variant.failures.length, 1); assert.match(variant.failures[0]!.reason!, /not classifiable/u);
  }
  for (const failedCount of [1, 2]) {
    const source = input(); source.jobs[0]!.log += `\n@cairn/cli test: exit 1\n| @cairn/cli | failed (exit 1) | 5 | 4 | ${failedCount} | | | 130 |\n`;
    source.jobs[0]!.failures[0]!.rerun!.outcome = "passed";
    const classified = triage(source);
    assert.equal(classified.unclassified.length === 0, failedCount === 1);
    if (failedCount === 1) assert.match(markdown(source, classified), /Recorded flake:[\s\S]*Nothing to file\./u);
    const variant = await rerunFiles("windows", source.jobs[0]!.log, () => Promise.resolve({ code: 0, log: "" }));
    assert.equal(variant.failures.some((entry) => entry.reason), failedCount !== 1);
  }
  for (const signal of ["| @cairn/empty | no tests |", "| @cairn/cli | failed |", "@cairn/cli test: exit 2", "| @cairn/cli | timed out |", "TEST_FILE_FINISHED packages/core/test/other.test.mts failed ms=1"]) {
    const source = input(); source.jobs[0]!.log += "\n" + signal;
    source.jobs[0]!.failures[0]!.rerun!.outcome = "passed";
    assert.ok(triage(source).unclassified.length > 0, signal);
    const variant = await rerunFiles("windows", source.jobs[0]!.log, () => Promise.resolve({ code: 0, log: "" }));
    assert.ok(variant.failures.some((entry) => entry.reason), signal);
  }
  const wide = Array.from({ length: 5 }, (_, index) => captured.replaceAll("corpus-init.test.mts", `case-${index}.test.mts`)).join("\n");
  let count = 0;
  const capped = await rerunFiles("windows", wide, () => { count++; return Promise.resolve({ code: 0, log: "" }); });
  const mixed = await rerunFiles("windows", captured + "\n@cairn/core test: timed out after 10 minutes", () => Promise.resolve({ code: 0, log: "" }));
  assert.match(mixed.failures.at(-1)!.reason!, /without file evidence/u);
  assert.equal(count, 3); assert.equal(capped.failures.filter((entry) => entry.reason === "rerun limit reached").length, 2);
});
void test("nightly persists flakes on ci-state and a repeated report writes nothing", async (context) => {
  const source = input(); const writes: string[] = []; let content: string | undefined; let unclassified = false; let installReads = 0;
  const directory = mkdtempSync(join(tmpdir(), "nightly-triage-")); context.after(() => rmSync(directory, { recursive: true, force: true }));
  context.mock.property(process, "env", { ...process.env, GITHUB_TOKEN: "fixture", GITHUB_REPOSITORY: "trig-point/cairn", GITHUB_RUN_ID: String(source.run),  GITHUB_STEP_SUMMARY: join(directory, "summary.md") });
  const run = { id: source.run, path: ".github/workflows/nightly.yml", run_attempt: 1, head_sha: source.commit, head_branch: "main", status: "completed", event: "schedule", display_title: "Nightly", created_at: "2026-11-04T00:00:00Z" };
  const originalFetch = globalThis.fetch; context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (url, options) => {
    const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname; const method = options?.method ?? "GET";
    let body: unknown; let status = 200;
    if (method !== "GET") { writes.push(path); assert.equal(typeof options?.body, "string"); if (path.includes("contents/")) content = (JSON.parse(options!.body as string) as { content: string }).content; body = {}; }
    else if (path.endsWith(`/runs/${source.run}`)) body = run;
    else if (path.includes("/workflows/install-runs.yml/")) { installReads++; body = { workflow_runs: [] }; }
    else if (path.endsWith("/runs")) body = { workflow_runs: [
      { ...run, id: 2, display_title: "Runner probe", head_sha: "probe", conclusion: "success", created_at: "2026-11-03T23:00:00Z" },
      { ...run, id: 3, event: "workflow_dispatch", head_sha: "partial", conclusion: "success", created_at: "2026-11-03T22:00:00Z" },
      { ...run, id: 1, head_sha: "previous", conclusion: "success", created_at: "2026-11-03T00:00:00Z" }] };
    else if (path.includes("/compare/")) { assert.ok(path.includes("/previous...")); body = { commits: [{ sha: source.commit }] }; }
    else if (path.includes("/commits/")) body = { files: [{ filename: file }] };
    else if (path.endsWith("/jobs")) body = { jobs: [{ name: "select", id: 8, conclusion: "success" },
      { ...windows, id: 9, ...(unclassified ? { conclusion: "timed_out" } : {}) },
      { name: "nightly-result", id: 10, runner_name: "fixture-linux", conclusion: "failure", steps: [{ name: "Fail when a test job did not pass", conclusion: "failure" }] }] };
    else if (path.endsWith("/10/logs")) return Promise.resolve(new Response("Process completed with exit code 1."));
    else if (path.endsWith("/logs")) { const passed = structuredClone(failure); passed.rerun!.outcome = "passed"; return Promise.resolve(new Response(captured + "NIGHTLY_TRIAGE_RESULT " + JSON.stringify({ failures: [passed] }))); }
    else if (path.includes("contents/") && content) body = { sha: "state-sha", content };
    else { status = 404; body = {}; }
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  assert.equal(await report(), 0);
  assert.equal(writes.length, 2);
  assert.match(readFileSync(join(directory, "summary.md"), "utf8"), /Recorded flake:/u);
  assert.doesNotMatch(readFileSync(join(directory, "summary.md"), "utf8"), /Skip unchanged main/u);
  assert.equal(installReads, 0, "Install workflow reads");
  assert.equal((JSON.parse(Buffer.from(content!, "base64").toString()) as unknown[]).length, 1);
  assert.equal(await report(), 0);
  assert.equal(writes.length, 2);
  unclassified = true; assert.equal(await report(), 1);
  content = Buffer.from('[{"run":"wrong"}]').toString("base64");
  await assert.rejects(report(), /Malformed flake register/u); assert.equal(writes.length, 2);
});

void test("Nightly reports when no test jobs ran", async context => {
  const directory = mkdtempSync(join(tmpdir(), "nightly-no-tests-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  context.mock.property(process, "env", { ...process.env, GITHUB_TOKEN: "fixture", GITHUB_REPOSITORY: "trig-point/cairn", GITHUB_RUN_ID: "42" });
  const originalFetch = globalThis.fetch; context.after(() => { globalThis.fetch = originalFetch; });
  const skipped = ["windows", "macos", "checks", "journeys"].map(name => ({ name, conclusion: "skipped" }));
  for (const [selection, conclusion, reason, exit, detail] of [
    ["success", null, "unchanged-main", 0, /No test jobs ran\. Main has not changed/u],
    ["success", "cancelled", "", 1, /No test jobs ran\. Nightly was cancelled/u],
    ["success", "failure", "", 1, /No test jobs ran/u],
    ["failure", "failure", "", 1, /No test jobs ran[\s\S]*select \/ <code>Skip unchanged main<\/code> failed[\s\S]*Unclassified: select: Skip unchanged main/u],
  ] as const) {
    const summary = join(directory, selection + "-" + conclusion + ".md");
    Object.assign(process.env, { GITHUB_STEP_SUMMARY: summary, NIGHTLY_SKIP_REASON: reason });
    const select = { name: "select", runner_name: "fixture-linux", conclusion: selection, steps: [{ name: "Skip unchanged main", conclusion: selection }] };
    globalThis.fetch = url => {
      const { pathname } = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      if (pathname.endsWith("/runs/42")) return Promise.resolve(Response.json({ id: 42, path: ".github/workflows/nightly.yml", run_attempt: 1, head_branch: "main", head_sha: "a".repeat(40), conclusion }));
      if (pathname.endsWith("/jobs")) return Promise.resolve(Response.json({ jobs: [...skipped, select, { name: "route", conclusion: "success" }] }));
      assert.fail("Unexpected request for a run with zero test jobs: " + pathname);
    };
    assert.equal(await report(), exit);
    const output = readFileSync(summary, "utf8");
    assert.match(output, detail);
    assert.doesNotMatch(output, /Nothing to file|job log unavailable/u);
  }
});

void test("a failed Windows leg is triaged from its file evidence and the windows job adds nothing to it", async context => {
  const source = input(); const passed = structuredClone(failure);
  context.mock.property(process, "env", { ...process.env, GITHUB_TOKEN: "fixture" });
  const run = { id: 42, path: ".github/workflows/nightly.yml", run_attempt: 1, head_sha: source.commit, head_branch: "main", created_at: "2026-11-04T00:00:00Z" };
  const jobs = [{ ...windows, id: 9, name: "windows (cli 3/6)" }, { id: 10, name: "windows", runner_name: "fixture-linux", conclusion: "failure", steps: [{ name: "Require every Windows leg", conclusion: "failure" }] }];
  const originalFetch = globalThis.fetch; context.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = url => {
    const { pathname } = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
    if (pathname.endsWith("/runs/42")) return Promise.resolve(Response.json(run));
    if (pathname.endsWith("/9/logs")) return Promise.resolve(new Response(captured + "NIGHTLY_TRIAGE_RESULT " + JSON.stringify({ failures: [passed] })));
    if (pathname.endsWith("/10/logs")) return Promise.resolve(new Response("Process completed with exit code 1."));
    if (pathname.endsWith("/jobs")) return Promise.resolve(Response.json({ jobs }));
    return Promise.resolve(Response.json({ workflow_runs: [] }));
  };
  const collected = await collect("trig-point/cairn", "42");
  collected.commits = source.commits;
  const result = triage(collected);
  assert.deepEqual(result.proposals.map(proposal => proposal.failures.map(entry => entry.file)), [[file]]);
  assert.deepEqual(result.unclassified, []);
  assert.doesNotMatch(markdown(collected, result), /Require every Windows leg/u);
});
void test("a windows job failure that no leg explains is still reported", () => {
  const source = input();
  source.jobs = [{ ...windows, name: "windows (cli 3/6)", conclusion: "success", log: "", failures: [] },
    { name: "windows", runner_name: "fixture-linux", conclusion: "failure", steps: [{ name: "Require every Windows leg", conclusion: "failure" }], log: "", failures: [] }];
  assert.deepEqual(triage(source).unclassified, ["windows: Require every Windows leg: no classifiable evidence"]);
});
void test("a Windows leg reruns its failed file", async context => {
  context.mock.method(process.stdout, "write", () => true);
  const result = await rerunFiles("windows-legs", captured, () => Promise.resolve({ code: 0, log: "" }));
  assert.equal(result.failures[0]?.rerun?.outcome, "passed");
});

void test("Vitest and Playwright name tests and preserve the first collection error", () => {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const vitest = "::group::@cairn/cli test\n\u001b[31mFAIL test\\a.test.mts > case A\u001b[0m\nFAIL test\\a.test.mts > case B\nAssertionError: first error\nError: later error\nFAIL test\\a.test.mts > truncated\n⎯⎯[2/3]⎯\nFAIL test\\b.test.mts [ test\\b.test.mts ]\nError: missing import";
  assert.deepEqual(readTextFailures(vitest, root), [
    { file: "packages/cli/test/a.test.mts", test: "case A", error: "AssertionError: first error" },
    { file: "packages/cli/test/a.test.mts", test: "case B", error: "AssertionError: first error" },
    { file: "packages/cli/test/b.test.mts", error: "Error: missing import" },
  ]);
  const spec = { file: "a.test.mts", title: "case A", tests: [{ status: "unexpected", results: [{ errors: [{ message: "Error: first error" }] }] }] };
  const reporter = JSON.stringify({ errors: [{ message: "TypeError: collection failed" }, { message: "No tests found" }], suites: [{ suites: [{ specs: [spec] }] }] });
  assert.deepEqual(readPlaywrightFailures(reporter, join(root, "packages/journeys/test")), [
    { error: "TypeError: collection failed" }, { file: "packages/journeys/test/a.test.mts", test: "case A", error: "Error: first error" },
  ]);
});

void test("Nightly writes original failures and failed steps before history or flake state", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "nightly-failures-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const summary = join(directory, "summary.md");
  const sentinel = "inert-env<&>fixture";
  const short = "z7Q!v9s";
  const shaped = ["gh", "p_", "X".repeat(36)].join("");
  context.mock.property(process, "env", { ...process.env, GITHUB_TOKEN: "fixture", GITHUB_REPOSITORY: "trig-point/cairn", GITHUB_RUN_ID: "42", GITHUB_STEP_SUMMARY: summary, GITHUB_SHA: failure.rerun!.commit,
    CAIRN_INERT_VALUE: sentinel, cai_fixture_PaSs: short, CAIRN_FIXTURE_FLAG: "true", CAIRN_COMMIT_MIRROR: failure.rerun!.commit, CAIRN_STEP_MIRROR: "Test by package" });
  const diagnostics = [{ file, test: "first original test", error: `Error: first <error> ${sentinel} ${shaped} ${short}` }, { file, test: "second original test", error: "Error: second error true" }];
  const jobs = [{ ...windows, id: 9, steps: [...windows.steps, { name: "Unmarked Windows step", conclusion: "failure" }] }, { ...windows, id: 10, name: "macos", steps: [{ name: "Set up job", conclusion: "failure" }] },
    { name: "select", runner_name: "fixture-linux", conclusion: "cancelled", steps: [{ name: "Skip unchanged main", conclusion: "cancelled" }] },
    { name: "route", runner_name: "fixture-linux", conclusion: "timed_out", steps: [{ name: "Route jobs", conclusion: "timed_out" }] },
    { ...windows, id: 11, name: "nightly-result", steps: [{ name: "Aggregate result", conclusion: "failure" }] }];
  const originalFetch = globalThis.fetch; context.after(() => { globalThis.fetch = originalFetch; });
  for (const unavailable of ["nightly.yml", "flake-register.json"]) {
    writeFileSync(summary, "");
    globalThis.fetch = (url) => {
      const { pathname } = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      if (pathname.includes(unavailable)) return Promise.resolve(new Response("", { status: 403 }));
      if (pathname.endsWith("/runs/42")) return Promise.resolve(Response.json({ id: 42, path: ".github/workflows/nightly.yml", run_attempt: 3, head_branch: "main", head_sha: "a".repeat(40) }));
      if (pathname.endsWith("/attempts/3/jobs")) return Promise.resolve(Response.json({ jobs }));
      if (pathname.endsWith("/jobs/9/logs")) return Promise.resolve(new Response(`NIGHTLY_TEST_DIAGNOSTICS malformed\nNIGHTLY_TEST_DIAGNOSTICS ${JSON.stringify({ step: "Test by package", failures: diagnostics })}\nNIGHTLY_TEST_DIAGNOSTICS {"step":"Run listed package test files","failures":[]}\nFAIL test/corpus-init.test.mts > rerun-only failure\nError: rerun error`));
      if (pathname.endsWith("/workflows/nightly.yml/runs")) return Promise.resolve(Response.json({ workflow_runs: [] }));
      return Promise.resolve(new Response("", { status: 404 }));
    };
    await assert.rejects(report(), /HTTP 403/u);
    const output = readFileSync(summary, "utf8");
    assert.match(output, /Unclassified: select: Skip unchanged main.*cancelled/u);
    assert.match(output, /Unclassified: route: Route jobs.*timed_out/u);
    assert.match(output, /corpus-init\.test\.mts.*first original test.*first &lt;error&gt;/u);
    assert.match(output, /corpus-init\.test\.mts.*second original test.*second error/u);
    assert.match(output, /Run listed package test files/u);
    assert.match(output, /macos.*Set up job/u);
    assert.doesNotMatch(output, /Aggregate result|rerun-only failure|rerun error/u);
    assert.ok(!output.includes("inert-env") && !output.includes(shaped), "summary contains unredacted fixture values");
    assert.match(output, /Unmarked Windows step/u);
    assert.ok(!output.includes(short), "summary leaked a seven-character secret");
    assert.match(output, /Test by package.*second error true/u);
  }
  const classification = input();
  classification.jobs[0]!.failures[0]!.assertion = `Classification ${sentinel} ${shaped} ${short} true`;
  const classified = markdown(classification, triage(classification));
  assert.ok(classified.includes(`Commit: ${process.env.GITHUB_SHA}`), "commit metadata was redacted");
  assert.ok(!classified.includes(short) && !classified.includes("inert-env"), "classification contains unredacted fixture values");
  assert.match(classified, /Assertion: Classification .* true/u);
});

void test("Nightly redacts the union of credential spans", context => {
  context.mock.property(process, "env", { CAIRN_TOKEN: "xxxx", CAIRN_KEY: "mN!_Q", CAIRN_PIN: "_QpZ", CAIRN_PASS: "y?!w" });
  const source = input();
  const shaped = ["gh", "p_", "A".repeat(17), "xxxx", "B".repeat(15)].join("");
  for (const [name, evidence, expected] of [
    ["token overlap", shaped, "[redacted]"], ["environment overlap", "mN!_QpZ", "[redacted]"],
    ["adjacent", "xxxxy?!w", "[redacted]"], ["no match", "True story: <original> true", "True story: <original> true"],
  ]) {
    source.jobs[0]!.failures[0]!.assertion = evidence;
    assert.ok(markdown(source, triage(source)).includes(`Assertion: ${expected}\n`), name);
  }
});

void test("Capture rejects a foreign workflow before reading jobs", async context => {
  const { collect } = await import("./nightly-triage.mts");
  const originalFetch = globalThis.fetch; context.after(() => { globalThis.fetch = originalFetch; });
  context.mock.property(process, "env", { ...process.env, GITHUB_TOKEN: "fixture" });
  globalThis.fetch = url => {
    const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
    assert.ok(path.endsWith("/runs/42"), "read beyond the run identity");
    return Promise.resolve(Response.json({ id: 42, run_attempt: 1, head_branch: "main", head_sha: "a".repeat(40), path: ".github/workflows/install-runs.yml" }));
  };
  await assert.rejects(collect("trig-point/cairn", "42"), /requires its own main nightly/u);
});

void test("every failed step and unknown conclusion requires evidence", () => {
  for (const otherFailure of [false, true]) {
    const source = input(); source.jobs[0]!.steps = windows.steps.filter((entry) => otherFailure || entry.name === "Windows results");
    source.jobs[0]!.failures = otherFailure ? source.jobs[0]!.failures : [];
    assert.equal(triage(source).unclassified.some((entry) => entry.includes("Windows results")), !otherFailure);
  }
  for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "neutral", null]) {
    const source = input(); source.jobs[0]!.conclusion = conclusion;
    source.jobs[0]!.failures = []; source.jobs[0]!.log = "TS2322: build failed";
    assert.ok(triage(source).unclassified.length > 0, String(conclusion));
    source.jobs[0]!.failures = [{ ...failure, rerun: { ...failure.rerun!, outcome: "passed" } }];
    source.jobs[0]!.steps.push({ name: "Typecheck by package", conclusion: "failure" });
    assert.match(triage(source).unclassified.join("\n"), conclusion === "failure" || conclusion === "cancelled" ? /Typecheck by package/u : /conclusion/u);
  }
});

void test("the entry check holds when the runner reaches the script through a junction", () => {
  const directory = mkdtempSync(join(tmpdir(), "nightly-triage-entry-"));
  try {
    const linked = join(directory, "scripts");
    symlinkSync(fileURLToPath(new URL(".", import.meta.url)), linked, process.platform === "win32" ? "junction" : "dir");
    const moduleUrl = new URL("./nightly-triage.mts", import.meta.url).href;
    assert.equal(isEntryPoint(join(linked, "nightly-triage.mts"), moduleUrl), true);
    assert.equal(isEntryPoint(join(linked, "package-task-report.mts"), moduleUrl), false);
    assert.equal(isEntryPoint(undefined, moduleUrl), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
