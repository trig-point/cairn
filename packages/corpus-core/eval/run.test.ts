import {createHash} from "node:crypto";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {clearCorpusCache} from "../src/corpus.ts";

import {pinCorpus, type CorpusPin} from "./corpus-pin.ts";
import {probeCachedVectors, resolveEngine, type EngineConfig, type EngineSession, type McpServing, type PassageEmbedder, type ProbeSample, type SessionEmbedding} from "./engines.ts";
import {labelDigest, parseLabels, parseQuerySet, querySetDigest} from "./inputs.ts";
import {AIDB_ROOT_READ_ROOT, DEFAULT_WARMUP_TIMEOUT_MS, type SearchClient, type ToolAnswer} from "./mcp.ts";
import type {RunReport} from "./report.ts";
import {assertEmbedding, mcpAgreement, rescoreRun, runEvaluation, type RunDependencies, type RunOptions} from "./run.ts";
import {inMemorySearchClient, SCRATCH_DOCS, scratchCorpus, TEST_READ_ROOT} from "./test-support.ts";

const VECTOR = "_global/storage/2026-01-01-vector-cache-notes.md";
const FSYNC = "_global/storage/2026-01-02-fsync-policy-notes.md";
const GPU = "_global/tickets/2026-01-03-gpu-run-notes.md";

const QUERIES = [
	'{"id":"q-vector","query":"vector cache","split":"dev","tags":["easy"]}',
	'{"id":"q-fsync","query":"what happens to a generation build after a crash","split":"dev","tags":["hard"]}',
	'{"id":"q-ticket","query":"CAI-221","split":"test","tags":["exact-identifier"]}',
].join("\n");

const FIRST_LABELS = '{"query_id":"q-vector","doc":"_global/storage/2026-01-01-vector-cache-notes.md","grade":2}';
const LATER_LABELS = [
	FIRST_LABELS,
	'{"query_id":"q-vector","doc":"_global/tickets/2026-01-03-gpu-run-notes.md","grade":1}',
	'{"query_id":"q-fsync","doc":"_global/storage/2026-01-02-fsync-policy-notes.md","grade":2}',
	'{"query_id":"q-ticket","doc":"_global/storage/2026-01-02-fsync-policy-notes.md","grade":0}',
].join("\n");

let root: string;
let work: string;
let tick: number;

beforeEach(async () => {
	clearCorpusCache();
	root = await scratchCorpus();
	work = await mkdtemp(join(tmpdir(), "cairn-eval-run-"));
	await writeFile(join(work, "queries.jsonl"), QUERIES);
	await writeFile(join(work, "first-labels.jsonl"), FIRST_LABELS);
	await writeFile(join(work, "later-labels.jsonl"), LATER_LABELS);
	tick = 0;
});

afterEach(async () => {
	clearCorpusCache();
	await rm(root, {recursive: true, force: true});
	await rm(work, {recursive: true, force: true});
});

function dependencies(overrides: Partial<RunDependencies> = {}): RunDependencies {
	return {
		now: () => new Date(Date.UTC(2026, 9, 5, 12, 0, tick++)),
		clock: () => tick++,
		pinCorpus,
		connect: (corpusRoot) => inMemorySearchClient(corpusRoot),
		...overrides,
	};
}

function options(overrides: Partial<RunOptions> = {}): RunOptions {
	return {
		corpusRoot: root,
		queriesPath: join(work, "queries.jsonl"),
		engine: resolveEngine("today-keyword"),
		split: "all",
		outDir: work,
		latencyRepeats: 1,
		warmupTimeoutMs: DEFAULT_WARMUP_TIMEOUT_MS,
		...overrides,
	};
}

function summaryLine(report: RunReport, slice: string) {
	const line = report.summary.find((candidate) => candidate.retriever === "keyword" && candidate.slice === slice);
	if (line === undefined) throw new Error(`no keyword line for slice ${slice}`);
	return line;
}

describe("a run with no labels", () => {
	it("marks every query unjudged and still saves the rankings, checks and latency", async () => {
		const {report, files} = await runEvaluation(options(), dependencies());
		expect(report.pins.labels).toBeNull();
		expect(report.queries.map((query) => query.scores.keyword?.status)).toStrictEqual(["unjudged", "unjudged", "unjudged"]);
		expect(summaryLine(report, "all")).toMatchObject({queries: 3, scored: 0, unjudged: 3, means: null});
		expect(report.queries[0].rankings.keyword?.[0]).toBe(VECTOR);
		expect(report.checks.retrieverHits.keyword).toStrictEqual({queriesWithHits: 3, queriesWithoutHits: 0});
		expect(report.checks.mcpAgreement).toMatchObject({retriever: "keyword", queriesCompared: 3});
		expect(report.latency).toMatchObject({transport: "mcp-stdio", searchMode: "keyword-only", samples: 3, repeats: 1});
		const markdown = await readFile(files.markdown, "utf8");
		expect(markdown).toContain("| Labels | none: every query is unjudged |");
		expect(markdown).toContain("| keyword | all | 3 | 0 | 3 | 0 | n/a | n/a | n/a | n/a |");
		expect(JSON.parse(await readFile(files.json, "utf8"))).toStrictEqual(JSON.parse(JSON.stringify(report)));
	});
});

