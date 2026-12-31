import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RepairReady } from "@cairn/contract/review-history-tools";
import { PRODUCED } from "@cairn/review-store/risk";
import { singleMergeBase } from "./stored-run.ts";

const runFile = promisify(execFile);
const FETCH_LIMIT_MILLISECONDS = 120_000;
const FILE_LIST_BYTES = 64 * 1024 * 1024;
type Git = ((...args: string[]) => Promise<string>) & { command?: string };

export type OlderCommitDifference =
  | Readonly<{ commit: string; text: string; unseen: readonly string[]; conflicted: readonly string[] }>
  | Readonly<{ commit: string; leftOut: string }>;

export interface RepairDifference {
  readonly ownReview: boolean;
  readonly text: string;
  /** Every changed file, including files named without their content. */
  readonly files: readonly string[];
  /** Every file of the head commit. */
  readonly present: ReadonlySet<string>;
  /** Changed files the text leaves out: generated ones, and those git calls binary. */
  readonly unseen: readonly string[];
  readonly conflicted: readonly string[];
  readonly older: readonly OlderCommitDifference[];
}

export async function readRepairHead(openGit: () => Git, repo: string, remote: string, pr: number, targetBranch: string, head: string) {
  const target = `refs/remotes/${remote}/${targetBranch}`;
  const pull = `refs/cairn/repair/${pr}`;
  const run = (...args: string[]) => runFile(openGit().command ?? "git", ["-C", repo, ...args],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: FETCH_LIMIT_MILLISECONDS, maxBuffer: FILE_LIST_BYTES, windowsHide: true });
  const fetch = (...refs: string[]) => run("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, ...refs);
  await fetch(`+refs/heads/${targetBranch}:${target}`, `+refs/pull/${pr}/head:${pull}`);
  const git = openGit();
  const fetched = await git("rev-parse", "--verify", `${pull}^{commit}`);
  if (fetched !== head) throw new Error(`the pull request's head is ${fetched}, not ${head}`);
  const mergeBase = await singleMergeBase(git, target, head);
  if (mergeBase === head) throw new Error(`${head} is already in ${targetBranch}`);
  const files = (await run("diff", "--name-only", "-z", "--no-renames", mergeBase, head, "--")).stdout.split("\0").filter(Boolean).sort();
  return { mergeBase, files, fetch, run };
}

/** A command that ended with 1, which git uses for an answer; anything else stays an error. */
function answeredOne(error: unknown): { stdout: string } | undefined {
  const { status, stdout } = error as { status?: unknown; stdout?: unknown };
  return status === 1 && typeof stdout === "string" ? { stdout } : undefined;
}

/** The reviewed commit with the target branch's newer work merged in; conflicts stay in the files as git marks them. */
async function reviewedOnto(git: Git, reviewed: string, base: string): Promise<{ tree: string; conflicted: string[] }> {
  let output: string;
  try { return { tree: (await git("merge-tree", "--write-tree", "-z", "--messages", reviewed, base)).split("\0")[0]!, conflicted: [] }; }
  catch (error) {
    const answer = answeredOne(error);
    if (!answer) throw error;
    output = answer.stdout;
  }
  const parts = output.split("\0");
  const conflicted = new Set<string>();
  for (let index = parts.indexOf("") + 1; index > 0 && Number(parts[index]) > 0;) {
    const paths = parts.slice(index + 1, index + 1 + Number(parts[index]));
    const kind = parts[index + 1 + paths.length] ?? "";
    if (kind === "CONFLICT (contents)") for (const path of paths) conflicted.add(path);
    else if (kind.startsWith("CONFLICT")) throw new Error(`git cannot show this conflict as text: ${kind} in ${paths.join(", ")}`);
    index += paths.length + 3;
  }
  if (conflicted.size === 0) throw new Error("git named no file for its merge conflict");
  return { tree: parts[0]!, conflicted: [...conflicted] };
}

async function ensureCommit(openGit: () => Git, fetch: (...refs: string[]) => Promise<unknown>, commit: string): Promise<void> {
  try { await openGit()("cat-file", "-e", commit); }
  catch (error) {
    // 1 says the commit isn't here; any other failure is git's own.
    if (!answeredOne(error)) throw error;
    await fetch(commit);
  }
}

async function diffFromCommit(git: Git, commit: string, base: string, head: string) {
  const { tree, conflicted } = await reviewedOnto(git, commit, base);
  // "added<TAB>removed<TAB>path", with "-" for both counts of a binary file.
  const changed = (await git("diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", tree, head, "--")).split("\0").filter(Boolean)
    .map(entry => ({ binary: entry.startsWith("-\t-\t"), file: entry.replace(/^[^\t]*\t[^\t]*\t/u, "") }));
  const files = changed.map(({ file }) => file);
  const unseen = changed.filter(({ binary, file }) => binary || PRODUCED.test(file)).map(({ file }) => file);
  try {
    const text = await git("diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", tree, head, "--",
      ...unseen.map(file => `:(exclude,literal)${file}`));
    return { text, files, unseen, conflicted };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOBUFS") throw new Error("too large: the difference is over 1 MiB", { cause: error });
    throw error;
  }
}

async function readOlderDifference(openGit: () => Git, fetch: (...refs: string[]) => Promise<unknown>,
  commit: string, base: string, head: string): Promise<OlderCommitDifference> {
  try {
    await ensureCommit(openGit, fetch, commit);
    const { text, unseen, conflicted } = await diffFromCommit(openGit(), commit, base, head);
    return { commit, text, unseen, conflicted };
  } catch (error) {
    return { commit, leftOut: error instanceof Error ? error.message : "could not read difference" };
  }
}

/** What the author changed since the review, excluding the target branch's own work. */
export async function readRepairDifference(openGit: () => Git, repo: string, remote: string, pr: number, head: string,
  { reviewed, mergeBase, targetBranch, findings }: RepairReady, pinned?: Pick<Awaited<ReturnType<typeof readRepairHead>>, "files" | "mergeBase">): Promise<RepairDifference> {
  const { mergeBase: base, files, run, fetch } = await readRepairHead(openGit, repo, remote, pr, targetBranch, head);
  if (pinned && (base !== pinned.mergeBase || JSON.stringify(files) !== JSON.stringify(pinned.files))) throw new Error("The head diff changed after starting the repair check");
  const git = openGit();
  const present = new Set((await run("ls-tree", "-r", "-z", "--name-only", "--full-tree", head)).stdout.split("\0"));
  if (reviewed === head) {
    return { ownReview: true, text: "", files: [], present, unseen: [], conflicted: [], older: [] };
  }
  await ensureCommit(openGit, fetch, reviewed);
  try { await git("merge-base", "--is-ancestor", mergeBase, base); }
  catch (error) {
    if (answeredOne(error)) throw new Error("the branch now starts from an older place than the reviewed one", { cause: error });
    throw error;
  }
  const basis = await diffFromCommit(git, reviewed, base, head);
  const olderCommits = [...new Set(findings.filter(({ commit }) => commit !== reviewed).map(({ commit }) => commit))];
  const older: OlderCommitDifference[] = [];
  for (const commit of olderCommits) older.push(await readOlderDifference(openGit, fetch, commit, base, head));
  return { ownReview: false, ...basis, present, older };
}
