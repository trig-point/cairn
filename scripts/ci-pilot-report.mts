#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { CAIRN_SOURCE_REPOSITORY } from "../packages/contract/src/config-values.ts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { timestamp, type ActionJob, type ActionRun } from "./ci-timing.mts";
import { readEveryPage, type WorkflowJob } from "./ci-timing-report.mts";
import { isMainModule } from "./main-module.mts";

export type GhRunner = (path: string, fields: readonly string[]) => Promise<unknown>;
type Run = ActionRun & {
  pull_requests: { number: number }[];
  head_repository?: { id: number; owner: { login: string } } | null;
};
type Job = Pick<ActionJob, "id" | "run_attempt" | "name" | "status" | "conclusion" | "started_at" | "completed_at">
  & Pick<WorkflowJob, "labels" | "runner_name">;
type ListedRun = { run: Run; workflow: Workflow };
type Workflow = "ci.yml" | "fast-ci.yml";
type Window = { label: string; from: string; to: string };
type Minutes = { fast: number; heavy: number; localFast: number; localHeavy: number };
type Usage = { day: string; pr: number; minutes: Minutes };
type Signal = { time: number; kind: "failing heavy job" | "bot review comment" | "Guardrails"; reference: string };
type Fix = { sha: string; day: string; trigger?: Signal; findings: Signal[] };
type PullReport = { rounds: number | "not readable"; fixes: Fix[] };
type Report = { window: Window; usage: Usage[]; pulls: Map<number, PullReport>; unfinished: number };
type TimelineEvent = {
  event: string; created_at?: string; sha?: string; committer?: { date: string };
};
type BotComment = {
  id: number | string; user: { type: string; login: string } | null; created_at: string;
  submitted_at?: string; state?: string;
};
type Check = { id: number | string; name: string; status: string; conclusion: string | null; completed_at: string | null };
type ReadPages = <Row>(path: string, collection?: string, fields?: string[]) => Promise<readonly Row[]>;

const easternDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const easternTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dayLength = 86_400_000;
const emptyMinutes = (): Minutes => ({ fast: 0, heavy: 0, localFast: 0, localHeavy: 0 });

function utcDay(date: string): number {
  const parsed = timestamp(`${date}T00:00:00Z`);
  if (new Date(parsed).toISOString().slice(0, 10) !== date) throw new Error(`Invalid date ${date}`);
  return parsed;
}

function easternMidnight(date: number): string {
  const four = date + 4 * 3_600_000;
  const time = easternDay.format(four) === new Date(date).toISOString().slice(0, 10) ? four : four + 3_600_000;
  return new Date(time).toISOString();
}

const hardMaxCalls = 500;
const quotaReserve = 1_000;

function readOptions(args: string[]): { before: Window; pilot: Window; maxCalls: number } {
  const maxIndex = args.indexOf("--max-calls");
  const maxValue = maxIndex === -1 ? String(hardMaxCalls) : args[maxIndex + 1] ?? "";
  const maxCalls = /^\d+$/u.test(maxValue) ? Number(maxValue) : NaN;
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > hardMaxCalls) {
    throw new Error(`--max-calls must be an integer from 1 to ${hardMaxCalls}`);
  }
  if (maxIndex !== -1) {
    if (maxIndex % 2 !== 0) throw new Error("--max-calls must be a flag followed by its value");
    args = args.toSpliced(maxIndex, 2);
  }
  if (args.length !== 4 || new Set([args[0], args[2]]).size !== 2 || !args.includes("--before") || !args.includes("--pilot")) {
    throw new Error("Usage: --before YYYY-MM-DD..YYYY-MM-DD --pilot YYYY-MM-DD..YYYY-MM-DD [--max-calls N]");
  }
  const parse = (flag: string, label: string): Window => {
    const value = args[args.indexOf(flag) + 1] ?? "";
    const matched = /^(\d{4}-\d\d-\d\d)\.\.(\d{4}-\d\d-\d\d)$/u.exec(value);
    if (!matched?.[1] || !matched[2] || matched[1] > matched[2]) throw new Error(`Invalid ${label} date window`);
    return { label, from: matched[1], to: matched[2] };
  };
  return { before: parse("--before", "Before"), pilot: parse("--pilot", "Pilot"), maxCalls };
}

class WorkflowSearchLimit extends Error {}
class CallBudgetExhausted extends Error {}

