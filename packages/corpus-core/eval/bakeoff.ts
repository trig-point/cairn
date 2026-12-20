#!/usr/bin/env node
/*
 * The bake-off CLI (task 2.2). Run from packages/corpus-core with `pnpm exec tsx eval/bakeoff.ts`:
 *   embed       --adapter <name> --corpus <root> --expect-manifest <sha256:...> --queries <file> --tei <url> --out <dir> [--targets 256,400,512] [--max-attempts 4]
 *   capture     --adapter <name> --tei <url> --out <dir>
 *   scan-timing --vectors <dir> --adapter <name> --corpus <root> --set <name> [--repeats 3] --out <file>
 *   unjudged    --vectors <dir> --corpus <root> --queries <file> --labels <file>[,<file>] --out <pool.json> [--cap-usd 10]
 *   additive    --existing <file>[,<file>] --added <file>
 *   compare     --baseline <report> --challenger <report> --labels <file>[,<file>] [--baseline-retriever <name>] [--challenger-retriever <name>] [--resamples 10000] [--seed <n>]
 *   cost-order  --tier gpu-node|local --vectors <dir> --out <file>
 *   walk        --tier gpu-node|local --order <file> --vectors <dir> --latency <file> --runs <dir> --labels <file>[,<file>] --seed <n> --out <file>
 *   rerank-pool   --vectors <dir> --corpus <root> --queries <file> --semantic <configuration> --semantic-run <report> --keyword-run <report> --out <file>
 *   rerank-texts  --pool <file> --corpus <root> --tei <url> --out <file>
 *   rerank-pairs  --pool <file> --texts <file> --reranker <name> --out <file> [--sample 50 --seed <n>]
 *   rerank-score  --pool <file> --texts <file> --reranker <name> --url <url> --out <file> [--sample 50 --seed <n>] [--batch 64]
 *   rerank-parity --vllm <file> --reference <file>
 */
