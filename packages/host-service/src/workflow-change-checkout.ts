import { execFile } from "node:child_process";
import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  normalizeRepositoryKey, WORKFLOW_CHANGE_FOLDER, workflowPathProblem,
  type WorkflowChangeFile, type WorkflowChangeResultMessage,
} from "@cairn/contract";

const run = promisify(execFile);
const ACTIONS_FOLDER = ".github/actions/";
const GIT_MILLISECONDS = 60_000;
const MAX_GIT_BYTES = 8 * 1024 * 1024;
/** Far past what the host takes, so a huge file is refused before it is read. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** A refusal the person can act on; its message is shown as it is. */
export class WorkflowCheckoutError extends Error {}

export type WorkflowCheckout = Readonly<{
  root: string; repository: string; branch: string; head: string;
  files: readonly WorkflowChangeFile[];
  /** Files under .github/actions/ that differ from the pushed head. */
  unpushedActions: readonly string[];
}>;

type Entry = Readonly<{ mode: string; object: string }>;

async function gitBytes(root: string, environment: NodeJS.ProcessEnv, args: readonly string[]): Promise<Buffer> {
  const { GIT_DIR: _directory, GIT_WORK_TREE: _tree, ...inherited } = environment;
  const { stdout } = await run("git", ["-C", root, ...args], {
    env: { ...inherited, GIT_TERMINAL_PROMPT: "0" }, timeout: GIT_MILLISECONDS, maxBuffer: MAX_GIT_BYTES, windowsHide: true, encoding: "buffer",
  });
  return stdout;
}

const git = async (root: string, environment: NodeJS.ProcessEnv, args: readonly string[]): Promise<string> =>
  (await gitBytes(root, environment, args)).toString("utf8");

const refuse = (message: string, cause?: unknown): never => { throw new WorkflowCheckoutError(message, { cause }); };

/** Reads `git ls-tree` or `git ls-files -s` records, both NUL-ended with the path after a tab. */
function entries(output: string, objectField: number): Map<string, Entry> {
  return new Map(output.split("\0").filter(record => record !== "").map(record => {
    const tab = record.indexOf("\t");
    const fields = record.slice(0, tab).split(" ");
    return [record.slice(tab + 1), { mode: fields[0]!, object: fields[objectField]! }];
  }));
}

async function statOf(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
    throw error;
  }
}

type Reading = Readonly<{
  root: string; environment: NodeJS.ProcessEnv; head: Map<string, Entry>; index: Map<string, Entry>; fileModes: boolean;
}>;

type Difference =
  | Readonly<{ change: "added" | "changed"; object: string }>
  | Readonly<{ change: "deleted" }>
  | Readonly<{ refused: string }>;

/** How one path differs from the pushed head, or undefined when it does not. */
async function difference({ root, environment, head, index, fileModes }: Reading, path: string): Promise<Difference | undefined> {
  const before = head.get(path);
  const stat = await statOf(join(root, path));
  if (before?.mode === "160000" || index.get(path)?.mode === "160000" || stat?.isDirectory() === true) {
    return before !== undefined && index.get(path)?.object === before.object ? undefined : { refused: `${path}: a submodule cannot be handed in` };
  }
  if (stat === undefined) return before === undefined ? undefined : { change: "deleted" };
  if (stat.isSymbolicLink()) {
    const unchanged = before?.mode === "120000" && await git(root, environment, ["cat-file", "blob", before.object]) === await readlink(join(root, path));
    return unchanged ? undefined : { refused: `${path}: a symlink cannot be handed in` };
  }
  if (!stat.isFile()) return { refused: `${path}: only a regular file can be handed in` };
  if (before?.mode === "120000") return { refused: `${path}: a symlink cannot be handed in` };
  // Without file modes (Windows) only the index knows the executable bit.
  const mode = fileModes ? ((stat.mode & 0o100) === 0 ? "100644" : "100755") : index.get(path)?.mode ?? before?.mode ?? "100644";
  if (mode !== (before?.mode ?? "100644")) return { refused: `${path}: a changed file mode cannot be handed in` };
  if (stat.size > MAX_FILE_BYTES) return { refused: `${path}: the file is too large to hand in` };
  // What git would commit, line-end conversion included. It is stored so that exactly these bytes are read back.
  const object = (await git(root, environment, ["hash-object", "-w", "--", path])).trim();
  if (object === before?.object) return undefined;
  return { change: before === undefined ? "added" : "changed", object };
}

