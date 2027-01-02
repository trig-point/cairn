/*
 * @cairn/mcp: the hardened atomic LIVE-tree publisher (CAI-276).
 *
 * A twin of stage.ts's `stageToInbox`, but it publishes under the LIVE AIDB root
 * instead of `_inbox/`. This is the atomic writer outside the review
 * quarantine for handoffs and policy-authorized agent creates.
 *
 * The safety FLOOR is unchanged from the inbox path: only the human-review gate
 * is dropped:
 *   - the symlink-ancestor guard is the SAME single copy (stage.ts's
 *     `assertNoSymlinkAncestors`, root-parameterized), passed the live root;
 *   - TOCTOU parent inode/dev recheck around the create;
 *   - `O_EXCL|O_NOFOLLOW` temp-then-link create-only (or an atomic `rename(2)`
 *     replace when `opts.overwrite`, needed for the pre-existing INDEX.md);
 *   - realpath containment: the published file must resolve UNDER the live root.
 *
 * TOCTOU honesty (carried from stage.ts): Node has no `openat`, so the ancestor
 * chain can't be fully pinned. Proportionate for a LOCAL single-user stdio
 * server whose real adversary is injected content, not a racing process.
 */
import {CORPUS_WRITE_LOCK_BUSY_TIMEOUT_MS} from "@cairn/core";
import {createHash, randomBytes} from "node:crypto";
import {constants, type BigIntStats} from "node:fs";
import {lstat, link, mkdir, realpath, open, rename, unlink} from "node:fs/promises";
import {dirname, join, resolve, sep} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {createReplacingCommit} from "@cairn/contract/config-writer";
import {resolveAidbRoot} from "./aidb-root.ts";
import {assertDestinationAuthorized, assertWriteAuthorized} from "./corpus-write-guard.ts";
import {WriteError} from "./errors.ts";
import {assertPublisherAlive, classifyPublishedError, syncPublishedDirectories} from "./publisher-durability.ts";
import {assertNoSymlinkAncestors, type PublishEvent, type StageResult} from "./stage.ts";
import {invalidateCorpusCache} from "./corpus.ts";
import type {DirectPublishAdmission} from "./publish-policy.ts";

function isInside(root: string, target: string): boolean {
	return target === root || target.startsWith(root + sep);
}

async function safeUnlink(target: string): Promise<void> {
	try {
		await unlink(target);
	} catch {
		/* best effort: already gone or never created */
	}
}

function wrapIo(err: unknown): WriteError {
	if (err instanceof WriteError) return err;
	return new WriteError("IO_ERROR", `write failed: ${(err as Error).message}`);
}

async function assertAdmittedRoot(liveRoot: string, admission: DirectPublishAdmission | undefined): Promise<void> {
	if (admission === undefined) return;
	const {root, identity} = admission;
	const current = await lstat(liveRoot, {bigint: true});
	if (liveRoot !== root || current.dev !== identity.dev || current.ino !== identity.ino) {
		throw new WriteError("ESCAPES_ROOT", "The authorized corpus root changed before publication");
	}
}

export interface PublishOptions {
	admission?: DirectPublishAdmission;
	/** Replace an already-live file at the target via an atomic `rename(2)`
	 *  instead of failing with `ALREADY_EXISTS`. Used for `handoffs/INDEX.md`,
	 *  which already exists and must be repointed in place. Create-only (default)
	 *  keeps the `O_EXCL`-style guard for the dated handoff file, which must NOT
	 *  clobber a prior handoff of the same name. */
	overwrite?: boolean;
	/** Runs right before each attempt to replace the file; throwing leaves the live file as it is. */
	beforeReplace?: () => Promise<void>;
	/** Test seam for asserting publish ordering without replacing filesystem calls. */
	onEvent?: (event: PublishEvent) => void | Promise<void>;
	/** A test can step a specific target's backoff. Undefined uses the real wait. */
	waitForRename?: ((targetAbs: string, milliseconds: number) => Promise<void> | undefined) | undefined;
	/** Refuses with DEADLINE_EXCEEDED right before the atomic create or replace once no time is left. */
	deadline?: WriteDeadline | undefined;
	/** Turns a requested retry backoff into the wait to take, or throws to stop retrying. */
	retryWait?: ((milliseconds: number) => number) | undefined;
	/** Test seam: which platform's transient rename codes are retried. */
	platform?: NodeJS.Platform | undefined;
}

/** Time left for a write on the publisher's own clock. Set by the connector, never by a tool argument. */
export interface WriteDeadline {
	remainingMs(): number;
}

/** The backoff wait a retry takes: the caller's policy first, then the test seam or a real sleep. */
export function publishRetryWait(
	targetAbs: string,
	{retryWait, waitForRename}: Pick<PublishOptions, "retryWait" | "waitForRename">,
): (milliseconds: number) => Promise<void> {
	return (requested) => {
		const milliseconds = retryWait === undefined ? requested : retryWait(requested);
		return waitForRename?.(targetAbs, milliseconds) ?? delay(milliseconds);
	};
}

