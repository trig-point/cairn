import {createHash} from "node:crypto";
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import fc from "fast-check";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {chunkForSearch, renderChunkHeader, type SearchChunk, type TokenCounter} from "./search-chunks.ts";
import {
	hashRenderedChunk,
	openSearchStoreReader,
	openSearchStoreWriter,
	SEARCH_STORE_SCHEMA_VERSION,
	SearchStoreError,
	type GenerationBuild,
	type GenerationInfo,
	type SearchDocumentFields,
	type SearchDocumentInput,
	type SearchIndexIdentity,
	type SearchStoreErrorCode,
	type SearchStoreReader,
	UNREFERENCED_VECTORS_DELETE_SQL,
} from "./search-store.ts";

const wordCounter: TokenCounter = {countTokens: (text) => text.split(/\s+/).filter((word) => word !== "").length};

const NO_FIELDS: SearchDocumentFields = {kind: null, tags: [], topics: [], status: null};

function identity(overrides: Partial<SearchIndexIdentity> = {}): SearchIndexIdentity {
	return {
		adapter: {digest: "sha256:adapter-a", dimension: 2},
		chunkerVersion: "search-chunks/1",
		targetTokens: 400,
		tokenizer: "words/1",
		canonicalizerVersion: "canon/1",
		frontmatterPolicyVersion: "frontmatter/1",
		keywordSchemaVersion: "keyword/1",
		...overrides,
	};
}

const KEYWORD_ONLY = identity({adapter: null});

/** Chunks shaped as `chunkForSearch` returns them, without running the chunker. */
function syntheticChunks(path: string, texts: readonly string[]): SearchChunk[] {
	let offset = 0;
	return texts.map((text, ordinal) => {
		const rendered = `${renderChunkHeader(path, null, [])}\n\n${text}`;
		const range = {start: offset, end: offset + text.length};
		offset = range.end + 1;
		return {ordinal, headingChain: [], sectionRange: range, textRange: range, text, rendered, tokenCount: wordCounter.countTokens(rendered), oversize: false};
	});
}

function doc(path: string, texts: readonly string[], fields: SearchDocumentFields = NO_FIELDS): SearchDocumentInput {
	return {path, title: null, fields, chunks: syntheticChunks(path, texts)};
}

function vectorOf(...components: number[]): Float32Array {
	return Float32Array.from(components);
}

function expectRefusal(action: () => unknown, code: SearchStoreErrorCode): SearchStoreError {
	let caught: unknown;
	try {
		action();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(SearchStoreError);
	expect((caught as SearchStoreError).code).toBe(code);
	return caught as SearchStoreError;
}

function publishedGeneration(reader: SearchStoreReader): GenerationInfo {
	const state = reader.published();
	if (state.state !== "published") throw new Error("expected a published generation");
	return state.generation;
}

function rowPaths(reader: SearchStoreReader): string[] {
	return [...new Set(reader.keywordRows(publishedGeneration(reader).generationId).map((row) => row.path))];
}

function rawCount(storePath: string, table: string): number {
	const raw = new DatabaseSync(storePath);
	try {
		return (raw.prepare(`SELECT count(*) AS total FROM ${table}`).get() as {total: number}).total;
	} finally {
		raw.close();
	}
}

function rawExec(storePath: string, sql: string): void {
	const raw = new DatabaseSync(storePath);
	try {
		raw.exec(sql);
	} finally {
		raw.close();
	}
}

/** The file's bytes and table names, to show a refused open changed nothing. */
function fileState(path: string): {sha256: string; tables: string[]} {
	const raw = new DatabaseSync(path, {readOnly: true});
	try {
		const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {name: string}[]).map((row) => row.name);
		return {sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), tables};
	} finally {
		raw.close();
	}
}

let directory: string;
let storePath: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "cai2382-search-store-"));
	storePath = join(directory, "nested", "search.db");
});

afterEach(() => {
	rmSync(directory, {recursive: true, force: true});
});

