#!/usr/bin/env node
// Picks the build the hosted install check runs: the newest complete, workflow-published release whose commit is on main.
import { appendFileSync } from "node:fs";
import { REPOSITORY, archiveName, bootstrapName } from "../scripts/archive-names.mts";
import { isWorkflowBuild } from "../scripts/build-archive.mts";
import { isMainModule } from "../scripts/main-module.mts";
import { GITHUB_API_ORIGIN } from "../packages/contract/src/config.ts";

export type ReleaseListing = { tag_name: string; draft: boolean; created_at: string; author: { login: string } | null; assets: { name: string; state: string }[] };
type Request = (url: string, init: RequestInit) => Promise<Response>;

export const NO_BUILD = "No published build";

/** All four archive files are on the release and finished uploading; a release exists before its uploads end. */
export function qualifies(release: ReleaseListing): boolean {
  if (release.draft || !isWorkflowBuild({ tag: release.tag_name, author: release.author?.login ?? "", createdAt: release.created_at })) return false;
  const build = release.tag_name.slice("build-".length);
  const names = [archiveName(build), bootstrapName(build)].flatMap(name => [name, `${name}.sha256`]);
  return names.every(name => release.assets.some(asset => asset.name === name && asset.state === "uploaded"));
}

export async function selectHostedBuild(requested: string | undefined, request: Request, api = GITHUB_API_ORIGIN, token?: string): Promise<string> {
  const headers: Record<string, string> = { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const read = async (path: string, missingOk = false): Promise<unknown> => {
    const response = await request(`${api}/repos/${REPOSITORY}/${path}`, { headers, signal: AbortSignal.timeout(30_000) });
    if (missingOk && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub API ${path} answered HTTP ${response.status}`);
    return response.json();
  };
  const onMain = async (build: string) => {
    const comparison = await read(`compare/main...${build}`, true) as { status?: string } | undefined;
    return comparison?.status === "identical" || comparison?.status === "behind";
  };
  if (requested) {
    if (!/^[0-9a-f]{40}$/u.test(requested)) throw new Error(`${NO_BUILD}: ${requested} is not a full commit SHA`);
    const release = await read(`releases/tags/build-${requested}`, true) as ReleaseListing | undefined;
    if (!release || !qualifies(release) || !await onMain(requested)) throw new Error(`${NO_BUILD}: build-${requested} is not a complete workflow release on main`);
    return requested;
  }
  const releases = await read("releases?per_page=30") as ReleaseListing[];
  for (const release of [...releases].sort((left, right) => right.created_at.localeCompare(left.created_at))) {
    const build = release.tag_name.slice("build-".length);
    if (qualifies(release) && await onMain(build)) return build;
  }
  throw new Error(`${NO_BUILD}: none of the newest ${releases.length} releases is a complete workflow build on main`);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const build = await selectHostedBuild(process.env.REQUESTED_BUILD || undefined, fetch, process.env.GITHUB_API_URL, process.env.GITHUB_TOKEN);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `build=${build}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Hosted install build: ${build}\n`);
  console.log(build);
}
