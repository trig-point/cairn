#!/usr/bin/env node
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { PreviousRun } from "./ci-nightly-run.mts";
import { isMainModule } from "./main-module.mts";

type CatchInput = { guard: string; file: string; line: number; shape: string };
type Run = { id: string; attempt: string; job: string };
export type CatchRecord = CatchInput & { version: 1; run: Run; telemetry: unknown };
type Attribute = { key: string; value: { stringValue?: string; intValue?: string } };
type Telemetry = { resourceLogs: { resource: { attributes: Attribute[] }; scopeLogs: { scope: { name: string }; logRecords: { timeUnixNano: string; severityNumber: number; body: { stringValue: string }; attributes: Attribute[] }[] }[] }[] };
type Manifest = { version: number; run: Run; scans: string[]; outcomes: string[]; complete: boolean; files: Record<string, string> };
const sinks = new AsyncLocalStorage<(record: CatchRecord) => void>();
const runIdentity = (): Run => ({ id: process.env.GITHUB_RUN_ID ?? "local", attempt: process.env.GITHUB_RUN_ATTEMPT ?? "local", job: process.env.GITHUB_JOB ?? "local" });
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
let repository: string | undefined;
let collectionWriteFailed = false;
export function withGuardCatchSink<TResult>(sink: (record: CatchRecord) => void, action: () => TResult): TResult {
  return sinks.run(sink, action);
}

export function recordGuardCatch(input: CatchInput, started = process.hrtime.bigint()): CatchRecord {
  const detail = { version: 1 as const, ...input, file: (isAbsolute(input.file) ? relative(process.cwd(), input.file) : input.file).replaceAll("\\", "/"), run: runIdentity() };
  const attribute = ([key, value]: [string, string | number]): object => ({ key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value } });
  const envelope: [string, string | number][] = [["duration_ms", Number((process.hrtime.bigint() - started) / 1_000_000n)], ["exit_code", 1]];
  if (process.env.CAIRN_RUN_ID) envelope.push(["run_id", process.env.CAIRN_RUN_ID]);
  if (repository === undefined && (sinks.getStore() || process.env.CAIRN_GUARD_RECORD_DIR)) {
    try { repository = basename(execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim()).replace(/\.git$/u, "") || "unset"; }
    catch { repository = "unset"; }
  }
  const machine = hostname().split(".")[0]!;
  const resourceFields: [string, string | number][] = [["service.name", "cairn-telemetry"], ["lane.id", process.env.CAIRN_LANE_ID ?? "unset"], ["agent.kind", process.env.CAIRN_AGENT_KIND ?? "unset"], ["repo", repository ?? "unset"], ["machine", machine], ["pane", process.env.CAIRN_PANE ?? "unset"]];
  const resource = { attributes: resourceFields.map(attribute) };
  const guardFields: [string, string | number][] = [["event.name", "cairn.guard_outcome"], ["guard.name", input.guard], ["outcome", "error"], ["comparand.base_ref", "none"], ["comparand.base_sha", "none"], ["transport", "direct"], ["control.result", "none"]];
  const log = (fields: [string, string | number][], body: string): object => ({ timeUnixNano: String(BigInt(Date.now()) * 1_000_000n), severityNumber: 9, body: { stringValue: body }, attributes: [...fields, ...envelope].map(attribute) });
  const record: CatchRecord = { ...detail, telemetry: { resourceLogs: [{ resource, scopeLogs: [{ scope: { name: input.guard }, logRecords: [log(guardFields, "Guard input could not be analyzed")] }] }] } };
  const sink = sinks.getStore();
  if (sink) sink(record);
  else if (process.env.CAIRN_GUARD_RECORD_DIR) {
    persistGuardFile(`${process.pid}.jsonl`, `${JSON.stringify(record)}\n`, true);
  }
  return record;
}

