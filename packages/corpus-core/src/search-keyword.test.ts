import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {chunkForSearch, type TokenCounter} from "./search-chunks.ts";
import {
	buildMatchExpressions,
	createKeywordTables,
	DEFAULT_KEYWORD_SETTINGS,
	fuseDocumentLists,
	indexKeywordChunks,
	isIdentifierShaped,
	keywordColumns,
	keywordTableGenerations,
	keywordTableNames,
	type KeywordHit,
} from "./search-keyword.ts";
import {keywordDocumentFields} from "./search-keyword-fields.ts";
import {
	openSearchStoreReader,
	openSearchStoreWriter,
	SearchStoreError,
	type SearchDocumentInput,
	type SearchIndexIdentity,
	type SearchStoreReader,
} from "./search-store.ts";

const wordCounter: TokenCounter = {countTokens: (text) => text.split(/\s+/).filter((word) => word !== "").length};

const IDENTITY: SearchIndexIdentity = {
	adapter: null,
	chunkerVersion: "search-chunks/1",
	targetTokens: 400,
	tokenizer: "words/1",
	canonicalizerVersion: "canon/1",
	frontmatterPolicyVersion: "frontmatter/1",
	keywordSchemaVersion: "fts5-keyword/1",
};

const FILLER = [...Array(12).keys()].map((index) => [`filler/note-${index}.md`, `# Filler ${index}\n\nUnrelated text about gardening and weather number ${index}.`] as const);

function documentFrom(path: string, content: string): SearchDocumentInput {
	const chunked = chunkForSearch({path, content, tokenizer: wordCounter, targetTokens: IDENTITY.targetTokens});
	return {path, title: chunked.status === "chunked" ? chunked.title : null, fields: keywordDocumentFields(content).fields, chunks: chunked.chunks};
}

let directory: string;
let storePath: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "search-keyword-"));
	storePath = join(directory, "search.db");
});

afterEach(() => {
	rmSync(directory, {recursive: true, force: true});
});

function publish(documents: readonly (readonly [string, string])[], corpusState = "state-1"): number {
	const writer = openSearchStoreWriter(storePath, IDENTITY);
	try {
		const build = writer.beginBuild(corpusState);
		build.addDocuments(documents.map(([path, content]) => documentFrom(path, content)));
		return build.publish().generationId;
	} finally {
		writer.close();
	}
}

function withReader<Result>(read: (reader: SearchStoreReader, generationId: number) => Result): Result {
	const reader = openSearchStoreReader(storePath, IDENTITY);
	try {
		const state = reader.published();
		if (state.state !== "published") throw new Error("expected a published generation");
		return read(reader, state.generation.generationId);
	} finally {
		reader.close();
	}
}

function search(query: string): KeywordHit[] {
	return withReader((reader, generationId) => reader.keywordSearch(generationId, query));
}

function paths(hits: readonly KeywordHit[]): string[] {
	return hits.map((hit) => hit.path);
}

