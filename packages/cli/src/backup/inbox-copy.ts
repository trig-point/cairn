import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { listInboxForBackup, type InboxBackupEntry } from "@cairn/corpus-core/backup-inputs";
import { scanBytesForSecrets } from "./secret-readings.ts";

type CopiedEntry = Readonly<{ relativePath: string; stagedPath: string }>;

export type InboxCopyResult = Readonly<{
  misses: readonly string[];
  copied: readonly CopiedEntry[];
  excluded: readonly string[];
}>;

type Attempt = InboxCopyResult | "changed";

type RootIdentity = Readonly<{ device: bigint; inode: bigint }>;

/** How entries are opened; production takes `NODE_INBOX_ACCESS`, and tests stand in a platform or an open. */
export type InboxAccess = Readonly<{
  platform: NodeJS.Platform;
  /** `fs.constants.O_NOFOLLOW`, which Node leaves undefined on Windows. */
  noFollowFlag: number | undefined;
  open: (path: string, flags: number) => Promise<FileHandle>;
}>;

export const NODE_INBOX_ACCESS: InboxAccess = {
  platform: process.platform,
  noFollowFlag: constants.O_NOFOLLOW,
  open: (path, flags) => open(path, flags),
};

/*
 * Threat model (the stage code's): Node has no openat, so ancestors cannot be pinned. The checks
 * below stop an accidental link or a moved file from exporting something outside the inbox; they do
 * not claim to stop a process running as this user, which can already read everything the job can.
 *
 * Windows has no O_NOFOLLOW, so an entry opens with a plain read there. A link present at the listing
 * is refused by the listing, which types every reparse point as a link; a link swapped in afterwards
 * to a different file opens to a different file ID, which the bigint compare reads as a change; a
 * link to the same file moved elsewhere keeps the ID and is refused by the second listing.
 */
export async function copyInbox(
  inboxPath: string,
  stagingDirectory: string,
  betweenListings: () => Promise<void> = () => Promise.resolve(),
  access: InboxAccess = NODE_INBOX_ACCESS,
): Promise<InboxCopyResult> {
  const root = await checkInboxRoot(inboxPath);
  if (root === "changed") return { misses: ["inbox-changing"], copied: [], excluded: [] };
  if ("miss" in root) return { misses: [root.miss], copied: [], excluded: [] };
  const first = await copyOnce(inboxPath, root, stagingDirectory, betweenListings, access);
  if (first !== "changed") return first;
  // The redo starts from an empty staging directory, so nothing from the first pass survives.
  await rm(stagingDirectory, { recursive: true, force: true });
  const second = await copyOnce(inboxPath, root, stagingDirectory, betweenListings, access);
  return second === "changed" ? { misses: ["inbox-changing"], copied: [], excluded: [] } : second;
}

/** The open flags for an entry, or undefined where only an open that follows links is possible. */
function entryOpenFlags(access: Pick<InboxAccess, "platform" | "noFollowFlag">): number | undefined {
  if (access.platform === "win32") return constants.O_RDONLY;
  return access.noFollowFlag === undefined ? undefined : constants.O_RDONLY | access.noFollowFlag;
}

/** Compared as bigints: two Windows file IDs above 2^53 that differ can read equal as numbers. */
export function sameFileIdentity(listed: Pick<InboxBackupEntry, "inode" | "device">, opened: Pick<BigIntStats, "ino" | "dev">): boolean {
  return opened.ino === listed.inode && opened.dev === listed.device;
}

/**
 * The root must be a real directory at exactly the job's path. Once pinned, a different device or
 * inode means the directory was replaced, which is a change; a symlink or a non-directory is a miss.
 */
async function checkInboxRoot(inboxPath: string, pinned?: RootIdentity): Promise<RootIdentity | Readonly<{ miss: string }> | "changed"> {
  try {
    const stats = await lstat(inboxPath, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) return { miss: "inbox-entry-not-regular ." };
    if ((await realpath(inboxPath)) !== inboxPath) return { miss: "inbox-entry-not-regular ." };
    if (pinned !== undefined && (stats.dev !== pinned.device || stats.ino !== pinned.inode)) return "changed";
    return { device: stats.dev, inode: stats.ino };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return pinned === undefined ? { miss: "inbox-missing" } : "changed";
    return { miss: `inbox-unreadable . ${firstLineOf(error)}` };
  }
}

/** Undefined while the root is still the pinned directory; otherwise how this attempt ends. */
async function rootStillPinned(inboxPath: string, pinned: RootIdentity): Promise<Attempt | undefined> {
  const check = await checkInboxRoot(inboxPath, pinned);
  if (check === "changed") return "changed";
  return "miss" in check ? { misses: [check.miss], copied: [], excluded: [] } : undefined;
}

