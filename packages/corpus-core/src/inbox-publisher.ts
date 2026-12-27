/*
 * The inbox operations as publisher entries (CAI-1902): list what is staged, promote an entry into the
 * live tree, and discard one. The decisions themselves live in `./inbox/`, shared verbatim with the desktop
 * webview; this module supplies the Node storage and the Node checked-replace they write through.
 *
 * Every entry runs `assertWriteAuthorized` first and works only through the real root it returns, so a
 * snapshot, a non-canonical host or a wrong root refuses with a `CorpusWriteRefusedError` before any
 * filesystem call. Each mutating storage method also binds its own path with
 * `assertDestinationAuthorized`, so an `_inbox` alias or a live path that resolves into a snapshot
 * refuses even under an authorized root.
 */
import {createHash, randomBytes} from "node:crypto";
import {mkdir, open, readdir, readFile, rename, stat, unlink} from "node:fs/promises";
import nodePath from "node:path";
import {dirname, join, relative} from "node:path";
import {isAgentProfilePath} from "./inbox/agent-profile-path.ts";
import {isKnowledgePath} from "./inbox/knowledge-path.ts";
import {liveTopicManifest} from "./inbox/inbox-actions.ts";
import {assertPromotionCandidateClean, PromoteSecretDetectedError} from "./inbox/promotion-secret-scan.ts";
import {assertTimeLeft, lockWaitWithin, publishToLive, type WriteDeadline} from "./stage-live.ts";
import type {DirectPublishAdmission} from "./publish-policy.ts";
import {
	addDocPath,
	canonicalCorpusResource,
	corpusContentSha256,
	CorpusWriteLockError,
	isValidSlug,
	parseTopic,
	serializeTopicFile,
	withCorpusWriteLock,
	type CorpusDocumentReplacer,
	type CorpusReplaceStatus,
} from "@cairn/core";
import {INBOX_DIRECTORY_NAME} from "./aidb-root.ts";
import {assertDestinationAuthorized, assertWriteAuthorized, resolveCorpusDestination} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {CorpusWriteRefusedError, WriteError} from "./errors.ts";
import {isStagedEntryFileName, isWalkedDirectoryName} from "./inbox-entry-names.ts";
import {runInboxPromotion} from "./inbox-promotion-queue.ts";
import {requireInsideRoot} from "./path-containment.ts";
import {
	applyProposedTopics,
	discardInboxEntry,
	inboxDiffRows,
	isInboxPath as sharedIsInboxPath,
	parseInboxEntry,
	promotesToPath as sharedPromotesToPath,
	promoteInboxEntry,
	type InboxDiffRow,
	type InboxEntry,
	type PathFlavor,
	type PromoteInboxOptions,
	type PromoteResult,
	type StorageAdapter,
} from "./inbox/index.ts";
import {redactSecrets} from "./redact.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {auditLog, type AuditEntry} from "./stage.ts";
import {bindStagedLocation, rawDigest, stagedWriteConflict, withCheckedStagedWrite} from "./staged-write.ts";
import {invalidateCorpusCache} from "./corpus.ts";

// A staged body carried by the plane is held to the same cap as a write.
export {MAX_CONTENT_BYTES} from "./sanitize.ts";
export {runInboxPromotion} from "./inbox-promotion-queue.ts";

export function isInboxWriteBusy(error: unknown): boolean {
	return error instanceof CorpusWriteLockError && error.code === "BUSY";
}

export interface InboxListing {
	entry: InboxEntry;
	/** The staged file exactly as it sits in `_inbox/`. */
	staged: string;
	/** The live document an update would overwrite; null for a create, or when it has vanished. */
	live: string | null;
	/** The review diff for an update with a live document, as the desktop renders it; otherwise null. */
	diff: InboxDiffRow[] | null;
}

type PathModule = Pick<typeof nodePath, "join" | "sep">;

export function inboxDirOf(root: string, pathModule: PathModule = nodePath): string {
	return pathModule.join(root, INBOX_DIRECTORY_NAME);
}