import {mkdir, readdir, readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {parseArgs} from "node:util";

import {ADAPTERS, adapterDigest, resolveAdapter} from "./bakeoff-adapters.ts";
import {AdapterVectors, bakeoffConfigurations, buildScanIndex, performanceClock, querySetVectors, resolveBakeoffConfiguration, timeScanAtEveryDimension} from "./bakeoff-engine.ts";
import {CHUNK_TARGETS, loadCorpusDocuments, runEmbedJob} from "./bakeoff-embed.ts";
import {challengerWins, comparePaired, DEFAULT_RESAMPLES, loadPairedRun, pairedRunFromReport, type PairedRun} from "./compare-paired.ts";
import {RETRIEVERS, type RetrieverName} from "./engine-types.ts";
import {gpuNodeCandidates, gpuNodeGates, parseGpuNodeLatency, readMeasuredSets} from "./gpu-node-walk.ts";
import {FTS5_KEYWORD_SETTINGS} from "./engines.ts";
import {openFts5Index, rankFts5} from "./fts5-engine.ts";
import {planChunks} from "./bakeoff-plan.ts";
import {formatPair, RerankerClient, rerankerDigest, resolveReranker, type ScoredChunk} from "./reranker.ts";
import {assertSameTop, checkParity, chunkTexts, nearestRankPercentile, parseRerankPool, poolChunkRefs, poolDocuments, RERANK_POOL_DEPTH, RERANK_POOL_SCHEMA_VERSION, samplePairs, type PairScore, type RerankPool} from "./rerank-pool.ts";
import {SelectionError} from "./selection-errors.ts";
import {registerCostOrder, runWalk, type CostOrder} from "./selection-walk.ts";
import {BakeoffError} from "./bakeoff-errors.ts";
import {assertAdditive, assertSpendWithinCap, collectUnjudged, parseCapUsd, projectMuseSpend, UNJUDGED_DEPTH} from "./bakeoff-unjudged.ts";
import {chunkSetName, MANIFEST_FILE, QUERY_SET, sha256Hex} from "./bakeoff-vectors.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {byCodeUnits, labelDigest, loadLabels, loadQuerySet, querySetDigest, selectSplit, type EvalQuery, type LabelRow} from "./inputs.ts";
import {runName, unjudgedFromRuns} from "./judging-pool.ts";
import {localConfigurations, openLocalEngineSession, resolveLocalConfiguration} from "./local-engine.ts";
import {openLocalRuntime} from "./local-runtime.ts";
import {localCandidates, localGates, localWithoutVectors, parseLocalLatency, readLocalSets} from "./local-walk.ts";
import {fuseLegs, parsePairedRunFile, parseRerankScoreRows, parseRerankScores, poolListRun, rerankedRun} from "./rerank-runs.ts";
import {assertServesAdapter, TeiClient} from "./tei-client.ts";

type Values = Record<string, string | undefined>;

function parseStrict(args: readonly string[], names: readonly string[], defaults: Readonly<Record<string, string>> = {}): Values {
	const options = Object.fromEntries(names.map((name) => [name, {type: "string" as const, ...(defaults[name] === undefined ? {} : {default: defaults[name]})}]));
	try {
		return parseArgs({args: [...args], options, strict: true}).values;
	} catch (error) {
		throw new BakeoffError("INVALID_ARGUMENTS", (error as Error).message);
	}
}

function required(values: Values, name: string): string {
	const value = values[name];
	if (value === undefined || value.trim().length === 0) throw new BakeoffError("INVALID_ARGUMENTS", `--${name} is required`);
	return value;
}

function positiveInteger(values: Values, name: string): number {
	const parsed = Number(required(values, name));
	if (!Number.isInteger(parsed) || parsed < 1) throw new BakeoffError("INVALID_ARGUMENTS", `--${name} must be a positive integer`);
	return parsed;
}

function list(text: string): string[] {
	return text
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeNew(path: string, text: string): Promise<void> {
	try {
		await writeFile(path, text, {flag: "wx"});
	} catch (error) {
		throw (error as NodeJS.ErrnoException).code === "EEXIST" ? new BakeoffError("OUTPUT_EXISTS", `${path} already exists`) : error;
	}
}

const CAPTURE_TEXTS = ["Which embedding runtime runs on an RTX 5090?", "The vector cache lives in SQLite, keyed by content hash."];

async function embedCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["adapter", "corpus", "expect-manifest", "queries", "tei", "out", "targets", "max-attempts"], {targets: CHUNK_TARGETS.join(","), "max-attempts": "4"});
	const adapter = resolveAdapter(required(values, "adapter"));
	const targets = list(required(values, "targets")).map(Number);
	if (targets.some((target) => !Number.isInteger(target) || target < 1)) throw new BakeoffError("INVALID_ARGUMENTS", "--targets is a comma-separated list of positive integers");
	const queriesSource = required(values, "queries");
	const runtime = new TeiClient({baseUrl: required(values, "tei"), adapter, maxAttempts: positiveInteger(values, "max-attempts"), sleep});
	const manifest = await runEmbedJob({
		adapter,
		runtime,
		corpusRoot: required(values, "corpus"),
		expectedManifestDigest: required(values, "expect-manifest"),
		queries: await loadQuerySet(queriesSource),
		queriesSource,
		outDir: required(values, "out"),
		targets,
		pinCorpus,
		loadDocuments: loadCorpusDocuments,
		clock: () => performance.now() / 1000,
		now: () => new Date(),
		log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
	});
	process.stdout.write(`${JSON.stringify({adapter: manifest.adapter.name, digest: manifest.adapter.digest, corpus: manifest.corpus, sets: manifest.sets.map((set) => set.name)}, null, "\t")}\n`);
}

async function captureCommand(args: readonly string[]): Promise<void> {
	// Records the runtime's real response shapes once, for the fake server the tests run against.
	const values = parseStrict(args, ["adapter", "tei", "out"]);
	const adapter = resolveAdapter(required(values, "adapter"));
	const baseUrl = required(values, "tei");
	const outDir = required(values, "out");
	await mkdir(outDir, {recursive: true});
	const exchanges: [string, string, unknown][] = [
		["info", "/info", undefined],
		["tokenize", "/tokenize", {inputs: CAPTURE_TEXTS, add_special_tokens: true}],
		["embed", "/embed", {inputs: CAPTURE_TEXTS, normalize: true, truncate: false}],
		["embed-empty-refused", "/embed", {inputs: [""], normalize: true, truncate: false}],
	];
	for (const [name, path, body] of exchanges) {
		const response = await fetch(`${baseUrl}${path}`, body === undefined ? {} : {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)});
		const record = {adapter: adapter.name, adapterDigest: adapterDigest(adapter), request: {path, body: body ?? null}, status: response.status, body: JSON.parse(await response.text()) as unknown};
		await writeNew(join(outDir, `${adapter.name}-${name}.json`), `${JSON.stringify(record, null, "\t")}\n`);
		process.stdout.write(`${name}: HTTP ${response.status}\n`);
	}
}

async function scanTimingCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["vectors", "adapter", "corpus", "set", "repeats", "out"], {repeats: "3"});
	const adapter = resolveAdapter(required(values, "adapter"));
	const vectors = await AdapterVectors.open(adapter, required(values, "vectors"), await pinCorpus(required(values, "corpus")));
	const timings = timeScanAtEveryDimension(await vectors.set(required(values, "set")), await vectors.set(QUERY_SET), adapter.nativeDimension, positiveInteger(values, "repeats"), performanceClock);
	await writeNew(required(values, "out"), `${JSON.stringify({adapter: adapter.name, set: values.set, timings}, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify(timings)}\n`);
}

