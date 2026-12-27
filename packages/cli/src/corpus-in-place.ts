import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { createBootstrapTemplate, SNAPSHOT_MARKER_FILENAME } from "@cairn/corpus-core";
import { NodeCorpusWriteLock } from "@cairn/corpus-core/backup-inputs";
import { parseCorpusConfig, shortHostnameAsync } from "@cairn/corpus-core/corpus-write-guard";
import { admissionClock } from "./admission-probe.ts";
import { corpusSite, type CorpusInitContext } from "./corpus-context.ts";
import { absentPathIdentity, corpusDirectoryIdentity, exclusiveCorpusMove } from "./corpus-files.ts";
import { STAGING_PREFIX, stagingFolder } from "./corpus-init.ts";
import { recordMissingWriteLock } from "./corpus-lock-init.ts";
import { isOlderCorpusRecord } from "./corpus-older-install.ts";
import { writeCorpusPending } from "./corpus-pending.ts";
import { nativeDirectoryProtection } from "./corpus-private-directories.ts";
import { copyCorpusTree, corpusDocuments, digestCorpusTree, firstChange, firstDifference, readCorpusTree, type CorpusTree } from "./corpus-tree.ts";
import { installWait } from "./install-progress.ts";
import { recordInstallWrite } from "./install-receipt-writes.ts";
import { readOptionalText } from "./optional-text.ts";

/** Where this machine keeps its corpus, the record of it and the config that lets writers in. */
export type CorpusPlaces = Readonly<{ root: string; recordPath: string; publisherConfigPath: string; nodeId: string }>;
export type CorpusInPlace = Readonly<{ root: string; files: number }>;
type Backup = Readonly<{ path: string; tree: CorpusTree }>;

const COPY_PREFIX = `${STAGING_PREFIX}restore-`;
const EMPTY_PREFIX = `${STAGING_PREFIX}empty-`;
/** Access denied or a sharing violation: a program holds the folder or a file in it. */
const OPEN_ON_WINDOWS = /^CORPUS_MOVE_FAILED:(?:5|32)$/u;

/**
 * Makes the corpus folder `source` this machine's corpus and only reads `source`. The caller holds the install lock. A run that
 * breaks off leaves the corpus as it was, absent, or whole without its record; the same call then finishes it.
 */
export async function putCorpusInPlace(source: string, configured: CorpusPlaces, context: CorpusInitContext): Promise<CorpusInPlace> {
  // Corpus init compares the record with the corpus path after its links are resolved.
  const places = { ...configured, root: resolvedPath(configured.root) };
  const step = <Result>(label: string, run: () => Promise<Result>) => installWait({ ...context, elapsed: true }, label, context.progressClock ?? admissionClock, run);
  const backup = await step("Checking the backup", async () => {
    await refuseUnusableRecords(places);
    return readBackup(source);
  });
  const { root } = places;
  const whole = await step("Checking the corpus folder", () => holdsBackup(root, backup));
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  await step("Clearing an earlier try", () => clearEarlierTry(dirname(root), backup, context));
  if (whole !== undefined) {
    await step("Finishing the corpus", () => underWriteLock(context, () => recordCorpus(places, context)));
    return { root, files: whole.files.size };
  }
  const copy = await stagingFolder(dirname(root), context.platform, COPY_PREFIX);
  try {
    await recordInstallWrite(corpusSite(context), { kind: "folder", path: copy }, "created");
    await step(`Copying ${backup.tree.files.size} files`, () => copyChecked(backup, copy));
    await step("Putting the corpus in place", () => underWriteLock(context, async () => {
      const empty = await swapIn(copy, root, context);
      // The server can write to the corpus from here on, so finishing it goes by its own path and compares nothing.
      try { await recordCorpus(places, context); }
      catch (error) { throw new Error(`The corpus is in ${root}, but not finished. Run this to finish it: cairn corpus restore "${root}" (${describe(error)})`, { cause: error }); }
      if (empty !== undefined) await removeLeftover(empty, documentIn, context);
    }));
  } catch (error) {
    await removeLeftover(copy, () => Promise.resolve(undefined), context);
    throw error;
  }
  return { root, files: backup.tree.files.size };
}

function resolvedPath(path: string): string {
  try { return absentPathIdentity(path); }
  catch (error) { throw new Error(`${path} can't hold the corpus: it is a file or a link.`, { cause: error }); }
}