function runCache(directory: string | undefined, read: ReadPages, root: string) {
  const jobs = new Map<number, readonly Job[]>();
  const cached = new Set<number>();
  const completedPath = (run: Run) => directory && run.status === "completed"
    ? join(directory, `${run.id}-${run.run_attempt}.json`) : undefined;
  return {
    cached,
    async load({ run, workflow }: ListedRun) {
      const path = completedPath(run);
      if (!path) return;
      try {
        const rows: unknown = JSON.parse(await readFile(path, "utf8"));
        if (!Array.isArray(rows) || !rows.every((job) => validCachedJob(job, workflow)) || !matchesAttempt(run, rows)) return;
        jobs.set(run.id, rows);
        cached.add(run.id);
      } catch (failure) {
        if (!(failure instanceof SyntaxError) && (failure as NodeJS.ErrnoException).code !== "ENOENT") throw failure;
      }
    },
    async read({ run, workflow }: ListedRun) {
      const existing = jobs.get(run.id);
      if (existing) return existing;
      const rows = await read<Job>(`${root}/actions/runs/${run.id}/jobs`, "jobs", ["filter=all"]);
      const path = completedPath(run);
      // A rerun can begin between listing the run and reading its jobs.
      if (directory && path && rows.every((job) => validCachedJob(job, workflow)) && matchesAttempt(run, rows)) {
        await mkdir(directory, { recursive: true });
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
          const snapshot = rows.map(({ id, run_attempt, name, status, conclusion, started_at, completed_at, labels, runner_name }) =>
            ({ id, run_attempt, name, status, conclusion, started_at, completed_at, labels, runner_name }));
          await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600, flag: "wx" });
          await rename(temporary, path);
        } finally {
          await rm(temporary, { force: true });
        }
        cached.add(run.id);
      }
      jobs.set(run.id, rows);
      return rows;
    },
  };
}

function matchesAttempt(run: Run, jobs: readonly Job[]): boolean {
  return jobs.length === 0 || Math.max(...jobs.map((job) => job.run_attempt)) === run.run_attempt;
}

function validCachedJob(value: unknown, workflow: Workflow): value is Job {
  if (!value || typeof value !== "object") return false;
  const job = value as Job;
  return Number.isSafeInteger(job.id) && Number.isSafeInteger(job.run_attempt) && job.run_attempt > 0 &&
    typeof job.name === "string" && job.status === "completed" && typeof job.conclusion === "string" &&
    (job.runner_name === null || typeof job.runner_name === "string") &&
    (job.started_at === null || typeof job.started_at === "string") &&
    (job.completed_at === null || typeof job.completed_at === "string") &&
    Array.isArray(job.labels) && job.labels.every((label) => typeof label === "string") &&
    (!jobKind(workflow, job.name) || !hasMeasurement(job) || runnerBilling(job.labels) !== undefined);
}

function pageReader(gh: GhRunner): ReadPages {
  const pages = new Map<string, Promise<unknown>>();
  return async <Row,>(path: string, collection?: string, fields: string[] = []) => readEveryPage<Row>(async (page) => {
    const params = [...fields, "per_page=100", `page=${page}`];
    const key = JSON.stringify([path, params]);
    let request = pages.get(key);
    if (!request) {
      request = gh(path, params);
      pages.set(key, request);
    }
    const reply = await request;
    const envelope = reply as Record<string, unknown> | null;
    if (collection === "workflow_runs" && typeof envelope?.total_count === "number" && envelope.total_count > 1_000) {
      throw new WorkflowSearchLimit(`${path} exceeded GitHub's 1,000-run search limit for the date range.`);
    }
    const rows = collection ? envelope?.[collection] : reply;
    if (!Array.isArray(rows)) throw new Error(`${path} page ${page} omitted ${collection ?? "records"}`);
    return rows as Row[];
  });
}

type AssociatedPull = { number: number; headRefName: string; headRepository: { databaseId: number } | null };

function listedPulls(run: Run, workflow: Workflow): number[] | undefined {
  if (run.pull_requests?.length) return [...new Set(run.pull_requests.map((pull) => pull.number))];
  const fastTitle = workflow === "fast-ci.yml" ? /^Fast CI for PR #(\d+) at /u.exec(run.display_title) : null;
  if (fastTitle?.[1]) return [Number(fastTitle[1])];
  return undefined;
}

