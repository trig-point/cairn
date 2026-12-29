/*
 * One evaluation run and one rescore. A run ranks every query in process, times the same queries
 * through a spawned MCP, checks the two agree, and aborts instead of reporting if any retriever
 * did less than the configuration claims (design D1, D12). An engine the MCP does not serve
 * (`mcp: null`) has no MCP leg: its report records in-process ranking time and no MCP checks.
 */
import {readFile} from "node:fs/promises";

import type {CorpusPin} from "./corpus-pin.ts";
import {PROBE_MIN_COSINE, type EngineConfig, type EngineSession, type McpServing, type Rankings, type RetrieverName} from "./engines.ts";
import {EvalError} from "./errors.ts";
import {
	assertLabelsKnown,
	byCodeUnits,
	indexLabels,
	labelDigest,
	loadLabels,
	loadQuerySet,
	querySetDigest,
	selectSplit,
	type EvalQuery,
	type LabelRow,
	type SplitSelection,
} from "./inputs.ts";
import {MCP_SEARCH_LIMIT, measureSearchLatency, parseIndexStatus, parseKeywordOnlyReason, parseSearchAnswer, percentile, type ParsedIndexStatus, type SearchClient, type TimedAnswer} from "./mcp.ts";
import {parseSavedReport, REPORT_SCHEMA_VERSION, scoreRankings, writeReport, type InProcessLatencyReport, type RunChecks, type RunReport} from "./report.ts";

export interface RunOptions {
	readonly corpusRoot: string;
	readonly queriesPath: string;
	readonly labelsPath?: string;
	readonly engine: EngineConfig;
	readonly split: SplitSelection;
	readonly outDir: string;
	readonly latencyRepeats: number;
	readonly warmupTimeoutMs: number;
}

export interface RunDependencies {
	readonly now: () => Date;
	/** Milliseconds from any fixed origin; only differences are used. */
	readonly clock: () => number;
	readonly pinCorpus: (corpusRoot: string) => Promise<CorpusPin>;
	readonly connect: (corpusRoot: string, serving: McpServing) => Promise<SearchClient>;
}

export function assertEmbedding(engine: EngineConfig, session: EngineSession): void {
	if (engine.embedding === null) return;
	const loaded = session.embedding;
	if (loaded === null) throw new EvalError("EMBEDDING_MISMATCH", `${engine.name} expects ${engine.embedding.model} vectors and the session loaded none`);
	if (session.documentCount > 0 && loaded.vectorCount === 0) {
		throw new EvalError("EMPTY_INDEX", `${engine.name} has ${session.documentCount} documents and an empty vector index`);
	}
	if (loaded.vectorCount !== session.documentCount) {
		throw new EvalError("EMBEDDING_MISMATCH", `vectors cover ${loaded.vectorCount} of ${session.documentCount} documents`);
	}
	const wrong = loaded.storedDimensions.filter((dimension) => dimension !== engine.embedding?.dimension);
	if (wrong.length > 0) {
		throw new EvalError("EMBEDDING_MISMATCH", `stored vectors have dimension ${wrong.join(", ")}; ${engine.name} expects ${engine.embedding.dimension}`);
	}
	if (!(loaded.probe.minCosine >= PROBE_MIN_COSINE)) {
		throw new EvalError(
			"EMBEDDING_MISMATCH",
			`the live embedder re-embedded ${loaded.probe.worstDocument} at cosine ${loaded.probe.minCosine.toFixed(4)} to its cached vector; ${engine.name} expects ${engine.embedding.model}, which reproduces at ${PROBE_MIN_COSINE} or above`,
		);
	}
}

export function assertUniqueRankings(queryId: string, rankings: Rankings): void {
	for (const [retriever, ranking] of Object.entries(rankings)) {
		if (new Set(ranking).size !== ranking.length) {
			throw new EvalError("DUPLICATE_IN_RANKING", `${retriever} ranked a document twice for ${queryId}`);
		}
	}
}

/** A correct zero for one query is fine; zero hits for every query means the retriever is not searching. */
export function retrieverHits(retrievers: readonly RetrieverName[], ranked: readonly {readonly id: string; readonly rankings: Rankings}[]): RunChecks["retrieverHits"] {
	const hits: RunChecks["retrieverHits"] = {};
	for (const retriever of retrievers) {
		const queriesWithHits = ranked.filter((query) => (query.rankings[retriever]?.length ?? 0) > 0).length;
		if (queriesWithHits === 0) {
			throw new EvalError("RETRIEVER_RETURNED_NOTHING", `${retriever} returned no hits for any of ${ranked.length} queries`);
		}
		hits[retriever] = {queriesWithHits, queriesWithoutHits: ranked.length - queriesWithHits};
	}
	return hits;
}