async function copyOnce(
  inboxPath: string,
  pinned: RootIdentity,
  stagingDirectory: string,
  betweenListings: () => Promise<void>,
  access: InboxAccess,
): Promise<Attempt> {
  const before = await rootStillPinned(inboxPath, pinned);
  if (before !== undefined) return before;
  const listing = await listInboxForBackup(inboxPath);
  const afterListing = await rootStillPinned(inboxPath, pinned);
  if (afterListing !== undefined) return afterListing;
  if (listing.kind === "missing") return { misses: ["inbox-missing"], copied: [], excluded: [] };
  if (listing.kind === "vanished") return "changed";
  if (listing.kind === "unreadable") {
    return { misses: [`inbox-unreadable ${listing.relativePath || "."} ${listing.message}`], copied: [], excluded: [] };
  }
  const misses = listing.notRegular.map((path) => `inbox-entry-not-regular ${path}`);
  const copied: CopiedEntry[] = [];
  await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });
  for (const entry of listing.entries) {
    const result = await copyEntry(inboxPath, stagingDirectory, entry, access);
    if ("changed" in result) return "changed";
    misses.push(...result.misses);
    copied.push(...result.copied);
  }
  await betweenListings();
  const again = await listInboxForBackup(inboxPath);
  const afterAgain = await rootStillPinned(inboxPath, pinned);
  if (afterAgain !== undefined) return afterAgain;
  if (again.kind !== "listed" || !sameEntries(listing.entries, again.entries)) return "changed";
  return { misses, copied, excluded: listing.excluded };
}

type EntryResult = typeof CHANGED | Readonly<{ misses: string[]; copied: CopiedEntry[] }>;

const CHANGED = { changed: true } as const;

function missed(miss: string): EntryResult {
  return { misses: [miss], copied: [] };
}

async function copyEntry(inboxPath: string, stagingDirectory: string, entry: InboxBackupEntry, access: InboxAccess): Promise<EntryResult> {
  const segments = entry.relativePath.split("/");
  const stagedPath = join(stagingDirectory, ...segments);
  const escapesStaging = relative(stagingDirectory, stagedPath).split(sep)[0] === "..";
  if (isAbsolute(entry.relativePath) || segments.some((segment) => segment === "" || segment === "." || segment === "..") || escapesStaging) {
    return missed(`inbox-path-escaped ${entry.relativePath}`);
  }
  for (let depth = 1; depth < segments.length; depth += 1) {
    const ancestor = segments.slice(0, depth).join("/");
    try {
      const stats = await lstat(join(inboxPath, ...segments.slice(0, depth)));
      if (stats.isSymbolicLink() || !stats.isDirectory()) return missed(`inbox-entry-not-regular ${ancestor}`);
    } catch (error) {
      return errorCode(error) === "ENOENT" ? CHANGED : missed(`inbox-unreadable ${ancestor} ${firstLineOf(error)}`);
    }
  }
  const flags = entryOpenFlags(access);
  // Never an open that follows a link where the platform promised not to.
  if (flags === undefined) return missed(`inbox-unreadable ${entry.relativePath} no-follow flag unavailable`);
  let bytes: Buffer;
  try {
    const handle = await access.open(entry.absolutePath, flags);
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) return missed(`inbox-entry-not-regular ${entry.relativePath}`);
      if (!sameFileIdentity(entry, stats)) return CHANGED;
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === "ELOOP") return missed(`inbox-entry-not-regular ${entry.relativePath}`);
    if (code === "ENOENT") return CHANGED;
    return missed(`inbox-unreadable ${entry.relativePath} ${firstLineOf(error)}`);
  }
  const secrets = scanBytesForSecrets(bytes).map(
    (match) => `inbox-secret ${entry.relativePath} ${match.kind} line ${String(match.line)}`,
  );
  if (secrets.length > 0) return { misses: secrets, copied: [] };
  try {
    await mkdir(dirname(stagedPath), { recursive: true, mode: 0o700 });
    await writeFile(stagedPath, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    return missed(`staging-failed ${entry.relativePath} ${firstLineOf(error)}`);
  }
  return { misses: [], copied: [{ relativePath: entry.relativePath, stagedPath }] };
}

function sameEntries(first: readonly InboxBackupEntry[], second: readonly InboxBackupEntry[]): boolean {
  if (first.length !== second.length) return false;
  return first.every((entry, index) => {
    const other = second[index];
    return (
      other !== undefined &&
      other.relativePath === entry.relativePath &&
      other.size === entry.size &&
      other.mtimeNs === entry.mtimeNs &&
      other.inode === entry.inode &&
      other.device === entry.device
    );
  });
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function firstLineOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim().split("\n")[0] ?? "";
}
