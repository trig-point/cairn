import {createHash} from "node:crypto";
import {lstat, readFile} from "node:fs/promises";
import {join, sep} from "node:path";
import {retryWindowsFileReplace} from "@cairn/contract/config-writer";
import {assertDestinationAuthorized, assertWriteAuthorized} from "./corpus-write-guard.ts";
import {WriteError} from "./errors.ts";
import {withDocumentWriteLock} from "./publish-policy.ts";

export interface StagedLocation {
	root: string;
	relativePath: string;
	path: string;
}

export async function bindStagedLocation(root: string, relativePath: string): Promise<StagedLocation> {
	const inbox = join(root, "_inbox");
	const realInbox = await assertDestinationAuthorized(inbox);
	const requested = join(inbox, ...relativePath.split("/"));
	const path = await assertDestinationAuthorized(requested);
	if (!path.startsWith(realInbox + sep)) {
		throw new WriteError("ESCAPES_INBOX", `${requested} resolves to ${path}, outside ${realInbox}`);
	}
	return {root, relativePath, path};
}

export function rawDigest(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function stagedWriteConflict(changed: "staged" | "live" = "staged"): WriteError {
	return new WriteError("STAGED_DOC_CONFLICT", `The ${changed} document changed. Refresh and retry.`);
}

export async function assertFileVersion(path: string, expected: string | null, changed?: "live"): Promise<void> {
	try {
		const info = await lstat(path);
		if (expected !== null && info.isFile() && rawDigest(await readFile(path)) === expected) return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (expected === null) return;
	}
	throw stagedWriteConflict(changed);
}

export async function withCheckedStagedWrite<TResult>(
	location: StagedLocation,
	expectedStaged: string | null,
	write: (location: StagedLocation) => Promise<TResult>,
	onReleaseFailure: (error: unknown) => void,
	expectedLive?: string,
): Promise<TResult> {
	return withDocumentWriteLock(location.relativePath, async () => {
		const current = await bindStagedLocation(await assertWriteAuthorized(location.root), location.relativePath);
		if (current.root !== location.root || current.path !== location.path) throw stagedWriteConflict();
		await retryWindowsFileReplace(() => assertFileVersion(current.path, expectedStaged));
		if (expectedLive !== undefined) {
			const livePath = await assertDestinationAuthorized(join(current.root, ...current.relativePath.split("/")));
			await retryWindowsFileReplace(() => assertFileVersion(livePath, expectedLive, "live"));
		}
		return write(current);
	}, onReleaseFailure);
}