async function unjudgedCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["vectors", "corpus", "queries", "labels", "out", "cap-usd"], {"cap-usd": "10"});
	const capUsd = parseCapUsd(required(values, "cap-usd"));
	const vectorsRoot = required(values, "vectors");
	const queriesPath = required(values, "queries");
	const queries = await loadQuerySet(queriesPath);
	const labels = (await Promise.all(list(required(values, "labels")).map((path) => loadLabels(path)))).flat();
	const pin = await pinCorpus(required(values, "corpus"));
	const sources = [];
	for (const adapter of ADAPTERS) {
		const vectors = await AdapterVectors.open(adapter, vectorsRoot, pin);
		for (const configuration of bakeoffConfigurations([adapter])) {
			const session = await vectors.session(configuration, performanceClock, UNJUDGED_DEPTH);
			const rankings = new Map<string, readonly string[]>();
			for (const query of queries) rankings.set(query.id, (await session.rank(query.query)).semantic ?? []);
			sources.push({name: configuration.name, rankings});
		}
	}
	const pool = collectUnjudged({
		queries,
		sources,
		labels,
		corpusManifestDigest: pin.manifestDigest,
		queriesDigest: querySetDigest(queries, "all"),
		reportFor: (name) => join(vectorsRoot, (bakeoffConfigurations().find((configuration) => configuration.name === name)?.adapter.name ?? name), MANIFEST_FILE),
		createdAt: new Date().toISOString(),
	});
	const projection = projectMuseSpend(pool?.pairs.length ?? 0, capUsd);
	const summary = {configurations: sources.length, queries: queries.length, newPairs: pool?.pairs.length ?? 0, distinctDocuments: new Set(pool?.pairs.map((pair) => pair.doc) ?? []).size, projection};
	if (pool !== null) await writeNew(required(values, "out"), `${JSON.stringify(pool, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify(summary, null, "\t")}\n`);
	assertSpendWithinCap(projection);
}

async function additiveCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["existing", "added"]);
	const existing = (await Promise.all(list(required(values, "existing")).map((path) => loadLabels(path)))).flat();
	const added = await loadLabels(required(values, "added"));
	assertAdditive(existing, added);
	process.stdout.write(`${JSON.stringify({existing: existing.length, added: added.length, regraded: 0})}\n`);
}

async function loadLabelFiles(paths: string): Promise<LabelRow[]> {
	return (await Promise.all(list(paths).map((path) => loadLabels(path)))).flat();
}

function retrieverOption(values: Values, name: string): RetrieverName | undefined {
	const value = values[name];
	if (value === undefined) return undefined;
	if (!(RETRIEVERS as readonly string[]).includes(value)) throw new SelectionError("INVALID_ARGUMENTS", `--${name} must be one of ${RETRIEVERS.join(", ")}`);
	return value as RetrieverName;
}

function seedOption(values: Values): number {
	const seed = Number(required(values, "seed"));
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new SelectionError("INVALID_ARGUMENTS", "--seed is an unsigned 32-bit integer");
	return seed;
}

async function compareCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["baseline", "challenger", "labels", "baseline-retriever", "challenger-retriever", "resamples", "seed"], {resamples: String(DEFAULT_RESAMPLES), seed: "20261008"});
	const baseline = await loadPairedRun(required(values, "baseline"), retrieverOption(values, "baseline-retriever"));
	const challenger = await loadPairedRun(required(values, "challenger"), retrieverOption(values, "challenger-retriever"));
	const comparison = comparePaired(baseline, challenger, await loadLabelFiles(required(values, "labels")), {resamples: positiveInteger(values, "resamples"), seed: seedOption(values)});
	process.stdout.write(`${JSON.stringify(comparison, null, "\t")}\n`);
}

const TIERS_WITH_WALKS = ["gpu-node", "local"] as const;

function walkTier(values: Values): (typeof TIERS_WITH_WALKS)[number] {
	const tier = required(values, "tier");
	if (!(TIERS_WITH_WALKS as readonly string[]).includes(tier)) throw new SelectionError("INVALID_ARGUMENTS", `--tier must be one of ${TIERS_WITH_WALKS.join(", ")}`);
	return tier as (typeof TIERS_WITH_WALKS)[number];
}