describe("search generation store", () => {
	it("reports an empty store as a distinct state from a published generation with no documents", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const reader = openSearchStoreReader(storePath, identity());
		expect(reader.published()).toEqual({state: "empty"});
		writer.beginBuild("commit-0").publish();
		expect(reader.published()).toMatchObject({
			state: "published",
			generation: {corpusState: "commit-0", documentCount: 0, chunkCount: 0, coverage: {state: "counted", chunks: 0, withVector: 0, missing: 0}},
		});
		writer.close();
		reader.close();
	});

	it("refuses a reader for a store file that does not exist rather than reading it as empty", () => {
		expectRefusal(() => openSearchStoreReader(storePath, identity()), "STORE_NOT_FOUND");
	});

	it("refuses a store written under another schema version", () => {
		openSearchStoreWriter(storePath, identity()).close();
		rawExec(storePath, "UPDATE store_meta SET value = 'search-store/0' WHERE key = 'schema_version'");
		const refusal = expectRefusal(() => openSearchStoreReader(storePath, identity()), "STORE_SCHEMA_MISMATCH");
		expect(refusal.message).toContain(SEARCH_STORE_SCHEMA_VERSION);
		expectRefusal(() => openSearchStoreWriter(storePath, identity()), "STORE_SCHEMA_MISMATCH");
	});

	it("refuses to adopt a SQLite file that is not a search store, leaving it unchanged", () => {
		// The shape of the old vec-store.ts cache, aidb-vec.db.
		const oldVectorCache = join(directory, "aidb-vec.db");
		const raw = new DatabaseSync(oldVectorCache);
		raw.exec("PRAGMA journal_mode = WAL");
		raw.exec("CREATE TABLE vectors (hash TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL)");
		raw.prepare("INSERT INTO vectors VALUES ('abc', 2, ?)").run(new Uint8Array(8));
		raw.close();
		const before = fileState(oldVectorCache);
		expect(expectRefusal(() => openSearchStoreWriter(oldVectorCache, identity()), "STORE_SCHEMA_MISMATCH").message).toContain("not a search store");
		expectRefusal(() => openSearchStoreReader(oldVectorCache, identity()), "STORE_SCHEMA_MISMATCH");
		expect(fileState(oldVectorCache)).toEqual(before);
	});

	it("refuses a store of a newer schema version before changing any table in it", () => {
		openSearchStoreWriter(storePath, identity()).close();
		rawExec(storePath, "UPDATE store_meta SET value = 'search-store/2' WHERE key = 'schema_version'; ALTER TABLE vectors RENAME TO vectors_v2");
		const before = fileState(storePath);
		expect(expectRefusal(() => openSearchStoreWriter(storePath, identity()), "STORE_SCHEMA_MISMATCH").message).toContain("search-store/2");
		expect(fileState(storePath)).toEqual(before);
	});

	it("refuses to read a generation built under a different identity, naming the fields that differ", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const build = writer.beginBuild("commit-1");
		build.addDocuments([doc("a.md", ["alpha"])]);
		const {generationId} = build.publish();
		writer.close();

		const reader = openSearchStoreReader(storePath, identity({tokenizer: "qwen3/2"}));
		const refusal = expectRefusal(() => reader.published(), "IDENTITY_MISMATCH");
		expect(refusal.message).toContain("tokenizer");
		expectRefusal(() => reader.keywordRows(generationId), "IDENTITY_MISMATCH");
		expectRefusal(() => reader.vectors(generationId), "IDENTITY_MISMATCH");
		reader.close();

		const sameIdentity = openSearchStoreReader(storePath, identity());
		expect(rowPaths(sameIdentity)).toEqual(["a.md"]);
		sameIdentity.close();
	});

	it("refuses a reader whose identity differs in any one field, naming that field", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const build = writer.beginBuild("commit-1");
		build.addDocuments([doc("a.md", ["alpha"])]);
		const {generationId} = build.publish();
		writer.close();
		const cases: [string, Partial<SearchIndexIdentity>][] = [
			["adapter.digest", {adapter: {digest: "sha256:adapter-b", dimension: 2}}],
			["adapter.dimension", {adapter: {digest: "sha256:adapter-a", dimension: 3}}],
			["adapter.digest", {adapter: null}],
			["chunkerVersion", {chunkerVersion: "search-chunks/2"}],
			["targetTokens", {targetTokens: 512}],
			["tokenizer", {tokenizer: "words/2"}],
			["canonicalizerVersion", {canonicalizerVersion: "canon/2"}],
			["frontmatterPolicyVersion", {frontmatterPolicyVersion: "frontmatter/2"}],
			["keywordSchemaVersion", {keywordSchemaVersion: "keyword/2"}],
		];
		const unrefused: string[] = [];
		for (const [field, change] of cases) {
			const reader = openSearchStoreReader(storePath, identity(change));
			try {
				for (const read of [() => reader.published(), () => reader.keywordRows(generationId)]) {
					try {
						read();
						unrefused.push(`${field}: read succeeded`);
					} catch (error) {
						const refusal = error as SearchStoreError;
						if (refusal.code !== "IDENTITY_MISMATCH" || !refusal.message.includes(field)) unrefused.push(`${field}: ${refusal.message}`);
					}
				}
			} finally {
				reader.close();
			}
		}
		expect(unrefused).toEqual([]);
	});

	it("refuses on read a stored vector whose dimension differs from the identity's", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const build = writer.beginBuild("commit-1");
		build.addDocuments([doc("a.md", ["alpha", "beta"])]);
		const [first] = build.missingVectors();
		build.putVectors([{chunkHash: first ?? "", vector: vectorOf(1, 0)}]);
		const {generationId} = build.publish();
		writer.close();
		const corrupt = new Uint8Array(Float32Array.from([1, 0, 0]).buffer);
		const raw = new DatabaseSync(storePath);
		raw.prepare("UPDATE vectors SET vector = ?").run(corrupt);
		raw.close();

		const reader = openSearchStoreReader(storePath, identity());
		const refusal = expectRefusal(() => reader.vectors(generationId), "DIMENSION_MISMATCH");
		expect(refusal.message).toContain("12 bytes");
		reader.close();
	});

	it("refuses to store a vector of the wrong length or with a non-finite component", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const build = writer.beginBuild("commit-1");
		build.addDocuments([doc("a.md", ["alpha"])]);
		const chunkHash = build.missingVectors()[0] ?? "";
		expectRefusal(() => build.putVectors([{chunkHash, vector: vectorOf(1, 0, 0)}]), "INVALID_VECTOR");
		expectRefusal(() => build.putVectors([{chunkHash, vector: vectorOf(Number.NaN, 0)}]), "INVALID_VECTOR");
		expectRefusal(() => build.putVectors([{chunkHash: hashRenderedChunk("not in this build"), vector: vectorOf(1, 0)}]), "UNKNOWN_CHUNK");
		expect(build.missingVectors()).toEqual([chunkHash]);
		writer.close();
	});

	it("keeps a deleted document readable until the next generation is published", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const first = writer.beginBuild("commit-1");
		first.addDocuments([doc("a.md", ["alpha"]), doc("gone.md", ["gamma"])]);
		first.putVectors(first.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(1, 1)})));
		first.publish();
		const reader = openSearchStoreReader(storePath, identity());

		const second = writer.beginBuild("commit-2");
		second.addDocuments([doc("a.md", ["alpha"])]);
		expect(rowPaths(reader)).toEqual(["a.md", "gone.md"]);
		expect(rawCount(storePath, "vectors")).toBe(2);

		const result = second.publish();
		expect(rowPaths(reader)).toEqual(["a.md"]);
		expect(result.deleted).toEqual({state: "done", generations: 1, keywordRows: 1, vectors: 1});
		expect(rawCount(storePath, "vectors")).toBe(1);
		writer.close();
		reader.close();
	});

	it("keeps the published generation intact through a crash between build and publish, and cleans the build up on reopen", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const first = writer.beginBuild("commit-1");
		first.addDocuments([doc("a.md", ["alpha"]), doc("b.md", ["beta"])]);
		first.putVectors(first.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(1, 0)})));
		const published = first.publish();
		const reader = openSearchStoreReader(storePath, identity());
		const rowsBefore = reader.keywordRows(published.generationId);
		const vectorsBefore = reader.vectors(published.generationId);

		const abandoned = writer.beginBuild("commit-2");
		abandoned.addDocuments([doc("a.md", ["alpha changed"]), doc("c.md", ["gamma"])]);
		abandoned.putVectors(abandoned.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(0, 1)})));
		writer.close();

		expect(publishedGeneration(reader)).toMatchObject({generationId: published.generationId, corpusState: "commit-1"});
		expect(reader.keywordRows(published.generationId)).toEqual(rowsBefore);
		expect(reader.vectors(published.generationId)).toEqual(vectorsBefore);
		expect(rawCount(storePath, "generations")).toBe(2);

		const reopened = openSearchStoreWriter(storePath, identity());
		expect(rawCount(storePath, "generations")).toBe(1);
		expect(reader.keywordRows(published.generationId)).toEqual(rowsBefore);
		// The abandoned build's vectors stay as a cache: rebuilding the same text needs no new embedding.
		const retry = reopened.beginBuild("commit-2");
		retry.addDocuments([doc("a.md", ["alpha changed"]), doc("c.md", ["gamma"])]);
		expect(retry.missingVectors()).toEqual([]);
		expect(retry.publish().deleted).toEqual({state: "done", generations: 1, keywordRows: 2, vectors: 2});
		reopened.close();
		reader.close();
	});

	it("refuses every later call on a build that a newer writer discarded", () => {
		const firstWriter = openSearchStoreWriter(storePath, identity());
		const stale = firstWriter.beginBuild("commit-1");
		stale.addDocuments([doc("a.md", ["alpha"])]);
		const secondWriter = openSearchStoreWriter(storePath, identity());
		expectRefusal(() => stale.addDocuments([doc("b.md", ["beta"])]), "BUILD_ABANDONED");
		expectRefusal(() => stale.publish(), "BUILD_ABANDONED");
		expect(secondWriter.published()).toEqual({state: "empty"});
		firstWriter.close();
		secondWriter.close();
	});

	it("discards the writer's own earlier build when it begins another, so the older one cannot publish", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const older = writer.beginBuild("commit-1");
		older.addDocuments([doc("a.md", ["alpha"])]);
		const newer = writer.beginBuild("commit-2");
		expectRefusal(() => older.publish(), "BUILD_ABANDONED");
		newer.addDocuments([doc("b.md", ["beta"])]);
		newer.publish();
		expect(rowPaths(writer)).toEqual(["b.md"]);
		writer.close();
	});

	it("refuses a second publish of the same build", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const build = writer.beginBuild("commit-1");
		build.publish();
		expectRefusal(() => build.publish(), "BUILD_PUBLISHED");
		expectRefusal(() => build.addDocuments([doc("a.md", ["alpha"])]), "BUILD_PUBLISHED");
		writer.close();
	});

	it("stores a missing vector distinctly from a cached one, and counts it against coverage", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const build = writer.beginBuild("commit-1");
		build.addDocuments([doc("a.md", ["alpha", "beta", "gamma"])]);
		const alphaHash = hashRenderedChunk(`${renderChunkHeader("a.md", null, [])}\n\nalpha`);
		expect(build.putVectors([{chunkHash: alphaHash, vector: vectorOf(0.5, -0.5)}])).toEqual({stored: 1, alreadyCached: 0});
		const {generationId} = build.publish();

		const reader = openSearchStoreReader(storePath, identity());
		expect(publishedGeneration(reader).coverage).toEqual({state: "counted", chunks: 3, withVector: 1, missing: 2});
		const entries = reader.vectors(generationId);
		expect(entries.map((entry) => entry.state)).toEqual(["cached", "missing", "missing"]);
		expect(entries[0]).toMatchObject({path: "a.md", ordinal: 0, chunkHash: alphaHash, vector: vectorOf(0.5, -0.5)});
		expect(entries[1]).not.toHaveProperty("vector");

		// A vector stored after the switch shows only once a later generation is published.
		const fill = writer.beginBuild("commit-1");
		fill.addDocuments([doc("a.md", ["alpha", "beta", "gamma"])]);
		expect(fill.missingVectors()).toHaveLength(2);
		fill.putVectors(fill.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(1, 1)})));
		expect(publishedGeneration(reader).coverage).toEqual({state: "counted", chunks: 3, withVector: 1, missing: 2});
		fill.publish();
		expect(publishedGeneration(reader).coverage).toEqual({state: "counted", chunks: 3, withVector: 3, missing: 0});
		writer.close();
		reader.close();
	});

	it("keeps the first vector stored for a chunk, so a published reader never sees it change", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const first = writer.beginBuild("commit-1");
		first.addDocuments([doc("a.md", ["alpha"])]);
		const [chunkHash = ""] = first.missingVectors();
		first.putVectors([{chunkHash, vector: vectorOf(1, 0)}]);
		first.publish();
		const second = writer.beginBuild("commit-1");
		second.addDocuments([doc("a.md", ["alpha"])]);
		expect(second.putVectors([{chunkHash, vector: vectorOf(0, 1)}])).toEqual({stored: 0, alreadyCached: 1});
		const {generationId} = second.publish();
		expect(writer.vectors(generationId)[0]).toMatchObject({state: "cached", vector: vectorOf(1, 0)});
		writer.close();
	});

	it("reports keyword-only coverage and refuses vector calls when the identity has no adapter", () => {
		const writer = openSearchStoreWriter(storePath, KEYWORD_ONLY);
		const build = writer.beginBuild("commit-1");
		build.addDocuments([doc("a.md", ["alpha"])]);
		expectRefusal(() => build.putVectors([]), "VECTORS_NOT_CONFIGURED");
		expectRefusal(() => build.missingVectors(), "VECTORS_NOT_CONFIGURED");
		const {generationId} = build.publish();
		expect(publishedGeneration(writer).coverage).toEqual({state: "keyword-only"});
		expectRefusal(() => writer.vectors(generationId), "VECTORS_NOT_CONFIGURED");
		writer.close();
	});

	it("refuses a read of a generation that is no longer the published one", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const first = writer.beginBuild("commit-1").publish();
		const reader = openSearchStoreReader(storePath, identity());
		writer.beginBuild("commit-2").publish();
		const refusal = expectRefusal(() => reader.keywordRows(first.generationId), "GENERATION_NOT_PUBLISHED");
		expect(refusal.message).toContain(`generation ${first.generationId}`);
		expectRefusal(() => reader.vectors(first.generationId), "GENERATION_NOT_PUBLISHED");
		writer.close();
		reader.close();
	});

	it("plans the vector cleanup as an index search on keyword rows, never a scan per vector", () => {
		openSearchStoreWriter(storePath, identity()).close();
		const raw = new DatabaseSync(storePath, {readOnly: true});
		const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${UNREFERENCED_VECTORS_DELETE_SQL}`).all() as {detail: string}[]).map((row) => row.detail);
		raw.close();
		// SQLite may reorder the inner joins, so require the hash search and allow no scan but the one pass over vectors.
		expect(plan.filter((detail) => detail.startsWith("SCAN"))).toEqual(["SCAN vectors"]);
		expect(plan.some((detail) => detail.startsWith("SEARCH rows USING COVERING INDEX keyword_rows_by_hash"))).toBe(true);
	});

	it("never reuses a deleted generation's id", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const first = writer.beginBuild("commit-1").publish();
		const second = writer.beginBuild("commit-2").publish();
		writer.beginBuild("abandoned");
		writer.close();
		const reopened = openSearchStoreWriter(storePath, identity());
		const third = reopened.beginBuild("commit-3").publish();
		expect([first.generationId, second.generationId, third.generationId]).toEqual([1, 2, 4]);
		reopened.close();
	});

	it("leaves the previous generation published when the switch fails partway", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const first = writer.beginBuild("commit-1");
		first.addDocuments([doc("a.md", ["alpha"])]);
		first.publish();
		const reader = openSearchStoreReader(storePath, identity());
		const before = reader.published();

		const failures = [
			"CREATE TRIGGER fail_switch BEFORE UPDATE ON published_pointer BEGIN SELECT RAISE(ABORT, 'injected'); END",
			"CREATE TRIGGER fail_freeze BEFORE UPDATE ON generation_chunks BEGIN SELECT RAISE(ABORT, 'injected'); END",
		];
		for (const trigger of failures) {
			const build = writer.beginBuild("commit-2");
			build.addDocuments([doc("b.md", ["beta"])]);
			build.putVectors(build.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(1, 0)})));
			rawExec(storePath, trigger);
			expect(() => build.publish()).toThrow(/injected/);
			expect(reader.published()).toEqual(before);
			rawExec(storePath, `DROP TRIGGER ${trigger.split(" ")[2]}`);
		}
		const retry = writer.beginBuild("commit-2");
		retry.addDocuments([doc("b.md", ["beta"])]);
		retry.publish();
		expect(rowPaths(reader)).toEqual(["b.md"]);
		expect(publishedGeneration(reader).coverage).toEqual({state: "counted", chunks: 1, withVector: 1, missing: 0});
		writer.close();
		reader.close();
	});

	it("reports a cleanup that fails after the switch instead of throwing, and the next publish finishes it", () => {
		const writer = openSearchStoreWriter(storePath, identity());
		const first = writer.beginBuild("commit-1");
		first.addDocuments([doc("a.md", ["alpha"]), doc("b.md", ["beta"])]);
		first.publish();
		rawExec(storePath, "CREATE TRIGGER fail_cleanup BEFORE DELETE ON keyword_rows BEGIN SELECT RAISE(ABORT, 'injected cleanup'); END");
		const second = writer.beginBuild("commit-2");
		second.addDocuments([doc("a.md", ["alpha"])]);
		const result = second.publish();
		expect(result).toMatchObject({generationId: second.generationId, deleted: {state: "failed"}});
		expect(JSON.stringify(result.deleted)).toContain("injected cleanup");
		expect(publishedGeneration(writer)).toMatchObject({generationId: second.generationId, corpusState: "commit-2"});
		expect(rowPaths(writer)).toEqual(["a.md"]);

		rawExec(storePath, "DROP TRIGGER fail_cleanup");
		const third = writer.beginBuild("commit-3");
		third.addDocuments([doc("a.md", ["alpha"])]);
		expect(third.publish().deleted).toEqual({state: "done", generations: 1, keywordRows: 1, vectors: 0});
		writer.close();
	});

	it("drops an identity's rows and vectors once a generation under a new identity is published", () => {
		const oldWriter = openSearchStoreWriter(storePath, identity());
		const first = oldWriter.beginBuild("commit-1");
		first.addDocuments([doc("a.md", ["alpha"])]);
		first.putVectors(first.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(1, 0)})));
		first.publish();
		oldWriter.close();

		const newIdentity = identity({adapter: {digest: "sha256:adapter-b", dimension: 3}});
		const newWriter = openSearchStoreWriter(storePath, newIdentity);
		expectRefusal(() => newWriter.published(), "IDENTITY_MISMATCH");
		const second = newWriter.beginBuild("commit-1");
		second.addDocuments([doc("a.md", ["alpha"])]);
		expect(second.missingVectors()).toHaveLength(1);
		expect(second.publish().deleted).toEqual({state: "done", generations: 1, keywordRows: 1, vectors: 1});
		expect(publishedGeneration(newWriter).coverage).toEqual({state: "counted", chunks: 1, withVector: 0, missing: 1});
		newWriter.close();
	});

	it("keeps every vector when only the keyword schema or the frontmatter policy changes", () => {
		for (const [index, change] of [{keywordSchemaVersion: "keyword/2"}, {frontmatterPolicyVersion: "frontmatter/2"}].entries()) {
			const changedPath = join(directory, `change-${index}.db`);
			const oldWriter = openSearchStoreWriter(changedPath, identity());
			const first = oldWriter.beginBuild("commit-1");
			first.addDocuments([doc("a.md", ["alpha", "beta"])]);
			first.putVectors(first.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(1, 0)})));
			first.publish();
			oldWriter.close();

			const newWriter = openSearchStoreWriter(changedPath, identity(change));
			const second = newWriter.beginBuild("commit-1");
			second.addDocuments([doc("a.md", ["alpha", "beta"])]);
			expect(second.missingVectors()).toEqual([]);
			expect(second.publish().deleted).toMatchObject({keywordRows: 2, vectors: 0});
			expect(publishedGeneration(newWriter).coverage).toEqual({state: "counted", chunks: 2, withVector: 2, missing: 0});
			newWriter.close();
		}
	});

	it("does not reuse vectors from another adapter of the same dimension", () => {
		const oldWriter = openSearchStoreWriter(storePath, identity());
		const first = oldWriter.beginBuild("commit-1");
		first.addDocuments([doc("a.md", ["alpha", "beta"])]);
		first.putVectors(first.missingVectors().map((chunkHash) => ({chunkHash, vector: vectorOf(1, 0)})));
		first.publish();
		oldWriter.close();

		const newWriter = openSearchStoreWriter(storePath, identity({adapter: {digest: "sha256:adapter-b", dimension: 2}}));
		const second = newWriter.beginBuild("commit-1");
		second.addDocuments([doc("a.md", ["alpha", "beta"])]);
		expect(second.missingVectors()).toHaveLength(2);
		expect(second.publish().deleted).toMatchObject({vectors: 2});
		expect(publishedGeneration(newWriter).coverage).toEqual({state: "counted", chunks: 2, withVector: 0, missing: 2});
		newWriter.close();
	});

	it("round-trips what chunkForSearch returns, with the document's indexed frontmatter fields", () => {
		const content = ["---", "title: Store Notes", "kind: guide", "---", "# Store Notes", "", "Intro.", "", "## Setup", "", "Install it.", "", "## Setup", "", "Install it."].join("\n");
		const result = chunkForSearch({path: "guides/store.md", content, tokenizer: wordCounter, targetTokens: 400});
		if (result.status !== "chunked") throw new Error("expected chunks");
		const fields: SearchDocumentFields = {kind: "guide", tags: ["search", "sqlite"], topics: ["index"], status: "active"};
		const writer = openSearchStoreWriter(storePath, KEYWORD_ONLY);
		const build = writer.beginBuild("commit-1");
		build.addDocuments([{path: "guides/store.md", title: result.title, fields, chunks: result.chunks}, doc("empty.md", [])]);
		const {generationId} = build.publish();

		const rows = writer.keywordRows(generationId);
		const chunkFields = rows.map(({ordinal, headingChain, sectionRange, textRange, text, rendered, tokenCount, oversize}) => ({ordinal, headingChain, sectionRange, textRange, text, rendered, tokenCount, oversize}));
		expect(chunkFields).toEqual(result.chunks);
		expect(rows.every((row) => row.path === "guides/store.md" && row.title === "Store Notes" && row.chunkHash === hashRenderedChunk(row.rendered))).toBe(true);
		expect(rows[0]?.fields).toEqual(fields);
		// The two identical "Setup" sections share one chunkId, so it is not unique within a generation.
		expect(rows[1]?.chunkId).toBe(rows[2]?.chunkId);
		expect(publishedGeneration(writer)).toMatchObject({documentCount: 2, chunkCount: 3});
		writer.close();
	});

	it("refuses malformed input by name", () => {
		expectRefusal(() => openSearchStoreWriter(storePath, identity({tokenizer: " "})), "INVALID_IDENTITY");
		expectRefusal(() => openSearchStoreWriter(storePath, identity({targetTokens: 0})), "INVALID_IDENTITY");
		expectRefusal(() => openSearchStoreWriter(storePath, identity({adapter: {digest: "sha256:x", dimension: 1.5}})), "INVALID_IDENTITY");
		const writer = openSearchStoreWriter(storePath, identity());
		expectRefusal(() => writer.beginBuild(""), "INVALID_DOCUMENT");
		const build = writer.beginBuild("commit-1");
		const [, second] = syntheticChunks("a.md", ["alpha", "beta"]);
		expectRefusal(() => build.addDocuments([{path: "a.md", title: null, fields: NO_FIELDS, chunks: second === undefined ? [] : [second]}]), "INVALID_DOCUMENT");
		expectRefusal(() => build.addDocuments([doc("", [])]), "INVALID_DOCUMENT");
		const [alpha] = syntheticChunks("a.md", ["alpha"]);
		if (alpha === undefined) throw new Error("expected a chunk");
		expectRefusal(() => build.addDocuments([{path: "a.md", title: null, fields: NO_FIELDS, chunks: [{...alpha, text: "not the rendered tail"}]}]), "INVALID_DOCUMENT");
		build.addDocuments([doc("a.md", ["alpha"])]);
		// The whole batch is refused, so b.md is not half-added.
		expectRefusal(() => build.addDocuments([doc("b.md", ["beta"]), doc("a.md", ["again"])]), "INVALID_DOCUMENT");
		const {generationId} = build.publish();
		expect(writer.keywordRows(generationId).map((row) => row.path)).toEqual(["a.md"]);
		writer.close();
	});
});

type Command =
	| {kind: "begin"; corpusState: string}
	| {kind: "add"; documents: {path: string; texts: string[]}[]}
	| {kind: "vector"; pick: number; components: [number, number]}
	| {kind: "publish"}
	| {kind: "crash"}
	| {kind: "reopen-reader"};

interface ModelChunk {
	path: string;
	ordinal: number;
	chunkHash: string;
	text: string;
}

interface ModelGeneration {
	corpusState: string;
	documents: Map<string, ModelChunk[]>;
}

interface PublishedModel extends ModelGeneration {
	vectors: Map<string, readonly number[]>;
}

const PATHS = ["a.md", "b.md", "c.md", "d.md"];
const TEXTS = ["alpha", "beta", "gamma", "delta"];

// Weighted towards building and publishing, so most runs replace a published generation at least once.
const commandArb: fc.Arbitrary<Command> = fc.oneof(
	{weight: 2, arbitrary: fc.record({kind: fc.constant("begin" as const), corpusState: fc.constantFrom("commit-1", "commit-2", "commit-3")})},
	{
		weight: 4,
		arbitrary: fc.record({
			kind: fc.constant("add" as const),
			documents: fc.array(fc.record({path: fc.constantFrom(...PATHS), texts: fc.array(fc.constantFrom(...TEXTS), {maxLength: 3})}), {minLength: 1, maxLength: 2}),
		}),
	},
	{
		weight: 3,
		arbitrary: fc.record({kind: fc.constant("vector" as const), pick: fc.nat(), components: fc.tuple(fc.integer({min: -8, max: 8}), fc.integer({min: -8, max: 8}))}),
	},
	{weight: 2, arbitrary: fc.constant({kind: "publish" as const})},
	{weight: 1, arbitrary: fc.constant({kind: "crash" as const})},
	{weight: 1, arbitrary: fc.constant({kind: "reopen-reader" as const})},
);

function modelChunks(path: string, texts: readonly string[]): ModelChunk[] {
	return syntheticChunks(path, texts).map((chunk) => ({path, ordinal: chunk.ordinal, chunkHash: hashRenderedChunk(chunk.rendered), text: chunk.text}));
}

function sortedChunks(generation: ModelGeneration): ModelChunk[] {
	return [...generation.documents.values()].flat().sort((left, right) => left.path.localeCompare(right.path) || left.ordinal - right.ordinal);
}

/** What the reader shows, compared with the model's last published state. */
function observationViolations(reader: SearchStoreReader, model: PublishedModel | null, step: number): string[] {
	const state = reader.published();
	if (model === null) return state.state === "empty" ? [] : [`step ${step}: expected empty, read ${JSON.stringify(state)}`];
	if (state.state !== "published") return [`step ${step}: expected a published generation, read empty`];
	const expectedChunks = sortedChunks(model);
	const withVector = expectedChunks.filter((chunk) => model.vectors.has(chunk.chunkHash)).length;
	const expectedInfo = {
		corpusState: model.corpusState,
		documentCount: model.documents.size,
		chunkCount: expectedChunks.length,
		coverage: {state: "counted", chunks: expectedChunks.length, withVector, missing: expectedChunks.length - withVector},
	};
	const {generationId, corpusState, documentCount, chunkCount, coverage} = state.generation;
	const info = {corpusState, documentCount, chunkCount, coverage};
	const violations: string[] = [];
	if (JSON.stringify(info) !== JSON.stringify(expectedInfo)) violations.push(`step ${step}: info ${JSON.stringify(info)} != ${JSON.stringify(expectedInfo)}`);
	const rows = reader.keywordRows(generationId).map(({path, ordinal, chunkHash, text}) => ({path, ordinal, chunkHash, text}));
	if (JSON.stringify(rows) !== JSON.stringify(expectedChunks)) violations.push(`step ${step}: rows ${JSON.stringify(rows)} != ${JSON.stringify(expectedChunks)}`);
	const vectors = reader.vectors(generationId).map((entry) => (entry.state === "cached" ? [...entry.vector] : null));
	const expectedVectors = expectedChunks.map((chunk) => model.vectors.get(chunk.chunkHash) ?? null);
	if (JSON.stringify(vectors) !== JSON.stringify(expectedVectors)) violations.push(`step ${step}: vectors ${JSON.stringify(vectors)} != ${JSON.stringify(expectedVectors)}`);
	return violations;
}

/** Drives a real store and the model side by side; each command records violations instead of asserting. */
class ModelRun {
	readonly violations: string[] = [];
	private readonly directory = mkdtempSync(join(process.platform === "linux" && existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "cai2382-search-store-model-")); // Tmpfs avoids shared-disk sync contention while retaining file-backed reopen checks.
	private readonly path = join(this.directory, "search.db");
	private writer = openSearchStoreWriter(this.path, identity());
	private reader = openSearchStoreReader(this.path, identity());
	private build: {store: GenerationBuild; model: ModelGeneration} | null = null;
	private published: PublishedModel | null = null;
	// Vectors the store still holds, including an abandoned build's, until a publish deletes the unreferenced ones.
	private readonly cached = new Map<string, readonly number[]>();

	run(command: Command, step: number): void {
		switch (command.kind) {
			case "begin":
				this.build = {store: this.writer.beginBuild(command.corpusState), model: {corpusState: command.corpusState, documents: new Map()}};
				break;
			case "add":
				this.add(command.documents, step);
				break;
			case "vector":
				this.putVector(command.pick, command.components);
				break;
			case "publish":
				this.publish(step);
				break;
			case "crash":
				this.writer.close();
				this.writer = openSearchStoreWriter(this.path, identity());
				this.build = null;
				break;
			case "reopen-reader":
				this.reader.close();
				this.reader = openSearchStoreReader(this.path, identity());
				break;
		}
		this.violations.push(...observationViolations(this.reader, this.published, step));
	}

	close(): void {
		this.writer.close();
		this.reader.close();
		rmSync(this.directory, {recursive: true, force: true});
	}

	private add(documents: readonly {path: string; texts: string[]}[], step: number): void {
		if (this.build === null) return;
		const {store, model} = this.build;
		const paths = documents.map((document) => document.path);
		const refused = paths.some((documentPath, index) => model.documents.has(documentPath) || paths.indexOf(documentPath) !== index);
		try {
			store.addDocuments(documents.map((document) => doc(document.path, document.texts)));
			if (refused) this.violations.push(`step ${step}: a duplicate path was accepted`);
			for (const document of documents) model.documents.set(document.path, modelChunks(document.path, document.texts));
		} catch (error) {
			if (!refused || (error as SearchStoreError).code !== "INVALID_DOCUMENT") this.violations.push(`step ${step}: add threw ${String(error)}`);
		}
	}

	private putVector(pick: number, components: [number, number]): void {
		if (this.build === null) return;
		const hashes = [...new Set(sortedChunks(this.build.model).map((chunk) => chunk.chunkHash))];
		const chunkHash = hashes[pick % Math.max(1, hashes.length)];
		if (chunkHash === undefined) return;
		this.build.store.putVectors([{chunkHash, vector: Float32Array.from(components)}]);
		if (!this.cached.has(chunkHash)) this.cached.set(chunkHash, components);
	}

	private publish(step: number): void {
		if (this.build === null) return;
		const {store, model} = this.build;
		store.publish();
		this.build = null;
		const hashes = new Set(sortedChunks(model).map((chunk) => chunk.chunkHash));
		for (const chunkHash of [...this.cached.keys()]) if (!hashes.has(chunkHash)) this.cached.delete(chunkHash);
		this.published = {...model, vectors: new Map(this.cached)};
		const keywordRows = rawCount(this.path, "keyword_rows");
		const storedVectors = rawCount(this.path, "vectors");
		if (keywordRows !== hashes.size || storedVectors !== this.cached.size) {
			this.violations.push(`step ${step}: after publish ${keywordRows} rows and ${storedVectors} vectors, expected ${hashes.size} and ${this.cached.size}`);
		}
	}
}

function runCommands(commands: readonly Command[]): string[] {
	const run = new ModelRun();
	try {
		commands.forEach((command, step) => run.run(command, step));
	} finally {
		run.close();
	}
	return run.violations;
}

describe("search generation store against an in-memory model", () => {
	it("always reads the model's last published generation, through builds, publishes, crashes and reopens", () => {
		fc.assert(
			fc.property(fc.array(commandArb, {maxLength: 40, size: "max"}), (commands) => {
				expect(runCommands(commands)).toEqual([]);
			}),
			{numRuns: 200},
		);
	});
});
