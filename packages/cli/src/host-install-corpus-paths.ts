import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CairnConfigInput } from "@cairn/contract/config";
import type { CorpusConfig } from "@cairn/corpus-core/corpus-write-guard";
import type { resolveHostInstallPaths } from "@cairn/contract/install-config";

type HostPaths = ReturnType<typeof resolveHostInstallPaths>;

async function directoryIdentity(path: string, home: string, trustedParent?: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`path must be absolute: ${path}`);
  if (path.split(sep).includes("..")) throw new Error(`path contains ambiguous parent traversal: ${path}`);
  const remaining: string[] = [];
  let ancestor = resolve(path);
  for (;;) {
    try {
      const stats = await lstat(ancestor);
      if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error(`path must name a real directory, without a link or junction: ${ancestor}`);
      await checkAncestors(ancestor, home, trustedParent);
      return join(await realpath(ancestor), ...remaining);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      // eslint-disable-next-line preserve-caught-error -- directoryIdentity hides the filesystem cause's private paths.
      if (parent === ancestor) throw new Error(`cannot resolve directory identity: ${path}`);
      remaining.unshift(relative(parent, ancestor));
      ancestor = parent;
    }
  }
}

async function checkAncestors(path: string, home: string, trustedParent: string | undefined): Promise<void> {
  let ancestor = path;
  while (ancestor !== trustedParent) {
    const stats = await lstat(ancestor);
    // Directory aliases below HOME must not relax the trusted HOME prefix.
    const linkedInsideHome = stats.isSymbolicLink() && ancestor !== home && contains(home, ancestor);
    if (!stats.isDirectory() && !linkedInsideHome) throw new Error(`link or junction makes directory identity ambiguous: ${ancestor}`);
    const parent = dirname(ancestor);
    if (parent === ancestor) return;
    ancestor = parent;
  }
}

function contains(parent: string, child: string): boolean {
  const suffix = relative(parent, child);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

export async function selectSnapshotRoots(
  existing: CairnConfigInput | undefined,
  publisher: CorpusConfig | undefined,
  paths: HostPaths,
  requestedAuthoringRoot?: string,
): Promise<Readonly<{ corpusRoot: string; corpusHome: string }>> {
  const corpusRoot = existing?.paths.corpusRoot ?? publisher?.corpusHome ?? paths.corpusHome;
  const corpusHome = publisher?.corpusHome ?? corpusRoot;
  const authoringRoot = requestedAuthoringRoot ?? existing?.corpus?.authoringRoot ?? publisher?.canonical.authoringRoot ?? paths.authoringRoot;
  if (publisher !== undefined && await directoryIdentity(authoringRoot, paths.home, dirname(paths.home)) !== await directoryIdentity(publisher.canonical.authoringRoot, paths.home, dirname(paths.home))) {
    throw new Error(`corpus.authoringRoot in ${paths.configPath} and canonical.authoringRoot in ${paths.publisherConfigPath} name different directories`);
  }
  const trustedParent = dirname(paths.home);
  const rootBoundary = corpusRoot === corpusHome ? trustedParent : undefined;
  const rootIdentity = await directoryIdentity(corpusRoot, paths.home, rootBoundary);
  const homeIdentity = await directoryIdentity(corpusHome, paths.home, rootBoundary);
  if (rootIdentity !== homeIdentity) {
    throw new Error(`paths.corpusRoot=${corpusRoot} and corpusHome=${corpusHome} name different directories. Stopped before material/config/service changes; both files and data stay in place. --overwrite changes neither root. Make both saved settings name the same existing directory and rerun`);
  }
  const authoringIdentity = await directoryIdentity(authoringRoot, paths.home, trustedParent);
  if (contains(rootIdentity, authoringIdentity) || contains(authoringIdentity, rootIdentity)) {
    throw new Error(`canonical.authoringRoot=${authoringRoot} overlaps the snapshot root ${corpusRoot}; nothing was migrated`);
  }
  return { corpusRoot, corpusHome };
}
