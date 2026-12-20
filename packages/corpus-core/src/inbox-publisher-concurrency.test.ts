import {createHash} from "node:crypto";
import {existsSync} from "node:fs";
import {mkdir, mkdtemp, open, readFile, realpath, rm, stat, unlink, writeFile} from "node:fs/promises";
import filesystem from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {Worker} from "node:worker_threads";
import {canonicalCorpusResource, type CorpusDocumentReplacer} from "@cairn/core";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {NodeCorpusWriteLock} from "./corpus-write-lock-node.ts";
import {parseInboxEntry, promoteInboxEntry, PromoteStaleError, ResearchStoreAbsentError, type InboxEntry, type StorageAdapter} from "./inbox/index.ts";
import {lockedInboxReplacer, promoteInbox, runInboxPromotion as runTurn} from "./inbox-publisher.ts";
import * as queue from "./inbox-promotion-queue.ts";
import {withDocumentWriteLock} from "./publish-policy.ts";
import {scanForSecrets} from "./secret-scan.ts";
import {aidbUpdate} from "./update.ts";

const LIVE = "_global/personal/proj/notes.md";
const ORIGINAL = "# Notes\n\nfirst line\noriginal second line\n";
const FIRST = "# Notes\n\nfirst line\nfirst proposed second line\n";
const SECOND = "# Notes\n\nfirst line\nsecond proposed second line\n";
const noResearchStore = {read: () => Promise.reject(new ResearchStoreAbsentError("absent test store"))};
let scratch: string;
let root: string;

function barrier() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => { release = resolve; });
	return {promise, release};
}

function hash(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

async function put(relative: string, content: string): Promise<string> {
	const absolute = join(root, relative);
	await mkdir(dirname(absolute), {recursive: true});
	await writeFile(absolute, content);
	return absolute;
}

async function expectGone(path: string): Promise<void> {
	await expect(readFile(path)).rejects.toMatchObject({code: "ENOENT"});
}

async function stagedEntry(name: string, body: string, base = ORIGINAL): Promise<{entry: InboxEntry; bytes: string}> {
	const bytes = `---\ninbox_op: update\nupdates_path: ${LIVE}\nbase_sha256: ${hash(base)}\n---\n${body}`;
	const path = await put(`_inbox/${name}.md`, bytes);
	await expect(expectGone(path)).rejects.toThrow();
	const entry = parseInboxEntry(path, bytes, 0, root, LIVE);
	if (entry === null) throw new Error("the staged update fixture did not parse");
	return {entry, bytes};
}

function filesystemStorage(beforeLiveRead: (bytes: string) => Promise<void> = () => Promise.resolve()): StorageAdapter {
	return {
		async readText(path) {
			const bytes = await readFile(path, "utf8");
			if (resolve(path) === resolve(root, LIVE)) await beforeLiveRead(bytes);
			return bytes;
		},
		writeText: (path, content) => writeFile(path, content),
		async writeTextNew(path, content) {
			const handle = await open(path, "wx");
			try { await handle.writeFile(content); } finally { await handle.close(); }
		},
		exists: (path) => Promise.resolve(existsSync(path)),
		list: () => Promise.resolve([]),
		remove: (path) => unlink(path),
	};
}

const testReplacer: CorpusDocumentReplacer = {
	replace(root, relativePath, expected, next) {
		return withDocumentWriteLock(relativePath, () => lockedInboxReplacer.replace(root, relativePath, expected, next),
			(error) => { throw error; });
	},
};

function promote(entry: InboxEntry, storage = filesystemStorage(), replacer = testReplacer) {
	return promoteInboxEntry(storage, entry, root, {secretScan: scanForSecrets, researchEvidenceReader: noResearchStore, replacer});
}

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-promotion-concurrency-")));
	root = join(scratch, "authoring");
	await mkdir(root);
	vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(scratch, "lock.db"));
	await authorizeRoot(root);
	await put(LIVE, ORIGINAL);
});

afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	vi.unstubAllEnvs();
	await rm(scratch, {recursive: true, force: true});
});