async function blobText({ root, environment }: Reading, path: string, object: string): Promise<string> {
  const bytes = await gitBytes(root, environment, ["cat-file", "blob", object]);
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (error) { return refuse(`${path}: the text is not UTF-8`, error); }
}

/** Compares a checkout's working tree with the pushed head of a branch, under .github only. Sends nothing. */
export async function readWorkflowCheckout({ directory, branch, environment }:
  Readonly<{ directory: string; branch: string; environment: NodeJS.ProcessEnv }>): Promise<WorkflowCheckout> {
  const root = await git(directory, environment, ["rev-parse", "--show-toplevel"])
    .then(output => output.trim(), (error: unknown) => refuse(`${directory} is not a git checkout`, error));
  const origin = await git(root, environment, ["config", "--get", "remote.origin.url"])
    .then(output => output.trim(), (error: unknown) => refuse("The checkout has no origin", error));
  const repository = normalizeRepositoryKey(origin) ?? refuse("The checkout's origin is not a GitHub repository");
  const ref = `refs/heads/${branch}`;
  const listed = await git(root, environment, ["ls-remote", "origin", ref])
    .catch((error: unknown) => refuse("Could not read the branch from origin", error));
  const head = listed.split("\n").map(line => line.split("\t")).find(([, name]) => name === ref)?.[0]
    ?? refuse(`Branch ${branch} is not pushed to origin`);
  await git(root, environment, ["cat-file", "-e", `${head}^{commit}`])
    .catch((error: unknown) => refuse(`The pushed head ${head} is not in this checkout; fetch ${branch} first`, error));
  for (const folder of [".github", ".github/workflows"]) {
    if ((await statOf(join(root, folder)))?.isSymbolicLink() === true) refuse(`${folder}: a symlink cannot be handed in`);
  }
  const folders = [WORKFLOW_CHANGE_FOLDER, ACTIONS_FOLDER].map(folder => folder.slice(0, -1));
  const reading: Reading = {
    root, environment,
    head: entries(await git(root, environment, ["ls-tree", "-r", "-z", "--full-tree", head, "--", ...folders]), 2),
    index: entries(await git(root, environment, ["ls-files", "-s", "-z", "--", ...folders]), 1),
    fileModes: (await git(root, environment, ["config", "--type=bool", "--default=true", "--get", "core.filemode"])).trim() === "true",
  };
  const untracked = (await git(root, environment, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...folders])).split("\0");
  const paths = [...new Set([...reading.head.keys(), ...reading.index.keys(), ...untracked])]
    // A nested repository is listed as a folder, with a slash.
    .filter(path => path !== "").map(path => path.replace(/\/$/u, "")).sort();
  const files: WorkflowChangeFile[] = [];
  const unpushedActions: string[] = [];
  for (const path of paths) {
    const found = await difference(reading, path);
    if (found === undefined) continue;
    if (path.startsWith(ACTIONS_FOLDER)) { unpushedActions.push(path); continue; }
    if ("refused" in found) return refuse(found.refused);
    const problem = workflowPathProblem(path);
    if (problem !== undefined) refuse(problem);
    files.push(found.change === "deleted" ? { path, change: found.change }
      : { path, change: found.change, text: await blobText(reading, path, found.object) });
  }
  if (files.length === 0) refuse(`No file under ${WORKFLOW_CHANGE_FOLDER} differs from the pushed head of ${branch}`);
  return { root, repository, branch, head, files, unpushedActions };
}

/** What the command and the tool say they read. */
export function workflowCheckoutLines({ root, branch, head, files, unpushedActions }: WorkflowCheckout): string[] {
  return [
    `Read ${root} (working tree), compared as git would commit it with origin/${branch} at ${head}`,
    ...files.map(({ path, change }) => `  ${change} ${path}`),
    "Push any script or action these workflows need first; only the files above are handed in.",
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