async function costOrderCommand(args: readonly string[]): Promise<void> {
	// Reads row counts only, so the order is fixed before any score is opened.
	const values = parseStrict(args, ["tier", "vectors", "out"]);
	const tier = walkTier(values);
	const vectors = required(values, "vectors");
	const candidates = tier === "local" ? localCandidates(await readLocalSets(vectors)) : gpuNodeCandidates(await readMeasuredSets(vectors));
	const order = registerCostOrder(tier, candidates, new Date().toISOString());
	await writeNew(required(values, "out"), `${JSON.stringify(order, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify({tier, candidates: order.candidates.length, digest: order.digest})}\n`);
}

/** Every saved report in `dir`, keyed by engine name; two reports for one engine are refused. */
async function runsByEngine(dir: string): Promise<Map<string, PairedRun>> {
	const runs = new Map<string, PairedRun>();
	for (const name of (await readdir(dir)).filter((entry) => entry.endsWith(".json")).sort()) {
		const path = join(dir, name);
		const run = pairedRunFromReport(await readFile(path, "utf8"), path, "semantic");
		const earlier = runs.get(run.engine);
		if (earlier !== undefined) throw new SelectionError("INVALID_ARGUMENTS", `${earlier.source} and ${path} are both ${run.engine}`);
		runs.set(run.engine, run);
	}
	return runs;
}

async function walkCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["tier", "order", "vectors", "latency", "runs", "labels", "seed", "resamples", "out"], {resamples: String(DEFAULT_RESAMPLES)});
	const tier = walkTier(values);
	const order = JSON.parse(await readFile(required(values, "order"), "utf8")) as CostOrder;
	const latencyPath = required(values, "latency");
	const latencyText = await readFile(latencyPath, "utf8");
	const vectors = required(values, "vectors");
	const localSets = tier === "local" ? await readLocalSets(vectors) : null;
	const gates = localSets !== null ? localGates(localSets, parseLocalLatency(latencyText, latencyPath)) : gpuNodeGates(await readMeasuredSets(vectors), parseGpuNodeLatency(latencyText, latencyPath));
	const labels = await loadLabelFiles(required(values, "labels"));
	const runs = await runsByEngine(required(values, "runs"));
	const options = {resamples: positiveInteger(values, "resamples"), seed: seedOption(values)};
	const runFor = (engine: string): PairedRun => {
		const run = runs.get(engine);
		if (run === undefined) throw new SelectionError("GATE_INPUT_MISSING", `no saved run for ${engine} in ${values.runs}`);
		return run;
	};
	const log = runWalk({tier, order, gates, compare: (incumbent, challenger) => comparePaired(runFor(incumbent), runFor(challenger), labels, options)});
	const record = {...log, withoutVectors: localSets === null ? [] : localWithoutVectors(localSets), labels: {files: list(required(values, "labels")), digest: labelDigest(labels)}, resamples: options.resamples, seed: options.seed};
	await writeNew(required(values, "out"), `${JSON.stringify(record, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify({tier, choice: log.choice, comparisons: log.comparisons, replacements: log.replacements})}\n`);
}