export function assertServedIndex(engine: EngineConfig, served: ParsedIndexStatus): void {
	if (engine.mcp === null) throw new EvalError("SEARCH_MODE_MISMATCH", `${engine.name} is not served through the MCP`);
	const expectedEngine = engine.mcp.searchMode === "hybrid" ? "hybrid" : "bm25";
	if (served.engine !== expectedEngine) {
		throw new EvalError("SEARCH_MODE_MISMATCH", `the MCP index_status reports engine ${served.engine}; ${engine.name} expects ${expectedEngine}`);
	}
	if (engine.embedding !== null && !served.embedderEnabled) {
		throw new EvalError("EMBEDDER_UNAVAILABLE", `the MCP index_status reports its embedder disabled; ${engine.name} needs ${engine.embedding.model}`);
	}
}

/** Every timed call must serve the evaluated corpus and return exactly the top MCP_SEARCH_LIMIT of the in-process ranking, in order. */
export function mcpAgreement(
	serving: McpServing,
	answers: readonly TimedAnswer[],
	rankings: ReadonlyMap<string, Rankings>,
	readRoot: string,
): RunChecks["mcpAgreement"] {
	let pathsCompared = 0;
	for (const timed of answers) {
		const parsed = parseSearchAnswer(timed.answer.text);
		if (parsed.readRoot !== readRoot) {
			throw new EvalError("MCP_READ_ROOT_MISMATCH", `aidb_search for ${timed.queryId} read "${parsed.readRoot}"; expected "${readRoot}"`);
		}
		if (parsed.searchMode !== serving.searchMode) {
			const reason = parseKeywordOnlyReason(timed.answer.text);
			throw new EvalError(
				"SEARCH_MODE_MISMATCH",
				`aidb_search for ${timed.queryId} answered in ${parsed.searchMode} mode; expected ${serving.searchMode}${reason === null ? "" : ` (${reason})`}`,
			);
		}
		const expected = (rankings.get(timed.queryId)?.[serving.matches] ?? []).slice(0, MCP_SEARCH_LIMIT);
		const length = Math.max(expected.length, parsed.paths.length);
		for (let position = 0; position < length; position++) {
			if (parsed.paths[position] === expected[position]) continue;
			throw new EvalError(
				"MCP_RANKING_MISMATCH",
				`for ${timed.queryId} at rank ${position + 1} the MCP returned ${parsed.paths[position] ?? "nothing"} and the in-process ${serving.matches} ranking has ${expected[position] ?? "nothing"}`,
			);
		}
		pathsCompared += parsed.paths.length;
	}
	return {retriever: serving.matches, queriesCompared: new Set(answers.map((answer) => answer.queryId)).size, pathsCompared, readRoot};
}

/** `clock` is null when the MCP leg does the timing, so the ranking pass reads no clock. */
async function rankAll(session: EngineSession, queries: readonly EvalQuery[], clock: (() => number) | null): Promise<{id: string; rankings: Rankings; elapsedMs: number}[]> {
	const ranked: {id: string; rankings: Rankings; elapsedMs: number}[] = [];
	for (const query of queries) {
		const started = clock?.() ?? 0;
		const rankings = await session.rank(query.query);
		const elapsedMs = clock === null ? 0 : clock() - started;
		assertUniqueRankings(query.id, rankings);
		ranked.push({id: query.id, rankings, elapsedMs});
	}
	return ranked;
}

export function inProcessLatency(elapsed: readonly number[], indexBuildMs: number | null): InProcessLatencyReport {
	return {
		transport: "in-process",
		indexBuildMs,
		samples: elapsed.length,
		repeats: 1,
		p50Ms: percentile(elapsed, 50),
		p95Ms: percentile(elapsed, 95),
		maxMs: Math.max(...elapsed),
	};
}

async function measureThroughMcp(
	options: RunOptions,
	dependencies: RunDependencies,
	serving: McpServing,
	queries: readonly EvalQuery[],
	rankings: ReadonlyMap<string, Rankings>,
) {
	const client = await dependencies.connect(options.corpusRoot, serving);
	try {
		const latency = await measureSearchLatency(client, queries, {
			now: dependencies.clock,
			repeats: options.latencyRepeats,
			warmupTimeoutMs: options.warmupTimeoutMs,
			expectedSearchMode: serving.searchMode,
		});
		const status = await client.indexStatus();
		if (status.isError) throw new EvalError("MCP_SEARCH_FAILED", `index_status failed: ${status.text}\n${client.stderrTail()}`);
		const served = parseIndexStatus(status.text);
		assertServedIndex(options.engine, served);
		return {latency, served, server: client.server, agreement: mcpAgreement(serving, latency.answers, rankings, client.readRoot)};
	} finally {
		await client.close();
	}
}

