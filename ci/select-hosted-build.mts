#!/usr/bin/env node
// Picks the build the hosted install check runs: the newest commit on main whose four files are all published by the workflow.
// A newer commit without them is skipped and named; an explicit build either qualifies or fails.
import { appendFileSync } from "node:fs";
import { REPOSITORY, TAG_PREFIX } from "../scripts/archive-names.mts";
import { isWorkflowBuild, pageStep } from "../scripts/build-release-rules.mts";
import { isMainModule } from "../scripts/main-module.mts";
import { buildFileNames, missingBuildFiles, readBuildFiles, type Request } from "../scripts/release-builds.mts";
import { GITHUB_API_ORIGIN } from "../packages/contract/src/config-values.ts";

export type ReleaseListing = { tag_name: string; draft: boolean; created_at: string; author: { login: string } | null; assets: { name: string; state: string }[] };

export const NO_BUILD = "No published build";

/** Why a build's own release cannot be the hosted build, or undefined when it can; only builds from before the shared pre-release have one. */
function disqualified(release: ReleaseListing): string | undefined {
  if (!isWorkflowBuild({ tag: release.tag_name, author: release.author?.login ?? "", createdAt: release.created_at })) return "not a workflow build";
  if (release.draft) return "draft";
  const build = release.tag_name.slice(TAG_PREFIX.length);
  const missing = buildFileNames(build).filter(name => !release.assets.some(asset => asset.name === name && asset.state === "uploaded"));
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
  if (requested && !/^[0-9a-f]{40}$/u.test(requested)) throw new Error(`${NO_BUILD}: ${requested} is not a full commit SHA`);
  const files = await readBuildFiles({ repository: REPOSITORY, request, api, token });
  const notPublished = async (build: string): Promise<string | undefined> => {
    const missing = missingBuildFiles(files, build);
    if (missing.length === 0) return undefined;
    const release = await read(`releases/tags/${TAG_PREFIX}${build}`, true) as ReleaseListing | undefined;
    if (release) return disqualified(release);
    return missing.length === buildFileNames(build).length ? "no build" : `not uploaded: ${missing.join(", ")}`;
  };
  if (requested) {
    const reason = await notPublished(requested) ?? await offMain(requested);
    if (reason) throw new Error(`${NO_BUILD}: ${requested} (${reason})`);
    return { build: requested, skipped: [] };
  }
  const commits = await read("commits?sha=main&per_page=100") as { sha: string }[], skipped: string[] = [];
  for (const { sha } of commits) {
    const reason = await notPublished(sha);
    if (!reason) return { build: sha, skipped };
    skipped.push(`${sha}: ${reason}`);
  }
  throw new Error([`${NO_BUILD}: none of main's newest ${commits.length} commits has a complete workflow build`, ...skipped.map(line => `Skipped ${line}`)].join("\n"));
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const { build, skipped } = await selectHostedBuild(process.env.REQUESTED_BUILD || undefined, fetch, process.env.GITHUB_API_URL, process.env.GITHUB_TOKEN);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `build=${build}\n`);
  const lines = [`Hosted install build: ${build}`, ...skipped.map(line => `Skipped newer commit ${line}`)];
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}