async function rerankPoolCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["vectors", "corpus", "queries", "semantic", "semantic-run", "keyword-run", "out"]);
	const configuration = resolveBakeoffConfiguration(required(values, "semantic"));
	if (configuration.mode.kind !== "chunks") throw new SelectionError("INVALID_ARGUMENTS", `${configuration.name} has no chunks for the reranker to read; name a chunks configuration`);
	const corpusRoot = required(values, "corpus");
	const pin = await pinCorpus(corpusRoot);
	const vectors = await AdapterVectors.open(configuration.adapter, required(values, "vectors"), pin);
	const setName = chunkSetName(configuration.mode.target);
	const set = await vectors.set(setName);
	const index = buildScanIndex(set, configuration.dimension);
	const queryVectors = querySetVectors(await vectors.set(QUERY_SET), configuration.dimension);
	const allQueries = await loadQuerySet(required(values, "queries"));
	const queries = selectSplit(allQueries, "dev");
	// The saved runs are the controls: a fresh ranking must agree with them as deep as they go.
	const semanticRun = new Map((await loadPairedRun(required(values, "semantic-run"), "semantic")).queries.map((query) => [query.id, query.ranking]));
	const keywordRun = new Map((await loadPairedRun(required(values, "keyword-run"), "keyword")).queries.map((query) => [query.id, query.ranking]));
	const rowsByDocument = new Map<number, number[]>();
	index.rowDocument.forEach((documentPosition, row) => rowsByDocument.set(documentPosition, [...(rowsByDocument.get(documentPosition) ?? []), row]));
	const positionOf = new Map(index.documents.map((path, position) => [path, position]));
	const fts5 = await openFts5Index(corpusRoot, "best-chunk");
	const poolQueries: RerankPool["queries"] = [];
	try {
		for (const query of queries) {
			const vector = queryVectors.get(sha256Hex(query.query));
			if (vector === undefined) throw new SelectionError("INVALID_ARGUMENTS", `no ${configuration.adapter.name} vector for ${query.id}`);
			const rowScores = new Float64Array(index.rows);
			const best = new Float64Array(index.documents.length).fill(-Infinity);
			for (let row = 0; row < index.rows; row++) {
				let dot = 0;
				const offset = row * index.dimension;
				for (let position = 0; position < index.dimension; position++) dot += index.matrix[offset + position] * vector[position];
				rowScores[row] = dot;
				if (dot > best[index.rowDocument[row]]) best[index.rowDocument[row]] = dot;
			}
			const semantic = index.documents
				.map((path, position) => ({path, score: best[position]}))
				.sort((left, right) => right.score - left.score || byCodeUnits(left.path, right.path))
				.slice(0, RERANK_POOL_DEPTH)
				.map((entry) => entry.path);
			const keyword = rankFts5(fts5.index, query.query, FTS5_KEYWORD_SETTINGS, RERANK_POOL_DEPTH);
			assertSameTop(semantic, semanticRun.get(query.id), `${configuration.name} ${query.id}`);
			assertSameTop(keyword, keywordRun.get(query.id), `fts5-keyword ${query.id}`);
			const chunksOf = (doc: string): ScoredChunk[] => {
				const position = positionOf.get(doc);
				return position === undefined ? [] : (rowsByDocument.get(position) ?? []).map((row) => ({name: set.rows[row].name, sha256: set.rows[row].sha256, cosine: rowScores[row]}));
			};
			poolQueries.push({id: query.id, query: query.query, semantic, keyword, documents: poolDocuments(semantic, keyword, chunksOf)});
		}
	} finally {
		fts5.close();
	}
	const pool: RerankPool = {
		schemaVersion: RERANK_POOL_SCHEMA_VERSION,
		createdAt: new Date().toISOString(),
		corpusManifestDigest: pin.manifestDigest,
		queriesDigest: querySetDigest(queries, "dev"),
		depth: RERANK_POOL_DEPTH,
		semantic: {engine: configuration.name, adapter: configuration.adapter.name, adapterDigest: adapterDigest(configuration.adapter), set: setName, dimension: configuration.dimension},
		keyword: {engine: "fts5-keyword"},
		queries: poolQueries,
	};
	await writeNew(required(values, "out"), `${JSON.stringify(pool)}\n`);
	const documents = poolQueries.reduce((total, query) => total + query.documents.length, 0);
	const withoutChunks = poolQueries.flatMap((query) => query.documents.filter((entry) => entry.chunks.length === 0).map((entry) => `${query.id} ${entry.doc}`));
	process.stdout.write(`${JSON.stringify({queries: poolQueries.length, documents, chunks: poolChunkRefs(pool).length, distinctChunks: new Set(poolChunkRefs(pool).map((ref) => ref.chunk.name)).size, withoutChunks})}\n`);
}

async function loadPool(path: string): Promise<RerankPool> {
	return parseRerankPool(await readFile(path, "utf8"), path);
}

async function loadTexts(path: string): Promise<Map<string, string>> {
	const lines = (await readFile(path, "utf8")).split("\n").filter((line) => line.length > 0);
	return new Map(lines.map((line) => JSON.parse(line) as {name: string; text: string}).map((entry) => [entry.name, entry.text]));
}

async function rerankTextsCommand(args: readonly string[]): Promise<void> {
	// Runs on the GPU node: the chunk texts are replanned with the embedding runtime's tokenizer and checked by hash.
	const values = parseStrict(args, ["pool", "corpus", "tei", "out"]);
	const pool = await loadPool(required(values, "pool"));
	const adapter = resolveAdapter(pool.semantic.adapter);
	if (adapterDigest(adapter) !== pool.semantic.adapterDigest) throw new SelectionError("INVALID_ARGUMENTS", `${adapter.name} is now ${adapterDigest(adapter)}; the pool was built under ${pool.semantic.adapterDigest}`);
	const corpusRoot = required(values, "corpus");
	const pin = await pinCorpus(corpusRoot);
	if (pin.manifestDigest !== pool.corpusManifestDigest) throw new SelectionError("CORPUS_PIN_MISMATCH", `${corpusRoot} has manifest ${pin.manifestDigest}; the pool was built from ${pool.corpusManifestDigest}`);
	const runtime = new TeiClient({baseUrl: required(values, "tei"), adapter, maxAttempts: 4, sleep});
	assertServesAdapter(await runtime.info(), adapter);
	const documents = (await loadCorpusDocuments(corpusRoot)).slice().sort((left, right) => byCodeUnits(left.path, right.path));
	const plan = await planChunks(documents, Number(pool.semantic.set.replace(/^chunks-/, "")), runtime);
	const texts = chunkTexts(pool, plan.inputs, sha256Hex);
	const lines = [...texts.entries()].sort(([left], [right]) => byCodeUnits(left, right)).map(([name, text]) => JSON.stringify({name, text}));
	await writeNew(required(values, "out"), `${lines.join("\n")}\n`);
	process.stdout.write(`${JSON.stringify({chunks: texts.size, passes: plan.passes})}\n`);
}

