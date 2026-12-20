/*
 * The `gpu-node` tier's candidates and gates for the selection walk (task 2.5, design D3). Build
 * time is each needed set's measured embed wall time on gpu-host's GPU, from its `set.json`; a
 * `both` configuration counts both sets. Latency is task 2.3's query-embedding p95 with a passage
 * batch in flight, against the speed bound per machine. The idle p95 is recorded and does not gate.
 */
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {z} from "zod";

import {bakeoffConfigurations, type BakeoffConfiguration, type BakeoffMode} from "./bakeoff-engine.ts";
import {chunkSetName, SET_FILE, WHOLE_SET} from "./bakeoff-vectors.ts";
import {SelectionError} from "./selection-errors.ts";
import type {GateOutcome, WalkCandidate} from "./selection-walk.ts";

/** The operator's build bound (decision-158, 2026-10-08): a full build may take one night, run at a scheduled quiet time. */
export const BUILD_LIMIT_SECONDS = 8 * 60 * 60;

/** The operator's speed bound (decision-156, 2026-10-08): search may be up to 50 percent slower than today at p95. */
export const SPEED_BOUND_FACTOR = 1.5;

/** Nominal size, and position in the approach gate's tie order for equal sizes (Qwen3-0.6B before harrier). */
export const GPU_NODE_MODELS = {
	"qwen3-embedding-0.6b": {parameters: 600_000_000, listingIndex: 0},
	"harrier-oss-v1-0.6b": {parameters: 600_000_000, listingIndex: 1},
	"qwen3-embedding-4b": {parameters: 4_000_000_000, listingIndex: 2},
} as const;

const latencySchema = z.strictObject({
	schemaVersion: z.literal(1),
	budgets: z.array(z.strictObject({machine: z.enum(["gpu-host", "mac"]), todayP95Ms: z.number().positive(), source: z.string().min(1)})).length(2),
	models: z.array(
		z.strictObject({
			adapter: z.string(),
			idle: z.strictObject({gpuHostOnBoxP95Ms: z.number().positive(), macComposedP95Ms: z.number().positive()}),
			inFlight: z.strictObject({gpuHostOnBoxP95Ms: z.number().positive(), macComposedP95Ms: z.number().positive()}),
		}),
	),
	method: z.string().min(1),
});

export type GpuNodeLatency = z.infer<typeof latencySchema>;

export function parseGpuNodeLatency(text: string, source: string): GpuNodeLatency {
	const parsed = latencySchema.safeParse(JSON.parse(text));
	if (!parsed.success) throw new SelectionError("GATE_INPUT_MISSING", `${source}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
	return parsed.data;
}

export interface MeasuredSet {
	readonly name: string;
	readonly rows: number;
	readonly wallSeconds: number;
}

export function documentSets(mode: BakeoffMode): string[] {
	if (mode.kind === "chunks") return [chunkSetName(mode.target)];
	if (mode.kind === "whole") return [WHOLE_SET];
	return [chunkSetName(mode.target), WHOLE_SET];
}

const setSummarySchema = z.looseObject({rows: z.number().int().nonnegative(), run: z.looseObject({wallSeconds: z.number().nonnegative()})});

/** Reads each adapter's document sets' row counts and measured embed wall times. */
export async function readMeasuredSets(vectorsRoot: string): Promise<Map<string, Map<string, MeasuredSet>>> {
	const byAdapter = new Map<string, Map<string, MeasuredSet>>();
	for (const adapter of Object.keys(GPU_NODE_MODELS)) {
		const sets = new Map<string, MeasuredSet>();
		for (const name of [chunkSetName(256), chunkSetName(400), chunkSetName(512), WHOLE_SET]) {
			const path = join(vectorsRoot, adapter, name, SET_FILE);
			const parsed = setSummarySchema.safeParse(JSON.parse(await readFile(path, "utf8")));
			if (!parsed.success) throw new SelectionError("GATE_INPUT_MISSING", `${path} has no row count or wall time`);
			sets.set(name, {name, rows: parsed.data.rows, wallSeconds: parsed.data.run.wallSeconds});
		}
		byAdapter.set(adapter, sets);
	}
	return byAdapter;
}

function setsFor(configuration: BakeoffConfiguration, measured: ReadonlyMap<string, ReadonlyMap<string, MeasuredSet>>): MeasuredSet[] {
	return documentSets(configuration.mode).map((name) => {
		const set = measured.get(configuration.adapter.name)?.get(name);
		if (set === undefined) throw new SelectionError("GATE_INPUT_MISSING", `no measured ${name} set for ${configuration.adapter.name}`);
		return set;
	});
}

function modelFor(adapter: string): {parameters: number; listingIndex: number} {
	const model = (GPU_NODE_MODELS as Readonly<Record<string, {parameters: number; listingIndex: number}>>)[adapter];
	if (model === undefined) throw new SelectionError("GATE_INPUT_MISSING", `${adapter} is not a gpu-node candidate`);
	return model;
}

export function gpuNodeCandidates(measured: ReadonlyMap<string, ReadonlyMap<string, MeasuredSet>>): WalkCandidate[] {
	return bakeoffConfigurations().map((configuration) => {
		const model = modelFor(configuration.adapter.name);
		const rows = setsFor(configuration, measured).reduce((total, set) => total + set.rows, 0);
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

const seconds = (value: number): string => `${value.toFixed(1)} s`;

export function gpuNodeGates(measured: ReadonlyMap<string, ReadonlyMap<string, MeasuredSet>>, latency: GpuNodeLatency): GateOutcome[] {
	const bound = (machine: "gpu-host" | "mac") => (latency.budgets.find((entry) => entry.machine === machine)?.todayP95Ms ?? Number.NaN) * SPEED_BOUND_FACTOR;
	return bakeoffConfigurations().map((configuration) => {
		const sets = setsFor(configuration, measured);
		const buildSeconds = sets.reduce((total, set) => total + set.wallSeconds, 0);
		const model = latency.models.find((entry) => entry.adapter === configuration.adapter.name);
		if (model === undefined) throw new SelectionError("GATE_INPUT_MISSING", `no task 2.3 latency for ${configuration.adapter.name}`);
		return {
			name: configuration.name,
			checks: [
				{
					gate: "build",
					passed: buildSeconds < BUILD_LIMIT_SECONDS,
					detail: `${sets.map((set) => `${set.name} ${seconds(set.wallSeconds)}`).join(" + ")} = ${seconds(buildSeconds)} against ${BUILD_LIMIT_SECONDS} s; measured on gpu-host's RTX 5090, one run (set.json run.wallSeconds)`,
				},
				{
					gate: "latency-gpu-host",
					passed: model.inFlight.gpuHostOnBoxP95Ms <= bound("gpu-host"),
					detail: `in-flight query-embedding p95 ${model.inFlight.gpuHostOnBoxP95Ms} ms on box against ${bound("gpu-host")} ms (${SPEED_BOUND_FACTOR} times today's p95)`,
				},
				{
					gate: "latency-mac",
					passed: model.inFlight.macComposedP95Ms <= bound("mac"),
					detail: `in-flight query-embedding p95 ${model.inFlight.macComposedP95Ms} ms composed against ${bound("mac")} ms (${SPEED_BOUND_FACTOR} times today's p95)`,
				},
			],
			recorded: [`idle, non-gating: on-box p95 ${model.idle.gpuHostOnBoxP95Ms} ms, Mac composed p95 ${model.idle.macComposedP95Ms} ms`],
		};
	});
}