function rawTableNames(): string[] {
	const raw = new DatabaseSync(storePath, {readOnly: true});
	try {
		return (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fts%' ORDER BY name").all() as {name: string}[]).map((row) => row.name);
	} finally {
		raw.close();
	}
}

describe("the four D6 controls", () => {
	it("stems: a query for fsyncs finds a document that says fsync", () => {
		publish([...FILLER, ["notes/durability.md", "# Durability\n\nThe publisher calls fsync after each write."]]);
		expect(paths(search("fsyncs"))).toEqual(["notes/durability.md"]);
	});

	it("keeps identifiers literal: CAI-221 reaches the exact table for CAI-221 only, never CAI-2210", () => {
		publish([...FILLER, ["tickets/short.md", "# Short\n\nTracked in CAI-221 last week."], ["tickets/long.md", "# Long\n\nTracked in CAI-2210 last week."]]);
		const hits = search("CAI-221");
		expect(hits.filter((hit) => hit.exactRank !== null).map((hit) => hit.path)).toEqual(["tickets/short.md"]);
		expect(hits[0]?.path).toBe("tickets/short.md");
	});

	it("OR-joins: a multi-word question finds a document lacking some of its words", () => {
		publish([...FILLER, ["notes/publisher.md", "# Publisher\n\nThe publisher keeps writes durable by renaming over the target."]]);
		expect(paths(search("how does the publisher make writes durable"))).toContain("notes/publisher.md");
	});

	it("quotes: CAI-2071? raises no error and matches CAI-2071 in the exact table", () => {
		publish([...FILLER, ["tickets/wiring.md", "# Wiring\n\nThe red test for CAI-2071 lives here."]]);
		const hits = search("CAI-2071?");
		expect(hits[0]).toMatchObject({path: "tickets/wiring.md", exactRank: 1});
	});
});

describe("what the index holds", () => {
	const STAGED = [
		"---",
		"title: Staged note",
		"kind: notes",
		"tags: [walrus, CAI-901]",
		"topics: narwhal",
		"status: draft",
		"source: mcp:quokkasource",
		"trust: zebratrust",
		"staged_at: 2026-10-06T00:00:00.000Z",
		"inbox_op: create",
		"verification_override:",
		"  reason: pangolinreason",
		"---",
		"# Staged note",
		"",
		"Plain body text.",
	].join("\n");

	it("reads only kind, tags, topics and status from frontmatter", () => {
		expect(keywordDocumentFields(STAGED)).toEqual({fields: {kind: "notes", tags: ["walrus", "CAI-901"], topics: ["narwhal"], status: "draft"}, error: null});
	});

	it("does not index excluded frontmatter fields, and does index the named ones", () => {
		publish([...FILLER, ["inbox/staged.md", STAGED]]);
		for (const excluded of ["quokkasource", "zebratrust", "pangolinreason", "create"]) expect(paths(search(excluded))).toEqual([]);
		for (const named of ["walrus", "narwhal", "draft"]) expect(paths(search(named))).toEqual(["inbox/staged.md"]);
		expect(search("CAI-901")[0]).toMatchObject({path: "inbox/staged.md", exactRank: 1});
	});

	it("reports unreadable frontmatter instead of guessing at its fields", () => {
		const result = keywordDocumentFields("---\ntags: [unclosed\n---\nbody");
		expect(result.fields).toEqual({kind: null, tags: [], topics: [], status: null});
		expect(result.error).not.toBeNull();
	});

	it("expands camelCase identifiers in the body so their words find them", () => {
		// The words appear nowhere else in the document, its path or its header, so only the expansion can match them.
		publish([...FILLER, ["code/startup.md", "# Startup\n\nCall parseUserConfig at boot."]]);
		expect(paths(search("user config"))).toEqual(["code/startup.md"]);
		expect(search("parseUserConfig")[0]).toMatchObject({path: "code/startup.md", exactRank: 1});
	});

	it("holds the path and identifiers in the exact column, verbatim and without sentence punctuation", () => {
		const columns = keywordColumns({
			path: "_global/notes/2026-10-06-store.md",
			title: "Store",
			headingChain: ["Store", "Files"],
			rendered: "Path: _global/notes/2026-10-06-store.md\nTitle: Store\n\nSee packages/core/src/bm25.ts, CAI-2071. Plain words and 2071 alone.",
			fields: {kind: "notes", tags: [], topics: [], status: null},
		});
		expect(columns.exact.split(" ").sort()).toEqual(["2026-10-06-store.md", "CAI-2071", "_global/notes/2026-10-06-store.md", "packages/core/src/bm25.ts"]);
		expect(columns.meta).toBe("notes");
		expect(columns.headings).toBe("Store\nFiles");
	});

	it("does not stem the exact table: loadConfig does not reach loadConfigs there", () => {
		publish([...FILLER, ["code/loader.md", "# Loader\n\nThe loadConfigs helper reads every file."]]);
		expect(search("loadConfig").filter((hit) => hit.exactRank !== null)).toEqual([]);
		expect(search("loadConfigs")[0]).toMatchObject({path: "code/loader.md", exactRank: 1});
	});

	it("indexes a chunk id shared by identical sections once", () => {
		const repeated = "# Doc\n\n## Same\n\nrepeated section text\n\n## Other\n\nmiddle\n\n## Same\n\nrepeated section text\n";
		publish([["notes/repeated.md", repeated]]);
		withReader((reader, generationId) => {
			const rows = reader.keywordRows(generationId);
			const distinct = new Set(rows.map((row) => row.chunkId)).size;
			expect(distinct).toBeLessThan(rows.length);
			expect(reader.keywordIndexCounts(generationId)).toEqual({text: distinct, exact: distinct});
		});
	});
});

describe("the exact table keeps identifiers whole (D6 probe)", () => {
	const NO_FIELDS = {kind: null, tags: [], topics: [], status: null};

	/** Paths of the rows the exact table returns for a raw MATCH expression. */
	function exactMatches(rows: readonly {path: string; text: string}[], match: string): string[] {
		const db = new DatabaseSync(":memory:");
		try {
			createKeywordTables(db, 1);
			indexKeywordChunks(
				db,
				1,
				rows.map((row, index) => ({chunkId: index + 1, path: row.path, title: null, headingChain: [], rendered: `Path: ${row.path}\n\n${row.text}`, fields: NO_FIELDS})),
			);
			const table = keywordTableNames(1).exact;
			return (db.prepare(`SELECT path FROM ${table} WHERE ${table} MATCH ? ORDER BY path`).all(match) as {path: string}[]).map((row) => row.path);
		} finally {
			db.close();
		}
	}

	it("does not match the phrase CAI against a row holding only CAI-2071, which its whole key does match", () => {
		const rows = [{path: "notes/ticket.md", text: "Tracked in CAI-2071."}];
		expect(exactMatches(rows, '"CAI-2071"')).toEqual(["notes/ticket.md"]);
		expect(exactMatches(rows, '"CAI"')).toEqual([]);
	});

	it("does not match the phrase packages/core against a row holding only packages/core/src/bm25.ts, which the whole path does match", () => {
		const rows = [{path: "notes/code.md", text: "See packages/core/src/bm25.ts for the scorer."}];
		expect(exactMatches(rows, '"packages/core/src/bm25.ts"')).toEqual(["notes/code.md"]);
		expect(exactMatches(rows, '"packages/core"')).toEqual([]);
	});
});

describe("ranking", () => {
	it("ranks a document by its best chunk, not by the sum of its chunks", () => {
		const strong = "# Strong\n\nkestrel kestrel kestrel kestrel kestrel kestrel kestrel kestrel";
		const weak = [...Array(6).keys()].map((index) => `## Part ${index}\n\nOne kestrel among many other ordinary words in part ${index} of this long note.`).join("\n\n");
		publish([...FILLER, ["birds/strong.md", strong], ["birds/weak.md", `# Weak\n\n${weak}`]]);
		expect(paths(search("kestrel"))).toEqual(["birds/strong.md", "birds/weak.md"]);
	});

	it("ranks a document by its best chunk, not its worst", () => {
		// spiky.md has one dense chunk and several sparse ones; even.md has two moderate chunks.
		const sparse = [...Array(4).keys()].map((index) => `## Aside ${index}\n\nA kestrel is mentioned once in this long aside about field notes, weather, gear and the walk back ${index}.`);
		const spiky = ["# Spiky", "## Dense\n\nkestrel kestrel kestrel kestrel kestrel kestrel", ...sparse].join("\n\n");
		const even = ["# Even", "## First\n\nkestrel and kestrel over the field", "## Second\n\nkestrel and kestrel over the lake"].join("\n\n");
		publish([...FILLER, ["birds/spiky.md", spiky], ["birds/even.md", even]]);
		expect(paths(search("kestrel"))).toEqual(["birds/spiky.md", "birds/even.md"]);
	});

	it("weights a meta match above a body match by default, and the weights change the order", () => {
		publish([...FILLER, ["a/meta.md", "---\ntags: [heron]\n---\nNotes about wading."], ["a/body.md", "# Wading\n\nA heron stood in the reeds."]]);
		expect(paths(search("heron"))).toEqual(["a/meta.md", "a/body.md"]);
		const bodyOnly = {...DEFAULT_KEYWORD_SETTINGS, weights: {title: 0, meta: 0, headings: 0, body: 1}};
		expect(withReader((reader, generationId) => paths(reader.keywordSearch(generationId, "heron", bodyOnly)))).toEqual(["a/body.md", "a/meta.md"]);
	});

	it("fuses the two lists by reciprocal rank, with ties going to the better single rank", () => {
		expect(fuseDocumentLists(["a", "b"], ["b", "c"], {rrfK: 10, exactWeight: 1})).toEqual([
			{path: "b", score: 1 / 12 + 1 / 11, textRank: 2, exactRank: 1},
			{path: "a", score: 1 / 11, textRank: 1, exactRank: null},
			{path: "c", score: 1 / 12, textRank: null, exactRank: 2},
		]);
		expect(paths(fuseDocumentLists(["a"], ["c"], {rrfK: 10, exactWeight: 1}))).toEqual(["a", "c"]);
		expect(paths(fuseDocumentLists(["a"], ["c", "a"], {rrfK: 10, exactWeight: 1}))).toEqual(["a", "c"]);
	});

	it("scales the exact list by its weight, so it can no longer outrank the text list's top hit", () => {
		expect(fuseDocumentLists(["a", "b"], ["b", "c"], {rrfK: 10, exactWeight: 0.25})).toEqual([
			{path: "b", score: 1 / 12 + 0.25 / 11, textRank: 2, exactRank: 1},
			{path: "a", score: 1 / 11, textRank: 1, exactRank: null},
			{path: "c", score: 0.25 / 12, textRank: null, exactRank: 2},
		]);
		expect(paths(fuseDocumentLists(["a"], ["c"], {rrfK: 10, exactWeight: 0.25}))).toEqual(["a", "c"]);
		// e scores 1/15 + weight/11: below a's 1/11 at weight 0.25, above it at weight 1.
		expect(paths(fuseDocumentLists(["a", "b", "c", "d", "e"], ["e"], {rrfK: 10, exactWeight: 0.25}))).toEqual(["a", "e", "b", "c", "d"]);
		expect(paths(fuseDocumentLists(["a", "b", "c", "d", "e"], ["e"], {rrfK: 10, exactWeight: 1}))).toEqual(["e", "a", "b", "c", "d"]);
	});

	it("returns nothing, without running MATCH, for a query with no words", () => {
		publish(FILLER);
		expect(search("?!  ...")).toEqual([]);
	});
});

describe("generations", () => {
	it("never lets a reader search an unpublished generation's keyword tables", () => {
		publish([...FILLER, ["a/old.md", "# Old\n\nosprey"]]);
		const writer = openSearchStoreWriter(storePath, IDENTITY);
		try {
			const build = writer.beginBuild("state-2");
			build.addDocuments([documentFrom("a/new.md", "# New\n\nosprey and albatross")]);
			withReader((reader, published) => {
				expect(paths(reader.keywordSearch(published, "albatross"))).toEqual([]);
				let caught: unknown;
				try {
					reader.keywordSearch(build.generationId, "albatross");
				} catch (error) {
					caught = error;
				}
				expect(caught).toBeInstanceOf(SearchStoreError);
				expect((caught as SearchStoreError).code).toBe("GENERATION_NOT_PUBLISHED");
			});
		} finally {
			writer.close();
		}
	});

	it("drops an abandoned build's keyword tables when the next writer opens", () => {
		const published = publish(FILLER);
		const writer = openSearchStoreWriter(storePath, IDENTITY);
		const abandoned = writer.beginBuild("state-2").generationId;
		writer.close();
		expect(rawTableNames()).toContain(`fts_text_g${abandoned}`);
		openSearchStoreWriter(storePath, IDENTITY).close();
		expect(rawTableNames().filter((name) => /^fts_(text|exact)_g\d+$/.test(name))).toEqual([`fts_exact_g${published}`, `fts_text_g${published}`]);
	});

	it("removes a superseded generation's keyword tables at publish, and with them the removed documents", () => {
		const first = publish([...FILLER, ["a/kept.md", "# Kept\n\ncormorant"], ["a/removed.md", "# Removed\n\ncormorant puffin"]]);
		expect(paths(search("puffin"))).toEqual(["a/removed.md"]);
		const second = publish([...FILLER, ["a/kept.md", "# Kept\n\ncormorant"]], "state-2");
		const raw = new DatabaseSync(storePath, {readOnly: true});
		try {
			expect(keywordTableGenerations(raw)).toEqual([second]);
		} finally {
			raw.close();
		}
		expect(first).not.toBe(second);
		expect(paths(search("puffin"))).toEqual([]);
		expect(paths(search("cormorant"))).toEqual(["a/kept.md"]);
	});
});

describe("query construction", () => {
	it("quotes and OR-joins every word, and routes only identifier-shaped terms to the exact table", () => {
		expect(buildMatchExpressions("how does the publisher work")).toEqual({text: '"how" OR "does" OR "the" OR "publisher" OR "work"', exact: null});
		expect(buildMatchExpressions("CAI-2071?")).toEqual({text: '"cai" OR "2071"', exact: '"CAI-2071"'});
		expect(buildMatchExpressions("open packages/core/src/bm25.ts.")).toEqual({
			text: '"open" OR "packages" OR "core" OR "src" OR "bm25" OR "ts"',
			exact: '"packages/core/src/bm25.ts"',
		});
		expect(buildMatchExpressions('say "hi" AND NEAR')).toEqual({text: '"say" OR "hi" OR "and" OR "near"', exact: null});
		expect(buildMatchExpressions('a"b-c')).toEqual({text: '"a" OR "b" OR "c"', exact: '"a""b-c"'});
		expect(buildMatchExpressions("  ")).toEqual({text: null, exact: null});
	});

	it("applies D6's identifier definition and nothing looser", () => {
		for (const term of ["CAI-2071", "snake_case", "file.ts", "a/b", "bm25", "v2", "parseUserConfig", "PascalCase", "CAI-2071?", "x.y."]) {
			expect(isIdentifierShaped(term), term).toBe(true);
		}
		for (const term of ["2071", "2071?", "word", "NASA", "Capital", "-dash", "trailing-", "__init__", "a.", "e-"]) {
			expect(isIdentifierShaped(term), term).toBe(false);
		}
	});
});
