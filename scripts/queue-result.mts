#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { CAIRN_SOURCE_REPOSITORY } from "../packages/contract/src/config-values.ts";
import { assertQueueDiff, changedPaths, ciBase, ciEvent, isQueuePush } from "./ci-package-selection.mts";
import { isMainModule } from "./main-module.mts";

const shaPattern = /^[a-f0-9]{40}$/u;
const githubActionsApp = 15368;
const mergifyActor = "mergify[bot]";
const resultName = "ci-result";
type RequestCheck = (url: string, options: RequestInit) => Promise<Response>;
type BundleMember = { number: number; head: string };
type StatusState = "pending" | "success" | "failure";
type CommitStatus = { context: string; state: StatusState; description: string; target_url: string };
type CheckEndpoint = { repositoryApi: string; token: string; runUrl: string; runAttempt: string | undefined };
type CheckRun = { id: number; name: string; head_sha: string; status: string; conclusion?: string | null; app?: { id: number } };
type PollOptions = { now?: () => number; wait?: (milliseconds: number) => Promise<void>; progress?: (message: string) => void };
const guardrailsDeadlineMs = 90_000;
const checkRequestTimeoutMs = 5_000;

function bundleMembers(history: string, head: string, base: string): BundleMember[] {
  if (!shaPattern.test(head) || !shaPattern.test(base) || base === head || !history.endsWith("\0")) throw new Error("Cannot read the tested bundle history");
  const fields = history.slice(0, -1).split("\0");
  if (fields.length === 0 || fields.length % 3 !== 0) throw new Error("Incomplete bundle history");
  const members = new Map<number, string>();
  const heads = new Set<string>();
  let expected = head;
  for (let offset = 0; offset < fields.length; offset += 3) {
    const [commit, parents, title] = fields.slice(offset, offset + 3);
    const [first, second, ...extra] = parents!.split(" ");
    const number = Number(/^Merge of PR ([1-9][0-9]*)$/u.exec(title!)?.[1]);
    if (expected === base || commit !== expected || !shaPattern.test(first ?? "") || !shaPattern.test(second ?? "") || extra.length > 0
      || !Number.isSafeInteger(number) || members.has(number) || heads.has(second!)) {
      throw new Error(`Unexpected merge in the tested bundle: ${commit}`);
    }
    members.set(number, second!);
    heads.add(second!);
    expected = first!;
  }
  if (expected !== base) throw new Error("The bundle does not trace back to its base on main");
  return [...members].reverse().map(([number, testedHead]) => ({ number, head: testedHead }));
}

