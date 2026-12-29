/*
 * The results report: a JSON file that keeps every saved ranking (so `rescore` can rerun the
 * metrics against later labels) and a Markdown summary of the same numbers for human review.
 */
import {existsSync} from "node:fs";
import {rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";

import type {CorpusPin} from "./corpus-pin.ts";
import {PROBE_MIN_COSINE, RETRIEVERS, SAVED_DEPTH, type EmbeddingIdentity, type Rankings, type RetrieverName, type SessionEmbedding} from "./engines.ts";
import {EvalError} from "./errors.ts";
import {byCodeUnits, SPLITS, type LabelIndex, type Split, type SplitSelection} from "./inputs.ts";
import {scoreQuery, summarize, type QueryScore, type SliceSummary} from "./metrics.ts";

export const REPORT_SCHEMA_VERSION = 1;

export interface InputPin {
	readonly source: string;
	readonly digest: string;
	readonly count: number;
}

export interface QueryRecord {
	readonly id: string;
	readonly query: string;
	readonly split: Split;
	readonly tags: readonly string[];
	readonly rankings: Rankings;
	readonly scores: Partial<Record<RetrieverName, QueryScore>>;
}

export interface SummaryLine extends SliceSummary {
	readonly retriever: RetrieverName;
	readonly slice: string;
}

export interface LatencyReport {
	readonly transport: "mcp-stdio";
	/** The spawned server and the version it reported in its MCP handshake. */
	readonly server: {readonly command: string; readonly version: string};
	readonly tool: "aidb_search";
	readonly searchMode: string;
	readonly warmupMs: number;
	readonly samples: number;
	readonly repeats: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
}

/** For an engine the MCP does not serve: per-query ranking time in this process, after the index was built. */
export interface InProcessLatencyReport {
	readonly transport: "in-process";
	/** Building the engine's index when the session opened; not sampled. */
	readonly indexBuildMs: number | null;
	readonly samples: number;
	readonly repeats: 1;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
}

export interface RunChecks {
	readonly retrieverHits: Partial<Record<RetrieverName, {readonly queriesWithHits: number; readonly queriesWithoutHits: number}>>;
	readonly embedding: {
		readonly expected: EmbeddingIdentity;
		readonly loaded: SessionEmbedding;
		/** Null when the engine is not served through the MCP. */
		readonly served: {readonly engine: string; readonly embedderEnabled: boolean} | null;
	} | null;
	/** Null, as is `mcpAgreement`, when the engine is not served through the MCP and no MCP check ran. */
	readonly servedEngine: string | null;
	readonly mcpAgreement: {readonly retriever: RetrieverName; readonly queriesCompared: number; readonly pathsCompared: number; readonly readRoot: string} | null;
	readonly corpusUnchangedDuringRun: true;
}

export interface RunReport {
	readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
	readonly kind: "run" | "rescore";
	readonly createdAt: string;
	readonly engine: {
		readonly name: string;
		readonly description: string;
		readonly retrievers: readonly RetrieverName[];
		readonly embedding: EmbeddingIdentity | null;
	};
	readonly pins: {
		readonly corpus: CorpusPin;
		/** `allQueryIds` lists every query in the file, all splits, so `rescore` can refuse a mistyped label. */
		readonly queries: InputPin & {readonly split: SplitSelection; readonly allQueryIds: readonly string[]};
		/** Null when the run had no labels: every query is then reported unjudged. */
		readonly labels: (InputPin & {readonly outsideRun: number}) | null;
	};
	readonly checks: RunChecks;
	readonly latency: LatencyReport | InProcessLatencyReport;
	readonly rescoredFrom?: {readonly source: string; readonly createdAt: string; readonly labels: InputPin | null};
	readonly summary: readonly SummaryLine[];
	readonly queries: readonly QueryRecord[];
}

interface RankedQuery {
	readonly id: string;
	readonly query: string;
	readonly split: Split;
	readonly tags: readonly string[];
	readonly rankings: Rankings;
}

/** Slices: every query, each split when more than one ran, then each tag, each on its own line. */
function slices(queries: readonly RankedQuery[]): {readonly name: string; readonly members: (query: RankedQuery) => boolean}[] {
	const splits = SPLITS.filter((split) => queries.some((query) => query.split === split));
	const tags = [...new Set(queries.flatMap((query) => query.tags))].sort(byCodeUnits);
	return [
		{name: "all", members: () => true},
		...(splits.length > 1 ? splits.map((split) => ({name: `split:${split}`, members: (query: RankedQuery) => query.split === split})) : []),
		...tags.map((tag) => ({name: tag, members: (query: RankedQuery) => query.tags.includes(tag)})),
	];
}

export function scoreRankings(
	queries: readonly RankedQuery[],
	retrievers: readonly RetrieverName[],
	labels: LabelIndex,
): {queries: QueryRecord[]; summary: SummaryLine[]} {
	const records: QueryRecord[] = queries.map((query) => {
		const scores: Partial<Record<RetrieverName, QueryScore>> = {};
		for (const retriever of retrievers) {
			const ranking = query.rankings[retriever];
			if (ranking === undefined) throw new EvalError("INVALID_RUN_FILE", `${query.id} has no ${retriever} ranking`);
			scores[retriever] = scoreQuery(ranking, labels.get(query.id));
		}
		return {id: query.id, query: query.query, split: query.split, tags: query.tags, rankings: query.rankings, scores};
	});
	const summary: SummaryLine[] = [];
	for (const retriever of retrievers) {
		for (const slice of slices(records)) {
			const scores = records.filter(slice.members).map((record) => record.scores[retriever] as QueryScore);
			summary.push({retriever, slice: slice.name, ...summarize(scores)});
		}
	}
	return {queries: records, summary};
}

const rankingsSchema = z.partialRecord(z.enum(RETRIEVERS), z.array(z.string()));
const savedReportSchema = z.looseObject({
	schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
	kind: z.enum(["run", "rescore"]),
	createdAt: z.string(),
	engine: z.looseObject({name: z.string(), retrievers: z.array(z.enum(RETRIEVERS)).min(1)}),
	pins: z.looseObject({
		corpus: z.looseObject({manifestDigest: z.string()}),
		queries: z.looseObject({digest: z.string(), allQueryIds: z.array(z.string()).min(1)}),
	}),
	queries: z
		.array(z.looseObject({id: z.string(), query: z.string(), split: z.enum(SPLITS), tags: z.array(z.string()), rankings: rankingsSchema}))
		.min(1),
});

/** A missing ranking would score as 0 and a repeated path would count its gain twice, so both are refused. */
function assertScorableRankings(
	report: {readonly engine: {readonly retrievers: readonly RetrieverName[]}; readonly queries: readonly {readonly id: string; readonly rankings: Rankings}[]},
	source: string,
): void {
	for (const query of report.queries) {
		for (const retriever of report.engine.retrievers) {
			const ranking = query.rankings[retriever];
			if (ranking === undefined) throw new EvalError("INVALID_RUN_FILE", `${source}: ${query.id} has no ${retriever} ranking`);
			if (ranking.length > SAVED_DEPTH) {
				throw new EvalError("INVALID_RUN_FILE", `${source}: ${query.id} ${retriever} ranking has ${ranking.length} entries; at most ${SAVED_DEPTH} are saved`);
			}
			if (new Set(ranking).size !== ranking.length) throw new EvalError("INVALID_RUN_FILE", `${source}: ${query.id} ${retriever} ranking repeats a path`);
		}
	}
}

/** Validates the parts `rescore` depends on; the rest of a saved report is carried over as written. */
export function parseSavedReport(text: string, source: string): RunReport {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new EvalError("INVALID_RUN_FILE", `${source} is not JSON: ${(error as Error).message}`);
	}
	const parsed = savedReportSchema.safeParse(value);
	if (!parsed.success) {
		const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
		throw new EvalError("INVALID_RUN_FILE", `${source}: ${issues}`);
	}
	assertScorableRankings(parsed.data, source);
	return parsed.data as unknown as RunReport;
}