async function refuseUnusableRecords({ root, recordPath, publisherConfigPath }: CorpusPlaces): Promise<void> {
  const [record, publisher] = [await readOptionalText(recordPath), await readOptionalText(publisherConfigPath)];
  if (record !== undefined && isOlderCorpusRecord(parseRecord(record, recordPath))) throw new Error(`An older install left ${recordPath}. Move it away first.`);
  if (publisher === undefined) return;
  const config = parseCorpusConfig(publisher);
  if (config === null) throw new Error(`${publisherConfigPath} can't be read. Move it away first.`);
  if (resolvedPath(config.canonical.authoringRoot) !== root) throw new Error(`${publisherConfigPath} names another corpus folder: ${config.canonical.authoringRoot}.`);
}

function parseRecord(text: string, path: string): unknown {
  try { return JSON.parse(text); }
  catch (error) { throw new Error(`${path} can't be read. Move it away first.`, { cause: error }); }
}

async function readBackup(source: string): Promise<Backup> {
  const path = await realpath(source).catch((error: unknown) => { throw new Error(`${source} can't be opened.`, { cause: error }); });
  if (!(await lstat(path)).isDirectory()) throw new Error(`${path} is not a folder.`);
  const names = await readdir(path, { withFileTypes: true });
  if (!names.some(entry => entry.name === "_global" && entry.isDirectory())) throw new Error(`${path} is not a corpus: it has no _global folder.`);
  const tree = await readCorpusTree(path);
  if (tree.files.has(SNAPSHOT_MARKER_FILENAME)) throw new Error(`${path} is a member's read-only copy, not a backup of the corpus.`);
  if ((await corpusDocuments(path, tree)).length === 0) throw new Error(`${path} holds no documents.`);
  return { path, tree };
}

/** The corpus folder's files when it already has every one from the backup, undefined when it is absent or empty; anything else refuses. */
async function holdsBackup(root: string, backup: Backup): Promise<CorpusTree | undefined> {
  const metadata = await identityIfPresent(root);
  if (metadata === undefined) { refuseNested(root, backup); return undefined; }
  if (process.getuid !== undefined && metadata.uid !== BigInt(process.getuid())) throw new Error(`${root} belongs to another account.`);
  const source = await corpusDirectoryIdentity(backup.path);
  if (source.dev === metadata.dev && source.ino === metadata.ino) return backup.tree;
  refuseNested(root, backup);
  const tree = await readCorpusTree(root);
  if (tree.files.has(SNAPSHOT_MARKER_FILENAME)) throw new Error(`${root} is a member's read-only copy. Move it away first.`);
  const [document] = await corpusDocuments(root, tree);
  if (document === undefined) return undefined;
  const missing = [...backup.tree.files.keys()].some(path => !tree.files.has(path));
  if (missing || firstDifference(await digestCorpusTree(backup.path, backup.tree), await digestCorpusTree(root, tree)) !== undefined) {
    throw new Error(`${root} already holds documents, such as ${document}. Nothing was changed.`);
  }
  return tree;
}