it.each([[FIRST, SECOND], [SECOND, FIRST]])("(a) synthetic same-base proposals have one byte-exact winner and a stale retained loser (%#)", async (winner, loser) => {
	const first = await stagedEntry("first", winner);
	const second = await stagedEntry("second", loser);
	const entered = barrier();
	const release = barrier();
	const events: string[] = [];
	const firstTurn = runTurn(async () => {
		events.push("first:entered");
		entered.release();
		await release.promise;
		const result = await promote(first.entry);
		events.push("first:finished");
		return result;
	});
	await entered.promise;
	events.push("second:submitted");
	const secondTurn = runTurn(() => {
		events.push("second:entered");
		return promote(second.entry);
	});
	const settlements = Promise.allSettled([firstTurn, secondTurn]);
	release.release();
	const outcomes = await settlements;
	expect(outcomes[0].status).toBe("fulfilled");
	expect(outcomes[1].status).toBe("rejected");
	if (outcomes[1].status === "rejected") expect(outcomes[1].reason).toBeInstanceOf(PromoteStaleError);
	expect(events).toEqual(["first:entered", "second:submitted", "first:finished", "second:entered"]);
	expect(await readFile(join(root, LIVE), "utf8")).toBe(`---\n\n---\n${winner}`);
	await expectGone(first.entry.path);
	expect(await readFile(second.entry.path, "utf8")).toBe(second.bytes);
});

it("(b) the production locked comparison refuses a live edit after the outer base read", async () => {
	const staged = `---\ninbox_op: update\nupdates_path: ${LIVE}\nbase_sha256: ${hash(ORIGINAL)}\n---\n${FIRST}`;
	const stagedPath = await put(`_inbox/${LIVE}`, staged);
	const livePath = join(root, LIVE);
	const read = filesystem.readFile;
	const intercept = vi.spyOn(filesystem, "readFile").mockImplementation(async (...args) => {
		const bytes = await read(...args);
		if (args[0] === livePath) {
			intercept.mockRestore();
			syncBuiltinESMExports();
			await put(LIVE, SECOND);
		}
		return bytes;
	});
	syncBuiltinESMExports();
	await expect(promoteInbox(root, stagedPath, {researchEvidenceReader: noResearchStore})).rejects.toBeInstanceOf(PromoteStaleError);
	expect(await readFile(livePath, "utf8")).toBe(SECOND);
	expect(await readFile(stagedPath, "utf8")).toBe(staged);
});

it("(d) a throwing promotion releases its turn to an already queued valid promotion", async () => {
	const stale = await stagedEntry("stale", FIRST, "a different base");
	const valid = await stagedEntry("valid", SECOND);
	const entered = barrier();
	const release = barrier();
	const events: string[] = [];
	let refusal: unknown;
	const first = runTurn(async () => {
		events.push("stale:entered");
		entered.release();
		await release.promise;
		try {
			return await promote(stale.entry);
		} catch (error) {
			refusal = error;
			throw error;
		} finally {
			events.push("stale:finished");
		}
	});
	const settlements = Promise.allSettled([first]);
	await entered.promise;
	events.push("valid:submitted");
	const second = runTurn(async () => {
		events.push("valid:entered");
		const result = await promote(valid.entry);
		events.push("valid:finished");
		return result;
	});
	release.release();
	const [firstOutcome] = await settlements;
	await second;
	expect(firstOutcome.status).toBe("rejected");
	if (firstOutcome.status === "rejected") {
		expect(firstOutcome.reason).toBeInstanceOf(PromoteStaleError);
		expect(firstOutcome.reason).toBe(refusal);
	}
	expect(events).toEqual(["stale:entered", "valid:submitted", "stale:finished", "valid:entered", "valid:finished"]);
	expect(await readFile(stale.entry.path, "utf8")).toBe(stale.bytes);
	expect(await readFile(join(root, LIVE), "utf8")).toBe(`---\n\n---\n${SECOND}`);
	const result = {reset: true};
	await expect(runTurn(() => result)).resolves.toBe(result);
});

