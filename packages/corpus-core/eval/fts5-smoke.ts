#!/usr/bin/env node
/*
 * One real build of the FTS5 keyword index over a corpus (CAI-2381 smoke): build and publish a
 * generation through the search store, report its size and build time, run five queries, then publish
 * a second generation with ten documents removed and show their keyword rows went with the first.
 *
 *   pnpm --filter @cairn/corpus-core exec tsx eval/fts5-smoke.ts --corpus <root>
 */
import {mkdtempSync, rmSync, statSync} from "node:fs";
import {loadavg, tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {parseArgs} from "node:util";

import {loadCorpus} from "../src/corpus.ts";
import {DEFAULT_KEYWORD_SETTINGS, keywordTableGenerations, keywordTableNames} from "../src/search-keyword.ts";
import {openSearchStoreReader, type SearchDocumentInput} from "../src/search-store.ts";

import {requiredArgument} from "./arguments.ts";
import {EvalError} from "./errors.ts";
import {buildFts5Generation, corpusDocuments, FTS5_IDENTITY, readBack} from "./fts5-engine.ts";

const QUERIES = [
	{kind: "multi-word question", query: "how does the publisher make writes durable"},
	{kind: "ticket key", query: "CAI-2071"},
	{kind: "file path", query: "packages/contract/src/message-table.ts"},
	{kind: "camelCase identifier", query: "useTerminalPane"},
	{kind: "trailing question mark", query: "what replaced the burn window?"},
] as const;

const REMOVED = 10;

function load(): string {
	return loadavg()
		.map((value) => value.toFixed(2))
		.join(" ");
}

function removedRows(storePath: string, generationId: number, paths: readonly string[]): {text: number; exact: number} {
	const db = new DatabaseSync(storePath, {readOnly: true});
	try {
		const names = keywordTableNames(generationId);
		const placeholders = paths.map(() => "?").join(", ");
		const count = (table: string) => (db.prepare(`SELECT count(*) AS total FROM ${table} WHERE path IN (${placeholders})`).get(...paths) as {total: number}).total;
		return {text: count(names.text), exact: count(names.exact)};
	} finally {
		db.close();
	}
}

function tableGenerations(storePath: string): number[] {
	const db = new DatabaseSync(storePath, {readOnly: true});
	try {
		return keywordTableGenerations(db);
	} finally {
		db.close();
	}
}

function report(storePath: string, documents: readonly SearchDocumentInput[], buildMs: number) {
	const reader = openSearchStoreReader(storePath, FTS5_IDENTITY);
	try {
		const {generationId, ...counts} = readBack(reader, documents);
		const queries = QUERIES.map(({kind, query}) => ({
			kind,
			query,
			top5: reader
				.keywordSearch(generationId, query, DEFAULT_KEYWORD_SETTINGS)
				.slice(0, 5)
				.map((hit) => ({path: hit.path, textRank: hit.textRank, exactRank: hit.exactRank})),
		}));
		return {generationId, ...counts, buildMs: Math.round(buildMs), storeBytes: statSync(storePath).size, queries};
	} finally {
		reader.close();
	}
}

async function main(argv: readonly string[]): Promise<void> {
	const {values} = parseArgs({args: [...argv], options: {corpus: {type: "string"}}, strict: true});
	const corpusRoot = requiredArgument(values, "corpus");
	const loadBefore = load();
	const corpus = await loadCorpus({aidbRoot: corpusRoot, forceFresh: true});
	if (corpus.coverageFailures.length > 0) throw new EvalError("CORPUS_INCOMPLETE", `${corpus.coverageFailures.length} documents failed to load`);
	const {documents, unreadableFrontmatter} = corpusDocuments(corpus, "best-chunk");
	const directory = mkdtempSync(join(tmpdir(), "cairn-fts5-smoke-"));
	const storePath = join(directory, "search.db");
	try {
		const first = buildFts5Generation(storePath, documents, "smoke-1", "best-chunk");
		const firstReport = report(storePath, documents, first.buildMs);

		// Every (length / REMOVED)th document, so the removals spread across the tree.
		const stride = Math.floor(documents.length / REMOVED);
		const removed = documents.filter((document, position) => position % stride === 0 && document.chunks.length > 0).slice(0, REMOVED);
		const removedPaths = removed.map((document) => document.path);
		const kept = documents.filter((document) => !removedPaths.includes(document.path));
		const removedRowsInFirstGeneration = removedRows(storePath, first.generationId, removedPaths);

		const second = buildFts5Generation(storePath, kept, "smoke-2", "best-chunk");
		const secondReport = report(storePath, kept, second.buildMs);
		const cleanup = {
			removed: removedPaths,
			removedRowsInFirstGeneration,
			removedRowsInSecondGeneration: removedRows(storePath, second.generationId, removedPaths),
			keywordTableGenerationsAfterPublish: tableGenerations(storePath),
		};
		const result = {loadBefore, unreadableFrontmatter, first: firstReport, second: secondReport, cleanup, loadAfter: load()};
		process.stdout.write(`${JSON.stringify(result, null, "\t")}\n`);
		const {removedRowsInSecondGeneration, keywordTableGenerationsAfterPublish} = cleanup;
		const clean =
			removedRowsInSecondGeneration.text === 0 &&
			removedRowsInSecondGeneration.exact === 0 &&
			keywordTableGenerationsAfterPublish.length === 1 &&
			keywordTableGenerationsAfterPublish[0] === second.generationId;
		if (!clean) throw new Error("the removed documents' keyword rows survived the second publish");
	} finally {
		rmSync(directory, {recursive: true, force: true});
	}
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`fts5 smoke failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
