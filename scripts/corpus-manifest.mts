#!/usr/bin/env node
/**
 * Generates and verifies a hash manifest for the corpus.
 *
 * Consumer contract: `generate` only ever CREATES its destination. It opens the destination path
 * itself exclusively and never replaces, renames, truncates or unlinks anything, so existing files
 * are preserved because no existing path is ever opened for writing. Deleting an old manifest is a
 * separate, separately authorized operation: each run writes a fresh destination and the exact path
 * it was given is what verify and every consumer receive, so earlier evidence is retained.
 *
 * What this does not guarantee: placement is by pathname, so a parent directory replaced
 * concurrently can still place the new file in an unintended location, and a successful creation is
 * therefore not proof that destination containment held for the whole run. That residual is
 * accepted under the declared precondition that the destination directory is operator-controlled
 * and quiescent while generate runs.
 *
 * `verify` attests a QUIESCENT tree, and says so rather than implying an atomic snapshot: it
 * compares each hashed file's identity before and after hashing, compares the path against the
 * handle after the walk, and re-reads directory entries and symlink targets. Any observed change is
 * reported as UNSTABLE and exits 2.
 */
import { createHash } from "node:crypto";
import { type BigIntStats, constants as fsConstants, type Dirent, type Stats } from "node:fs";
import { lstat, open, readFile, readdir, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { isMainModule } from "./main-module.mts";

export const MANIFEST_VERSION = 3;
export const EXIT_VERIFIED = 0;
export const EXIT_UNREACHABLE = 2;
export const EXIT_DIFFERENCES = 3;

const GIT_DIRECTORY_NAME = ".git";
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const NON_REGULAR_KINDS = [
  "symlink",
  "socket",
  "fifo",
  "block-device",
  "character-device",
  "other",
] as const;

type NonRegularKind = typeof NON_REGULAR_KINDS[number];
type EntryKind = NonRegularKind | "file";
export type DifferenceKind = "MISSING" | "CHANGED" | "ORPHAN" | "UNEXPECTED" | "SKIPPED";

export type ManifestEntry = Readonly<{
  path: string;
  bytes: number;
  sha256: string;
}>;

export type SymlinkEntry = Readonly<{
  path: string;
  kind: "symlink";
  targetSha256: string;
  targetOutsideRoot: boolean;
}>;

export type PlainNonRegularEntry = Readonly<{
  path: string;
  kind: Exclude<NonRegularKind, "symlink">;
}>;

type SkippedEntry = SymlinkEntry | PlainNonRegularEntry;

export type CorpusManifest = Readonly<{
  version: number;
  generatedAt: string;
  root: string;
  fileCount: number;
  files: readonly ManifestEntry[];
  skipped: readonly SkippedEntry[];
}>;

export type CorpusWalk = Readonly<{
  entries: readonly ManifestEntry[];
  skipped: readonly SkippedEntry[];
}>;

type CorpusDifference = Readonly<{
  kind: DifferenceKind;
  path: string;
  entryKind: EntryKind;
}>;

type VerifyOutcome = Readonly<{
  differences: readonly CorpusDifference[];
  lines: readonly string[];
  exitCode: typeof EXIT_VERIFIED | typeof EXIT_DIFFERENCES;
}>;

export type CorpusManifestIo = Readonly<{
  writeOut: (text: string) => void;
  writeError: (text: string) => void;
}>;

/** A read or write failed, so no verdict about the corpus is available. */
class CorpusManifestUnreachableError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CorpusManifestUnreachableError";
  }
}

/** The manifest is untrusted input. Reasons never quote raw bytes from the manifest. */
export class CorpusManifestMalformedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CorpusManifestMalformedError";
  }
}

/** The entry selected as a regular file was no longer one when the handle opened. */
class NonRegularAcquisitionError extends Error {
  public constructor(filePath: string) {
    super(`acquired handle is not a regular file: ${filePath}`);
    this.name = "NonRegularAcquisitionError";
  }
}

/** The tree changed under the walk, so the reading is of no single state and is not a verdict. */
class CorpusManifestUnstableError extends Error {
  public readonly paths: readonly string[];

  public constructor(paths: readonly string[]) {
    super(`corpus changed during the walk at ${paths.length} path(s)`);
    this.name = "CorpusManifestUnstableError";
    this.paths = paths;
  }
}

function unreachable(message: string): CorpusManifestUnreachableError {
  return new CorpusManifestUnreachableError(message);
}

function malformed(message: string): CorpusManifestMalformedError {
  return new CorpusManifestMalformedError(message);
}

// Assert only the code: an OS error repeats the offending path verbatim, so a file name carrying
// a newline forged a second diagnostic line through the message text.
function errorCode(error: unknown): string {
  return isRecord(error) && typeof error.code === "string" ? error.code : "unknown error";
}

// Checked by code point instead of regex: a control-character class trips no-control-regex,
// and a disable directive would hide the one check that prevents output-line forgery.
function breaksOutputLine(text: string): boolean {
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    // U+2028 and U+2029 are not C0 controls but split a line-oriented reader just as a newline does.
    if (codePoint < 0x20 || codePoint === 0x7f || codePoint === 0x2028 || codePoint === 0x2029) {
      return true;
    }
  }
  return false;
}

// JSON.stringify escapes quotes and C0 controls but leaves these three raw. Two of them end a
// line for a reader splitting on line separators, so a hostile name could forge an output line.
function quotedPath(entryPath: string): string {
  return JSON.stringify(entryPath)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")
    .replaceAll("\u007f", "\\u007f");
}

/**
 * Returns why `entryPath` cannot serve as a manifest path, or undefined when valid. Rejecting
 * absolute, traversing, and control-bearing paths prevents a manifest entry from forging a second
 * diagnostic line or pointing the verifier outside the checkout.
 */