it("(e) the second public promotion enters only after the first final topic operation", async () => {
	const firstPath = await put("_inbox/first.md", "---\ninbox_topics: beta\n---\n# First\n");
	const secondPath = await put("_inbox/second.md", "---\ninbox_topics: alpha\n---\n# Second\n");
	await put("_topics/alpha.md", "---\ntitle: Alpha\ndocs: []\ntickets: []\n---\nTopic body\n");
	await put("_topics/beta.md", "---\ntitle: Beta\ndocs: []\ntickets: []\n---\nTopic body\n");
	const topicLocked = barrier();
	const release = barrier();
	const events: string[] = [];
	const actualTurn = queue.runInboxPromotion;
	let turns = 0;
	vi.spyOn(queue, "runInboxPromotion").mockImplementation((turn) => {
		turns += 1;
		const label = turns === 1 ? "first" : "second";
		events.push(`${label}:enqueued`);
		return actualTurn(() => {
			events.push(`${label}:entered`);
			return turn();
		});
	});
	const actualLock = new NodeCorpusWriteLock();
	const acquire = actualLock.acquire.bind(actualLock);
	vi.spyOn(NodeCorpusWriteLock.prototype, "acquire").mockImplementation(async (resource) => {
		const handle = await acquire(resource);
		if (resource !== "_topics/alpha.md" && resource !== "_topics/beta.md") return handle;
		if (events.includes("first:topic-locked")) return handle;
		events.push("first:topic-locked");
		topicLocked.release();
		await release.promise;
		const releaseHandle = handle.release.bind(handle);
		handle.release = async () => {
			await releaseHandle();
			events.push("first:topic-complete");
		};
		return handle;
	});
	const first = promoteInbox(root, firstPath, {researchEvidenceReader: noResearchStore});
	await topicLocked.promise;
	const second = promoteInbox(root, secondPath, {researchEvidenceReader: noResearchStore});
	release.release();
	const results = await Promise.all([first, second]);
	expect(events).toEqual(["first:enqueued", "first:entered", "first:topic-locked", "second:enqueued", "first:topic-complete", "second:entered"]);
	expect(results.map((result) => result.topics.applied)).toEqual([["beta"], ["alpha"]]);
	for (const result of results) expect(result.topics).toMatchObject({skipped: [], failed: []});
	const manifest = await readFile(join(root, "_topics/alpha.md"), "utf8");
	expect(manifest).not.toContain("first.md");
	expect(await readFile(join(root, "_topics/beta.md"), "utf8")).toContain("first.md");
	expect(manifest).toContain("second.md");
	await expectGone(firstPath);
	await expectGone(secondPath);
});

function competingPublisher(operation: "edit" | "discard", path: string) {
	const worker = new Worker(`
		const {parentPort, workerData} = require("node:worker_threads");
		const {DatabaseSync} = require("node:sqlite");
		const {operation, root, path, modules, relativePath} = workerData;
		(async () => {
			if (operation === "discard") {
				const exec = DatabaseSync.prototype.exec;
				DatabaseSync.prototype.exec = function (sql) {
					if (sql === "BEGIN IMMEDIATE") parentPort.postMessage({lockAttempt: true});
					return exec.call(this, sql);
				};
				const {discardInbox} = await import(modules.inbox);
				await discardInbox(root, path);
			} else {
				const {aidbUpdate} = await import(modules.update);
				await aidbUpdate({aidbRoot: root, relativePath, mode: "replace", content: "# Competing edit\\n", source: "mcp:race"});
			}
		})().then(() => parentPort.postMessage({code: "committed"}), (error) => {
			if (typeof error.code !== "string") throw error;
			parentPort.postMessage({code: error.code});
		});
	`, {eval: true, execArgv: ["--experimental-transform-types"], workerData: {
		operation, root, path, relativePath: `_inbox/${LIVE}`,
		modules: {inbox: new URL("./inbox-publisher.ts", import.meta.url).href, update: new URL("./update.ts", import.meta.url).href},
	}});
	const lockAttempt = barrier();
	const outcome = new Promise<string>((resolve, reject) => {
		worker.on("message", (message: {lockAttempt?: true; code?: string}) => {
			if (message.lockAttempt) lockAttempt.release();
			if (message.code) resolve(message.code);
		});
		worker.once("error", reject);
		worker.once("exit", (status) => reject(new Error(`Competing publisher exited before reporting its outcome (${status})`)));
	});
	return {outcome, waitingOrDone: Promise.race([lockAttempt.promise, outcome])};
}

it("refuses to promote an older snapshot after a staged edit lands", async () => {
	const stagedPath = await put(`_inbox/${LIVE}`, `---\ninbox_op: update\nupdates_path: ${LIVE}\nbase_sha256: ${hash(ORIGINAL)}\n---\n${FIRST}`);
	const livePath = join(root, LIVE);
	const read = filesystem.readFile;
	let edited: string | undefined;
	vi.spyOn(filesystem, "readFile").mockImplementation(async (...args) => {
		const bytes = await read(...args);
		if (args[0] === livePath && edited === undefined) edited = await competingPublisher("edit", stagedPath).outcome;
		return bytes;
	});
	syncBuiltinESMExports();

	const outcome = await promoteInbox(root, stagedPath, {researchEvidenceReader: noResearchStore}).catch((error: unknown) => error);
	expect(edited).toBe("committed");
	expect(outcome).toMatchObject({code: "STAGED_DOC_CONFLICT"});
	expect(await readFile(livePath, "utf8")).toBe(ORIGINAL);
	expect(await readFile(stagedPath, "utf8")).toContain("# Competing edit");
});