function checkApi(endpoint: CheckEndpoint, request: RequestCheck,
  { now = () => performance.now(), progress = message => process.stdout.write(`${message}\n`) }: PollOptions,
) {
  return async (method: "GET" | "POST", path: string, expected: number, payload?: object, step?: string): Promise<unknown> => {
    const started = now();
    const timer = step === undefined ? undefined : setTimeout(() => progress(`${step} (${Math.round((now() - started) / 1000)}s elapsed)`), 2_000);
    try {
      const response = await request(`${endpoint.repositoryApi}${path}`, {
        method,
        headers: { Authorization: `Bearer ${endpoint.token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(checkRequestTimeoutMs),
      });
      if (response.status !== expected) throw new Error(`GitHub request ${method} failed (HTTP ${response.status})`);
      return await response.json() as unknown;
    } finally {
      clearTimeout(timer);
    }
  };
}

async function actionsChecks(api: ReturnType<typeof checkApi>, head: string, name: string, step?: string): Promise<CheckRun[]> {
  const query = `/commits/${head}/check-runs?check_name=${name}&app_id=${githubActionsApp}&filter=all&per_page=100`;
  return retryCheck(async () => {
    const reply = await api("GET", query, 200, undefined, step) as { total_count: number; check_runs: CheckRun[] } | null;
    if (!Array.isArray(reply?.check_runs) || reply.total_count !== reply.check_runs.length) throw new Error(`Incomplete ${name} check list`);
    if (reply.check_runs.some(check => typeof check?.name !== "string" || !shaPattern.test(check.head_sha) || !Number.isSafeInteger(check.id) || check.id <= 0)) {
      throw new Error(`Invalid ${name} check list entry`);
    }
    return reply.check_runs.filter(check => check.name === name && check.head_sha === head && check.app?.id === githubActionsApp);
  });
}

async function awaitGuardrails(api: ReturnType<typeof checkApi>, head: string, { now = () => performance.now(), wait = delay }: PollOptions): Promise<void> {
  const started = now();
  const end = started + guardrailsDeadlineMs;
  while (now() < end) {
    const matching = await actionsChecks(api, head, "guardrails");
    const latest = matching.sort((left, right) => right.id - left.id)[0];
    if (latest?.status === "completed") {
      if (latest.conclusion === "success") return;
      throw new Error(`Guardrails on the bundle concluded ${latest.conclusion ?? "without a result"}`);
    }
    if (latest && !["queued", "in_progress", "waiting", "requested", "pending"].includes(latest.status)) throw new Error(`Unexpected Guardrails status: ${latest.status}`);
    process.stdout.write(`Waiting for Guardrails on the bundle (${Math.floor((now() - started) / 1000)}s elapsed)\n`);
    await wait(Math.max(0, Math.min(5_000, end - now())));
  }
  throw new Error("Timed out waiting for Guardrails on the bundle");
}

async function retryCheck<Answer>(operation: () => Promise<Answer>): Promise<Answer> {
  try { return await operation(); }
  catch (first) {
    try { return await operation(); }
    catch (second) {
      throw new AggregateError([first, second], `GitHub request failed twice: ${String(second)}`, { cause: second });
    }
  }
}

export async function publishBundleChecks(history: string, head: string, base: string, endpoint: CheckEndpoint,
  request: RequestCheck = fetch, poll: PollOptions = {},
): Promise<BundleMember[]> {
  const { runAttempt } = endpoint;
  if (!runAttempt || !/^[1-9][0-9]*$/u.test(runAttempt) || !Number.isSafeInteger(Number(runAttempt))) {
    throw new Error("Missing or invalid GitHub Actions run attempt");
  }
  const members = bundleMembers(history, head, base);
  const api = checkApi(endpoint, request, poll);
  await awaitGuardrails(api, head, poll);
  const attempted: BundleMember[] = [];
  const postStatus = async (member: BundleMember, state: StatusState) => {
    const payload: CommitStatus = {
      state, context: resultName, target_url: endpoint.runUrl,
      description: `PR #${member.number} in bundle ${head.slice(0, 12)}, attempt ${runAttempt}`,
    };
    const step = state === "failure" ? "Rolling back" : `Posting ${state}`;
    const receipt = await api("POST", `/statuses/${member.head}`, 201, payload, `${step} ${resultName} for PR #${member.number}`) as
      (CommitStatus & { id: number }) | null;
    if (!receipt || !Number.isSafeInteger(receipt.id) || receipt.id <= 0 || receipt.context !== payload.context ||
      receipt.state !== state || receipt.description !== payload.description || receipt.target_url !== payload.target_url) {
      throw new Error(`GitHub did not confirm ${state} ${resultName} for PR #${member.number} at ${member.head}`);
    }
  };
  try {
    for (const member of members) {
      attempted.push(member);
      await retryCheck(() => postStatus(member, "pending"));
    }
    for (const member of members) await retryCheck(() => postStatus(member, "success"));
  } catch (error) {
    const results = await Promise.allSettled(attempted.map(member => retryCheck(() => postStatus(member, "failure"))));
    const failures = results.flatMap((result, index) =>
      result.status === "rejected" ? [{ member: attempted[index]!, error: result.reason as unknown }] : []);
    if (failures.length) {
      const affected = failures.map(({ member }) => `PR #${member.number} at ${member.head}`).join(", ");
      throw new AggregateError([error, ...failures.map(failure => failure.error)],
        `Could not confirm ci-result rollback for ${affected}: ${String(error)}`, { cause: error });
    }
    throw error;
  }
  for (const member of members) process.stdout.write(`Posted ci-result for PR #${member.number} at ${member.head}\n`);
  return members;
}

async function main(): Promise<void> {
  const { GITHUB_SHA, GITHUB_ACTOR, GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, CI_QUEUE_BASE, CI_ACTIONS_TOKEN } = process.env;
  const event = ciEvent();
  if (!isQueuePush(event) || GITHUB_ACTOR !== mergifyActor || GITHUB_REPOSITORY !== CAIRN_SOURCE_REPOSITORY) {
    throw new Error("Only a Mergify queue push in the Cairn repository can publish bundle statuses");
  }
  if (!GITHUB_SHA || !shaPattern.test(GITHUB_SHA) || !GITHUB_API_URL || !GITHUB_SERVER_URL || !GITHUB_RUN_ID || !CI_ACTIONS_TOKEN) {
    throw new Error("Missing GitHub Actions context for bundle statuses");
  }
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], { encoding: "utf8", windowsHide: true });
  const root = process.cwd();
  const base = ciBase(root, event);
  if (!base || base !== CI_QUEUE_BASE || git("rev-parse", "HEAD").trim() !== GITHUB_SHA) throw new Error("The tested bundle and its base must match the checkout");
  assertQueueDiff(root, base, changedPaths(root, undefined, base));
  const history = git("log", "--first-parent", "-z", "--format=%H%x00%P%x00%s", `${base}..${GITHUB_SHA}`);
  await publishBundleChecks(history, GITHUB_SHA, base, {
    repositoryApi: `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}`,
    token: CI_ACTIONS_TOKEN,
    runAttempt: GITHUB_RUN_ATTEMPT,
    runUrl: `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
  });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(); }
  catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("queue-result.mts", started, Number(process.exitCode ?? 0), process.env); }
}
