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

		gates.get(20)?.resolve({value: "done-20", corpusId: 1, cacheable: true});
		await flush();
		expect(startedLimits).toEqual([10, 20, 21]);
		expect(await askLimit(20)).toEqual({status: "result", value: "done-20", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("drops a finished result after 60 minutes so the next ask searches again", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		let starts = 0;
		const run = () => { starts++; return Promise.resolve({value: `run-${starts}`, corpusId: 1, cacheable: true}); };

		expect(await askBridge(store, {}, run)).toEqual({status: "result", value: "run-1", madeAt: clock.nowMs, corpusUnchanged: true});
		clock.advance(60 * 60_000 - 1);
		expect(await askBridge(store, {}, run)).toMatchObject({status: "result", value: "run-1"});
		expect(starts).toBe(1);

		clock.advance(1);
		expect(await askBridge(store, {}, run)).toEqual({status: "result", value: "run-2", madeAt: clock.nowMs, corpusUnchanged: true});
		expect(starts).toBe(2);
	});

	it("keeps a late throw for the next ask once, logs it, then searches again", async () => {
		const clock = new SteppedClock();
		const logged: unknown[] = [];
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock, onBackgroundError: (error) => logged.push(error)});
		const firstScan = deferred<KeptSearchRunResult<string>>();
		let starts = 0;

		const firstCall = askBridge(store, {}, () => { starts++; return firstScan.promise; });
		await flush();
		clock.advance(20_000);
		expect(await firstCall).toEqual({status: "searching"});

		const failure = new Error("index read failed");
		firstScan.reject(failure);
		await flush();
		expect(logged).toEqual([failure]);

		await expect(askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "unexpected", corpusId: 1, cacheable: true});
		})).rejects.toThrow("index read failed");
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
		expect(delivered).toEqual({status: "result", value: "unavailable-reason", madeAt: clock.nowMs, corpusUnchanged: false});

		const retry = await askBridge(store, {}, () => {
			starts++;
			return Promise.resolve({value: "now-ready", corpusId: 1, cacheable: true});
		});
		expect(starts).toBe(2);
		expect(retry).toEqual({status: "result", value: "now-ready", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("delivers a throw and an unavailable result to a waiting caller without keeping either for the next ask", async () => {
		const clock = new SteppedClock();
		const logged: unknown[] = [];
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock, onBackgroundError: (error) => logged.push(error)});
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
		const logged: unknown[] = [];
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock, onBackgroundError: (error) => logged.push(error)});
		const incompleteCorpus: Corpus = {
			root: "/corpus-a",
			docs: [],
			bodies: new Map(),
			topics: [],
			coverageFailures: [{path: "/corpus-a/doc.md", operation: "readFile", reason: "EACCES"}],
		};
		expect(corpusBodyIdentity(incompleteCorpus)).toBeUndefined();

		const initialScan = deferred<KeptSearchRunResult<string>>();
		const firstCall = askBridge(store, {}, () => initialScan.promise, {checkCorpusId: () => Promise.resolve(1)});
		await flush();
		clock.advance(5_000);
		initialScan.resolve({value: "saved-result", corpusId: 1, cacheable: true});
		expect(await firstCall).toEqual({status: "result", value: "saved-result", madeAt: clock.nowMs, corpusUnchanged: true});

		const whenUndefined = await askBridge(store, {}, () => Promise.reject(new Error("unused")), {
			checkCorpusId: () => Promise.resolve(undefined),
		});
		expect(whenUndefined).toEqual({status: "result", value: "saved-result", madeAt: clock.nowMs, corpusUnchanged: false});

		const checkFailure = new Error("stat failed");
		const whenThrows = await askBridge(store, {}, () => Promise.reject(new Error("unused")), {
			checkCorpusId: () => Promise.reject(checkFailure),
		});
		expect(whenThrows).toEqual({status: "result", value: "saved-result", madeAt: clock.nowMs, corpusUnchanged: false});
		expect(logged).toEqual([checkFailure]);

		// Check timeout uses the remaining 20 s budget from the start of the call.
		const slowCheck = deferred<number | undefined>();
		const whenSlow = askBridge(store, {}, () => Promise.reject(new Error("unused")), {checkCorpusId: () => slowCheck.promise});
		await flush();
		clock.advance(20_000);
		expect(await whenSlow).toEqual({status: "result", value: "saved-result", madeAt: Date.parse("2026-12-29T00:00:05.000Z"), corpusUnchanged: false});

		// Combined scan + slow check shares one 20 s budget: 6 s scan leaves 14 s for the check.
		const secondScan = deferred<KeptSearchRunResult<string>>();
		const secondCheck = deferred<number | undefined>();
		const combinedCall = askBridge(store, {limit: 5}, () => secondScan.promise, {checkCorpusId: () => secondCheck.promise});
		await flush();
		clock.advance(6_000);
		secondScan.resolve({value: "limit-5-result", corpusId: 2, cacheable: true});
		await flush();
		clock.advance(14_000);
		expect(await combinedCall).toEqual({
			status: "result",
			value: "limit-5-result",
			madeAt: Date.parse("2026-12-29T00:00:31.000Z"),
			corpusUnchanged: false,
		});
	});

	it("ends only the canceled call when a caller aborts during the corpus change check", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		await askBridge(store, {}, () => Promise.resolve({value: "saved", corpusId: 1, cacheable: true}));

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
		expect(nextCall).toEqual({status: "result", value: "saved", madeAt: clock.nowMs, corpusUnchanged: true});
	});

	it("separates searches and kept results by corpus folder", async () => {
		const clock = new SteppedClock();
		const store = createKeptSearchStore<string>({now: () => clock.nowMs, timer: clock});
		const first = await askBridge(store, {}, () => Promise.resolve({value: "from-a", corpusId: 1, cacheable: true}), {corpusRoot: "/corpus-a"});
		const second = await askBridge(store, {}, () => Promise.resolve({value: "from-b", corpusId: 2, cacheable: true}), {
			corpusRoot: "/corpus-b",
			checkCorpusId: () => Promise.resolve(2),
		});
		expect(first).toMatchObject({status: "result", value: "from-a"});
		expect(second).toMatchObject({status: "result", value: "from-b"});
	});
});