/** The shared conversion under the rules of this host's path module (`node:path` is Windows on Windows). */
export function promotesToPath(absPath: string, root: string, pathModule: PathModule = nodePath): string | null {
	return sharedPromotesToPath(absPath, root, flavorOfModule(pathModule));
}

export function isInboxPath(absPath: string, root: string, pathModule: PathModule = nodePath): boolean {
	return sharedIsInboxPath(absPath, root, flavorOfModule(pathModule));
}

function flavorOfModule(pathModule: PathModule): PathFlavor {
	return pathModule.sep === "\\" ? "win32" : "posix";
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function readTextOrNull(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
}

/*
 * The shared promote logic calls these with absolute paths it built from the authorized root. Each
 * mutation re-runs both guards on its own path and writes through the answer, so the path checked is
 * the path written even when a component of it is a link.
 */
class GuardedNodeStorage implements StorageAdapter {
	constructor(private readonly authorizedRoot: string) {}

	async readText(path: string): Promise<string | null> {
		return readTextOrNull(requireInsideRoot(this.authorizedRoot, await assertDestinationAuthorized(path)));
	}

	writeText(path: string, content: string): Promise<void> {
		return writeReplacing(this.authorizedRoot, path, content);
	}

	async writeTextNew(path: string, content: string): Promise<void> {
		const realRoot = await assertWriteAuthorized(this.authorizedRoot);
		// The file is authorized before anything is created. Missing parents, which the desktop adapter
		// creates too, are derived from that resolved path, so a refusal leaves no directory behind.
		const destination = requireInsideRoot(realRoot, await assertDestinationAuthorized(path));
		const parent = requireInsideRoot(realRoot, await assertDestinationAuthorized(dirname(destination)));
		await mkdir(parent, {recursive: true});
		// `wx` is O_CREAT|O_EXCL: an existing file rejects with EEXIST, whose message says "exists".
		const handle = await open(destination, "wx");
		try {
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
			if (!isInboxPath(destination, realRoot)) invalidateCorpusCache();
		}
	}

	async exists(path: string): Promise<boolean> {
		try {
			await stat(requireInsideRoot(this.authorizedRoot, await assertDestinationAuthorized(path)));
			return true;
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}

	async list(dir: string, extension?: string): Promise<string[]> {
		const names = await readdir(requireInsideRoot(this.authorizedRoot, await assertDestinationAuthorized(dir)));
		return names.filter((name) => extension === undefined || name.endsWith(extension)).map((name) => join(dir, name));
	}

	async remove(path: string): Promise<void> {
		const realRoot = await assertWriteAuthorized(this.authorizedRoot);
		const destination = requireInsideRoot(realRoot, await assertDestinationAuthorized(path));
		try {
			await unlink(destination);
		} catch (error) {
			if (!isMissing(error)) throw error;
		} finally {
			if (!isInboxPath(destination, realRoot)) invalidateCorpusCache();
		}
	}
}

/** Temp file beside the destination, then one rename, so a reader never sees a half-written document. */
async function writeReplacing(authorizedRoot: string, path: string, content: string): Promise<void> {
	const realRoot = await assertWriteAuthorized(authorizedRoot);
	const destination = requireInsideRoot(realRoot, await assertDestinationAuthorized(path));
	const temporary = join(dirname(destination), `.${randomBytes(8).toString("hex")}.tmp`);
	try {
		const handle = await open(temporary, "wx");
		try {
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temporary, destination);
	} catch (error) {
		await unlink(temporary).catch(() => undefined);
		throw error;
	} finally {
		if (!isInboxPath(destination, realRoot)) invalidateCorpusCache();
	}
}

/** The caller holds the document write lock through replacement and staged cleanup. */
export const lockedInboxReplacer: CorpusDocumentReplacer = {
	async replace(root, path, expected, next) {
		const resource = canonicalCorpusResource(path);
		const status = await replaceUnderLock(root, resource, expected, next);
		return {status, resource, releaseFailed: false, releaseError: null};
	},
};

async function replaceUnderLock(
	root: string,
	resource: string,
	expectedSha256: string,
	nextContent: string,
): Promise<CorpusReplaceStatus> {
	const realRoot = await assertWriteAuthorized(root);
	const destination = await assertDestinationAuthorized(join(realRoot, ...resource.split("/")));
	const live = await readTextOrNull(destination);
	if (live === null || (await corpusContentSha256(live)) !== expectedSha256) return "stale";
	await writeReplacing(realRoot, destination, nextContent);
	return "replaced";
}

/*
 * A staged path arrives from outside this process, so it is re-read and re-parsed here rather than
 * trusted as an entry: the promotion target is derived from the file, never from the caller.
 */
async function loadStagedEntry(root: string, stagedPath: string) {
	const realRoot = await assertWriteAuthorized(root);
	// The raw path is checked before anything resolves it, so a `..` refuses instead of vanishing.
	const relativePath = promotesToPath(stagedPath, realRoot);
	if (relativePath === null || !isInboxPath(stagedPath, realRoot)) {
		throw new WriteError("ESCAPES_INBOX", `${stagedPath} is not a staged markdown file under ${inboxDirOf(realRoot)}`);
	}
	const location = await bindStagedLocation(realRoot, relativePath);
	const handle = await open(location.path, "r").catch((error: unknown) => {
		if (isMissing(error)) return null;
		throw error;
	});
	if (handle === null) return null;
	try {
		const bytes = await handle.readFile();
		const {mtimeMs} = await handle.stat();
		const content = bytes.toString("utf8");
		const entry = parseInboxEntry(location.path, content, mtimeMs, realRoot, relativePath);
		return entry === null ? null : {entry, location, content, version: rawDigest(bytes)};
	} finally {
		await handle.close();
	}
}

async function walkStaged(directory: string): Promise<string[]> {
	const found: string[] = [];
	let entries;
	try {
		entries = await readdir(directory, {withFileTypes: true});
	} catch (error) {
		if (isMissing(error)) return found;
		throw error;
	}
	for (const entry of entries.sort((first, second) => first.name.localeCompare(second.name))) {
		const absolute = join(directory, entry.name);
		if (entry.isDirectory() && isWalkedDirectoryName(entry.name)) found.push(...(await walkStaged(absolute)));
		else if (entry.isFile() && isStagedEntryFileName(entry.name)) found.push(absolute);
	}
	return found;
}

/**
 * Every staged entry under `<root>/_inbox/`, with the live document and review diff for an update.
 * Guarded like a write: a machine that cannot promote or discard has no inbox to show.
 */
export async function listInbox(root: string): Promise<InboxListing[]> {
	const realRoot = await assertWriteAuthorized(root);
	const inboxDir = await assertDestinationAuthorized(inboxDirOf(realRoot));
	if (inboxDir !== inboxDirOf(realRoot)) {
		throw new WriteError("ESCAPES_INBOX", `${inboxDirOf(realRoot)} resolves to ${inboxDir}`);
	}
	const listings: InboxListing[] = [];
	for (const stagedPath of await walkStaged(inboxDir)) {
		const relativePath = promotesToPath(stagedPath, realRoot);
		if (relativePath === null) continue;
		const staged = await readTextOrNull(stagedPath);
		if (staged === null) continue;
		const {mtimeMs} = await stat(stagedPath);
		const entry = parseInboxEntry(stagedPath, staged, mtimeMs, realRoot, relativePath);
		if (entry === null) continue;
		const resolvedLive = await resolveCorpusDestination(join(realRoot, entry.promotesTo)).catch((error: unknown) => {
			if (error instanceof CorpusWriteRefusedError && error.reason === "DESTINATION_DANGLING_SYMLINK") return null;
			throw error;
		});
		if (resolvedLive !== null) {
			const livePath = relative(realRoot, resolvedLive);
			if (isAgentProfilePath(livePath) || isKnowledgePath(livePath)) continue;
		}
		const live = entry.op === "update" && resolvedLive !== null ? await readTextOrNull(resolvedLive) : null;
		listings.push({entry, staged, live, diff: live === null ? null : inboxDiffRows(live, staged)});
	}
	return listings;
}

export type PublisherPromoteOptions = Omit<
	PromoteInboxOptions,
	"replacer" | "stagedWrite" | "reportLockReleaseFailure" | "proposedStatusInFrontmatter" | "secretScan"
>;

/** The destination as a refusal may show it: every credential shape the scan knows is redacted. */
export function redactedDestination(promotesTo: string): string {
	return redactSecrets(promotesTo).text;
}

/** A promotion's audit line never carries a matched credential, in the paths or the error text. */
function promotionAudit(entry: AuditEntry): void {
	auditLog({
		...entry,
		requested: redactSecrets(entry.requested).text,
		resolved: entry.resolved === null ? null : redactSecrets(entry.resolved).text,
		...(entry.error === undefined ? {} : {error: redactSecrets(entry.error).text}),
	});
}

/** What became of an entry's proposed topics once its document landed. */
export interface TopicMembershipOutcome {
	applied: string[];
	/** Not a valid slug, or no live topic by that name: never created here. */
	skipped: string[];
	/** A live topic whose membership write threw after the document landed. */
	failed: string[];
}

export interface PublisherPromoteResult extends PromoteResult {
	topics: TopicMembershipOutcome;
}

const TOPICS_DIR = "_topics";

/** Null when the listing itself failed, so every proposal reads as failed rather than not live. */
async function liveTopicSlugs(realRoot: string): Promise<ReadonlySet<string> | null> {
	try {
		const names = await readdir(join(realRoot, TOPICS_DIR));
		return new Set(names.filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)).filter(isValidSlug));
	} catch (error) {
		return isMissing(error) ? new Set() : null;
	}
}

