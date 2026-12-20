#!/usr/bin/env node
/*
 * A fixed-sample timing run for one `local` adapter (task 2.4): artifact verification and model
 * load time, single-query embedding p50 and p95, one-at-a-time passage throughput, and peak RSS.
 * It needs no vector sets and no corpus, so a machine without either (the x86 run) can produce the
 * same columns as the Mac. A sample file whose SHA-256 differs from --expect-sample is refused, and
 * the report records the query file's SHA-256 beside the sample's.
 *
 *   pnpm exec tsx eval/local-bench.ts --adapter <name> --models <dir> --queries <file> --sample <file>
 *     --expect-sample sha256:<hex> --out <file> [--count 200] [--warmup 5] [--threads <n>]
 */
import {readFile, writeFile} from "node:fs/promises";
import {arch, cpus, loadavg, platform, release, totalmem} from "node:os";
import {parseArgs} from "node:util";

import {BakeoffError} from "./bakeoff-errors.ts";
import {sha256Hex} from "./bakeoff-vectors.ts";
import {parseQuerySet} from "./inputs.ts";
import {localAdapterDigest, resolveLocalAdapter, type LocalAdapter} from "./local-adapters.ts";
import {loadOnnxBackends, openLocalRuntime, type BackendLoader, type LocalRuntime} from "./local-runtime.ts";

export interface BenchPassage {
	readonly name: string;
	readonly text: string;
}

export interface BenchOptions {
	readonly adapter: LocalAdapter;
	readonly modelsRoot: string;
	readonly queries: readonly string[];
	readonly passages: readonly BenchPassage[];
	readonly count: number;
	readonly warmup: number;
	readonly intraOpThreads: number | undefined;
	readonly loadBackends: BackendLoader;
	/** Milliseconds from any fixed origin. */
	readonly clock: () => number;
}

export interface Percentiles {
	readonly p50Ms: number;
	readonly p95Ms: number;
}

export interface BenchResult {
	readonly adapter: string;
	readonly adapterDigest: string;
	readonly runtime: LocalRuntime["info"];
	readonly load: {readonly verifyMs: number; readonly sessionMs: number; readonly firstQueryMs: number};
	readonly queries: Percentiles & {readonly count: number; readonly tokensMax: number; readonly repeatCosine: number};
	readonly passages: Percentiles & {readonly count: number; readonly tokens: number; readonly wallMs: number; readonly passagesPerSecond: number; readonly tokensPerSecond: number};
}

/** Both vectors leave the runtime at unit length, so their dot product is their cosine. */
function unitCosine(left: Float32Array, right: Float32Array): number {
	let dot = 0;
	for (let position = 0; position < left.length; position++) dot += left[position] * right[position];
	return dot;
}

/** Nearest-rank percentile, the convention the GPU rig's scan timing uses. */
export function nearestRank(samples: readonly number[], fraction: number): number {
	const sorted = [...samples].sort((left, right) => left - right);
	return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
}

/** The sample's bytes must hash to the pin, so two machines time the same texts. */
export function parseSample(bytes: Uint8Array, expected: string, source: string): BenchPassage[] {
	const actual = `sha256:${sha256Hex(bytes)}`;
	if (actual !== expected) throw new BakeoffError("SAMPLE_MISMATCH", `${source} has ${actual}; the run is pinned to ${expected}`);
	const passages = new TextDecoder()
		.decode(bytes)
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line, index) => {
			const parsed = JSON.parse(line) as Partial<BenchPassage>;
			if (typeof parsed.name !== "string" || typeof parsed.text !== "string") throw new BakeoffError("SAMPLE_MISMATCH", `${source}:${index + 1} is not {name, text}`);
			return {name: parsed.name, text: parsed.text};
		});
	// An empty sample would report zero passages and zero percentiles as if it had timed something.
	if (passages.length === 0) throw new BakeoffError("SAMPLE_EMPTY", `${source} has no passages`);
	return passages;
}

