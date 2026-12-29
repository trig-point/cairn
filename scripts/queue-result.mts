#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { CAIRN_SOURCE_REPOSITORY } from "../packages/contract/src/config-values.ts";
import { assertQueueDiff, changedPaths, ciBase, ciEvent, isQueuePush } from "./ci-package-selection.mts";
import { isMainModule } from "./main-module.mts";

const shaPattern = /^[a-f0-9]{40}$/u;
const githubActionsApp = 15368;
const mergifyActor = "mergify[bot]";
type RequestCheck = (url: string, options: RequestInit) => Promise<Response>;
type BundleMember = { number: number; head: string };
type CheckEndpoint = { url: string; token: string; runUrl: string };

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

export async function publishBundleChecks(history: string, head: string, base: string, endpoint: CheckEndpoint, request: RequestCheck = fetch): Promise<BundleMember[]> {
  const members = bundleMembers(history, head, base);
  for (const member of members) {
    const response = await request(endpoint.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "ci-result",
        head_sha: member.head,
        status: "completed",
        conclusion: "success",
        details_url: endpoint.runUrl,
        output: { title: "Merge queue CI passed", summary: `Tested PR #${member.number} at ${member.head} in bundle ${head}.` },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 201) throw new Error(`Could not post ci-result for PR #${member.number} (HTTP ${response.status})`);
    const receipt = await response.json() as { name?: unknown; head_sha?: unknown; conclusion?: unknown; app?: { id?: unknown } };
    if (receipt?.name !== "ci-result" || receipt.head_sha !== member.head || receipt.conclusion !== "success" || receipt.app?.id !== githubActionsApp) {
      throw new Error(`GitHub did not confirm the Actions ci-result on the tested head for PR #${member.number}`);
    }
    process.stdout.write(`Posted ci-result for PR #${member.number} at ${member.head}\n`);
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
    url: `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/check-runs`,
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