export interface TopicSeed {
	title: string;
	body: string;
}

interface TopicWrite {
	kind: "create" | "add" | "unchanged";
	content: string;
}

export interface PublishedTopic {
	kind: TopicWrite["kind"];
	absolutePath: string;
	bytesWritten: number;
	contentSha256: string;
}

function topicScanFailure(error: unknown, slug: string): WriteError {
	const failure = error instanceof PromoteSecretDetectedError
		? new WriteError("SECRET_DETECTED", `Topic "${slug}" contains secret-like text, so it was not written.`)
		: new WriteError("SECRET_SCAN_FAILED", `Topic "${slug}" could not be checked for secrets, so it was not written.`);
	return Object.assign(failure, {cause: error});
}

function assertTopicClean(slug: string, content: string): void {
	try {
		assertPromotionCandidateClean(scanForSecrets, content, `${TOPICS_DIR}/${slug}.md`, true);
	} catch (error) {
		throw topicScanFailure(error, slug);
	}
}

/** What a topic file would become, scanned whole. Writes nothing. A seed allows a new topic. */
export async function planTopicWrite(
	realRoot: string,
	slug: string,
	docPaths: readonly string[],
	seed: TopicSeed | undefined,
	isLive: (docRel: string) => Promise<boolean>,
): Promise<TopicWrite> {
	const resource = `${TOPICS_DIR}/${slug}.md`;
	const unreadable = (cause: unknown) =>
		Object.assign(new WriteError("IO_ERROR", `${resource} could not be read. Nothing was written to it.`), {cause});
	const manifestPath = await assertDestinationAuthorized(join(realRoot, TOPICS_DIR, `${slug}.md`));
	const current = await readTextOrNull(manifestPath).catch((error: unknown) => { throw unreadable(error); });
	if (current === null) {
		if (seed === undefined) throw new WriteError("NOT_FOUND", `Topic "${slug}" has no manifest.`);
		const {content, liveDocs} = await liveTopicManifest({title: seed.title, docs: docPaths, tickets: [], body: seed.body}, isLive);
		if (liveDocs.length === 0) throw new WriteError("NOT_FOUND", `Topic "${slug}" would be empty.`);
		if (parseTopic(resource, content, 0)?.title !== seed.title) {
			throw new WriteError("INVALID_FRONTMATTER", "proposed topic manifest failed to round-trip through the parser.");
		}
		assertTopicClean(slug, content);
		return {kind: "create", content};
	}
	const topic = parseTopic(resource, current, 0);
	if (topic === null) throw unreadable(undefined);
	const updated = docPaths.reduce(addDocPath, topic);
	if (updated === topic) return {kind: "unchanged", content: current};
	const {title, docs, tickets, order, color, archived, body} = updated;
	const content = serializeTopicFile({
		title,
		docs,
		tickets,
		...(order === undefined ? {} : {order}),
		...(color === undefined ? {} : {color}),
		...(archived === undefined ? {} : {archived}),
	}, body);
	assertTopicClean(slug, content);
	return {kind: "add", content};
}

