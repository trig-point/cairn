/*
 * Search generation store (CAI-2382, openspec aidb-hybrid-search D5).
 *
 * One SQLite file in WAL mode, separate from the old `aidb-vec.db`, holds the keyword rows and the
 * vectors that hybrid search reads. A generation is the rows and vectors for one corpus state. The
 * writer builds a generation under a new id, committing as it goes, then publishes it by switching
 * the single pointer row. Readers see only the generation the pointer names. Rows the published
 * generation no longer references are deleted after the switch, never before, so a renamed or
 * deleted document leaves search with the next generation.
 *
 * Keyword rows are content-addressed by (index identity digest, rendered-chunk hash), and vectors
 * by (adapter digest, dimension, rendered-chunk hash) as D5 states: the hash already covers the
 * chunker, tokenizer, target and canonicalizer, so a keyword schema or frontmatter policy change
 * keeps every vector. A generation lists its documents and points at those rows. Per-document
 * frontmatter fields live on the generation's document rows, because they are not part of the
 * rendered text and so not part of the hash.
 *
 * Each generation also owns two FTS5 tables (`search-keyword.ts`), created with the generation,
 * filled as its documents are added and dropped with it, so a reader only queries the tables of the
 * generation the pointer names.
 *
 * One writer per store file. Opening a writer, or beginning a build, discards every generation the
 * pointer does not name (a build abandoned by a crash, or a superseded one); a builder whose
 * generation was discarded refuses its next call by name. Keyword rows and vectors that an
 * abandoned build wrote stay as a cache for the next build and are deleted after the next publish
 * if it does not reference them.
 */
import {createHash} from "node:crypto";
import {existsSync, mkdirSync} from "node:fs";
import {dirname} from "node:path";
import {DatabaseSync} from "node:sqlite";
import type {SearchChunk} from "./search-chunks.ts";
import {
	createKeywordTables,
	DEFAULT_KEYWORD_SETTINGS,
	dropKeywordTablesExcept,
	hasKeywordTables,
	indexKeywordChunks,
	keywordTableCounts,
	searchKeywordTables,
	type KeywordChunkInput,
	type KeywordHit,
	type KeywordSearchSettings,
} from "./search-keyword.ts";

/** Version of this file's tables and of the `KeywordRow` shape; a store written under another version is refused. */
export const SEARCH_STORE_SCHEMA_VERSION = "search-store/1";

// A production wait for a briefly held lock (the WAL index during a checkpoint), not a test duration.
export const BUSY_TIMEOUT_MS = 5_000;
// A first build writes the whole corpus in one transaction; without a cap its WAL file keeps that size for good.
const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

/** The embedding adapter a generation's vectors come from (design D3); `dimension` is the stored length. */
export interface SearchVectorAdapter {
	digest: string;
	dimension: number;
}

/**
 * Everything that changes what the index holds for the same corpus (design D5 "Index identity").
 * `adapter` is null on the keyword tier, which stores no vectors.
 */
export interface SearchIndexIdentity {
	adapter: SearchVectorAdapter | null;
	chunkerVersion: string;
	targetTokens: number;
	tokenizer: string;
	canonicalizerVersion: string;
	frontmatterPolicyVersion: string;
	keywordSchemaVersion: string;
}

/** The frontmatter fields design D6 indexes in `fts_text`'s `meta` column. */
export interface SearchDocumentFields {
	kind: string | null;
	tags: readonly string[];
	topics: readonly string[];
	status: string | null;
}

export interface SearchDocumentInput {
	/** Corpus-relative path, as rendered in the chunks' context header. */
	path: string;
	/** `chunkForSearch`'s `title`; null when the document has none or is empty. */
	title: string | null;
	fields: SearchDocumentFields;
	/** `chunkForSearch`'s chunks in order; empty for an empty document, which still counts as a document. */
	chunks: readonly SearchChunk[];
}

/**
 * One chunk of a published generation: the row contract task 3.1 indexes into FTS5, versioned by
 * `SEARCH_STORE_SCHEMA_VERSION`.
 *
 * - `chunkId`: one id per (identity digest, `chunkHash`) pair, stable while any generation references
 *   it. It is not unique within a generation: identical sections under the same heading chain render
 *   to the same text, so one `chunkId` can appear at several ordinals of a document. Index each
 *   distinct `chunkId` once; a shared hash always maps to one path, because the path is in the
 *   rendered header.
 * - `chunkHash`: `hashRenderedChunk(rendered)`.
 * - `path`, `ordinal`, `title`, `headingChain`, `text`, `rendered`, `tokenCount`, `oversize`,
 *   `sectionRange`, `textRange`: as `chunkForSearch` returned them.
 * - `fields`: the document's D6 `meta` fields, stored per document and generation because they are
 *   not part of the rendered text.
 *
 * The identity that keys these rows is `SearchIndexIdentity`; reading under another identity
 * refuses with `IDENTITY_MISMATCH`.
 */