/** The lock wait the deadline allows after the reply's share, or undefined when the usual wait fits. A zero wait still takes a free lock. */
export function lockWaitWithin(deadline: WriteDeadline | undefined, replyMarginMs = 100): number | undefined {
	if (deadline === undefined) return undefined;
	const allowed = Math.max(0, Math.floor(deadline.remainingMs() - replyMarginMs));
	return allowed >= CORPUS_WRITE_LOCK_BUSY_TIMEOUT_MS ? undefined : allowed;
}

export function assertTimeLeft(deadline: WriteDeadline | undefined, step: string): void {
	if (deadline !== undefined && deadline.remainingMs() <= 0) {
		throw new WriteError("DEADLINE_EXCEEDED", `the write deadline passed before ${step}.`);
	}
}

/**
 * Atomically publish already-stamped `content` at `<liveRoot>/<cleanRel>`.
 * `cleanRel` must already be sanitized (no `..`, no `_inbox/` prefix). Create-
 * only by default (an existing file → `ALREADY_EXISTS`); pass `overwrite:true`
 * to atomically replace it in place. Returns the shared `StageResult` shape;
 * `stagedRelativePath`/`promotesTo` are both `cleanRel` (there is no staging
 * indirection on the live path: it is already where it lives).
 */
export async function publishToLive(
	cleanRel: string,
	content: string,
	aidbRoot?: string,
	opts?: PublishOptions,
): Promise<StageResult> {
	const realRoot = await assertWriteAuthorized(aidbRoot ? resolve(aidbRoot) : resolveAidbRoot());
	const liveRoot = await assertDestinationAuthorized(realRoot);
	await assertAdmittedRoot(liveRoot, opts?.admission);
	const createdDirectories: string[] = [];
	const createdLiveRoot = await mkdir(liveRoot, {recursive: true});
	if (createdLiveRoot) createdDirectories.push(createdLiveRoot);

	const targetAbs = join(liveRoot, ...cleanRel.split("/"));
	if (!isInside(liveRoot, targetAbs)) {
		throw new WriteError("ESCAPES_ROOT", "resolved path escapes the AIDB root");
	}

	await assertNoSymlinkAncestors(liveRoot, targetAbs);

	const parent = dirname(targetAbs);
	const createdParent = await mkdir(parent, {recursive: true});
	if (createdParent) createdDirectories.push(createdParent);
	const parentReal = await realpath(parent);
	if (!isInside(liveRoot, parentReal)) {
		throw new WriteError("ESCAPES_ROOT", "resolved parent escapes the AIDB root");
	}
	const parentBefore = await lstat(parent, {bigint: true});

	const tempPath = join(parent, `.${randomBytes(8).toString("hex")}.tmp`);
	let bytesWritten: number;
	// True once link/rename has actually placed OUR file at targetAbs. Only then
	// is deleting targetAbs in cleanup safe: a pre-publish failure (a create-only
	// EEXIST, where targetAbs is a pre-existing doc, or a rename failure, which is
	// atomic and leaves the original intact) must NOT touch targetAbs.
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
				throw new WriteError("ESCAPES_ROOT", "parent directory changed during write (possible swap)");
			}
		};

		if (opts?.overwrite) {
			// rename(2) overwrites the destination in one syscall and does not follow
			// a symlink at the target, it replaces the link itself, so the
			// containment recheck below still holds.
			const {platform} = opts;
			const replace = createReplacingCommit({
				renameFile: async (source, target) => {
					try {
						await checkParent();
						await opts.beforeReplace?.();
						await assertPublisherAlive();
						assertTimeLeft(opts.deadline, `replacing ${cleanRel}`);
					} catch (error) {
						throw wrapIo(error);
					}
					await rename(source, target);
				},
				...(platform === undefined ? {} : {platform}),
				wait: publishRetryWait(targetAbs, opts),
			});
			await replace(tempPath, targetAbs);
			published = true;
			await opts?.onEvent?.("rename");
		} else {
			await checkParent();
			try {
				await assertPublisherAlive();
				assertTimeLeft(opts?.deadline, `creating ${cleanRel}`);
				await link(tempPath, targetAbs);
				published = true;
				await opts?.onEvent?.("link");
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "EEXIST") {
					throw new WriteError("ALREADY_EXISTS", `target already exists: ${targetAbs}`);
				}
				throw err;
			}
		}
		await syncPublishedDirectories(targetAbs, liveRoot, createdDirectories);
		await opts?.onEvent?.("directory-sync");

		const publishedReal = await realpath(targetAbs);
		if (!isInside(liveRoot, publishedReal)) {
			await safeUnlink(targetAbs);
			published = false;
			throw new WriteError("ESCAPES_ROOT", "published file resolved outside the AIDB root");
		}
	} catch (error) {
		const classified = classifyPublishedError(error, published, "ESCAPES_ROOT");
		if (published && !classified.durabilityUnconfirmed) await safeUnlink(targetAbs);
		throw wrapIo(classified.error);
	} finally {
		await safeUnlink(tempPath);
		invalidateCorpusCache();
	}

	const contentSha256 = createHash("sha256").update(content, "utf8").digest("hex");
	return {
		absolutePath: targetAbs,
		stagedRelativePath: cleanRel,
		promotesTo: cleanRel,
		bytesWritten,
		contentSha256,
	};
}
