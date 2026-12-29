#!/usr/bin/env node
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { readTestTimeout } from "./run-package-tests.mts";
import { TEST_FILE_DURATIONS_DIRECTORY } from "./test-file-progress.mts";
import { isMainModule } from "./main-module.mts";
import { repositoryPath } from "./test-file-junit.mts";

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const sendBudgetMilliseconds = 20_000;
const recordsPerRequest = 1_000;

type TestFileDuration = Readonly<{ file: string; durationMs: number; outcome: "passed" | "failed"; vitest?: boolean }>;
type RunContext = Readonly<{ platform: string; runner: string; runId: string; runAttempt: string; workflow: string; job: string; ceilingMs: number }>;
type Rows = { rows: TestFileDuration[]; unreadable: number };

/**
 * Vitest options that add its built-in junit report in CI, written where the send step reads it. Junit's
 * per-file time is the one vitest prints; suiteName carries the root its file names are relative to, and
 * Mergify CLI 2026.12.31 displays JUnit names as classname.name, so qualify the class with the package.
 * Vitest adds its github-actions reporter only when no reporters are configured, so it is listed here.
 */
export function vitestFileReport(suite: string, shard?: { include: readonly string[]; passWithNoTests?: boolean }): { reporters?: (string | [string, { suiteName: string; classnameTemplate: string }])[]; outputFile?: { junit: string } } {
  if (shard?.passWithNoTests === true && shard.include.length === 0) return {};
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp === undefined) return {};
  const packageName = (process.env.npm_package_name ?? basename(process.cwd())).replace(/[^A-Za-z0-9._-]/gu, "_");
  const annotations = process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : [];
  return {
    reporters: ["default", ...annotations, ["junit", { suiteName: process.cwd(), classnameTemplate: `${repositoryPath(process.cwd())}/{filename}` }]],
    outputFile: { junit: join(runnerTemp, TEST_FILE_DURATIONS_DIRECTORY, `${packageName}-${suite}-${String(process.pid)}.vitest.xml`) },
  };
}

function parsedRow(value: unknown): TestFileDuration | undefined {
  const candidate = value as Partial<TestFileDuration> | null;
  if (typeof candidate?.file !== "string" || !isAbsolute(candidate.file)) return undefined;
  const repositoryPath = relative(repositoryRoot, candidate.file);
  if (repositoryPath.startsWith("..") || isAbsolute(repositoryPath)) return undefined;
  if (typeof candidate.durationMs !== "number" || !Number.isFinite(candidate.durationMs) || candidate.durationMs < 0) return undefined;
  if (candidate.outcome !== "passed" && candidate.outcome !== "failed") return undefined;
  return { file: candidate.file, durationMs: Math.round(candidate.durationMs), outcome: candidate.outcome, vitest: candidate.vitest === true };
}

function readEntry(entry: string, text: string, keep: (value: unknown) => void): void {
  if (entry.endsWith(".jsonl")) {
    for (const line of text.split("\n").filter((candidate) => candidate.trim() !== "")) {
      let value: unknown;
      try { value = JSON.parse(line); } catch { value = undefined; }
      keep(value);
    }
    return;
  }
  if (!entry.endsWith(".vitest.xml")) return;
  const root = xmlAttributes(/<testsuites\s[^>]*>/u.exec(text)?.[0] ?? "").get("name");
  if (root === undefined || !isAbsolute(root)) throw new Error("junit report has no absolute suite root");
  for (const [tag] of text.matchAll(/<testsuite\s[^>]*>/gu)) {
    const attributes = xmlAttributes(tag);
    const name = attributes.get("name");
    const failed = Number(attributes.get("failures") ?? Number.NaN) + Number(attributes.get("errors") ?? Number.NaN);
    keep(name === undefined || Number.isNaN(failed) ? undefined
      : { file: resolve(root, name), durationMs: Number(attributes.get("time") ?? Number.NaN) * 1000, outcome: failed > 0 ? "failed" : "passed", vitest: true });
  }
}