export async function runEvaluation(options: RunOptions, dependencies: RunDependencies): Promise<{report: RunReport; files: {json: string; markdown: string}}> {
	const allQueries = await loadQuerySet(options.queriesPath);
	const queries = selectSplit(allQueries, options.split);
	let labels: readonly LabelRow[] | null = null;
	if (options.labelsPath !== undefined) {
		labels = await loadLabels(options.labelsPath);
		assertLabelsKnown(labels, allQueries.map((query) => query.id), options.labelsPath);
	}
	const engine = options.engine;

	const corpusAtStart = await dependencies.pinCorpus(options.corpusRoot);
	if (corpusAtStart.documentCount === 0) throw new EvalError("EMPTY_INDEX", `${options.corpusRoot} has no documents to search`);

	const session = await engine.open(options.corpusRoot);
	let ranked: {id: string; rankings: Rankings; elapsedMs: number}[];
	try {
		if (session.documentCount !== corpusAtStart.documentCount) {
			throw new EvalError("CORPUS_CHANGED_DURING_RUN", `the pin counted ${corpusAtStart.documentCount} documents and the engine loaded ${session.documentCount}`);
		}
		assertEmbedding(engine, session);
		ranked = await rankAll(session, queries, engine.mcp === null ? dependencies.clock : null);
	} finally {
		await session.close?.();
	}
	const hits = retrieverHits(engine.retrievers, ranked);
	const rankingsById = new Map(ranked.map((query) => [query.id, query.rankings]));

	const serving = engine.mcp;
	const measured = serving === null ? null : await measureThroughMcp(options, dependencies, serving, queries, rankingsById);

	const corpusAtEnd = await dependencies.pinCorpus(options.corpusRoot);
	if (corpusAtEnd.manifestDigest !== corpusAtStart.manifestDigest) {
		throw new EvalError("CORPUS_CHANGED_DURING_RUN", `manifest ${corpusAtStart.manifestDigest} at start, ${corpusAtEnd.manifestDigest} at end`);
	}

	const scored = scoreRankings(
		queries.map((query) => ({...query, rankings: rankingsById.get(query.id) ?? {}})),
		engine.retrievers,
		indexLabels(labels ?? []),
	);
	const queryIds = new Set(queries.map((query) => query.id));
	const report: RunReport = {
		schemaVersion: REPORT_SCHEMA_VERSION,
		kind: "run",
		createdAt: dependencies.now().toISOString(),
		engine: {name: engine.name, description: engine.description, retrievers: engine.retrievers, embedding: engine.embedding},
		pins: {
			corpus: corpusAtStart,
			queries: {
				source: options.queriesPath,
				digest: querySetDigest(queries, options.split),
				count: queries.length,
				split: options.split,
				allQueryIds: allQueries.map((query) => query.id).sort(byCodeUnits),
			},
			labels:
				labels === null || options.labelsPath === undefined
					? null
					: {
							source: options.labelsPath,
							digest: labelDigest(labels),
							count: labels.length,
							outsideRun: labels.filter((label) => !queryIds.has(label.queryId)).length,
						},
		},
		checks: {
			retrieverHits: hits,
			embedding:
				engine.embedding === null || session.embedding === null
					? null
					: {
							expected: engine.embedding,
							loaded: session.embedding,
							served: measured === null ? null : {engine: measured.served.engine, embedderEnabled: measured.served.embedderEnabled},
						},
			servedEngine: measured?.served.engine ?? null,
			mcpAgreement: measured?.agreement ?? null,
			corpusUnchangedDuringRun: true,
		},
		latency:
			serving === null || measured === null
				? inProcessLatency(
						ranked.map((query) => query.elapsedMs),
						session.indexBuildMs ?? null,
					)
				: {
						transport: "mcp-stdio",
						server: measured.server,
						tool: "aidb_search",
						searchMode: serving.searchMode,
						warmupMs: measured.latency.warmupMs,
						samples: measured.latency.samples,
						repeats: options.latencyRepeats,
						p50Ms: measured.latency.p50Ms,
						p95Ms: measured.latency.p95Ms,
						maxMs: measured.latency.maxMs,
					},
		summary: scored.summary,
		queries: scored.queries,
	};
	return {report, files: await writeReport(report, options.outDir)};
}

export interface RescoreOptions {
	readonly runPath: string;
	readonly labelsPath: string;
	readonly outDir: string;
}

/** Reruns the metrics over a saved run's rankings, so a baseline and a new engine share one label digest. */
export async function rescoreRun(options: RescoreOptions, now: () => Date): Promise<{report: RunReport; files: {json: string; markdown: string}}> {
	let text: string;
	try {
		text = await readFile(options.runPath, "utf8");
	} catch (error) {
		throw new EvalError("FILE_UNREADABLE", `${options.runPath}: ${(error as Error).message}`);
	}
	const saved = parseSavedReport(text, options.runPath);
	const labels = await loadLabels(options.labelsPath);
	assertLabelsKnown(labels, saved.pins.queries.allQueryIds, options.labelsPath);
	const queryIds = new Set(saved.queries.map((query) => query.id));
	const scored = scoreRankings(saved.queries, saved.engine.retrievers, indexLabels(labels));
	const report: RunReport = {
		...saved,
		kind: "rescore",
		createdAt: now().toISOString(),
		pins: {
			...saved.pins,
			labels: {
				source: options.labelsPath,
				digest: labelDigest(labels),
				count: labels.length,
				outsideRun: labels.filter((label) => !queryIds.has(label.queryId)).length,
			},
		},
		rescoredFrom: {source: options.runPath, createdAt: saved.createdAt, labels: saved.pins.labels ?? null},
		summary: scored.summary,
		queries: scored.queries,
	};
	return {report, files: await writeReport(report, options.outDir)};
}
