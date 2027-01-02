/*
 * @cairn/mcp: the hardened atomic stage-into-`_inbox/` IO, shared by the
 * create path (write.ts / aidb_write) and the update path (update.ts /
 * aidb_update). Single-sourced on purpose: both writers MUST go through the
 * same create-only, symlink-rejecting, TOCTOU-detecting publish (C27 design
 * §8.2 #1): there is one copy of that logic, not two that can drift.
 *
 * TOCTOU honesty (carried from the original write.ts): Node exposes no
 * `openat`, so the ancestor chain can't be fully pinned. We (a) reject symlinks
 * in the existing chain, (b) re-`lstat` the parent inode/device around the
 * create to DETECT a concurrent swap, and (c) `realpath` the published file and
 * unlink-and-fail if it escaped `_inbox`. Proportionate for a LOCAL single-user
 * stdio server whose real adversary is injected content, not a racing process.
 */
import {createHash, randomBytes} from "node:crypto";
import {constants, type BigIntStats} from "node:fs";
import {lstat, link, mkdir, realpath, open, rename, unlink} from "node:fs/promises";
import {dirname, join, resolve, sep} from "node:path";
import {createReplacingCommit} from "@cairn/contract/config-writer";
import {resolveAidbRoot} from "./aidb-root.ts";
import {assertDestinationAuthorized, assertWriteAuthorized} from "./corpus-write-guard.ts";
import {WriteError, type WriteErrorCode} from "./errors.ts";
import {assertPublisherAlive, classifyPublishedError, syncPublishedDirectories} from "./publisher-durability.ts";
import {assertFileVersion, stagedWriteConflict} from "./staged-write.ts";

export interface StageResult {
	/** Absolute path the file was created at, under `_inbox/`. */
	absolutePath: string;
	/** Path relative to the AIDB root (includes the `_inbox/` prefix). */
	stagedRelativePath: string;
	/** Eventual home once promoted (the `_inbox/`-stripped path). */
	promotesTo: string;
	bytesWritten: number;
	contentSha256: string;
}

/** Reject any symlink among the path components from `containmentRoot` down to
 *  the target's parent that already exist. Components that don't yet exist are
 *  fine (we create them). Catches a symlinked ancestor used to escape the tree.
 *  Root-parameterized on purpose: the `_inbox/` publisher (stageToInbox) and the
 *  CAI-276 direct-to-live publisher (stage-live.ts) share this ONE copy, passing
 *  their respective containment roots. */
export async function assertNoSymlinkAncestors(containmentRoot: string, targetAbs: string): Promise<void> {
	const relParts = targetAbs.slice(containmentRoot.length).split(sep).filter(Boolean);
	relParts.pop(); // drop the leaf: only ancestors are walked
	let current = containmentRoot;
	for (const part of relParts) {
		current = join(current, part);
		try {
			const st = await lstat(current);
			if (st.isSymbolicLink()) {
				throw new WriteError("SYMLINK_IN_PATH", `path component is a symlink: ${current}`);
			}
		} catch (e) {
			if (e instanceof WriteError) throw e;
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // rest doesn't exist yet
			throw new WriteError("IO_ERROR", `lstat failed: ${(e as Error).message}`);
		}
	}
}

function isInside(root: string, p: string): boolean {
	return p === root || p.startsWith(root + sep);
}

async function safeUnlink(p: string): Promise<void> {
	try {
		await unlink(p);
	} catch {
		/* best effort: already gone or never created */
	}
}

function wrapIo(e: unknown): WriteError {
	if (e instanceof WriteError) return e;
	return new WriteError("IO_ERROR", `write failed: ${(e as Error).message}`);
}

export type StageOptions = {
	/** Test seam for asserting publish ordering without replacing filesystem calls. */
	onEvent?: (event: PublishEvent) => void | Promise<void>;
} & (
	/** A digest checks a replacement. Hold the document write lock when passing one. */
	| {overwrite: true; expectedStagedSha256?: string}
	/** Null expects an absent target. */
	| {overwrite?: false; expectedStagedSha256?: null | undefined}
);

function throwWriteError(error: unknown): never {
	throw wrapIo(error);
}

export type PublishEvent = "write" | "file-sync" | "link" | "rename" | "directory-sync";

/**
 * Atomically stage already-stamped `content` at `_inbox/<cleanRel>`. `cleanRel`
 * must already be sanitized (no `..`, no `_inbox/` prefix). Create-only by
 * default: a file already at the staged path → `ALREADY_EXISTS`. Pass
 * `overwrite:true` to atomically replace an existing staged file in place.
 */