function manifestPathProblem(entryPath: string): string | undefined {
  if (entryPath.length === 0) {
    return "has an empty path";
  }
  if (entryPath.startsWith("/") || WINDOWS_DRIVE_PATTERN.test(entryPath)) {
    return "has an absolute path";
  }
  if (entryPath.includes("\\")) {
    return "has a backslash in its path";
  }
  if (breaksOutputLine(entryPath)) {
    return "has a line-breaking character in its path";
  }
  if (entryPath.normalize("NFC") !== entryPath) {
    return "has a path that is not NFC-normalized";
  }
  const segments = entryPath.split("/");
  if (segments.includes("")) {
    return "has an empty path segment";
  }
  if (segments.includes("..") || segments.includes(".")) {
    return "has a relative path segment";
  }
  return undefined;
}

/**
 * Returns the first path that appears twice, or undefined when all are distinct. Two on-disk names
 * collapse to one manifest path only on a normalization-sensitive filesystem. The host filesystem
 * is not, so
 * the guard is unreachable through a real walk here and is split out to stay testable.
 */
function duplicatePathIn(candidatePaths: readonly string[]): string | undefined {
  const seenPaths = new Set<string>();
  for (const candidatePath of candidatePaths) {
    if (seenPaths.has(candidatePath)) {
      return candidatePath;
    }
    seenPaths.add(candidatePath);
  }
  return undefined;
}

function compareByPath(
  leftEntry: Readonly<{ path: string }>,
  rightEntry: Readonly<{ path: string }>,
): number {
  if (leftEntry.path === rightEntry.path) {
    return 0;
  }
  return leftEntry.path < rightEntry.path ? -1 : 1;
}

// The stability pass compares one lstat against another, so it must record the kind from a stat
// rather than from the Dirent read earlier in the walk.
function kindOfStats(entryStats: BigIntStats): EntryKind | "directory" {
  if (entryStats.isFile()) {
    return "file";
  }
  if (entryStats.isDirectory()) {
    return "directory";
  }
  if (entryStats.isSymbolicLink()) {
    return "symlink";
  }
  if (entryStats.isSocket()) {
    return "socket";
  }
  if (entryStats.isFIFO()) {
    return "fifo";
  }
  if (entryStats.isBlockDevice()) {
    return "block-device";
  }
  if (entryStats.isCharacterDevice()) {
    return "character-device";
  }
  return "other";
}

function direntKind(directoryEntry: Dirent): EntryKind | "directory" {
  if (directoryEntry.isDirectory()) {
    return "directory";
  }
  if (directoryEntry.isFile()) {
    return "file";
  }
  return nonRegularKindOf(directoryEntry);
}

function nonRegularKindOf(directoryEntry: Dirent): NonRegularKind {
  if (directoryEntry.isSymbolicLink()) {
    return "symlink";
  }
  if (directoryEntry.isSocket()) {
    return "socket";
  }
  if (directoryEntry.isFIFO()) {
    return "fifo";
  }
  if (directoryEntry.isBlockDevice()) {
    return "block-device";
  }
  if (directoryEntry.isCharacterDevice()) {
    return "character-device";
  }
  return "other";
}

type FileIdentity = Readonly<{
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}>;

function identityOf(fileStats: BigIntStats): FileIdentity {
  return {
    dev: fileStats.dev,
    ino: fileStats.ino,
    size: fileStats.size,
    mtimeNs: fileStats.mtimeNs,
    ctimeNs: fileStats.ctimeNs,
  };
}

// Nanoseconds are compared whole: a same-size rewrite keeps dev, ino and size, and truncating the
// timestamps to milliseconds would let a fast rewrite appear unchanged.
function identityDiffers(leftIdentity: FileIdentity, rightIdentity: FileIdentity): boolean {
  return (
    leftIdentity.dev !== rightIdentity.dev ||
    leftIdentity.ino !== rightIdentity.ino ||
    leftIdentity.size !== rightIdentity.size ||
    leftIdentity.mtimeNs !== rightIdentity.mtimeNs ||
    leftIdentity.ctimeNs !== rightIdentity.ctimeNs
  );
}

type HashedFile = Readonly<{
  bytes: number;
  sha256: string;
  identityBefore: FileIdentity;
  identityAfter: FileIdentity;
}>;

/**
 * Hashes through an opened handle and derives identity from that handle rather than from the path,
 * so the bytes hashed and the metadata recorded belong to one inode even if the name is reused.
 */
async function hashRegularFile(filePath: string): Promise<HashedFile> {
  // O_NONBLOCK bounds the open: O_NOFOLLOW only rejects symlinks, and a path swapped to a FIFO
  // would otherwise park until a writer appears.
  const fileHandle = await open(
    filePath,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const acquiredStats = await fileHandle.stat({ bigint: true });
    if (!acquiredStats.isFile()) {
      throw new NonRegularAcquisitionError(filePath);
    }
    const identityBefore = identityOf(acquiredStats);
    const fileContents = await fileHandle.readFile();
    const identityAfter = identityOf(await fileHandle.stat({ bigint: true }));
    return {
      bytes: fileContents.byteLength,
      sha256: createHash("sha256").update(fileContents).digest("hex"),
      identityBefore,
      identityAfter,
    };
  } finally {
    await fileHandle.close();
  }
}

function isInsideRoot(resolvedRoot: string, candidatePath: string): boolean {
  if (candidatePath === resolvedRoot) {
    return true;
  }
  // A root of "/" already ends in the separator, so appending one would produce "//".
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;
  return candidatePath.startsWith(rootPrefix);
}

/**
 * Attests a symlink by the SHA-256 of its raw target bytes rather than its decoded string, and
 * records whether the target lands outside the corpus. The raw target is never stored, so
 * repointing is detected without writing a host path into exported evidence.
 */
