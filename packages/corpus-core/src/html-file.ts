import {constants} from "node:fs";
import type {BigIntStats} from "node:fs";
import {lstat, open, readdir, realpath} from "node:fs/promises";
import {join} from "node:path";
import {ReadError} from "./errors.ts";
import {htmlTooLarge, MAX_HTML_BYTES, parseHtmlDocument} from "./html-document.ts";

export type HtmlRootIdentity = Readonly<Pick<BigIntStats, "dev" | "ino">>;
type DirectorySnapshot = Readonly<{path: string; info: BigIntStats}>;
type HtmlReadOptions = {exactCase?: boolean; identity?: HtmlRootIdentity | undefined};

function sameIdentity(expected: HtmlRootIdentity, observed: HtmlRootIdentity): boolean {
	return expected.dev === observed.dev && expected.ino === observed.ino;
}

async function inspectPath(root: string, relativePath: string, {identity, exactCase = true}: HtmlReadOptions) {
	let path = identity === undefined ? await realpath(root) : root;
	const rootInfo = await lstat(path, {bigint: true});
	if (!rootInfo.isDirectory() || (identity !== undefined && !sameIdentity(identity, rootInfo))) {
		throw new ReadError("ESCAPES_ROOT", "HTML corpus root changed");
	}
	const directories: DirectorySnapshot[] = [{path, info: rootInfo}];
	const segments = relativePath.split("/");
	for (const segment of segments.slice(0, -1)) {
		if (exactCase && !(await readdir(path)).includes(segment)) throw new ReadError("NOT_FOUND", "HTML path not found");
		path = join(path, segment);
		const info = await lstat(path, {bigint: true});
		if (info.isSymbolicLink()) throw new ReadError("SYMLINK_IN_PATH", "HTML path contains a symlink");
		if (!info.isDirectory()) throw new ReadError("NOT_FOUND", "HTML path not found");
		directories.push({path, info});
	}
	const name = segments.at(-1)!;
	if (exactCase && !(await readdir(path)).includes(name)) throw new ReadError("NOT_FOUND", "HTML path not found");
	path = join(path, name);
	const info = await lstat(path, {bigint: true});
	if (info.isSymbolicLink() || await realpath(path) !== path) {
		throw new ReadError("SYMLINK_IN_PATH", "HTML path contains a symlink");
	}
	if (!info.isFile()) throw new ReadError("NOT_FOUND", "HTML path is not a file");
	if (info.size > MAX_HTML_BYTES) throw htmlTooLarge();
	return {path, info, directories};
}

async function verifyDirectories(directories: readonly DirectorySnapshot[]): Promise<void> {
	for (const directory of directories) {
		const info = await lstat(directory.path, {bigint: true});
		// Node opens by path, so recheck each directory before returning bytes read through it.
		if (!info.isDirectory() || !sameIdentity(directory.info, info)
			|| info.ctimeNs !== directory.info.ctimeNs || info.mtimeNs !== directory.info.mtimeNs) {
			throw new ReadError("IO_ERROR", "HTML directory changed while reading");
		}
	}
}

export async function readHtmlFile(root: string, relativePath: string, options: HtmlReadOptions = {}) {
	try {
		const {path, info, directories} = await inspectPath(root, relativePath, options);
		const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const opened = await handle.stat({bigint: true});
			if (!opened.isFile() || !sameIdentity(info, opened) || await realpath(path) !== path) {
				throw new ReadError("SYMLINK_IN_PATH", "HTML path changed while opening");
			}
			const stream = handle.createReadStream({end: MAX_HTML_BYTES, autoClose: false});
			const chunks: Buffer[] = [];
			for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(chunk);
			const after = await handle.stat({bigint: true});
			if (after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || after.size !== opened.size) {
				throw new ReadError("IO_ERROR", "HTML changed while reading");
			}
			await verifyDirectories(directories);
			return {...parseHtmlDocument(Buffer.concat(chunks), relativePath), mtimeMs: Number(opened.mtimeNs) / 1_000_000};
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof ReadError) throw error;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ReadError("NOT_FOUND", "HTML path not found");
		throw new ReadError("IO_ERROR", "Could not read HTML");
	}
}