export interface KeywordRow {
	chunkId: number;
	chunkHash: string;
	path: string;
	ordinal: number;
	title: string | null;
	headingChain: readonly string[];
	text: string;
	rendered: string;
	tokenCount: number;
	oversize: boolean;
	sectionRange: {start: number; end: number};
	textRange: {start: number; end: number};
	fields: SearchDocumentFields;
}

/** A chunk with no vector yet is `missing`, never a zero or empty vector. */
export type VectorEntry =
	| {path: string; ordinal: number; chunkHash: string; state: "cached"; vector: Float32Array}
	| {path: string; ordinal: number; chunkHash: string; state: "missing"};

/** `keyword-only` when the identity has no adapter; otherwise counts over the generation's chunks. */
export type VectorCoverage = {state: "keyword-only"} | {state: "counted"; chunks: number; withVector: number; missing: number};

export interface GenerationInfo {
	generationId: number;
	corpusState: string;
	identityDigest: string;
	documentCount: number;
	chunkCount: number;
	coverage: VectorCoverage;
}

/** `empty` means nothing was ever published, which is not the same as a published generation with no documents. */
export type PublishedState = {state: "empty"} | {state: "published"; generation: GenerationInfo};

/**
 * What the cleanup after a publish deleted. `failed` means the switch committed and the new generation
 * is live, but its unreferenced rows stay until the next publish deletes them.
 */
export type CleanupResult = {state: "done"; generations: number; keywordRows: number; vectors: number} | {state: "failed"; error: string};

export interface PublishResult {
	generationId: number;
	previousGenerationId: number | null;
	deleted: CleanupResult;
}

export interface PutVectorsResult {
	stored: number;
	/** Content-addressed: the first vector stored for a pair is kept, so a published reader never sees it change. */
	alreadyCached: number;
}

export type SearchStoreErrorCode =
	| "STORE_NOT_FOUND"
	| "STORE_SCHEMA_MISMATCH"
	| "INVALID_IDENTITY"
	| "IDENTITY_MISMATCH"
	| "DIMENSION_MISMATCH"
	| "GENERATION_NOT_PUBLISHED"
	| "BUILD_ABANDONED"
	| "BUILD_PUBLISHED"
	| "INVALID_DOCUMENT"
	| "INVALID_VECTOR"
	| "UNKNOWN_CHUNK"
	| "VECTORS_NOT_CONFIGURED"
	| "STORE_INCONSISTENT";

export class SearchStoreError extends Error {
	readonly code: SearchStoreErrorCode;

	constructor(code: SearchStoreErrorCode, message: string) {
		super(`[${code}] ${message}`);
		this.name = "SearchStoreError";
		this.code = code;
	}
}

/** sha256 hex of a chunk's rendered text, the content half of every row key. */
export function hashRenderedChunk(rendered: string): string {
	return createHash("sha256").update(rendered).digest("hex");
}

/** sha256 hex of the identity's fields in a fixed order. */
export function searchIndexIdentityDigest(identity: SearchIndexIdentity): string {
	return createHash("sha256").update(identityJson(identity)).digest("hex");
}

/** Open (creating if needed) the store for building and publishing. Discards abandoned builds. */
export function openSearchStoreWriter(path: string, identity: SearchIndexIdentity): SearchStoreWriter {
	validateIdentity(identity);
	mkdirSync(dirname(path), {recursive: true});
	const db = new DatabaseSync(path);
	try {
		db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		// Checked before the first write (switching to WAL rewrites the header), so a refused file is left as it was.
		const hasTables = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get() !== undefined;
		if (hasTables) assertSchemaVersion(db, path);
		db.exec("PRAGMA journal_mode = WAL");
		db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
		db.exec("PRAGMA foreign_keys = ON");
		inTransaction(db, "BEGIN IMMEDIATE", () => {
			db.exec(SCHEMA);
			db.prepare("INSERT OR IGNORE INTO store_meta (key, value) VALUES ('schema_version', ?)").run(SEARCH_STORE_SCHEMA_VERSION);
		});
		assertSchemaVersion(db, path);
		inTransaction(db, "BEGIN IMMEDIATE", () => discardUnpublishedGenerations(db));
	} catch (error) {
		db.close();
		throw error;
	}
	return new SearchStoreWriter(db, identity);
}

