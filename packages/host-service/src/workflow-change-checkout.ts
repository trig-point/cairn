import { execFile, spawn } from "node:child_process";
import { copyFile, lstat, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  normalizeRepositoryKey, WORKFLOW_CHANGE_FOLDER, workflowPathProblem,
  type WorkflowChangeFile, type WorkflowChangeResultMessage,
} from "@cairn/contract";

const run = promisify(execFile);
const ACTIONS_FOLDER = ".github/actions/";
const GIT_MILLISECONDS = 60_000;
/** The modes git writes for no file and for a submodule. */
const ABSENT = "000000";
const SUBMODULE = "160000";
/** Far past what the host takes, so a huge file is refused. */
const MAX_GIT_BYTES = 8 * 1024 * 1024;

/** A refusal the person can act on; its message is shown as it is. */
export class WorkflowCheckoutError extends Error {}

export type WorkflowCheckout = Readonly<{
  root: string; repository: string; branch: string; head: string;
  files: readonly WorkflowChangeFile[];
  /** Files under .github/actions/ that differ from the pushed head. */
  unpushedActions: readonly string[];
}>;

const gitOptions = (environment: NodeJS.ProcessEnv, index?: string) => ({
  env: { ...environment, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: index, GIT_TERMINAL_PROMPT: "0" },
  timeout: GIT_MILLISECONDS,
});

async function gitBytes(root: string, environment: NodeJS.ProcessEnv, args: readonly string[], index?: string): Promise<Buffer> {
  const { stdout } = await run("git", ["-C", root, ...args], { ...gitOptions(environment, index), maxBuffer: MAX_GIT_BYTES, encoding: "buffer", windowsHide: true });
  return stdout;
}

const git = async (root: string, environment: NodeJS.ProcessEnv, args: readonly string[], index?: string): Promise<string> =>
  (await gitBytes(root, environment, args, index)).toString("utf8");

const refuse = (message: string, cause?: unknown): never => { throw new WorkflowCheckoutError(message, { cause }); };
const hasCode = (error: unknown, code: string): boolean => error instanceof Error && "code" in error && error.code === code;
const records = (output: string): string[] => output.split("\0").filter(record => record !== "");

