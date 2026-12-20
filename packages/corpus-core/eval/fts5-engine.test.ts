import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {chunkForSearch} from "../src/search-chunks.ts";
import {keywordTableNames} from "../src/search-keyword.ts";
import {openSearchStoreReader, type SearchDocumentInput} from "../src/search-store.ts";

import {EvalError} from "./errors.ts";
import {approximateSubwordCounter, buildFts5Generation, FTS5_IDENTITY, FTS5_TARGET_TOKENS, readBack} from "./fts5-engine.ts";

function documentFrom(path: string, content: string): SearchDocumentInput {
	const chunked = chunkForSearch({path, content, tokenizer: approximateSubwordCounter, targetTokens: FTS5_TARGET_TOKENS});
	return {path, title: chunked.status === "chunked" ? chunked.title : null, fields: {kind: null, tags: [], topics: [], status: null}, chunks: chunked.chunks};
}

const DOCUMENTS = [documentFrom("a/one.md", "# One\n\nfirst body\n\n## Two\n\nsecond body"), documentFrom("a/empty.md", ""), documentFrom("b/three.md", "# Three\n\nthird body")];

let directory: string;
let storePath: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "fts5-engine-"));
	storePath = join(directory, "search.db");
});

afterEach(() => {
	rmSync(directory, {recursive: true, force: true});
});

function readBackError(documents: readonly SearchDocumentInput[]): unknown {
	const reader = openSearchStoreReader(storePath, FTS5_IDENTITY);
	try {
		readBack(reader, documents);
	} catch (error) {
		return error;
	} finally {
		reader.close();
	}
	return null;
}

describe("reading a built generation back", () => {
	it("returns the counts it built when they agree", () => {
		const {generationId} = buildFts5Generation(storePath, DOCUMENTS, "state-1", "best-chunk");
		const reader = openSearchStoreReader(storePath, FTS5_IDENTITY);
		try {
			expect(readBack(reader, DOCUMENTS)).toEqual({generationId, documents: 3, chunks: 3, distinctChunks: 3, textRows: 3, exactRows: 3, emptyDocuments: 1});
		} finally {
			reader.close();
		}
	});

	it("refuses by name when the store holds a different document or chunk count", () => {
		buildFts5Generation(storePath, DOCUMENTS, "state-1", "best-chunk");
		const error = readBackError([...DOCUMENTS, documentFrom("c/missing.md", "# Missing\n\nnever built")]);
		expect(error).toBeInstanceOf(EvalError);
		expect((error as EvalError).code).toBe("INDEX_READBACK_MISMATCH");
	});

	it("refuses by name when a keyword table lost a row", () => {
		const {generationId} = buildFts5Generation(storePath, DOCUMENTS, "state-1", "best-chunk");
		const raw = new DatabaseSync(storePath);
		raw.exec(`DELETE FROM ${keywordTableNames(generationId).exact} WHERE rowid = (SELECT min(rowid) FROM ${keywordTableNames(generationId).exact})`);
		raw.close();
		const error = readBackError(DOCUMENTS);
		expect(error).toBeInstanceOf(EvalError);
		expect((error as EvalError).code).toBe("INDEX_READBACK_MISMATCH");
	});
});
