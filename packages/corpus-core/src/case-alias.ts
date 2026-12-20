/*
 * CAI-2554: on a case-insensitive filesystem a path spelled with different letter case opens an
 * existing file, but the doc-kind rules read the requested spelling. aidb_update looks up the real
 * spelling first so it never picks a pipeline from a name that is not the file's.
 */
import {readdir} from "node:fs/promises";
import {join} from "node:path";
import {WriteError} from "./errors.ts";

type ListDirectory = (directory: string) => Promise<string[]>;

async function listOrNull(directory: string, listDirectory: ListDirectory): Promise<string[] | null> {
	try {
		return await listDirectory(directory);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A missing segment means no file is there under any spelling; the caller reports NOT_FOUND.
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw new WriteError("IO_ERROR", `listing a folder failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** The real root-relative path when `cleanRel` matches an existing entry only by ignoring letter
 *  case, or null when it matches exactly or matches nothing. An exact entry always wins. */
export async function findCaseAlias(
	root: string,
	cleanRel: string,
	listDirectory: ListDirectory = (directory) => readdir(directory),
): Promise<string | null> {
	let directory = root;
	let differs = false;
	const realSegments: string[] = [];
	for (const segment of cleanRel.split("/")) {
		const entries = await listOrNull(directory, listDirectory);
		if (entries === null) return null;
		const lowered = segment.toLowerCase();
		const real = entries.includes(segment) ? segment : entries.find((entry) => entry.toLowerCase() === lowered);
		if (real === undefined) return null;
		differs ||= real !== segment;
		realSegments.push(real);
		directory = join(directory, real);
	}
	return differs ? realSegments.join("/") : null;
}