async function pullNumbers(
  read: ReadPages, root: string, run: Run, workflow: Workflow, associations: Map<string, AssociatedPull[]>,
): Promise<number[]> {
  const listed = listedPulls(run, workflow);
  if (listed) return listed;
  if (!/^[a-f0-9]{40}$/u.test(run.head_sha)) throw new Error(`Invalid head for CI run ${run.id}`);
  const associated = associations.get(run.head_sha) ?? (await read<{
    number: number; head: { ref: string; repo: { id: number } | null };
  }>(`${root}/commits/${run.head_sha}/pulls`)).map(({ number, head }) => ({
    number, headRefName: head.ref, headRepository: head.repo && { databaseId: head.repo.id },
  }));
  const matched = associated.filter((pull) => pull.headRefName === run.head_branch &&
    (!run.head_repository || pull.headRepository?.databaseId === run.head_repository.id));
  const owner = run.head_repository?.owner.login;
  if (matched.length || !owner) return matched.map((pull) => pull.number);
  const candidates = await read<{ number: number; created_at: string; closed_at: string | null }>(
    root + "/pulls", undefined, ["state=all", "head=" + owner + ":" + run.head_branch],
  );
  const triggered = timestamp(run.created_at);
  return candidates.filter((pull) => timestamp(pull.created_at) <= triggered &&
    (!pull.closed_at || timestamp(pull.closed_at) >= triggered)).map((pull) => pull.number);
}