function persistGuardFile(name: string, content: string, append = false): void {
  const directory = process.env.CAIRN_GUARD_RECORD_DIR;
  if (!directory) return;
  try { (append ? appendFileSync : writeFileSync)(resolve(directory, name), content); }
  catch (error) {
    collectionWriteFailed = true;
    process.stderr.write(`Guard collection write failed: ${String(error)}\n${content}\n`);
    try { writeFileSync(resolve(directory, "recording-error"), "Collection lost a write\n"); }
    catch { process.stderr.write("Guard collection failure marker could not be written\n"); }
  }
}
export function completeGuardScan(scan: string): void {
  if (collectionWriteFailed) return;
  persistGuardFile(`${scan}.complete`, JSON.stringify({ version: 1, scan, run: runIdentity() }));
}

export function collectionManifest(directory: string, scans: string[], outcomes?: string[]): void {
  mkdirSync(directory, { recursive: true });
  if (outcomes === undefined && readdirSync(directory).length > 0) throw new Error("Guard collection directory is not empty");
  const files = Object.fromEntries(readdirSync(directory).filter(name => name.endsWith(".jsonl") || name.endsWith(".complete")).map(name => [name, digest(readFileSync(resolve(directory, name), "utf8"))]));
  const complete = !readdirSync(directory).includes("recording-error") && outcomes !== undefined && scans.length === outcomes.length && outcomes.every(outcome => outcome === "success" || outcome === "failure") && scans.every(scan => Object.hasOwn(files, `${scan}.complete`));
  writeFileSync(resolve(directory, "manifest.json"), JSON.stringify({ version: 1, run: runIdentity(), scans, outcomes, complete, files }));
}

