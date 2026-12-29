import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {afterEach, describe, expect, it, vi} from "vitest";
import {chunkDoc} from "./chunk.ts";
import {clearCorpusCache, type Corpus} from "./corpus.ts";
import {
	corpusBodyIdentity,
	createKeptSearchStore,
	searchQueueFullText,
	type KeptSearchBackgroundErrorSource,
	type KeptSearchRunResult,
	type KeptSearchStore,
	type KeptSearchTimer,
} from "./kept-bridge-search.ts";
import type {SuggestBridgesResult} from "./read.ts";
import {registerCorpusTools} from "./register-tools.ts";
import {closeVecStore, hashChunk, putVectors} from "./vec-store.ts";

function deferred<Value>() {
	let resolve!: (value: Value) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<Value>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
	return {promise, resolve, reject};
}

class SteppedClock implements KeptSearchTimer {
	public nowMs: number;
	private nextId = 1;
	private readonly entries = new Map<number, {fireAt: number; callback: () => void}>();

	public constructor(startIso = "2026-12-29T00:00:00.000Z") { this.nowMs = Date.parse(startIso); }
	public setTimeout(callback: () => void, delayMs: number): number {
		const handle = this.nextId++;
		this.entries.set(handle, {fireAt: this.nowMs + delayMs, callback});
		return handle;
	}
	public clearTimeout(handle: unknown): void { this.entries.delete(Number(handle)); }

	public advance(deltaMs: number): void {
		this.nowMs += deltaMs;
		for (;;) {
			let nextHandle: number | undefined;
			let nextFireAt = Number.POSITIVE_INFINITY;
			for (const [handle, entry] of this.entries) {
				if (entry.fireAt <= this.nowMs && entry.fireAt < nextFireAt) { nextFireAt = entry.fireAt; nextHandle = handle; }
			}
			if (nextHandle === undefined) break;
			const scheduled = this.entries.get(nextHandle);
			this.entries.delete(nextHandle);
			scheduled?.callback();
		}
	}
}

async function flush(): Promise<void> { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }

function askBridge(
	store: KeptSearchStore<string>,
	args: Readonly<Record<string, unknown>>,
	run: () => Promise<KeptSearchRunResult<string>>,
	options: {
		corpusRoot?: string;
		signal?: AbortSignal;
		checkCorpusId?: () => Promise<number | undefined>;
	} = {},
) {
	return store.call({
		corpusRoot: options.corpusRoot ?? "/corpus-a",
		tool: "aidb_suggest_bridges",
		args,
		signal: options.signal,
		checkCorpusId: options.checkCorpusId ?? (() => Promise.resolve(1)),
		run,
	});
}

async function completeSlowSearch(
	clock: SteppedClock,
	store: KeptSearchStore<string>,
	value: string,
	options: {corpusRoot?: string; corpusId?: number; args?: Readonly<Record<string, unknown>>} = {},
): Promise<number> {
	const scan = deferred<KeptSearchRunResult<string>>();
	const pending = askBridge(store, options.args ?? {}, () => scan.promise, {
		corpusRoot: options.corpusRoot,
		checkCorpusId: () => Promise.resolve(options.corpusId ?? 1),
	});
	await flush();
	clock.advance(20_000);
	expect(await pending).toEqual({status: "searching"});
	scan.resolve({value, corpusId: options.corpusId ?? 1, cacheable: true});
	await flush();
	return clock.nowMs;
}