/** Open an existing store read-only. A missing file refuses rather than reading as empty. */
export function openSearchStoreReader(path: string, identity: SearchIndexIdentity): SearchStoreReader {
	validateIdentity(identity);
	if (!existsSync(path)) throw new SearchStoreError("STORE_NOT_FOUND", `no search store at ${path}`);
	const db = new DatabaseSync(path, {readOnly: true});
	try {
		db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		assertSchemaVersion(db, path);
	} catch (error) {
		db.close();
		throw error;
	}
	return new SearchStoreReader(db, identity);
}

export class SearchStoreReader {
	protected readonly db: DatabaseSync;
	protected readonly identity: SearchIndexIdentity;
	protected readonly identityDigest: string;

	constructor(db: DatabaseSync, identity: SearchIndexIdentity) {
		this.db = db;
		this.identity = identity;
		this.identityDigest = searchIndexIdentityDigest(identity);
	}

	/** The published generation, refused by name when it was built under another identity. */
	published(): PublishedState {
		return inTransaction(this.db, "BEGIN", () => {
			const generationId = pointerGenerationId(this.db);
			if (generationId === null) return {state: "empty"};
			this.assertIdentity(generationId);
			return {state: "published", generation: generationInfo(this.db, generationId, this.identity)};
		});
	}

	/** Every chunk of the published generation, ordered by path then ordinal. */
	keywordRows(generationId: number): KeywordRow[] {
		// One read transaction keeps the pointer check and the rows on one WAL snapshot while a publish's cleanup deletes.
		return inTransaction(this.db, "BEGIN", () => {
			this.assertPublished(generationId);
			const rows = this.db.prepare(KEYWORD_ROWS_SQL).all(generationId) as unknown as KeywordRowRecord[];
			return rows.map(toKeywordRow);
		});
	}

	/** One entry per chunk of the published generation; a stored vector of the wrong dimension refuses the read. */
	/** Documents of the published generation ranked by the FTS5 keyword index (design D6). */
	keywordSearch(generationId: number, query: string, settings: KeywordSearchSettings = DEFAULT_KEYWORD_SETTINGS): KeywordHit[] {
		return inTransaction(this.db, "BEGIN", () => {
			this.assertKeywordIndex(generationId);
			return searchKeywordTables(this.db, generationId, query, settings);
		});
	}

	/** Rows in the published generation's two keyword tables: one per distinct chunk. */
	keywordIndexCounts(generationId: number): {text: number; exact: number} {
		return inTransaction(this.db, "BEGIN", () => {
			this.assertKeywordIndex(generationId);
			return keywordTableCounts(this.db, generationId);
		});
	}

	vectors(generationId: number): VectorEntry[] {
		const adapter = this.identity.adapter;
		if (adapter === null) throw new SearchStoreError("VECTORS_NOT_CONFIGURED", "the configured identity has no vector adapter");
		// One read transaction keeps the pointer check and the vectors on one WAL snapshot while a publish's cleanup deletes.
		return inTransaction(this.db, "BEGIN", () => {
			this.assertPublished(generationId);
			const rows = this.db.prepare(VECTOR_ROWS_SQL).all(generationId) as unknown as VectorRecord[];
			return rows.map((row) => toVectorEntry(row, adapter.dimension));
		});
	}

	close(): void {
		this.db.close();
	}

	protected assertPublished(generationId: number): void {
		const current = pointerGenerationId(this.db);
		if (current !== generationId) {
			throw new SearchStoreError(
				"GENERATION_NOT_PUBLISHED",
				`generation ${generationId} is not the published generation (published: ${current ?? "none"})`,
			);
		}
		this.assertIdentity(generationId);
	}

	private assertKeywordIndex(generationId: number): void {
		this.assertPublished(generationId);
		if (!hasKeywordTables(this.db, generationId)) {
			throw new SearchStoreError("STORE_INCONSISTENT", `published generation ${generationId} has no keyword tables`);
		}
	}

	private assertIdentity(generationId: number): void {
		const row = this.db.prepare("SELECT identity_digest, identity_json FROM generations WHERE generation_id = ?").get(generationId) as
			| {identity_digest: string; identity_json: string}
			| undefined;
		if (row === undefined) throw new SearchStoreError("STORE_INCONSISTENT", `the pointer names generation ${generationId}, which does not exist`);
		if (row.identity_digest === this.identityDigest) return;
		const stored = JSON.parse(row.identity_json) as Record<string, unknown>;
		const configured = identityFields(this.identity);
		const differing = Object.keys(configured).filter((key) => stored[key] !== configured[key]);
		throw new SearchStoreError(
			"IDENTITY_MISMATCH",
			`generation ${generationId} was built under identity ${row.identity_digest}, configured is ${this.identityDigest} (differs in: ${differing.join(", ") || "digest only"})`,
		);
	}
}

