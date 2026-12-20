#!/usr/bin/env node
/*
 * The `local` tier's bake-off CLI (task 2.4). Run from packages/corpus-core with `pnpm exec tsx eval/local-bakeoff.ts`:
 *   embed   --adapter <name> --corpus <root> --expect-manifest <sha256:...> --queries <file> --models <dir> --out <dir> [--targets 256,400,512] [--threads 8]
 *   latency --configuration <name> --vectors <dir> --corpus <root> --models <dir> --queries <file> --out <file> [--count 200] [--warmup 5]
 *   unjudged --vectors <dir> --corpus <root> --models <dir> --queries <file> --labels <file>[,<file>] --out <pool.json>
 *            [--configurations <name>[,<name>]] [--cap-usd 10]
 * Both write only under --out; models load from <models>/<repository>/<revision> after a SHA-256 check.
 */
import {writeFile} from "node:fs/promises";
import {loadavg} from "node:os";
import {join} from "node:path";
import {parseArgs} from "node:util";

import {CHUNK_TARGETS, loadCorpusDocuments} from "./bakeoff-embed.ts";
import {performanceClock} from "./bakeoff-engine.ts";
import {BakeoffError} from "./bakeoff-errors.ts";
import {assertSpendWithinCap, collectUnjudged, parseCapUsd, projectMuseSpend, UNJUDGED_DEPTH} from "./bakeoff-unjudged.ts";
import {MANIFEST_FILE} from "./bakeoff-vectors.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {loadLabels, loadQuerySet, querySetDigest} from "./inputs.ts";
import {LOCAL_ADAPTER_NOTES, resolveLocalAdapter} from "./local-adapters.ts";
import {runLocalEmbedJob, type MachineSample} from "./local-embed.ts";
import {localConfigurations, openLocalEngineSession, resolveLocalConfiguration} from "./local-engine.ts";
import {openLocalRuntime} from "./local-runtime.ts";
import {rankLocalSources} from "./local-unjudged.ts";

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

function sampleMachine(): MachineSample {
	return {loadAverage: loadavg(), maxRssMb: process.resourceUsage().maxRSS / 1024};
}

async function writeNew(path: string, text: string): Promise<void> {
	try {
		await writeFile(path, text, {flag: "wx"});
	} catch (error) {
		throw (error as NodeJS.ErrnoException).code === "EEXIST" ? new BakeoffError("OUTPUT_EXISTS", `${path} already exists`) : error;
	}
}

/** Nearest-rank percentile, the convention the GPU rig's scan timing uses. */
function percentile(samples: readonly number[], fraction: number): number {
	const sorted = [...samples].sort((left, right) => left - right);
	return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
}

async function embedCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["adapter", "corpus", "expect-manifest", "queries", "models", "out", "targets", "threads"], {targets: CHUNK_TARGETS.join(",")});
	const adapter = resolveLocalAdapter(required(values, "adapter"));
	const targets = required(values, "targets").split(",").map((entry) => Number(entry.trim()));
	if (targets.some((target) => !Number.isInteger(target) || target < 1)) throw new BakeoffError("INVALID_ARGUMENTS", "--targets is a comma-separated list of positive integers");
	const intraOpThreads = values.threads === undefined ? undefined : positiveInteger(values, "threads");
	const modelsRoot = required(values, "models");
	const queriesSource = required(values, "queries");
	const started = performance.now();
	const manifest = await runLocalEmbedJob({
		adapter,
		openRuntime: () => openLocalRuntime(adapter, {modelsRoot, ...(intraOpThreads === undefined ? {} : {intraOpThreads})}),
		corpusRoot: required(values, "corpus"),
		expectedManifestDigest: required(values, "expect-manifest"),
		queries: await loadQuerySet(queriesSource),
		queriesSource,
		outDir: required(values, "out"),
		targets,
		notes: LOCAL_ADAPTER_NOTES[adapter.name] ?? [],
		pinCorpus,
		loadDocuments: loadCorpusDocuments,
		clock: () => performance.now() / 1000,
		now: () => new Date(),
		sampleMachine,
		log: (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
	});
	const summary = {adapter: manifest.adapter.name, digest: manifest.adapter.digest, corpus: manifest.corpus, sets: manifest.sets.map((set) => set.name), totalSeconds: (performance.now() - started) / 1000, ...sampleMachine()};
	process.stdout.write(`${JSON.stringify(summary, null, "\t")}\n`);
}

