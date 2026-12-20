/*
 * The FTS5 keyword index and keyword retriever (CAI-2381, openspec aidb-hybrid-search D6).
 *
 * Each generation in the search store gets its own two FTS5 tables, named after its generation id:
 * `fts_text_g<id>` (Porter stemming over title, meta, headings and body) and `fts_exact_g<id>` (no
 * stemming, with `-`, `_`, `.` and `/` kept inside tokens, holding the path and identifiers verbatim).
 * The rowid of both is the chunk id. Per-generation tables, rather than one table with a generation
 * column, keep `bm25()` statistics (document count, average length, term frequencies) to the
 * generation being read: rows of a build in progress would otherwise shift every published score.
 *
 * Query text never reaches `MATCH` raw. `buildMatchExpressions` quotes every term, OR-joins them for
 * `fts_text` and sends identifier-shaped terms to `fts_exact` as phrases. The retriever ranks
 * documents in each table by their best chunk's `bm25()` and fuses the two lists by reciprocal rank.
 *
 * This file imports nothing at runtime beyond what the caller passes in, so `eval/fts5-controls.mts`
 * can run it under plain `node` with no workspace build.
 */
import type {DatabaseSync} from "node:sqlite";

/** Bump with any change to the tables' columns, tokenizers or what each column holds. */
export const KEYWORD_INDEX_VERSION = "fts5-keyword/1";


/** The `fts_text` column weights for `bm25()`; D6's starting point, tuned on the dev split. */
export interface KeywordColumnWeights {
	title: number;
	meta: number;
	headings: number;
	body: number;
}

export interface KeywordSearchSettings {
	weights: KeywordColumnWeights;
	/** k in weight / (k + rank) for the fusion of the two tables' document lists. */
	rrfK: number;
	/** The `fts_exact` list's weight in that fusion (the `fts_text` list's is 1); 1 is plain RRF. A dev choice (design D1, leg weights). */
	exactWeight: number;
	/** Documents taken from each table before fusion. */
	depth: number;
}

export const DEFAULT_KEYWORD_SETTINGS: KeywordSearchSettings = {
	weights: {title: 3, meta: 2, headings: 1.5, body: 1},
	rrfK: 60,
	exactWeight: 1,
	depth: 100,
};

/** The four frontmatter fields D6 indexes; every other field (provenance, staging controls) is left out. */
export interface KeywordDocumentFields {
	kind: string | null;
	tags: readonly string[];
	topics: readonly string[];
	status: string | null;
}

export interface KeywordChunkInput {
	chunkId: number;
	path: string;
	title: string | null;
	headingChain: readonly string[];
	/** The rendered chunk text: the context header (path, title, heading chain), a blank line, then the section text. */
	rendered: string;
	fields: KeywordDocumentFields;
}

export interface MatchExpressions {
	/** OR-joined quoted terms for `fts_text`; null when the query has no word characters. */
	text: string | null;
	/** OR-joined quoted phrases for `fts_exact`; null when no term is identifier-shaped. */
	exact: string | null;
}

export interface KeywordHit {
	path: string;
	/** Reciprocal-rank fusion score; higher is better. */
	score: number;
	/** 1-based rank in each table's document list, null when that table did not return the document. */
	textRank: number | null;
	exactRank: number | null;
}

const KEYWORD_TABLE_PATTERN = /^fts_(?:text|exact)_g(\d+)$/;
const TRAILING_SENTENCE_PUNCTUATION = /[?!,;:.]+$/u;
const WORD_RUN = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;
const IDENTIFIER_CANDIDATE = /[\p{L}\p{N}\p{M}_\-./]+/gu;

export function keywordTableNames(generationId: number): {text: string; exact: string} {
	if (!Number.isSafeInteger(generationId) || generationId <= 0) throw new RangeError(`generation id must be a positive integer, got ${generationId}`);
	return {text: `fts_text_g${generationId}`, exact: `fts_exact_g${generationId}`};
}

/** Create one generation's two tables; run inside the transaction that creates the generation. */
export function createKeywordTables(db: DatabaseSync, generationId: number): void {
	const names = keywordTableNames(generationId);
	db.exec(`CREATE VIRTUAL TABLE ${names.text} USING fts5(path UNINDEXED, title, meta, headings, body, tokenize = 'porter unicode61')`);
	db.exec(`CREATE VIRTUAL TABLE ${names.exact} USING fts5(path UNINDEXED, exact, tokenize = "unicode61 tokenchars '-_./'")`);
}

/** Generation ids that have keyword tables in this database, whether or not a generation row still names them. */
export function keywordTableGenerations(db: DatabaseSync): number[] {
	const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fts\\_%' ESCAPE '\\'").all() as {name: string}[];
	const ids = new Set<number>();
	for (const {name} of rows) {
		const match = KEYWORD_TABLE_PATTERN.exec(name);
		if (match !== null) ids.add(Number(match[1]));
	}
	return [...ids].sort((left, right) => left - right);
}

