/*
 * CAI-2457: every surface says when search runs without its model, and why. These tests drive the
 * real embed.ts, read.ts and register-tools.ts over an in-memory MCP transport; only the pinned model
 * download and fastembed are replaced, by a fake model that either loads or refuses the way a blocked
 * download does.
 */
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import fc from "fast-check";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
const LOAD_FAILURE = "download refused, HTTP 403";

const fakeModel = vi.hoisted(() => ({
	refuseLoad: false,
	loaded: false,
	initCalls: 0,
	holdLoad: null as Promise<void> | null,
	onInit: null as (() => void) | null,
}));

/** A deterministic 384-dimension vector per text, so the dense leg has something to rank. */
function vectorFor(text: string): number[] {
	let seed = 0;
	for (const character of text) seed = (seed * 31 + character.charCodeAt(0)) % 9973;
	return Array.from({length: 384}, (_, position) => ((seed + position * 37) % 101) / 101 + 0.01);
}

vi.mock("fastembed", () => ({
	FlagEmbedding: {
		init: async () => {
			fakeModel.initCalls += 1;
			fakeModel.onInit?.();
			if (fakeModel.holdLoad !== null) await fakeModel.holdLoad;
			if (fakeModel.refuseLoad) throw new Error(LOAD_FAILURE);
			fakeModel.loaded = true;
			return {
				queryEmbed: (text: string) => Promise.resolve(vectorFor(text)),
				embed: async function* (texts: string[]) {
					await Promise.resolve();
					yield texts.map(vectorFor);
				},
			};
		},
	},
	EmbeddingModel: {BGESmallENV15: "test"},
}));

// The pinned download runs before fastembed starts; the fake model stands in for both.
vi.mock("./model-source.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("./model-source.ts")>();
	return {...original, ensureModelFiles: () => Promise.resolve(join(tmpdir(), "cairn-search-mode-fake-model"))};
});

type Scenario = "loaded" | "load-failed" | "dense-disabled";

const DOCUMENTS: Record<string, string> = {
	"_global/alpha/2026-01-01-publisher-durability-notes.md": "# Publisher durability\n\nThe publisher writes durable snapshots and fsyncs the journal.\n",
	"_global/alpha/2026-01-02-publisher-retry-notes.md": "# Publisher retries\n\nThe publisher retries durable writes when the journal is busy.\n",
	"_global/beta/2026-01-03-journal-format-notes.md": "# Journal format\n\nEach journal entry records the publisher and the snapshot it wrote.\n",
	"_global/beta/2026-01-04-snapshot-reader-notes.md": "# Snapshot reader\n\nReaders open the newest snapshot the publisher wrote to the journal.\n",
};
const ANCHOR = "_global/alpha/2026-01-01-publisher-durability-notes.md";

let workDir: string;
let client: Client | undefined;
const priorEnvironment = {
	aidbRoot: process.env.AIDB_ROOT,
	disableDense: process.env.CAIRN_DISABLE_DENSE,
	vecDb: process.env.CAIRN_VEC_DB,
};

beforeEach(async () => {
	workDir = await mkdtemp(join(tmpdir(), "cairn-search-mode-"));
	for (const [path, content] of Object.entries(DOCUMENTS)) {
		await mkdir(join(workDir, "corpus", path, ".."), {recursive: true});
		await writeFile(join(workDir, "corpus", path), content);
	}
	process.env.AIDB_ROOT = join(workDir, "corpus");
});

