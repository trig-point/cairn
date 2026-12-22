import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  architecturePointerPaths, checkArchitectureModel, describeCheckedModel, MAP_FILE_LIMITS, REPOSITORY_MAP_FILE,
  type GroupedArchitectureModel,
} from "@cairn/contract/architecture";
import { emitCommandRun } from "./command-telemetry.ts";

const execute = promisify(execFile);

export const ARCHITECTURE_USAGE = "  cairn architecture check [<file>] (checks the committed map, .cairn/architecture.json by default)";

/** Git's own rule for binary: a NUL byte this early. It is close to GitHub's, and the host's answer is the last word. */
const BINARY_PROBE_BYTES = 8000;
const SYMLINK_MODE = "120000";
const PATHS_PER_CALL = 20;
const MAX_LINK_HOPS = 8;

type ArchitectureCommandContext = Readonly<{
  environment: NodeJS.ProcessEnv;
  directory: string;
  print: (line: string) => void;
  warn: (line: string) => void;
}>;

type Entry = Readonly<{ mode: string; type: string; id: string; bytes: number }>;
type Git = (args: readonly string[], input?: string) => Promise<Buffer>;

/** A reason the check cannot pass that is not a fault in one box or connection. */
class Refusal extends Error {}

export async function runArchitectureCommand(args: readonly string[], context: ArchitectureCommandContext): Promise<number> {
  const started = process.hrtime.bigint();
  const exitCode = await architectureCheck(args, context);
  await emitCommandRun("architecture-command.ts", started, exitCode, context.environment);
  return exitCode;
}

/** Keeps each problem on one line and sends the terminal no control sequence, whatever a path or symbol in the map holds. */
const oneLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ");