export async function stageToInbox(
	cleanRel: string,
	content: string,
	aidbRoot?: string,
	opts?: StageOptions,
): Promise<StageResult> {
	// Both authorization calls hand back the resolved real path and everything
	// below is built from those, so the path that was checked is the path that
	// is written. `_inbox` is where an alias takes effect, which is why it gets
	// its own check rather than inheriting the root's.
	const realRoot = await assertWriteAuthorized(aidbRoot ? resolve(aidbRoot) : resolveAidbRoot());
	const inboxRoot = await assertDestinationAuthorized(join(realRoot, "_inbox"));
	const createdDirectories: string[] = [];
	const createdInboxRoot = await mkdir(inboxRoot, {recursive: true});
	if (createdInboxRoot) createdDirectories.push(createdInboxRoot);

	const targetAbs = join(inboxRoot, ...cleanRel.split("/"));
	if (!isInside(inboxRoot, targetAbs)) {
		throw new WriteError("ESCAPES_INBOX", "resolved path escapes _inbox/");
	}

	await assertNoSymlinkAncestors(inboxRoot, targetAbs);

	const parent = dirname(targetAbs);
	const createdParent = await mkdir(parent, {recursive: true});
	if (createdParent) createdDirectories.push(createdParent);
	const parentReal = await realpath(parent);
	if (!isInside(inboxRoot, parentReal)) {
		throw new WriteError("ESCAPES_INBOX", "resolved parent escapes _inbox/");
	}
	const parentBefore = await lstat(parent, {bigint: true});

	const tempPath = join(parent, `.${randomBytes(8).toString("hex")}.tmp`);
	let bytesWritten: number;
	// True once link/rename has actually placed OUR file at targetAbs. Only then
	// is deleting targetAbs in cleanup safe: a pre-publish failure (notably the
	// create path's EEXIST, where targetAbs is a *previous* successful staging,
	// or any rename failure, which is atomic and leaves the original intact)
	// must NOT touch targetAbs: doing so would destroy someone else's doc.
	let published = false;
	try {
		const handle = await open(
			tempPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		);
		try {
			await handle.writeFile(content, "utf8");
			await opts?.onEvent?.("write");
			await handle.sync();
			await opts?.onEvent?.("file-sync");
		} finally {
			await handle.close();
		}
		bytesWritten = Buffer.byteLength(content, "utf8");

		const checkParent = async () => {
			const parentAfter: BigIntStats = await lstat(parent, {bigint: true});
			if (parentAfter.ino !== parentBefore.ino || parentAfter.dev !== parentBefore.dev) {
				throw new WriteError("ESCAPES_INBOX", "parent directory changed during write (possible swap)");
			}
		};

		if (opts?.overwrite) {
			const replace = createReplacingCommit({
				renameFile: async (source, target) => {
					// Let the retry helper see sharing refusals from the digest read and rename.
					await checkParent().catch(throwWriteError);
					if (opts.expectedStagedSha256 !== undefined) await assertFileVersion(target, opts.expectedStagedSha256);
					await assertPublisherAlive().catch(throwWriteError);
					await rename(source, target);
				},
			});
			await replace(tempPath, targetAbs);
			published = true;
			await opts?.onEvent?.("rename");
		} else {
			await checkParent();
			try {
				await assertPublisherAlive();
				await link(tempPath, targetAbs);
				published = true;
				await opts?.onEvent?.("link");
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
				throw opts?.expectedStagedSha256 === null
					? stagedWriteConflict()
					: new WriteError("ALREADY_EXISTS", `target already exists: ${targetAbs}`);
			}
		}
		await syncPublishedDirectories(targetAbs, inboxRoot, createdDirectories);
		await opts?.onEvent?.("directory-sync");

		// targetAbs now holds our file: from here a containment failure cleans it
		// up unconditionally (it's ours, not a pre-existing doc).
		const publishedReal = await realpath(targetAbs);
		if (!isInside(inboxRoot, publishedReal)) {
			await safeUnlink(targetAbs);
			published = false;
			throw new WriteError("ESCAPES_INBOX", "published file resolved outside _inbox/");
		}
	} catch (error) {
		const classified = classifyPublishedError(error, published, "ESCAPES_INBOX");
		if (published && !classified.durabilityUnconfirmed) await safeUnlink(targetAbs);
		throw wrapIo(classified.error);
	} finally {
		await safeUnlink(tempPath);
	}

	const contentSha256 = createHash("sha256").update(content, "utf8").digest("hex");
	return {
		absolutePath: targetAbs,
		stagedRelativePath: `_inbox/${cleanRel}`,
		promotesTo: cleanRel,
		bytesWritten,
		contentSha256,
	};
}

export interface AuditEntry {
	publicationMode?: "review" | "direct" | undefined;
	admittedPublicationMode?: "review" | "direct";
	bytesWritten?: number;
	ts: string;
	tool: string;
	source: string;
	requested: string;
	resolved: string | null;
	sha256: string | null;
	outcome: string;
	code?: WriteErrorCode;
	error?: string;
}

/** Structured audit line. MUST go to stderr: stdout is reserved for JSON-RPC
 *  on the stdio transport (C27 design §6 / §8.2 #4). */
export function auditLog(entry: AuditEntry): void {
	process.stderr.write(`[cairn-mcp audit] ${JSON.stringify(entry)}\n`);
}