async function symlinkAttestation(
  linkPath: string,
  resolvedRoot: string,
): Promise<Readonly<{ targetSha256: string; targetOutsideRoot: boolean }>> {
  let targetBytes: Buffer;
  let linkDirectory: string;
  try {
    targetBytes = await readlink(linkPath, { encoding: "buffer" });
    linkDirectory = await realpath(dirname(linkPath));
  } catch (error: unknown) {
    throw unreachable(`symlink is not readable: ${quotedPath(linkPath)} (${errorCode(error)})`);
  }
  // readlink's decoded string collapses every invalid byte to one replacement character, so two
  // targets differing only in invalid bytes hashed alike and a repoint between them verified clean.
  const rawTarget = targetBytes.toString("utf8");
  if (!Buffer.from(rawTarget, "utf8").equals(targetBytes)) {
    throw unreachable(
      "symlink target is not valid UTF-8, so its location cannot be classified: " +
        quotedPath(linkPath),
    );
  }
  // The lexical path is compared only when the target does not exist: /var is a symlink to
  // /private/var on macOS, so an absolute target inside the corpus reads as outside without this.
  const lexicalTarget = resolve(linkDirectory, rawTarget);
  let resolvedTarget = lexicalTarget;
  try {
    resolvedTarget = await realpath(lexicalTarget);
  } catch {
    resolvedTarget = lexicalTarget;
  }
  return {
    targetSha256: createHash("sha256").update(targetBytes).digest("hex"),
    targetOutsideRoot: !isInsideRoot(resolvedRoot, resolvedTarget),
  };
}

async function assertReadableDirectory(directoryPath: string, roleName: string): Promise<void> {
  let directoryStats: Stats;
  try {
    directoryStats = await stat(directoryPath);
  } catch (error: unknown) {
    throw unreachable(`${roleName} is not readable: ${quotedPath(directoryPath)} (${errorCode(error)})`);
  }
  if (!directoryStats.isDirectory()) {
    throw unreachable(`${roleName} is not a directory: ${quotedPath(directoryPath)}`);
  }
}

type ObservedFile = Readonly<{ absolutePath: string; reportedPath: string; identity: FileIdentity }>;
type PathIdentity = Readonly<{ kind: EntryKind | "directory"; dev: bigint; ino: bigint }>;
type ObservedEntry = Readonly<{
  absolutePath: string;
  reportedPath: string;
  identity: PathIdentity;
}>;
type ObservedDirectory = Readonly<{
  absolutePath: string;
  reportedPath: string;
  entryNames: readonly string[];
}>;
type ObservedSymlink = Readonly<{
  absolutePath: string;
  reportedPath: string;
  targetSha256: string;
}>;

type WalkObservations = Readonly<{
  files: readonly ObservedFile[];
  entries: readonly ObservedEntry[];
  directories: readonly ObservedDirectory[];
  symlinks: readonly ObservedSymlink[];
}>;

function pathIdentityOf(entryStats: BigIntStats): PathIdentity {
  return { kind: kindOfStats(entryStats), dev: entryStats.dev, ino: entryStats.ino };
}

// Replacing a FIFO with a regular file of the same name leaves the parent's entry names unchanged,
// so only the entry's own kind and inode expose the change.
async function entryIdentityMoved(observedEntry: ObservedEntry): Promise<boolean> {
  let entryStats: BigIntStats;
  try {
    entryStats = await lstat(observedEntry.absolutePath, { bigint: true });
  } catch {
    return true;
  }
  const currentIdentity = pathIdentityOf(entryStats);
  return (
    currentIdentity.kind !== observedEntry.identity.kind ||
    currentIdentity.dev !== observedEntry.identity.dev ||
    currentIdentity.ino !== observedEntry.identity.ino
  );
}

// The handle keeps its inode when the NAME is repointed, so two stats of one handle can never see
// a replacement; only comparing the path against the handle reveals it.
async function pathIdentityMoved(observedFile: ObservedFile): Promise<boolean> {
  let pathStats: BigIntStats;
  try {
    pathStats = await lstat(observedFile.absolutePath, { bigint: true });
  } catch {
    return true;
  }
  return !pathStats.isFile() || identityDiffers(identityOf(pathStats), observedFile.identity);
}

async function directoryEntriesMoved(observedDirectory: ObservedDirectory): Promise<boolean> {
  let entryNames: readonly string[];
  try {
    entryNames = (await readdir(observedDirectory.absolutePath)).toSorted();
  } catch {
    return true;
  }
  return (
    entryNames.length !== observedDirectory.entryNames.length ||
    entryNames.some((entryName, entryIndex) => entryName !== observedDirectory.entryNames[entryIndex])
  );
}

async function symlinkTargetMoved(observedSymlink: ObservedSymlink): Promise<boolean> {
  let targetBytes: Buffer;
  try {
    targetBytes = await readlink(observedSymlink.absolutePath, { encoding: "buffer" });
  } catch {
    return true;
  }
  return createHash("sha256").update(targetBytes).digest("hex") !== observedSymlink.targetSha256;
}

/**
 * Re-reads four attributes separately so one detected change cannot stand in for another: each
 * hashed file's identity, each entry's kind and inode, directory entry names, and symlink targets.
 */
async function stabilityFailures(observations: WalkObservations): Promise<readonly string[]> {
  const movedPaths: string[] = [];
  for (const observedFile of observations.files) {
    if (await pathIdentityMoved(observedFile)) {
      movedPaths.push(observedFile.reportedPath);
    }
  }
  for (const observedEntry of observations.entries) {
    if (await entryIdentityMoved(observedEntry)) {
      movedPaths.push(observedEntry.reportedPath);
    }
  }
  for (const observedDirectory of observations.directories) {
    if (await directoryEntriesMoved(observedDirectory)) {
      movedPaths.push(observedDirectory.reportedPath);
    }
  }
  for (const observedSymlink of observations.symlinks) {
    if (await symlinkTargetMoved(observedSymlink)) {
      movedPaths.push(observedSymlink.reportedPath);
    }
  }
  return movedPaths;
}