/** Drop the keyword tables of every generation except `keep`; returns how many generations' tables went. */
export function dropKeywordTablesExcept(db: DatabaseSync, keep: number | null): number {
	let dropped = 0;
	for (const generationId of keywordTableGenerations(db)) {
		if (generationId === keep) continue;
		const names = keywordTableNames(generationId);
		db.exec(`DROP TABLE IF EXISTS ${names.text}`);
		db.exec(`DROP TABLE IF EXISTS ${names.exact}`);
		dropped++;
	}
	return dropped;
}

export function hasKeywordTables(db: DatabaseSync, generationId: number): boolean {
	const names = keywordTableNames(generationId);
	const found = db.prepare("SELECT count(*) AS total FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)").get(names.text, names.exact) as {total: number};
	return found.total === 2;
}

/**
 * Index chunks into one generation's tables. A chunk id already present is skipped, because
 * identical sections of one document share a chunk id and are indexed once.
 */
export function indexKeywordChunks(db: DatabaseSync, generationId: number, chunks: readonly KeywordChunkInput[]): number {
	const names = keywordTableNames(generationId);
	const present = db.prepare(`SELECT 1 FROM ${names.text} WHERE rowid = ?`);
	const insertText = db.prepare(`INSERT INTO ${names.text} (rowid, path, title, meta, headings, body) VALUES (?, ?, ?, ?, ?, ?)`);
	const insertExact = db.prepare(`INSERT INTO ${names.exact} (rowid, path, exact) VALUES (?, ?, ?)`);
	let indexed = 0;
	for (const chunk of chunks) {
		if (present.get(chunk.chunkId) !== undefined) continue;
		const columns = keywordColumns(chunk);
		insertText.run(chunk.chunkId, chunk.path, columns.title, columns.meta, columns.headings, columns.body);
		insertExact.run(chunk.chunkId, chunk.path, columns.exact);
		indexed++;
	}
	return indexed;
}

/** Rows in each of one generation's tables, for read-back checks and reports. */
export function keywordTableCounts(db: DatabaseSync, generationId: number): {text: number; exact: number} {
	const names = keywordTableNames(generationId);
	const count = (table: string) => (db.prepare(`SELECT count(*) AS total FROM ${table}`).get() as {total: number}).total;
	return {text: count(names.text), exact: count(names.exact)};
}

/** What each column of the two tables holds for one chunk (D6). */
export function keywordColumns(chunk: Omit<KeywordChunkInput, "chunkId">): {title: string; meta: string; headings: string; body: string; exact: string} {
	const {fields} = chunk;
	const meta = [fields.kind ?? "", ...fields.tags, ...fields.topics, fields.status ?? ""].filter((value) => value !== "").join("\n");
	const headings = chunk.headingChain.join("\n");
	const expansions = camelCaseExpansions(chunk.rendered);
	const body = expansions.length === 0 ? chunk.rendered : `${chunk.rendered}\n\n${expansions.join("\n")}`;
	const sources = [chunk.title ?? "", meta, headings, chunk.rendered];
	const identifiers = sources.flatMap(identifiersIn);
	const exact = [...new Set([chunk.path, basename(chunk.path), ...identifiers])].join(" ");
	return {title: chunk.title ?? "", meta, headings, body, exact};
}

/**
 * D6's definition: after trailing sentence punctuation is stripped, a term is identifier-shaped when
 * it has `-`, `_`, `.` or `/` between word characters, mixes letters and digits, or has an inner
 * capital (a lowercase letter followed by an uppercase one, as in camelCase or PascalCase).
 */
export function isIdentifierShaped(term: string): boolean {
	const stripped = stripSentencePunctuation(term);
	if (/[\p{L}\p{N}][-_./][\p{L}\p{N}]/u.test(stripped)) return true;
	if (/\p{L}/u.test(stripped) && /\p{N}/u.test(stripped)) return true;
	return /\p{Ll}\p{Lu}/u.test(stripped);
}

/**
 * Build both MATCH expressions from user text. Terms are split on whitespace and control characters
 * (FTS5's query parser ends a string at a NUL). Every word run of every
 * term goes to `fts_text` quoted and OR-joined, so a document lacking some words still matches; each
 * identifier-shaped term goes to `fts_exact` whole, as one quoted phrase.
 */
export function buildMatchExpressions(query: string): MatchExpressions {
	const terms = query.split(/[\s\p{Cc}]+/u).filter((term) => term !== "");
	const words = new Set<string>();
	const phrases = new Set<string>();
	for (const term of terms) {
		for (const word of term.match(WORD_RUN) ?? []) words.add(word.toLowerCase());
		if (isIdentifierShaped(term)) phrases.add(stripSentencePunctuation(term));
	}
	return {
		text: words.size === 0 ? null : [...words].map(quoteTerm).join(" OR "),
		exact: phrases.size === 0 ? null : [...phrases].map(quoteTerm).join(" OR "),
	};
}