export class SearchStoreWriter extends SearchStoreReader {
	/** Start a generation for `corpusState`, discarding any unpublished one (including this writer's own). */
	beginBuild(corpusState: string): GenerationBuild {
		if (corpusState.trim() === "") throw new SearchStoreError("INVALID_DOCUMENT", "corpus state must be non-empty");
		const generationId = inTransaction(this.db, "BEGIN IMMEDIATE", () => {
			discardUnpublishedGenerations(this.db);
			const row = this.db
				.prepare(
					"INSERT INTO generations (corpus_state, identity_digest, identity_json, adapter_digest, adapter_dimension) VALUES (?, ?, ?, ?, ?) RETURNING generation_id",
				)
				.get(corpusState, this.identityDigest, identityJson(this.identity), this.identity.adapter?.digest ?? null, this.identity.adapter?.dimension ?? null) as {
				generation_id: number;
			};
			createKeywordTables(this.db, row.generation_id);
			return row.generation_id;
		});
		return new GenerationBuild(this.db, this.identity, this.identityDigest, generationId);
	}
}

export class GenerationBuild {
	readonly generationId: number;
	private readonly db: DatabaseSync;
	private readonly identity: SearchIndexIdentity;
	private readonly identityDigest: string;

	constructor(db: DatabaseSync, identity: SearchIndexIdentity, identityDigest: string, generationId: number) {
		this.db = db;
		this.identity = identity;
		this.identityDigest = identityDigest;
		this.generationId = generationId;
	}