/**
 * Walks `corpusRoot`, hashing every regular file and recording every other entry by kind, skipping
 * only `.git` directories. Nothing irregular is followed, and a name the manifest cannot represent
 * faithfully halts the walk instead of dropping the entry.
 */
export async function walkCorpus(corpusRoot: string): Promise<CorpusWalk> {
  const absoluteRoot = resolve(corpusRoot);
  await assertReadableDirectory(absoluteRoot, "corpus root");
  const resolvedRoot = await realpath(absoluteRoot);
  const entries: ManifestEntry[] = [];
  const skipped: SkippedEntry[] = [];
  const hashedFiles: ObservedFile[] = [];
  const observedEntries: ObservedEntry[] = [];
  const observedDirectories: ObservedDirectory[] = [];
  const observedSymlinks: ObservedSymlink[] = [];
  const unstablePaths: string[] = [];

  function reportedPathFor(entryPath: string): string {
    const relativePath = relative(absoluteRoot, entryPath).split(sep).join("/");
    return relativePath.length === 0 ? "." : relativePath;
  }

  // Taken once per enumerated entry BEFORE any branch, so no branch escapes observation by being
  // skipped. A disagreement with the Dirent is itself a change: they are two observations.
  async function observeEntry(
    entryPath: string,
    enumeratedKind: EntryKind | "directory",
  ): Promise<PathIdentity> {
    const reportedPath = reportedPathFor(entryPath);
    let entryStats: BigIntStats;
    try {
      entryStats = await lstat(entryPath, { bigint: true });
    } catch (error: unknown) {
      throw unreachable(`entry is not readable: ${quotedPath(entryPath)} (${errorCode(error)})`);
    }
    const identity = pathIdentityOf(entryStats);
    if (identity.kind !== enumeratedKind) {
      unstablePaths.push(reportedPath);
    }
    observedEntries.push({ absolutePath: entryPath, reportedPath, identity });
    return identity;
  }

  // Recorded NFC-normalized so a macOS walk and a Linux checkout agree: APFS hands back the
  // decomposed bytes it was given, and comparing raw bytes would report a correct checkout as a
  // MISSING and ORPHAN pair for every accented name.
  function manifestPathFor(filePath: string): string {
    const candidatePath = relative(absoluteRoot, filePath).split(sep).join("/").normalize("NFC");
    const problem = manifestPathProblem(candidatePath);
    if (problem !== undefined) {
      throw unreachable(`corpus holds a name the manifest cannot record: it ${problem}`);
    }
    return candidatePath;
  }

  async function visitDirectory(directoryPath: string): Promise<void> {
    let directoryEntries: Dirent[];
    try {
      directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    } catch (error: unknown) {
      throw unreachable(`directory is not readable: ${quotedPath(directoryPath)} (${errorCode(error)})`);
    }
    observedDirectories.push({
      absolutePath: directoryPath,
      reportedPath: reportedPathFor(directoryPath),
      entryNames: directoryEntries.map((directoryEntry) => directoryEntry.name).toSorted(),
    });
    for (const directoryEntry of directoryEntries) {
      const entryPath = resolve(directoryPath, directoryEntry.name);
      const observedKind = (await observeEntry(entryPath, direntKind(directoryEntry))).kind;
      if (observedKind === "directory") {
        if (directoryEntry.name !== GIT_DIRECTORY_NAME) {
          await visitDirectory(entryPath);
        }
        continue;
      }
      if (observedKind !== "file") {
        const entryKind = observedKind;
        const skippedPath = manifestPathFor(entryPath);
        if (entryKind === "symlink") {
          const attestation = await symlinkAttestation(entryPath, resolvedRoot);
          observedSymlinks.push({
            absolutePath: entryPath,
            reportedPath: skippedPath,
            targetSha256: attestation.targetSha256,
          });
          skipped.push({ path: skippedPath, kind: entryKind, ...attestation });
          continue;
        }
        skipped.push({ path: skippedPath, kind: entryKind });
        continue;
      }
      let hashedFile: HashedFile;
      try {
        hashedFile = await hashRegularFile(entryPath);
      } catch (error: unknown) {
        if (error instanceof NonRegularAcquisitionError) {
          unstablePaths.push(manifestPathFor(entryPath));
          continue;
        }
        throw unreachable(`file is not readable: ${quotedPath(entryPath)} (${errorCode(error)})`);
      }
      const recordedPath = manifestPathFor(entryPath);
      if (identityDiffers(hashedFile.identityBefore, hashedFile.identityAfter)) {
        unstablePaths.push(recordedPath);
      }
      hashedFiles.push({
        absolutePath: entryPath,
        reportedPath: recordedPath,
        identity: hashedFile.identityAfter,
      });
      entries.push({ path: recordedPath, bytes: hashedFile.bytes, sha256: hashedFile.sha256 });
    }
  }

  await observeEntry(absoluteRoot, "directory");
  await visitDirectory(absoluteRoot);
  unstablePaths.push(
    ...await stabilityFailures({
      files: hashedFiles,
      entries: observedEntries,
      directories: observedDirectories,
      symlinks: observedSymlinks,
    }),
  );
  if (unstablePaths.length > 0) {
    throw new CorpusManifestUnstableError([...new Set(unstablePaths)].toSorted());
  }
  const duplicatePath = duplicatePathIn(
    [...entries, ...skipped].map((walkedEntry) => walkedEntry.path),
  );
  if (duplicatePath !== undefined) {
    throw unreachable(
      `two corpus entries resolve to one manifest path: ${quotedPath(duplicatePath)}`,
    );
  }
  return {
    entries: entries.toSorted(compareByPath),
    skipped: skipped.toSorted(compareByPath),
  };
}