function formatMetric(value: number | undefined): string {
	return value === undefined ? "n/a" : value.toFixed(3);
}

function formatCorpusGit(git: CorpusPin["git"]): string {
	if ("unavailable" in git) return `not recorded (${git.unavailable})`;
	return `${git.commit}${git.dirty ? " (working tree dirty; the manifest digest is authoritative)" : ""}`;
}

export function renderMarkdown(report: RunReport): string {
	const {pins, checks, latency} = report;
	const lines = [
		`# Search evaluation: ${report.engine.name}, ${pins.queries.split} split`,
		"",
		`${report.kind === "rescore" ? "Rescored" : "Run"} ${report.createdAt}. ${report.engine.description}.`,
		"",
		"## Inputs",
		"",
		"| Input | Pin |",
		"|---|---|",
		`| Corpus | ${pins.corpus.root}, ${pins.corpus.documentCount} documents, manifest ${pins.corpus.manifestDigest} |`,
		`| Corpus commit | ${formatCorpusGit(pins.corpus.git)} |`,
		`| Queries | ${pins.queries.source}, ${pins.queries.count} queries, split ${pins.queries.split}, ${pins.queries.digest} |`,
		pins.labels === null
			? "| Labels | none: every query is unjudged |"
			: `| Labels | ${pins.labels.source}, ${pins.labels.count} rows (${pins.labels.outsideRun} for queries outside this run), ${pins.labels.digest} |`,
	];
	if (report.rescoredFrom !== undefined) {
		lines.push(`| Rescored from | ${report.rescoredFrom.source} (run ${report.rescoredFrom.createdAt}) |`);
	}
	lines.push(
		"",
		"## Checks",
		"",
		...Object.entries(checks.retrieverHits).map(
			([retriever, hits]) => `- ${retriever}: hits for ${hits.queriesWithHits} of ${hits.queriesWithHits + hits.queriesWithoutHits} queries`,
		),
		checks.embedding === null
			? "- embedding: none expected (keyword only)"
			: `- embedding: expected ${checks.embedding.expected.model} at ${checks.embedding.expected.dimension}d; loaded ${checks.embedding.loaded.vectorCount} vectors at ${checks.embedding.loaded.storedDimensions.join(", ")}d; the live embedder re-embedded ${checks.embedding.loaded.probe.documents} cached documents at minimum cosine ${checks.embedding.loaded.probe.minCosine.toFixed(5)} (threshold ${PROBE_MIN_COSINE})${checks.embedding.served === null ? "" : `; the MCP embedder is ${checks.embedding.served.embedderEnabled ? "enabled" : "disabled"}`}`,
		...mcpCheckLines(checks),
		"- corpus manifest unchanged from start to end of the run",
		"",
		"## Speed",
		"",
		speedLine(latency, report.kind === "rescore"),
		"",
		"## Metrics",
		"",
		"Means over scored queries. Unjudged queries have no label rows; no-relevant queries are judged but grade nothing above 0. Neither is counted as a zero.",
		"",
		"| Retriever | Slice | Queries | Scored | Unjudged | No relevant | nDCG@10 | Capped recall@10 | MRR | Recall@50 |",
		"|---|---|---|---|---|---|---|---|---|---|",
		...report.summary.map(
			(line) =>
				`| ${line.retriever} | ${line.slice} | ${line.queries} | ${line.scored} | ${line.unjudged} | ${line.noRelevant} | ${formatMetric(line.means?.ndcg10)} | ${formatMetric(line.means?.cappedRecall10)} | ${formatMetric(line.means?.mrr)} | ${formatMetric(line.means?.recall50)} |`,
		),
		"",
	);
	return lines.join("\n");
}

