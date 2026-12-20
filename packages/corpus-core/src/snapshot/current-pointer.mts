/*
 * `<corpus-home>/current`: the one name that says which snapshot is live.
 *
 * POSIX keeps the symlink the sidecar contract names, replaced by
 * rename(current.tmp, current), which is atomic. Windows cannot do that:
 * rename refuses to replace an existing directory or junction, and Node
 * exposes no way to retarget a junction in place, so the only honest
 * replacement is delete-then-create, which leaves `current` absent for an
 * interval. A reader that mkdir's in that interval turns the pointer into a
 * real directory and every subsequent read silently serves an empty tree.
 *
 * So on Windows the pointer is a FILE, `current.json`, replaced by an atomic
 * file rename and never deleted. Both platforms refuse loudly when `current` is
 * a real directory, which is the mkdir hole named as an error rather than
 * papered over.
 */
import {lstat, mkdir, readFile, readlink, rename, rm, symlink, writeFile} from "node:fs/promises";
import {dirname, resolve} from "node:path";

import {corpusPaths} from "./config.mts";

export type CurrentPointerFailure =
	| "CURRENT_MISSING" // no pointer at all; nothing has been installed yet
	| "CURRENT_IS_DIRECTORY" // a real directory took the pointer's name
	| "CURRENT_UNREADABLE" // present but not a pointer this resolver understands
	| "CURRENT_TARGET_MISSING"; // the pointer names a snapshot that is not on disk

export class CurrentPointerError extends Error {
	readonly code: CurrentPointerFailure;
	constructor(code: CurrentPointerFailure, message: string) {
		super(message);
		this.name = "CurrentPointerError";
		this.code = code;
	}
}

export interface ResolvedCurrent {
	/** Absolute path of the live snapshot directory. */
	path: string;
	/** Present only on the Windows pointer file, which records it. */
	commit?: string;
}

/** Windows is the only platform on a pointer file; everything else symlinks. */
export function usesPointerFile(platform: NodeJS.Platform): boolean {
	return platform === "win32";
}

async function isDirectory(target: string): Promise<boolean> {
	try {
		return (await lstat(target)).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Point `current` at `snapshotDir`. Never deletes the pointer on either
 * platform, so no interval exists in which the name is free for a mkdir.
 */
export async function publishCurrent(
	corpusHome: string,
	snapshotDir: string,
	commit: string,
	platform: NodeJS.Platform = process.platform,
): Promise<void> {
	const paths = corpusPaths(corpusHome);
	const target = resolve(snapshotDir);
	await mkdir(dirname(paths.current), {recursive: true});

	if (usesPointerFile(platform)) {
		const document = `${JSON.stringify({snapshot: target, commit}, null, 2)}\n`;
		await writeFile(paths.currentPointerTemp, document, "utf8");
		await rename(paths.currentPointerTemp, paths.currentPointer);
		return;
	}

	if (await isDirectory(paths.current)) {
		throw new CurrentPointerError(
			"CURRENT_IS_DIRECTORY",
			`${paths.current} is a real directory; refusing to replace it with a symlink`,
		);
	}
	await rm(paths.currentTemp, {force: true, recursive: true});
	await symlink(target, paths.currentTemp, "dir");
	await rename(paths.currentTemp, paths.current);
}

/** The shared resolution both readers implement; refuses rather than guessing. */
export async function resolveCurrent(
	corpusHome: string,
	platform: NodeJS.Platform = process.platform,
): Promise<ResolvedCurrent> {
	const paths = corpusPaths(corpusHome);
	const pointerPath = usesPointerFile(platform) ? paths.currentPointer : paths.current;

	let entry;
	try {
		entry = await lstat(pointerPath);
	} catch {
		throw new CurrentPointerError("CURRENT_MISSING", `${pointerPath} does not exist`);
	}
	if (entry.isDirectory()) {
		throw new CurrentPointerError("CURRENT_IS_DIRECTORY", `${pointerPath} is a real directory, not a pointer`);
	}

	const resolved = usesPointerFile(platform)
		? await readPointerFile(pointerPath)
		: await readSymlinkPointer(pointerPath, entry.isSymbolicLink());

	if (!(await isDirectory(resolved.path))) {
		throw new CurrentPointerError("CURRENT_TARGET_MISSING", `${pointerPath} names ${resolved.path}, which is not a directory`);
	}
	return resolved;
}

async function readSymlinkPointer(pointerPath: string, isLink: boolean): Promise<ResolvedCurrent> {
	if (!isLink) {
		throw new CurrentPointerError("CURRENT_UNREADABLE", `${pointerPath} is not a symlink`);
	}
	return {path: resolve(dirname(pointerPath), await readlink(pointerPath))};
}

async function readPointerFile(pointerPath: string): Promise<ResolvedCurrent> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(pointerPath, "utf8"));
	} catch {
		throw new CurrentPointerError("CURRENT_UNREADABLE", `${pointerPath} is not readable JSON`);
	}
	if (typeof parsed !== "object" || parsed === null) {
		throw new CurrentPointerError("CURRENT_UNREADABLE", `${pointerPath} is not a pointer object`);
	}
	const candidate = parsed as Record<string, unknown>;
	const snapshot = candidate.snapshot;
	const commit = candidate.commit;
	if (typeof snapshot !== "string" || snapshot.length === 0) {
		throw new CurrentPointerError("CURRENT_UNREADABLE", `${pointerPath} carries no snapshot path`);
	}
	if (typeof commit !== "string" || commit.length === 0) {
		throw new CurrentPointerError("CURRENT_UNREADABLE", `${pointerPath} carries no commit`);
	}
	return {path: resolve(snapshot), commit};
}
