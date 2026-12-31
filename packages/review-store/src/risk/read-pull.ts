import { GITHUB_COMPARE_FILE_LIMIT } from "@cairn/contract/review-history-tools";
import type { ChangedFile } from "./diff-facts.ts";

const FILES_PER_PAGE = 100;
// GitHub lists at most this many files per pull request or comparison.
const PULL_FILES_CAP = 3000;

export type GitHubRequest = (endpoint: string) => Promise<unknown>;
export type PullTarget = Readonly<{
  repository: string;
  headSha: string;
  /** The number the caller was given or has recorded. */
  pr: number | undefined;
  /** A base branch explicitly named, never a parser's default. */
  base: string | undefined;
  /** The base commit the review was made against; the comparison starts there. */
  baseCommit?: string | undefined;
  /** The expected merge base, independently read for this PR and pinned target tip. */
  mergeBase?: string | undefined;
}>;
export type PullMissing = "target" | "no-base" | "pull-request" | "comparison" | "answer-commit" | "in-base" | "empty" |
  "file-limit" | "files-page" | "page-limit" | "head" | "changed";
export type PullReading =
  | Readonly<{
    read: true; headSha: string; pr: number | undefined; files: readonly ChangedFile[];
    /** The merge base of the comparison that supplied the files. */
    mergeBaseSha: string | undefined;
    inBase?: true;
  }>
  | Readonly<{ read: false; missing: PullMissing; cause?: unknown }>;

class Unread extends Error {
  readonly missing: PullMissing;
  constructor(missing: PullMissing, options?: ErrorOptions) {
    super(missing, options);
    this.missing = missing;
  }
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value !== null && typeof value === "object" ? value as Fields : {});
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function need(condition: boolean, missing: PullMissing): asserts condition {
  if (!condition) throw new Unread(missing);
}

async function ask(request: GitHubRequest, endpoint: string, missing: PullMissing): Promise<unknown> {
  try {
    return await request(endpoint);
  } catch (error) {
    throw new Unread(missing, { cause: error });
  }
}

async function readPull(request: GitHubRequest, route: string) {
  const pull = fields(await ask(request, route, "pull-request"));
  const head = fields(pull.head).sha;
  const { sha: base, ref: baseRef } = fields(pull.base);
  const count = pull.changed_files;
  need(typeof head === "string" && typeof base === "string" && typeof baseRef === "string" && isCount(count), "pull-request");
  return { number: pull.number, head: head.toLowerCase(), base, baseRef, count };
}

/**
 * The given number if GitHub names that pull request for the commit, else the one open pull request whose head is exactly
 * the commit. An unchecked number would take another change's rounds out of the history.
 */
async function pullFor(request: GitHubRequest, repository: string, headSha: string, given: number | undefined): Promise<number | undefined> {
  const rows = await ask(request, `${repository}/commits/${headSha}/pulls?per_page=100`, "pull-request");
  need(Array.isArray(rows) && rows.length < 100, "pull-request");
  if (given !== undefined && rows.some((row) => fields(row).number === given)) return given;
  const open = rows.map(fields).filter((pull) => pull.state === "open" && fields(pull.head).sha === headSha);
  const number = open.length === 1 ? open[0]?.number : undefined;
  return isCount(number) ? number : undefined;
}

// A submodule moves as one line of text, which says nothing about what it brings in.
const SUBMODULE = /^@@[^\n]*\n[-+]Subproject commit [0-9a-f]{40}/;

function changedFile(row: unknown, missing: PullMissing): ChangedFile {
  const { filename, previous_filename: previous, status, additions, deletions, patch } = fields(row);
  need(typeof filename === "string" && filename !== "" && typeof status === "string" && isCount(additions) && isCount(deletions), missing);
  need(status !== "renamed" || typeof previous === "string", missing);
  return {
    filename, status, additions, deletions,
    ...(typeof previous === "string" ? { previousFilename: previous } : {}),
    ...(typeof patch === "string" && SUBMODULE.test(patch) ? { submodule: true } : {}),
  };
}

// A removed file's URL names the base, so only the other rows show which head a page belongs to.
function belongsTo(row: unknown, headSha: string): boolean {
  const { status, contents_url: url } = fields(row);
  return status === "removed" || (typeof url === "string" && URL.canParse(url) && new URL(url).searchParams.get("ref") === headSha);
}

/** The pull request's own paged list, which only describes its current head. */
async function readList(request: GitHubRequest, route: string, headSha: string, base: string,
  pin?: Readonly<{ number: number; baseCommit: string }>): Promise<ChangedFile[]> {
  const before = await readPull(request, route);
  need(before.head === headSha, "head");
  need(before.baseRef === base, "changed");
  need(pin === undefined || (before.number === pin.number && before.base === pin.baseCommit), "changed");
  need(before.count < PULL_FILES_CAP, "page-limit");
  const files = new Map<string, ChangedFile>();
  for (let page = 1; page <= Math.ceil(before.count / FILES_PER_PAGE); page += 1) {
    const rows = await ask(request, `${route}/files?per_page=${FILES_PER_PAGE}&page=${page}`, "files-page");
    need(Array.isArray(rows), "files-page");
    need(rows.length === Math.min(FILES_PER_PAGE, before.count - files.size), "changed");
    need(rows.every((row) => belongsTo(row, headSha)), "head");
    for (const file of rows.map((row) => changedFile(row, "files-page"))) {
      need(!files.has(file.filename), "changed");
      files.set(file.filename, file);
    }
  }
  const after = await readPull(request, route);
  need(after.head === headSha, "head");
  need(after.base === before.base && after.baseRef === base && after.count === before.count, "changed");
  need(pin === undefined || after.number === pin.number, "changed");
  return [...files.values()];
}

