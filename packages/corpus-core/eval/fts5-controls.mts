#!/usr/bin/env node
/*
 * The four FTS5 controls from design D6, runnable with plain `node` (no test runner, no workspace
 * build): `node packages/corpus-core/eval/fts5-controls.mts`. It runs the real table definitions,
 * query construction and retriever from `src/search-keyword.ts` against a temporary database and
 * prints one line per control, then `ALL PASS`, or stops at the first failure. Exit 0 or 1.
 */
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";

import {createKeywordTables, DEFAULT_KEYWORD_SETTINGS, indexKeywordChunks, searchKeywordTables, type KeywordHit} from "../src/search-keyword.ts";

const GENERATION = 1;
const NO_FIELDS = {kind: null, tags: [], topics: [], status: null};

const FIXTURES: readonly {path: string; text: string}[] = [
	{path: "notes/durability.md", text: "The publisher calls fsync after each write."},
	{path: "tickets/short.md", text: "Tracked in CAI-221 last week."},
	{path: "tickets/long.md", text: "Tracked in CAI-2210 last week."},
	{path: "notes/publisher.md", text: "The publisher keeps writes durable by renaming over the target."},
	{path: "tickets/wiring.md", text: "The red test for CAI-2071 lives here."},
	...[...Array(12).keys()].map((index) => ({path: `filler/note-${index}.md`, text: `Unrelated text about gardening and weather number ${index}.`})),
];

interface Control {
	name: string;
	query: string;
	check: (hits: readonly KeywordHit[]) => string | null;
}

const CONTROLS: readonly Control[] = [
	{
		name: "stemming: fsyncs finds fsync",
		query: "fsyncs",
		check: (hits) => (hits.some((hit) => hit.path === "notes/durability.md") ? null : "notes/durability.md not returned"),
	},
	{
		name: "literal identifiers: CAI-221 does not find CAI-2210",
		query: "CAI-221",
		check: (hits) => {
			const exact = hits.filter((hit) => hit.exactRank !== null).map((hit) => hit.path);
			return exact.length === 1 && exact[0] === "tickets/short.md" ? null : `exact table returned ${JSON.stringify(exact)}`;
		},
	},
	{
		name: "OR-joined terms: a multi-word question finds a document lacking some of its words",
		query: "how does the publisher make writes durable",
		check: (hits) => (hits.some((hit) => hit.path === "notes/publisher.md") ? null : "notes/publisher.md not returned"),
	},
	{
		name: "quoted terms: CAI-2071? raises no error and matches CAI-2071",
		query: "CAI-2071?",
		check: (hits) => (hits.some((hit) => hit.path === "tickets/wiring.md" && hit.exactRank !== null) ? null : "tickets/wiring.md not returned by the exact table"),
	},
];

function run(): boolean {
	const directory = mkdtempSync(join(tmpdir(), "cairn-fts5-controls-"));
	const db = new DatabaseSync(join(directory, "controls.db"));
	try {
		const version = (db.prepare("SELECT sqlite_version() AS version").get() as {version: string}).version;
		process.stdout.write(`node ${process.version}, SQLite ${version}, ${process.platform} ${process.arch}\n`);
		createKeywordTables(db, GENERATION);
		indexKeywordChunks(
			db,
			GENERATION,
			FIXTURES.map((fixture, index) => ({chunkId: index + 1, path: fixture.path, title: null, headingChain: [], rendered: `Path: ${fixture.path}\n\n${fixture.text}`, fields: NO_FIELDS})),
		);
		for (const control of CONTROLS) {
			let failure: string | null;
			try {
				failure = control.check(searchKeywordTables(db, GENERATION, control.query, DEFAULT_KEYWORD_SETTINGS));
			} catch (error) {
				failure = `threw ${error instanceof Error ? error.message : String(error)}`;
			}
			if (failure !== null) {
				process.stdout.write(`FAIL ${control.name}: ${failure}\n`);
				return false;
			}
			process.stdout.write(`PASS ${control.name}\n`);
		}
		process.stdout.write("ALL PASS\n");
		return true;
	} finally {
		db.close();
		rmSync(directory, {recursive: true, force: true});
	}
}

let passed = false;
try {
	passed = run();
} catch (error) {
	process.stdout.write(`FAIL setup: ${error instanceof Error ? error.message : String(error)}\n`);
}
process.exitCode = passed ? 0 : 1;
