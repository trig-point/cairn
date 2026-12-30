import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TEST_FILE_DURATIONS_DIRECTORY } from "./test-file-progress.mts";
import { sendTestFileDurations, testFileDurationLines, vitestFileReport } from "./test-file-telemetry.mts";

const repository = resolve(".");
const environment = (runnerTemp: string): NodeJS.ProcessEnv => ({
  RUNNER_TEMP: runnerTemp, RUNNER_OS: "Windows", RUNNER_NAME: "runner-2", GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2",
  GITHUB_WORKFLOW: "CI", GITHUB_JOB: "windows", OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/otlp/v1/traces", OTLP_HEADERS: "Authorization=Basic%20abc",
});

function withDurations(files: Record<string, string>, check: (runnerTemp: string) => Promise<void>): Promise<void> {
  const runnerTemp = mkdtempSync(join(tmpdir(), "test-file-telemetry-"));
  mkdirSync(join(runnerTemp, TEST_FILE_DURATIONS_DIRECTORY));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(runnerTemp, TEST_FILE_DURATIONS_DIRECTORY, name), text);
  return check(runnerTemp).finally(() => rmSync(runnerTemp, { recursive: true, force: true }));
}

void test("node:test rows and a vitest report become one log event per file at the logs endpoint", () => withDurations({
  "node-test-1.jsonl": `${JSON.stringify({ file: join(repository, "packages/cli/test/run.test.mts"), durationMs: 120000, outcome: "failed" })}\n`,
  "_cairn_mcp-unit-2.vitest.xml": `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites name="${join(repository, "packages/mcp")}" tests="3" failures="0" errors="0" time="0.2504">\n<testsuite name="src/tools.test.ts" timestamp="2026-11-08T23:04:50.781Z" hostname="runner-2" tests="3" failures="0" errors="0" skipped="0" time="0.2504">`,
}, async (runnerTemp) => {
  const posts: { url: string; headers: Record<string, string>; body: string }[] = [];
  const sent = await sendTestFileDurations(environment(runnerTemp), (url, init) => { posts.push({ url, headers: init.headers, body: init.body }); return Promise.resolve({ status: 200 }); }, () => 7n);
  assert.deepEqual(sent, { line: "Test file durations: sent 2 files to Grafana for run 42 attempt 2", exitCode: 0 });
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.url, "http://127.0.0.1:4318/otlp/v1/logs");
  assert.equal(posts[0]!.headers.Authorization, "Basic abc");
  const [resourceLog] = (JSON.parse(posts[0]!.body) as { resourceLogs: { resource: unknown; scopeLogs: { logRecords: { attributes: { key: string; value: Record<string, string> }[]; body: unknown }[] }[] }[] }).resourceLogs;
  assert.deepEqual(resourceLog!.resource, { attributes: [{ key: "service.name", value: { stringValue: "cairn-ci" } }, { key: "service.namespace", value: { stringValue: "trig-point/cairn" } }] });
  const records = resourceLog!.scopeLogs[0]!.logRecords.map((record) => Object.fromEntries(record.attributes.map(({ key, value }) => [key, Object.values(value)[0]])));
  assert.deepEqual(records, [
    { "event.name": "ci.test_file", package: "@cairn/mcp", file: "packages/mcp/src/tools.test.ts", outcome: "passed", platform: "windows", runner_name: "runner-2", run_id: "42", run_attempt: "2", workflow: "CI", job: "windows", duration_ms: "250", ceiling_pct: "0" },
    { "event.name": "ci.test_file", package: "@cairn/cli", file: "packages/cli/test/run.test.mts", outcome: "failed", platform: "windows", runner_name: "runner-2", run_id: "42", run_attempt: "2", workflow: "CI", job: "windows", duration_ms: "120000", ceiling_pct: "80" },
  ]);
}));

void test("malformed rows are counted and never sent, and a rejected send exits 1", () => withDurations({
  "node-test-1.jsonl": `${JSON.stringify({ file: "test/relative.test.mts", durationMs: 5, outcome: "passed" })}\nnot json\n${JSON.stringify({ file: join(repository, "scripts/a.test.mts"), durationMs: 5, outcome: "passed" })}\n`,
  "_cairn_core-unit-3.vitest.xml": "<?xml version=\"1.0\" encoding=\"UTF-8\" ?>\n<testsuites",
}, async (runnerTemp) => {
  const bodies: string[] = [];
  const rejected = await sendTestFileDurations(environment(runnerTemp), (_url, init) => { bodies.push(init.body); return Promise.resolve({ status: 401 }); });
  assert.deepEqual(rejected, { line: "Test file durations: sent 0 of 1 files, then HTTP 401, 3 unreadable entries skipped", exitCode: 1 });
  assert.equal((JSON.parse(bodies[0]!) as { resourceLogs: { scopeLogs: { logRecords: unknown[] }[] }[] }).resourceLogs[0]!.scopeLogs[0]!.logRecords.length, 1);
  const missingHeaders = await sendTestFileDurations({ ...environment(runnerTemp), OTLP_HEADERS: "" }, () => assert.fail("must not send without headers"));
  assert.deepEqual(missingHeaders, { line: "Test file durations: 1 files not sent, OTLP_HEADERS is missing or malformed, 3 unreadable entries skipped", exitCode: 1 });
}));

void test("each recorded file prints one line naming its runner, and unreadable entries are counted", () => withDurations({
  "node-test-1.jsonl": `${JSON.stringify({ file: join(repository, "scripts/a.test.mts"), durationMs: 5, outcome: "passed" })}\nnot json\n`,
  "_cairn_mcp-unit-2.vitest.xml": `<testsuites name="${join(repository, "packages/mcp")}">\n<testsuite name="src/a.test.ts" failures="0" errors="0" time="0.25">`,
}, (runnerTemp) => {
  assert.deepEqual(testFileDurationLines(runnerTemp), ["TEST_FILE_DURATION vitest packages/mcp/src/a.test.ts ms=250", "TEST_FILE_DURATION node scripts/a.test.mts ms=5", "TEST_FILE_DURATIONS_UNREADABLE 1"]);
  return Promise.resolve();
}));

void test("Vitest puts the package's folder in front of its file names", (context) => {
  context.mock.property(process, "env", { ...process.env, RUNNER_TEMP: tmpdir() });
  const directory = resolve("packages/core");
  context.mock.method(process, "cwd", () => directory);
  const junit = vitestFileReport("unit").reporters?.find((reporter) => Array.isArray(reporter));
  assert.equal(junit?.[1].classnameTemplate, "packages/core/{filename}");
});


void test("an empty Vitest shard writes no JUnit report", (context) => {
  context.mock.property(process, "env", { ...process.env, RUNNER_TEMP: tmpdir() });
  const empty = { include: [], passWithNoTests: true };
  assert.equal(vitestFileReport("unit", empty).outputFile, undefined);
  assert.ok(vitestFileReport("unit", { include: ["src/example.test.ts"] }).outputFile?.junit);
});