const lastSha = (commits: unknown): unknown => (Array.isArray(commits) ? fields(commits.at(-1)).sha : undefined);

// The comparison starts at the merge base and also answers for a commit that is no longer the head.
async function compare(request: GitHubRequest, repository: string, base: string, headSha: string) {
  const endpoint = `${repository}/compare/${base.split("/").map(encodeURIComponent).join("/")}...${headSha}`;
  const answer = fields(await ask(request, endpoint, "comparison"));
  const { status, total_commits: total, commits, files } = answer;
  if (status === "behind" || status === "identical") {
    need(fields(answer.merge_base_commit).sha === headSha, "answer-commit");
    return { inBase: true as const };
  }
  need((status === "ahead" || status === "diverged") && Array.isArray(commits) && isCount(total) && Array.isArray(files), "comparison");
  // A long range lists only its first commits, so the last one is asked for by itself.
  const last = total > commits.length
    ? lastSha(fields(await ask(request, `${endpoint}?per_page=1&page=${total}`, "comparison")).commits)
    : lastSha(commits);
  need(last === headSha, "answer-commit");
  const mergeBase = fields(answer.merge_base_commit).sha;
  return {
    inBase: false as const, mergeBaseSha: typeof mergeBase === "string" ? mergeBase : undefined,
    files: files.map((row) => changedFile(row, "comparison")),
  };
}

async function readChange(target: PullTarget, request: GitHubRequest, headSha: string) {
  const repository = `repos/${target.repository}`;
  if (target.mergeBase !== undefined) {
    const { pr, base, baseCommit, mergeBase } = target;
    need(pr !== undefined && base !== undefined && baseCommit !== undefined, "target");
    const route = `${repository}/pulls/${pr}`;
    const check = async () => {
      const current = await readPull(request, route);
      need(current.number === pr && current.head === headSha && current.baseRef === base && current.base === baseCommit, "changed");
    };
    await check();
    const comparison = await compare(request, repository, baseCommit, headSha);
    need(!comparison.inBase && comparison.mergeBaseSha === mergeBase, "changed");
    const files = comparison.files.length < GITHUB_COMPARE_FILE_LIMIT ? comparison.files : await readList(request, route, headSha, base, { number: pr, baseCommit });
    await check();
    return { pr, mergeBaseSha: mergeBase, files };
  }
  const pr = await pullFor(request, repository, headSha, target.pr);
  const route = pr === undefined ? undefined : `${repository}/pulls/${pr}`;
  // The pull request's list is checked against a branch name, so that is read only when needed.
  const branch = async (from: string) => target.base ?? (await readPull(request, from)).baseRef;
  let from = target.baseCommit ?? target.base;
  if (from === undefined) {
    need(route !== undefined, "no-base");
    from = await branch(route);
  }
  const comparison = await compare(request, repository, from, headSha);
  if (comparison.inBase) {
    need(route !== undefined && (await readPull(request, route)).head === headSha, "in-base");
    return { pr, mergeBaseSha: undefined, inBase: true as const, files: await readList(request, route, headSha, await branch(route)) };
  }
  const { mergeBaseSha } = comparison;
  if (comparison.files.length < GITHUB_COMPARE_FILE_LIMIT) return { pr, mergeBaseSha, files: comparison.files };
  need(route !== undefined, "file-limit");
  return { pr, mergeBaseSha: undefined, files: await readList(request, route, headSha, await branch(route)) };
}

/** The change's files at exactly `headSha`, or what could not be read. Never a partial list. */
export async function readPullFiles(target: PullTarget, request: GitHubRequest): Promise<PullReading> {
  const headSha = typeof target.headSha === "string" ? target.headSha.toLowerCase() : "";
  if (!/^[\w-]+\/(?!\.\.?$)[\w.-]+$/.test(target.repository) || !/^[0-9a-f]{40}$/.test(headSha) || target.base === "" ||
      (target.pr !== undefined && (!Number.isSafeInteger(target.pr) || target.pr < 1))) return { read: false, missing: "target" };
  try {
    const change = await readChange(target, request, headSha);
    need(change.files.length > 0, "empty");
    return { read: true, headSha, ...change };
  } catch (error) {
    if (error instanceof Unread) {
      return { read: false, missing: error.missing, ...(error.cause === undefined ? {} : { cause: error.cause }) };
    }
    throw error;
  }
}