async function buildCorpusManifest(
  corpusRoot: string,
  generatedAt: Date,
): Promise<CorpusManifest> {
  const absoluteRoot = resolve(corpusRoot);
  const walk = await walkCorpus(absoluteRoot);
  if (walk.entries.length === 0) {
    throw unreachable(`corpus root holds no regular files: ${quotedPath(absoluteRoot)}`);
  }
  return {
    version: MANIFEST_VERSION,
    generatedAt: generatedAt.toISOString(),
    root: absoluteRoot,
    fileCount: walk.entries.length,
    files: walk.entries,
    skipped: walk.skipped,
  };
}

// A version read from the manifest is untrusted, so only a safe integer is ever echoed.
function describedVersion(version: unknown): string {
  return typeof version === "number" && Number.isSafeInteger(version)
    ? String(version)
    : "a non-integer value";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNoSymlinkTargetFields(entryValue: Record<string, unknown>, entryLabel: string): void {
  if (entryValue.targetSha256 !== undefined || entryValue.targetOutsideRoot !== undefined) {
    throw malformed(`${entryLabel} carries symlink target fields on an entry that is not a symlink`);
  }
}

function parseManifestEntry(entryValue: unknown, entryIndex: number): ManifestEntry {
  const entryLabel = `files entry ${entryIndex + 1}`;
  if (!isRecord(entryValue)) {
    throw malformed(`${entryLabel} is not an object`);
  }
  assertNoSymlinkTargetFields(entryValue, entryLabel);
  const { path: entryPath, bytes, sha256 } = entryValue;
  if (typeof entryPath !== "string") {
    throw malformed(`${entryLabel} has no string path`);
  }
  const problem = manifestPathProblem(entryPath);
  if (problem !== undefined) {
    throw malformed(`${entryLabel} ${problem}`);
  }
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw malformed(`${entryLabel} has an invalid byte length`);
  }
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
    throw malformed(`${entryLabel} has an invalid sha256`);
  }
  return { path: entryPath, bytes, sha256 };
}

function parseSkippedEntry(entryValue: unknown, entryIndex: number): SkippedEntry {
  const entryLabel = `skipped entry ${entryIndex + 1}`;
  if (!isRecord(entryValue)) {
    throw malformed(`${entryLabel} is not an object`);
  }
  const { path: entryPath, kind, targetSha256, targetOutsideRoot } = entryValue;
  if (typeof entryPath !== "string") {
    throw malformed(`${entryLabel} has no string path`);
  }
  const problem = manifestPathProblem(entryPath);
  if (problem !== undefined) {
    throw malformed(`${entryLabel} ${problem}`);
  }
  const recognizedKind = NON_REGULAR_KINDS.find((candidateKind) => candidateKind === kind);
  if (recognizedKind === undefined) {
    throw malformed(`${entryLabel} has an unrecognized kind`);
  }
  if (recognizedKind !== "symlink") {
    assertNoSymlinkTargetFields(entryValue, entryLabel);
    return { path: entryPath, kind: recognizedKind };
  }
  if (typeof targetSha256 !== "string" || !SHA256_PATTERN.test(targetSha256)) {
    throw malformed(`${entryLabel} has an invalid targetSha256`);
  }
  if (typeof targetOutsideRoot !== "boolean") {
    throw malformed(`${entryLabel} has a non-boolean targetOutsideRoot`);
  }
  return { path: entryPath, kind: recognizedKind, targetSha256, targetOutsideRoot };
}

/**
 * A path may appear at most once across both arrays: it is either a regular file or it is not.
 */
function assertDistinctPaths(
  files: readonly Readonly<{ path: string }>[],
  skipped: readonly Readonly<{ path: string }>[],
): void {
  const seenPaths = new Set<string>();
  for (const [listName, parsedEntries] of [["files", files], ["skipped", skipped]] as const) {
    for (const [entryIndex, parsedEntry] of parsedEntries.entries()) {
      if (seenPaths.has(parsedEntry.path)) {
        throw malformed(`${listName} entry ${entryIndex + 1} repeats a path`);
      }
      seenPaths.add(parsedEntry.path);
    }
  }
}

function parsedJsonManifest(manifestText: string): unknown {
  try {
    return JSON.parse(manifestText);
  } catch {
    // No detail from the parser: its message is prose built around the input, so a crafted file
    // containing "position 987654321" was relabelled as this tool's own byte offset.
    // Node 22 offers no structured offset, so none is reported.
    throw malformed("manifest is not valid JSON");
  }
}

export function parseCorpusManifest(manifestText: string): CorpusManifest {
  const parsedManifest = parsedJsonManifest(manifestText);
  if (!isRecord(parsedManifest)) {
    throw malformed("manifest does not hold a JSON object");
  }
  if (parsedManifest.version !== MANIFEST_VERSION) {
    throw malformed(
      `manifest declares version ${describedVersion(parsedManifest.version)} and this verifier ` +
        `requires version ${MANIFEST_VERSION}, which attests a symlink by its target hash`,
    );
  }
  if (typeof parsedManifest.generatedAt !== "string" || typeof parsedManifest.root !== "string") {
    throw malformed("manifest is missing generatedAt or root");
  }
  if (
    typeof parsedManifest.fileCount !== "number" ||
    !Number.isSafeInteger(parsedManifest.fileCount)
  ) {
    throw malformed("manifest is missing a whole-number fileCount");
  }
  if (!Array.isArray(parsedManifest.files)) {
    throw malformed("manifest is missing a files array");
  }
  if (!Array.isArray(parsedManifest.skipped)) {
    throw malformed("manifest is missing a skipped array");
  }
  const files = parsedManifest.files.map(parseManifestEntry);
  if (files.length === 0) {
    throw malformed("manifest lists no files, so it can verify nothing");
  }
  const skipped = parsedManifest.skipped.map(parseSkippedEntry);
  assertDistinctPaths(files, skipped);
  return {
    version: parsedManifest.version,
    generatedAt: parsedManifest.generatedAt,
    root: parsedManifest.root,
    fileCount: parsedManifest.fileCount,
    files,
    skipped,
  };
}