it("refuses a discard overtaken by a staged rename without resurrecting a discarded file", async () => {
	const stagedPath = await put(`_inbox/${LIVE}`, FIRST);
	const rename = filesystem.rename;
	let discarder: ReturnType<typeof competingPublisher> | undefined;
	vi.spyOn(filesystem, "rename").mockImplementation(async (source, destination) => {
		if (destination === stagedPath && discarder === undefined) {
			discarder = competingPublisher("discard", stagedPath);
			await discarder.waitingOrDone;
		}
		await rename(source, destination);
	});
	syncBuiltinESMExports();

	await aidbUpdate({aidbRoot: root, relativePath: `_inbox/${LIVE}`, mode: "replace", content: SECOND, source: "mcp:race"});
	expect(await discarder?.outcome).toBe("STAGED_DOC_CONFLICT");
	expect(await readFile(stagedPath, "utf8")).toContain(SECOND.trim());
});

it("keeps a topic proposal when a seed becomes live before its promotion commits", async () => {
	const seed = "seed.md";
	const seedPath = join(root, seed);
	const topicPath = await put("_inbox/_topics/race.md", "---\ntitle: Race\ndocs:\n  - seed.md\ntickets: []\ninbox_op: create-topic\n---\n");
	const statBefore = filesystem.stat;
	const intercept = vi.spyOn(filesystem, "stat").mockImplementation(async (...args: Parameters<typeof stat>) => {
		if (args[0] !== seedPath) return statBefore(...args);
		intercept.mockRestore();
		syncBuiltinESMExports();
		try {
			return await statBefore(...args);
		} finally {
			await withDocumentWriteLock(seed, () => put(seed, "# Seed\n"), (error) => { throw error; });
		}
	});
	syncBuiltinESMExports();
	await expect(promoteInbox(root, topicPath)).rejects.toMatchObject({code: "STAGED_DOC_CONFLICT"});
	await expectGone(join(root, "_topics/race.md"));
	await expect(readFile(topicPath, "utf8")).resolves.toContain(seed);
	const result = await promoteInbox(root, topicPath);
	await expect(readFile(result.dest, "utf8")).resolves.toContain(seed);
});

it("(f) a malformed topic reports a failure after the document has landed", async () => {
	const path = await put("_inbox/topic-failure.md", "---\ninbox_topics: broken\n---\n# Promoted\n");
	const malformed = "this is not a topic manifest\n";
	await put("_topics/broken.md", malformed);
	expect(await readFile(path, "utf8")).toContain("# Promoted");
	const result = await promoteInbox(root, path, {researchEvidenceReader: noResearchStore});
	expect(result.topics).toEqual({applied: [], skipped: [], failed: ["broken"]});
	expect(result.stagedCleanupFailed).toBe(false);
	expect(await readFile(result.dest, "utf8")).toBe("---\n\n---\n# Promoted\n");
	expect(await readFile(join(root, "_topics/broken.md"), "utf8")).toBe(malformed);
	await expectGone(path);
});

it("(g) the unqueued non-locking oracle control exposes two landings from one base", async () => {
	const first = await stagedEntry("oracle-first", FIRST);
	const second = await stagedEntry("oracle-second", SECOND);
	const bothRead = barrier();
	const firstWritten = barrier();
	let reads = 0;
	const events: string[] = [];
	const storage = filesystemStorage(async (bytes) => {
		expect(bytes).toBe(ORIGINAL);
		reads += 1;
		events.push(`base-read:${reads}`);
		if (reads === 2) bothRead.release();
		await bothRead.promise;
	});
	const unguarded = (label: "first" | "second"): CorpusDocumentReplacer => ({
		async replace(authoringRoot, relative, expected, next) {
			expect(expected).toBe(hash(ORIGINAL));
			if (label === "second") await firstWritten.promise;
			await writeFile(join(authoringRoot, relative), next);
			events.push(`${label}:written`);
			if (label === "first") firstWritten.release();
			return {status: "replaced", resource: canonicalCorpusResource(relative), releaseFailed: false, releaseError: null};
		},
	});
	const results = await Promise.all([promote(first.entry, storage, unguarded("first")), promote(second.entry, storage, unguarded("second"))]);
	expect(results.map((result) => result.stagedCleanupFailed)).toEqual([false, false]);
	expect(events).toEqual(["base-read:1", "base-read:2", "first:written", "second:written"]);
	expect(await readFile(join(root, LIVE), "utf8")).toBe(`---\n\n---\n${SECOND}`);
	await expectGone(first.entry.path);
	await expectGone(second.entry.path);
});
