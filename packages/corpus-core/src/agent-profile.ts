import {randomUUID} from "node:crypto";
import {constants, renameSync, type BigIntStats} from "node:fs";
import {link, lstat, mkdir, open, readdir, realpath, unlink} from "node:fs/promises";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {CorpusWriteLockError, withCorpusWriteLock} from "@cairn/core";
import {AGENT_PROFILE_DIRECTORY} from "./inbox/agent-profile-path.ts";
import {
	AgentProfileError, appendRevision, checkedDigest, checkedHead, decodeProposal, decodeState, encode,
	PROPOSAL_RECORD_BYTES, profileDiff, revisionFor, sha256, STATE_BYTES,
	type AgentProfileDraft, type AgentProfileHead, type AgentProfileRevision, type ProfileProposal, type ProfileState, type ProposalOrigin,
	validateDraft,
} from "./agent-profile-records.ts";
import {assertWriteAuthorized} from "./corpus-write-guard.ts";
import {NodeCorpusWriteLock, resolveCorpusWriteLockPath} from "./corpus-write-lock-node.ts";
import {CorpusWriteRefusedError, WriteError} from "./errors.ts";
import {syncPublishedDirectories} from "./publisher-durability.ts";

export type {AgentProfileDraft, AgentProfileHead, AgentProfileRevision} from "./agent-profile-records.ts";

const STATE_FILE = "approved.json";
const PROPOSALS = "proposals";
const MAX_PENDING_PROPOSALS = 32;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const MAX_LANE_DRAFTS = 2;
const PROPOSAL_LIFETIME_MS = 24 * 60 * 60 * 1000;
const PROPOSAL_CLOCK_SKEW_MS = 3 * 60 * 1000;
const PRIVATE_FILE = 0o600;
const PRIVATE_DIRECTORY = 0o700;
const TEMPORARY_PROFILE_FILE = /^\.profile-[a-f0-9-]{36}\.tmp$/u;

type ProposalReceipt = ProfileProposal & {digest: string};
type ProfileSnapshot = {head: AgentProfileHead; revisions: readonly AgentProfileRevision[]};
type ApprovedProfile = {head: AgentProfileHead; revision: AgentProfileRevision | null};
type RevisionReview = {head: AgentProfileHead; revision: AgentProfileRevision; digest: string};

type RecordWrite = {name: string; content: string; createOnly?: true};
type ProfileApproval = {head: AgentProfileHead; isLive: () => boolean};
type ProfileFile = {bytes: Buffer; modifiedAt: number};
type WritePlan<TResult> = {
	result: TResult; records: readonly RecordWrite[]; pruneBefore?: readonly string[]; pruneAfter?: AgentProfileHead;
	resyncProposal?: string;
};

