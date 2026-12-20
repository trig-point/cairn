/** Optional enrichment must not block corpus reads. Read-only access and an exact schema version
 * prevent enrichment from changing document bytes or interpreting an unsupported store. */
import {DatabaseSync} from "node:sqlite";
import {loadCorpusDataPath} from "@cairn/contract/config";
import {resolve} from "node:path";
import {ReadError} from "./errors.ts";

/** Latest migration version this build's SELECTs are written against. Mirrors
 *  apps/tauri/src-tauri/migrations/ (0001_initial → 0003_suggestion_decisions).
 *  0003 is additive (new suggestion_decisions table) and does not touch the
 *  doc_status_links / ticket_links / audit_entries columns read here. */
export const EXPECTED_SCHEMA_VERSION = 3;

/** `CAIRN_DB_PATH` overrides the optional enrichment store named in the install config. */
export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.CAIRN_DB_PATH?.trim();
	if (override) return resolve(override);
	return loadCorpusDataPath("databasePath", env);
}

interface TicketLink {
	ticketKey: string;
	role: string;
}

export interface DocStatus {
	path: string;
	status: string | null;
	targetRepo: string | null;
	tags: string | null;
	updatedAt: string;
	tickets: TicketLink[];
}

export interface AuditRow {
	timestamp: string;
	beforeStatus: string | null;
	afterStatus: string | null;
	source: string;
	note: string | null;
	ticketKey: string | null;
}

interface OpenResult {
	db: DatabaseSync;
	close(): void;
}

/** Open RO with the full §8.1 PRAGMA policy + fail-closed schema check.
 *  Throws ReadError("DB_UNAVAILABLE") if the file can't be opened RO, or
 *  ReadError("SCHEMA_MISMATCH") if the applied schema isn't the expected version. */
function openReadOnly(dbPath: string): OpenResult {
	let db: DatabaseSync;
	try {
		db = new DatabaseSync(dbPath, {readOnly: true});
	} catch (e) {
		throw new ReadError("DB_UNAVAILABLE", `cannot open app DB read-only: ${(e as Error).message}`);
	}
	try {
		db.exec("PRAGMA query_only = ON");
		db.exec("PRAGMA busy_timeout = 5000");
	} catch (e) {
		db.close();
		throw new ReadError("DB_UNAVAILABLE", `cannot set read-only pragmas: ${(e as Error).message}`);
	}
	let version: number | null;
	try {
		const row = db.prepare("SELECT MAX(version) AS v FROM _sqlx_migrations WHERE success = 1").get() as
			| {v: number | null}
			| undefined;
		version = row?.v ?? null;
	} catch (e) {
		db.close();
		throw new ReadError("SCHEMA_MISMATCH", `cannot read migration table: ${(e as Error).message}`);
	}
	if (version !== EXPECTED_SCHEMA_VERSION) {
		db.close();
		throw new ReadError(
			"SCHEMA_MISMATCH",
			`app DB schema is v${version ?? "?"}, this build reads v${EXPECTED_SCHEMA_VERSION}: refusing to read a drifted schema.`,
		);
	}
	return {db, close: () => db.close()};
}

/** Path resolution belongs to the same best-effort boundary as the database read. */
function withDb<TResult>(dbPath: string | undefined, read: (db: DatabaseSync) => TResult): TResult | null {
	let opened: OpenResult | null = null;
	try {
		opened = openReadOnly(dbPath ?? resolveDbPath());
		return read(opened.db);
	} catch (error) {
		const code = error instanceof ReadError ? error.code : "IO_ERROR";
		process.stderr.write(`[cairn-mcp] db-read unavailable [${code}]: ${(error as Error).message}\n`);
		return null;
	} finally {
		opened?.close();
	}
}

/** Status + linked tickets for one doc path (the AIDB-relative path the app
 *  keys `doc_status_links` on). null when the doc has no status row or the DB
 *  is unavailable. */
export function getDocStatus(relPath: string, dbPath?: string): DocStatus | null {
	return withDb(dbPath, (db) => {
		const row = db
			.prepare("SELECT path, status, target_repo, tags, updated_at FROM doc_status_links WHERE path = ?")
			.get(relPath) as
			| {path: string; status: string | null; target_repo: string | null; tags: string | null; updated_at: string}
			| undefined;
		if (!row) return null;
		const links = db
			.prepare("SELECT ticket_key, role FROM ticket_links WHERE path = ? ORDER BY role, ticket_key")
			.all(relPath) as Array<{ticket_key: string; role: string}>;
		return {
			path: row.path,
			status: row.status,
			targetRepo: row.target_repo,
			tags: row.tags,
			updatedAt: row.updated_at,
			tickets: links.map((l) => ({ticketKey: l.ticket_key, role: l.role})),
		};
	});
}

/** Most-recent audit rows for a doc path, newest first. Empty array when none
 *  or the DB is unavailable. */
export function getAuditTrail(relPath: string, limit = 20, dbPath?: string): AuditRow[] {
	const capped = Math.max(1, Math.min(limit, 200));
	const rows = withDb(dbPath, (db) =>
		db
			.prepare(
				"SELECT timestamp, before_status, after_status, source, note, ticket_key FROM audit_entries WHERE path = ? ORDER BY id DESC LIMIT ?",
			)
			.all(relPath, capped) as Array<{
			timestamp: string;
			before_status: string | null;
			after_status: string | null;
			source: string;
			note: string | null;
			ticket_key: string | null;
		}>,
	);
	if (!rows) return [];
	return rows.map((r) => ({
		timestamp: r.timestamp,
		beforeStatus: r.before_status,
		afterStatus: r.after_status,
		source: r.source,
		note: r.note,
		ticketKey: r.ticket_key,
	}));
}
