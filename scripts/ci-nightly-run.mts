#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { isMainModule } from "./main-module.mts";

export type PreviousRun = { id: number; head_sha: string; head_branch: string; display_title: string; status: string; conclusion: string | null };
export function shouldRunNightly(sha: string, branch: string, current: number, runs: PreviousRun[]): boolean {
  const previous = runs.filter((run) => run.id < current && run.head_branch === branch && run.display_title === "Nightly" && run.status === "completed")
    .sort((left, right) => right.id - left.id)[0];
  return previous?.head_sha !== sha || previous.conclusion !== "success";
}
function nightlyHistoryUrl(apiBase: string | undefined, repository: string): string {
  if (!apiBase?.trim()) throw new Error("GITHUB_API_URL is required for nightly history");
  return `${apiBase.replace(/\/+$/u, "")}/repos/${repository}/actions/workflows/nightly.yml/runs?per_page=100`;
}
export async function readNightlyHistory(apiBase: string | undefined, repository: string, token: string,
  request: typeof fetch = fetch): Promise<PreviousRun[]> {
  const runs: PreviousRun[] = [];
  for (let page = 1; ; page += 1) {
    const response = await request(`${nightlyHistoryUrl(apiBase, repository)}&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error(`Nightly history failed: HTTP ${response.status}`);
    const history = await response.json() as { workflow_runs?: PreviousRun[]; total_count?: number };
    if (!Array.isArray(history.workflow_runs) || typeof history.total_count !== "number" || !Number.isSafeInteger(history.total_count) || history.total_count < 0) throw new Error("Nightly history has an invalid run list or total_count");
    runs.push(...history.workflow_runs);
    if (runs.length >= history.total_count) return runs;
    if (history.workflow_runs.length < 100) throw new Error("Nightly history stopped before total_count");
  }
}
async function main(): Promise<void> {
  const { GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_SHA, GITHUB_REF_NAME, GITHUB_RUN_ID, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  if (!GITHUB_REPOSITORY || !GITHUB_TOKEN || !GITHUB_SHA || !GITHUB_REF_NAME || !GITHUB_RUN_ID || !GITHUB_OUTPUT || !GITHUB_STEP_SUMMARY) throw new Error("Missing nightly selection environment");
  const runs = await readNightlyHistory(process.env.GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN);
  const run = shouldRunNightly(GITHUB_SHA, GITHUB_REF_NAME, Number(GITHUB_RUN_ID), runs);
  appendFileSync(GITHUB_OUTPUT, `run=${run}\n`);
  appendFileSync(GITHUB_STEP_SUMMARY, run ? "Running nightly suites.\n" : "Skipped: main has not moved since the last nightly.\n");
}
if (isMainModule(process.argv[1], import.meta.url)) await main();