function differenceFor(
  kind: DifferenceKind,
  entryKind: EntryKind,
): (differencePath: string) => CorpusDifference {
  return (differencePath: string): CorpusDifference => ({
    kind,
    path: differencePath,
    entryKind,
  });
}

/**
 * The attestation for a non-regular entry. `targetOutsideRoot` is omitted: after a move the same
 * raw target can land on the other side of the root boundary, so comparing it would report a
 * correct move as a difference.
 */
function skippedAttestation(skippedEntry: SkippedEntry): string {
  return skippedEntry.kind === "symlink"
    ? `symlink ${skippedEntry.targetSha256}`
    : skippedEntry.kind;
}

function regularFileDifferences(
  manifestEntries: readonly ManifestEntry[],
  checkoutEntries: readonly ManifestEntry[],
): readonly CorpusDifference[] {
  const checkoutByPath = new Map(
    checkoutEntries.map((checkoutEntry) => [checkoutEntry.path, checkoutEntry]),
  );
  const manifestPaths = new Set(manifestEntries.map((manifestEntry) => manifestEntry.path));
  const missingPaths: string[] = [];
  const changedPaths: string[] = [];
  for (const manifestEntry of manifestEntries) {
    const checkoutEntry = checkoutByPath.get(manifestEntry.path);
    if (checkoutEntry === undefined) {
      missingPaths.push(manifestEntry.path);
      continue;
    }
    if (
      checkoutEntry.sha256 !== manifestEntry.sha256 ||
      checkoutEntry.bytes !== manifestEntry.bytes
    ) {
      changedPaths.push(manifestEntry.path);
    }
  }
  const orphanPaths = checkoutEntries
    .filter((checkoutEntry) => !manifestPaths.has(checkoutEntry.path))
    .map((checkoutEntry) => checkoutEntry.path);
  return [
    ...missingPaths.toSorted().map(differenceFor("MISSING", "file")),
    ...changedPaths.toSorted().map(differenceFor("CHANGED", "file")),
    ...orphanPaths.toSorted().map(differenceFor("ORPHAN", "file")),
  ];
}

/**
 * A non-regular entry is matched on path and kind, so a link that became a socket reads as one
 * MISSING plus one UNEXPECTED instead of passing.
 */
function nonRegularDifferences(
  manifestSkipped: readonly SkippedEntry[],
  checkoutSkipped: readonly SkippedEntry[],
): readonly CorpusDifference[] {
  const manifestByPath = new Map(manifestSkipped.map((entry) => [entry.path, entry]));
  const checkoutByPath = new Map(checkoutSkipped.map((entry) => [entry.path, entry]));
  const asDifference = (kind: DifferenceKind) => (skippedEntry: SkippedEntry): CorpusDifference =>
    differenceFor(kind, skippedEntry.kind)(skippedEntry.path);

  const vanished: SkippedEntry[] = [];
  const changed: SkippedEntry[] = [];
  const recorded: SkippedEntry[] = [];
  const appeared: SkippedEntry[] = [];
  for (const manifestEntry of manifestSkipped) {
    const checkoutEntry = checkoutByPath.get(manifestEntry.path);
    if (checkoutEntry === undefined || checkoutEntry.kind !== manifestEntry.kind) {
      vanished.push(manifestEntry);
    }
  }
  for (const checkoutEntry of checkoutSkipped) {
    const manifestEntry = manifestByPath.get(checkoutEntry.path);
    if (manifestEntry === undefined || manifestEntry.kind !== checkoutEntry.kind) {
      appeared.push(checkoutEntry);
      continue;
    }
    if (skippedAttestation(manifestEntry) === skippedAttestation(checkoutEntry)) {
      recorded.push(checkoutEntry);
      continue;
    }
    changed.push(checkoutEntry);
  }
  return [
    ...vanished.toSorted(compareByPath).map(asDifference("MISSING")),
    ...changed.toSorted(compareByPath).map(asDifference("CHANGED")),
    ...appeared.toSorted(compareByPath).map(asDifference("UNEXPECTED")),
    ...recorded.toSorted(compareByPath).map(asDifference("SKIPPED")),
  ];
}

function compareManifestEntries(
  manifestWalk: CorpusWalk,
  checkoutWalk: CorpusWalk,
): readonly CorpusDifference[] {
  return [
    ...regularFileDifferences(manifestWalk.entries, checkoutWalk.entries),
    ...nonRegularDifferences(manifestWalk.skipped, checkoutWalk.skipped),
  ];
}

function differenceLine(difference: CorpusDifference): string {
  return difference.entryKind === "file"
    ? `${difference.kind} ${difference.path}`
    : `${difference.kind} ${difference.path} ${difference.entryKind}`;
}

function countOf(differences: readonly CorpusDifference[], kind: DifferenceKind): number {
  return differences.filter((difference) => difference.kind === kind).length;
}

function verifyOutcome(manifest: CorpusManifest, checkoutWalk: CorpusWalk): VerifyOutcome {
  const differences = compareManifestEntries(
    { entries: manifest.files, skipped: manifest.skipped },
    checkoutWalk,
  );
  const countMatches = manifest.fileCount === manifest.files.length;
  const lines = differences.map(differenceLine);
  if (!countMatches) {
    lines.push(`COUNT declared=${manifest.fileCount} listed=${manifest.files.length}`);
  }
  const missingCount = countOf(differences, "MISSING");
  const changedCount = countOf(differences, "CHANGED");
  const orphanCount = countOf(differences, "ORPHAN");
  const unexpectedCount = countOf(differences, "UNEXPECTED");
  lines.push(
    `counts missing=${missingCount} changed=${changedCount} orphan=${orphanCount} ` +
      `unexpected=${unexpectedCount} skipped=${countOf(differences, "SKIPPED")} ` +
      `manifestFiles=${manifest.files.length} checkoutFiles=${checkoutWalk.entries.length} ` +
      `declaredFileCount=${manifest.fileCount}`,
  );
  const blockingCount = missingCount + changedCount + orphanCount + unexpectedCount;
  return {
    differences,
    lines,
    exitCode: blockingCount === 0 && countMatches ? EXIT_VERIFIED : EXIT_DIFFERENCES,
  };
}

