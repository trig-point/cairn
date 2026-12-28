#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { outside } from "../ci/outside-read.mts";
import { GITHUB_API_ORIGIN } from "../packages/contract/src/config.ts";
import { pinnedSecretMatches } from "../packages/corpus-core/src/redact.ts";
import { CAIRN_SOURCE_REPOSITORY } from "../packages/contract/src/config-values.ts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { ghApiJson, ghApiText, readPages } from "./ci-timing-report.mts";
import { recentRuns, type ActionRun } from "./ci-timing.mts";
import { parseCompletedFiles } from "./test-durations.mts";
import { readTestTimeout, testEnvironment } from "./run-package-tests.mts";
import { isMainModule } from "./main-module.mts";

type Execution = { code: number; log: string };
type Launch = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<Execution>;
export type Failure = { file: string; step?: string; reason?: string; assertion?: string | undefined; expected?: string | undefined; actual?: string | undefined; command?: string[];
  rerun?: { outcome: "passed" | "failed"; commit: string; machine: string } };
export type Job = { name: string; runner_name: string | null; conclusion: string | null;
  steps: { name: string; conclusion: string | null }[]; log: string; failures: Failure[]; reason?: string | undefined };
type NoTests = { summary: string; exitCode: 0 | 1 };
type Flake = { run: number; commit: string; fingerprint: string };
export type TriageInput = {
  run: number;
  commit: string;
  recentRuns: number[];
  commits: { sha: string; files: string[] }[] | null;
  register: Flake[];
  jobs: Job[];
  noTests?: NoTests;
};
type Proposal = { kind: "real" | "flake" | "infrastructure" | "incident"; cause: string; failures: Failure[]; touching: string[] };
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const marker = "NIGHTLY_TRIAGE_RESULT ";
const diagnosticMarker = "NIGHTLY_TEST_DIAGNOSTICS ";
const testJobs = new Set(["windows", "macos", "checks", "journeys"]);
const prerequisiteJobs = new Set(["select", "route"]);
// The nightly matrix: its job id is GITHUB_JOB inside a leg, and each leg is listed as "windows (<leg>)".
const windowsLegsId = "windows-legs";
const isWindowsLeg = (name: string): boolean => /^windows \(.+\)$/u.test(name);
const isTestJob = (name: string): boolean => testJobs.has(name) || isWindowsLeg(name);
/** The `windows` job only repeats the legs' result, so it is reported when no leg explains its failure. */
function withoutExplainedAggregate<T extends { name: string; conclusion: string | null }>(jobs: readonly T[]): T[] {
  const explained = jobs.some(job => isWindowsLeg(job.name) && job.conclusion !== null && !["success", "skipped"].includes(job.conclusion));
  return jobs.filter(job => !explained || job.name !== "windows");
}
type TestFailure = { file?: string; test?: string; error: string };
type FailureReport = { step: string; failures: unknown[] };
type CurrentJob = Omit<Job, "failures">;
type CurrentAttempt = { run: ActionRun; jobs: CurrentJob[]; noTests?: NoTests };