/** An engine the MCP does not serve gets one line saying so, never an agreement line for a check that did not run. */
function mcpCheckLines(checks: RunChecks): string[] {
	if (checks.servedEngine === null || checks.mcpAgreement === null) {
		return ["- MCP: this engine is not served through the MCP, so no index_status or aidb_search agreement check ran"];
	}
	return [
		`- MCP index_status engine: ${checks.servedEngine}`,
		`- MCP aidb_search order equals the in-process ${checks.mcpAgreement.retriever} ranking: ${checks.mcpAgreement.queriesCompared} queries, ${checks.mcpAgreement.pathsCompared} paths, every answer from read root "${checks.mcpAgreement.readRoot}"`,
	];
}

function speedLine(latency: LatencyReport | InProcessLatencyReport, saved: boolean): string {
	if (latency.transport === "in-process") {
		const build = latency.indexBuildMs === null ? "" : ` Building the index took ${latency.indexBuildMs.toFixed(1)} ms and is not sampled.`;
		return `Not served through the MCP, so this is in-process ranking time, not end-to-end \`aidb_search\`: p50 ${latency.p50Ms.toFixed(1)} ms, p95 ${latency.p95Ms.toFixed(1)} ms, max ${latency.maxMs.toFixed(1)} ms over ${latency.samples} queries.${build}`;
	}
	return `End-to-end \`aidb_search\` through the spawned corpus MCP over stdio (\`${latency.server.command}\`, version ${latency.server.version}), search mode ${latency.searchMode}: p50 ${latency.p50Ms.toFixed(1)} ms, p95 ${latency.p95Ms.toFixed(1)} ms, max ${latency.maxMs.toFixed(1)} ms over ${latency.samples} calls (${latency.repeats} per query). The first call, which loads the corpus${latency.searchMode === "hybrid" ? " and the model and builds the dense index" : ""}, took ${latency.warmupMs.toFixed(1)} ms and is not sampled.${saved ? "" : " The times include the comparison of the files, which this client gets on every read, as the reading process does."}`;
}

function fileStamp(createdAt: string): string {
	return createdAt.replace(/[:.]/g, "").replace(/T/, "-").replace(/\d{3}Z$/, "Z");
}

function outputExists(error: unknown): unknown {
	return (error as NodeJS.ErrnoException).code === "EEXIST" ? new EvalError("OUTPUT_EXISTS", (error as Error).message) : error;
}

/**
 * Never overwrites: a results file is evidence, and a rerun gets its own name. Writes both files or
 * neither, so a failed write cannot leave a JSON file that blocks the rerun.
 */
export async function writeReport(report: RunReport, outDir: string): Promise<{json: string; markdown: string}> {
	const stem = join(outDir, `${fileStamp(report.createdAt)}-${report.engine.name}-${report.pins.queries.split}${report.kind === "rescore" ? "-rescore" : ""}`);
	const json = `${stem}.json`;
	const markdown = `${stem}.md`;
	for (const path of [json, markdown]) {
		if (existsSync(path)) throw new EvalError("OUTPUT_EXISTS", `${path} already exists`);
	}
	try {
		await writeFile(json, `${JSON.stringify(report, null, "\t")}\n`, {flag: "wx"});
	} catch (error) {
		throw outputExists(error);
	}
	try {
		await writeFile(markdown, renderMarkdown(report), {flag: "wx"});
	} catch (error) {
		await rm(json, {force: true});
		throw outputExists(error);
	}
	return {json, markdown};
}
