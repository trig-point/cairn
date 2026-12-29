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
type RequestCheck = (url: string, options: RequestInit) => Promise<Response>;
type BundleMember = { number: number; head: string };
type CheckEndpoint = { repositoryApi: string; token: string; runUrl: string };
type CheckRun = { id: number; name: string; head_sha: string; status: string; conclusion?: string | null; app?: { id: number } };
type PollOptions = { now?: () => number; wait?: (milliseconds: number) => Promise<void> };
const guardrailsDeadlineMs = 90_000;
const checkRequestTimeoutMs = 5_000;

export function bundleMembers(history: string, head: string, base: string): BundleMember[] {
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

function checkApi(endpoint: CheckEndpoint, request: RequestCheck) {
  return async (method: "GET" | "POST" | "PATCH", path: string, expected: number, payload?: object): Promise<unknown> => {
    const response = await request(`${endpoint.repositoryApi}${path}`, {
      method,
      headers: { Authorization: `Bearer ${endpoint.token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(checkRequestTimeoutMs),
    });
    if (response.status !== expected) throw new Error(`GitHub check request ${method} failed (HTTP ${response.status})`);
    return response.json();
  };
}

async function awaitGuardrails(api: ReturnType<typeof checkApi>, head: string, { now = () => performance.now(), wait = delay }: PollOptions): Promise<void> {
  const started = now();
  const end = started + guardrailsDeadlineMs;
  const query = `/commits/${head}/check-runs?check_name=guardrails&app_id=${githubActionsApp}&filter=all&per_page=100`;
  while (now() < end) {
    const reply = await api("GET", query, 200) as { total_count: number; check_runs: CheckRun[] };
    if (!Array.isArray(reply?.check_runs) || reply.total_count !== reply.check_runs.length) throw new Error("Incomplete Guardrails check list");
    const matching = reply.check_runs.filter(check => check.name === "guardrails" && check.head_sha === head && check.app?.id === githubActionsApp);
    if (matching.some(check => !Number.isSafeInteger(check.id) || check.id <= 0)) throw new Error("Invalid Guardrails check ID");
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
    catch (second) { throw new AggregateError([first, second], `GitHub check write failed twice: ${String(second)}`, { cause: second }); }
  }
}

function checkReceipt(value: unknown, member: BundleMember, status: string, conclusion?: string): number {
  const receipt = value as CheckRun | null;
  if (!receipt || !Number.isSafeInteger(receipt.id) || receipt.id <= 0 || receipt.name !== "ci-result" || receipt.head_sha !== member.head ||
    receipt.app?.id !== githubActionsApp || receipt.status !== status ||
    (conclusion === undefined ? receipt.conclusion != null : receipt.conclusion !== conclusion)) {
    throw new Error(`GitHub did not confirm the Actions ci-result on the tested head for PR #${member.number}`);
  }
  return receipt.id;
}

export async function publishBundleChecks(history: string, head: string, base: string, endpoint: CheckEndpoint,
  request: RequestCheck = fetch, poll: PollOptions = {},
): Promise<BundleMember[]> {
  const members = bundleMembers(history, head, base);
  const api = checkApi(endpoint, request);
  await awaitGuardrails(api, head, poll);
  const created: { id: number; member: BundleMember }[] = [];
  const complete = ({ id, member }: (typeof created)[number], conclusion: "success" | "failure") => retryCheck(async () => {
    const receipt = await api("PATCH", `/check-runs/${id}`, 200, { status: "completed", conclusion });
    if (checkReceipt(receipt, member, "completed", conclusion) !== id) throw new Error(`GitHub returned a different check for PR #${member.number}`);
  });
  try {
    // An interrupted create can leave a pending check. Only a confirmed check ID is allowed to become green.
    for (const member of members) {
      const id = await retryCheck(async () => checkReceipt(await api("POST", "/check-runs", 201, {
        name: "ci-result", head_sha: member.head, status: "in_progress", details_url: endpoint.runUrl,
        output: { title: "Merge queue CI", summary: `Tested PR #${member.number} at ${member.head} in bundle ${head}.` },
      }), member, "in_progress"));
      created.push({ id, member });
    }
    for (const check of created) {
      await complete(check, "success");
      process.stdout.write(`Posted ci-result for PR #${check.member.number} at ${check.member.head}\n`);
    }
  } catch (error) {
    const rollback = await Promise.allSettled(created.map(check => complete(check, "failure")));
    const failures = rollback.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
    if (failures.length) throw new AggregateError([error, ...failures], `Could not mark ${failures.length} bundle checks failed after publication failed: ${String(error)}`, { cause: error });
    throw error;
  }
  return members;
}

async function main(): Promise<void> {
  const { GITHUB_SHA, GITHUB_ACTOR, GITHUB_REPOSITORY, GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_RUN_ID, CI_QUEUE_BASE, CI_ACTIONS_TOKEN } = process.env;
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
    runUrl: `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
  });
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(); }
  catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("queue-result.mts", started, Number(process.exitCode ?? 0), process.env); }
}
