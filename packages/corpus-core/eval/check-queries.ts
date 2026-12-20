#!/usr/bin/env node
/*
 * Checks a frozen query set against the pinned corpus (design D1, CAI-2374):
 *   pnpm --filter @cairn/corpus-core check-queries --corpus <root> --dir eval/queries/v1
 * Refuses a corpus whose manifest or commit differs from the one split.json records. Prints the
 * corpus pin, the query digests, the counts and every rule failure as JSON, and exits non-zero
 * when any rule fails.
 */
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {parseArgs} from "node:util";

import {z} from "zod";

import {loadCorpus} from "../src/corpus.ts";

import {requiredArgument} from "./arguments.ts";
import {assertRecordedCorpus, pinCorpus, type RecordedCorpus} from "./corpus-pin.ts";
import {EvalError} from "./errors.ts";
import {loadQuerySet, querySetDigest, selectSplit} from "./inputs.ts";
import {checkQuerySet, parseProvenance, V1_FLOORS, type CorpusView} from "./query-check.ts";

async function servedDocuments(corpusRoot: string): Promise<CorpusView> {
	const corpus = await loadCorpus({aidbRoot: corpusRoot, forceFresh: true});
	if (corpus.coverageFailures.length > 0) {
		throw new EvalError("CORPUS_INCOMPLETE", `the corpus loader could not read ${corpus.coverageFailures.length} paths`);
	}
	const documents = new Map<string, string>();
	for (const doc of corpus.docs) documents.set(doc.path, await readFile(join(corpus.root, doc.path), "utf8"));
	return {documents};
}

const SplitCorpus = z.object({corpus: z.object({commit: z.string(), manifestDigest: z.string()})});

async function recordedCorpus(splitPath: string): Promise<RecordedCorpus> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(splitPath, "utf8"));
	} catch (error) {
		throw new EvalError("INVALID_SPLIT_FILE", `${splitPath}: ${(error as Error).message}`);
	}
	const result = SplitCorpus.safeParse(parsed);
	if (!result.success) throw new EvalError("INVALID_SPLIT_FILE", `${splitPath} records no corpus commit and manifest digest`);
	return result.data.corpus;
}

async function main(argv: readonly string[]): Promise<boolean> {
	let values: Record<string, string | undefined>;
	try {
		values = parseArgs({args: [...argv], options: {corpus: {type: "string"}, dir: {type: "string"}}, strict: true}).values;
	} catch (error) {
		throw new EvalError("INVALID_ARGUMENTS", (error as Error).message);
	}
	const corpusRoot = requiredArgument(values, "corpus");
	const directory = requiredArgument(values, "dir");
	const queries = await loadQuerySet(join(directory, "queries.jsonl"));
	const provenancePath = join(directory, "provenance.jsonl");
	const provenance = parseProvenance(await readFile(provenancePath, "utf8"), provenancePath);
	const pin = await pinCorpus(corpusRoot);
	assertRecordedCorpus(pin, await recordedCorpus(join(directory, "split.json")));
	const result = checkQuerySet({queries, provenance, corpus: await servedDocuments(corpusRoot), floors: V1_FLOORS});
	const summary = {
		corpus: {documentCount: pin.documentCount, manifestDigest: pin.manifestDigest, git: pin.git},
		queryDigests: {
			dev: querySetDigest(selectSplit(queries, "dev"), "dev"),
			test: querySetDigest(selectSplit(queries, "test"), "test"),
			all: querySetDigest(queries, "all"),
		},
		result: result.failures.length === 0 ? "pass" : "fail",
		counts: result.counts,
		failures: result.failures,
	};
	process.stdout.write(`${JSON.stringify(summary, null, "\t")}\n`);
	return result.failures.length === 0;
}

try {
	if (!(await main(process.argv.slice(2)))) process.exitCode = 1;
} catch (error) {
	process.stderr.write(`query check failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
