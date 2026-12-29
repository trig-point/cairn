import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BOOTSTRAP_URL_FILE_NAME, BUILD_CAPABILITIES_FILE, SOURCE_REVISION_INPUT_FILE_NAME } from "./config-values.ts";
import {
  RELEASE_BUILD_UNKNOWN,
  RELEASE_BUILD_UNREADABLE,
  isReleaseBuild,
} from "./fleet/uplink-wire.ts";

const WORKSPACE_ROOT_MARKER = "pnpm-workspace.yaml";
const FULL_COMMIT = /^[a-f0-9]{40}$/u;
// The address goes into shell commands as it stands, so it holds no character a shell reads.
const BUNDLE_URL = /^https:\/\/[A-Za-z0-9._~:/-]+\.tar\.gz$/u;

export function releaseReadsRegistryV2(root: string, scope: "relay" | "host"): boolean {
  try {
    const build = readReleaseBuild(root, () => undefined);
    const stamp = JSON.parse(readFileSync(join(root, BUILD_CAPABILITIES_FILE), "utf8")) as { build?: unknown; relay?: unknown; sidecar?: unknown } | null;
    return FULL_COMMIT.test(build) && stamp?.build === build && Array.isArray(stamp.relay) && stamp.relay.includes("registry-v2")
      && (scope === "relay" || Array.isArray(stamp.sidecar) && stamp.sidecar.includes("registry-v2"));
  } catch { return false; }
}

/**
 * The commit a release was staged from, read from the revision file a deploy or the ZIP bootstrap
 * writes at the checkout root. The search walks up from the running module and stops at the
 * workspace root, so a file outside the checkout is never mistaken for this release's. A checkout
 * with no revision file reports the explicit unknown value; a file that does not hold a build
 * reports unreadable. In a git checkout the file holds only while HEAD is the commit it names,
 * because a hand pull or checkout moves HEAD without rewriting it (CAI-3257).
 */
export function readReleaseBuild(
  startDirectory: string,
  onWarning: (message: string) => void,
): string {
  let directory = startDirectory;
  for (;;) {
    const revisionPath = join(directory, SOURCE_REVISION_INPUT_FILE_NAME);
    if (existsSync(revisionPath)) {
      const build = releaseBuildFrom(revisionPath, onWarning);
      return build === RELEASE_BUILD_UNREADABLE ? build : checkedAgainstHead(directory, build, onWarning);
    }
    const parent = dirname(directory);
    if (existsSync(join(directory, WORKSPACE_ROOT_MARKER)) || parent === directory) {
      return RELEASE_BUILD_UNKNOWN;
    }
    directory = parent;
  }
}

// Read once at process startup so `cairn --version`, `cairn guide`, and `guide_read` report one build.
const PROCESS_RELEASE_BUILD = readReleaseBuild(dirname(fileURLToPath(import.meta.url)), () => undefined);

export function processReleaseBuild(): string {
  return PROCESS_RELEASE_BUILD;
}

/** Where the installer bundle of `build` is downloaded from; undefined unless the release's own stamp names that build. */
export function readBootstrapUrl(root: string, build: string, onWarning: (message: string) => void): string | undefined {
  const path = join(root, BOOTSTRAP_URL_FILE_NAME);
  if (!FULL_COMMIT.test(build) || !existsSync(path)) return undefined;
  let url: string;
  try {
    url = readFileSync(path, "utf8").trim();
  } catch (error: unknown) {
    onWarning(`${path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  const file = url.slice(url.lastIndexOf("/") + 1);
  if (BUNDLE_URL.test(url) && file.includes(`-${build}.`)) return url;
  onWarning(`${path} does not hold the download address of ${build}`);
  return undefined;
}

/** The commit count the release was packed with, which orders main's builds; null when the stamp has none for `build`. */
export function commitCountOf(capabilities: string, build: string): number | null {
  const stamp = JSON.parse(capabilities) as { build?: unknown; commitCount?: unknown } | null;
  const count = stamp?.commitCount;
  return stamp?.build === build && typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : null;
}

/** This release's own commit count; null for a checkout, or a stamp that cannot be read. */
export function readCommitCount(root: string, build: string, onWarning: (message: string) => void): number | null {
  const path = join(root, BUILD_CAPABILITIES_FILE);
  if (!existsSync(path)) return null;
  try {
    return commitCountOf(readFileSync(path, "utf8"), build);
  } catch (error: unknown) {
    onWarning(`${path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function releaseBuildFrom(revisionPath: string, onWarning: (message: string) => void): string {
  let text: string;
  try {
    text = readFileSync(revisionPath, "utf8");
  } catch (error: unknown) {
    onWarning(`${revisionPath} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return RELEASE_BUILD_UNREADABLE;
  }
  const build = text.trim();
  if (!isReleaseBuild(build)) {
    onWarning(`${revisionPath} does not hold a release build`);
    return RELEASE_BUILD_UNREADABLE;
  }
  return build;
}

/** A deploy archive has no `.git`, so its revision file is read as it stands. */
function checkedAgainstHead(root: string, build: string, onWarning: (message: string) => void): string {
  const dotGit = join(root, ".git");
  if (!existsSync(dotGit)) return build;
  let head: string | undefined;
  let problem = "it does not resolve to a full commit";
  try {
    head = readCheckoutHead(dotGit);
  } catch (error: unknown) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (head === undefined) {
    onWarning(`${root} is a git checkout whose HEAD could not be read (${problem}), so ${SOURCE_REVISION_INPUT_FILE_NAME} is not trusted`);
    return RELEASE_BUILD_UNKNOWN;
  }
  if (head !== build) {
    onWarning(`${SOURCE_REVISION_INPUT_FILE_NAME} names ${build} but ${root} is at ${head}`);
    return RELEASE_BUILD_UNKNOWN;
  }
  return build;
}

/** Reads HEAD from the git files, since a service's PATH may have no git: a detached commit, a loose ref or packed-refs. */
function readCheckoutHead(dotGit: string): string | undefined {
  let gitDirectory = dotGit;
  if (statSync(dotGit).isFile()) {
    const pointer = /^gitdir: (.+)$/mu.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
    if (pointer === undefined) return undefined;
    gitDirectory = resolve(dirname(dotGit), pointer);
  }
  const head = readFileSync(join(gitDirectory, "HEAD"), "utf8").trim();
  const reference = /^ref: (refs\/\S+)$/u.exec(head)?.[1];
  if (reference === undefined) return FULL_COMMIT.test(head) ? head : undefined;
  return commitOfReference(gitDirectory, reference);
}

/** A linked worktree keeps its own refs beside HEAD and shares the branches in its common directory. */
function commitOfReference(gitDirectory: string, reference: string): string | undefined {
  const commonPath = join(gitDirectory, "commondir");
  const commonDirectory = existsSync(commonPath) ? resolve(gitDirectory, readFileSync(commonPath, "utf8").trim()) : gitDirectory;
  for (const directory of [gitDirectory, commonDirectory]) {
    const referencePath = join(directory, reference);
    if (existsSync(referencePath)) {
      const commit = readFileSync(referencePath, "utf8").trim();
      return FULL_COMMIT.test(commit) ? commit : undefined;
    }
  }
  const packedPath = join(commonDirectory, "packed-refs");
  if (!existsSync(packedPath)) return undefined;
  for (const line of readFileSync(packedPath, "utf8").split(/\r?\n/u)) {
    const [commit, name] = line.split(" ");
    if (name === reference) return commit !== undefined && FULL_COMMIT.test(commit) ? commit : undefined;
  }
  return undefined;
}