export function fingerprint(file: string, assertion: string): string {
  return `${file}: ${assertion}`.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu, "<time>")
    .replace(/(?:[A-Za-z]:(?:[\\/]+Users[\\/][^\s'"<>]*[\\/]+Temp|[\\/][^\s'"<>]*_temp)[\\/]+|\/(?:private\/)?(?:tmp|var\/folders)\/)[^\s'"<>]*/gu, "<temp>")
    .replace(/:\d{1,5}\b/gu, ":<port>");
}
export function failedFiles(log: string): string[] {
  const base = relative(root, process.cwd()).replaceAll("\\", "/");
  const files = parseCompletedFiles(log).filter((entry) => entry.outcome === "failed").map((entry) =>
    /^(scripts|packages|apps)\//u.test(entry.file) || !base ? entry.file : `${base}/${entry.file}`);
  const listed = log.split(/\r?\n/u).map((line) => line.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, "").trim()).filter((line) => /^(?:scripts|packages)\/\S+\.test\.mts$/u.test(line));
  let directory = relative(root, process.cwd()).replaceAll("\\", "/");
  for (const line of log.replaceAll("\\", "/").split(/\r?\n/u)) {
    const group = /(?:##\[group\]|::group::)@cairn\/([a-z0-9-]+) test/u.exec(line);
    if (group) directory = group[1] === "web" ? "apps/web" : `packages/${group[1]}`;
    const match = /(?:test at |FAIL\s+|\d+\) \[[^\]]+\] › )([^\s:]+\.(?:test|spec)\.[cm]?[jt]sx?)(?=[:\s]|$)/u.exec(line);
    if (match) {
      files.push(resolveFailureFile(match[1]!, directory, listed));
    }
    if (/(?:##\[endgroup\]|::endgroup::)/u.test(line)) directory = "";
  }
  return [...new Set(files)];
}
function resolveFailureFile(file: string, directory: string, listed: string[]): string {
  if (/^(scripts|packages|apps)\//u.test(file)) return file;
  if (directory) return `${directory}/${file}`;
  const candidates = listed.filter((candidate) => candidate.endsWith(`/${file}`));
  return candidates.length === 1 ? candidates[0]! : file;
}
function assertionEvidence(log: string, file: string): Pick<Failure, "assertion" | "expected" | "actual"> {
  const plain = log.replace(/^\d{4}-\d\d-\d\dT\S+\s/gmu, "").replaceAll("\\", "/");
  const local = file.replace(/^packages\/[^/]+\//u, "");
  const sections = plain.split(/(?=^test at )/mu).filter((section) => section.startsWith(`test at ${local}:`) || section.startsWith(`test at ${file}:`));
  const section = sections.find((entry) => entry.includes("AssertionError"));
  if (!section) return {};
  return { assertion: /AssertionError[^:]*:\s*(.+)/u.exec(section)?.[1],
    expected: /^\s*expected: (.+?),?$/mu.exec(section)?.[1]?.replace(/,$/u, ""),
    actual: /^\s*actual: (.+?),?$/mu.exec(section)?.[1]?.replace(/,$/u, "") };
}
export async function rerunFiles(job: string, log: string, launch: Launch = execute): Promise<{ failures: Failure[]; reason?: string }> {
  if (!testJobs.has(job) && job !== windowsLegsId) return { failures: [], reason: `${job} is not a rerunnable test job on main` };
  const failures: Failure[] = [];
  for (const [index, file] of failedFiles(log).entries()) {
    if (index >= 3) { failures.push({ file, reason: "rerun limit reached" }); continue; }
    if (!file.endsWith(".mts") || (file.startsWith("packages/journeys/") && !["harness.test.mts", "processes.test.mts", "gateway.test.mts", "gateway-supervisor.test.mts", "install-inventory.test.mts", "install-macos.test.mts", "install-macos-host-guest.test.mts", "install-member.test.mts", "install-macos-member.test.mts", "install-guests.test.mts", "install-windows-member.test.mts"].includes(file.split("/").at(-1)!))) {
      failures.push({ file, reason: "runner evidence is not classifiable" }); continue;
    }
    if (!assertionEvidence(log, file).assertion) { failures.push({ file, reason: "error or timeout evidence is not classifiable" }); continue; }
    if (!/^(?:scripts|(?:packages|apps)\/[a-z0-9-]+)\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file) || file.split("/").some((part) => part === ".." || part === ".")) {
      failures.push({ file }); continue;
    }
    const directory = file.startsWith("scripts/") ? root : resolve(root, file.split("/").slice(0, 2).join("/"));
    const local = relative(directory, resolve(root, file));
    const args = ["--import", pathToFileURL(resolve(root, "scripts/test-process-guard.mts")).href, "--experimental-test-module-mocks", "--test",
      `--test-timeout=${readTestTimeout()}`, "--test-reporter=spec", local];
    process.stdout.write(`\n${marker}${JSON.stringify({ failures: [{ file, step: process.argv[3], reason: "rerun pending" }] })}\n`);
    const result = await launch(args, directory, testEnvironment());
    failures.push({ file, ...assertionEvidence(log, file), command: ["node", ...args],
      rerun: { outcome: result.code === 0 ? "passed" : "failed", commit: process.env.GITHUB_SHA ?? "", machine: process.env.RUNNER_NAME ?? "" } });
    process.stdout.write(`\n${marker}${JSON.stringify({ failures: [{ ...failures.at(-1), step: process.argv[3] }] })}\n`);
  }
  failures.push(...packageSignals(log, failures).map((file) => ({ file, reason: "package failed without file evidence" })));
  return { failures };
}
function packageSignals(log: string, failures: Failure[]): string[] {
  return [...new Set([
    ...[...log.matchAll(/(@cairn\/[a-z0-9-]+) test: (?:exit ([1-9]\d*)|timed out[^\n]*)/gu)].map((match) => match[1]!),
    ...[...log.matchAll(/\|\s*(@cairn\/[a-z0-9-]+)\s*\|\s*([^|\n]+)\|/gu)].filter((match) => match[2]!.trim() !== "passed").map((match) => match[1]!),
  ])].filter((packageName) => {
    const rows = [...log.matchAll(/\|\s*(@cairn\/[a-z0-9-]+)\s*\|([^\n]+)/gu)].filter((match) => match[1] === packageName).map((match) => match[2]!.split("|").map((cell) => cell.trim()));
    const prefix = packageName === "@cairn/web" ? "apps/web/" : `packages/${packageName.slice("@cairn/".length)}/`;
    const classified = new Set(failures.filter((failure) => failure.file.startsWith(prefix) && failure.rerun && ["passed", "failed"].includes(failure.rerun.outcome)).map((failure) => failure.file));
    return rows.length === 0 || rows.some((cells) => !/^failed \(exit [1-9]\d*\)$/u.test(cells[0]!) || !/^[1-9]\d*$/u.test(cells[3] ?? "") || Number(cells[3]) !== classified.size)
      || [...log.matchAll(/(@cairn\/[a-z0-9-]+) test: (exit [1-9]\d*|timed out[^\n]*)/gu)].some((match) => match[1] === packageName && !rows.some((cells) => cells[0] === `failed (${match[2]})`));
  });
}
export function triage(input: TriageInput) {
  const proposals: Proposal[] = [];
  const notes: string[] = [];
  const unclassified: string[] = [];
  const register = input.register.filter((row) => input.recentRuns.slice(0, 7).includes(row.run));
  for (const job of withoutExplainedAggregate(input.jobs)) {
    if (job.reason) notes.push(`not rerun: ${job.name}: ${redactEvidence(job.reason)}`);
    if (job.conclusion === "success" || job.conclusion === "skipped") continue;
    const prerequisite = prerequisiteFailure(job);
    if (prerequisite) { unclassified.push(prerequisite); continue; }
    const step = job.steps.find((entry) => entry.conclusion === "failure")?.name ?? "runner unavailable";
    const cause = `${job.name}: ${step}`;
    if (job.conclusion !== "failure" && job.conclusion !== "cancelled") { unclassified.push(`${cause}: conclusion ${String(job.conclusion)}`); continue; }
    if (job.failures.length === 0) {
      if (parseCompletedFiles(job.log).length > 0 || failedFiles(job.log).length > 0) unclassified.push(`${cause}: test output has no rerun evidence`);
      else if (!job.runner_name || job.steps.length === 0) proposals.push({ kind: "infrastructure", cause, failures: [], touching: [] });
      else unclassified.push(`${cause}: no classifiable evidence`);
      continue;
    }
    classifyJob(input, job, step, register, proposals, unclassified);
  }
  const collapsed = input.commits && proposals.length > input.commits.length
    ? [{ kind: "incident" as const, cause: `Run ${input.run}: ${proposals.length} causes exceed ${input.commits.length} commits`,
      failures: proposals.flatMap((entry) => entry.failures), touching: [...new Set(proposals.flatMap((entry) => entry.touching))] }]
    : proposals;
  return { proposals: collapsed, register, unclassified, notes };
}
function classifyJob(input: TriageInput, job: Job, step: string, register: Flake[], proposals: Proposal[], unclassified: string[]): void {
  for (const failedStep of job.steps.filter((entry) => entry.conclusion !== "success" && entry.conclusion !== "skipped")) {
    if (failedStep.name === "Windows results" && failedStep.conclusion === "failure" && job.steps.some((entry) => entry.name !== failedStep.name && entry.conclusion === "failure")) continue;
    if (!job.failures.some((failure) => failure.step === failedStep.name)) unclassified.push(`${job.name}: ${failedStep.name}: no classifiable evidence`);
  }
  for (const signal of [...failedFiles(job.log), ...packageSignals(job.log, job.failures)]) {
    if (!job.failures.some((failure) => failure.file === signal && job.steps.some((entry) => entry.name === failure.step && entry.conclusion === "failure"))) {
      unclassified.push(`${job.name}: ${redactEvidence(signal)}: failure signal has no classified evidence`);
    }
  }
  for (const failure of job.failures) {
    const name = job.steps.find(entry => entry.name === failure.step)?.name;
    addFailure(input, job, failure, name ?? (failure.step ? redactEvidence(failure.step) : step), register, proposals, unclassified);
  }
}
function addFailure(input: TriageInput, job: Job, failure: Failure, step: string, register: Flake[], proposals: Proposal[], unclassified: string[]): void {
  if (!failure.file || !failure.assertion || failure.expected === undefined || failure.actual === undefined || !failure.command?.length
    || !failure.rerun || !["passed", "failed"].includes(failure.rerun.outcome) || failure.rerun.commit !== input.commit || !job.runner_name || failure.rerun.machine !== job.runner_name
    || input.commits === null) {
    unclassified.push(`${job.name}: ${redactEvidence(failure.file)}: ${redactEvidence(failure.reason ?? "missing or mismatched evidence")}`); return;
  }
  const key = fingerprint(failure.file, failure.assertion);
  if (failure.rerun.outcome === "passed") {
    if (!register.some((row) => row.run === input.run && row.fingerprint === key)) register.push({ run: input.run, commit: input.commit, fingerprint: key });
    if (!register.some((row) => row.fingerprint === key && row.commit !== input.commit)) return;
  }
  const kind = failure.rerun.outcome === "passed" ? "flake" : "real";
  const cause = kind === "flake" ? key : step;
  let proposal = proposals.find((entry) => entry.kind === kind && entry.cause === cause);
  if (!proposal) {
    proposal = { kind, cause, failures: [], touching: [] }; proposals.push(proposal);
  }
  proposal.failures.push(failure);
  const prefix = failure.file.split("/").slice(0, 2).join("/") + "/";
  proposal.touching = [...new Set([...proposal.touching, ...input.commits.filter((commit) => commit.files.some((path) => path.startsWith(prefix))).map((commit) => commit.sha)])];
}
function textFailureSubject(line: string, directory: string): Omit<TestFailure, "error"> | undefined {
  const match = /^FAIL\s+(.+?) (?:> (.+)|\[ .+ \])$/u.exec(line);
  if (!match?.[1]) return undefined;
  const file = resolveFailureFile(match[1].replaceAll("\\", "/"), directory, []);
  return match[2] ? { file, test: match[2] } : { file };
}

export function readTextFailures(log: string, cwd: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const directory = relative(root, cwd).replaceAll("\\", "/");
  let packageDirectory = directory;
  // Vitest prints one error for all subjects in a group.
  const pending: Omit<TestFailure, "error">[] = [];
  for (const rawLine of stripVTControlCharacters(log).split(/\r\n?|\n/u)) {
    const line = rawLine.trim();
    const group = /(?:##\[group\]|::group::)@cairn\/([a-z0-9-]+) test/u.exec(line)?.[1];
    if (group) {
      packageDirectory = group === "web" ? "apps/web" : `packages/${group}`;
      pending.length = 0;
    } else if (/(?:##\[endgroup\]|::endgroup::)/u.test(line)) {
      packageDirectory = directory;
      pending.length = 0;
    } else if (/^⎯*\[\d+\/\d+\]⎯+$/u.test(line)) {
      pending.length = 0;
      continue;
    }
    const subject = textFailureSubject(line, packageDirectory);
    if (subject) {
      pending.push(subject);
      continue;
    }
    if (!/^(?:(?:\w*Error|\w*Exception)(?: \[\w+\])?: .+|Test timeout of \d+ms exceeded\.)/u.test(line)) continue;
    for (const subject of pending.splice(0)) failures.push({ ...subject, error: line });
  }
  return failures;
}

type PlaywrightError = { message?: string; value?: string };
type PlaywrightSuite = { suites?: PlaywrightSuite[]; specs?: { file: string; title: string; tests: {
  status: string; results: { errors: PlaywrightError[] }[];
}[] }[] };

export function readPlaywrightFailures(report: string, cwd: string): TestFailure[] {
  const data = parseEvidence(report) as { config?: { rootDir: string }; suites?: PlaywrightSuite[]; errors?: PlaywrightError[] } | undefined;
  const failures: TestFailure[] = [];
  const directory = relative(root, data?.config?.rootDir ?? cwd).replaceAll("\\", "/");
  const message = (error: PlaywrightError | undefined) => error?.message ?? error?.value;
  const collection = message(data?.errors?.[0]);
  if (collection) failures.push({ error: collection });
  const visit = (suite: PlaywrightSuite): void => {
    for (const spec of suite.specs ?? []) {
      const failed = spec.tests.filter(test => test.status === "unexpected");
      const error = message(failed.flatMap(test => test.results.flatMap(result => result.errors))[0]);
      if (error) failures.push({ file: resolveFailureFile(spec.file.replaceAll("\\", "/"), directory, []), test: spec.title, error });
    }
    suite.suites?.forEach(visit);
  };
  data?.suites?.forEach(visit);
  return failures;
}

function parseEvidence(line: string): unknown {
  try { return JSON.parse(line) as unknown; } catch { return undefined; }
}

function isTestFailure(value: unknown): value is TestFailure {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Partial<TestFailure>;
  return typeof row.error === "string" && row.error.trim() !== "" && (row.file === undefined || typeof row.file === "string")
    && (row.test === undefined || (typeof row.test === "string" && typeof row.file === "string"));
}

async function runOriginalTests(step: string, args: string[]): Promise<Execution> {
  const playwright = args.some(argument => argument.replaceAll("\\", "/").endsWith("/@playwright/test/cli.js"));
  const directory = await mkdtemp(join(tmpdir(), "nightly-test-failures-")).catch(() => {
    process.stderr.write("Nightly test evidence folder unavailable\n");
    return undefined;
  });
  const evidenceFile = directory === undefined ? undefined : join(directory, "failures");
  const variable = playwright ? "PLAYWRIGHT_JSON_OUTPUT_FILE" : "CAIRN_NIGHTLY_FAILURES_FILE";
  const cwd = process.cwd();
  try {
    const original = await execute(args, cwd, evidenceFile === undefined ? process.env : { ...process.env, [variable]: evidenceFile });
    if (original.code !== 0) {
      const evidence = evidenceFile === undefined ? "" : readEvidenceFile(evidenceFile);
      const failures = playwright ? readPlaywrightFailures(evidence, cwd)
        : [...evidence.split("\n").map(parseEvidence).filter(isTestFailure), ...readTextFailures(original.log, cwd)];
      const reports = failures.length ? failures.map(({ error, file, test }) => [{
        error: firstLine(redactEvidence(error)), file: file && redactEvidence(file), test: test && redactEvidence(test),
      }]) : [[]];
      for (const entries of reports) process.stdout.write(`\n${diagnosticMarker}${JSON.stringify({ step, failures: entries })}\n`);
    }
    return original;
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => {
      process.stderr.write("Nightly test evidence cleanup failed\n");
    });
  }
}

function readEvidenceFile(path: string): string {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write("Nightly test evidence file unreadable\n");
    return "";
  }
}

async function execute(args: string[], cwd: string, env = process.env): Promise<Execution> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let log = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { log += chunk; process.stdout.write(chunk); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { log += chunk; process.stderr.write(chunk); });
    child.once("error", reject);
    child.once("close", (code, signal) => signal ? reject(new Error(`Test process ended with ${signal}`)) : done({ code: code ?? 1, log }));
  });
}
function isReportedFailure(job: CurrentJob): boolean {
  return (isTestJob(job.name) || prerequisiteJobs.has(job.name))
    && job.conclusion !== null && !["success", "skipped"].includes(job.conclusion);
}