function jobKind(workflow: Workflow, name: string): "fast" | "heavy" | undefined {
  if (workflow === "fast-ci.yml" || name === "checks") return "fast";
  if (/^(?:build-test(?:-|$)|(?:web-tests|storybook|coverage|windows|macos)(?:$|[ / (]))/u.test(name)) return "heavy";
  return undefined;
}

function hasMeasurement(job: Job): boolean {
  return job.status === "completed" && job.conclusion !== "skipped" && (job.conclusion !== "cancelled" || !!job.runner_name);
}

function measuredMinutes(job: Job): number | undefined {
  if (!hasMeasurement(job)) return undefined;
  const elapsed = timestamp(job.completed_at) - timestamp(job.started_at);
  if (elapsed < 0 || !Array.isArray(job.labels)) throw new Error(`Invalid measurement for job ${job.id}`);
  return elapsed / 60_000;
}

function runnerBilling(labels: Job["labels"]): "billed" | "self-hosted" | undefined {
  if (labels.some((label) => label.startsWith("ubicloud-") || label.startsWith("blacksmith-"))) return "billed";
  if (labels.includes("self-hosted")) return "self-hosted";
  if (labels.some((label) => /^(?:ubuntu|windows|macos)-/u.test(label))) return "billed";
  return undefined;
}

function addJob(minutes: Minutes, kind: "fast" | "heavy", job: Job, elapsed: number): void {
  const billing = runnerBilling(job.labels);
  if (billing === undefined) throw new Error(`Cannot classify runner for job ${job.id}`);
  if (billing === "self-hosted") {
    minutes[kind === "fast" ? "localFast" : "localHeavy"] += elapsed;
  } else {
    minutes[kind] += Math.max(1, Math.ceil(elapsed));
  }
}

function botSignals(comments: readonly BotComment[], reviews: readonly BotComment[]): Signal[] {
  return [...comments, ...reviews.filter((review) => review.state === "CHANGES_REQUESTED")].flatMap((item) => {
    if (item.user?.type !== "Bot") return [];
    const login = /^[a-z\d-]+(?:\[bot\])?$/iu.test(item.user.login) ? item.user.login : "bot";
    return [{ kind: "bot review comment", reference: `${login} #${item.id}`, time: timestamp(item.submitted_at ?? item.created_at) }];
  });
}

function postReadyFixes(timeline: readonly TimelineEvent[], signals: Signal[], window: Window): Fix[] {
  const readiness = timeline.filter(({ event }) => event === "ready_for_review" || event === "convert_to_draft")
    .map(({ event, created_at }) => ({ event, time: timestamp(created_at) })).sort((left, right) => left.time - right.time);
  if (!readiness.some(({ event }) => event === "ready_for_review")) return [];
  const commits = timeline.filter(({ event }) => event === "committed")
    .map(({ sha, committer }) => ({ sha, time: timestamp(committer?.date) })).sort((left, right) => left.time - right.time);
  const orderedSignals = signals.toSorted((left, right) => left.time - right.time);
  const fixes: Fix[] = [];
  let previousCommit = -Infinity;
  for (const commit of commits) {
    const state = readiness.findLast((event) => event.time < commit.time);
    const day = easternDay.format(commit.time);
    if (state?.event === "ready_for_review" && day >= window.from && day <= window.to && commit.sha) {
      const since = Math.max(state.time, previousCommit);
      const candidates = orderedSignals.filter(({ time }) => time > since && time < commit.time);
      const trigger = candidates.find(({ kind }) => kind !== "Guardrails");
      fixes.push({ sha: commit.sha, day, ...(trigger ? { trigger } : {}), findings: candidates.filter(({ kind }) => kind !== "failing heavy job") });
    }
    previousCommit = commit.time;
  }
  return fixes;
}

type Connection<Row> = { nodes: (Row | null)[]; pageInfo: { hasNextPage: boolean } };
type GraphComment = {
  url: string; author: { __typename: string; login: string } | null; createdAt: string;
};
type GraphReview = GraphComment & { submittedAt: string | null; state: string };
type GraphCheck = { id: string; name: string; status: string; conclusion: string | null; completedAt: string | null };
type GraphCommit = { associatedPullRequests?: Connection<AssociatedPull>; checkSuites: Connection<{ checkRuns: Connection<GraphCheck> | null }> | null };
type GraphTimelineEvent =
  | { __typename: "ReadyForReviewEvent" | "ConvertToDraftEvent"; createdAt: string }
  | { __typename: "PullRequestCommit"; commit: { oid: string; committedDate: string } };
type GraphPull = {
  timelineItems: Connection<GraphTimelineEvent>;
  comments: Connection<GraphComment>;
  reviews: Connection<GraphReview>;
  reviewThreads: Connection<{ comments: Connection<GraphComment> }>;
};

function completeRows<Row>(connection: Connection<Row> | null | undefined): Row[] | undefined {
  if (connection?.pageInfo?.hasNextPage === false && Array.isArray(connection.nodes) &&
    connection.nodes.every((row) => row !== null)) return connection.nodes;
  return undefined;
}

function graphComment(item: GraphComment): BotComment {
  const user = item.author?.__typename === "Bot"
    ? { type: "Bot", login: item.author.login.replace(/(?:\[bot\])?$/u, "[bot]") }
    : null;
  return { id: /(?:#issuecomment-|#discussion_r|#pullrequestreview-)(\d+)$/u.exec(item.url)?.[1] ?? item.url,
    user, created_at: item.createdAt };
}

const graphPage = "pageInfo { hasNextPage }";
const graphBatchSize = 20;

async function graphRows<Key, Row>(
  gh: GhRunner, keys: readonly Key[], selection: (key: Key) => string,
): Promise<Map<Key, Row | null>> {
  const rows = new Map<Key, Row | null>();
  for (let offset = 0; offset < keys.length; offset += graphBatchSize) {
    const batch = keys.slice(offset, offset + graphBatchSize);
    const fields = batch.map((key, index) => `item${index}: ${selection(key)}`).join("\n");
    const [owner, name] = CAIRN_SOURCE_REPOSITORY.split("/");
    const reply = await gh("graphql", [`query={ repository(owner: "${owner}", name: "${name}") { ${fields} } }`]) as {
      errors?: unknown[];
      data?: { repository?: Partial<Record<`item${number}`, Row | null>> };
    } | null;
    const repository = reply?.data?.repository;
    if (!repository || reply?.errors?.length) throw new Error("GitHub GraphQL evidence unavailable");
    for (const [index, key] of batch.entries()) {
      const row = repository[`item${index}`];
      if (row === undefined) throw new Error(`GitHub GraphQL omitted evidence for ${String(key)}`);
      rows.set(key, row);
    }
  }
  return rows;
}

async function readAssociations(gh: GhRunner, runs: readonly ListedRun[]) {
  const heads = [...new Set(runs.filter(({ run, workflow }) => !listedPulls(run, workflow)).map(({ run }) => run.head_sha))];
  const rows = await graphRows<string, GraphCommit>(gh, heads, (sha) => `object(expression: ${JSON.stringify(sha)}) {
    ... on Commit { associatedPullRequests(first: 20) {
      ${graphPage} nodes { number headRefName headRepository { databaseId } }
    } }
  }`);
  const associations = new Map<string, AssociatedPull[]>();
  for (const [head, row] of rows) {
    const pulls = completeRows(row?.associatedPullRequests);
    if (pulls) associations.set(head, pulls);
  }
  return associations;
}

async function readPullGraphs(gh: GhRunner, numbers: number[]) {
  const comment = "url createdAt author { __typename login }";
  return graphRows<number, GraphPull>(gh, numbers, (number) => `pullRequest(number: ${number}) {
    timelineItems(first: 100, itemTypes: [READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, PULL_REQUEST_COMMIT]) {
      ${graphPage} nodes {
        __typename
        ... on ReadyForReviewEvent { createdAt }
        ... on ConvertToDraftEvent { createdAt }
        ... on PullRequestCommit { commit { oid committedDate } }
      }
    }
    comments(first: 50) { ${graphPage} nodes { ${comment} } }
    reviews(first: 50) { ${graphPage} nodes { ${comment} state submittedAt } }
    reviewThreads(first: 50) { ${graphPage} nodes {
      comments(first: 20) { ${graphPage} nodes { ${comment} } }
    } }
  }`);
}

async function readCheckGraphs(gh: GhRunner, heads: string[]) {
  return graphRows<string, GraphCommit>(gh, heads, (head) => `object(expression: ${JSON.stringify(head)}) {
    ... on Commit { checkSuites(first: 20) { ${graphPage} nodes {
      checkRuns(first: 100, filterBy: { checkType: ALL }) {
        ${graphPage} nodes { id name status conclusion completedAt }
      }
    } } }
  }`);
}

async function pullTimeline(read: ReadPages, root: string, pr: number, pull: GraphPull | null | undefined) {
  return completeRows(pull?.timelineItems)?.map((item): TimelineEvent => item.__typename === "PullRequestCommit"
    ? { event: "committed", sha: item.commit.oid, committer: { date: item.commit.committedDate } }
    : { event: item.__typename === "ReadyForReviewEvent" ? "ready_for_review" : "convert_to_draft", created_at: item.createdAt })
    ?? await read<TimelineEvent>(`${root}/issues/${pr}/timeline`);
}

async function pullEvidence(
  read: ReadPages, root: string, pr: number, evidence: { heads: Set<string>; failures: Signal[] },
  timeline: readonly TimelineEvent[], pull: GraphPull | null | undefined, checksByHead: Map<string, GraphCommit | null>, window: Window,
): Promise<PullReport> {
  const issueComments = completeRows(pull?.comments);
  const reviews = completeRows(pull?.reviews);
  const threads = completeRows(pull?.reviewThreads)?.map(({ comments }) => completeRows(comments));
  const graphComments = issueComments && threads?.every((thread) => thread !== undefined)
    ? [...issueComments, ...threads.flat()].map(graphComment) : undefined;
  const comments = graphComments ?? [
    ...await read<BotComment>(`${root}/issues/${pr}/comments`),
    ...await read<BotComment>(`${root}/pulls/${pr}/comments`),
  ];
  const botReviews = reviews?.map((item) => ({
    ...graphComment(item), state: item.state, ...(item.submittedAt ? { submitted_at: item.submittedAt } : {}),
  })) ?? await read<BotComment>(`${root}/pulls/${pr}/reviews`);
  const roundIds = new Set<number | string>();
  const guardrails: Signal[] = [];
  for (const head of evidence.heads) {
    const suites = completeRows(checksByHead.get(head)?.checkSuites)?.map(({ checkRuns }) => completeRows(checkRuns));
    const graphChecks = suites?.every((suite) => suite !== undefined) ? suites.flat().map((check): Check => ({
      id: check.id, name: check.name, status: check.status.toLowerCase(),
      conclusion: check.conclusion?.toLowerCase() ?? null, completed_at: check.completedAt,
    })) : undefined;
    const checks = graphChecks ?? await read<Check>(`${root}/commits/${encodeURIComponent(head)}/check-runs`, "check_runs", ["filter=all"]);
    for (const check of checks) {
      if (check.status !== "completed") continue;
      if (/^(?:cairn[ /-]+)?review[ -]panel(?:\s|$)/iu.test(check.name)) roundIds.add(check.id);
      if (/^(?:guardrails\s*\/\s*)?guardrails$/iu.test(check.name) && check.conclusion === "failure") {
        guardrails.push({ kind: "Guardrails", reference: `check #${check.id}`, time: timestamp(check.completed_at) });
      }
    }
  }
  const signals = [...evidence.failures, ...botSignals(comments, botReviews), ...guardrails];
  return { rounds: roundIds.size || "not readable", fixes: postReadyFixes(timeline, signals, window) };
}

function windowDays({ from, to }: Window): string[] {
  const days: string[] = [];
  for (let day = utcDay(from); day <= utcDay(to); day += dayLength) days.push(new Date(day).toISOString().slice(0, 10));
  return days;
}

function measureRun(run: Run, workflow: Workflow, pr: number, jobs: readonly Job[]) {
  const minutes = emptyMinutes();
  const failures: Signal[] = [];
  const jobIds = new Set<number>();
  let measured = 0;
  let unfinished = 0;
  for (const job of jobs) {
    const kind = jobKind(workflow, job.name);
    if (!kind || job.run_attempt > run.run_attempt || jobIds.has(job.id)) continue;
    jobIds.add(job.id);
    const elapsed = measuredMinutes(job);
    if (elapsed === undefined) {
      if (job.status !== "completed") unfinished += 1;
      continue;
    }
    addJob(minutes, kind, job, elapsed);
    measured += 1;
    if (kind === "heavy" && ["failure", "timed_out"].includes(job.conclusion ?? "")) {
      failures.push({ kind: "failing heavy job", reference: "job #" + job.id, time: timestamp(job.completed_at) });
    }
  }

  return { day: easternDay.format(timestamp(run.created_at)), pr, minutes, failures, measured, unfinished, head: run.head_sha };
}

async function batched<Input, Output>(values: readonly Input[], size: number, read: (value: Input) => Promise<Output>): Promise<Output[]> {
  const results: Output[] = [];
  for (let index = 0; index < values.length; index += size) {
    const batch = await Promise.allSettled(values.slice(index, index + size).map(read));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

async function windowRuns(read: ReadPages, path: string, firstDay: number, lastDay: number): Promise<readonly Run[]> {
  const created = easternMidnight(firstDay) + ".." + easternMidnight(lastDay + dayLength);
  try {
    return await read<Run>(path, "workflow_runs", ["event=pull_request", "created=" + created]);
  } catch (failure) {
    if (!(failure instanceof WorkflowSearchLimit) || firstDay === lastDay) throw failure;
    const middleDay = firstDay + Math.floor((lastDay - firstDay) / dayLength / 2) * dayLength;
    const earlier = await windowRuns(read, path, firstDay, middleDay);
    const later = await windowRuns(read, path, middleDay + dayLength, lastDay);
    return [...earlier, ...later];
  }
}

async function listWindow(read: ReadPages, root: string, window: Window): Promise<ListedRun[]> {
  const workflowNames: Workflow[] = ["ci.yml", "fast-ci.yml"];
  return (await batched(workflowNames, 2, async (workflow) => {
    const path = root + "/actions/workflows/" + workflow + "/runs";
    const found = await windowRuns(read, path, utcDay(window.from), utcDay(window.to));
    const unique = new Map<number, Run>();
    for (const run of found) {
      const day = easternDay.format(timestamp(run.created_at));
      if (day >= window.from && day <= window.to) unique.set(run.id, run);
    }
    return [...unique.values()].map((run) => ({ run, workflow }));
  })).flat();
}

async function collectWindow(
  read: ReadPages, gh: GhRunner, root: string, window: Window, runs: ListedRun[],
  jobs: Map<number, readonly Job[]>, associations: Map<string, AssociatedPull[]>,
): Promise<Report> {
  const usage = await batched(runs, 12, async ({ run, workflow }) => {
    const numbers = await pullNumbers(read, root, run, workflow, associations);
    const number = numbers[0];
    if (numbers.length !== 1 || number === undefined || !Number.isSafeInteger(number)) {
      throw new Error("Could not identify a single PR for CI run " + run.id);
    }
    const rows = jobs.get(run.id);
    if (!rows) throw new Error(`Missing jobs for CI run ${run.id}`);
    return measureRun(run, workflow, number, rows);
  });
  if (!usage.some(({ measured }) => measured > 0)) {
    throw new Error(window.label + " window " + window.from + ".." + window.to + " is empty (no measured CI jobs)");
  }
  const byPull = new Map<number, { heads: Set<string>; failures: Signal[] }>();
  for (const { pr, head, failures } of usage) {
    const evidence = byPull.get(pr) ?? { heads: new Set<string>(), failures: [] };
    evidence.heads.add(head);
    evidence.failures.push(...failures);
    byPull.set(pr, evidence);
  }
  const graphs = await readPullGraphs(gh, [...byPull.keys()]);
  const timelines = new Map(await batched([...byPull], 6, async ([number, evidence]) => {
    const timeline = await pullTimeline(read, root, number, graphs.get(number));
    for (const item of timeline) if (item.event === "committed" && item.sha) evidence.heads.add(item.sha);
    return [number, timeline] as const;
  }));
  const checks = await readCheckGraphs(gh, [...new Set([...byPull.values()].flatMap(({ heads }) => [...heads]))]);
  const pulls = new Map(await batched([...byPull], 6, async ([number, evidence]) =>
    [number, await pullEvidence(read, root, number, evidence, timelines.get(number)!, graphs.get(number), checks, window)] as const));
  return { window, usage, pulls, unfinished: usage.reduce((count, run) => count + run.unfinished, 0) };
}

function totals(rows: Usage[]): string {
  const minutes = emptyMinutes();
  for (const { minutes: row } of rows) {
    minutes.fast += row.fast;
    minutes.heavy += row.heavy;
    minutes.localFast += row.localFast;
    minutes.localHeavy += row.localHeavy;
  }
  return Object.values(minutes).map((value) => value.toFixed(2)).join(" / ");
}

function render(before: Report, pilot?: Report): string {
  const heading = ({ window }: Report) => `${window.label} ${window.from}..${window.to}`;
  const reports = pilot ? [before, pilot] : [before];
  const rows = [`| Scope (ET) | ${reports.map(heading).join(" | ")} |`, `| --- | ${reports.map(() => "---").join(" | ")} |`];
  const row = (name: string, filter: (entry: Usage) => boolean, present: (report: Report) => boolean) => {
    rows.push(`| ${name} | ${reports.map((report) => present(report) ? totals(report.usage.filter(filter)) : "n/a").join(" | ")} |`);
  };
  row("Total", () => true, () => true);
  const days = new Set(reports.flatMap(({ window }) => windowDays(window)));
  for (const day of [...days].sort()) row(day, (entry) => entry.day === day, ({ window }) => day >= window.from && day <= window.to);
  const numbers = new Set(reports.flatMap(({ pulls }) => [...pulls.keys()]));
  for (const number of [...numbers].sort((left, right) => left - right)) {
    row(`PR #${number}`, (entry) => entry.pr === number, ({ pulls }) => pulls.has(number));
  }
  for (const report of reports) {
    rows.push("", `${heading(report)} review evidence (${report.unfinished} unfinished jobs excluded)`);
    for (const [number, pull] of report.pulls) {
      rows.push(`PR #${number} | review rounds: ${pull.rounds} | post-ready commits: ${pull.fixes.length}`);
      for (const fix of pull.fixes) {
        const trigger = fix.trigger ? `${fix.trigger.kind} (${fix.trigger.reference})` : "no prior signal observed";
        const describe = (item: Signal) => `${item.reference} at ${easternTime.format(item.time)} ET`;
        const findings = fix.findings.filter(({ kind }) => kind === "bot review comment").map(describe);
        const guardrails = fix.findings.filter(({ kind }) => kind === "Guardrails").map(describe);
        rows.push(`  ${fix.day} ${fix.sha.slice(0, 12)}: ${trigger} | bot findings: ${findings.join(", ") || "none observed"} | Guardrails failures: ${guardrails.join(", ") || "none observed"}`);
      }
    }
  }
  return ["Minutes per cell: billed fast / billed heavy / self-hosted fast / self-hosted heavy", ...rows].join("\n");
}

async function readQuotaReset(list: GhRunner, maxCalls: number): Promise<string> {
  const quota = await list("rate_limit", []) as { resources?: { core?: { remaining?: number; reset?: number } } } | null;
  const remaining = quota?.resources?.core?.remaining;
  if (typeof remaining !== "number" || !Number.isSafeInteger(remaining) || remaining < 0) {
    throw new Error("GitHub rate_limit response omitted a valid REST quota");
  }
  const required = maxCalls + quotaReserve;
  if (remaining < required) throw new Error(`GitHub REST quota too low (${remaining} remaining, ${required} required)`);
  const reset = quota?.resources?.core?.reset;
  if (typeof reset !== "number" || !Number.isSafeInteger(reset) || reset <= 0 || reset > 8_640_000_000_000) {
    throw new Error("GitHub rate_limit response omitted a valid quota reset");
  }
  return `${easternTime.format(reset * 1_000)} ET`;
}

export async function pilotCommand(
  args: string[], gh: GhRunner, write: (line: string) => void, error: (line: string) => void,
  cacheDirectory?: string,
): Promise<0 | 1> {
  let calls = 0;
  const phases = { list: 0, jobs: 0, "PR batches": 0, "REST fallbacks": 0 };
  let progress: { cached: Set<number>; total: number } | undefined;
  let listedWindows = 0;
  let quotaReset: string | undefined;
  try {
    const { before: beforeWindow, pilot: pilotWindow, maxCalls } = readOptions(args);
    const request = (phase: keyof typeof phases): GhRunner => (path, fields) => retryRead(async (endpoint, params) => {
      if (calls >= maxCalls) throw new CallBudgetExhausted(`GitHub call budget exhausted (limit ${maxCalls})`);
      calls += 1;
      phases[phase] += 1;
      return gh(endpoint, params);
    }, path, fields);
    const list = request("list");
    quotaReset = await readQuotaReset(list, maxCalls);
    const root = `repos/${CAIRN_SOURCE_REPOSITORY}`;
    const listing = pageReader(list);
    const beforeRuns = await listWindow(listing, root, beforeWindow);
    listedWindows += 1;
    const pilotRuns = await listWindow(listing, root, pilotWindow);
    listedWindows += 1;
    const runs = new Map<number, ListedRun>();
    for (const entry of [...beforeRuns, ...pilotRuns]) {
      const { run } = entry;
      if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
        throw new Error("Malformed workflow run");
      }
      const previous = runs.get(run.id);
      if (!previous || run.run_attempt >= previous.run.run_attempt) runs.set(run.id, entry);
    }
    const unique = [...runs.values()];
    const cache = runCache(cacheDirectory, pageReader(request("jobs")), root);
    progress = { cached: cache.cached, total: unique.length };
    await batched(unique, 32, (entry) => cache.load(entry));
    const jobs = new Map(await batched(unique, 12, async (entry) => [entry.run.id, await cache.read(entry)] as const));
    const graph = request("PR batches");
    const read = pageReader(request("REST fallbacks"));
    const associations = await readAssociations(graph, unique);
    const before = await collectWindow(read, graph, root, beforeWindow, beforeRuns, jobs, associations);
    try {
      write(render(before, await collectWindow(read, graph, root, pilotWindow, pilotRuns, jobs, associations)));
    } catch (failure) {
      if (!(failure instanceof CallBudgetExhausted)) write(render(before));
      throw failure;
    }
    return 0;
  } catch (failure) {
    if (failure instanceof CallBudgetExhausted) {
      const saved = progress ? `${progress.cached.size} of ${progress.total} runs cached`
        : `listed ${listedWindows} of 2 windows; no jobs checked`;
      const resume = quotaReset ? `rerun after ${quotaReset} to continue` : "quota reset unavailable";
      error(`partial: ${saved}; ${resume}`);
    }
    error(`CI pilot report unavailable: ${failure instanceof Error ? failure.message : String(failure)}`);
    return 1;
  } finally {
    for (const [phase, count] of Object.entries(phases)) write(`GitHub calls used (${phase}): ${count}`);
    write(`GitHub calls used: ${calls}`);
  }
}

class GhReadError extends Error {
  readonly transient: boolean;

  constructor(endpoint: string, status: string | undefined, transient: boolean) {
    super("gh api could not read " + endpoint + (status ? " (HTTP " + status + ")" : ""));
    this.transient = transient;
  }
}

async function retryRead(gh: GhRunner, endpoint: string, fields: readonly string[]): Promise<unknown> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await gh(endpoint, fields);
    } catch (failure) {
      if (!(failure instanceof GhReadError) || !failure.transient || attempt >= 5) throw failure;
      await delay(attempt * 3_000);
    }
  }
}