/** The one write of a live topic: create it, or add documents to it, under the topic's lock. */
export async function publishTopic(
	realRoot: string,
	slug: string,
	docPaths: readonly string[],
	options: {
		seed?: TopicSeed;
		admission?: DirectPublishAdmission;
		deadline?: WriteDeadline | undefined;
		reportReleaseFailure: (detail: string) => void;
	},
): Promise<PublishedTopic> {
	const resource = `${TOPICS_DIR}/${slug}.md`;
	const {seed, admission, deadline} = options;
	const lockWaitMs = lockWaitWithin(deadline);
	return withCorpusWriteLock(
		new NodeCorpusWriteLock(lockWaitMs === undefined ? {} : {busyTimeoutMs: lockWaitMs}),
		resource,
		async () => {
			const isLive = async (docRel: string) => await readTextOrNull(join(realRoot, docRel)) !== null;
			const manifestPath = await assertDestinationAuthorized(join(realRoot, TOPICS_DIR, `${slug}.md`));
			const {kind, content} = await planTopicWrite(realRoot, slug, docPaths, seed, isLive);
			if (kind === "create") {
				const {absolutePath, bytesWritten, contentSha256} =
					await publishToLive(resource, content, realRoot, {deadline, ...(admission === undefined ? {} : {admission})});
				return {kind, absolutePath, bytesWritten, contentSha256};
			}
			if (kind === "add") {
				assertTimeLeft(deadline, `replacing ${resource}`);
				await writeReplacing(realRoot, manifestPath, content);
			}
			return {kind, absolutePath: manifestPath, bytesWritten: Buffer.byteLength(content, "utf8"), contentSha256: createHash("sha256").update(content, "utf8").digest("hex")};
		},
		(error) => options.reportReleaseFailure(error instanceof Error ? error.message : String(error)),
	).catch((error: unknown) => {
		if (lockWaitMs === undefined || !(error instanceof CorpusWriteLockError) || error.code !== "BUSY") throw error;
		throw new WriteError("DEADLINE_EXCEEDED", `the write deadline passed while waiting for the lock of ${resource}.`, {cause: error});
	});
}