async function readManifestFile(manifestPath: string): Promise<CorpusManifest> {
  let manifestText: string;
  try {
    manifestText = await readFile(manifestPath, "utf8");
  } catch (error: unknown) {
    throw unreachable(`manifest is not readable: ${quotedPath(manifestPath)} (${errorCode(error)})`);
  }
  return parseCorpusManifest(manifestText);
}

async function resolvedParentDirectory(manifestPath: string): Promise<string> {
  try {
    return await realpath(dirname(resolve(manifestPath)));
  } catch (error: unknown) {
    throw unreachable(`manifest is not writable: ${quotedPath(manifestPath)} (${errorCode(error)})`);
  }
}

/**
 * The manifest is evidence about the corpus, so it may never live inside it, and it never silently
 * replaces an existing file. The final component is lstat-ed and refused if it is a symlink, even a
 * dangling one, or if its link count exceeds one, because a hard link is an ordinary directory
 * entry that lstat cannot distinguish from the file it aliases. Resolving only the parent
 * left an external alias free to redirect the write into the corpus, overwriting one file and
 * creating another.
 */
async function assertManifestDestination(
  corpusRoot: string,
  manifestPath: string,
): Promise<string> {
  const resolvedRoot = await realpath(resolve(corpusRoot));
  const parentDirectory = await resolvedParentDirectory(manifestPath);
  const candidatePath = resolve(parentDirectory, basename(resolve(manifestPath)));

  let finalComponent: Stats | undefined;
  try {
    finalComponent = await lstat(candidatePath);
  } catch {
    finalComponent = undefined;
  }
  if (finalComponent?.isSymbolicLink() === true) {
    throw unreachable(
      `manifest path is a symlink and could redirect the write: ${quotedPath(candidatePath)}`,
    );
  }

  const resolvedManifestPath = finalComponent === undefined
    ? candidatePath
    : await realpath(candidatePath);
  if (isInsideRoot(resolvedRoot, resolvedManifestPath)) {
    throw unreachable(
      "manifest path resolves inside the corpus root, which would make the evidence part of " +
        `the corpus it attests to: ${quotedPath(resolvedManifestPath)}`,
    );
  }
  // Only regular files: a directory's link count includes its subdirectories, so this refused the
  // corpus root itself before the inside-root check could name the real reason.
  if (finalComponent?.isFile() === true && finalComponent.nlink > 1) {
    throw unreachable(
      `manifest path has ${finalComponent.nlink} hard links, so writing it could rewrite another ` +
        `file such as a corpus document: ${quotedPath(resolvedManifestPath)}`,
    );
  }
  if (finalComponent !== undefined) {
    throw unreachable(
      `manifest path already exists and generate never replaces one: ` +
        quotedPath(resolvedManifestPath),
    );
  }
  return resolvedManifestPath;
}

/**
 * The manifest write creates the destination and only creates it. O_EXCL makes that atomic rather
 * than resting on the earlier check, and it is what refuses a symlink planted at the destination:
 * POSIX requires EEXIST there, so no write ever follows one. Nothing is truncated, so no aliased
 * inode can lose its contents.
 */
function manifestWriteFlags(): number {
  return fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
}

const REMOVED_FORCE_FLAG = "--force";

/**
 * Creates the destination and writes through that handle. A later failure leaves a partial file; it
 * is reported, never treated as a manifest, and never unlinked: unlinking by pathname aliases.
 */
async function writeNewManifestFile(
  destinationPath: string,
  manifestText: string,
): Promise<void> {
  let destinationFile;
  try {
    destinationFile = await open(destinationPath, manifestWriteFlags());
  } catch (error: unknown) {
    if (isRecord(error) && error.code === "EEXIST") {
      throw unreachable(
        `manifest path already exists and generate never replaces one: ` +
          `${quotedPath(destinationPath)} (EEXIST)`,
      );
    }
    throw unreachable(
      `manifest is not writable: ${quotedPath(destinationPath)} (${errorCode(error)})`,
    );
  }
  try {
    try {
      await destinationFile.writeFile(manifestText, "utf8");
    } finally {
      await destinationFile.close();
    }
  } catch (error: unknown) {
    throw unreachable(
      `manifest write failed and left a partial file in place, which is not a manifest: ` +
        `${quotedPath(destinationPath)} (${errorCode(error)})`,
    );
  }
}

async function runGenerate(
  commandArguments: readonly string[],
  io: CorpusManifestIo,
): Promise<number> {
  const [corpusRoot, manifestPath] = commandArguments;
  if (corpusRoot === undefined || manifestPath === undefined || commandArguments.length > 2) {
    return usage(io, "generate needs <corpusRoot> <manifestPath>");
  }
  await assertReadableDirectory(resolve(corpusRoot), "corpus root");
  const destinationPath = await assertManifestDestination(corpusRoot, manifestPath);
  const manifest = await buildCorpusManifest(corpusRoot, new Date());
  const totalBytes = manifest.files.reduce(
    (runningBytes, manifestEntry) => runningBytes + manifestEntry.bytes,
    0,
  );
  const manifestText = `${JSON.stringify(manifest, undefined, 2)}\n`;
  await writeNewManifestFile(destinationPath, manifestText);
  io.writeOut(
    `GENERATED fileCount=${manifest.fileCount} bytes=${totalBytes} ` +
      `skipped=${manifest.skipped.length} manifest=${quotedPath(destinationPath)}\n`,
  );
  return EXIT_VERIFIED;
}