export function readCatchCollection(directory: string): { manifest: Manifest; records: CatchRecord[] } {
  const manifest = JSON.parse(readFileSync(resolve(directory, "manifest.json"), "utf8")) as Manifest;
  if (manifest.version !== 1 || manifest.complete !== true || !validRun(manifest.run) || !Array.isArray(manifest.scans) || manifest.scans.length === 0 || manifest.scans.some(scan => typeof scan !== "string" || !scan) || new Set(manifest.scans).size !== manifest.scans.length || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) throw new Error("Missing or incomplete guard collection");
  if (JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify(["manifest.json", ...Object.keys(manifest.files)].sort())) throw new Error("Unexpected or missing collection files");
  const records: CatchRecord[] = [];
  if (!Array.isArray(manifest.outcomes) || manifest.outcomes.length !== manifest.scans.length || manifest.outcomes.some(outcome => outcome !== "success" && outcome !== "failure") || manifest.scans.some(scan => !Object.hasOwn(manifest.files, `${scan}.complete`))) throw new Error("Missing or incomplete guard scan outcomes");
  for (const [name, hash] of Object.entries(manifest.files)) {
    if ((!/^\d+\.jsonl$/u.test(name) && !manifest.scans.some(scan => name === `${scan}.complete`)) || typeof hash !== "string") throw new Error("Invalid guard record filename or hash");
    const content = readFileSync(resolve(directory, name), "utf8");
    if (digest(content) !== hash) throw new Error("Missing or damaged guard records");
    if (name.endsWith(".complete")) {
      validateCompletion(content, name, manifest);
      continue;
    }
    if (!content.endsWith("\n")) throw new Error("Missing or damaged guard records");
    for (const line of content.slice(0, -1).split("\n")) {
      const record = JSON.parse(line) as CatchRecord;
      if (!record || record.version !== 1 || typeof record.guard !== "string" || !record.guard || typeof record.file !== "string" || !record.file || isAbsolute(record.file) || /^[a-z]:/iu.test(record.file) || record.file.includes("\\") || record.file.split("/").includes("..") || !Number.isSafeInteger(record.line) || record.line < 1 || typeof record.shape !== "string" || !record.shape || !validTelemetry(record) || !validRun(record.run) || !sameRun(record.run, manifest.run)) throw new Error("Malformed guard catch record");
      records.push(record);
    }
  }
  return { manifest, records };
}
function validateCompletion(content: string, name: string, manifest: Manifest): void {
  const marker = JSON.parse(content) as { version: number; scan: string; run: Run };
  if (marker.version !== 1 || name !== `${marker.scan}.complete` || !validRun(marker.run) || !sameRun(marker.run, manifest.run)) throw new Error("Invalid guard completion marker");
}
function validRun(run: Run): boolean {
  return !!run && [run.id, run.attempt, run.job].every(value => typeof value === "string" && value.trim().length > 0);
}
function validTelemetry(record: CatchRecord): boolean {
  try {
    const payload = record.telemetry as Telemetry;
    const resource = payload.resourceLogs[0]!;
    const scope = resource.scopeLogs[0]!;
    const log = scope.logRecords[0]!;
    const attributes = new Map(log.attributes.map(attribute => [attribute.key, attribute.value]));
    const identities = new Map(resource.resource.attributes.map(attribute => [attribute.key, attribute.value.stringValue]));
    return payload.resourceLogs.length === 1 && resource.scopeLogs.length === 1 && scope.logRecords.length === 1 && scope.scope.name === record.guard
      && log.severityNumber === 9 && /^\d+$/u.test(log.timeUnixNano) && typeof log.body.stringValue === "string"
      && ["service.name", "lane.id", "agent.kind", "repo", "machine", "pane"].every(key => typeof identities.get(key) === "string" && !!identities.get(key))
      && identities.get("service.name") === "cairn-telemetry"
      && [["event.name", "cairn.guard_outcome"], ["guard.name", record.guard], ["outcome", "error"], ["comparand.base_ref", "none"], ["comparand.base_sha", "none"], ["transport", "direct"], ["control.result", "none"]].every(([key, value]) => attributes.get(key!)?.stringValue === value)
      && attributes.get("exit_code")?.intValue === "1" && /^\d+$/u.test(attributes.get("duration_ms")?.intValue ?? "invalid");
  } catch { return false; }
}
function sameRun(left: Run, right: Run): boolean {
  return left.id === right.id && left.attempt === right.attempt && left.job === right.job;
}
function writeSummary(text: string): void {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  if (process.env.GUARD_REPORT_PATH) {
    mkdirSync(dirname(process.env.GUARD_REPORT_PATH), { recursive: true });
    appendFileSync(process.env.GUARD_REPORT_PATH, text);
  }
}
type GuardJob = { job: string; attempt: number; skipped: boolean };
export async function readGuardJob(apiBase: string | undefined, repository: string, token: string, run: number, request: typeof fetch = fetch): Promise<GuardJob | undefined> {
  if (!apiBase?.trim()) throw new Error("Missing Actions API base");
  const jobs: { name: string; run_attempt: number; status: string; conclusion: string }[] = [];
  for (let page = 1; ; page += 1) {
    const response = await request(`${apiBase.replace(/\/+$/u, "")}/repos/${repository}/actions/runs/${run}/jobs?filter=all&per_page=100&page=${page}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" } });
    if (!response.ok) throw new Error(`Nightly jobs unavailable: HTTP ${response.status}`);
    const result = await response.json() as { total_count: number; jobs: typeof jobs };
    if (!Array.isArray(result.jobs) || !Number.isSafeInteger(result.total_count) || result.total_count < 0) throw new Error("Invalid nightly jobs response");
    jobs.push(...result.jobs);
    if (jobs.length >= result.total_count) break;
    if (result.jobs.length < 100) throw new Error("Nightly jobs stopped before total_count");
  }
  jobs.sort((left, right) => right.run_attempt - left.run_attempt);
  const collector = jobs.find(job => job.name === "guard-checks") ?? jobs.find(job => job.name === "checks");
  if (!collector || !Number.isSafeInteger(collector.run_attempt) || collector.run_attempt < 1 || collector.status !== "completed" || !["success", "failure", "skipped"].includes(collector.conclusion)) return undefined;
  return { job: collector.name, attempt: collector.run_attempt, skipped: collector.conclusion === "skipped" };
}
type Missing = { missing: string };
export async function previousNightly(runs: PreviousRun[], current: number, branch: string, readCollector: (run: number) => Promise<GuardJob | undefined>, firstRunAllowed = false): Promise<(PreviousRun & { job: string; attempt: number; skipped: number[] }) | Missing> {
  const skipped: number[] = [];
  const earlier = runs.filter(run => run.id < current && run.head_branch === branch && run.display_title === "Nightly" && run.status === "completed" && run.conclusion !== "cancelled").sort((left, right) => right.id - left.id);
  if (earlier.length === 0 && firstRunAllowed) return { missing: `no earlier Nightly on ${branch}` };
  for (const previous of earlier) {
    const collector = await readCollector(previous.id);
    if (!collector || collector.skipped) { skipped.push(previous.id); continue; }
    return { ...previous, job: collector.job, attempt: collector.attempt, skipped };
  }
  throw new Error(`No previous nightly baseline; skipped checks: ${skipped.join(", ") || "none"}`);
}
/** Only a dispatched run on a branch other than the default may start without a baseline. */
export async function findBaseline(env: Record<string, string | undefined>, request: typeof fetch = fetch): Promise<Missing | { run: number; previousJob: string; previousAttempt: number; currentJob: string; currentAttempt: number; skipped: number[] }> {
  const { readNightlyHistory } = await import("./ci-nightly-run.mts");
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_RUN_ID, GITHUB_REF_NAME, GITHUB_EVENT_NAME, DEFAULT_BRANCH } = env;
  if (!GITHUB_REPOSITORY || !GITHUB_TOKEN || !GITHUB_RUN_ID || !GITHUB_REF_NAME || !GITHUB_EVENT_NAME) throw new Error("Missing nightly comparison environment");
  const dispatched = GITHUB_EVENT_NAME === "workflow_dispatch";
  if (dispatched && !DEFAULT_BRANCH) throw new Error("Missing default branch for a dispatched nightly");
  const runs = await readNightlyHistory(GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN, request);
  const readCollector = (run: number) => readGuardJob(GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN, run, request);
  const previous = await previousNightly(runs, Number(GITHUB_RUN_ID), GITHUB_REF_NAME, readCollector, dispatched && GITHUB_REF_NAME !== DEFAULT_BRANCH);
  if ("missing" in previous) return previous;
  const current = await readCollector(Number(GITHUB_RUN_ID));
  if (current?.job !== "guard-checks" || current.skipped) throw new Error("Current nightly guard collection missing, incomplete or skipped");
  return {
    run: previous.id,
    previousJob: previous.job,
    previousAttempt: previous.attempt,
    currentJob: current.job,
    currentAttempt: current.attempt,
    skipped: previous.skipped,
  };
}
export function compareGuardCollections(current: ReturnType<typeof readCatchCollection>, previous: ReturnType<typeof readCatchCollection>, currentRun: Run, previousRun: Run): ReturnType<typeof compareGuardCatches> {
  const retiredLineScan = !current.manifest.scans.includes("lines") && previous.manifest.scans.includes("lines");
  const previousScans = retiredLineScan ? previous.manifest.scans.filter(scan => scan !== "lines") : previous.manifest.scans;
  if (!sameRun(current.manifest.run, currentRun) || !sameRun(previous.manifest.run, previousRun) || JSON.stringify(current.manifest.scans) !== JSON.stringify(previousScans)) throw new Error("Guard baseline run or scan coverage differs");
  return compareGuardCatches(current.records, previous.records);
}

export function compareGuardCatches(current: CatchRecord[], previous: CatchRecord[]): { text: string; failed: boolean } {
  const key = (record: CatchRecord): string => JSON.stringify([record.guard, record.file, record.shape]);
  const before = new Map<string, number>();
  const now = new Map<string, { record: CatchRecord; count: number }>();
  for (const record of previous) before.set(key(record), (before.get(key(record)) ?? 0) + 1);
  for (const record of current) { const entry = now.get(key(record)); now.set(key(record), { record, count: (entry?.count ?? 0) + 1 }); }
  const added = [...now].filter(([identity, entry]) => entry.count > (before.get(identity) ?? 0));
  const escape = (value: string): string => value.replaceAll("|", "\\|").replace(/[\r\n]/gu, " ");
  return { failed: added.length > 0, text: added.length === 0 ? "No new guard catches\n" : `New guard catches\n\n| Guard | File | Line | Shape | Count (previous) |\n| --- | --- | --- | --- | --- |\n${added.map(([identity, { record, count }]) => `| ${escape(record.guard)} | ${escape(record.file)} | ${record.line} | ${escape(record.shape)} | ${count} (${before.get(identity) ?? 0}) |`).join("\n")}\n` };
}

async function main(): Promise<void> {
  const [command, ...argumentsList] = process.argv.slice(2);
  const directory = process.env.CAIRN_GUARD_RECORD_DIR;
  if ((command === "init" || command === "finish") && directory) {
    const scans = command === "init" ? argumentsList : (JSON.parse(readFileSync(resolve(directory, "manifest.json"), "utf8")) as Manifest).scans;
    collectionManifest(directory, scans, command === "finish" ? argumentsList : undefined);
    return;
  }
  if (command === "previous") {
    const { GITHUB_OUTPUT } = process.env;
    if (!GITHUB_OUTPUT) throw new Error("Missing nightly comparison environment");
    const baseline = await findBaseline(process.env);
    if ("missing" in baseline) appendFileSync(GITHUB_OUTPUT, "baseline=none\n");
    else appendFileSync(GITHUB_OUTPUT, `baseline=found\nrun=${baseline.run}\nprevious_job=${baseline.previousJob}\nprevious_attempt=${baseline.previousAttempt}\ncurrent_job=${baseline.currentJob}\ncurrent_attempt=${baseline.currentAttempt}\n`);
    const text = "missing" in baseline ? `Guard catch comparison skipped: ${baseline.missing}\n` : `Skipped nightly checks: ${baseline.skipped.join(", ") || "none"}\n`;
    writeSummary(text);
    process.stdout.write(text);
    return;
  }
  if (command !== "report" || argumentsList.length !== 2) throw new Error("Expected init, finish, previous or report <current> <previous>");
  const current = readCatchCollection(argumentsList[0]!);
  const previous = readCatchCollection(argumentsList[1]!);
  const result = compareGuardCollections(current, previous, {
    id: process.env.GITHUB_RUN_ID ?? "",
    attempt: process.env.GUARD_CURRENT_ATTEMPT ?? "",
    job: process.env.GUARD_CURRENT_JOB ?? "",
  }, {
    id: process.env.GUARD_PREVIOUS_RUN ?? "",
    attempt: process.env.GUARD_PREVIOUS_ATTEMPT ?? "",
    job: process.env.GUARD_PREVIOUS_JOB ?? "",
  });
  const base = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/`;
  const text = `${result.text}\n[Current run](${base}${current.manifest.run.id}) | [Previous run](${base}${previous.manifest.run.id})\nScan outcomes: current ${current.manifest.outcomes.join(", ")}; previous ${previous.manifest.outcomes.join(", ")}\n`;
  if (!process.env.GITHUB_STEP_SUMMARY) throw new Error("Missing summary output");
  writeSummary(text);
  process.stdout.write(text);
  process.exitCode = result.failed ? 1 : 0;
}
if (isMainModule(process.argv[1], import.meta.url)) {
  void main().catch(error => {
    const text = `Guard catch comparison unavailable: ${String(error)}\n`;
    writeSummary(text);
    process.stderr.write(text);
    process.exitCode = 1;
  });
}