export async function applyTopicMemberships(
	realRoot: string,
	entry: Pick<InboxEntry, "proposedTopics" | "promotesTo">,
	reportFailure: (slug: string, detail: string) => void,
	reportReleaseFailure: (detail: string) => void,
): Promise<TopicMembershipOutcome> {
	const proposed = [...new Set(entry.proposedTopics)];
	const live = await liveTopicSlugs(realRoot);
	if (live === null) {
		for (const slug of proposed) reportFailure(slug, "the live topic list could not be read");
		return {applied: [], skipped: [], failed: proposed};
	}
	const failed: string[] = [];
	const outcome = await applyProposedTopics(proposed, live, async (slug) => {
		try {
			await publishTopic(realRoot, slug, [entry.promotesTo], {reportReleaseFailure});
		} catch (error) {
			failed.push(slug);
			reportFailure(slug, error instanceof Error ? error.message : String(error));
			throw error;
		}
	});
	return {applied: outcome.applied, skipped: outcome.skipped.filter((slug) => !failed.includes(slug)), failed};
}

/**
 * Promote the staged file at `stagedPath` (absolute, under `<root>/_inbox/`) through the shared logic.
 * The proposed status lands in the document's frontmatter with the body; proposed topics are applied
 * to the live manifests once the body has landed, and a failure there is reported, never thrown.
 */