afterEach(async () => {
	vi.useRealTimers();
	fakeModel.holdLoad = null;
	fakeModel.onInit = null;
	await client?.close();
	client = undefined;
	(await import("./vec-store.ts")).closeVecStore();
	await rm(workDir, {recursive: true, force: true});
	for (const [name, value] of [
		["AIDB_ROOT", priorEnvironment.aidbRoot],
		["CAIRN_DISABLE_DENSE", priorEnvironment.disableDense],
		["CAIRN_VEC_DB", priorEnvironment.vecDb],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

interface Harness {
	readonly callTool: (name: string, toolArguments: Record<string, unknown>) => Promise<{text: string; isError: boolean}>;
	readonly healthcheck: () => Promise<string[]>;
}

interface ScenarioOptions {
	/** Reuse a vector cache an earlier scenario filled, so the index builds without the model. */
	readonly vecDb?: string;
	readonly corpusRoot?: string;
}

/** Fresh modules per scenario: the embedder's unavailable state is process-wide and never resets. */
async function startScenario(scenario: Scenario, options: ScenarioOptions = {}): Promise<Harness> {
	(await import("./vec-store.ts")).closeVecStore();
	vi.resetModules();
	fakeModel.refuseLoad = scenario === "load-failed";
	fakeModel.loaded = false;
	fakeModel.initCalls = 0;
	fakeModel.holdLoad = null;
	fakeModel.onInit = null;
	process.env.CAIRN_DISABLE_DENSE = scenario === "dense-disabled" ? "1" : "0";
	process.env.CAIRN_VEC_DB = options.vecDb ?? join(await mkdtemp(join(workDir, "vec-")), "vec.db");
	const {registerCorpusTools, searchHealthcheck} = await import("./register-tools.ts");
	const corpusRoot = options.corpusRoot ?? join(workDir, "corpus");
	const readRoot = () => Promise.resolve({root: corpusRoot, source: "test"});
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {buildHash: "test", buildTime: "test", resolveReadRoot: readRoot});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	client = new Client({name: "search-mode-test", version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	const connected = client;
	return {
		callTool: async (name, toolArguments) => {
			const response = await connected.callTool({name, arguments: toolArguments});
			const blocks = Array.isArray(response.content) ? (response.content as {type: string; text?: string}[]) : [];
			return {text: blocks.map((block) => block.text ?? "").join("\n"), isError: response.isError === true};
		},
		healthcheck: async () => {
			const lines: string[] = [];
			const spy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
				lines.push(parts.map(String).join(" "));
			});
			try {
				await searchHealthcheck(readRoot);
			} finally {
				spy.mockRestore();
			}
			return lines;
		},
	};
}

const LOAD_FAILED_LINE = `Keyword-only: the search model is not loaded (${LOAD_FAILURE}).`;
const DISABLED_LINE = "Keyword-only: dense search is turned off (CAIRN_DISABLE_DENSE=1).";
const STILL_LOADING_LINE = "Keyword-only: Search is still loading.";

function createGate(): {readonly promise: Promise<void>; readonly release: () => void} {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {promise, release};
}

function modeLines(text: string): string[] {
	return text.split("\n").filter((line) => line.startsWith("search mode: "));
}

describe("aidb_search names its mode and why it is keyword-only", () => {
	it("says hybrid and carries no keyword-only line when the model loaded", async () => {
		const harness = await startScenario("loaded");
		const {text} = await harness.callTool("aidb_search", {query: "publisher journal"});
		expect(fakeModel.loaded).toBe(true);
		expect(modeLines(text)).toEqual(["search mode: hybrid"]);
		expect(text).not.toContain("Keyword-only");
	});

	it("says keyword-only and the load failure when the model did not load", async () => {
		const harness = await startScenario("load-failed");
		const {text, isError} = await harness.callTool("aidb_search", {query: "publisher journal"});
		expect(isError).toBe(false);
		expect(modeLines(text)).toEqual(["search mode: keyword-only"]);
		expect(text.startsWith(`${LOAD_FAILED_LINE}\n\n`)).toBe(true);
		expect(text.indexOf(LOAD_FAILED_LINE)).toBeLessThan(text.indexOf("hit(s):"));
		expect(text).not.toContain(DISABLED_LINE);
	});

	it("says keyword-only because dense is turned off, not because the model failed", async () => {
		const harness = await startScenario("dense-disabled");
		const {text} = await harness.callTool("aidb_search", {query: "publisher journal"});
		expect(modeLines(text)).toEqual(["search mode: keyword-only"]);
		expect(text.startsWith(`${DISABLED_LINE}\n\n`)).toBe(true);
		expect(text.indexOf(DISABLED_LINE)).toBeLessThan(text.indexOf("hit(s):"));
		expect(text).not.toContain("the search model is not loaded");
	});

	// Test contract corrected because: the keyword-only notice now precedes the hits so truncation cannot hide it.
	it("names the reason on a search with no matches", async () => {
		const harness = await startScenario("load-failed");
		const {text} = await harness.callTool("aidb_search", {query: "quokka"});
		expect(text.startsWith(`${LOAD_FAILED_LINE}\n\nNo matches for "quokka".`)).toBe(true);
	});

	it("keeps the regex mode line and adds no keyword-only line on the regex path", async () => {
		const harness = await startScenario("load-failed");
		const {text} = await harness.callTool("aidb_search", {query: "publish(er)?", regex: true});
		expect(modeLines(text)).toEqual(["search mode: regex"]);
		expect(text).not.toContain("Keyword-only");
	});

	it("answers keyword-only with the loading reason after the wait cap, keeps the load running, and serves hybrid once it finishes", async () => {
		const harness = await startScenario("loaded");
		const {SEARCH_MODEL_WAIT_MS} = await import("./read.ts");
		expect(SEARCH_MODEL_WAIT_MS).toBe(15_000);
		const gate = createGate();
		const initStarted = createGate();
		fakeModel.holdLoad = gate.promise;
		fakeModel.onInit = initStarted.release;
		vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
		try {
			let firstSettled = false;
			const firstPromise = harness.callTool("aidb_search", {query: "publisher journal"}).then((reply) => {
				firstSettled = true;
				return reply;
			});
			await initStarted.promise;
			await vi.advanceTimersByTimeAsync(SEARCH_MODEL_WAIT_MS - 1);
			expect(firstSettled).toBe(false);
			expect(fakeModel.initCalls).toBe(1);

			await vi.advanceTimersByTimeAsync(1);
			expect(firstSettled).toBe(true);
			const first = await firstPromise;
			expect(first.isError).toBe(false);
			expect(first.text).toContain("hit(s):");
			expect(modeLines(first.text)).toEqual(["search mode: keyword-only"]);
			expect(first.text.startsWith(`${STILL_LOADING_LINE}\n\n`)).toBe(true);
			expect(first.text.indexOf(STILL_LOADING_LINE)).toBeLessThan(first.text.indexOf("hit(s):"));
			expect(fakeModel.loaded).toBe(false);
			expect(fakeModel.initCalls).toBe(1);

			// A second search shares the still-running load and turns hybrid once the load ends.
			const secondPromise = harness.callTool("aidb_search", {query: "publisher journal"});
			await vi.advanceTimersByTimeAsync(1_000);
			expect(fakeModel.initCalls).toBe(1);
			gate.release();
			const second = await secondPromise;
			expect(second.isError).toBe(false);
			expect(modeLines(second.text)).toEqual(["search mode: hybrid"]);
			expect(second.text).not.toContain("Keyword-only");
			expect(fakeModel.loaded).toBe(true);
			expect(fakeModel.initCalls).toBe(1);
		} finally {
			gate.release();
			vi.useRealTimers();
		}
	});

	it("applies the same wait cap when saved vectors are cached and only the query embed waits for the model", async () => {
		const sharedVecDb = join(await mkdtemp(join(workDir, "vec-shared-")), "vec.db");
		const warmHarness = await startScenario("loaded", {vecDb: sharedVecDb});
		const warmed = await warmHarness.callTool("aidb_search", {query: "publisher journal"});
		expect(modeLines(warmed.text)).toEqual(["search mode: hybrid"]);
		await client?.close();
		client = undefined;

		const coldModelHarness = await startScenario("loaded", {vecDb: sharedVecDb});
		const {SEARCH_MODEL_WAIT_MS} = await import("./read.ts");
		const {getLastVecBuildStats} = await import("./hybrid.ts");
		const gate = createGate();
		const initStarted = createGate();
		fakeModel.holdLoad = gate.promise;
		fakeModel.onInit = initStarted.release;
		vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
		try {
			let firstSettled = false;
			const firstPromise = coldModelHarness.callTool("aidb_search", {query: "publisher journal"}).then((reply) => {
				firstSettled = true;
				return reply;
			});
			await initStarted.promise;
			await vi.advanceTimersByTimeAsync(SEARCH_MODEL_WAIT_MS - 1);
			expect(firstSettled).toBe(false);
			expect(getLastVecBuildStats()).toMatchObject({cacheHits: 4, misses: 0});
			expect(fakeModel.initCalls).toBe(1);

			await vi.advanceTimersByTimeAsync(1);
			expect(firstSettled).toBe(true);
			const first = await firstPromise;
			expect(first.isError).toBe(false);
			expect(first.text).toContain("hit(s):");
			expect(modeLines(first.text)).toEqual(["search mode: keyword-only"]);
			expect(first.text.startsWith(`${STILL_LOADING_LINE}\n\n`)).toBe(true);
			expect(first.text.indexOf(STILL_LOADING_LINE)).toBeLessThan(first.text.indexOf("hit(s):"));
			expect(fakeModel.loaded).toBe(false);

			gate.release();
			await vi.advanceTimersByTimeAsync(0);
			const second = await coldModelHarness.callTool("aidb_search", {query: "publisher journal"});
			expect(second.isError).toBe(false);
			expect(modeLines(second.text)).toEqual(["search mode: hybrid"]);
			expect(second.text).not.toContain("Keyword-only");
			expect(fakeModel.loaded).toBe(true);
			expect(fakeModel.initCalls).toBe(1);
		} finally {
			gate.release();
			vi.useRealTimers();
		}
	});

	it("never omits the mode, and says keyword-only exactly when the model is not loaded", async () => {
		const violations: string[] = [];
		const queries = fc.constantFrom("publisher journal", "snapshot reader", "durable writes", "quokka", "journal");
		await fc.assert(
			fc.asyncProperty(fc.constantFrom<Scenario>("loaded", "load-failed", "dense-disabled"), queries, fc.boolean(), fc.integer({min: 1, max: 5}), async (scenario, query, regex, limit) => {
				const harness = await startScenario(scenario);
				const {text} = await harness.callTool("aidb_search", {query, regex, limit});
				await client?.close();
				client = undefined;
				const modes = modeLines(text);
				const expectedMode = regex ? "regex" : fakeModel.loaded ? "hybrid" : "keyword-only";
				if (modes.length !== 1 || modes[0] !== `search mode: ${expectedMode}`) {
					violations.push(`${scenario} ${query} regex=${regex}: mode lines ${JSON.stringify(modes)}, expected ${expectedMode}`);
				}
				const saysKeywordOnly = text.includes("Keyword-only:");
				if (saysKeywordOnly !== (expectedMode === "keyword-only")) {
					violations.push(`${scenario} ${query} regex=${regex}: keyword-only line ${saysKeywordOnly ? "present" : "absent"}, loaded=${fakeModel.loaded}`);
				}
			}),
			{numRuns: 40},
		);
		expect(violations).toEqual([]);
	});
});

describe("similarity tools refuse with the reason instead of answering empty", () => {
	const calls: [string, Record<string, unknown>, string][] = [
		["aidb_find_duplicates", {}, "Near-dup detection unavailable"],
		["aidb_find_duplicates", {relative_path: ANCHOR}, "Near-dup detection unavailable"],
		["aidb_suggest_labels", {}, "Label suggestions unavailable"],
		["aidb_suggest_labels", {relative_path: ANCHOR}, "Label suggestions unavailable"],
		["aidb_suggest_bridges", {}, "Bridge detection unavailable"],
		["aidb_suggest_bridges", {relative_path: ANCHOR}, "Bridge detection unavailable"],
	];

	it.each(calls)("%s %j refuses with the load failure", async (tool, toolArguments, feature) => {
		const harness = await startScenario("load-failed");
		const {text, isError} = await harness.callTool(tool, toolArguments);
		expect(isError).toBe(true);
		expect(text).toContain(`[embedder-not-loaded] ${feature}: the search model is not loaded (${LOAD_FAILURE}).`);
	});

	it.each(calls)("%s %j refuses naming the dense switch", async (tool, toolArguments, feature) => {
		const harness = await startScenario("dense-disabled");
		const {text, isError} = await harness.callTool(tool, toolArguments);
		expect(isError).toBe(true);
		expect(text).toContain(`[dense-disabled] ${feature}: dense search is turned off (CAIRN_DISABLE_DENSE=1).`);
	});

	it.each(calls)("%s %j answers without a refusal when the model loaded", async (tool, toolArguments) => {
		const harness = await startScenario("loaded");
		const {text, isError} = await harness.callTool(tool, toolArguments);
		expect(isError).toBe(false);
		expect(text).not.toContain("unavailable");
	});
});

describe("search health check and index_status report the downgrade", () => {
	it("fails loudly with the reason when the model did not load, and keeps serving", async () => {
		const harness = await startScenario("load-failed");
		const lines = await harness.healthcheck();
		const failure = lines.filter((line) => line.includes("SEARCH HEALTHCHECK FAILED"));
		expect(failure).toHaveLength(1);
		expect(failure[0]).toContain(LOAD_FAILED_LINE);
		const {text} = await harness.callTool("aidb_search", {query: "publisher journal"});
		expect(text).toContain("hit(s):");
		const status = await harness.callTool("index_status", {});
		expect(status.text).toContain(`dense: DEGRADED (embedder-not-loaded): keyword-only: the search model is not loaded (${LOAD_FAILURE})`);
	});

	it("states the configured keyword-only mode without failing", async () => {
		const harness = await startScenario("dense-disabled");
		const lines = await harness.healthcheck();
		expect(lines.some((line) => line.includes("SEARCH HEALTHCHECK FAILED"))).toBe(false);
		expect(lines.some((line) => line.includes("search: bm25 ready") && line.includes(DISABLED_LINE))).toBe(true);
		const status = await harness.callTool("index_status", {});
		expect(status.text).toContain("dense: DEGRADED (dense-disabled): keyword-only: dense search is turned off (CAIRN_DISABLE_DENSE=1)");
	});

	it("passes with no downgrade text when the model loaded", async () => {
		const harness = await startScenario("loaded");
		const lines = await harness.healthcheck();
		expect(fakeModel.loaded).toBe(true);
		expect(lines.some((line) => line.includes("search: hybrid ready"))).toBe(true);
		expect(lines.join("\n")).not.toMatch(/HEALTHCHECK FAILED|Keyword-only/);
		const status = await harness.callTool("index_status", {});
		expect(status.text).toContain("dense: ok");
	});

	it("logs bm25 ready with the loading reason when the probe falls back while search is still loading", async () => {
		const sharedVecDb = join(await mkdtemp(join(workDir, "vec-healthcheck-")), "vec.db");
		const warmHarness = await startScenario("loaded", {vecDb: sharedVecDb});
		await warmHarness.callTool("aidb_search", {query: "publisher journal"});
		await client?.close();
		client = undefined;

		const coldModelHarness = await startScenario("loaded", {vecDb: sharedVecDb});
		const {SEARCH_MODEL_WAIT_MS} = await import("./read.ts");
		const gate = createGate();
		const initStarted = createGate();
		fakeModel.holdLoad = gate.promise;
		fakeModel.onInit = initStarted.release;
		vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
		try {
			const healthPromise = coldModelHarness.healthcheck();
			await initStarted.promise;
			await vi.advanceTimersByTimeAsync(SEARCH_MODEL_WAIT_MS);
			const lines = await healthPromise;
			expect(lines.some((line) => line.includes("search: bm25 ready") && line.includes(STILL_LOADING_LINE))).toBe(true);
			expect(lines.some((line) => line.includes("search: hybrid ready"))).toBe(false);
			expect(lines.some((line) => line.includes("SEARCH HEALTHCHECK FAILED"))).toBe(false);
		} finally {
			gate.release();
			vi.useRealTimers();
		}
	});
});
