import { chmodSync, lstatSync, mkdirSync, realpathSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { runReviewPreparation, type SeatProcessGate } from "./seat-cli-process.ts";
import { snapshotGitEnvironment, readCommittedBlobs, readCommittedTree, type PatchChunk } from "./seat-snapshot.ts";
import { resolveReviewExecutable } from "./review-launcher.ts";
import { trustedSeatPath } from "./seat-tools.ts";

export interface ApproachRepository {
  readonly path: string;
  readonly commit: string;
}

export interface ApproachView {
  readonly root: string;
  readonly commit: string;
  /** True when the operator rules file was placed in the view; false when none was given or the path was taken. */
  readonly operatorRules: boolean;
}

/** Where a seat reads the operator's shared rules, alongside the committed files. */
export const OPERATOR_RULES_PATH = "operator-rules/AGENTS.md";
export const COMMITTED_VIEW_DIRECTORY = "committed-view";

const metadata = new Set([".git", ".gitmodules", ".gitattributes", ".claude", ".codex", ".muse", ".mcp.json",
  "agents.md", "agents.override.md", "claude.md", "muse.md"]);

export async function createApproachView(repository: ApproachRepository, scratch: string, signal: AbortSignal,
  gate: SeatProcessGate, unverifiedDrain: () => void, caller = realpathSync.native(process.cwd()),
  operatorRules?: string, reviewChunks?: readonly PatchChunk[], options: { readonly everyFile?: boolean } = {}): Promise<ApproachView> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(repository.commit)) throw new Error("Expected a full commit ID");
  const repo = realpathSync.native(repository.path);
  const paths = trustedSeatPath(repo, process.env.PATH, [caller]);
  const command = resolveReviewExecutable(repo, paths, "git", undefined, [caller]);
  if (!command) throw new Error("Git launcher is unavailable");
  const env = snapshotGitEnvironment({ PATH: paths.join(delimiter) });
  // A local review seat's copy can outlast 30 seconds on a slow host, so only the seat's own deadline ends it.
  const budget = options.everyFile === true ? signal : AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const run = (cwd: string, environment: NodeJS.ProcessEnv, args: string[], limit: number, input?: string) =>
    runReviewPreparation({ command, args, cwd, env: environment, limit, unverifiedDrain,
      ...(input === undefined ? {} : { input }) }, budget, gate);
  const top = (await run(repo, env, ["rev-parse", "--show-toplevel"], 32_768)).toString("utf8").replace(/\n$/u, "");
  if (realpathSync.native(top) !== repo) throw new Error("Expected the repository root");
  const objects = realpathSync.native((await run(repo, env, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], 32_768)).toString("utf8").trim());
  if (lstatSync(join(objects, "info", "alternates"), { throwIfNoEntry: false })) throw new Error("Repository uses object alternates");
  const isolated = join(scratch, "git-objects");
  await run(scratch, env, ["init", "--bare", "--template=", `--object-format=${repository.commit.length === 64 ? "sha256" : "sha1"}`, isolated], 32_768);
  const git = (args: string[], limit: number, input?: string) =>
    run(scratch, { ...env, GIT_OBJECT_DIRECTORY: objects },
      ["--git-dir", isolated, "-c", "core.commitGraph=false", ...args], limit, input);
  const type = (await git(["cat-file", "-t", repository.commit], 128)).toString("utf8").trim();
  if (type !== "commit") throw new Error("Repository pin is not a commit");
  const tree = await git(["ls-tree", "-rlz", "--full-tree", "--end-of-options", repository.commit], 8 * 1024 * 1024);
  const entries = readCommittedTree(tree).filter(entry => options.everyFile === true || !entry.path.split("/").some(part => {
    const name = part.toLowerCase();
    return metadata.has(name) && !(reviewChunks && (name === "agents.md" || name === "claude.md"));
  }));
  const contents = await readCommittedBlobs(entries, git);
  const root = join(scratch, COMMITTED_VIEW_DIRECTORY);
  mkdirSync(root, { mode: 0o700 });
  for (const { path, bytes } of contents) {
    const file = join(root, path);
    budget.throwIfAborted();
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, bytes, { flag: "wx", mode: 0o400 });
  }
  const rulesPlaced = operatorRules !== undefined && await placeOperatorRules(root, operatorRules);
  if (reviewChunks?.length) {
    await mkdir(dirname(join(root, reviewChunks[0]!.path)), { mode: 0o700 });
    for (const chunk of reviewChunks) await writeFile(join(root, chunk.path), chunk.text, { flag: "wx", mode: 0o400 });
  }
  setViewDirectories(root, 0o500);
  return { root, commit: repository.commit, operatorRules: rulesPlaced };
}

// A committed file at the same path wins: the view never overwrites reviewed content.
async function placeOperatorRules(root: string, text: string): Promise<boolean> {
  const file = join(root, OPERATOR_RULES_PATH);
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, text, { flag: "wx", mode: 0o400 });
    return true;
  } catch { return false; }
}

export function setViewDirectories(root: string, mode: number): void {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  if (mode === 0o700) chmodSync(root, mode);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) setViewDirectories(join(root, entry.name), mode);
  }
  if (mode === 0o500) chmodSync(root, mode);
}
