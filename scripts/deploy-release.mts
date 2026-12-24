import { readFileSync } from "node:fs";
import { GITHUB_HOST } from "../packages/contract/src/config.ts";

const repository = "trig-point/cairn";
const apiRoot = "repos/" + repository;
const webRoot = `https://${GITHUB_HOST}/${repository}`;
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
export type Command = (args: string[], input?: string) => string;
type ReadCommand = (args: string[]) => string;
export type PublicRelease = { tag_name: string; target_commitish: string; body: string };

export function publicReleases(command: ReadCommand, repo = repository): PublicRelease[] {
  const pages = JSON.parse(command(["api", "--paginate", "--slurp", "repos/" + repo + "/releases?per_page=100"])) as {
    tag_name: string; target_commitish: string; body: string | null; draft: boolean; prerelease: boolean;
  }[][];
  return pages.flat().filter(release => release.draft === false && release.prerelease === false && stableTag.test(release.tag_name))
    .sort((left, right) => {
      const leftParts = stableTag.exec(left.tag_name)!;
      const rightParts = stableTag.exec(right.tag_name)!;
      for (const index of [1, 2, 3]) {
        const delta = BigInt(rightParts[index]!) - BigInt(leftParts[index]!);
        if (delta !== 0n) return delta > 0n ? 1 : -1;
      }
      return 0;
    }).map(release => ({ ...release, body: release.body ?? "" }));
}

function latestReleaseTag(command: ReadCommand, repo: string): string {
  return command(["api", "--jq", ".tag_name", `repos/${repo}/releases/latest`]).trim();
}

export function confirmedPageReleases(command: ReadCommand, repo: string, releaseTag?: string): PublicRelease[] {
  if (releaseTag !== undefined && !stableTag.test(releaseTag)) throw new Error("Invalid release tag");
  const releases = publicReleases(command, repo);
  if (releases.length === 0) {
    if (releaseTag !== undefined) throw new Error(`GitHub release ${releaseTag} is missing`);
    return [];
  }
  const latest = latestReleaseTag(command, repo);
  const latestIndex = releases.findIndex(release => release.tag_name === latest);
  if (latestIndex === -1) throw new Error(`GitHub Latest ${latest || "(empty)"} is missing from the stable release list`);
  if (releaseTag !== undefined) {
    const requested = releases.findIndex(release => release.tag_name === releaseTag);
    if (requested === -1) throw new Error(`GitHub release ${releaseTag} is missing`);
    if (requested < latestIndex) throw new Error(`GitHub release ${releaseTag} is newer than GitHub Latest ${latest}`);
  }
  return releases.slice(latestIndex);
}

function groupedNotes(notes: string): string {
  const groups = new Map<string, string[]>();
  for (const line of notes.split("\n")) {
    const pull = /^\*\s+(.+?)(?: by @\S+)? in https:\/\/github\.com\/trig-point\/cairn\/pull\/\d+\s*$/iu.exec(line);
    if (!pull) continue;
    const area = /\b(install|deploy|bootstrap|rollback)\b/iu.test(pull[1]!) ? "Install and deploy"
      : /\b(web|browser|terminal|chat|UI)\b/iu.test(pull[1]!) ? "Web and terminal"
      : /\b(agent|lane|fleet|herdr|gateway)\b/iu.test(pull[1]!) ? "Agents and fleet"
      : "Other changes";
    const entries = groups.get(area) ?? [];
    entries.push(line);
    groups.set(area, entries);
  }
  if (groups.size === 0) return notes;
  return ["Install and deploy", "Web and terminal", "Agents and fleet", "Other changes"].flatMap(area =>
    groups.has(area) ? ["### " + area + "\n" + groups.get(area)!.join("\n")] : []).join("\n\n");
}

type TagRef = { ref: string; object: { type: string; sha: string } };

