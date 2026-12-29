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
type BundleCheck = { id: number; member: BundleMember };
type CheckEndpoint = { repositoryApi: string; token: string; runUrl: string; runAttempt: string | undefined };
type CheckRun = { id: number; name: string; head_sha: string; status: string; conclusion?: string | null; app?: { id: number }; output?: { summary?: string | null } | null };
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
  return async (method: "GET" | "POST" | "PATCH", path: string, expected: number, payload?: object, step?: string): Promise<unknown> => {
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
      if (response.status !== expected) throw new Error(`GitHub check request ${method} failed (HTTP ${response.status})`);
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

async function retryCheck<Answer>(operation: () => Promise<Answer>, recover?: (error: unknown) => Promise<void>): Promise<Answer> {
  try { return await operation(); }
  catch (first) {
    await recover?.(first);
    try { return await operation(); }
    catch (second) {
      await recover?.(second);
      throw new AggregateError([first, second], `GitHub check request failed twice: ${String(second)}`, { cause: second });
    }
  }
}

function checkReceipt(value: unknown, member: BundleMember, summary: string, status: string, conclusion?: string): number {
  const receipt = value as CheckRun | null;
  if (!receipt || !Number.isSafeInteger(receipt.id) || receipt.id <= 0 || receipt.name !== resultName || receipt.head_sha !== member.head ||
    receipt.app?.id !== githubActionsApp || receipt.output?.summary !== summary || receipt.status !== status ||
    (conclusion === undefined ? receipt.conclusion != null : receipt.conclusion !== conclusion)) {
    throw new Error(`GitHub did not confirm the Actions ci-result on the tested head for PR #${member.number}`);
  }
  return receipt.id;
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
  const created: BundleCheck[] = [];
  let unresolvedCreate: BundleMember | undefined;
  const summaryFor = (member: BundleMember) =>
    `Tested PR #${member.number} at ${member.head} in bundle ${head}.\n\n[Workflow run](${endpoint.runUrl}), attempt ${runAttempt}`;
  const complete = ({ id, member }: BundleCheck, conclusion: "success" | "failure") => retryCheck(async () => {
    const receipt = await api("PATCH", `/check-runs/${id}`, 200, { status: "completed", conclusion }, `Updating ${resultName} for PR #${member.number}`);
    if (checkReceipt(receipt, member, summaryFor(member), "completed", conclusion) !== id) throw new Error(`GitHub returned a different check for PR #${member.number}`);
  });
  const rollbackChecks = async (checks: BundleCheck[]) => {
    const results = await Promise.allSettled(checks.map(check => complete(check, "failure")));
    return results.flatMap((result, index) => result.status === "rejected" ? [{ member: checks[index]!.member, error: result.reason as unknown }] : []);
  };
  const recoverCreate = async (member: BundleMember, createError: unknown) => {
    try {
      const checks = await actionsChecks(api, member.head, resultName, "Looking up " + resultName + " for PR #" + member.number);
      const summary = summaryFor(member);
      const owned = checks.filter(check => check.output?.summary === summary && !(check.status === "completed" && check.conclusion === "failure"));
      const failures = await rollbackChecks(owned.map(({ id }) => ({ id, member })));
      if (failures.length) throw new AggregateError(failures.map(failure => failure.error), "Could not close unconfirmed check runs");
    } catch (error) {
      unresolvedCreate = member;
      throw new AggregateError([createError, error], `Could not recover an unconfirmed check create: ${String(error)}`, { cause: error });
    }
  };
  try {
    for (const member of members) {
      const summary = summaryFor(member);
      const id = await retryCheck(async () => checkReceipt(await api("POST", "/check-runs", 201, {
        name: resultName, head_sha: member.head, status: "in_progress",
        output: { title: "Merge queue CI", summary },
      }, `Creating ${resultName} for PR #${member.number}`), member, summary, "in_progress"), error => recoverCreate(member, error));
      created.push({ id, member });
    }
    for (const check of created) {
      await complete(check, "success");
      process.stdout.write(`Posted ci-result for PR #${check.member.number} at ${check.member.head}\n`);
    }
  } catch (error) {
    const failures = await rollbackChecks(created);
    const uncertain = failures.map(failure => failure.member);
    if (unresolvedCreate) uncertain.push(unresolvedCreate);
    if (uncertain.length) {
      const affected = uncertain.map(member => `PR #${member.number} at ${member.head}`).join(", ");
      throw new AggregateError([error, ...failures.map(failure => failure.error)], `Bundle checks may still be green for ${affected}: ${String(error)}`, { cause: error });
    }
    throw error;
  }
  return members;
}

async function main(): Promise<void> {
  const { GITHUB_SHA, GITHUB_ACTOR, GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, CI_QUEUE_BASE, CI_ACTIONS_TOKEN } = process.env;
  const event = ciEvent();
  if (!isQueuePush(event) || GITHUB_ACTOR !== mergifyActor || GITHUB_REPOSITORY !== CAIRN_SOURCE_REPOSITORY) {
    throw new Error("Only a Mergify queue push in the Cairn repository can publish bundle checks");
  }
  if (!GITHUB_SHA || !shaPattern.test(GITHUB_SHA) || !GITHUB_API_URL || !GITHUB_SERVER_URL || !GITHUB_RUN_ID || !CI_ACTIONS_TOKEN) {
    throw new Error("Missing GitHub Actions context for bundle checks");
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