describe("KeptSearchStore", () => {
	it("answers still searching after 20 s and returns the kept result when asked again", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		const scan = deferred<KeptSearchRunResult<string>>();
		let starts = 0;

		const firstCall = askBridge(store, {}, () => { starts++; return scan.promise; });
		await flush();
		clock.advance(20_000);
		expect(await firstCall).toEqual({status: "searching"});

		clock.advance(40_000);
		scan.resolve({value: "bridge-result", corpusId: 1, cacheable: true});
		await flush();

		const secondCall = await askBridge(store, {}, () => { starts++; return Promise.resolve({value: "unexpected", corpusId: 1, cacheable: true}); });
		expect(starts).toBe(1);
		expect(secondCall).toEqual({status: "result", value: "bridge-result", madeAt: Date.parse("2026-12-29T00:01:00.000Z"), corpusUnchanged: true});
	});

	it("reuses an active search for the same tool and arguments without starting a second run", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		const scan = deferred<KeptSearchRunResult<string>>();
		let starts = 0;
		const run = () => { starts++; return scan.promise; };

		const first = askBridge(store, {limit: 20}, run);
		const second = askBridge(store, {limit: 20, relative_path: undefined}, run);
		await flush();
		expect(starts).toBe(1);

		clock.advance(5_000);
		scan.resolve({value: "shared-result", corpusId: 1, cacheable: true});
		const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
		expect(firstOutcome).toEqual({status: "result", value: "shared-result", madeAt: clock.nowMs, corpusUnchanged: true});
		expect(secondOutcome).toEqual(firstOutcome);
		expect(starts).toBe(1);
	});

	it("keeps a running search alive when the caller cancels", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		const scan = deferred<KeptSearchRunResult<string>>();
		const controller = new AbortController();
		let starts = 0;

		const canceledCall = askBridge(store, {}, () => { starts++; return scan.promise; }, {signal: controller.signal});
		await flush();
		controller.abort(new Error("client disconnected"));
		await expect(canceledCall).rejects.toThrow("client disconnected");

		clock.advance(30_000);
		scan.resolve({value: "finished-after-cancel", corpusId: 1, cacheable: true});
		await flush();

		const followUp = await askBridge(store, {}, () => { starts++; return Promise.resolve({value: "second", corpusId: 1, cacheable: true}); });
		expect(starts).toBe(1);
		expect(followUp).toEqual({status: "result", value: "finished-after-cancel", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("queues other arguments one at a time up to the wait cap and tells one more", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		const gates = new Map<number, ReturnType<typeof deferred<KeptSearchRunResult<string>>>>();
		const startedLimits: number[] = [];
		const askLimit = (limit: number) => askBridge(store, {limit}, () => {
			startedLimits.push(limit);
			const gate = deferred<KeptSearchRunResult<string>>();
			gates.set(limit, gate);
			return gate.promise;
		});

		const active = askLimit(10);
		await flush();
		const queuedCalls = Array.from({length: 3}, (_unused, idx) => askLimit(20 + idx));
		// Asking again for an already-queued key joins it without consuming another slot.
		const duplicateQueued = askLimit(20);
		expect(await askLimit(99)).toEqual({status: "queue-full"});
		expect(searchQueueFullText()).toBe("Search queue is full. Ask again in a few minutes.");
		expect(startedLimits).toEqual([10]);

		clock.advance(20_000);
		expect(await active).toEqual({status: "searching"});
		expect(await duplicateQueued).toEqual({status: "searching"});
		for (const queuedCall of queuedCalls) expect(await queuedCall).toEqual({status: "searching"});

		gates.get(10)?.resolve({value: "done-10", corpusId: 1, cacheable: true});
		await flush();
		expect(startedLimits).toEqual([10, 20]);

		// Let limit 20 run for 20 s so it qualifies as a slow kept result.
		clock.advance(20_000);
		gates.get(20)?.resolve({value: "done-20", corpusId: 1, cacheable: true});
		await flush();
		expect(startedLimits).toEqual([10, 20, 21]);
		expect(await askLimit(20)).toEqual({status: "result", value: "done-20", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("drops a finished result after 60 minutes so the next ask searches again", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		let starts = 0;
		const slowScan = deferred<KeptSearchRunResult<string>>();

		const firstCall = askBridge(store, {}, () => { starts++; return slowScan.promise; });
		await flush();
		clock.advance(20_000);
		expect(await firstCall).toEqual({status: "searching"});
		slowScan.resolve({value: "run-1", corpusId: 1, cacheable: true});
		await flush();
		const madeAt = clock.nowMs;

		const runAgain = () => { starts++; return Promise.resolve({value: `run-${starts}`, corpusId: 1, cacheable: true}); };
		clock.advance(60 * 60_000 - 1);
		expect(await askBridge(store, {}, runAgain)).toEqual({status: "result", value: "run-1", madeAt, corpusUnchanged: true});
		expect(starts).toBe(1);

		clock.advance(1);
		expect(await askBridge(store, {}, runAgain)).toEqual({status: "result", value: "run-2", madeAt: clock.nowMs, corpusUnchanged: true});
		expect(starts).toBe(2);
	});

	it("does not keep a fast result, keeps a 20 s result, and delivers a queued fast result once", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});

		// Fast run (< 20 s) while a caller waits is returned and not cached for the next ask.
		let fastStarts = 0;
		const runFast = () => {
			fastStarts++;
			return Promise.resolve({value: `fast-${fastStarts}`, corpusId: 1, cacheable: true});
		};
		expect(await askBridge(store, {limit: 1}, runFast)).toEqual({status: "result", value: "fast-1", madeAt: clock.nowMs, corpusUnchanged: true});
		expect(await askBridge(store, {limit: 1}, runFast)).toEqual({status: "result", value: "fast-2", madeAt: clock.nowMs, corpusUnchanged: true});
		expect(fastStarts).toBe(2);

		// Slow run (>= 20 s) stays cached; a queued fast run behind it is told once with corpusUnchanged false.
		const slowGate = deferred<KeptSearchRunResult<string>>();
		const queuedFastGate = deferred<KeptSearchRunResult<string>>();
		let slowStarts = 0;
		let queuedStarts = 0;
		const slowCall = askBridge(store, {limit: 2}, () => { slowStarts++; return slowGate.promise; });
		await flush();
		const queuedCall = askBridge(store, {limit: 3}, () => { queuedStarts++; return queuedFastGate.promise; });
		clock.advance(20_000);
		expect(await slowCall).toEqual({status: "searching"});
		expect(await queuedCall).toEqual({status: "searching"});

		slowGate.resolve({value: "slow-kept", corpusId: 1, cacheable: true});
		await flush();
		const slowMadeAt = clock.nowMs;
		// Queued search runs for only 5 s (< 20 s), after its caller already left.
		clock.advance(5_000);
		queuedFastGate.resolve({value: "queued-fast-once", corpusId: 1, cacheable: true});
		await flush();
		const queuedMadeAt = clock.nowMs;

		// Slow run stays kept across repeated asks.
		const runSlowAgain = () => { slowStarts++; return Promise.resolve({value: "unexpected", corpusId: 1, cacheable: true}); };
		expect(await askBridge(store, {limit: 2}, runSlowAgain)).toEqual({status: "result", value: "slow-kept", madeAt: slowMadeAt, corpusUnchanged: true});
		expect(await askBridge(store, {limit: 2}, runSlowAgain)).toEqual({status: "result", value: "slow-kept", madeAt: slowMadeAt, corpusUnchanged: true});
		expect(slowStarts).toBe(1);

		// Queued fast run is delivered once with its timestamp and corpusUnchanged false, then searches again.
		const runQueuedAgain = () => { queuedStarts++; return Promise.resolve({value: "queued-fresh", corpusId: 1, cacheable: true}); };
		expect(await askBridge(store, {limit: 3}, runQueuedAgain)).toEqual({
			status: "result",
			value: "queued-fast-once",
			madeAt: queuedMadeAt,
			corpusUnchanged: false,
			delayed: true,
		});
		expect(queuedStarts).toBe(1);
		expect(await askBridge(store, {limit: 3}, runQueuedAgain)).toEqual({
			status: "result",
			value: "queued-fresh",
			madeAt: clock.nowMs,
			corpusUnchanged: true,
		});
		expect(queuedStarts).toBe(2);
	});

	it("keeps a late throw for the next ask once, logs it, then searches again", async () => {
		const clock = new SteppedClock();
		const logged: {error: unknown; source: KeptSearchBackgroundErrorSource}[] = [];
		const store = createKeptSearchStore<string>({
			now: () => clock.nowMs,
			timer: clock,
			onBackgroundError: (error, source) => logged.push({error, source}),
		});
		const firstScan = deferred<KeptSearchRunResult<string>>();
		let starts = 0;

		const firstCall = askBridge(store, {}, () => { starts++; return firstScan.promise; });
		await flush();
		clock.advance(20_000);
		expect(await firstCall).toEqual({status: "searching"});

		firstScan.reject("raw failure");
		await flush();
		expect(logged).toHaveLength(1);
		expect(logged[0].source).toBe("search");
		expect((logged[0].error as Error).cause).toBe("raw failure");

		await expect(askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "unexpected", corpusId: 1, cacheable: true});
		})).rejects.toThrow("raw failure");
		expect(starts).toBe(1);

		const retry = await askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "recovered", corpusId: 1, cacheable: true});
		});
		expect(starts).toBe(2);
		expect(retry).toEqual({status: "result", value: "recovered", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("keeps a late unavailable result for the next ask once, then searches again", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		const firstScan = deferred<KeptSearchRunResult<string>>();
		let starts = 0;

		const firstCall = askBridge(store, {}, () => { starts++; return firstScan.promise; });
		await flush();
		clock.advance(20_000);
		expect(await firstCall).toEqual({status: "searching"});

		firstScan.resolve({value: "unavailable-reason", corpusId: 1, cacheable: false});
		await flush();

		const delivered = await askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "unexpected", corpusId: 1, cacheable: true});
		});
		expect(starts).toBe(1);
		expect(delivered).toEqual({status: "result", value: "unavailable-reason", madeAt: clock.nowMs, corpusUnchanged: false, delayed: true});

		const retry = await askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "now-ready", corpusId: 1, cacheable: true});
		});
		expect(starts).toBe(2);
		expect(retry).toEqual({status: "result", value: "now-ready", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("delivers a throw and an unavailable result to a waiting caller without keeping either for the next ask", async () => {
		const clock = new SteppedClock();
		const logged: {error: unknown; source: KeptSearchBackgroundErrorSource}[] = [];
		const store = createKeptSearchStore<string>({
			now: () => clock.nowMs,
			timer: clock,
			onBackgroundError: (error, source) => logged.push({error, source}),
		});
		let starts = 0;

		await expect(askBridge(store, {}, () => {
			starts++;
			return Promise.reject(new Error("boom"));
		})).rejects.toThrow("boom");
		expect(logged).toEqual([]);

		const unavailable = await askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "embedder-down", corpusId: 1, cacheable: false});
		});
		expect(starts).toBe(2);
		expect(unavailable).toEqual({status: "result", value: "embedder-down", madeAt: clock.nowMs, corpusUnchanged: false});

		const next = await askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "fresh", corpusId: 1, cacheable: true});
		});
		expect(starts).toBe(3);
		expect(next).toEqual({status: "result", value: "fresh", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("returns the kept result as may have changed when checkCorpusId returns undefined, throws, or exceeds 20 s", async () => {
		const clock = new SteppedClock();
		const logged: {error: unknown; source: KeptSearchBackgroundErrorSource}[] = [];
		const store = createKeptSearchStore<string>({
			now: () => clock.nowMs,
			timer: clock,
			onBackgroundError: (error, source) => logged.push({error, source}),
		});
		const incompleteCorpus: Corpus = {
			root: "/corpus-a",
			docs: [],
			bodies: new Map(),
			topics: [],
			coverageFailures: [{path: "/corpus-a/doc.md", operation: "readFile", reason: "EACCES"}],
		};
		expect(corpusBodyIdentity(incompleteCorpus)).toBeUndefined();

		const madeAt = await completeSlowSearch(clock, store, "saved-result");

		const whenUndefined = await askBridge(store, {}, () => Promise.reject(new Error("unused")), {
			checkCorpusId: () => Promise.resolve(undefined),
		});
		expect(whenUndefined).toEqual({status: "result", value: "saved-result", madeAt, corpusUnchanged: false});

		const checkFailure = new Error("stat failed");
		const whenThrows = await askBridge(store, {}, () => Promise.reject(new Error("unused")), {
			checkCorpusId: () => Promise.reject(checkFailure),
		});
		expect(whenThrows).toEqual({status: "result", value: "saved-result", madeAt, corpusUnchanged: false});
		expect(logged).toEqual([{error: checkFailure, source: "freshness-check"}]);

		// Check timeout uses the remaining 20 s budget from the start of the call.
		const slowCheck = deferred<number | undefined>();
		const whenSlow = askBridge(store, {}, () => Promise.reject(new Error("unused")), {checkCorpusId: () => slowCheck.promise});
		await flush();
		clock.advance(20_000);
		expect(await whenSlow).toEqual({status: "result", value: "saved-result", madeAt, corpusUnchanged: false});

		// Combined scan + slow check shares one 20 s budget: 6 s scan leaves 14 s for the check.
		const secondScan = deferred<KeptSearchRunResult<string>>();
		const secondCheck = deferred<number | undefined>();
		const combinedCall = askBridge(store, {limit: 5}, () => secondScan.promise, {checkCorpusId: () => secondCheck.promise});
		await flush();
		clock.advance(6_000);
		secondScan.resolve({value: "limit-5-result", corpusId: 2, cacheable: true});
		await flush();
		const secondMadeAt = clock.nowMs;
		clock.advance(14_000);
		expect(await combinedCall).toEqual({status: "result", value: "limit-5-result", madeAt: secondMadeAt, corpusUnchanged: false});
	});

	it("ends only the canceled call when a caller aborts during the corpus change check", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		const madeAt = await completeSlowSearch(clock, store, "saved");

		const pendingCheck = deferred<number | undefined>();
		const controller = new AbortController();
		const canceledCall = askBridge(store, {}, () => Promise.reject(new Error("unused")), {
			signal: controller.signal,
			checkCorpusId: () => pendingCheck.promise,
		});
		await flush();
		controller.abort(new Error("caller left"));
		await expect(canceledCall).rejects.toThrow("caller left");

		const nextCall = await askBridge(store, {}, () => Promise.reject(new Error("unused")), {
			checkCorpusId: () => Promise.resolve(1),
		});
		expect(nextCall).toEqual({status: "result", value: "saved", madeAt, corpusUnchanged: true});
	});

	it("separates searches and kept results by corpus folder", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		await completeSlowSearch(clock, store, "from-a", {corpusRoot: "/corpus-a", corpusId: 1});
		const second = await askBridge(store, {}, () => Promise.resolve({value: "from-b", corpusId: 2, cacheable: true}), {
			corpusRoot: "/corpus-b",
			checkCorpusId: () => Promise.resolve(2),
		});
		expect(second).toMatchObject({status: "result", value: "from-b"});
	});
});