export async function runBench(options: BenchOptions): Promise<BenchResult> {
	const {adapter, clock} = options;
	if (options.queries.length < options.warmup + options.count) {
		throw new BakeoffError("INVALID_ARGUMENTS", `${options.warmup} warm-up and ${options.count} timed queries need ${options.warmup + options.count}; ${options.queries.length} given`);
	}
	const opened = clock();
	let loaderStarted = opened;
	// The loader runs only after every artifact file has hashed to its pin, so its start splits the two costs.
	const timedLoader: BackendLoader = (loading, modelDir, backendOptions) => {
		loaderStarted = clock();
		return options.loadBackends(loading, modelDir, backendOptions);
	};
	const runtime = await openLocalRuntime(adapter, {modelsRoot: options.modelsRoot, loadBackends: timedLoader, ...(options.intraOpThreads === undefined ? {} : {intraOpThreads: options.intraOpThreads})});
	const sessionReady = clock();
	try {
		const firstStarted = clock();
		const first = await runtime.embed("query", "warmup-0", options.queries[0]);
		const firstQueryMs = clock() - firstStarted;
		for (const [index, query] of options.queries.slice(1, options.warmup).entries()) await runtime.embed("query", `warmup-${index + 1}`, query);
		const queryMs: number[] = [];
		let tokensMax = 0;
		for (const [index, query] of options.queries.slice(options.warmup, options.warmup + options.count).entries()) {
			const started = clock();
			const embedded = await runtime.embed("query", `query-${index}`, query);
			queryMs.push(clock() - started);
			tokensMax = Math.max(tokensMax, embedded.tokens);
		}
		const again = await runtime.embed("query", "warmup-0", options.queries[0]);
		const passageMs: number[] = [];
		let tokens = 0;
		const passagesStarted = clock();
		for (const passage of options.passages) {
			const started = clock();
			const embedded = await runtime.embed("passage", passage.name, passage.text);
			passageMs.push(clock() - started);
			tokens += embedded.tokens;
		}
		const wallMs = clock() - passagesStarted;
		return {
			adapter: adapter.name,
			adapterDigest: localAdapterDigest(adapter),
			runtime: runtime.info,
			load: {verifyMs: loaderStarted - opened, sessionMs: sessionReady - loaderStarted, firstQueryMs},
			queries: {count: queryMs.length, p50Ms: nearestRank(queryMs, 0.5), p95Ms: nearestRank(queryMs, 0.95), tokensMax, repeatCosine: unitCosine(first.vector, again.vector)},
			passages: {
				count: passageMs.length,
				tokens,
				wallMs,
				p50Ms: nearestRank(passageMs, 0.5),
				p95Ms: nearestRank(passageMs, 0.95),
				passagesPerSecond: (passageMs.length * 1000) / wallMs,
				tokensPerSecond: (tokens * 1000) / wallMs,
			},
		};
	} finally {
		await runtime.close();
	}
}

export interface BenchCommandDependencies {
	readonly resolveAdapter: (name: string) => LocalAdapter;
	readonly loadBackends: BackendLoader;
	/** Milliseconds from any fixed origin. */
	readonly clock: () => number;
}

const REAL_DEPENDENCIES: BenchCommandDependencies = {resolveAdapter: resolveLocalAdapter, loadBackends: loadOnnxBackends, clock: () => performance.now()};

export async function runBenchCommand(argv: readonly string[], dependencies: BenchCommandDependencies = REAL_DEPENDENCIES): Promise<void> {
	let values: Record<string, string | undefined>;
	try {
		values = parseArgs({
			args: [...argv],
			strict: true,
			options: Object.fromEntries(["adapter", "models", "queries", "sample", "expect-sample", "out", "count", "warmup", "threads"].map((name) => [name, {type: "string" as const}])),
		}).values;
	} catch (error) {
		throw new BakeoffError("INVALID_ARGUMENTS", (error as Error).message);
	}
	const required = (name: string): string => {
		const value = values[name];
		if (value === undefined || value.trim() === "") throw new BakeoffError("INVALID_ARGUMENTS", `--${name} is required`);
		return value;
	};
	const positive = (name: string, fallback: string): number => {
		const parsed = Number(values[name] ?? fallback);
		if (!Number.isInteger(parsed) || parsed < 1) throw new BakeoffError("INVALID_ARGUMENTS", `--${name} must be a positive integer`);
		return parsed;
	};
	const outPath = required("out");
	const samplePath = required("sample");
	const passages = parseSample(new Uint8Array(await readFile(samplePath)), required("expect-sample"), samplePath);
	// The raw bytes, not an order-free digest: the first queries in the file are the warm-up.
	const queriesPath = required("queries");
	const queryBytes = new Uint8Array(await readFile(queriesPath));
	const queries = parseQuerySet(new TextDecoder().decode(queryBytes), queriesPath).map((query) => query.query);
	const loadStart = loadavg();
	const result = await runBench({
		adapter: dependencies.resolveAdapter(required("adapter")),
		modelsRoot: required("models"),
		queries,
		passages,
		count: positive("count", "200"),
		warmup: positive("warmup", "5"),
		intraOpThreads: values.threads === undefined ? undefined : positive("threads", "1"),
		loadBackends: dependencies.loadBackends,
		clock: dependencies.clock,
	});
	const processor = cpus();
	const report = {
		...result,
		sample: {path: samplePath, sha256: values["expect-sample"], passages: passages.length},
		queryInput: {path: queriesPath, sha256: `sha256:${sha256Hex(queryBytes)}`, queries: queries.length},
		machine: {platform: platform(), release: release(), arch: arch(), cpu: processor[0]?.model ?? "unknown", logicalCpus: processor.length, totalMemoryMb: Math.round(totalmem() / 1048576)},
		// Windows reports [0, 0, 0]; the run sheet records CPU load from the OS beside each run instead.
		loadAverageStart: loadStart,
		loadAverageEnd: loadavg(),
		maxRssMb: process.resourceUsage().maxRSS / 1024,
		node: process.version,
	};
	await writeFile(outPath, `${JSON.stringify(report, null, "\t")}\n`, {flag: "wx"});
	process.stdout.write(`${JSON.stringify(report)}\n`);
}

if (process.argv[1] !== undefined && /local-bench\.ts$/.test(process.argv[1])) {
	try {
		await runBenchCommand(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`local bench failed: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
