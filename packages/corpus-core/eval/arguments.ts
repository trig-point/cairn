import {parseArgs} from "node:util";

import {resolveEngine} from "./engines.ts";
import {EvalError} from "./errors.ts";
import {SPLITS, type SplitSelection} from "./inputs.ts";
import {SEAT_NAMES, type SeatName} from "./judge.ts";
import {DEFAULT_WARMUP_TIMEOUT_MS} from "./mcp.ts";
import type {RescoreOptions, RunOptions} from "./run.ts";

const SPLIT_CHOICES: readonly string[] = [...SPLITS, "all"];

export function requiredArgument(values: Record<string, string | undefined>, name: string): string {
	const value = values[name];
	if (value === undefined || value.trim().length === 0) throw new EvalError("INVALID_ARGUMENTS", `--${name} is required`);
	return value;
}

function parseStrict(args: readonly string[], options: Record<string, {type: "string"; default?: string}>): Record<string, string | undefined> {
	try {
		return parseArgs({args: [...args], options, strict: true}).values;
	} catch (error) {
		throw new EvalError("INVALID_ARGUMENTS", (error as Error).message);
	}
}

export function parseRunArguments(args: readonly string[]): RunOptions {
	const values = parseStrict(args, {
		corpus: {type: "string"},
		queries: {type: "string"},
		labels: {type: "string"},
		engine: {type: "string", default: "today"},
		split: {type: "string", default: "dev"},
		"out-dir": {type: "string"},
		"latency-repeats": {type: "string", default: "1"},
		"warmup-timeout-ms": {type: "string", default: String(DEFAULT_WARMUP_TIMEOUT_MS)},
	});
	const split = requiredArgument(values, "split");
	if (!SPLIT_CHOICES.includes(split)) throw new EvalError("INVALID_ARGUMENTS", `--split must be one of ${SPLIT_CHOICES.join(", ")}`);
	const repeats = Number(values["latency-repeats"]);
	if (!Number.isInteger(repeats) || repeats < 1) throw new EvalError("INVALID_ARGUMENTS", "--latency-repeats must be a positive integer");
	const warmupTimeoutMs = Number(values["warmup-timeout-ms"]);
	if (!Number.isInteger(warmupTimeoutMs) || warmupTimeoutMs < 1) throw new EvalError("INVALID_ARGUMENTS", "--warmup-timeout-ms must be a positive integer");
	return {
		corpusRoot: requiredArgument(values, "corpus"),
		queriesPath: requiredArgument(values, "queries"),
		labelsPath: values.labels,
		engine: resolveEngine(requiredArgument(values, "engine")),
		split: split as SplitSelection,
		outDir: requiredArgument(values, "out-dir"),
		latencyRepeats: repeats,
		warmupTimeoutMs,
	};
}

export function parseRescoreArguments(args: readonly string[]): RescoreOptions {
	const values = parseStrict(args, {run: {type: "string"}, labels: {type: "string"}, "out-dir": {type: "string"}});
	return {runPath: requiredArgument(values, "run"), labelsPath: requiredArgument(values, "labels"), outDir: requiredArgument(values, "out-dir")};
}

export function parseSeats(text: string): SeatName[] {
	const seats = text.split(",").map((seat) => seat.trim());
	for (const seat of seats) {
		if (!SEAT_NAMES.includes(seat as SeatName)) throw new EvalError("INVALID_ARGUMENTS", `unknown seat "${seat}"; use ${SEAT_NAMES.join(", ")}`);
	}
	if (new Set(seats).size !== seats.length) throw new EvalError("INVALID_ARGUMENTS", "a seat is named twice");
	return seats as SeatName[];
}

/** `claude=2,codex=2,grok=4`; a seat left out runs one call at a time. */
export function parseConcurrency(text: string): Partial<Record<SeatName, number>> {
	const concurrency: Partial<Record<SeatName, number>> = {};
	for (const entry of text.split(",").filter((part) => part.trim().length > 0)) {
		const [seat, count] = entry.split("=");
		const parsed = Number(count);
		if (!SEAT_NAMES.includes(seat as SeatName) || !Number.isInteger(parsed) || parsed < 1) {
			throw new EvalError("INVALID_ARGUMENTS", `--concurrency entry "${entry}" is not <seat>=<positive integer>`);
		}
		concurrency[seat as SeatName] = parsed;
	}
	return concurrency;
}
