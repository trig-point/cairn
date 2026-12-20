#!/usr/bin/env node
/*
 * The labeling CLI (design D1, task 1.4). Usage in README.md:
 *   pnpm --filter @cairn/corpus-core labeling pool --today <run.json> --keyword <run.json> --corpus <root> --out <pool.json>
 *   pnpm --filter @cairn/corpus-core labeling overlap --pool <pool.json> --seed <seed> --out <overlap.json>
 *   pnpm --filter @cairn/corpus-core labeling judge --pool <file> --corpus <root> --prompt <judge-prompt-vN.md> --grades <file> --log <file> --codex-provider <toml> [--muse-endpoint <url>] --seats sonnet,codex,muse [--concurrency sonnet=2,codex=4,muse=4]
 *   pnpm --filter @cairn/corpus-core labeling agreement --pool <file> --grades <file> --prompt-version v2 --seats sonnet,codex,muse
 *   pnpm --filter @cairn/corpus-core labeling calls --log <file>
 *   pnpm --filter @cairn/corpus-core labeling tiebreak --pool <file> --grades <file> --log <calls file> --prompt-version v2 --judges sonnet,codex --out <subset pool.json>
 *   pnpm --filter @cairn/corpus-core labeling labels --pool <file> --grades <file> --prompt-version v2 --judges sonnet,codex,muse --out <labels.jsonl>
 */
import {readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {performance} from "node:perf_hooks";
import {parseArgs} from "node:util";

import {parseConcurrency, parseSeats, requiredArgument} from "./arguments.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {EvalError} from "./errors.ts";
import {CallLog, GradeStore, loadJudgePrompt, runJudging, type CallEvent} from "./judge.ts";
import {agreementReport, lostPairs, summarizeCalls, tieBreakLabels, tieBreakPairs} from "./judge-report.ts";
import {assertSeatHasNoTools, defaultSeatHomes, prepareSeatEnvironment, realSeat} from "./judge-seats.ts";
import {buildPool, countPool, drawOverlap, loadPool, type Pool} from "./pool.ts";
import {parseSavedReport} from "./report.ts";

type Values = Record<string, string | undefined>;

function parseStrict(args: readonly string[], names: readonly string[], defaults: Readonly<Record<string, string>> = {}): Values {
	const options = Object.fromEntries(names.map((name) => [name, {type: "string" as const, ...(defaults[name] === undefined ? {} : {default: defaults[name]})}]));
	try {
		return parseArgs({args: [...args], options, strict: true}).values;
	} catch (error) {
		throw new EvalError("INVALID_ARGUMENTS", (error as Error).message);
	}
}

function positiveInteger(values: Values, name: string): number {
	const parsed = Number(requiredArgument(values, name));
	if (!Number.isInteger(parsed) || parsed < 1) throw new EvalError("INVALID_ARGUMENTS", `--${name} must be a positive integer`);
	return parsed;
}

async function readText(path: string): Promise<string> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		throw new EvalError("FILE_UNREADABLE", `${path}: ${(error as Error).message}`);
	}
}

async function writeNew(path: string, text: string): Promise<void> {
	try {
		await writeFile(path, text, {flag: "wx"});
	} catch (error) {
		throw (error as NodeJS.ErrnoException).code === "EEXIST" ? new EvalError("OUTPUT_EXISTS", `${path} already exists`) : error;
	}
}

/** The judged corpus must be the one the pool's rankings came from. */
async function assertPoolCorpus(pool: Pool, corpusRoot: string): Promise<void> {
	const pin = await pinCorpus(corpusRoot);
	if (pin.manifestDigest !== pool.corpusManifestDigest) {
		throw new EvalError("CORPUS_PIN_MISMATCH", `the corpus manifest is ${pin.manifestDigest}; the pool was ranked over ${pool.corpusManifestDigest}`);
	}
}