describe("aidb_suggest_bridges kept-search tool wiring", () => {
	let root: string | undefined;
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
		root = undefined;
		vi.unstubAllEnvs();
	});

	it("reports when a kept result was made and flags a corpus change through CorpusCache", async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-kept-bridges-"));
		vi.stubEnv("AIDB_ROOT", root);
		vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(root, "locks.sqlite"));
		vi.stubEnv("CAIRN_VEC_DB", join(root, "vectors.sqlite"));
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
		const corpusRoot = root;
		server = new McpServer({name: "cairn-aidb", version: "kept-bridge-test"});
		client = new Client({name: "kept-bridge-test", version: "1"});
		registerCorpusTools(server, {
			buildHash: "test",
			buildTime: "test",
			resolveReadRoot: () => Promise.resolve({root: corpusRoot, source: "test", forceFresh: true}),
			keptBridgeSearch: () => store,
		});
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

		const firstReply = await client.callTool({name: "aidb_suggest_bridges", arguments: {}});
		expect((firstReply.content as {type: string; text: string}[])[0].text).toContain("Made at 2026-12-29T01:00:00.000Z (corpus unchanged since).");

		await writeFile(join(root, pathA), `${contentA}\nAppended note after scan.\n`, "utf8");
		clock.advance(60_000);

		const secondReply = await client.callTool({name: "aidb_suggest_bridges", arguments: {}});
		expect((secondReply.content as {type: string; text: string}[])[0].text).toContain("Made at 2026-12-29T01:00:00.000Z (corpus may have changed since).");

		// Removing the directory makes the corpus check fail so the cached reply still returns as may have changed.
		await rm(root, {recursive: true, force: true});
		clock.advance(60_000);
		const thirdReply = await client.callTool({name: "aidb_suggest_bridges", arguments: {}});
		expect((thirdReply.content as {type: string; text: string}[])[0].text).toContain(
			"Made at 2026-12-29T01:00:00.000Z (corpus may have changed since).",
		);
	});
});
