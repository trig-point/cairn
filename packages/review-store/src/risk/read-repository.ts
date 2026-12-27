import type { ReviewedFile } from "./decide.ts";
import type { ChangedFile } from "./diff-facts.ts";
import type { GitHubRequest } from "./read-pull.ts";
import { parseRiskMap, RISK_MAP_PATH, type RiskMapProblem } from "./risk-map.ts";

type Entry = Readonly<{ mode: string; type: string; sha: string }>;
export type Tree = ReadonlyMap<string, Entry>;

/** Every path of a commit. A shortened or unreadable answer throws, so a missing path really is missing. */
export async function readTree(request: GitHubRequest, repository: string, commit: string): Promise<Tree> {
  const answer = await request(`repos/${repository}/git/trees/${commit}?recursive=1`) as { truncated?: unknown; tree?: unknown };
  if (answer?.truncated !== false || !Array.isArray(answer.tree)) throw new Error("GitHub tree is not complete");
  return new Map(answer.tree.map((row: Partial<Entry & { path: string }>) => {
    const { path, mode, type, sha } = row;
    if (typeof path !== "string" || typeof mode !== "string" || typeof type !== "string" || typeof sha !== "string") {
      throw new Error("GitHub tree entry is incomplete");
    }
    return [path, { mode, type, sha }];
  }));
}

async function readText(request: GitHubRequest, repository: string, { type, mode, sha }: Entry): Promise<string> {
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new Error("Expected a regular file");
  const blob = await request(`repos/${repository}/git/blobs/${sha}`) as { encoding?: unknown; content?: unknown };
  if (blob?.encoding !== "base64" || typeof blob.content !== "string") throw new Error("GitHub blob is unreadable");
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(blob.content, "base64"));
}

export async function readRiskMap(request: GitHubRequest, repository: string, tree: Tree) {
  const folder = tree.get(".cairn");
  const entry = tree.get(RISK_MAP_PATH);
  if (entry === undefined && (folder === undefined || folder.type === "tree")) return { map: undefined };
  try {
    if (entry === undefined) throw new Error("The map's folder is not a folder");
    return parseRiskMap(await readText(request, repository, entry));
  } catch (error) {
    return { problem: "map-unreadable" as RiskMapProblem | "map-unreadable", cause: error };
  }
}

export async function readWorkflows(request: GitHubRequest, repository: string, tree: Tree): Promise<string[]> {
  const files = [...tree].filter(([path]) => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(path));
  return Promise.all(files.map(([, entry]) => readText(request, repository, entry)));
}

const LINK = "120000";
const SUBMODULE = "160000";

/** Marks submodules, links and changed file modes, which the list of changed files does not say. */
export function withModes(files: readonly ChangedFile[], base: Tree, head: Tree): ReviewedFile[] {
  return files.map((file) => {
    const before = base.get(file.previousFilename ?? file.filename)?.mode;
    const after = head.get(file.filename)?.mode;
    if (file.status !== "removed" && after === undefined) throw new Error("A changed file is not in the commit's tree");
    return {
      ...file,
      ...(before === SUBMODULE || after === SUBMODULE ? { submodule: true } : {}),
      link: before === LINK || after === LINK,
      modeChanged: before !== undefined && after !== undefined && before !== after,
    };
  });
}