const execGh = promisify(execFile);
const ghApi: GhRunner = async (endpoint, fields) => {
  const method = endpoint === "graphql" ? "POST" : "GET";
  const args = ["api", "-X", method, endpoint, ...fields.flatMap((field) => ["-f", field])];
  try {
    const { stdout } = await execGh("gh", args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout) as unknown;
  } catch (failure) {
    const stderr = failure instanceof Error && "stderr" in failure ? String(failure.stderr) : "";
    const status = /\bHTTP[ /]+(\d{3})\b/u.exec(stderr)?.[1];
    const missingGh = failure instanceof Error && "code" in failure && failure.code === "ENOENT";
    const transient = !missingGh && !/rate limit/iu.test(stderr) && (!status || status.startsWith("5"));
    throw new GhReadError(endpoint, status, transient);
  }
};

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  const progress = setInterval(() => {
    const seconds = Number((process.hrtime.bigint() - started) / 1_000_000_000n);
    process.stderr.write("Reading GitHub CI and review evidence (" + seconds + "s)\n");
  }, 30_000).unref();
  process.exitCode = await pilotCommand(process.argv.slice(2), ghApi,
    (line) => process.stdout.write(`${line}\n`), (line) => process.stderr.write(`${line}\n`),
    join(homedir(), ".cache", "cairn", "ci-pilot-report", "trig-point-cairn", "runs"));
  clearInterval(progress);
  await emitHelperRun("ci-pilot-report.mts", started, process.exitCode, process.env);
}