export async function promoteInbox(
	root: string,
	stagedPath: string,
	options: PublisherPromoteOptions = {},
): Promise<PublisherPromoteResult> {
	return runInboxPromotion(() => promoteInboxTurn(root, stagedPath, options));
}

async function promoteInboxTurn(
	root: string,
	stagedPath: string,
	options: PublisherPromoteOptions,
): Promise<PublisherPromoteResult> {
	try {
		const snapshot = await loadStagedEntry(root, stagedPath);
		if (snapshot === null) throw new Error(`staged file no longer exists: ${stagedPath}`);
		const {entry, location, content, version} = snapshot;
		const realRoot = location.root;
		const reportLockReleaseFailure = (resolved: string, detail: string) =>
			promotionAudit({
				ts: new Date().toISOString(),
				tool: "corpus.promote",
				source: "publisher",
				requested: stagedPath,
				resolved,
				sha256: null,
				outcome: "lock-release-failed",
				code: "IO_ERROR",
				error: `the promotion landed but the corpus write lock could not be handed back: ${detail}`,
			});
		let documentLockReleaseFailed = false;
		const result = await promoteInboxEntry(new GuardedNodeStorage(realRoot), entry, realRoot, {
			...options,
			secretScan: scanForSecrets,
			proposedStatusInFrontmatter: true,
			stagedWrite: {
				content,
				conflict: () => stagedWriteConflict(),
				commit: (write) => withCheckedStagedWrite(location, version, write, (error) => {
					documentLockReleaseFailed = true;
					reportLockReleaseFailure(entry.promotesTo, String(error));
				}),
			},
			replacer: lockedInboxReplacer,
		});
		let manifestLockReleaseFailed = false;
		const topics = await applyTopicMemberships(
			realRoot,
			entry,
			(slug, detail) =>
				promotionAudit({
					ts: new Date().toISOString(),
					tool: "corpus.promote",
					source: "publisher",
					requested: stagedPath,
					resolved: `${TOPICS_DIR}/${slug}.md`,
					sha256: null,
					outcome: "topic-membership-failed",
					code: "IO_ERROR",
					error: `the promotion landed but adding it to topic ${slug} failed: ${detail}`,
				}),
			(detail) => {
				manifestLockReleaseFailed = true;
				reportLockReleaseFailure(TOPICS_DIR, detail);
			},
		);
		return {
			...result,
			dest: nodePath.normalize(result.dest),
			lockReleaseFailed: documentLockReleaseFailed || manifestLockReleaseFailed,
			topics,
		};
	} catch (error) {
		promotionAudit({
			ts: new Date().toISOString(),
			tool: "corpus.promote",
			source: "publisher",
			requested: stagedPath,
			resolved: null,
			sha256: null,
			outcome: "rejected",
			...(error instanceof WriteError ? {code: error.code} : {}),
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}

/** Delete the staged file at `stagedPath`. An initially missing file is already discarded. */
export async function discardInbox(root: string, stagedPath: string): Promise<void> {
	const snapshot = await loadStagedEntry(root, stagedPath);
	if (snapshot === null) return;
	const {entry, location, version} = snapshot;
	await runInboxPromotion(() => withCheckedStagedWrite(location, version,
		() => discardInboxEntry(new GuardedNodeStorage(location.root), entry),
		(error) => promotionAudit({
			ts: new Date().toISOString(), tool: "corpus.discard", source: "publisher",
			requested: stagedPath, resolved: location.path, sha256: null,
			outcome: "lock-release-failed", code: "IO_ERROR", error: String(error),
		}),
	));
}
