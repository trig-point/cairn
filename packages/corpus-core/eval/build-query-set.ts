#!/usr/bin/env node
/*
 * Reproduces the inputs of the v1 query set from the pinned corpus (CAI-2374):
 *   tsx eval/build-query-set.ts june --corpus <root> --june-dir <spike/d1-rag>
 *   tsx eval/build-query-set.ts plan --corpus <root> --june-dir <spike/d1-rag> --sample-seed <seed> --split-seed <seed>
 * `june` prints the converted June queries and provenance; `plan` prints the seeded document sample,
 * its split and writer assignment, with June targets excluded so no test source is a dev target.
 */
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {parseArgs} from "node:util";

import {loadCorpus} from "../src/corpus.ts";

import {requiredArgument} from "./arguments.ts";
import {EvalError} from "./errors.ts";
import {convertJune, type JuneSet} from "./june.ts";
import {planSample, V1_QUOTAS} from "./query-sample.ts";

async function servedDocuments(corpusRoot: string): Promise<Map<string, string>> {
	const corpus = await loadCorpus({aidbRoot: corpusRoot, forceFresh: true});
	const documents = new Map<string, string>();
	for (const doc of corpus.docs) documents.set(doc.path, await readFile(join(corpus.root, doc.path), "utf8"));
	return documents;
}

async function juneSet(juneDirectory: string, documents: ReadonlyMap<string, string>): Promise<JuneSet> {
	return convertJune(
		{
			directedTsv: await readFile(join(juneDirectory, "queries.tsv"), "utf8"),
			answerKeyJsonl: await readFile(join(juneDirectory, "answer-key.jsonl"), "utf8"),
			deflatJsonl: await readFile(join(juneDirectory, "deflat-queries.jsonl"), "utf8"),
		},
		documents,
	);
}

async function main(argv: readonly string[]): Promise<void> {
	const [command, ...rest] = argv;
	let values: Record<string, string | undefined>;
	try {
		const options = {corpus: {type: "string"}, "june-dir": {type: "string"}, "sample-seed": {type: "string"}, "split-seed": {type: "string"}} as const;
		values = parseArgs({args: rest, options, strict: true}).values;
	} catch (error) {
		throw new EvalError("INVALID_ARGUMENTS", (error as Error).message);
	}
	const documents = await servedDocuments(requiredArgument(values, "corpus"));
	const june = await juneSet(requiredArgument(values, "june-dir"), documents);
	if (command === "june") {
		process.stdout.write(`${JSON.stringify(june, null, "\t")}\n`);
		return;
	}
	if (command === "plan") {
		const seeds = {sample: requiredArgument(values, "sample-seed"), split: requiredArgument(values, "split-seed")};
		const excluded = new Set(june.provenance.flatMap((row) => row.targets));
		process.stdout.write(`${JSON.stringify(planSample({documents, excluded, seeds, quotas: V1_QUOTAS}), null, "\t")}\n`);
		return;
	}
	throw new EvalError("INVALID_ARGUMENTS", `unknown command "${command ?? ""}"; use june or plan`);
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`build-query-set failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