function selectApproved({head, revisions}: ProfileSnapshot, epoch?: string, revision?: string): ApprovedProfile {
	if (epoch !== undefined && epoch !== head.epoch) throw new AgentProfileError("CONFLICT", "Profile epoch changed");
	const approved = revision === undefined ? revisions.at(-1) : revisions.find((entry) => entry.id === revision);
	if (revision !== undefined && approved === undefined) throw new AgentProfileError("MISSING", "Approved revision not found");
	return {head, revision: approved ?? null};
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function metadata(path: string): Promise<BigIntStats | undefined> {
	try {
		// Windows file IDs can exceed Number.MAX_SAFE_INTEGER, so read exact bigint metadata on every platform.
		return await lstat(path, {bigint: true});
	} catch (error) {
		if (missing(error)) return undefined;
		throw new AgentProfileError("IO", "Could not inspect profile storage");
	}
}

function owned(info: BigIntStats): boolean {
	return process.getuid === undefined || info.uid === BigInt(process.getuid());
}

function privateObject(info: BigIntStats): boolean {
	return process.platform !== "win32" && owned(info) && (info.mode & 0o077n) === 0n;
}

type ProfileStorageKind = "file" | "directory";
type ProfileHandleIdentity = Readonly<{dev: bigint; ino: bigint}>;

/** Windows privacy for the profile store, supplied by the host so corpus-core does not start PowerShell. */
export type ProfileStoragePrivacy = Readonly<{
	/** True only when this user owns the path and it grants access to no other account. `identity` binds the check to an opened handle. */
	judge(path: string, kind: ProfileStorageKind, identity?: ProfileHandleIdentity): Promise<boolean>;
	/** Creates a missing directory private to this user, with entries its children inherit. Refuses an existing path. */
	createPrivateDirectory(path: string): Promise<void>;
}>;

type PendingJudgment = {path: string; kind: ProfileStorageKind; identity: ProfileHandleIdentity | undefined; refusal: string};

/**
 * The privacy checks of one store operation. On Windows with a port they are recorded and `settle` sends them as one
 * batch, so every caller settles before it returns, uses what it read, or writes. Elsewhere they run immediately.
 */
class ProfileStorageCheck {
	readonly privacy: ProfileStoragePrivacy | undefined;
	readonly #pending = new Map<string, PendingJudgment>();
	readonly #judged = new Set<string>();

	constructor(privacy: ProfileStoragePrivacy | undefined) {
		this.privacy = process.platform === "win32" ? privacy : undefined;
	}

	/** The POSIX owner and mode test, or a recorded judgment on Windows (false on Windows without a port). */
	privateObject(path: string, kind: ProfileStorageKind, info: BigIntStats, refusal: string, identity?: ProfileHandleIdentity): boolean {
		return process.platform === "win32" ? this.windows(path, kind, refusal, identity) : privateObject(info);
	}

	windows(path: string, kind: ProfileStorageKind, refusal: string, identity?: ProfileHandleIdentity): boolean {
		if (this.privacy === undefined) return false;
		const key = [kind, path.toLowerCase(), identity?.dev, identity?.ino].join("\0");
		if (!this.#judged.has(key)) this.#pending.set(key, {path, kind, identity, refusal});
		return true;
	}

	async settle(): Promise<void> {
		const privacy = this.privacy;
		if (privacy === undefined || this.#pending.size === 0) return;
		const batch = [...this.#pending];
		this.#pending.clear();
		const answers = await Promise.all(batch.map(([, entry]) => privacy.judge(entry.path, entry.kind, entry.identity).catch(() => false)));
		batch.forEach(([key, entry], index) => {
			if (answers[index] !== true) throw new AgentProfileError("UNSAFE", entry.refusal);
			this.#judged.add(key);
		});
	}
}

async function privateDirectory(path: string, check: ProfileStorageCheck): Promise<boolean> {
	const info = await metadata(path);
	if (info === undefined) return false;
	if (!info.isDirectory() || !check.privateObject(path, "directory", info, "Unsafe profile directory")) {
		throw new AgentProfileError("UNSAFE", "Unsafe profile directory");
	}
	return true;
}

async function hasInterruptedProposalLink(path: string, expected: BigIntStats): Promise<boolean> {
	const parent = dirname(path);
	for (const name of await readdir(parent)) {
		if (!TEMPORARY_PROFILE_FILE.test(name)) continue;
		const info = await metadata(join(parent, name));
		if (info?.isFile() && info.dev === expected.dev && info.ino === expected.ino) return true;
	}
	return false;
}

async function readProfileFile(path: string, limit: number, check: ProfileStorageCheck, proposal = false): Promise<ProfileFile | undefined> {
	const before = await metadata(path);
	if (before === undefined) return undefined;
	// On Windows, the opened handle is judged once instead.
	const privateBefore = process.platform === "win32" ? check.privacy !== undefined : privateObject(before);
	if (!before.isFile() || !privateBefore) throw new AgentProfileError("UNSAFE", "Unsafe profile file");
	if (before.nlink !== 1n && !(proposal && before.nlink === 2n && await hasInterruptedProposalLink(path, before))) {
		throw new AgentProfileError("UNSAFE", "Unsafe profile file");
	}
	if (before.size > BigInt(limit)) throw new AgentProfileError("LIMIT", "Profile file exceeds limit");
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	try {
		const handle = await open(path, flags);
		try {
			const opened = await handle.stat({bigint: true});
			const identity = process.platform === "win32" ? {dev: opened.dev, ino: opened.ino} : undefined;
			if (!opened.isFile() || !check.privateObject(path, "file", opened, "Unsafe profile file", identity)
				|| opened.dev !== before.dev || opened.ino !== before.ino) {
				throw new AgentProfileError("UNSAFE", "Profile file changed while opening");
			}
			const stream = handle.createReadStream({end: limit, autoClose: false});
			const chunks: Buffer[] = [];
			for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(chunk);
			const bytes = Buffer.concat(chunks);
			if (bytes.length > limit) throw new AgentProfileError("LIMIT", "Profile file exceeds limit");
			return {bytes, modifiedAt: Number(opened.mtimeMs)};
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof AgentProfileError) throw error;
		if (proposal && missing(error)) return undefined;
		throw new AgentProfileError("IO", "Could not read profile file");
	}
}

async function verifiedLockPath(root: string, requested: string, check: ProfileStorageCheck, prepared = false): Promise<string> {
	if (!isAbsolute(requested)) throw new AgentProfileError("UNSAFE", "Profile lock path must be absolute");
	const target = resolve(requested);
	const windows = process.platform === "win32";
	let directory = dirname(target);
	let trustedParent: BigIntStats;
	const missingParts: string[] = [];
	for (;;) {
		const info = await metadata(directory);
		if (info !== undefined) {
			if (!info.isDirectory() || (!windows && (!owned(info) || (info.mode & 0o022n) !== 0n))) {
				throw new AgentProfileError("UNSAFE", "Unsafe profile lock directory");
			}
			trustedParent = info;
			break;
		}
		missingParts.unshift(basename(directory));
		const parent = dirname(directory);
		if (parent === directory) throw new AgentProfileError("UNSAFE", "Profile lock volume is unavailable");
		directory = parent;
	}
	const trustedPath = await realpath(directory);
	// On Windows, only the lock directory itself is judged; no ancestor is judged while it is missing.
	if (windows && (missingParts.length > 0 ? prepared : !check.windows(trustedPath, "directory", "Unsafe profile lock directory"))) {
		throw new AgentProfileError("UNSAFE", "Unsafe profile lock directory");
	}
	const canonical = join(trustedPath, ...missingParts, basename(target));
	const fromRoot = relative(root, canonical);
	if (fromRoot === "" || (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(".." + sep))) {
		throw new AgentProfileError("UNSAFE", "Profile lock must be outside the corpus");
	}
	const privateParent = missingParts.length > 0 || (trustedParent.mode & 0o077n) === 0n;
	await verifyLockFiles(canonical, check, privateParent ? 0o002n : 0o022n);
	return canonical;
}

async function verifyLockFiles(canonical: string, check: ProfileStorageCheck, unsafeMode: bigint): Promise<void> {
	for (const suffix of ["", "-wal", "-shm", "-journal"]) {
		const info = await metadata(canonical + suffix);
		const privateFile = (present: BigIntStats) => process.platform === "win32"
			? check.windows(canonical + suffix, "file", "Unsafe profile lock file")
			: owned(present) && (present.mode & unsafeMode) === 0n;
		if (info !== undefined && (!info.isFile() || info.nlink !== 1n || !privateFile(info))) {
			throw new AgentProfileError("UNSAFE", "Unsafe profile lock file");
		}
	}
}

/** With a Windows port, a missing lock directory gets ordinary parents and only its leaf is made private; an existing one is only verified. */
async function prepareProfileLockFile(path: string, privacy?: ProfileStoragePrivacy): Promise<void> {
	if (await metadata(path) !== undefined) return;
	if (await metadata(dirname(path)) === undefined) {
		if (privacy === undefined) return;
		try {
			await mkdir(dirname(dirname(path)), {recursive: true});
			await privacy.createPrivateDirectory(dirname(path));
		} catch {
			throw new AgentProfileError("IO", "Could not prepare the profile lock");
		}
	}
	try {
		const handle = await open(path, "wx", PRIVATE_FILE);
		await handle.close();
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") {
			throw new AgentProfileError("IO", "Could not prepare the profile lock");
		}
	}
}

function initialState(): ProfileState {
	return {kind: "approved", schemaVersion: 1, epoch: randomUUID(), revisions: []};
}

function sameHead(left: AgentProfileHead, right: AgentProfileHead): boolean {
	return left.hostId === right.hostId && left.epoch === right.epoch && left.revision === right.revision;
}

function expiredProposal(modifiedAt: number, now: number): boolean {
	const age = now - modifiedAt;
	return age >= PROPOSAL_LIFETIME_MS || age < -PROPOSAL_CLOCK_SKEW_MS;
}

export class AgentProfileStore {
	readonly #root: string;
	readonly #hostId: string;
	readonly #handlers: ReadonlySet<string>;
	readonly #env: NodeJS.ProcessEnv;
	readonly #privacy: ProfileStoragePrivacy | undefined;

	constructor(options: {
		authoringRoot: string; hostId: string; hookHandlers?: readonly string[]; env?: NodeJS.ProcessEnv; privacy?: ProfileStoragePrivacy;
	}) {
		if (!isAbsolute(options.authoringRoot)) throw new AgentProfileError("INVALID", "Profile corpus root must be absolute");
		this.#root = resolve(options.authoringRoot);
		this.#hostId = checkedHead({hostId: options.hostId, epoch: null, revision: null}).hostId;
		this.#handlers = new Set(options.hookHandlers);
		this.#env = options.env ?? process.env;
		this.#privacy = options.privacy;
	}

	async history(): Promise<ProfileSnapshot> {
		const check = this.#check();
		const snapshot = await this.#snapshot(await this.#authoringRoot(), check);
		await check.settle();
		return snapshot;
	}

	async approved(epoch?: string, revision?: string): Promise<ApprovedProfile> {
		if (revision !== undefined && epoch === undefined) throw new AgentProfileError("INVALID", "Approved revision requires an epoch");
		const root = epoch === undefined ? await this.#authoringRoot(true) : await this.#authoringRoot();
		if (root === undefined) return {head: this.#head(undefined), revision: null};
		const check = this.#check();
		const snapshot = await this.#snapshot(root, check);
		await check.settle();
		return selectApproved(snapshot, epoch, revision);
	}

	async withApproved<TResult>(use: (approved: ApprovedProfile) => TResult, epoch?: string, revision?: string): Promise<TResult> {
		if (revision !== undefined && epoch === undefined) throw new AgentProfileError("INVALID", "Approved revision requires an epoch");
		const root = await this.#authoringRoot();
		const rootBefore = await metadata(root);
		const check = this.#check();
		return this.#withWriterLock(root, rootBefore, check, async () => {
			const snapshot = await this.#snapshot(root, check);
			await check.settle();
			return use(selectApproved(snapshot, epoch, revision));
		}, "Profile approval read completed, lock release unconfirmed").catch((error: unknown) => {
			if (error instanceof AgentProfileError) throw error;
			if (error instanceof CorpusWriteLockError && error.code === "BUSY") {
				throw new AgentProfileError("BUSY", "Profile writer is busy");
			}
			throw new AgentProfileError("IO", "Could not read profile approval");
		});
	}

	async submitProposal(expected: AgentProfileHead, input: AgentProfileDraft, origin: ProposalOrigin = "host"): Promise<ProposalReceipt> {
		const base = checkedHead(expected);
		const draft = validateDraft(input, this.#handlers);
		return this.#mutate(async (root, latest, check) => {
			const retryInitialization = base.epoch === null && base.hostId === this.#hostId && latest?.revisions.length === 0;
			if (!retryInitialization) this.#expect(base, latest);
			const state = latest ?? initialState();
			const proposal: ProfileProposal = {
				kind: "proposal", schemaVersion: 1, base: this.#head(state),
				author: draft.author, files: [...draft.files], diff: profileDiff(state.revisions.at(-1)?.files ?? [], draft.files),
			};
			const budget = await this.#proposalBudget(root, proposal, origin, Date.now(), check);
			if (budget.retry !== undefined) {
				return {records: [], result: {...proposal, digest: budget.retry}, resyncProposal: budget.retry};
			}
			// A new draft needs a new digest even if an expired draft held identical content.
			const content = encode({...proposal, origin, nonce: randomUUID()}, PROPOSAL_RECORD_BYTES);
			this.#checkProposalBudget(budget, origin, Buffer.byteLength(content));
			const digest = sha256(content);
			const records: RecordWrite[] = [];
			if (latest === undefined) records.push({name: STATE_FILE, content: encode(state, STATE_BYTES)});
			records.push({name: join(PROPOSALS, digest + ".json"), content, createOnly: true});
			return {records, result: {...proposal, digest}, pruneBefore: budget.obsolete};
		}, {planBeforeLock: false});
	}

	async readProposal(digest: string): Promise<ProposalReceipt> {
		const key = checkedDigest(digest);
		const root = await this.#authoringRoot();
		const check = this.#check();
		const state = await this.#readState(root, check);
		const proposal = await this.#loadProposal(root, key, check);
		await check.settle();
		this.#expect(proposal.base, state);
		if (profileDiff(state?.revisions.at(-1)?.files ?? [], proposal.files) !== proposal.diff) {
			throw new AgentProfileError("INVALID", "Proposal diff mismatch");
		}
		return {...proposal, digest: key};
	}

	async publish(expected: AgentProfileHead, digest: string, isApprovalLive: () => boolean): Promise<AgentProfileHead> {
		const base = checkedHead(expected);
		const key = checkedDigest(digest);
		return this.#mutate(async (root, state, check) => {
			this.#expect(base, state);
			const draft = await this.#loadProposal(root, key, check);
			this.#expect(draft.base, state);
			if (state === undefined) throw new AgentProfileError("MISSING", "Profile is uninitialized");
			const {files} = validateDraft({author: draft.author, files: draft.files}, this.#handlers);
			const revision = revisionFor(state.revisions.at(-1), draft.author, files, null);
			if (revision.diff !== draft.diff) throw new AgentProfileError("INVALID", "Proposal diff mismatch");
			return this.#planRevision(state, revision);
		}, {approval: {head: base, isLive: isApprovalLive}});
	}

	async previewRollback(target: string, author: string): Promise<RevisionReview> {
		const key = checkedDigest(target);
		const root = await this.#authoringRoot();
		const check = this.#check();
		const state = await this.#readState(root, check);
		await check.settle();
		return this.#reviewRollback(state, key, author);
	}

	async rollback(
		expected: AgentProfileHead, target: string, author: string, digest: string, isApprovalLive: () => boolean,
	): Promise<AgentProfileHead> {
		const base = checkedHead(expected);
		const key = checkedDigest(target);
		const approvedDigest = checkedDigest(digest);
		return this.#mutate((_root, state) => {
			this.#expect(base, state);
			if (state === undefined) throw new AgentProfileError("MISSING", "Profile is uninitialized");
			const review = this.#reviewRollback(state, key, author);
			if (review.digest !== approvedDigest) throw new AgentProfileError("CONFLICT", "Reviewed rollback changed");
			return Promise.resolve(this.#planRevision(state, review.revision));
		}, {approval: {head: base, isLive: isApprovalLive}});
	}

	verifyBackup(bytes: Uint8Array): ProfileSnapshot & {digest: string} {
		const state = this.#backupState(bytes);
		return {head: this.#head(state), revisions: state.revisions, digest: sha256(bytes)};
	}

	async restore(expected: AgentProfileHead, digest: string, bytes: Uint8Array, isApprovalLive: () => boolean): Promise<AgentProfileHead> {
		const base = checkedHead(expected);
		const key = checkedDigest(digest);
		if (bytes.byteLength > STATE_BYTES) throw new AgentProfileError("LIMIT", "Profile backup exceeds limit");
		const snapshot = Buffer.from(bytes);
		if (sha256(snapshot) !== key) throw new AgentProfileError("CONFLICT", "Verified backup changed");
		const backedUp = this.#backupState(snapshot);
		return this.#mutate((_root, latest) => {
			this.#expect(base, latest);
			return Promise.resolve(this.#planState({...backedUp, epoch: randomUUID()}));
		}, {approval: {head: base, isLive: isApprovalLive}});
	}

	#backupState(bytes: Uint8Array): ProfileState {
		const state = decodeState(bytes);
		const selected = state.revisions.at(-1);
		if (selected === undefined) throw new AgentProfileError("INVALID", "Backup has no approved profile revision");
		validateDraft({author: selected.author, files: selected.files}, this.#handlers);
		return state;
	}

	#head(state: ProfileState | undefined): AgentProfileHead {
		return {hostId: this.#hostId, epoch: state?.epoch ?? null, revision: state?.revisions.at(-1)?.id ?? null};
	}

	async #snapshot(root: string, check: ProfileStorageCheck): Promise<ProfileSnapshot> {
		const state = await this.#readState(root, check);
		return {head: this.#head(state), revisions: state?.revisions ?? []};
	}

	#expect(expected: AgentProfileHead, state: ProfileState | undefined): void {
		if (!sameHead(expected, this.#head(state))) {
			throw new AgentProfileError("CONFLICT", "Profile head changed");
		}
	}

	#reviewRollback(state: ProfileState | undefined, target: string, author: string): RevisionReview {
		const selected = state?.revisions.at(-1);
		const earlier = state?.revisions.find((entry) => entry.id === target);
		if (earlier === undefined || earlier.id === selected?.id) {
			throw new AgentProfileError("MISSING", "Earlier profile revision not found");
		}
		const draft = validateDraft({author, files: earlier.files}, this.#handlers);
		const head = this.#head(state);
		const revision = revisionFor(selected, draft.author, draft.files, target);
		return {head, revision, digest: sha256(JSON.stringify({action: "rollback", head, revision}))};
	}

	#planRevision(state: ProfileState, revision: AgentProfileRevision): WritePlan<AgentProfileHead> {
		return this.#planState(appendRevision(state, revision));
	}

	#planState(state: ProfileState): WritePlan<AgentProfileHead> {
		const head = this.#head(state);
		return {records: [{name: STATE_FILE, content: encode(state, STATE_BYTES)}], result: head, pruneAfter: head};
	}

	// A Git folder with no profile directory holds no profile records Git could publish, so a selection read sees no profile (CAI-4438).
	async #authoringRoot(selectionRead: true): Promise<string | undefined>;
	async #authoringRoot(selectionRead?: false): Promise<string>;
	async #authoringRoot(selectionRead = false): Promise<string | undefined> {
		const root = await assertWriteAuthorized(this.#root, this.#env).catch((error: unknown) => {
			if (!(error instanceof CorpusWriteRefusedError)) throw new AgentProfileError("IO", "Could not authorize the corpus folder");
			if (error.reason === "NO_CANONICAL_CONFIG") throw new AgentProfileError("MISSING", "Canonical corpus configuration is unavailable");
			throw new AgentProfileError("UNSAFE", "Corpus folder is not authorized for agent profiles");
		});
		const git = await metadata(join(root, ".git")) !== undefined
			|| (await metadata(join(root, "HEAD")) !== undefined && await metadata(join(root, "objects")) !== undefined);
		if (git && !(selectionRead && await metadata(join(root, AGENT_PROFILE_DIRECTORY)) === undefined)) {
			throw new AgentProfileError("UNSAFE", "Agent profiles require a corpus folder without Git metadata");
		}
		const info = await metadata(root);
		if (info === undefined || !info.isDirectory()) throw new AgentProfileError("UNSAFE", "Corpus folder is unavailable");
		return git ? undefined : root;
	}

	async #readState(root: string, check: ProfileStorageCheck): Promise<ProfileState | undefined> {
		const directory = join(root, AGENT_PROFILE_DIRECTORY);
		if (!await privateDirectory(directory, check)) return undefined;
		const file = await readProfileFile(join(directory, STATE_FILE), STATE_BYTES, check);
		if (file === undefined && (await this.#proposalNames(root, check)).length > 0) {
			throw new AgentProfileError("INVALID", "Profile proposals have no approved state");
		}
		return file === undefined ? undefined : decodeState(file.bytes);
	}

	async #proposalFile(root: string, digest: string, check: ProfileStorageCheck): Promise<ProfileFile | undefined> {
		const directory = join(root, AGENT_PROFILE_DIRECTORY);
		if (!await privateDirectory(directory, check) || !await privateDirectory(join(directory, PROPOSALS), check)) return undefined;
		return readProfileFile(join(directory, PROPOSALS, digest + ".json"), PROPOSAL_RECORD_BYTES, check, true);
	}

	async #loadProposal(root: string, digest: string, check: ProfileStorageCheck): Promise<ProfileProposal> {
		const file = await this.#proposalFile(root, digest, check);
		if (file === undefined) throw new AgentProfileError("MISSING", "Proposal not found");
		if (expiredProposal(file.modifiedAt, Date.now())) throw new AgentProfileError("MISSING", "Profile draft expired.");
		return decodeProposal(file.bytes, digest).proposal;
	}

	async #proposalNames(root: string, check: ProfileStorageCheck): Promise<string[]> {
		const directory = join(root, AGENT_PROFILE_DIRECTORY, PROPOSALS);
		if (!await privateDirectory(join(root, AGENT_PROFILE_DIRECTORY), check) || !await privateDirectory(directory, check)) return [];
		const names = await readdir(directory).catch(() => {
			throw new AgentProfileError("IO", "Could not list profile proposals");
		});
		return names.filter((name) => /^[a-f0-9]{64}\.json$/u.test(name));
	}

	async *#proposalRecords(root: string, check: ProfileStorageCheck) {
		for (const name of await this.#proposalNames(root, check)) {
			const digest = name.slice(0, -5);
			const file = await this.#proposalFile(root, digest, check);
			if (file === undefined) continue;
			yield {name, digest, modifiedAt: file.modifiedAt, size: file.bytes.length, ...decodeProposal(file.bytes, digest)};
		}
	}

	async #proposalBudget(root: string, incoming: ProfileProposal, origin: ProposalOrigin, now: number, check: ProfileStorageCheck) {
		const budget = {count: 0, bytes: 0, laneCount: 0, retry: undefined as string | undefined, obsolete: [] as string[]};
		const files = JSON.stringify(incoming.files);
		for await (const record of this.#proposalRecords(root, check)) {
			if (!sameHead(record.proposal.base, incoming.base) || expiredProposal(record.modifiedAt, now)) {
				budget.obsolete.push(record.name);
				continue;
			}
			budget.count += 1;
			budget.bytes += record.size;
			if (record.proposal.author !== incoming.author) continue;
			if (record.origin !== "host") budget.laneCount += 1;
			if ((record.origin === undefined || record.origin === origin)
				&& record.proposal.diff === incoming.diff && JSON.stringify(record.proposal.files) === files) {
				budget.retry ??= record.digest;
			}
		}
		return budget;
	}

	#checkProposalBudget(budget: {count: number; bytes: number; laneCount: number}, origin: ProposalOrigin, addedBytes: number): void {
		if (origin === "lane" && budget.laneCount >= MAX_LANE_DRAFTS) {
			throw new AgentProfileError("LIMIT", "Profile lane draft limit reached.");
		}
		if (budget.count >= MAX_PENDING_PROPOSALS) throw new AgentProfileError("LIMIT", "Profile proposal limit reached");
		if (budget.bytes + addedBytes > MAX_PENDING_BYTES) throw new AgentProfileError("LIMIT", "Profile proposal storage limit reached");
	}

	async #prune(root: string, names: readonly string[]): Promise<void> {
		if (names.length === 0) return;
		const authorizedRoot = await assertWriteAuthorized(root, this.#env);
		for (const name of names) {
			await unlink(join(authorizedRoot, AGENT_PROFILE_DIRECTORY, PROPOSALS, name));
		}
	}

	async #pruneObsolete(root: string, head: AgentProfileHead, check: ProfileStorageCheck): Promise<void> {
		const obsolete: string[] = [];
		const now = Date.now();
		for await (const record of this.#proposalRecords(root, check)) {
			if (!sameHead(record.proposal.base, head) || expiredProposal(record.modifiedAt, now)) obsolete.push(record.name);
		}
		await check.settle();
		await this.#prune(root, obsolete);
	}

	async #cleanTemporaryFiles(root: string, check: ProfileStorageCheck): Promise<void> {
		const authorizedRoot = await assertWriteAuthorized(root, this.#env);
		const directory = join(authorizedRoot, AGENT_PROFILE_DIRECTORY);
		if (!await privateDirectory(directory, check)) return;
		const candidates: string[] = [];
		for (const parent of [directory, join(directory, PROPOSALS)]) {
			if (!await privateDirectory(parent, check)) continue;
			for (const name of await readdir(parent)) {
				if (!TEMPORARY_PROFILE_FILE.test(name)) continue;
				const path = join(parent, name);
				const info = await metadata(path);
				if (info?.isFile() && (process.platform === "win32" || privateObject(info))) candidates.push(path);
			}
		}
		await check.settle();
		const privacy = check.privacy;
		// Temporary files that are not private are left in place, as on POSIX; one batch judges them all.
		const removable = privacy === undefined ? candidates
			: (await Promise.all(candidates.map(async (path) => await privacy.judge(path, "file").catch(() => false) ? [path] : []))).flat();
		for (const path of removable) {
			await unlink(path);
			await syncPublishedDirectories(path, authorizedRoot, []);
		}
	}

	async #mutate<TResult>(
		plan: (root: string, state: ProfileState | undefined, check: ProfileStorageCheck) => Promise<WritePlan<TResult>>,
		{planBeforeLock = true, approval}: {planBeforeLock?: boolean; approval?: ProfileApproval} = {},
	): Promise<TResult> {
		const root = await this.#authoringRoot();
		const rootBefore = await metadata(root);
		const check = this.#check();
		if (planBeforeLock) {
			await plan(root, await this.#readState(root, check), check);
			await check.settle();
		}
		return this.#withWriterLock(root, rootBefore, check, async () => {
			const current = await plan(root, await this.#readState(root, check), check);
			await check.settle();
			await this.#cleanTemporaryFiles(root, check);
			if (current.pruneBefore !== undefined) await this.#prune(root, current.pruneBefore);
			for (const record of current.records) await this.#persist(root, record, check, approval);
			if (current.resyncProposal !== undefined) {
				const profile = join(root, AGENT_PROFILE_DIRECTORY);
				const proposals = join(profile, PROPOSALS);
				await syncPublishedDirectories(join(proposals, current.resyncProposal + ".json"), root, [profile, proposals])
					.catch(() => { throw new WriteError("DURABILITY_UNCONFIRMED", "Profile proposal durability could not be confirmed"); });
			}
			if (current.pruneAfter !== undefined) {
				await this.#pruneObsolete(root, current.pruneAfter, check).catch(() => this.#warn("Profile proposal cleanup deferred"));
			}
			return current.result;
		}, "Profile commit completed, lock release unconfirmed").catch((error: unknown) => {
			if (error instanceof AgentProfileError || (error instanceof WriteError && error.code === "DURABILITY_UNCONFIRMED")) throw error;
			if (error instanceof CorpusWriteLockError && error.code === "BUSY") {
				throw new AgentProfileError("BUSY", "Profile writer is busy");
			}
			throw new AgentProfileError("IO", "Could not write profile storage");
		});
	}

	#check(): ProfileStorageCheck {
		return new ProfileStorageCheck(this.#privacy);
	}

	async #withWriterLock<TResult>(
		root: string, rootBefore: BigIntStats | undefined, check: ProfileStorageCheck, operation: () => Promise<TResult>, releaseWarning: string,
	): Promise<TResult> {
		if (process.platform === "win32" && check.privacy === undefined) {
			throw new AgentProfileError("UNSAFE", "Agent profile storage requires verified Windows permissions");
		}
		const lockPath = await verifiedLockPath(root, resolveCorpusWriteLockPath(this.#env), check);
		await check.settle();
		await prepareProfileLockFile(lockPath, check.privacy);
		await verifiedLockPath(root, lockPath, check, true);
		await check.settle();
		const lock = new NodeCorpusWriteLock({databasePath: lockPath, busyTimeoutMs: 0});
		return withCorpusWriteLock(lock, "agent-profile", async () => {
			const writingRoot = await this.#authoringRoot();
			const rootAfter = await metadata(writingRoot);
			if (writingRoot !== root || rootBefore === undefined || rootAfter?.dev !== rootBefore.dev || rootAfter.ino !== rootBefore.ino) {
				throw new AgentProfileError("CONFLICT", "Corpus folder changed");
			}
			return operation();
		}, () => this.#warn(releaseWarning));
	}

	#warn(message: string): void {
		process.stderr.write(`[cairn] ${message}\n`);
	}

	async #persist(root: string, record: RecordWrite, check: ProfileStorageCheck, approval?: ProfileApproval): Promise<void> {
		const authorizedRoot = await assertWriteAuthorized(root, this.#env);
		const directory = join(authorizedRoot, AGENT_PROFILE_DIRECTORY);
		const destination = join(directory, record.name);
		const parent = dirname(destination);
		const createdDirectories: string[] = [];
		for (const path of new Set([directory, parent])) {
			if (await privateDirectory(path, check)) continue;
			await check.settle();
			if (check.privacy === undefined) await mkdir(path, {mode: PRIVATE_DIRECTORY});
			else await check.privacy.createPrivateDirectory(path);
			createdDirectories.push(path);
		}
		await check.settle();
		const temporary = join(parent, `.profile-${randomUUID()}.tmp`);
		let committed = false;
		try {
			const handle = await open(temporary, "wx", PRIVATE_FILE);
			try {
				await handle.chmod(PRIVATE_FILE);
				await handle.writeFile(record.content);
				await handle.sync();
			} finally {
				await handle.close();
			}
			if (record.createOnly) {
				await link(temporary, destination);
				committed = true;
				await unlink(temporary);
			} else {
				if (approval !== undefined) {
					const latest = await this.#readState(authorizedRoot, check);
					await check.settle();
					this.#expect(approval.head, latest);
					if (approval.isLive() !== true) throw new AgentProfileError("FORBIDDEN", "Profile operator sign-in expired.");
				}
				// Keep the final approval check and publication in the same turn under the writer lock.
				renameSync(temporary, destination);
				committed = true;
			}
			await syncPublishedDirectories(destination, authorizedRoot, createdDirectories);
		} catch (error) {
			if (committed) throw new WriteError("DURABILITY_UNCONFIRMED", "Profile commit durability could not be confirmed");
			if (error instanceof AgentProfileError) throw error;
			throw new AgentProfileError("IO", "Could not commit profile record");
		} finally {
			await unlink(temporary).catch((error: unknown) => {
				if (!missing(error)) this.#warn("Profile temporary file cleanup deferred");
			});
		}
	}
}
