/*
 * @cairn/mcp: content-addressed vector cache (CAI-118b).
 *
 * A dedicated MCP-owned SQLite file (NOT the app DB: that stays read-only) that
 * persists chunk embeddings across stdio sessions so only new/changed chunks are
 * re-embedded. Keyed by CONTENT HASH, not (path, mtime): a chunk's vector is a
 * pure function of its text, so a moved/renamed doc or a touched-but-unchanged
 * file reuses its vectors, and mtime, which lies on a git checkout, never
 * forces a needless re-embed. (The xxHash3 idea from chunkhound; sha256 here
 * since node:crypto has it and the corpus is tiny.)
 *
 * node:sqlite DatabaseSync, opened read-write (the app DB layer is separate and
 * read-only). Vectors are stored as raw little-endian f32 BLOBs.
 */
import {createHash} from "node:crypto";
import {mkdirSync} from "node:fs";
import {homedir} from "node:os";
import {dirname, join} from "node:path";
import {accountCacheFolder} from "@cairn/contract/config";
import {DatabaseSync} from "node:sqlite";

import {BUSY_TIMEOUT_MS} from "./search-store.ts";

export function hashChunk(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function dbPath(): string {
	return process.env.CAIRN_VEC_DB ?? join(accountCacheFolder(homedir()), "aidb-vec.db");
}

let db: DatabaseSync | null = null;

function open(): DatabaseSync {
	if (db) return db;
	const p = dbPath();
	mkdirSync(dirname(p), {recursive: true});
	// Every Cairn MCP on the machine shares this file, so wait out another process's lock instead of
	// failing the call. Set at open, so it covers the journal-mode switch below.
	const handle = new DatabaseSync(p, {timeout: BUSY_TIMEOUT_MS});
	handle.exec("PRAGMA journal_mode = WAL");
	handle.exec("CREATE TABLE IF NOT EXISTS vectors (hash TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL)");
	db = handle;
	return handle;
}

/** node:sqlite hands back a BLOB as a Uint8Array whose backing buffer may not be
 *  4-byte aligned; copy into a fresh Float32Array rather than aliasing. */
function bytesToF32(bytes: Uint8Array): Float32Array {
	const f = new Float32Array(bytes.byteLength / 4);
	new Uint8Array(f.buffer).set(bytes);
	return f;
}

function f32ToBytes(v: Float32Array): Uint8Array {
	return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

/** Fetch cached vectors for the given hashes. Missing hashes are simply absent
 *  from the returned map. */
export function getCachedVectors(hashes: string[]): Map<string, Float32Array> {
	const out = new Map<string, Float32Array>();
	if (hashes.length === 0) return out;
	const handle = open();
	const BATCH = 500; // keep the IN(...) parameter count well under SQLite's limit
	for (let i = 0; i < hashes.length; i += BATCH) {
		const slice = hashes.slice(i, i + BATCH);
		const placeholders = slice.map(() => "?").join(",");
		const rows = handle.prepare(`SELECT hash, vec FROM vectors WHERE hash IN (${placeholders})`).all(...slice) as {
			hash: string;
			vec: Uint8Array;
		}[];
		for (const r of rows) out.set(r.hash, bytesToF32(r.vec));
	}
	return out;
}

/** Upsert embedded vectors. Wrapped in one transaction. */
export function putVectors(entries: {hash: string; vec: Float32Array}[]): void {
	if (entries.length === 0) return;
	const handle = open();
	const ins = handle.prepare("INSERT OR REPLACE INTO vectors (hash, dim, vec) VALUES (?, ?, ?)");
	handle.exec("BEGIN");
	try {
		for (const e of entries) ins.run(e.hash, e.vec.length, f32ToBytes(e.vec));
		handle.exec("COMMIT");
	} catch (e) {
		handle.exec("ROLLBACK");
		throw e;
	}
}

/** Row count of the persisted vector cache (for index_status / CAI-133). */
export function vecCacheCount(): number {
	const row = open().prepare("SELECT count(*) AS n FROM vectors").get() as {n: number};
	return row.n;
}

/** Test/maintenance hook: drop the open handle (and optionally let a fresh path
 *  via env take effect next open). */
export function closeVecStore(): void {
	if (db) {
		db.close();
		db = null;
	}
}
