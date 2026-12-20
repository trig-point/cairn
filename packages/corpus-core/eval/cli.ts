#!/usr/bin/env node
/*
 * The search evaluation CLI (design D1). Usage in README.md:
 *   pnpm --filter @cairn/corpus-core eval run --corpus <root> --queries <file> [--labels <file>] [--engine today] [--split dev] --out-dir <dir>
 *   pnpm --filter @cairn/corpus-core eval rescore --run <report.json> --labels <file> --out-dir <dir>
 */
import {performance} from "node:perf_hooks";

import {parseRescoreArguments, parseRunArguments} from "./arguments.ts";
import {pinCorpus} from "./corpus-pin.ts";
import {engineNames} from "./engines.ts";
import {EvalError} from "./errors.ts";
import {connectEvalHost} from "./mcp.ts";
import {rescoreRun, runEvaluation} from "./run.ts";

async function main(argv: readonly string[]): Promise<void> {
	const [command, ...rest] = argv;
	if (command === "run") {
		const {report, files} = await runEvaluation(parseRunArguments(rest), {
			now: () => new Date(),
			clock: () => performance.now(),
			pinCorpus,
			connect: (corpusRoot, serving) => connectEvalHost(corpusRoot, serving.environment),
		});
		process.stdout.write(`${report.queries.length} queries, p50 ${report.latency.p50Ms.toFixed(1)} ms, p95 ${report.latency.p95Ms.toFixed(1)} ms\n${files.json}\n${files.markdown}\n`);
		return;
	}
	if (command === "rescore") {
		const {files} = await rescoreRun(parseRescoreArguments(rest), () => new Date());
		process.stdout.write(`${files.json}\n${files.markdown}\n`);
		return;
	}
	throw new EvalError("INVALID_ARGUMENTS", `unknown command "${command ?? ""}"; use run or rescore (engines: ${engineNames().join(", ")})`);
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`search eval failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