async function architectureCheck(args: readonly string[], context: ArchitectureCommandContext): Promise<number> {
  if (args.at(-1) === "--help") {
    context.print(`usage:\n${ARCHITECTURE_USAGE}`);
    return 0;
  }
  const [action, file, ...extra] = args;
  if (action !== "check" || extra.length > 0 || file?.startsWith("-") === true) {
    context.warn(`usage:\n${ARCHITECTURE_USAGE}`);
    return 2;
  }
  try {
    return await checkCommittedMap(file, context);
  } catch (error) {
    context.warn(oneLine(`cairn architecture check: ${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }
}

function gitRunner(directory: string, environment: NodeJS.ProcessEnv): Git {
  return async (args, input) => {
    const running = execute("git", ["--no-optional-locks", "--literal-pathspecs", "--no-replace-objects", ...args], {
      cwd: directory, env: environment, encoding: "buffer",
      maxBuffer: 2 * MAP_FILE_LIMITS.totalBytes, windowsHide: true,
    });
    const { child } = running;
    // A git that exits early breaks the pipe; the pipe error, passed to the child, fails the call.
    child.stdin?.on("error", error => { child.emit("error", error); });
    child.stdin?.end(input);
    return (await running).stdout;
  };
}

async function repositoryRoot(context: ArchitectureCommandContext): Promise<string> {
  const git = gitRunner(context.directory, context.environment);
  let root: string;
  try {
    root = (await git(["rev-parse", "--show-toplevel"])).toString("utf8").replace(/\r?\n$/u, "");
  } catch (error) {
    throw new Refusal(`not inside a git checkout: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await git(["rev-parse", "--verify", "HEAD"]);
  } catch (error) {
    throw new Refusal(`this checkout has no commit: ${error instanceof Error ? error.message : String(error)}`);
  }
  return root;
}

const leavesRepository = (path: string): boolean => path === ".." || path.startsWith("../") || posix.isAbsolute(path) || isAbsolute(path);

/** The map's path from the repository root, from a file argument relative to the current folder. */
async function mapPath(file: string | undefined, root: string, context: ArchitectureCommandContext): Promise<string> {
  if (file === undefined) return REPOSITORY_MAP_FILE;
  let path: string;
  if (isAbsolute(file)) {
    // Git reports the root with links resolved, so the folder of an absolute argument is resolved too.
    const folder = existsSync(dirname(file)) ? await realpath(dirname(file)) : dirname(file);
    path = relative(resolve(root), join(folder, basename(file))).split(sep).join("/");
  } else {
    const prefix = (await gitRunner(context.directory, context.environment)(["rev-parse", "--show-prefix"])).toString("utf8").replace(/\r?\n$/u, "");
    path = posix.normalize(prefix + file.split(sep).join("/"));
  }
  if (leavesRepository(path) || path.startsWith("-") || path.startsWith(":")) throw new Refusal(`${file} is not a file in this repository`);
  return path;
}

function chunks(paths: readonly string[]): string[][] {
  return Array.from({ length: Math.ceil(paths.length / PATHS_PER_CALL) }, (_, index) => paths.slice(index * PATHS_PER_CALL, (index + 1) * PATHS_PER_CALL));
}

async function committed(git: Git, paths: readonly string[]): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  for (const batch of chunks(paths)) {
    const listing = (await git(["ls-tree", "-z", "-l", "--full-tree", "HEAD", "--", ...batch])).toString("utf8");
    for (const record of listing.split("\0").filter(Boolean)) {
      const tab = record.indexOf("\t");
      const [mode, type, id, bytes] = record.slice(0, tab).split(/ +/u) as [string, string, string, string];
      entries.set(record.slice(tab + 1), { mode, type, id, bytes: Number(bytes) });
    }
  }
  return entries;
}

/** Which of these exact paths have staged, unstaged or untracked changes. */
async function changed(git: Git, paths: readonly string[]): Promise<string[]> {
  const wanted = new Set(paths);
  const found: string[] = [];
  for (const batch of chunks(paths)) {
    const status = (await git(["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames", "--", ...batch])).toString("utf8");
    found.push(...status.split("\0").filter(Boolean).map(record => record.slice(3)).filter(path => wanted.has(path)));
  }
  return found;
}

async function contents(git: Git, entries: readonly Entry[]): Promise<Buffer[]> {
  if (entries.length === 0) return [];
  const output = await git(["cat-file", "--batch"], entries.map(entry => `${entry.id}\n`).join(""));
  let start = 0;
  return entries.map(entry => {
    const body = output.indexOf("\n", start) + 1;
    const blob = output.subarray(body, body + entry.bytes);
    if (body === 0 || blob.length !== entry.bytes) throw new Refusal("git could not read a committed file");
    start = body + entry.bytes + 1;
    return blob;
  });
}

const isBinary = (content: Buffer): boolean => content.subarray(0, BINARY_PROBE_BYTES).includes(0);

/** Where a committed symlink ends up, or undefined when it leaves the repository. */
async function linkTarget(git: Git, path: string, entry: Entry): Promise<string | undefined> {
  let at = path;
  let link: Entry | undefined = entry;
  for (let hop = 0; hop < MAX_LINK_HOPS && link?.mode === SYMLINK_MODE; hop += 1) {
    const [text] = await contents(git, [link]);
    const target = text!.toString("utf8");
    at = posix.normalize(posix.join(posix.dirname(at), target));
    if (posix.isAbsolute(target) || leavesRepository(at)) return undefined;
    link = (await committed(git, [at])).get(at);
  }
  return at;
}

/** The boxes and connections that point at a path, named as the check names them. */
function pointingAt(model: unknown, path: string): string[] {
  const { boxes, connections } = model as Partial<Record<"boxes" | "connections", unknown>>;
  return ([["box", boxes], ["connection", connections]] as const).flatMap(([kind, list]) =>
    (Array.isArray(list) ? (list as { id?: unknown; pointers?: unknown }[]) : [])
      .filter(item => Array.isArray(item?.pointers) && (item.pointers as { path?: unknown }[]).some(pointer => pointer?.path === path))
      .map(item => `${kind} ${JSON.stringify(item.id)}`));
}

/** Why a committed file is refused before its text is read. */
async function sizedRefusal(git: Git, path: string, entry: Entry): Promise<string | undefined> {
  if (entry.mode === SYMLINK_MODE) {
    const target = await linkTarget(git, path, entry);
    return target === undefined ? "is a symlink that leaves the repository" : `is a symlink; point at ${target}`;
  }
  return entry.bytes > MAP_FILE_LIMITS.fileBytes ? `is ${entry.bytes} bytes, over the limit of ${MAP_FILE_LIMITS.fileBytes}` : undefined;
}

/** The pointed-at files' text, or one line for each thing the host would refuse to read. */
async function pointedFiles(git: Git, model: unknown, paths: readonly string[]): Promise<Readonly<{ files: Map<string, string>; problems: string[] }>> {
  const files = new Map<string, string>();
  const problems: string[] = [];
  const refuse = (path: string, why: string) => { problems.push(...pointingAt(model, path).map(named => `${named}: ${path} ${why}`)); };
  for (const path of paths.filter(path => path.startsWith("-") || path.startsWith(":"))) refuse(path, 'is refused: a path cannot start with "-" or ":"');
  if (problems.length > 0) return { files, problems };
  if (paths.length > MAP_FILE_LIMITS.pointerFiles) {
    return { files, problems: [`the map points at ${paths.length} files, over the limit of ${MAP_FILE_LIMITS.pointerFiles}`] };
  }
  const dirty = await changed(git, paths);
  if (dirty.length > 0) {
    for (const path of dirty) refuse(path, "has uncommitted changes; commit or undo them");
    return { files, problems };
  }
  const blobs: [string, Entry][] = [];
  let total = 0;
  for (const [path, entry] of await committed(git, paths)) {
    // A path that names a folder or a submodule holds no file.
    if (entry.type !== "blob") continue;
    const why = await sizedRefusal(git, path, entry);
    if (why !== undefined) refuse(path, why);
    else {
      total += entry.bytes;
      blobs.push([path, entry]);
    }
  }
  if (total > MAP_FILE_LIMITS.totalBytes) problems.push(`the pointed-at files are ${total} bytes together, over the limit of ${MAP_FILE_LIMITS.totalBytes}`);
  if (problems.length > 0) return { files, problems };
  const read = await contents(git, blobs.map(([, entry]) => entry));
  for (const [index, [path]] of blobs.entries()) {
    if (isBinary(read[index]!)) refuse(path, "is a binary file");
    else files.set(path, read[index]!.toString("utf8"));
  }
  return { files, problems };
}

async function committedMap(git: Git, path: string, root: string): Promise<unknown> {
  const entry = (await committed(git, [path])).get(path);
  if (entry === undefined) {
    throw new Refusal(existsSync(join(root, path)) ? `Commit the map first: ${path} is not committed` : `there is no map at ${path}`);
  }
  if ((await changed(git, [path])).length > 0) throw new Refusal(`${path} has uncommitted changes; commit or undo them`);
  if (entry.mode === SYMLINK_MODE) throw new Refusal(`${path} is a symlink`);
  if (entry.type !== "blob") throw new Refusal(`there is no map at ${path}`);
  if (entry.bytes > MAP_FILE_LIMITS.mapBytes) throw new Refusal(`the map is ${entry.bytes} bytes, over the limit of ${MAP_FILE_LIMITS.mapBytes}`);
  const [content] = await contents(git, [entry]);
  if (isBinary(content!)) throw new Refusal(`${path} is a binary file`);
  try {
    return JSON.parse(content!.toString("utf8")) as unknown;
  } catch (error) {
    throw new Refusal(`the map is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkCommittedMap(file: string | undefined, context: ArchitectureCommandContext): Promise<number> {
  const root = await repositoryRoot(context);
  const path = await mapPath(file, root, context);
  const git = gitRunner(root, context.environment);
  const model = await committedMap(git, path, root);
  const pointed = await pointedFiles(git, model, architecturePointerPaths(model));
  const problems = pointed.problems.length > 0 ? pointed.problems : checkArchitectureModel(model, name => pointed.files.get(name));
  if (problems.length > 0) {
    for (const problem of problems) context.warn(oneLine(`FAIL: ${problem}`));
    context.warn(oneLine(`${problems.length} problem(s) in ${path}`));
    return 1;
  }
  // No problems means the model has the grouped shape, and the counts line reads only its arrays.
  context.print(describeCheckedModel(model as GroupedArchitectureModel));
  return 0;
}