interface QueryPairs {
	readonly queryId: string;
	readonly query: string;
	readonly chunks: string[];
}

/** Each query's distinct pooled chunks, or only the seeded parity sample when `--sample` is set. */
function pairsByQuery(pool: RerankPool, values: Values): QueryPairs[] {
	const sample = values.sample === undefined ? null : samplePairs(pool, positiveInteger(values, "sample"), seedOption(values));
	const wanted = sample === null ? null : new Set(sample.map((pair) => `${pair.queryId}\n${pair.chunk}`));
	return pool.queries
		.map((query) => ({
			queryId: query.id,
			query: query.query,
			chunks: [...new Set(query.documents.flatMap((entry) => entry.chunks.map((chunk) => chunk.name)))].filter((name) => wanted === null || wanted.has(`${query.id}\n${name}`)),
		}))
		.filter((entry) => entry.chunks.length > 0);
}

function textOf(texts: ReadonlyMap<string, string>, name: string): string {
	const text = texts.get(name);
	if (text === undefined) throw new SelectionError("CHUNK_TEXT_MISMATCH", `the texts file has no ${name}`);
	return text;
}

async function rerankPairsCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["pool", "texts", "reranker", "out", "sample", "seed"]);
	const adapter = resolveReranker(required(values, "reranker"));
	const pool = await loadPool(required(values, "pool"));
	const texts = await loadTexts(required(values, "texts"));
	const lines = pairsByQuery(pool, values).flatMap((entry) =>
		entry.chunks.map((chunk) => {
			const pair = formatPair(adapter, entry.query, textOf(texts, chunk));
			return JSON.stringify({queryId: entry.queryId, chunk, text_1: pair.query, text_2: pair.document});
		}),
	);
	await writeNew(required(values, "out"), `${lines.join("\n")}\n`);
	process.stdout.write(`${JSON.stringify({pairs: lines.length, sample: values.sample ?? null})}\n`);
}

async function rerankScoreCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["pool", "texts", "reranker", "url", "out", "sample", "seed", "batch"], {batch: "64"});
	const adapter = resolveReranker(required(values, "reranker"));
	const pool = await loadPool(required(values, "pool"));
	const texts = await loadTexts(required(values, "texts"));
	const client = new RerankerClient({baseUrl: required(values, "url"), adapter});
	const batch = positiveInteger(values, "batch");
	const lines: string[] = [];
	const perQueryMs: number[] = [];
	for (const entry of pairsByQuery(pool, values)) {
		const started = performance.now();
		for (let offset = 0; offset < entry.chunks.length; offset += batch) {
			const names = entry.chunks.slice(offset, offset + batch);
			const scores = await client.score(entry.query, names.map((name) => textOf(texts, name)));
			names.forEach((chunk, position) => lines.push(JSON.stringify({queryId: entry.queryId, chunk, score: scores[position]})));
		}
		perQueryMs.push(performance.now() - started);
	}
	const out = required(values, "out");
	await writeNew(out, `${lines.join("\n")}\n`);
	const summary = {scorer: "vllm", reranker: adapter.name, adapterDigest: rerankerDigest(adapter), pairs: lines.length, queries: perQueryMs.length, batch, sample: values.sample ?? null, perQueryP50Ms: nearestRankPercentile(perQueryMs, 50), perQueryP95Ms: nearestRankPercentile(perQueryMs, 95)};
	await writeNew(`${out}.summary.json`, `${JSON.stringify(summary, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify(summary)}\n`);
}

async function loadPairScores(path: string): Promise<PairScore[]> {
	return parseRerankScoreRows(await readFile(path, "utf8"), path);
}

async function rerankParityCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["vllm", "reference"]);
	const result = checkParity(await loadPairScores(required(values, "vllm")), await loadPairScores(required(values, "reference")));
	process.stdout.write(`${JSON.stringify(result, null, "\t")}\n`);
	if (!result.passed) throw new SelectionError("PARITY_OVER_TOLERANCE", `the largest vLLM to reference difference is ${result.maxAbsoluteDifference}, over ${result.tolerance}`);
}