function documentReader(corpusRoot: string): (doc: string) => Promise<string> {
	const cache = new Map<string, Promise<string>>();
	return (doc) => {
		const cached = cache.get(doc) ?? readText(join(corpusRoot, doc));
		cache.set(doc, cached);
		return cached;
	};
}

async function readCallLog(path: string): Promise<CallEvent[]> {
	return (await readText(path))
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as CallEvent);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(argv: readonly string[]): Promise<boolean> {
	const [command, ...rest] = argv;
	if (command === "pool") {
		const values = parseStrict(rest, ["today", "keyword", "corpus", "out"]);
		const load = async (name: string) => {
			const path = requiredArgument(values, name);
			return {path, report: parseSavedReport(await readText(path), path)};
		};
		const today = await load("today");
		const keyword = await load("keyword");
		const pool = buildPool([
			{name: "today-fused", retriever: "fused", report: today.report, reportPath: today.path},
			{name: "today-keyword", retriever: "keyword", report: keyword.report, reportPath: keyword.path},
		]);
		const corpusRoot = requiredArgument(values, "corpus");
		await assertPoolCorpus(pool, corpusRoot);
		const read = documentReader(corpusRoot);
		const lengths = new Map<string, number>();
		for (const doc of new Set(pool.pairs.map((pair) => pair.doc))) lengths.set(doc, (await read(doc)).length);
		await writeNew(requiredArgument(values, "out"), `${JSON.stringify(pool, null, "\t")}\n`);
		process.stdout.write(`${JSON.stringify(countPool(pool, (doc) => lengths.get(doc) ?? 0), null, "\t")}\n`);
		return true;
	}
	if (command === "overlap") {
		const values = parseStrict(rest, ["pool", "seed", "out"]);
		const overlap = drawOverlap(await loadPool(requiredArgument(values, "pool")), requiredArgument(values, "seed"));
		await writeNew(requiredArgument(values, "out"), `${JSON.stringify(overlap, null, "\t")}\n`);
		process.stdout.write(`${overlap.pairs.length} pairs, ${new Set(overlap.pairs.map((pair) => pair.queryId)).size} queries\n`);
		return true;
	}
	if (command === "judge") {
		const values = parseStrict(rest, ["pool", "corpus", "prompt", "grades", "log", "codex-provider", "muse-endpoint", "seats", "concurrency", "max-attempts", "call-timeout-ms", "rate-limit-stop"], {
			concurrency: "",
			"max-attempts": "4",
			"call-timeout-ms": String(20 * 60_000),
			"rate-limit-stop": "5",
		});
		const pool = await loadPool(requiredArgument(values, "pool"));
		const corpusRoot = requiredArgument(values, "corpus");
		await assertPoolCorpus(pool, corpusRoot);
		const environment = await prepareSeatEnvironment(corpusRoot, defaultSeatHomes(requiredArgument(values, "codex-provider"), values["muse-endpoint"] ?? null), positiveInteger(values, "call-timeout-ms"));
		const seats = parseSeats(requiredArgument(values, "seats")).map((seat) => realSeat(seat, environment));
		for (const seat of seats) {
			const probe = await assertSeatHasNoTools(seat, environment.workRoot, {attempts: positiveInteger(values, "max-attempts"), sleep});
			process.stderr.write(`${seat.name}: tools probe could not read the token file (${probe.toolCalls} refused tool calls): ${JSON.stringify(probe.text.trim().slice(0, 120))}\n`);
		}
		const store = await GradeStore.open(requiredArgument(values, "grades"));
		if (store.droppedTornLine) process.stderr.write(`dropped a torn final line from ${store.path}\n`);
		const outcomes = await runJudging({
			tasks: pool.pairs.map((pair) => ({queryId: pair.queryId, query: pair.query, doc: pair.doc})),
			seats,
			concurrency: parseConcurrency(values.concurrency ?? ""),
			prompt: await loadJudgePrompt(requiredArgument(values, "prompt")),
			readDocument: documentReader(corpusRoot),
			store,
			log: new CallLog(requiredArgument(values, "log")),
			clock: () => performance.now(),
			now: () => new Date(),
			sleep,
			maxAttempts: positiveInteger(values, "max-attempts"),
			rateLimitStop: positiveInteger(values, "rate-limit-stop"),
		});
		process.stdout.write(`${JSON.stringify({workRoot: environment.workRoot, outcomes}, null, "\t")}\n`);
		const incomplete = Object.values(outcomes).some((outcome) => outcome.failed.length > 0 || outcome.notAttempted > 0);
		if (incomplete) process.stderr.write(`${new EvalError("JUDGING_INCOMPLETE", "some pairs have no grade from some seat; rerun the same command to resume").message}\n`);
		return !incomplete;
	}
	if (command === "agreement") {
		const values = parseStrict(rest, ["pool", "grades", "prompt-version", "seats"]);
		const pool = await loadPool(requiredArgument(values, "pool"));
		const grades = await GradeStore.snapshot(requiredArgument(values, "grades"));
		const report = agreementReport(pool.pairs, grades, parseSeats(requiredArgument(values, "seats")), requiredArgument(values, "prompt-version"));
		process.stdout.write(`${JSON.stringify(report, null, "\t")}\n`);
		return true;
	}
	if (command === "calls") {
		const values = parseStrict(rest, ["log"]);
		process.stdout.write(`${JSON.stringify(summarizeCalls(await readCallLog(requiredArgument(values, "log"))), null, "\t")}\n`);
		return true;
	}
	if (command === "tiebreak") {
		const values = parseStrict(rest, ["pool", "grades", "log", "prompt-version", "judges", "max-attempts", "out"], {"max-attempts": "4"});
		const primaries = parseSeats(requiredArgument(values, "judges"));
		if (primaries.length !== 2) throw new EvalError("INVALID_ARGUMENTS", `--judges names the two primary judges; got ${primaries.length}`);
		const pool = await loadPool(requiredArgument(values, "pool"));
		const grades = await GradeStore.snapshot(requiredArgument(values, "grades"));
		const lost = lostPairs(await readCallLog(requiredArgument(values, "log")), positiveInteger(values, "max-attempts"));
		const pairs = tieBreakPairs(pool.pairs, grades, [primaries[0], primaries[1]], requiredArgument(values, "prompt-version"), lost);
		await writeFile(requiredArgument(values, "out"), `${JSON.stringify({...pool, overlap: undefined, pairs}, null, "\t")}\n`);
		process.stdout.write(`${JSON.stringify({qualifying: pairs.length})}\n`);
		return true;
	}
	if (command === "labels") {
		const values = parseStrict(rest, ["pool", "grades", "prompt-version", "judges", "out"]);
		const judges = parseSeats(requiredArgument(values, "judges"));
		if (judges.length !== 3) throw new EvalError("INVALID_ARGUMENTS", `--judges names the two primary judges and the tie-breaker; got ${judges.length}`);
		const pool = await loadPool(requiredArgument(values, "pool"));
		const grades = await GradeStore.snapshot(requiredArgument(values, "grades"));
		const {labels, counts} = tieBreakLabels(pool.pairs, grades, [judges[0], judges[1], judges[2]], requiredArgument(values, "prompt-version"));
		await writeNew(requiredArgument(values, "out"), labels.map((label) => JSON.stringify(label)).join("\n") + "\n");
		process.stdout.write(`${JSON.stringify(counts)}\n`);
		return true;
	}
	throw new EvalError("INVALID_ARGUMENTS", `unknown command "${command ?? ""}"; use pool, overlap, judge, agreement, calls, tiebreak or labels`);
}

try {
	if (!(await main(process.argv.slice(2)))) process.exitCode = 1;
} catch (error) {
	process.stderr.write(`labeling failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