/** Takes the paths' state on disk into the index at `index`, the way git would for a commit. */
async function takeIn(root: string, environment: NodeJS.ProcessEnv, index: string, paths: readonly string[]): Promise<void> {
  const child = spawn("git", ["-C", root, "update-index", "-z", "--add", "--remove", "--replace", "--stdin"],
    { ...gitOptions(environment, index), stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  let said = "";
  child.stderr.on("data", (chunk: Buffer) => { said += chunk.toString("utf8"); });
  const ended = new Promise<number | null>((settle, fail) => { child.once("error", fail).once("close", settle); });
  child.stdin.on("error", () => undefined).end(paths.map(path => `${path}\0`).join(""));
  if (await ended !== 0) refuse(`git could not read the working tree: ${said.trim()}`);
}

type Difference = Readonly<{ path: string; before: string; after: string; object: string }>;

/**
 * What a commit of these folders would change against `head`. Git decides it on a copy of the index, so line ends,
 * sparse checkouts and renames come out as in a commit, and the checkout's own index stays as it is.
 */
async function differences(root: string, environment: NodeJS.ProcessEnv, head: string, folders: readonly string[]): Promise<Difference[]> {
  const paths = [...new Set(records(await git(root, environment, ["ls-files", "-z", "--modified", "--others", "--exclude-standard", "--", ...folders])))];
  const temporary = await mkdtemp(join(tmpdir(), "cairn-workflow-change-"));
  try {
    const index = join(temporary, "index");
    const own = resolve(root, (await git(root, environment, ["rev-parse", "--git-path", "index"])).trim());
    await copyFile(own, index);
    // Git trusts an entry's size and time only when the index is newer, so the copy must not look newer than it is.
    const seconds = Math.floor((await stat(own)).mtimeMs / 1_000);
    await utimes(index, seconds, seconds);
    // A nested repository is listed as a folder, with a slash. Git cannot take in one without a commit.
    const nested = paths.filter(path => path.endsWith("/"));
    await takeIn(root, environment, index, paths.filter(path => !path.endsWith("/")));
    const raw = records(await git(root, environment, ["diff-index", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", head, "--", ...folders], index));
    const found = nested.map(path => ({ path: path.slice(0, -1), before: ABSENT, after: SUBMODULE, object: "" }));
    for (let at = 0; at + 1 < raw.length; at += 2) {
      const [before, after, , object] = raw[at]!.slice(1).split(" ");
      found.push({ path: raw[at + 1]!, before: before!, after: after!, object: object! });
    }
    return found.sort((left, right) => left.path < right.path ? -1 : 1);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

/** Why a difference cannot be handed in, or undefined when it can. */
function modeProblem({ path, before, after }: Difference): string | undefined {
  const modes = [before, after];
  if (modes.includes(SUBMODULE)) return `${path}: a submodule cannot be handed in`;
  if (modes.includes("120000")) return `${path}: a symlink cannot be handed in`;
  if (before === ABSENT && after !== "100644") return `${path}: an executable file cannot be handed in`;
  if (before !== ABSENT && after !== ABSENT && after !== before) return `${path}: a changed file mode cannot be handed in`;
  return workflowPathProblem(path);
}

async function blobText(root: string, environment: NodeJS.ProcessEnv, { path, object }: Difference): Promise<string> {
  const bytes = await gitBytes(root, environment, ["cat-file", "blob", object]).catch((error: unknown) => {
    if (hasCode(error, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) return refuse(`${path}: the file is too large to hand in`, error);
    throw error;
  });
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (error) { return refuse(`${path}: the text is not UTF-8`, error); }
}

async function isSymlink(path: string): Promise<boolean> {
  try { return (await lstat(path)).isSymbolicLink(); }
  catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

/** Compares a checkout's working tree with the pushed head of a branch, under .github only. Sends nothing. */
export async function readWorkflowCheckout({ directory, branch, environment }:
  Readonly<{ directory: string; branch: string; environment: NodeJS.ProcessEnv }>): Promise<WorkflowCheckout> {
  const root = await git(directory, environment, ["rev-parse", "--show-toplevel"])
    .then(output => output.trim(), (error: unknown) => refuse(`${directory} is not a git checkout`, error));
  const origin = await git(root, environment, ["config", "--get", ["remote", "origin", "url"].join(".")])
    .then(output => output.trim(), (error: unknown) => refuse("The checkout has no origin", error));
  const repository = normalizeRepositoryKey(origin) ?? refuse("The checkout's origin is not a GitHub repository");
  const ref = `refs/heads/${branch}`;
  const listed = await git(root, environment, ["ls-remote", "origin", ref])
    .catch((error: unknown) => refuse("Could not read the branch from origin", error));
  const head = listed.split("\n").map(line => line.split("\t")).find(([, name]) => name === ref)?.[0]
    ?? refuse(`Branch ${branch} is not pushed to origin`);
  await git(root, environment, ["cat-file", "-e", `${head}^{commit}`])
    .catch((error: unknown) => refuse(`The pushed head ${head} is not in this checkout; fetch ${branch} first`, error));
  const folders = [WORKFLOW_CHANGE_FOLDER, ACTIONS_FOLDER].map(folder => folder.slice(0, -1));
  // Before the ancestor check, which would answer a conflicted merge of this head with "merge first" again.
  const [conflict] = records(await git(root, environment, ["ls-files", "-z", "--unmerged", "--", folders[0]!]));
  if (conflict !== undefined) refuse(`${conflict.slice(conflict.indexOf("\t") + 1)}: resolve the merge conflict first`);
  await git(root, environment, ["merge-base", "--is-ancestor", head, "HEAD"])
    .catch((error: unknown) => refuse(`The checkout does not contain the pushed head ${head}; merge origin/${branch} first`, error));
  if (await isSymlink(join(root, ".github"))) refuse(".github: a symlink cannot be handed in");
  // Git would commit the deletion, a later git add would undo it: only the agent knows which one is meant.
  const untracked = new Set(records(await git(root, environment, ["ls-files", "-z", "--others", "--exclude-standard", "--", folders[0]!])));
  const kept = records(await git(root, environment, ["ls-tree", "-r", "-z", "--name-only", head, "--", folders[0]!])).find(path => untracked.has(path));
  if (kept !== undefined) refuse(`${kept}: deleted in git but still on disk; remove the file or git add it first`);
  const files: WorkflowChangeFile[] = [];
  const unpushedActions: string[] = [];
  for (const found of await differences(root, environment, head, folders)) {
    const { path, before, after } = found;
    if (path.startsWith(ACTIONS_FOLDER)) { unpushedActions.push(path); continue; }
    const problem = modeProblem(found);
    if (problem !== undefined) refuse(problem);
    files.push(after === ABSENT ? { path, change: "deleted" }
      : { path, change: before === ABSENT ? "added" : "changed", text: await blobText(root, environment, found) });
  }
  if (files.length === 0) refuse(`No file under ${WORKFLOW_CHANGE_FOLDER} differs from the pushed head of ${branch}`);
  return { root, repository, branch, head, files, unpushedActions };
}

/** What the command and the tool say they read. */
export function workflowCheckoutLines({ root, branch, head, files, unpushedActions }: WorkflowCheckout): string[] {
  return [
    `Read ${root} (working tree), compared as git would commit it with origin/${branch} at ${head}`,
    ...files.map(({ path, change }) => `  ${change} ${path}`),
    "Only these files are handed in. Push needed scripts and actions first.",
    ...(unpushedActions.length === 0 ? [] : [`Not pushed: ${unpushedActions.join(", ")}`]),
  ];
}

type Result = WorkflowChangeResultMessage["result"];

/** What the command and the tool say the host holds. */
export function workflowChangeResultLines(result: Exclude<Result, { kind: "error" }>): string[] {
  const changes = result.kind === "list" ? result.changes : [result.change];
  if (changes.length === 0) return ["No workflow changes."];
  return changes.flatMap(({ id, version, repository, branch, title, files, state, updatedAt }) => [
    `${id} v${version} ${state} ${repository} ${branch} ${updatedAt} ${title}`,
    ...files.map(({ path, change }) => `  ${change} ${path}`),
  ]);
}