function isFailedStep(step: CurrentJob["steps"][number]): boolean {
  return ["failure", "timed_out", "cancelled"].includes(step.conclusion ?? "");
}

function prerequisiteFailure(job: CurrentJob): string | undefined {
  if (!prerequisiteJobs.has(job.name) || !isReportedFailure(job)) return undefined;
  const step = job.steps.find(isFailedStep)?.name
    ?? (job.runner_name ? "no failed step reported" : "runner unavailable");
  return `${job.name}: ${step}: prerequisite did not pass (${job.conclusion})`;
}

function noTestOutcome(run: ActionRun, jobs: readonly CurrentJob[]): NoTests | undefined {
  // Beside its legs, the `windows` job runs no test itself.
  const hasLegs = jobs.some(job => isWindowsLeg(job.name));
  const suites = jobs.filter(job => isTestJob(job.name) && !(hasLegs && job.name === "windows"));
  const ran = suites.some(job => job.conclusion != null && job.conclusion !== "skipped"
    && (job.conclusion !== "cancelled" || job.runner_name));
  if (ran) return undefined;
  const cancelled = jobs.some(job => (isTestJob(job.name) || prerequisiteJobs.has(job.name))
    && job.conclusion === "cancelled");
  if (run.conclusion === "cancelled" || cancelled) {
    return { summary: "No test jobs ran. Nightly was cancelled.", exitCode: 1 };
  }
  const selectionPassed = jobs.some(job => job.name === "select" && job.conclusion === "success");
  if (selectionPassed && process.env.NIGHTLY_SKIP_REASON === "unchanged-main") {
    return { summary: "No test jobs ran. Main has not changed.", exitCode: 0 };
  }
  return { summary: "No test jobs ran.", exitCode: 1 };
}