async function runVerify(commandArguments: readonly string[], io: CorpusManifestIo): Promise<number> {
  const [manifestPath, checkoutRoot] = commandArguments;
  if (manifestPath === undefined || checkoutRoot === undefined || commandArguments.length > 2) {
    return usage(io, "verify needs <manifestPath> <checkoutRoot>");
  }
  const manifest = await readManifestFile(manifestPath);
  const checkoutWalk = await walkCorpus(checkoutRoot);
  const outcome = verifyOutcome(manifest, checkoutWalk);
  io.writeOut(`${outcome.lines.join("\n")}\n`);
  return outcome.exitCode;
}

function usage(io: CorpusManifestIo, reason: string): number {
  io.writeError(
    [
      reason,
      "Usage: corpus-manifest generate <corpusRoot> <manifestPath>",
      "       corpus-manifest verify <manifestPath> <checkoutRoot>",
      "",
      "generate CREATES <manifestPath> and only creates it. Existing files are preserved because",
      "generate never opens an existing path for writing: the destination is opened exclusively, so",
      `an existing file of any kind is refused. ${REMOVED_FORCE_FLAG} was removed and passing it is a usage`,
      "error, as is any other argument beginning with \"-\", on BOTH subcommands: arguments are",
      "validated at the dispatch site before either handler runs. Pass a literal filename beginning",
      "with a dash as ./-name. Deleting an old manifest is a separate, separately authorized operation: each run",
      "writes a fresh destination, the exact path given is what verify and consumers receive, and",
      "earlier evidence is retained. A destination inside the corpus root is refused.",
      "",
      "Placement is by pathname, so a parent directory changed concurrently can still place the new",
      "file somewhere unintended, and a successful creation is not proof that destination",
      "containment stayed true. That residual is accepted under the declared precondition that the",
      "destination directory is operator-controlled and quiescent for the run.",
      "",
      "A write that fails after the file is created leaves a PARTIAL artifact: the run exits 2 with",
      "the error code and the path, the partial file is never a manifest, and nothing is deleted,",
      "because deleting through a pathname is the alias hazard this design removed.",
      "",
      "verify prints one line per difference, then a counts line:",
      "  MISSING <path>            in the manifest, not on disk",
      "  MISSING <path> <kind>     a recorded non-regular entry that is gone",
      "  CHANGED <path>            hash or byte length differs",
      "  CHANGED <path> symlink    the link was repointed (its target hash differs)",
      "  ORPHAN <path>             on disk, not in the manifest",
      "  UNEXPECTED <path> <kind>  a non-regular entry the manifest does not record",
      "  SKIPPED <path> <kind>     a non-regular entry the manifest does record",
      "",
      `Exit ${EXIT_VERIFIED}: none of the first four, and fileCount agrees with the file list.`,
      `Exit ${EXIT_DIFFERENCES}: any of the first four, or a disagreeing fileCount. SKIPPED alone does not block.`,
      `Exit ${EXIT_UNREACHABLE}: UNREACHABLE (unreadable), MALFORMED (untrustworthy manifest) or`,
      "        UNSTABLE (the tree changed under the walk). Never a pass.",
      "",
      "verify attests a QUIESCENT tree rather than an atomic snapshot: each hashed file's identity",
      "is compared before and after hashing and then against its path, and directory entries and",
      "symlink targets are re-read after the walk. Any observed change prints UNSTABLE <path>.",
      "",
    ].join("\n"),
  );
  return EXIT_UNREACHABLE;
}

/**
 * Returns why an argument cannot be a path, or undefined. Applied at the dispatch site: a copy
 * inside generate left verify reading a path named "--force" as a manifest.
 */
function argumentProblem(commandArguments: readonly string[]): string | undefined {
  for (const commandArgument of commandArguments) {
    if (commandArgument === REMOVED_FORCE_FLAG) {
      return `${REMOVED_FORCE_FLAG} was removed: generate never replaces an existing manifest`;
    }
    if (commandArgument.startsWith("-")) {
      return `unknown option: ${quotedPath(commandArgument)}`;
    }
  }
  return undefined;
}

export async function runCorpusManifest(
  commandArguments: readonly string[],
  io: CorpusManifestIo,
): Promise<number> {
  const [subcommand, ...subcommandArguments] = commandArguments;
  // Runs before dispatch so no subcommand can omit it or duplicate the check.
  const argumentFault = argumentProblem(commandArguments);
  if (argumentFault !== undefined) {
    return usage(io, argumentFault);
  }
  try {
    if (subcommand === "generate") {
      return await runGenerate(subcommandArguments, io);
    }
    if (subcommand === "verify") {
      return await runVerify(subcommandArguments, io);
    }
    const shownSubcommand = subcommand === undefined ? "(none)" : quotedPath(subcommand);
    return usage(io, `unknown subcommand: ${shownSubcommand}`);
  } catch (error: unknown) {
    if (error instanceof CorpusManifestMalformedError) {
      io.writeError(`MALFORMED ${error.message}\n`);
      return EXIT_UNREACHABLE;
    }
    if (error instanceof CorpusManifestUnreachableError) {
      io.writeError(`UNREACHABLE ${error.message}\n`);
      return EXIT_UNREACHABLE;
    }
    if (error instanceof CorpusManifestUnstableError) {
      for (const unstablePath of error.paths) {
        io.writeError(`UNSTABLE ${quotedPath(unstablePath)}\n`);
      }
      return EXIT_UNREACHABLE;
    }
    throw error;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  process.exitCode = await runCorpusManifest(process.argv.slice(2), {
    writeOut: (text: string) => void process.stdout.write(text),
    writeError: (text: string) => void process.stderr.write(text),
  });
}