/** `path` or `path#retriever` for each saved report. */
async function reportRuns(text: string): Promise<PairedRun[]> {
	return Promise.all(
		list(text).map((entry) => {
			const [path, retriever] = entry.split("#");
			return loadPairedRun(path, retriever === undefined ? undefined : retrieverOption({retriever}, "retriever"));
		}),
	);
}

/** `name=path` for each reranker score file over `--rerank-pool`. */
async function rerankedRuns(values: Values, pool: RerankPool, queries: readonly EvalQuery[]): Promise<{name: string; run: PairedRun}[]> {
	const entries = values["rerank-scores"] === undefined ? [] : list(values["rerank-scores"]);
	return Promise.all(
		entries.map(async (entry) => {
			const [name, path] = entry.split("=");
			if (name === undefined || path === undefined) throw new SelectionError("INVALID_ARGUMENTS", `--rerank-scores takes name=path entries, not "${entry}"`);
			return {name, run: rerankedRun(pool, queries, name, parseRerankScores(await readFile(path, "utf8"), path), path)};
		}),
	);
}

async function judgePoolCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["queries", "labels", "reports", "runs", "fused-pools", "rerank-pool", "rerank-scores", "cap-usd", "out"], {"cap-usd": "8"});
	const capUsd = parseCapUsd(required(values, "cap-usd"));
	const queries = await loadQuerySet(required(values, "queries"));
	const runs: PairedRun[] = values.reports === undefined ? [] : await reportRuns(values.reports);
	for (const path of values.runs === undefined ? [] : list(values.runs)) runs.push(parsePairedRunFile(await readFile(path, "utf8"), path));
	for (const path of values["fused-pools"] === undefined ? [] : list(values["fused-pools"])) runs.push(poolListRun(await loadPool(path), queries, "fused", path));
	if (values["rerank-pool"] !== undefined) runs.push(...(await rerankedRuns(values, await loadPool(values["rerank-pool"]), queries)).map((entry) => entry.run));
	const pool = unjudgedFromRuns(queries, runs, await loadLabelFiles(required(values, "labels")), new Date().toISOString());
	const projection = projectMuseSpend(pool?.pairs.length ?? 0, capUsd);
	const perRun = Object.fromEntries(runs.map((run) => [runName(run), pool?.pairs.filter((pair) => pair.ranks[runName(run)] !== undefined).length ?? 0]));
	const summary = {runs: runs.length, newPairs: pool?.pairs.length ?? 0, perRun, distinctDocuments: new Set(pool?.pairs.map((pair) => pair.doc) ?? []).size, projection};
	if (pool !== null) await writeNew(required(values, "out"), `${JSON.stringify(pool, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify(summary, null, "\t")}\n`);
	assertSpendWithinCap(projection);
}

async function rerankCompareCommand(args: readonly string[]): Promise<void> {
	// Each reranker's order against the semantic first stage and against the fused list, under D1's rule.
	const values = parseStrict(args, ["queries", "labels", "rerank-pool", "rerank-scores", "resamples", "seed", "out"], {resamples: String(DEFAULT_RESAMPLES), seed: "20261008"});
	const queries = await loadQuerySet(required(values, "queries"));
	const poolPath = required(values, "rerank-pool");
	const pool = await loadPool(poolPath);
	const labels = await loadLabelFiles(required(values, "labels"));
	const options = {resamples: positiveInteger(values, "resamples"), seed: seedOption(values)};
	// These rankings are built here and carry no earlier scores, so they are scored under these labels only.
	const scoredHere = (run: PairedRun): PairedRun => ({...run, labelDigest: labelDigest(labels)});
	const firstStage = scoredHere(poolListRun(pool, queries, "semantic", poolPath));
	const fused = scoredHere(poolListRun(pool, queries, "fused", poolPath));
	const reranked = await rerankedRuns(values, pool, queries);
	if (reranked.length === 0) throw new SelectionError("NOTHING_TO_COMPARE", "--rerank-scores names no reranker");
	const comparisons = reranked.flatMap(({name, run}) =>
		[firstStage, fused].map((baseline) => {
			const comparison = comparePaired(baseline, scoredHere(run), labels, options);
			return {reranker: name, baseline: runName(baseline), challengerWins: challengerWins(comparison), comparison};
		}),
	);
	const record = {pool: poolPath, labels: {files: list(required(values, "labels")), digest: labelDigest(labels)}, resamples: options.resamples, seed: options.seed, familyWiseControl: "none", comparisons};
	await writeNew(required(values, "out"), `${JSON.stringify(record, null, "\t")}\n`);
	for (const entry of comparisons) {
		const {ndcg10, cappedRecall10} = entry.comparison;
		process.stdout.write(`${entry.reranker} vs ${entry.baseline}: nDCG@10 ${ndcg10.baselineMean.toFixed(3)} -> ${ndcg10.challengerMean.toFixed(3)} [${ndcg10.interval.map((bound) => bound.toFixed(3)).join(", ")}], capped recall@10 gain [${cappedRecall10.interval.map((bound) => bound.toFixed(3)).join(", ")}], wins ${entry.challengerWins}\n`);
	}
}

