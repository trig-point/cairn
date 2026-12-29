import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RepairReady } from "@cairn/contract/review-history-tools";
import { PRODUCED } from "@cairn/review-store/risk";
import { singleMergeBase } from "./stored-run.ts";

const runFile = promisify(execFile);
const FETCH_LIMIT_MILLISECONDS = 120_000;
const FILE_LIST_BYTES = 64 * 1024 * 1024;
type Git = ((...args: string[]) => Promise<string>) & { command?: string };

export interface RepairDifference {
  readonly text: string;
  /** Every changed file, including files named without their content. */
  readonly files: readonly string[];
  /** Every file of the head commit. */
  readonly present: ReadonlySet<string>;
  /** Changed files the text leaves out: generated ones, and those git calls binary. */
  readonly unseen: readonly string[];
  readonly conflicted: readonly string[];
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

/** What the author changed since the review, excluding the target branch's own work. */
export async function readRepairDifference(openGit: () => Git, repo: string, remote: string, pr: number, head: string,
  { reviewed, mergeBase, targetBranch }: RepairReady): Promise<RepairDifference> {
  const target = `refs/remotes/${remote}/${targetBranch}`;
  const pull = `refs/cairn/repair/${pr}`;
  const run = (...args: string[]) => runFile(openGit().command ?? "git", ["-C", repo, ...args],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: FETCH_LIMIT_MILLISECONDS, maxBuffer: FILE_LIST_BYTES, windowsHide: true });
  const fetch = (...refs: string[]) => run("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, ...refs);
  await fetch(`+refs/heads/${targetBranch}:${target}`, `+refs/pull/${pr}/head:${pull}`);
  await openGit()("cat-file", "-e", reviewed).catch(async (error: unknown) => {
    // 1 says the commit isn't here; any other failure is git's own.
    if (!answeredOne(error)) throw error;
    await fetch(reviewed);
  });
  const git = openGit();
  const fetched = await git("rev-parse", "--verify", `${pull}^{commit}`);
  if (fetched !== head) throw new Error(`the pull request's head is ${fetched}, not ${head}`);
  const base = await singleMergeBase(git, target, head);
  if (base === head) throw new Error(`${head} is already in ${targetBranch}`);
  try { await git("merge-base", "--is-ancestor", mergeBase, base); }
  catch (error) {
    if (answeredOne(error)) throw new Error("the branch now starts from an older place than the reviewed one", { cause: error });
    throw error;
  }
  const { tree, conflicted } = await reviewedOnto(git, reviewed, base);
  // "added<TAB>removed<TAB>path", with "-" for both counts of a binary file.
  const changed = (await git("diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", tree, head, "--")).split("\0").filter(Boolean)
    .map(entry => ({ binary: entry.startsWith("-\t-\t"), file: entry.replace(/^[^\t]*\t[^\t]*\t/u, "") }));
  const files = changed.map(({ file }) => file);
  const unseen = changed.filter(({ binary, file }) => binary || PRODUCED.test(file)).map(({ file }) => file);
  const present = new Set((await run("ls-tree", "-r", "-z", "--name-only", "--full-tree", head)).stdout.split("\0"));
  try {
    const text = await git("diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", tree, head, "--",
      ...unseen.map(file => `:(exclude,literal)${file}`));
    return { text, files, present, unseen, conflicted };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOBUFS") throw new Error("too large: the difference is over 1 MiB", { cause: error });
    throw error;
  }
}