async function collectCurrent(repository: string, runId: string): Promise<CurrentAttempt> {
  const run = await ghApiJson<ActionRun & { path: string }>(`repos/${repository}/actions/runs/${runId}`);
  if (run.path !== ".github/workflows/nightly.yml" || String(run.id) !== runId || run.head_branch !== "main" || !/^[a-f0-9]{40}$/u.test(run.head_sha)) throw new Error("Triage requires its own main nightly");
  const source = await readPages<CurrentJob & { id: number }>(`repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs");
  if (source.length === 0) throw new Error("Actions returned no jobs for this nightly");
  const jobs: CurrentJob[] = [];
  for (const job of source.filter(isReportedFailure)) {
    const logRead = isTestJob(job.name) && job.runner_name && job.steps.length > 0
      ? await outside(() => ghApiText(`repos/${repository}/actions/jobs/${job.id}/logs`, [], { allowEscapeSequences: true }))
      : undefined;
    const log = logRead?.kind === "found" ? logRead.value : "";
    const reason = logRead && !log.trim() ? "job log unavailable" : undefined;
    jobs.push({ ...job, log, reason });
  }
  const noTests = noTestOutcome(run, source);
  return { run, jobs, ...(noTests && { noTests }) };
}

function markerPayloads(log: string, prefix: string): string[] {
  return log.split(/\r?\n/u).map(line => line.replace(/^\d{4}-\d\d-\d\dT\S+\s/u, ""))
    .filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
}

export async function collect(repository: string, runId: string): Promise<TriageInput> {
  return completeInput(repository, await collectCurrent(repository, runId));
}

async function completeInput(repository: string, { run, jobs: currentJobs, noTests }: CurrentAttempt): Promise<TriageInput> {
  const previous = (await recentRuns(repository, "nightly.yml", ["branch=main", "status=completed"], 100)).filter((entry) => entry.id !== run.id && entry.created_at < run.created_at && entry.display_title === "Nightly" && entry.event === "schedule");
  const green = previous.find((entry) => entry.conclusion === "success");
  let commits: TriageInput["commits"] = null;
  if (green) {
    const range = await readPages<{ sha: string }>(`repos/${repository}/compare/${green.head_sha}...${run.head_sha}`, "commits");
    commits = [];
    for (const commit of range) {
      const files = await readPages<{ filename: string }>(`repos/${repository}/commits/${commit.sha}`, "files");
      commits.push({ sha: commit.sha, files: files.map((file) => file.filename) });
    }
  }
  const jobs = currentJobs.map(job => {
    const reports = markerPayloads(job.log, marker).map(line => JSON.parse(line) as { failures: Failure[] });
    return { ...job, failures: [...new Map(reports.flatMap(report => report.failures).map(failure => [`${failure.step}:${failure.file}`, failure])).values()] };
  });
  return { run: run.id, commit: run.head_sha, recentRuns: [run.id, ...previous.slice(0, 6).map((entry) => entry.id)],
    commits, register: [], jobs, ...(noTests && { noTests }) };
}
export function markdown(input: TriageInput, result: ReturnType<typeof triage>): string {
  return summaryIntro(input.run, input.jobs, input.noTests) + classificationMarkdown(input, result);
}

function firstLine(value: string): string {
  return (stripVTControlCharacters(value).split(/\r\n?|\n/u).find(text => text.trim()) ?? "").slice(0, 600);
}

const publicGithubEnv = new Set(`GITHUB_ACTION GITHUB_ACTION_PATH GITHUB_ACTION_REPOSITORY GITHUB_ACTIONS GITHUB_ACTOR GITHUB_ACTOR_ID
  GITHUB_API_URL GITHUB_BASE_REF GITHUB_ENV GITHUB_EVENT_NAME GITHUB_EVENT_PATH GITHUB_GRAPHQL_URL GITHUB_HEAD_REF GITHUB_JOB GITHUB_OUTPUT
  GITHUB_PATH GITHUB_REF GITHUB_REF_NAME GITHUB_REF_PROTECTED GITHUB_REF_TYPE GITHUB_REPOSITORY GITHUB_REPOSITORY_ID GITHUB_REPOSITORY_OWNER
  GITHUB_REPOSITORY_OWNER_ID GITHUB_RETENTION_DAYS GITHUB_RUN_ATTEMPT GITHUB_RUN_ID GITHUB_RUN_NUMBER GITHUB_SERVER_URL GITHUB_SHA
  GITHUB_STEP_SUMMARY GITHUB_TRIGGERING_ACTOR GITHUB_WORKFLOW GITHUB_WORKFLOW_REF GITHUB_WORKFLOW_SHA GITHUB_WORKSPACE`.split(/\s+/u));
const secretName = /(?:^|[^a-z0-9])(?:TOKEN|SECRET|KEY|PASSWORD|PASS|PIN|CREDENTIAL|AUTH)(?:$|[^a-z0-9])/iu;

function redactEvidence(value = "undefined"): string {
  const text = stripVTControlCharacters(value);
  const spans: { start: number; end: number }[] = pinnedSecretMatches(text);
  const secrets = Object.entries(process.env).flatMap(([name, entry]) =>
    entry !== undefined && !publicGithubEnv.has(name.toUpperCase()) && entry.length >= (secretName.test(name) ? 4 : 8) ? [entry] : []);
  for (const literal of new Set(secrets.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]))) {
    for (let start = text.indexOf(literal); start !== -1; start = text.indexOf(literal, start + 1)) {
      spans.push({ start, end: start + literal.length });
    }
  }
  for (const pattern of [/(\b(?:Bearer|Basic)\s+)([^\s,;]+)/giu, /(https?:\/\/)([^\s/@]+:[^\s/@]+)@/giu]) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index + match[1]!.length;
      spans.push({ start, end: start + match[2]!.length });
    }
  }
  const merged: typeof spans = [];
  for (const { start, end } of spans.sort((left, right) => left.start - right.start)) {
    const previous = merged.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else merged.push({ start, end });
  }
  return merged.reduceRight((output, { start, end }) => `${output.slice(0, start)}[redacted]${output.slice(end)}`, text);
}

function inlineDetails(value: string): string {
  const escaped = firstLine(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<code>${escaped}</code>`;
}

function isFailureReport(value: unknown): value is FailureReport {
  if (typeof value !== "object" || value === null) return false;
  const report = value as Partial<FailureReport>;
  return typeof report.step === "string" && report.step.trim() !== "" && Array.isArray(report.failures);
}

function jobDiagnostics(job: CurrentJob): string[] {
  const reports = markerPayloads(job.log, diagnosticMarker).map(parseEvidence).filter(isFailureReport);
  const lines = reports.flatMap(({ step, failures }) => {
    const name = job.steps.find(entry => entry.name === step)?.name ?? redactEvidence(step);
    const prefix = `- ${job.name} / ${inlineDetails(name)}`;
    const evidence = failures.filter(isTestFailure);
    if (evidence.length === 0) return [`${prefix} failed`];
    return evidence.map(row => {
      const file = row.file ? inlineDetails(redactEvidence(row.file)) : "";
      const subject = row.test ? `${file} / ${inlineDetails(redactEvidence(row.test))}` : ["Collection", file].filter(Boolean).join(" / ");
      return `${prefix} / ${subject}: ${inlineDetails(redactEvidence(row.error))}`;
    });
  });
  const reported = new Set(reports.map(report => report.step));
  const unavailable = job.reason ? " (job log unavailable)" : "";
  for (const step of job.steps) {
    if (isFailedStep(step) && !reported.has(step.name)) {
      lines.push(`- ${job.name} / ${inlineDetails(step.name)} failed${unavailable}`);
    }
  }
  const cause = job.runner_name ? inlineDetails(job.conclusion ?? "unknown") : "Runner unavailable";
  return lines.length ? lines : [`- ${job.name} / ${cause}${unavailable}`];
}

function summaryIntro(run: number, jobs: readonly CurrentJob[], noTests?: NoTests): string {
  const lines = withoutExplainedAggregate(jobs).filter(isReportedFailure).flatMap(jobDiagnostics);
  const outcome = noTests ? `${noTests.summary}\n\n` : "";
  return `# Nightly triage: ${run}\n\n${outcome}${lines.length ? `## Nightly failures\n\n${lines.join("\n")}\n\n` : ""}`;
}

function classificationMarkdown(input: TriageInput, result: ReturnType<typeof triage>, reported: readonly string[] = []): string {
  return [`Commit: ${input.commit}`, "Filing is disabled.",
    `Commits since last green: ${input.commits === null ? "unavailable" : input.commits.map((entry) => entry.sha).join(", ")}`,
    ...result.proposals.map((proposal) => `## Proposed ${proposal.kind}: ${proposal.kind === "flake" ? redactEvidence(proposal.cause) : proposal.cause}\nTouched package commits: ${proposal.touching.join(", ") || "none"}\n${proposal.failures.map((failure) => `- ${redactEvidence(failure.file)}\n  Command: ${redactEvidence(JSON.stringify(failure.command))}\n  Assertion: ${redactEvidence(failure.assertion)}\n  Expected: ${redactEvidence(failure.expected)}; actual: ${redactEvidence(failure.actual)}\n  Rerun: ${redactEvidence(JSON.stringify(failure.rerun))}`).join("\n")}`),
    ...result.register.filter((row) => row.run === input.run).map((row) => `Recorded flake: ${redactEvidence(row.fingerprint)}`),
    ...result.unclassified.filter(entry => !reported.includes(entry)).map(entry => `Unclassified: ${entry}`), ...result.notes,
    ...(!input.noTests && result.proposals.length === 0 && result.unclassified.length === 0 ? ["Nothing to file."] : [])].join("\n\n") + "\n";
}
async function stateRequest(repository: string, method: string, path: string, body?: unknown) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("Flake register requires GITHUB_TOKEN");
  const response = await fetch(`${process.env.GITHUB_API_URL?.trim() || GITHUB_API_ORIGIN}/repos/${repository}/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Flake register ${method} failed: HTTP ${response.status}`);
  return await response.json() as unknown;
}
export async function report(): Promise<number> {
  const repository = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  if (!repository || !runId || !process.env.GITHUB_STEP_SUMMARY) throw new Error("Missing nightly identity or summary path");
  const current = await collectCurrent(repository, runId);
  const prerequisites = current.jobs.map(prerequisiteFailure).filter(entry => entry !== undefined);
  const intro = summaryIntro(current.run.id, current.jobs, current.noTests);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, intro + prerequisites.map(entry => `Unclassified: ${entry}\n\n`).join(""));
  if (current.noTests) return prerequisites.length > 0 ? 1 : current.noTests.exitCode;
  const input = await completeInput(repository, current);
  let state: { sha?: string; content?: string };
  try { state = await ghApiJson(`repos/${repository}/contents/flake-register.json`, ["-f", "ref=ci-state"]); }
  catch (error) {
    if (!(error instanceof Error) || !/HTTP 404|status 1:.*404/u.test(error.message)) throw error;
    try { await ghApiJson(`repos/${repository}/git/ref/heads/ci-state`); }
    catch (missing) {
      if (!(missing instanceof Error) || !/HTTP 404|status 1:.*404/u.test(missing.message)) throw missing;
      await stateRequest(repository, "POST", "git/refs", { ref: "refs/heads/ci-state", sha: input.commit });
    }
    state = {};
  }
  if ((state.content === undefined) !== (state.sha === undefined)) throw new Error("Flake register response omitted content or sha");
  const decoded: unknown = state.content === undefined ? [] : JSON.parse(Buffer.from(state.content, "base64").toString("utf8"));
  if (!Array.isArray(decoded) || decoded.some((value: unknown) => {
    if (!value || typeof value !== "object") return true;
    const row = value as Record<string, unknown>;
    return !Number.isSafeInteger(row.run) || typeof row.commit !== "string" || typeof row.fingerprint !== "string";
  })) throw new Error("Malformed flake register");
  input.register = decoded as Flake[];
  const result = triage(input);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, classificationMarkdown(input, result, prerequisites));
  if (!state.sha || JSON.stringify(result.register) !== JSON.stringify(input.register)) {
    await stateRequest(repository, "PUT", "contents/flake-register.json", { message: `Record nightly ${input.run} flakes`, branch: "ci-state", ...(state.sha ? { sha: state.sha } : {}),
      content: Buffer.from(JSON.stringify(result.register) + "\n").toString("base64") });
  }
  return result.unclassified.length > 0 ? 1 : 0;
}
/** The runner reaches the checkout through a junction; scripts/main-module.mts resolves both paths. */
export function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean { return isMainModule(argv1, moduleUrl); }
if (isEntryPoint(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    if (process.argv[2] === "--execute") {
      const step = process.argv[3];
      const args = process.argv.slice(4);
      if (!step || !args.length) throw new Error("--execute requires a step and a Node entry point");
      const original = await runOriginalTests(step, args);
      const reruns = original.code === 0 ? { failures: [] } : await rerunFiles(process.env.GITHUB_JOB ?? "", original.log);
      process.stdout.write(`\n${marker}${JSON.stringify({ ...reruns, failures: reruns.failures.map((failure) => ({ ...failure, step })) })}\n`);
      process.exitCode = original.code;
    } else if (process.argv[2] === "--capture") {
      const input = await collect(process.env.GITHUB_REPOSITORY ?? CAIRN_SOURCE_REPOSITORY, process.argv[3]!);
      writeFileSync(process.argv[4]!, JSON.stringify(input) + "\n"); process.exitCode = 0;
    } else if (process.argv[2] === "--input") {
      const input = JSON.parse(readFileSync(process.argv[3]!, "utf8")) as TriageInput;
      const result = triage(input); process.stdout.write(markdown(input, result)); process.exitCode = result.unclassified.length > 0 ? 1 : input.noTests?.exitCode ?? 0;
    } else process.exitCode = await report();
  } catch (error) {
    const message = `Nightly triage failed: ${redactEvidence(error instanceof Error ? error.message : String(error))}`;
    process.stderr.write(`${message}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
    process.exitCode = 1;
  }
  await emitHelperRun("nightly-triage.mts", started, Number(process.exitCode ?? 0), process.env);
}
