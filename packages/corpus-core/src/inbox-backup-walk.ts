/*
 * CAI-2075: the backup job's listing of `_inbox`. Unlike the publisher's walk it classifies every
 * entry before filtering, so nothing is skipped silently: a staged entry is copied, a writer's
 * temporary file is left out quietly, any other regular file or dot directory is left out and named,
 * and a symlink or any other type is reported so the run can fail by name. A directory that vanishes
 * mid-walk is reported as such, never as an empty directory.
 */
import type {BigIntStats, Dirent} from "node:fs";
import {lstat, readdir} from "node:fs/promises";
import {join} from "node:path";
import {isStagedEntryFileName, isWalkedDirectoryName, isWriterTemporaryFileName} from "./inbox-entry-names.ts";

export type InboxBackupEntry = Readonly<{
	/** Relative to the inbox, `/`-separated on every platform. */
	relativePath: string;
	absolutePath: string;
	/** Exact below 2^53 bytes; converted from the bigint `lstat`. */
	size: number;
	mtimeNs: bigint;
	/** The file ID and volume as bigints: a Windows file ID above 2^53 is not exact as a number. */
	inode: bigint;
	device: bigint;
}>;

export type InboxBackupListing =
	| Readonly<{kind: "missing"}>
	| Readonly<{kind: "vanished"; relativePath: string}>
	| Readonly<{kind: "unreadable"; relativePath: string; message: string}>
	| Readonly<{
			kind: "listed";
			entries: readonly InboxBackupEntry[];
			/** Symlinks and anything that is neither a regular file nor a directory. */
			notRegular: readonly string[];
			/** Regular files and dot directories outside the publisher's entry set; dot directories end `/`. */
			excluded: readonly string[];
	  }>;

type Collected = {entries: InboxBackupEntry[]; notRegular: string[]; excluded: string[]};
type Interruption = Exclude<InboxBackupListing, {kind: "listed"}>;
export type ReadDirectory = (path: string) => Promise<Dirent[]>;

const readDirectoryEntries: ReadDirectory = (path) => readdir(path, {withFileTypes: true});

export async function listInboxForBackup(inboxPath: string, readDirectory: ReadDirectory = readDirectoryEntries): Promise<InboxBackupListing> {
	const collected: Collected = {entries: [], notRegular: [], excluded: []};
	const interruption = await walkDirectory(inboxPath, "", collected, readDirectory);
	return interruption ?? {kind: "listed", ...collected};
}

type Walk = Readonly<{root: string; collected: Collected; readDirectory: ReadDirectory}>;

async function walkDirectory(
	root: string,
	relativeDirectory: string,
	collected: Collected,
	readDirectory: ReadDirectory,
): Promise<Interruption | undefined> {
	const absoluteDirectory = relativeDirectory === "" ? root : join(root, ...relativeDirectory.split("/"));
	let names;
	try {
		names = await readDirectory(absoluteDirectory);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return relativeDirectory === "" ? {kind: "missing"} : {kind: "vanished", relativePath: relativeDirectory};
		return {kind: "unreadable", relativePath: relativeDirectory, message: describe(error)};
	}
	const walk: Walk = {root, collected, readDirectory};
	for (const entry of names.sort((first, second) => (first.name < second.name ? -1 : first.name > second.name ? 1 : 0))) {
		const relativePath = relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
		const absolutePath = join(absoluteDirectory, entry.name);
		let interruption: Interruption | undefined;
		if (entry.isSymbolicLink()) collected.notRegular.push(relativePath);
		else if (entry.isDirectory()) interruption = await visitDirectory(walk, entry.name, relativePath, absolutePath);
		else if (entry.isFile()) interruption = await visitFile(walk, entry.name, relativePath, absolutePath);
		else collected.notRegular.push(relativePath);
		if (interruption !== undefined) return interruption;
	}
	return undefined;
}

async function visitDirectory(walk: Walk, name: string, relativePath: string, absolutePath: string): Promise<Interruption | undefined> {
	if (!isWalkedDirectoryName(name)) {
		walk.collected.excluded.push(`${relativePath}/`);
		return undefined;
	}
	const checked = await lstatOrInterruption(absolutePath, relativePath);
	if ("kind" in checked) return checked;
	if (!checked.isDirectory()) {
		walk.collected.notRegular.push(relativePath);
		return undefined;
	}
	return walkDirectory(walk.root, relativePath, walk.collected, walk.readDirectory);
}

async function visitFile(walk: Walk, name: string, relativePath: string, absolutePath: string): Promise<Interruption | undefined> {
	if (isWriterTemporaryFileName(name)) return undefined;
	if (!isStagedEntryFileName(name)) {
		walk.collected.excluded.push(relativePath);
		return undefined;
	}
	const stats = await lstatOrInterruption(absolutePath, relativePath);
	if ("kind" in stats) return stats;
	if (!stats.isFile()) {
		walk.collected.notRegular.push(relativePath);
		return undefined;
	}
	walk.collected.entries.push({
		relativePath,
		absolutePath,
		size: Number(stats.size),
		mtimeNs: stats.mtimeNs,
		inode: stats.ino,
		device: stats.dev,
	});
	return undefined;
}

async function lstatOrInterruption(absolutePath: string, relativePath: string): Promise<BigIntStats | Interruption> {
	try {
		return await lstat(absolutePath, {bigint: true});
	} catch (error) {
		if (errorCode(error) === "ENOENT") return {kind: "vanished", relativePath};
		return {kind: "unreadable", relativePath, message: describe(error)};
	}
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