async function latencyCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["configuration", "vectors", "corpus", "models", "queries", "out", "count", "warmup"], {count: "200", warmup: "5"});
	const configuration = resolveLocalConfiguration(required(values, "configuration"));
	const count = positiveInteger(values, "count");
	const warmup = positiveInteger(values, "warmup");
	const queries = await loadQuerySet(required(values, "queries"));
	if (queries.length < count + warmup) throw new BakeoffError("INVALID_ARGUMENTS", `--count ${count} and --warmup ${warmup} need ${count + warmup} queries; the file has ${queries.length}`);
	const modelsRoot = required(values, "models");
	const loadStart = loadavg();
	const session = await openLocalEngineSession(configuration, required(values, "corpus"), {vectorsRoot: required(values, "vectors"), openRuntime: (adapter) => openLocalRuntime(adapter, {modelsRoot}), pinCorpus, clock: performanceClock}, 10);
	try {
		// Warm-up queries are distinct from the measured ones, so no measured query is a repeat.
		for (const query of queries.slice(0, warmup)) await session.rank(query.query);
		for (const query of queries.slice(warmup, warmup + count)) await session.rank(query.query);
		const embedMs = session.queryEmbedTimesMs.slice(warmup);
		const scanMs = session.scanTimesMs.slice(warmup);
		const totalMs = embedMs.map((embed, index) => embed + scanMs[index]);
		const report = {
			configuration: configuration.name,
			queries: embedMs.length,
			threads: "default",
			embed: {p50Ms: percentile(embedMs, 0.5), p95Ms: percentile(embedMs, 0.95)},
			scan: {p50Ms: percentile(scanMs, 0.5), p95Ms: percentile(scanMs, 0.95)},
			total: {p50Ms: percentile(totalMs, 0.5), p95Ms: percentile(totalMs, 0.95)},
			indexBuildMs: session.indexBuildMs,
			loadAverageStart: loadStart,
			loadAverageEnd: loadavg(),
			maxRssMb: sampleMachine().maxRssMb,
		};
		await writeNew(required(values, "out"), `${JSON.stringify(report, null, "\t")}\n`);
		process.stdout.write(`${JSON.stringify(report)}\n`);
	} finally {
		await session.close?.();
	}
}

function list(text: string): string[] {
	return text
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

async function unjudgedCommand(args: readonly string[]): Promise<void> {
	const values = parseStrict(args, ["vectors", "corpus", "models", "queries", "labels", "out", "configurations", "cap-usd"], {"cap-usd": "10"});
	const capUsd = parseCapUsd(required(values, "cap-usd"));
	const vectorsRoot = required(values, "vectors");
	const corpusRoot = required(values, "corpus");
	const modelsRoot = required(values, "models");
	const queries = await loadQuerySet(required(values, "queries"));
	const labels = (await Promise.all(list(required(values, "labels")).map((path) => loadLabels(path)))).flat();
	// A configuration whose sets were never embedded fails by name when its session opens; it never shrinks the pool silently.
	const configurations = values.configurations === undefined ? localConfigurations() : list(values.configurations).map(resolveLocalConfiguration);
	const pin = await pinCorpus(corpusRoot);
	const sources = await rankLocalSources(
		configurations,
		queries,
		(configuration) => openLocalEngineSession(configuration, corpusRoot, {vectorsRoot, openRuntime: (adapter) => openLocalRuntime(adapter, {modelsRoot}), pinCorpus, clock: performanceClock}, UNJUDGED_DEPTH),
		(line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`),
	);
	const pool = collectUnjudged({
		queries,
		sources,
		labels,
		corpusManifestDigest: pin.manifestDigest,
		queriesDigest: querySetDigest(queries, "all"),
		reportFor: (name) => join(vectorsRoot, resolveLocalConfiguration(name).adapter.name, MANIFEST_FILE),
		createdAt: new Date().toISOString(),
	});
	const pairs = pool?.pairs ?? [];
	const projection = projectMuseSpend(pairs.length, capUsd);
	const bySplit = Object.fromEntries([...new Set(pairs.map((pair) => pair.split))].map((split) => [split, pairs.filter((pair) => pair.split === split).length]));
	const summary = {configurations: sources.length, queries: queries.length, labels: labels.length, newPairs: pairs.length, bySplit, distinctDocuments: new Set(pairs.map((pair) => pair.doc)).size, projection};
	if (pool !== null) await writeNew(required(values, "out"), `${JSON.stringify(pool, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify(summary, null, "\t")}\n`);
	assertSpendWithinCap(projection);
}

const COMMANDS: ReadonlyMap<string, (args: readonly string[]) => Promise<void>> = new Map([
	["embed", embedCommand],
	["latency", latencyCommand],
	["unjudged", unjudgedCommand],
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
	process.stderr.write(`local bake-off failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