	/** Add documents and their chunks in one transaction; a path already in this build refuses the whole batch. */
	addDocuments(documents: readonly SearchDocumentInput[]): void {
		for (const document of documents) validateDocument(document);
		inTransaction(this.db, "BEGIN IMMEDIATE", () => {
			this.assertBuilding();
			const documentExists = this.db.prepare("SELECT 1 FROM generation_documents WHERE generation_id = ? AND path = ?");
			const insertDocument = this.db.prepare(
				"INSERT INTO generation_documents (generation_id, path, title, kind, tags, topics, status, chunk_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			);
			const insertRow = this.db.prepare(
				"INSERT INTO keyword_rows (identity_digest, chunk_hash, heading_chain, text_offset, rendered, token_count, oversize) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (identity_digest, chunk_hash) DO NOTHING",
			);
			const rowId = this.db.prepare("SELECT chunk_id FROM keyword_rows WHERE identity_digest = ? AND chunk_hash = ?");
			const insertMember = this.db.prepare(
				"INSERT INTO generation_chunks (generation_id, path, ordinal, chunk_id, section_start, section_end, text_start, text_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			);
			const keywordChunks: KeywordChunkInput[] = [];
			for (const document of documents) {
				if (documentExists.get(this.generationId, document.path) !== undefined) {
					throw new SearchStoreError("INVALID_DOCUMENT", `${document.path} is already in generation ${this.generationId}`);
				}
				const {fields} = document;
				insertDocument.run(
					this.generationId,
					document.path,
					document.title,
					fields.kind,
					JSON.stringify(fields.tags),
					JSON.stringify(fields.topics),
					fields.status,
					document.chunks.length,
				);
				for (const chunk of document.chunks) {
					const chunkHash = hashRenderedChunk(chunk.rendered);
					insertRow.run(this.identityDigest, chunkHash, JSON.stringify(chunk.headingChain), chunk.rendered.length - chunk.text.length, chunk.rendered, chunk.tokenCount, chunk.oversize ? 1 : 0);
					const {chunk_id: chunkId} = rowId.get(this.identityDigest, chunkHash) as {chunk_id: number};
					insertMember.run(
						this.generationId,
						document.path,
						chunk.ordinal,
						chunkId,
						chunk.sectionRange.start,
						chunk.sectionRange.end,
						chunk.textRange.start,
						chunk.textRange.end,
					);
					keywordChunks.push({chunkId, path: document.path, title: document.title, headingChain: chunk.headingChain, rendered: chunk.rendered, fields});
				}
			}
			indexKeywordChunks(this.db, this.generationId, keywordChunks);
		});
	}

	/** Store vectors for chunks of this build, keyed by rendered-chunk hash; each must match the adapter's dimension. */
	putVectors(entries: readonly {chunkHash: string; vector: Float32Array}[]): PutVectorsResult {
		const adapter = this.identity.adapter;
		if (adapter === null) throw new SearchStoreError("VECTORS_NOT_CONFIGURED", "the configured identity has no vector adapter");
		for (const entry of entries) validateVector(entry.chunkHash, entry.vector, adapter.dimension);
		return inTransaction(this.db, "BEGIN IMMEDIATE", () => {
			this.assertBuilding();
			const inBuild = this.db.prepare(
				"SELECT 1 FROM generation_chunks members JOIN keyword_rows rows ON rows.chunk_id = members.chunk_id WHERE members.generation_id = ? AND rows.identity_digest = ? AND rows.chunk_hash = ? LIMIT 1",
			);
			const insert = this.db.prepare(
				"INSERT INTO vectors (adapter_digest, dimension, chunk_hash, vector) VALUES (?, ?, ?, ?) ON CONFLICT (adapter_digest, dimension, chunk_hash) DO NOTHING",
			);
			let stored = 0;
			for (const {chunkHash, vector} of entries) {
				if (inBuild.get(this.generationId, this.identityDigest, chunkHash) === undefined) {
					throw new SearchStoreError("UNKNOWN_CHUNK", `chunk ${chunkHash} is not in generation ${this.generationId}`);
				}
				stored += Number(insert.run(adapter.digest, adapter.dimension, chunkHash, vectorBytes(vector)).changes);
			}
			return {stored, alreadyCached: entries.length - stored};
		});
	}

	/** Rendered-chunk hashes in this build with no stored vector, for the indexer to fetch or embed. */
	missingVectors(): string[] {
		if (this.identity.adapter === null) throw new SearchStoreError("VECTORS_NOT_CONFIGURED", "the configured identity has no vector adapter");
		return inTransaction(this.db, "BEGIN", () => {
			this.assertBuilding();
			const rows = this.db
				.prepare(
					`SELECT DISTINCT rows.chunk_hash FROM generation_chunks members JOIN keyword_rows rows ON rows.chunk_id = members.chunk_id
					 WHERE members.generation_id = ? AND NOT EXISTS (${VECTOR_EXISTS_SQL}) ORDER BY rows.chunk_hash`,
				)
				.all(this.generationId) as {chunk_hash: string}[];
			return rows.map((row) => row.chunk_hash);
		});
	}

	/**
	 * Switch the pointer to this generation, then delete what no longer has a reference. The vector
	 * set is fixed at the switch, so a vector stored later shows only with a later publish.
	 */
	publish(): PublishResult {
		const previousGenerationId = inTransaction(this.db, "BEGIN IMMEDIATE", () => {
			this.assertBuilding();
			const previous = pointerGenerationId(this.db);
			this.db
				.prepare(`UPDATE generation_chunks AS members SET vector_included = EXISTS (${VECTOR_EXISTS_SQL}) WHERE members.generation_id = ?`)
				.run(this.generationId);
			this.db
				.prepare("INSERT INTO published_pointer (singleton, generation_id) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET generation_id = excluded.generation_id")
				.run(this.generationId);
			return previous;
		});
		let deleted: CleanupResult;
		try {
			deleted = {state: "done", ...inTransaction(this.db, "BEGIN IMMEDIATE", () => deleteUnreferenced(this.db))};
		} catch (error) {
			// The pointer has already moved, so throwing would report a live generation as a failed publish.
			deleted = {state: "failed", error: error instanceof Error ? error.message : String(error)};
		}
		return {generationId: this.generationId, previousGenerationId, deleted};
	}

	private assertBuilding(): void {
		if (pointerGenerationId(this.db) === this.generationId) {
			throw new SearchStoreError("BUILD_PUBLISHED", `generation ${this.generationId} is already published`);
		}
		if (this.db.prepare("SELECT 1 FROM generations WHERE generation_id = ?").get(this.generationId) === undefined) {
			throw new SearchStoreError("BUILD_ABANDONED", `generation ${this.generationId} was discarded by a later build or writer`);
		}
	}
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS generations (
	generation_id INTEGER PRIMARY KEY AUTOINCREMENT,
	corpus_state TEXT NOT NULL,
	identity_digest TEXT NOT NULL,
	identity_json TEXT NOT NULL,
	adapter_digest TEXT,
	adapter_dimension INTEGER
);
CREATE TABLE IF NOT EXISTS published_pointer (
	singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
	generation_id INTEGER NOT NULL REFERENCES generations (generation_id)
);
CREATE TABLE IF NOT EXISTS keyword_rows (
	chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
	identity_digest TEXT NOT NULL,
	chunk_hash TEXT NOT NULL,
	heading_chain TEXT NOT NULL,
	text_offset INTEGER NOT NULL,
	rendered TEXT NOT NULL,
	token_count INTEGER NOT NULL,
	oversize INTEGER NOT NULL,
	UNIQUE (identity_digest, chunk_hash)
);
CREATE TABLE IF NOT EXISTS generation_documents (
	generation_id INTEGER NOT NULL REFERENCES generations (generation_id),
	path TEXT NOT NULL,
	title TEXT,
	kind TEXT,
	tags TEXT NOT NULL,
	topics TEXT NOT NULL,
	status TEXT,
	chunk_count INTEGER NOT NULL,
	PRIMARY KEY (generation_id, path)
);
CREATE TABLE IF NOT EXISTS generation_chunks (
	generation_id INTEGER NOT NULL,
	path TEXT NOT NULL,
	ordinal INTEGER NOT NULL,
	chunk_id INTEGER NOT NULL REFERENCES keyword_rows (chunk_id),
	section_start INTEGER NOT NULL,
	section_end INTEGER NOT NULL,
	text_start INTEGER NOT NULL,
	text_end INTEGER NOT NULL,
	vector_included INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (generation_id, path, ordinal),
	FOREIGN KEY (generation_id, path) REFERENCES generation_documents (generation_id, path)
);
CREATE INDEX IF NOT EXISTS generation_chunks_by_chunk ON generation_chunks (chunk_id);
-- Vector cleanup looks keyword rows up by hash alone; the unique key leads with identity_digest.
CREATE INDEX IF NOT EXISTS keyword_rows_by_hash ON keyword_rows (chunk_hash);
CREATE TABLE IF NOT EXISTS vectors (
	adapter_digest TEXT NOT NULL,
	dimension INTEGER NOT NULL,
	chunk_hash TEXT NOT NULL,
	vector BLOB NOT NULL,
	PRIMARY KEY (adapter_digest, dimension, chunk_hash)
);
`;

// Correlated on `members`, the enclosing statement's generation_chunks alias; a keyword-tier generation has no adapter, so nothing matches.
const VECTOR_EXISTS_SQL = `SELECT 1 FROM keyword_rows owner
	JOIN generations owner_generation ON owner_generation.generation_id = members.generation_id
	JOIN vectors stored ON stored.adapter_digest = owner_generation.adapter_digest
		AND stored.dimension = owner_generation.adapter_dimension AND stored.chunk_hash = owner.chunk_hash
	WHERE owner.chunk_id = members.chunk_id`;

/** Exported so a test can read this statement's query plan. */
export const UNREFERENCED_VECTORS_DELETE_SQL = `DELETE FROM vectors WHERE NOT EXISTS (SELECT 1 FROM generation_chunks members
	JOIN keyword_rows rows ON rows.chunk_id = members.chunk_id
	JOIN generations generation ON generation.generation_id = members.generation_id
	WHERE rows.chunk_hash = vectors.chunk_hash AND generation.adapter_digest = vectors.adapter_digest
		AND generation.adapter_dimension = vectors.dimension)`;

const KEYWORD_ROWS_SQL = `SELECT members.path, members.ordinal, rows.chunk_id, rows.chunk_hash, rows.heading_chain, rows.text_offset,
	rows.rendered, rows.token_count, rows.oversize, members.section_start, members.section_end, members.text_start, members.text_end,
	documents.title, documents.kind, documents.tags, documents.topics, documents.status
	FROM generation_chunks members
	JOIN keyword_rows rows ON rows.chunk_id = members.chunk_id
	JOIN generation_documents documents ON documents.generation_id = members.generation_id AND documents.path = members.path
	WHERE members.generation_id = ? ORDER BY members.path, members.ordinal`;

const VECTOR_ROWS_SQL = `SELECT members.path, members.ordinal, rows.chunk_hash, members.vector_included, stored.dimension, stored.vector
	FROM generation_chunks members
	JOIN keyword_rows rows ON rows.chunk_id = members.chunk_id
	JOIN generations generation ON generation.generation_id = members.generation_id
	LEFT JOIN vectors stored ON members.vector_included = 1 AND stored.adapter_digest = generation.adapter_digest
		AND stored.dimension = generation.adapter_dimension AND stored.chunk_hash = rows.chunk_hash
	WHERE members.generation_id = ? ORDER BY members.path, members.ordinal`;

interface KeywordRowRecord {
	path: string;
	ordinal: number;
	chunk_id: number;
	chunk_hash: string;
	heading_chain: string;
	text_offset: number;
	rendered: string;
	token_count: number;
	oversize: number;
	section_start: number;
	section_end: number;
	text_start: number;
	text_end: number;
	title: string | null;
	kind: string | null;
	tags: string;
	topics: string;
	status: string | null;
}

interface VectorRecord {
	path: string;
	ordinal: number;
	chunk_hash: string;
	vector_included: number;
	dimension: number | null;
	vector: Uint8Array | null;
}

/** The identity's fields in a fixed order, the adapter flattened so a mismatch names the exact field. */
function identityFields(identity: SearchIndexIdentity): Record<string, string | number | null> {
	return {
		"adapter.digest": identity.adapter?.digest ?? null,
		"adapter.dimension": identity.adapter?.dimension ?? null,
		chunkerVersion: identity.chunkerVersion,
		targetTokens: identity.targetTokens,
		tokenizer: identity.tokenizer,
		canonicalizerVersion: identity.canonicalizerVersion,
		frontmatterPolicyVersion: identity.frontmatterPolicyVersion,
		keywordSchemaVersion: identity.keywordSchemaVersion,
	};
}

function identityJson(identity: SearchIndexIdentity): string {
	return JSON.stringify(identityFields(identity));
}

function validateIdentity(identity: SearchIndexIdentity): void {
	const named: [string, string][] = [
		["chunkerVersion", identity.chunkerVersion],
		["tokenizer", identity.tokenizer],
		["canonicalizerVersion", identity.canonicalizerVersion],
		["frontmatterPolicyVersion", identity.frontmatterPolicyVersion],
		["keywordSchemaVersion", identity.keywordSchemaVersion],
	];
	if (identity.adapter !== null) named.push(["adapter.digest", identity.adapter.digest]);
	const blank = named.filter(([, value]) => value.trim() === "").map(([name]) => name);
	if (blank.length > 0) throw new SearchStoreError("INVALID_IDENTITY", `identity fields must be non-empty: ${blank.join(", ")}`);
	if (!Number.isInteger(identity.targetTokens) || identity.targetTokens <= 0) {
		throw new SearchStoreError("INVALID_IDENTITY", `targetTokens must be a positive integer, got ${identity.targetTokens}`);
	}
	if (identity.adapter !== null && (!Number.isInteger(identity.adapter.dimension) || identity.adapter.dimension <= 0)) {
		throw new SearchStoreError("INVALID_IDENTITY", `adapter.dimension must be a positive integer, got ${identity.adapter.dimension}`);
	}
}

function validateDocument(document: SearchDocumentInput): void {
	if (document.path.trim() === "") throw new SearchStoreError("INVALID_DOCUMENT", "document path must be non-empty");
	document.chunks.forEach((chunk, index) => {
		if (chunk.ordinal !== index) {
			throw new SearchStoreError("INVALID_DOCUMENT", `${document.path} chunk at position ${index} has ordinal ${chunk.ordinal}`);
		}
		// The section text is stored as an offset into the rendered text, which ends with it.
		if (!chunk.rendered.endsWith(chunk.text)) {
			throw new SearchStoreError("INVALID_DOCUMENT", `${document.path} chunk ${chunk.ordinal} rendered text does not end with its text`);
		}
	});
}

function validateVector(chunkHash: string, vector: Float32Array, dimension: number): void {
	if (vector.length !== dimension) {
		throw new SearchStoreError("INVALID_VECTOR", `vector for chunk ${chunkHash} has ${vector.length} dimensions, the adapter stores ${dimension}`);
	}
	if (!vector.every((component) => Number.isFinite(component))) {
		throw new SearchStoreError("INVALID_VECTOR", `vector for chunk ${chunkHash} has a non-finite component`);
	}
}

function inTransaction<Result>(db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", work: () => Result): Result {
	db.exec(begin);
	try {
		const result = work();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		// SQLite rolls some failures back on its own; a second ROLLBACK would replace the real error.
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}

function assertSchemaVersion(db: DatabaseSync, path: string): void {
	const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_meta'").get() !== undefined;
	if (!hasMeta) throw new SearchStoreError("STORE_SCHEMA_MISMATCH", `${path} is not a search store (no store_meta table)`);
	const row = db.prepare("SELECT value FROM store_meta WHERE key = 'schema_version'").get() as {value: string} | undefined;
	if (row?.value !== SEARCH_STORE_SCHEMA_VERSION) {
		throw new SearchStoreError(
			"STORE_SCHEMA_MISMATCH",
			`${path} has schema ${row?.value ?? "none"}, this build reads ${SEARCH_STORE_SCHEMA_VERSION}`,
		);
	}
}

function pointerGenerationId(db: DatabaseSync): number | null {
	const row = db.prepare("SELECT generation_id FROM published_pointer WHERE singleton = 1").get() as {generation_id: number} | undefined;
	return row?.generation_id ?? null;
}

/**
 * Drop every generation the pointer does not name, with its document and chunk lists and its keyword
 * tables; keyword rows and vectors stay.
 */
function discardUnpublishedGenerations(db: DatabaseSync): number {
	const published = pointerGenerationId(db);
	dropKeywordTablesExcept(db, published);
	const keep = published ?? -1;
	db.prepare("DELETE FROM generation_chunks WHERE generation_id <> ?").run(keep);
	db.prepare("DELETE FROM generation_documents WHERE generation_id <> ?").run(keep);
	return Number(db.prepare("DELETE FROM generations WHERE generation_id <> ?").run(keep).changes);
}

/** Runs only after the pointer has switched: every row left unreferenced is unreachable by any reader. */
function deleteUnreferenced(db: DatabaseSync): {generations: number; keywordRows: number; vectors: number} {
	const generations = discardUnpublishedGenerations(db);
	const keywordRows = Number(db.prepare("DELETE FROM keyword_rows WHERE chunk_id NOT IN (SELECT chunk_id FROM generation_chunks)").run().changes);
	const vectors = Number(db.prepare(UNREFERENCED_VECTORS_DELETE_SQL).run().changes);
	return {generations, keywordRows, vectors};
}

function generationInfo(db: DatabaseSync, generationId: number, identity: SearchIndexIdentity): GenerationInfo {
	const generation = db.prepare("SELECT corpus_state, identity_digest FROM generations WHERE generation_id = ?").get(generationId) as {
		corpus_state: string;
		identity_digest: string;
	};
	const documents = db.prepare("SELECT count(*) AS total FROM generation_documents WHERE generation_id = ?").get(generationId) as {total: number};
	const chunks = db
		.prepare("SELECT count(*) AS total, coalesce(sum(vector_included), 0) AS with_vector FROM generation_chunks WHERE generation_id = ?")
		.get(generationId) as {total: number; with_vector: number};
	const coverage: VectorCoverage =
		identity.adapter === null
			? {state: "keyword-only"}
			: {state: "counted", chunks: chunks.total, withVector: chunks.with_vector, missing: chunks.total - chunks.with_vector};
	return {
		generationId,
		corpusState: generation.corpus_state,
		identityDigest: generation.identity_digest,
		documentCount: documents.total,
		chunkCount: chunks.total,
		coverage,
	};
}

function toKeywordRow(row: KeywordRowRecord): KeywordRow {
	return {
		chunkId: row.chunk_id,
		chunkHash: row.chunk_hash,
		path: row.path,
		ordinal: row.ordinal,
		title: row.title,
		headingChain: JSON.parse(row.heading_chain) as string[],
		text: row.rendered.slice(row.text_offset),
		rendered: row.rendered,
		tokenCount: row.token_count,
		oversize: row.oversize === 1,
		sectionRange: {start: row.section_start, end: row.section_end},
		textRange: {start: row.text_start, end: row.text_end},
		fields: {
			kind: row.kind,
			tags: JSON.parse(row.tags) as string[],
			topics: JSON.parse(row.topics) as string[],
			status: row.status,
		},
	};
}

function toVectorEntry(row: VectorRecord, dimension: number): VectorEntry {
	const key = {path: row.path, ordinal: row.ordinal, chunkHash: row.chunk_hash};
	if (row.vector_included !== 1) return {...key, state: "missing"};
	if (row.vector === null || row.dimension === null) {
		throw new SearchStoreError("STORE_INCONSISTENT", `${row.path} chunk ${row.ordinal} was published with a vector that is no longer stored`);
	}
	if (row.dimension !== dimension || row.vector.byteLength !== dimension * Float32Array.BYTES_PER_ELEMENT) {
		throw new SearchStoreError(
			"DIMENSION_MISMATCH",
			`${row.path} chunk ${row.ordinal} (${row.chunk_hash}) has a stored vector of ${row.vector.byteLength} bytes under dimension ${row.dimension}, the identity expects ${dimension} dimensions`,
		);
	}
	return {...key, state: "cached", vector: bytesToVector(row.vector)};
}

/** node:sqlite may hand back a BLOB whose buffer is not 4-byte aligned, so copy rather than alias. */
function bytesToVector(bytes: Uint8Array): Float32Array {
	const vector = new Float32Array(bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
	new Uint8Array(vector.buffer).set(bytes);
	return vector;
}

function vectorBytes(vector: Float32Array): Uint8Array {
	return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}