/** Rank one generation's documents for a query. Run inside a read transaction that has checked the generation is published. */
export function searchKeywordTables(db: DatabaseSync, generationId: number, query: string, settings: KeywordSearchSettings): KeywordHit[] {
	assertSettings(settings);
	const names = keywordTableNames(generationId);
	const expressions = buildMatchExpressions(query);
	const {title, meta, headings, body} = settings.weights;
	// The first weight is for the UNINDEXED path column, which never scores.
	const textList =
		expressions.text === null ? [] : bestChunkDocuments(db, names.text, `bm25(${names.text}, 0, ${title}, ${meta}, ${headings}, ${body})`, expressions.text, settings.depth);
	const exactList = expressions.exact === null ? [] : bestChunkDocuments(db, names.exact, `bm25(${names.exact})`, expressions.exact, settings.depth);
	return fuseDocumentLists(textList, exactList, settings);
}

/** Weighted reciprocal-rank fusion of two ranked path lists; ties go to the better single rank, then the path. */
export function fuseDocumentLists(
	textList: readonly string[],
	exactList: readonly string[],
	fusion: Pick<KeywordSearchSettings, "rrfK" | "exactWeight">,
): KeywordHit[] {
	const hits = new Map<string, KeywordHit>();
	const add = (list: readonly string[], leg: "textRank" | "exactRank", weight: number) => {
		list.forEach((path, index) => {
			const rank = index + 1;
			const hit = hits.get(path) ?? {path, score: 0, textRank: null, exactRank: null};
			hit.score += weight / (fusion.rrfK + rank);
			hit[leg] = rank;
			hits.set(path, hit);
		});
	};
	add(textList, "textRank", 1);
	add(exactList, "exactRank", fusion.exactWeight);
	const bestRank = (hit: KeywordHit) => Math.min(hit.textRank ?? Infinity, hit.exactRank ?? Infinity);
	return [...hits.values()].sort(
		(left, right) => right.score - left.score || bestRank(left) - bestRank(right) || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
	);
}

// bm25() is lower for a better match, so a document's best chunk is its minimum. FTS5 refuses bm25()
// inside an aggregate, so the per-chunk scores are materialized first.
function bestChunkDocuments(db: DatabaseSync, table: string, rankExpression: string, match: string, depth: number): string[] {
	const rows = db
		.prepare(
			`WITH scored AS MATERIALIZED (SELECT path, ${rankExpression} AS score FROM ${table} WHERE ${table} MATCH ?)
			 SELECT path, min(score) AS best FROM scored GROUP BY path ORDER BY best, path LIMIT ?`,
		)
		.all(match, depth) as {path: string; best: number}[];
	return rows.map((row) => row.path);
}

function assertSettings(settings: KeywordSearchSettings): void {
	const weights = Object.entries(settings.weights);
	const invalid = weights.filter(([, weight]) => !Number.isFinite(weight) || weight < 0).map(([name]) => name);
	if (invalid.length > 0) throw new RangeError(`keyword column weights must be finite and non-negative: ${invalid.join(", ")}`);
	if (!Number.isFinite(settings.rrfK) || settings.rrfK < 0) throw new RangeError(`rrfK must be finite and non-negative, got ${settings.rrfK}`);
	if (!Number.isFinite(settings.exactWeight) || settings.exactWeight < 0) {
		throw new RangeError(`exactWeight must be finite and non-negative, got ${settings.exactWeight}`);
	}
	if (!Number.isInteger(settings.depth) || settings.depth <= 0) throw new RangeError(`depth must be a positive integer, got ${settings.depth}`);
}

function quoteTerm(term: string): string {
	return `"${term.replaceAll('"', '""')}"`;
}

function stripSentencePunctuation(term: string): string {
	return term.replace(TRAILING_SENTENCE_PUNCTUATION, "");
}

/** Identifier-shaped runs of word characters and `-_./`, with `-./` trimmed from both ends; `_` stays, as in `_global`. */
function identifiersIn(text: string): string[] {
	const found: string[] = [];
	for (const candidate of text.match(IDENTIFIER_CANDIDATE) ?? []) {
		const trimmed = candidate.replace(/^[-./]+|[-./]+$/gu, "");
		if (trimmed !== "" && isIdentifierShaped(trimmed)) found.push(trimmed);
	}
	return found;
}

/** `parseUserConfig` becomes `parse user config`; also splits an acronym from a following word (`HTTPServer`). */
function camelCaseExpansions(text: string): string[] {
	const expansions = new Set<string>();
	for (const word of text.match(WORD_RUN) ?? []) {
		if (!/\p{Ll}\p{Lu}/u.test(word)) continue;
		const parts = word.split(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u);
		expansions.add(parts.map((part) => part.toLowerCase()).join(" "));
	}
	return [...expansions];
}

function basename(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}