// Vitest escapes every attribute value, so a start tag's quoted values never contain a quote or '>'.
function xmlAttributes(tag: string): Map<string, string> {
  const entities = new Map([["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["amp", "&"]]);
  return new Map([...tag.matchAll(/([A-Za-z]+)="([^"]*)"/gu)].map(([, key, value]) => [key!, value!.replace(/&(lt|gt|quot|apos|amp);/gu, (_entity, named: string) => entities.get(named)!)]));
}

/** Reads node:test rows and vitest junit reports; a malformed entry is counted, never sent. */
function readTestFileDurations(runnerTemp: string): Rows {
  const directory = join(runnerTemp, TEST_FILE_DURATIONS_DIRECTORY);
  let entries: string[];
  try {
    entries = readdirSync(directory).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rows: [], unreadable: 0 };
    throw error;
  }
  const result: Rows = { rows: [], unreadable: 0 };
  const keep = (value: unknown) => {
    const row = parsedRow(value);
    if (row === undefined) result.unreadable += 1;
    else result.rows.push(row);
  };
  for (const entry of entries) {
    try { readEntry(entry, readFileSync(join(directory, entry), "utf8"), keep); } catch { result.unreadable += 1; }
  }
  return result;
}

/** One log line per file, which the nightly summary reads; node:test prints its own times but Vitest files would be missing. */
export function testFileDurationLines(runnerTemp: string): string[] {
  const { rows, unreadable } = readTestFileDurations(runnerTemp);
  const lines = rows.map((row) => `TEST_FILE_DURATION ${row.vitest ? "vitest" : "node"} ${relative(repositoryRoot, row.file).replaceAll("\\", "/")} ms=${String(row.durationMs)}`);
  return unreadable === 0 ? lines : [...lines, `TEST_FILE_DURATIONS_UNREADABLE ${String(unreadable)}`];
}

/** The workspace package that owns a test file, read from its repository path. */
function packageOf(repositoryPath: string): string {
  const workspace = /^(?:packages|apps)\/([^/]+)\//u.exec(repositoryPath);
  return workspace ? `@cairn/${workspace[1]!}` : repositoryPath.split("/")[0]!;
}

function buildLogsPayload(rows: readonly TestFileDuration[], context: RunContext, timeUnixNano: string, root = repositoryRoot): object {
  const text = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const integer = (key: string, value: number) => ({ key, value: { intValue: String(value) } });
  const logRecords = rows.map((row) => {
    const file = relative(root, row.file).replaceAll("\\", "/");
    const packageName = packageOf(file);
    return {
      timeUnixNano, severityNumber: 9,
      body: { stringValue: `${packageName} ${file} ${row.outcome} ${String(row.durationMs)} ms` },
      attributes: [
        text("event.name", "ci.test_file"), text("package", packageName), text("file", file), text("outcome", row.outcome),
        text("platform", context.platform), text("runner_name", context.runner), text("run_id", context.runId), text("run_attempt", context.runAttempt),
        text("workflow", context.workflow), text("job", context.job),
        integer("duration_ms", row.durationMs), integer("ceiling_pct", Math.round((100 * row.durationMs) / context.ceilingMs)),
      ],
    };
  });
  return { resourceLogs: [{
    resource: { attributes: [text("service.name", "cairn-ci"), text("service.namespace", "trig-point/cairn")] },
    scopeLogs: [{ scope: { name: "test-file-telemetry" }, logRecords }],
  }] };
}

function otlpHeaders(configured: string | undefined): Record<string, string> | undefined {
  if (configured === undefined || configured.trim() === "") return undefined;
  const headers = new Map<string, string>();
  for (const entry of configured.split(",")) {
    const separator = entry.indexOf("=");
    if (separator < 1) return undefined;
    headers.set(entry.slice(0, separator).trim(), decodeURIComponent(entry.slice(separator + 1).trim()));
  }
  return Object.fromEntries(headers);
}

type Post = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number }>;

type SendResult = { line: string; exitCode: 0 | 1 };

/** Sends every recorded file and never throws; exit 1 means some recorded rows did not reach Grafana. */
export async function sendTestFileDurations(environment: NodeJS.ProcessEnv, post: Post = fetch, now = () => BigInt(Date.now()) * 1_000_000n): Promise<SendResult> {
  const result = (text: string, sentAll: boolean): SendResult => ({ line: `Test file durations: ${text}`, exitCode: sentAll ? 0 : 1 });
  try {
    if (environment.RUNNER_TEMP === undefined) return result("not sent, RUNNER_TEMP is not set", false);
    const { rows, unreadable } = readTestFileDurations(environment.RUNNER_TEMP);
    const skipped = unreadable > 0 ? `, ${String(unreadable)} unreadable entries skipped` : "";
    if (rows.length === 0) return result(`no test files recorded${skipped}`, unreadable === 0);
    const endpoint = environment.OTLP_TRACES_ENDPOINT ?? "";
    if (!/\/v1\/traces$/u.test(endpoint)) return result(`${String(rows.length)} files not sent, OTLP_TRACES_ENDPOINT is not a /v1/traces URL${skipped}`, false);
    const headers = otlpHeaders(environment.OTLP_HEADERS);
    if (headers === undefined) return result(`${String(rows.length)} files not sent, OTLP_HEADERS is missing or malformed${skipped}`, false);
    const context: RunContext = {
      platform: (environment.RUNNER_OS ?? process.platform).toLowerCase(), runner: environment.RUNNER_NAME ?? "unset",
      runId: environment.GITHUB_RUN_ID ?? "unset", runAttempt: environment.GITHUB_RUN_ATTEMPT ?? "unset",
      workflow: environment.GITHUB_WORKFLOW ?? "unset", job: environment.GITHUB_JOB ?? "unset", ceilingMs: readTestTimeout(),
    };
    const deadline = AbortSignal.timeout(sendBudgetMilliseconds);
    let sent = 0;
    for (let start = 0; start < rows.length; start += recordsPerRequest) {
      const batch = rows.slice(start, start + recordsPerRequest);
      const response = await post(endpoint.replace(/\/v1\/traces$/u, "/v1/logs"), {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(buildLogsPayload(batch, context, String(now()))), signal: deadline,
      });
      if (response.status < 200 || response.status > 299) return result(`sent ${String(sent)} of ${String(rows.length)} files, then HTTP ${String(response.status)}${skipped}`, false);
      sent += batch.length;
    }
    return result(`sent ${String(sent)} files to Grafana for run ${context.runId} attempt ${context.runAttempt}${skipped}`, unreadable === 0);
  } catch (error) {
    return result(`not sent, ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`, false);
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    for (const file of process.env.RUNNER_TEMP === undefined ? [] : testFileDurationLines(process.env.RUNNER_TEMP)) process.stdout.write(`${file}\n`);
  } catch (error) { process.stdout.write(`Test file durations could not be listed: ${String(error)}\n`); }
  const { line, exitCode } = await sendTestFileDurations(process.env);
  process.stdout.write(`${line}\n`);
  try {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  } catch { /* The line is already on stdout. */ }
  await emitHelperRun("test-file-telemetry.mts", started, exitCode, process.env);
  // An aborted fetch can leave a socket or DNS lookup open; sending must not hold the job.
  process.exit(exitCode);
}