describe("a report pins its inputs", () => {
	it("by corpus manifest, query-and-split digest and label digest, each recomputable from the inputs", async () => {
		const {report} = await runEvaluation(options({labelsPath: join(work, "first-labels.jsonl"), split: "dev"}), dependencies());
		const manifest = createHash("sha256");
		for (const path of Object.keys(SCRATCH_DOCS).sort()) {
			manifest.update(`${path}\t${createHash("sha256").update(SCRATCH_DOCS[path]).digest("hex")}\n`);
		}
		expect(report.pins.corpus).toMatchObject({documentCount: 3, manifestDigest: `sha256:${manifest.digest("hex")}`});
		const devQueries = parseQuerySet(QUERIES, "queries").filter((query) => query.split === "dev");
		expect(report.pins.queries).toStrictEqual({
			source: join(work, "queries.jsonl"),
			digest: querySetDigest(devQueries, "dev"),
			count: 2,
			split: "dev",
			allQueryIds: ["q-fsync", "q-ticket", "q-vector"],
		});
		expect(report.pins.labels).toStrictEqual({
			source: join(work, "first-labels.jsonl"),
			digest: labelDigest(parseLabels(FIRST_LABELS, "labels")),
			count: 1,
			outsideRun: 0,
		});
	});

});

describe("a saved baseline rescored against later labels", () => {
	it("keeps the rankings and the corpus and query pins, and takes the later label digest", async () => {
		const {files: baselineFiles, report: baseline} = await runEvaluation(options({labelsPath: join(work, "first-labels.jsonl")}), dependencies());
		expect(summaryLine(baseline, "all")).toMatchObject({scored: 1, unjudged: 2});

		const {report: rescored} = await rescoreRun({runPath: baselineFiles.json, labelsPath: join(work, "later-labels.jsonl"), outDir: work}, dependencies().now);
		expect(rescored.kind).toBe("rescore");
		expect(rescored.pins.corpus).toStrictEqual(baseline.pins.corpus);
		expect(rescored.pins.queries).toStrictEqual(baseline.pins.queries);
		expect(rescored.pins.labels?.digest).toBe(labelDigest(parseLabels(LATER_LABELS, "labels")));
		expect(rescored.rescoredFrom).toMatchObject({source: baselineFiles.json, createdAt: baseline.createdAt, labels: baseline.pins.labels});
		expect(rescored.queries.map((query) => query.rankings)).toStrictEqual(baseline.queries.map((query) => query.rankings));
		expect(summaryLine(rescored, "all")).toMatchObject({scored: 2, unjudged: 0, noRelevant: 1});
		expect(summaryLine(rescored, "exact-identifier")).toMatchObject({scored: 0, noRelevant: 1, means: null});
		const vector = rescored.queries.find((query) => query.id === "q-vector")?.scores.keyword;
		expect(vector).toMatchObject({status: "scored", mrr: 1});
	});

	it("gives a baseline and a later run the same label digest when both are rescored with one file", async () => {
		const {files: baseline} = await runEvaluation(options({labelsPath: join(work, "first-labels.jsonl")}), dependencies());
		const {files: later} = await runEvaluation(options(), dependencies());
		const rescore = (runPath: string) => rescoreRun({runPath, labelsPath: join(work, "later-labels.jsonl"), outDir: work}, dependencies().now);
		const [left, right] = [await rescore(baseline.json), await rescore(later.json)];
		expect(left.report.pins.labels?.digest).toBe(right.report.pins.labels?.digest);
	});

	it("refuses labels for a query the saved run's query file lacks, and counts labels for its other split", async () => {
		const {files} = await runEvaluation(options({split: "dev"}), dependencies());
		await writeFile(join(work, "stray-labels.jsonl"), `${LATER_LABELS}\n{"query_id":"q-typo","doc":"_global/a.md","grade":1}`);
		await expect(rescoreRun({runPath: files.json, labelsPath: join(work, "stray-labels.jsonl"), outDir: work}, dependencies().now)).rejects.toMatchObject({
			code: "UNKNOWN_LABEL_QUERY",
		});
		const {report} = await rescoreRun({runPath: files.json, labelsPath: join(work, "later-labels.jsonl"), outDir: work}, dependencies().now);
		expect(report.pins.labels).toMatchObject({count: 4, outsideRun: 1});
	});
});