function refuseNested(root: string, backup: Backup): void {
  if (isInside(backup.path, root) || isInside(root, backup.path)) throw new Error(`${backup.path} and ${root} lie inside each other. Move the backup somewhere else first.`);
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

async function identityIfPresent(path: string) {
  try { return await corpusDirectoryIdentity(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

async function clearEarlierTry(parent: string, backup: Backup, context: CorpusInitContext): Promise<void> {
  for (const name of await readdir(parent)) {
    const path = join(parent, name);
    // A person can name a leftover copy as the backup.
    if (isInside(path, backup.path)) continue;
    if (name.startsWith(COPY_PREFIX)) await removeLeftover(path, found => missingFrom(backup, found), context);
    else if (name.startsWith(EMPTY_PREFIX)) await removeLeftover(path, documentIn, context);
  }
}

/** Removes the folder unless `keep` gives a reason not to. What stays gets a line and never stops the restore. */
async function removeLeftover(path: string, keep: (path: string) => Promise<string | undefined>, context: CorpusInitContext): Promise<void> {
  try {
    const reason = await keep(path);
    if (reason === undefined) await rm(path, { recursive: true, force: true });
    else context.print(`Left ${path}: ${reason}`);
  } catch (error) { context.print(`Left ${path}: ${describe(error)}`); }
}

/** A broken copy can end inside a file, so a shorter one counts as this backup's. */
async function missingFrom(backup: Backup, path: string): Promise<string | undefined> {
  const found = [...(await readCorpusTree(path)).files].find(([name, { size }]) => size > (backup.tree.files.get(name)?.size ?? -1));
  return found && `it holds files that aren't in this backup, such as ${found[0]}.`;
}

async function documentIn(path: string): Promise<string | undefined> {
  const [document] = await corpusDocuments(path, await readCorpusTree(path));
  return document && `it holds documents, such as ${document}.`;
}

async function copyChecked(backup: Backup, copy: string): Promise<void> {
  const read = await copyCorpusTree(backup.path, copy, backup.tree);
  const written = await readCorpusTree(copy);
  // A name this disk can't hold can land under another name without an error, so the copy is listed and read back.
  const wrong = firstDifference(read, await digestCorpusTree(copy, written));
  if (wrong !== undefined) throw new Error(`${wrong} didn't arrive whole in the copy. Nothing was changed.`);
  if (written.files.size !== read.size) throw new Error(`The copy holds ${written.files.size} files instead of ${read.size}. Nothing was changed.`);
  const changed = firstChange(backup.tree, await readCorpusTree(backup.path));
  if (changed !== undefined) throw new Error(`${changed} changed in ${backup.path} during the copy. Nothing was changed.`);
}

async function underWriteLock(context: CorpusInitContext, run: () => Promise<void>): Promise<void> {
  await recordMissingWriteLock(context);
  await new NodeCorpusWriteLock({ env: context.environment }).initialize(run);
}

/** Returns where the empty corpus that was there went. */
async function swapIn(copy: string, root: string, context: CorpusInitContext): Promise<string | undefined> {
  const move = async (source: string, destination: string): Promise<void> => {
    try { await (context.move ?? ((from, to) => exclusiveCorpusMove(from, to, context.platform)))(source, destination); }
    catch (error) {
      if (!OPEN_ON_WINDOWS.test(describe(error))) throw error;
      throw new Error(`Something has ${source} open. Close your agents and run it again.`, { cause: error });
    }
  };
  if (await identityIfPresent(root) === undefined) { await move(copy, root); return undefined; }
  const [document] = await corpusDocuments(root, await readCorpusTree(root));
  if (document !== undefined) throw new Error(`${root} already holds documents, such as ${document}. Nothing was changed.`);
  const empty = join(dirname(root), `${EMPTY_PREFIX}${randomBytes(6).toString("hex")}`);
  await move(root, empty);
  try { await move(copy, root); }
  catch (error) {
    const stuck = await move(empty, root).then(() => undefined, describe);
    if (stuck === undefined) throw error;
    throw new Error(`${describe(error)} The old corpus folder is now ${empty} (${stuck})`, { cause: error });
  }
  return empty;
}

/** The record comes last: it is what makes the folder this machine's corpus. */
async function recordCorpus({ root, recordPath, publisherConfigPath, nodeId }: CorpusPlaces, context: CorpusInitContext): Promise<void> {
  await (context.directoryProtection ?? nativeDirectoryProtection).protect(root);
  await nameThisHost(publisherConfigPath, context);
  const { dev, ino } = await corpusDirectoryIdentity(root);
  await writeCorpusPending(recordPath, {
    version: 3, writeLockInitialized: true, completed: true, phase: "complete", nodeId, root,
    temporary: join(dirname(root), `${COPY_PREFIX}${randomBytes(6).toString("hex")}`), device: String(dev), inode: String(ino), template: createBootstrapTemplate(),
  }, await readOptionalText(recordPath) !== undefined, context.writeOperations);
}

/** Without a corpus config there is nothing to change: the host install writes one with this machine's name. */
async function nameThisHost(path: string, context: CorpusInitContext): Promise<void> {
  const text = await readOptionalText(path);
  if (text === undefined) return;
  const config = JSON.parse(text) as { canonical: { host: string } };
  const host = await shortHostnameAsync(context.platform);
  if (config.canonical.host === host) return;
  await writeConfigFileAtomically(path, `${JSON.stringify({ ...config, canonical: { ...config.canonical, host } }, null, 2)}\n`, { replaceExisting: true }, context.writeOperations);
}

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error);