function nextReleaseTag(latest: string | undefined, target: string, command: Command): { tag: string; pinned: boolean } {
  // The first release is numbered from the root package version.
  const from = latest ?? "v" + (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  const [, major, minor, patch] = stableTag.exec(from)!;
  const prefix = `v${major}.${minor}.`;
  const pages = JSON.parse(command(["api", "--paginate", "--slurp", apiRoot + "/git/matching-refs/tags/" + prefix])) as TagRef[][];
  const refs = new Map(pages.flat().map(entry => [entry.ref, entry.object]));
  // Preserve tags pinned to earlier deploys, including tags with no release.
  for (let nextPatch = BigInt(patch!) + (latest === undefined ? 0n : 1n); ; nextPatch += 1n) {
    const tag = prefix + nextPatch;
    const object = refs.get("refs/tags/" + tag);
    if (object === undefined) return { tag, pinned: false };
    if (object.type === "commit" && object.sha === target) return { tag, pinned: true };
  }
}

export function publishDeployRelease(target: string, rollback: string, command: Command): string {
  const releases = publicReleases(command);
  const latest = releases[0]?.tag_name;
  const taggedCommit = (tag: string) => command(["api", "--jq", ".sha", apiRoot + "/commits/" + tag]).trim();
  const confirmLatest = (tag: string): string => {
    if (taggedCommit(tag) !== target || latestReleaseTag(command, repository) !== tag) {
      throw new Error("GitHub did not confirm the deployed release " + tag + " as Latest");
    }
    return tag;
  };
  const existing = releases.find(release => release.target_commitish === target && taggedCommit(release.tag_name) === target);
  if (existing) return confirmLatest(existing.tag_name);
  const base = latest === undefined ? undefined : taggedCommit(latest);
  if (latest !== undefined && base === target) return confirmLatest(latest);
  if (base !== undefined && (!/^[a-f0-9]{40}$/u.test(base) || command(["api", "--jq", ".status", apiRoot + "/compare/" + base + "..." + target]).trim() !== "ahead")) {
    throw new Error("Deploy target does not advance " + latest);
  }
  const { tag, pinned } = nextReleaseTag(latest, target, command);
  const ref = "refs/tags/" + tag;
  let history = ["- No earlier stable release, so there is nothing to compare with."];
  // Without a previous tag GitHub picks one itself, possibly a Build pre-release, so the first release asks for no notes.
  if (latest !== undefined) {
    const generated = command(["api", "--method", "POST", "--jq", ".body", "-f", "tag_name=" + tag, "-f", "target_commitish=" + target,
      "-f", "previous_tag_name=" + latest, apiRoot + "/releases/generate-notes"]).trim();
    if (!generated) throw new Error("GitHub returned empty release notes");
    history = ["- Previous release commit: " + base, "- Compare: " + webRoot + "/compare/" + latest + "..." + tag, "", "## Changes", "", groupedNotes(generated)];
  }
  const body = ["- Live commit: " + target, "- Kept rollback commit: " + rollback, ...history].join("\n");
  if (!pinned) command(["api", "--method", "POST", "-f", "ref=" + ref, "-f", "sha=" + target, apiRoot + "/git/refs"]);
  command(["release", "create", tag, "--repo", repository, "--target", target, "--verify-tag", "--latest", "--title", tag, "--notes-file", "-"], body);
  return confirmLatest(tag);
}

export async function releasePublication(mode: string, exitCode: number, outcome: string | undefined, publish: () => string | Promise<string>): Promise<{ tag: string } | { error: string } | undefined> {
  if (mode !== "run" || exitCode !== 0 || outcome !== "DONE") return undefined;
  try { return { tag: await publish() }; }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

/** The deploy dispatches this run with a release tag, so an uncancelled skip of its page job means public downloads are off. */
export function releasePagesOutcome(workflowRun: string, view: string): "published" | "off" {
  const failure = "Pages publication did not pass in workflow " + workflowRun;
  let run: { conclusion?: unknown; jobs?: { name?: unknown; conclusion?: unknown }[] };
  try { run = JSON.parse(view) as typeof run; }
  catch (error) { throw new Error(failure, { cause: error }); }
  const page = run.jobs?.find(job => job.name === "page")?.conclusion;
  if (page === "success" && run.conclusion === "success") return "published";
  if (page === "skipped" && (run.conclusion === "skipped" || run.conclusion === "success")) return "off";
  throw new Error(failure);
}

export function dispatchReleasePages(tag: string, command: Command): string {
  const output = command(["api", "--method", "POST", "--input", "-", apiRoot + "/actions/workflows/build-archive.yml/dispatches"], JSON.stringify({
    ref: "main", inputs: { "release-tag": tag }, return_run_details: true,
  }));
  const response = JSON.parse(output.trim() || "null") as { workflow_run_id?: unknown } | null;
  const id = response?.workflow_run_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("GitHub did not return the Pages workflow run for " + tag);
  }
  return String(id);
}