describe("a run that would do less than it claims refuses by name", () => {
	it("over an empty corpus", async () => {
		const empty = await scratchCorpus({});
		try {
			await expect(runEvaluation(options({corpusRoot: empty}), dependencies())).rejects.toMatchObject({code: "EMPTY_INDEX"});
		} finally {
			await rm(empty, {recursive: true, force: true});
		}
	});

	it("when a retriever returns nothing for every query", async () => {
		await writeFile(join(work, "absent.jsonl"), '{"id":"q1","query":"quokka","split":"dev"}\n{"id":"q2","query":"wombat","split":"dev"}');
		await expect(runEvaluation(options({queriesPath: join(work, "absent.jsonl")}), dependencies())).rejects.toMatchObject({code: "RETRIEVER_RETURNED_NOTHING"});
	});

	it("when the corpus changes between the start and end of the run", async () => {
		let pins = 0;
		const drifting = async (corpusRoot: string): Promise<CorpusPin> => {
			const pin = await pinCorpus(corpusRoot);
			return pins++ === 0 ? pin : {...pin, manifestDigest: "sha256:changed"};
		};
		await expect(runEvaluation(options(), dependencies({pinCorpus: drifting}))).rejects.toMatchObject({code: "CORPUS_CHANGED_DURING_RUN"});
	});

	it("when the MCP's answer differs from the in-process ranking", async () => {
		const reordered = async (corpusRoot: string): Promise<SearchClient> => {
			const real = await inMemorySearchClient(corpusRoot);
			return {
				...real,
				search: () => Promise.resolve({text: `2 hit(s):\n\n${GPU} [notes, matched body]\n\n${VECTOR} [notes, matched body]\n\nsearch mode: keyword-only\n\nread root: ${TEST_READ_ROOT}`, isError: false}),
			};
		};
		await expect(runEvaluation(options(), dependencies({connect: reordered}))).rejects.toMatchObject({code: "MCP_RANKING_MISMATCH"});
	});

	it("when a results file of the same name already exists", async () => {
		const fixed = dependencies({now: () => new Date(Date.UTC(2026, 9, 5, 12, 0, 0))});
		await runEvaluation(options(), fixed);
		await expect(runEvaluation(options(), fixed)).rejects.toMatchObject({code: "OUTPUT_EXISTS"});
	});

	it("when the Markdown file already exists, leaving no orphan JSON behind", async () => {
		const fixed = dependencies({now: () => new Date(Date.UTC(2026, 9, 5, 12, 0, 0))});
		const stem = join(work, "2026-10-05-120000Z-today-keyword-all");
		await writeFile(`${stem}.md`, "an earlier report\n");
		await expect(runEvaluation(options(), fixed)).rejects.toMatchObject({code: "OUTPUT_EXISTS"});
		await expect(readFile(`${stem}.json`, "utf8")).rejects.toMatchObject({code: "ENOENT"});
		expect(await readFile(`${stem}.md`, "utf8")).toBe("an earlier report\n");
	});

	it("when labels grade a query the query set lacks", async () => {
		await writeFile(join(work, "stray.jsonl"), '{"query_id":"q-missing","doc":"_global/a.md","grade":1}');
		await expect(runEvaluation(options({labelsPath: join(work, "stray.jsonl")}), dependencies())).rejects.toMatchObject({code: "UNKNOWN_LABEL_QUERY"});
	});
});

