#!/usr/bin/env node
// Picks the build the hosted install check runs: the newest complete, workflow-published build on main. A newer release that
// is still uploading or does not qualify is skipped and named; an explicit build either qualifies or fails.
import { appendFileSync } from "node:fs";
import { REPOSITORY, TAG_PREFIX, archiveName, bootstrapName } from "../scripts/archive-names.mts";
import { isWorkflowBuild, pageStep } from "../scripts/build-release-rules.mts";
import { isMainModule } from "../scripts/main-module.mts";
import { GITHUB_API_ORIGIN } from "../packages/contract/src/config-values.ts";

export type ReleaseListing = { tag_name: string; draft: boolean; created_at: string; author: { login: string } | null; assets: { name: string; state: string }[] };
type Request = (url: string, init: RequestInit) => Promise<Response>;

export const NO_BUILD = "No published build";

/** Why a release cannot be the hosted build, or undefined when it can; a release exists before its uploads end. */
export function disqualified(release: ReleaseListing): string | undefined {
  if (!isWorkflowBuild({ tag: release.tag_name, author: release.author?.login ?? "", createdAt: release.created_at })) return "not a workflow build";
  if (release.draft) return "draft";
  const build = release.tag_name.slice(TAG_PREFIX.length);
  const names = [archiveName(build), bootstrapName(build)].flatMap(name => [name, `${name}.sha256`]);
  const missing = names.filter(name => !release.assets.some(asset => asset.name === name && asset.state === "uploaded"));
  return missing.length > 0 ? `not uploaded: ${missing.join(", ")}` : undefined;
}

export async function selectHostedBuild(requested: string | undefined, request: Request, api = GITHUB_API_ORIGIN, token?: string): Promise<{ build: string; skipped: string[] }> {
  const headers: Record<string, string> = { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const read = async (path: string, missingOk = false): Promise<unknown> => {
    const response = await request(`${api}/repos/${REPOSITORY}/${path}`, { headers, signal: AbortSignal.timeout(30_000) });
    if (missingOk && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub API ${path} answered HTTP ${response.status}`);
    return response.json();
  };
  const offMain = async (build: string) => {
    const comparison = await read(`compare/main...${build}`, true) as { status?: Parameters<typeof pageStep>[0] } | undefined;
    return comparison?.status !== undefined && pageStep(comparison.status, undefined) !== "not on main" ? undefined : "not on main";
  };
  if (requested) {
    if (!/^[0-9a-f]{40}$/u.test(requested)) throw new Error(`${NO_BUILD}: ${requested} is not a full commit SHA`);
    const release = await read(`releases/tags/build-${requested}`, true) as ReleaseListing | undefined;
    const reason = release ? disqualified(release) ?? await offMain(requested) : "no release";
    if (reason) throw new Error(`${NO_BUILD}: build-${requested} (${reason})`);
    return { build: requested, skipped: [] };
  }
  const releases: ReleaseListing[] = [], skipped: string[] = [];
  for (let page = 1, last = false; !last; page++) {
    const listed = await read(`releases?per_page=100&page=${page}`) as ReleaseListing[];
    releases.push(...listed);
    last = listed.length < 100;
  }
  for (const release of releases.sort((left, right) => right.created_at.localeCompare(left.created_at))) {
    const reason = disqualified(release) ?? await offMain(release.tag_name.slice(TAG_PREFIX.length));
    if (!reason) return { build: release.tag_name.slice(TAG_PREFIX.length), skipped };
    skipped.push(`${release.tag_name}: ${reason}`);
  }
  throw new Error([`${NO_BUILD}: none of the ${releases.length} releases is a complete workflow build on main`, ...skipped.map(line => `Skipped ${line}`)].join("\n"));
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const { build, skipped } = await selectHostedBuild(process.env.REQUESTED_BUILD || undefined, fetch, process.env.GITHUB_API_URL, process.env.GITHUB_TOKEN);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `build=${build}\n`);
  const lines = [`Hosted install build: ${build}`, ...skipped.map(line => `Skipped newer release ${line}`)];
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}
