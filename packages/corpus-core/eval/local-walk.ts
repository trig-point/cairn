/*
 * The `local` tier's candidates and gates for the selection walk (task 2.5, design D3). The candidates are
 * the configurations whose every set has vectors from task 2.4's Mac build. This provisional choice applies
 * no build gate to the local tier (decision-161, 2026-10-08): measured build times come in CAI-2525.
 * Latency is the local engine's measured p95 from task 2.4, against the same speed bound as `gpu-node`.
 */
import {readdir, readFile} from "node:fs/promises";
import {join} from "node:path";

import {z} from "zod";

import {chunkSetName, SET_FILE, WHOLE_SET} from "./bakeoff-vectors.ts";
import {documentSets, SPEED_BOUND_FACTOR} from "./gpu-node-walk.ts";
import {localConfigurations} from "./local-engine.ts";
import {SelectionError} from "./selection-errors.ts";
import type {GateOutcome, WalkCandidate} from "./selection-walk.ts";

/** Nominal size, and D3's listing order: bge-small, then Qwen3-0.6B, then Gemma. */
export const LOCAL_MODELS = {
	"local-bge-small-en-v1.5": {parameters: 33_000_000, listingIndex: 0},
	"local-qwen3-embedding-0.6b": {parameters: 600_000_000, listingIndex: 1},
	"local-embeddinggemma-300m": {parameters: 300_000_000, listingIndex: 2},
} as const;

export interface LocalSet {
	readonly name: string;
	readonly rows: number;
}

const setSummarySchema = z.looseObject({rows: z.number().int().nonnegative()});

/** Each local adapter's finished sets under `vectorsRoot`; an absent set directory is no vectors, a set directory without a finished set.json is refused. */
export async function readLocalSets(vectorsRoot: string): Promise<Map<string, Map<string, LocalSet>>> {
	const byAdapter = new Map<string, Map<string, LocalSet>>();
	for (const adapter of Object.keys(LOCAL_MODELS)) {
		const present = new Set(await readdir(join(vectorsRoot, adapter)).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? [] : Promise.reject(error))));
		const sets = new Map<string, LocalSet>();
		for (const name of [chunkSetName(256), chunkSetName(400), chunkSetName(512), WHOLE_SET].filter((entry) => present.has(entry))) {
			const path = join(vectorsRoot, adapter, name, SET_FILE);
			const summary = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));
			const parsed = setSummarySchema.safeParse(summary === null ? null : JSON.parse(summary));
			if (!parsed.success) throw new SelectionError("GATE_INPUT_MISSING", `${join(vectorsRoot, adapter, name)}: ${adapter}/${name} has no finished set.json with a row count`);
			sets.set(name, {name, rows: parsed.data.rows});
		}
		byAdapter.set(adapter, sets);
	}
	if ([...byAdapter.values()].every((sets) => sets.size === 0)) throw new SelectionError("GATE_INPUT_MISSING", `${vectorsRoot} holds no local vector set`);
	return byAdapter;
}

const latencySchema = z.strictObject({
	schemaVersion: z.literal(1),
	budgets: z.array(z.strictObject({machine: z.enum(["gpu-host", "mac"]), todayP95Ms: z.number().positive(), source: z.string().min(1)})).length(2),
	models: z.array(
		z.strictObject({
			adapter: z.string(),
			x86QueryEmbedP95Ms: z.number().positive(),
			macEngineTotalP95Ms: z.number().positive(),
			macEngineConfiguration: z.string().min(1),
			macLoad: z.string().min(1),
		}),
	),
	method: z.string().min(1),
});

export type LocalLatency = z.infer<typeof latencySchema>;

export function parseLocalLatency(text: string, source: string): LocalLatency {
	const parsed = latencySchema.safeParse(JSON.parse(text));
	if (!parsed.success) throw new SelectionError("GATE_INPUT_MISSING", `${source}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
	return parsed.data;
}

function modelFor(adapter: string): {parameters: number; listingIndex: number} {
	const model = (LOCAL_MODELS as Readonly<Record<string, {parameters: number; listingIndex: number}>>)[adapter];
	if (model === undefined) throw new SelectionError("GATE_INPUT_MISSING", `${adapter} is not a local candidate`);
	return model;
}

function missingSets(adapter: string, names: readonly string[], sets: ReadonlyMap<string, ReadonlyMap<string, LocalSet>>): string[] {
	return names.filter((name) => sets.get(adapter)?.get(name) === undefined);
}

function withVectors(sets: ReadonlyMap<string, ReadonlyMap<string, LocalSet>>) {
	return localConfigurations().filter((configuration) => missingSets(configuration.adapter.name, documentSets(configuration.mode), sets).length === 0);
}

/** Configurations left out of the walk because a set they need was never built. */
export function localWithoutVectors(sets: ReadonlyMap<string, ReadonlyMap<string, LocalSet>>): {configuration: string; sets: string[]}[] {
	return localConfigurations()
		.map((configuration) => ({configuration: configuration.name, sets: missingSets(configuration.adapter.name, documentSets(configuration.mode), sets)}))
		.filter((entry) => entry.sets.length > 0);
}

export function localCandidates(sets: ReadonlyMap<string, ReadonlyMap<string, LocalSet>>): WalkCandidate[] {
	return withVectors(sets).map((configuration) => {
		const model = modelFor(configuration.adapter.name);
		const rows = documentSets(configuration.mode).reduce((total, name) => total + (sets.get(configuration.adapter.name)?.get(name)?.rows ?? Number.NaN), 0);
		return {
			name: configuration.name,
			adapter: configuration.adapter.name,
			modelParameters: model.parameters,
			listingIndex: model.listingIndex,
			dimension: configuration.dimension,
			storedBytes: rows * configuration.dimension * 4,
		};
	});
}

export function localGates(sets: ReadonlyMap<string, ReadonlyMap<string, LocalSet>>, latency: LocalLatency): GateOutcome[] {
	const bound = (machine: "gpu-host" | "mac") => (latency.budgets.find((entry) => entry.machine === machine)?.todayP95Ms ?? Number.NaN) * SPEED_BOUND_FACTOR;
	return withVectors(sets).map((configuration) => {
		const model = latency.models.find((entry) => entry.adapter === configuration.adapter.name);
		if (model === undefined) throw new SelectionError("GATE_INPUT_MISSING", `no task 2.4 latency for ${configuration.adapter.name}`);
		return {
			name: configuration.name,
			checks: [
				{
					gate: "latency-gpu-host",
					passed: model.x86QueryEmbedP95Ms <= bound("gpu-host"),
					detail: `x86 query-embedding p95 ${model.x86QueryEmbedP95Ms} ms against ${bound("gpu-host")} ms (${SPEED_BOUND_FACTOR} times today's p95)`,
				},
				{
					gate: "latency-mac",
					passed: model.macEngineTotalP95Ms <= bound("mac"),
					detail: `Mac local engine p95 ${model.macEngineTotalP95Ms} ms (${model.macEngineConfiguration}, ${model.macLoad}) against ${bound("mac")} ms (${SPEED_BOUND_FACTOR} times today's p95)`,
				},
			],
		};
	});
}