describe("the embedding check", () => {
	const engine: EngineConfig = {...resolveEngine("today"), open: () => Promise.reject(new Error("not opened in this test"))};
	const samples: ProbeSample[] = [
		{path: VECTOR, text: "vector cache", cached: Float32Array.from([0.9, 0.1, 0.3, 0.2])},
		{path: FSYNC, text: "fsync policy", cached: Float32Array.from([0.1, 0.8, 0.2, 0.5])},
		{path: GPU, text: "gpu run", cached: Float32Array.from([0.4, 0.4, 0.7, 0.1])},
	];
	// The same space up to scale, and a permuted space standing in for a different model's vectors.
	const sameSpace: PassageEmbedder = (texts) => Promise.resolve(texts.map((text) => samples.find((sample) => sample.text === text)?.cached.map((value) => value * 2) ?? new Float32Array(4)));
	const otherSpace: PassageEmbedder = (texts) => Promise.resolve(texts.map((text) => (samples.find((sample) => sample.text === text)?.cached ?? new Float32Array(4)).slice().reverse()));

	async function session(embed: PassageEmbedder, overrides: Partial<SessionEmbedding> = {}): Promise<EngineSession> {
		const embedding: SessionEmbedding = {vectorCount: 3, storedDimensions: [384], probe: await probeCachedVectors(samples, embed), ...overrides};
		return {documentCount: 3, embedding, rank: () => Promise.resolve({}), close: () => Promise.resolve()};
	}

	it("accepts cached vectors the live embedder reproduces, at the configured dimension with full coverage", async () => {
		const reproduced = await session(sameSpace);
		expect(reproduced.embedding?.probe).toMatchObject({documents: 3});
		expect(reproduced.embedding?.probe.minCosine).toBeCloseTo(1, 6);
		expect(() => assertEmbedding(engine, reproduced)).not.toThrow();
	});

	it("refuses a session whose cached vectors come from a different vector space", async () => {
		const foreign = await session(otherSpace);
		expect(foreign.embedding?.probe.minCosine).toBeLessThan(0.999);
		expect(() => assertEmbedding(engine, foreign)).toThrow(/^EMBEDDING_MISMATCH: the live embedder re-embedded .* at cosine/);
		const shorter = await session((texts) => Promise.resolve(texts.map(() => Float32Array.from([1, 0]))));
		expect(shorter.embedding?.probe.minCosine).toBe(0);
		expect(() => assertEmbedding(engine, shorter)).toThrow(/^EMBEDDING_MISMATCH/);
	});

	it("refuses a different stored dimension, missing vectors and an empty vector set", async () => {
		const refuse = (embedding: EngineSession["embedding"]) => () => assertEmbedding(engine, {documentCount: 3, embedding, rank: () => Promise.resolve({}), close: () => Promise.resolve()});
		const base = (await session(sameSpace)).embedding as SessionEmbedding;
		expect(refuse({...base, storedDimensions: [384, 768]})).toThrow(/^EMBEDDING_MISMATCH: stored vectors have dimension 768/);
		expect(refuse({...base, vectorCount: 2})).toThrow(/^EMBEDDING_MISMATCH: vectors cover 2 of 3/);
		expect(refuse({...base, vectorCount: 0, storedDimensions: []})).toThrow(/^EMPTY_INDEX/);
		expect(refuse(null)).toThrow(/^EMBEDDING_MISMATCH/);
	});

});

describe("the MCP agreement check", () => {
	const serving: McpServing = {searchMode: "hybrid", matches: "fused", environment: {}};
	const answer = (paths: string[], readRoot = AIDB_ROOT_READ_ROOT): ToolAnswer => ({
		text: `${paths.length} hit(s):\n\n${paths.map((path) => `${path} [notes, matched body]`).join("\n\n")}\n\nsearch mode: hybrid\n\nread root: ${readRoot}`,
		isError: false,
	});

	it("passes an exact prefix of the in-process ranking", () => {
		const rankings = new Map([["q1", {fused: [VECTOR, GPU, FSYNC]}]]);
		expect(mcpAgreement(serving, [{queryId: "q1", elapsedMs: 1, answer: answer([VECTOR, GPU, FSYNC])}], rankings, AIDB_ROOT_READ_ROOT)).toStrictEqual({
			retriever: "fused",
			queriesCompared: 1,
			pathsCompared: 3,
			readRoot: AIDB_ROOT_READ_ROOT,
		});
	});

	it("refuses a truncated answer, an extra hit and an empty answer for a non-empty ranking", () => {
		const rankings = new Map([["q1", {fused: [VECTOR, GPU]}]]);
		const check = (paths: string[]) => () => mcpAgreement(serving, [{queryId: "q1", elapsedMs: 1, answer: answer(paths)}], rankings, AIDB_ROOT_READ_ROOT);
		expect(check([VECTOR])).toThrow(/^MCP_RANKING_MISMATCH: .*rank 2/);
		expect(check([VECTOR, GPU, FSYNC])).toThrow(/^MCP_RANKING_MISMATCH: .*rank 3/);
		expect(() => mcpAgreement(serving, [{queryId: "q1", elapsedMs: 1, answer: {text: `No matches for "x".\n\nsearch mode: hybrid\n\nread root: ${AIDB_ROOT_READ_ROOT}`, isError: false}}], rankings, AIDB_ROOT_READ_ROOT)).toThrow(/^MCP_RANKING_MISMATCH: .*rank 1/);
	});
});