describe("aidb_suggest_bridges kept-search tool wiring", () => {
	let root: string | undefined;
	let dbRoot: string | undefined;
	let client: Client | undefined;
	let server: McpServer | undefined;

	afterEach(async () => {
		await client?.close();
		await server?.close();
		client = undefined;
		server = undefined;
		clearCorpusCache();
		closeVecStore();
		if (root !== undefined) await rm(root, {recursive: true, force: true});
		if (dbRoot !== undefined) await rm(dbRoot, {recursive: true, force: true});
		root = undefined;
		dbRoot = undefined;
		vi.unstubAllEnvs();
	});

	async function setupToolFixture(): Promise<{
		mcpClient: Client;
		clock: SteppedClock;
		corpusRoot: string;
		pathA: string;
		contentA: string;
		holdNextScan: () => {gate: ReturnType<typeof deferred<void>>; started: Promise<void>; finished: Promise<void>};
		scanCount: () => number;
	}> {
		root = await mkdtemp(join(tmpdir(), "cairn-kept-bridges-corpus-"));
		// Keep open SQLite files outside the corpus folder so removing the corpus works on Windows.
		dbRoot = await mkdtemp(join(tmpdir(), "cairn-kept-bridges-db-"));
		vi.stubEnv("AIDB_ROOT", root);
		vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(dbRoot, "locks.sqlite"));
		vi.stubEnv("CAIRN_VEC_DB", join(dbRoot, "vectors.sqlite"));
		vi.stubEnv("CAIRN_DISABLE_DENSE", "0");
		clearCorpusCache();
		closeVecStore();

		const pathA = "_global/alpha/storage-notes.md";
		const pathB = "_global/beta/retrieval-guide.md";
		const contentA = "# Storage\n\nImmutable snapshots keep reads consistent across concurrent edits in this design.\n";
		const contentB = "# Retrieval\n\nConsistent reads rely on immutable snapshots so edits do not tear replies.\n";
		for (const [relativePath, content, vector] of [
			[pathA, contentA, new Float32Array([1, 0])],
			[pathB, contentB, new Float32Array([0.87, Math.sqrt(1 - 0.87 ** 2)])],
		] as const) {
			await mkdir(dirname(join(root, relativePath)), {recursive: true});
			await writeFile(join(root, relativePath), content, "utf8");
			putVectors(chunkDoc(content).map((text) => ({hash: hashChunk(text), vec: vector})));
		}

		const clock = new SteppedClock("2026-12-29T01:00:00.000Z");
		const store = createKeptSearchStore<SuggestBridgesResult>({now: () => clock.nowMs, timer: clock});
		let pendingHold: {gate: ReturnType<typeof deferred<void>>; started: ReturnType<typeof deferred<void>>; finished: ReturnType<typeof deferred<void>>} | undefined;
		let scans = 0;
		const gatedStore = Object.create(store, {
			call: {
				value: (request: Parameters<typeof store.call>[0]) => store.call({
					...request,
					run: async () => {
						scans++;
						const hold = pendingHold;
						pendingHold = undefined;
						if (hold !== undefined) {
							hold.started.resolve();
							await hold.gate.promise;
						}
						try {
							return await request.run();
						} finally {
							hold?.finished.resolve();
						}
					},
				}),
			},
		}) as KeptSearchStore<SuggestBridgesResult>;

		const corpusRoot = root;
		server = new McpServer({name: "cairn-aidb", version: "kept-bridge-test"});
		const mcpClient = new Client({name: "kept-bridge-test", version: "1"});
		client = mcpClient;
		registerCorpusTools(server, {
			buildHash: "test",
			buildTime: "test",
			resolveReadRoot: () => Promise.resolve({root: corpusRoot, source: "test", forceFresh: true}),
			keptBridgeSearch: () => gatedStore,
		});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
		return {
			mcpClient,
			clock,
			corpusRoot,
			pathA,
			contentA,
			holdNextScan: () => {
				const hold = {gate: deferred<void>(), started: deferred<void>(), finished: deferred<void>()};
				pendingHold = hold;
				return {gate: hold.gate, started: hold.started.promise, finished: hold.finished.promise};
			},
			scanCount: () => scans,
		};
	}

	it("reports when a kept result was made and flags a corpus change through CorpusCache", async () => {
		const env = await setupToolFixture();
		const {gate, started} = env.holdNextScan();
		const firstAsk = env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {}});
		await started;
		env.clock.advance(20_000);
		expect((await firstAsk as {content: {type: string; text: string}[]}).content[0].text).toContain("Still searching. Ask again in a few minutes.");

		env.clock.advance(5_000);
		gate.resolve();
		const secondReply = await env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {}});
		expect((secondReply.content as {type: string; text: string}[])[0].text).toContain("Made at 2026-12-29T01:00:25.000Z (corpus unchanged since).");

		await writeFile(join(env.corpusRoot, env.pathA), `${env.contentA}\nAppended note after scan.\n`, "utf8");
		env.clock.advance(60_000);
		const thirdReply = await env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {}});
		expect((thirdReply.content as {type: string; text: string}[])[0].text).toContain("Made at 2026-12-29T01:00:25.000Z (corpus may have changed since).");

		await rm(env.corpusRoot, {recursive: true, force: true});
		env.clock.advance(60_000);
		const fourthReply = await env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {}});
		expect((fourthReply.content as {type: string; text: string}[])[0].text).toContain("Made at 2026-12-29T01:00:25.000Z (corpus may have changed since).");
	});

	it("routes an empty relative_path through the kept search store", async () => {
		const env = await setupToolFixture();
		const {gate, started} = env.holdNextScan();
		const emptyPathAsk = env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {relative_path: ""}});
		const outcome = await Promise.race([
			started.then(() => "started" as const),
			emptyPathAsk.then(() => "bypassed" as const),
		]);
		expect(outcome).toBe("started");
		env.clock.advance(20_000);
		expect((await emptyPathAsk as {content: {type: string; text: string}[]}).content[0].text).toContain("Still searching. Ask again in a few minutes.");
		expect(env.scanCount()).toBe(1);

		env.clock.advance(5_000);
		gate.resolve();
		const followUp = await env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {relative_path: ""}});
		expect((followUp.content as {type: string; text: string}[])[0].text).toContain("Made at 2026-12-29T01:00:25.000Z (corpus unchanged since).");
		expect(env.scanCount()).toBe(1);
	});

	it("adds the made-at line when a late unavailable bridge result is delivered", async () => {
		const env = await setupToolFixture();
		const {gate, started, finished} = env.holdNextScan();
		const firstAsk = env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {}});
		await started;
		env.clock.advance(20_000);
		expect((await firstAsk as {content: {type: string; text: string}[]}).content[0].text).toContain("Still searching. Ask again in a few minutes.");

		// Turning dense search off before the held scan runs makes it finish unavailable after callers left.
		vi.stubEnv("CAIRN_DISABLE_DENSE", "1");
		env.clock.advance(5_000);
		gate.resolve();
		await finished;
		await flush();
		const lateUnavailable = await env.mcpClient.callTool({name: "aidb_suggest_bridges", arguments: {}});
		const lateText = (lateUnavailable.content as {type: string; text: string}[])[0].text;
		expect(lateText).toContain("Bridge detection unavailable");
		expect(lateText).toContain("Made at 2026-12-29T01:00:25.000Z (corpus may have changed since).");
	});
});