/** A fresh semantic session at depth 100 over a GPU-rig or local configuration. */
async function semanticSession(name: string, values: Values, corpusRoot: string): Promise<{rank: (query: string) => Promise<readonly string[]>; close: () => Promise<void>}> {
	const vectorsRoot = required(values, "vectors");
	if (localConfigurations().some((configuration) => configuration.name === name)) {
		const modelsRoot = required(values, "models");
		const session = await openLocalEngineSession(resolveLocalConfiguration(name), corpusRoot, {vectorsRoot, openRuntime: (adapter) => openLocalRuntime(adapter, {modelsRoot}), pinCorpus, clock: performanceClock}, RERANK_POOL_DEPTH);
		return {rank: async (query) => (await session.rank(query)).semantic ?? [], close: async () => { await session.close?.(); }};
	}
	const configuration = resolveBakeoffConfiguration(name);
	const vectors = await AdapterVectors.open(configuration.adapter, vectorsRoot, await pinCorpus(corpusRoot));
	const session = await vectors.session(configuration, performanceClock, RERANK_POOL_DEPTH);
	return {rank: async (query) => (await session.rank(query)).semantic ?? [], close: () => Promise.resolve()};
}

async function fusedRunCommand(args: readonly string[]): Promise<void> {
	// D3's fused sanity line for one configuration: fresh depth-100 legs, each checked against its saved run.
	const values = parseStrict(args, ["configuration", "vectors", "models", "corpus", "queries", "semantic-run", "keyword-run", "out"]);
	const name = required(values, "configuration");
	const corpusRoot = required(values, "corpus");
	const pin = await pinCorpus(corpusRoot);
	const queries = selectSplit(await loadQuerySet(required(values, "queries")), "dev");
	const semanticRun = new Map((await loadPairedRun(required(values, "semantic-run"), "semantic")).queries.map((query) => [query.id, query.ranking]));
	const keywordRun = new Map((await loadPairedRun(required(values, "keyword-run"), "keyword")).queries.map((query) => [query.id, query.ranking]));
	const session = await semanticSession(name, values, corpusRoot);
	const fts5 = await openFts5Index(corpusRoot, "best-chunk");
	const ranked: PairedRun["queries"][number][] = [];
	try {
		for (const query of queries) {
			const semantic = await session.rank(query.query);
			const keyword = rankFts5(fts5.index, query.query, FTS5_KEYWORD_SETTINGS, RERANK_POOL_DEPTH);
			assertSameTop(semantic, semanticRun.get(query.id), `${name} ${query.id}`);
			assertSameTop(keyword, keywordRun.get(query.id), `fts5-keyword ${query.id}`);
			ranked.push({id: query.id, split: query.split, ranking: fuseLegs(semantic, keyword)});
		}
	} finally {
		fts5.close();
		await session.close?.();
	}
	const out = required(values, "out");
	const run: PairedRun = {source: out, engine: `${name}+fts5-keyword`, retriever: "fused", corpusDigest: pin.manifestDigest, queryDigest: querySetDigest(queries, "dev"), labelDigest: null, queries: ranked};
	await writeNew(out, `${JSON.stringify(run)}\n`);
	process.stdout.write(`${JSON.stringify({engine: run.engine, queries: ranked.length})}\n`);
}

const COMMANDS: ReadonlyMap<string, (args: readonly string[]) => Promise<void>> = new Map([
	["embed", embedCommand],
	["capture", captureCommand],
	["scan-timing", scanTimingCommand],
	["unjudged", unjudgedCommand],
	["additive", additiveCommand],
	["compare", compareCommand],
	["cost-order", costOrderCommand],
	["walk", walkCommand],
	["rerank-pool", rerankPoolCommand],
	["rerank-texts", rerankTextsCommand],
	["rerank-pairs", rerankPairsCommand],
	["rerank-score", rerankScoreCommand],
	["rerank-parity", rerankParityCommand],
	["judge-pool", judgePoolCommand],
	["rerank-compare", rerankCompareCommand],
	["fused-run", fusedRunCommand],
]);

async function main(argv: readonly string[]): Promise<void> {
	const [command, ...rest] = argv;
	const run = command === undefined ? undefined : COMMANDS.get(command);
	if (run === undefined) throw new BakeoffError("INVALID_ARGUMENTS", `unknown command "${command ?? ""}"; use ${[...COMMANDS.keys()].join(", ")}`);
	await run(rest);
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`bakeoff failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
