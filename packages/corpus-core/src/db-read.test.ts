import {DatabaseSync} from "node:sqlite";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {EXPECTED_SCHEMA_VERSION, getAuditTrail, getDocStatus} from "./db-read.ts";

let dir: string;
let dbPath: string;

const DOC = "_global/personal/cairn/2026-05-23-foo-notes.md";

/** Build a minimal writable fixture mirroring the app's S1 schema, at the given
 *  applied migration version. */
function buildDb(path: string, version: number): void {
	const db = new DatabaseSync(path);
	db.exec(`
		CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY, description TEXT, success INTEGER);
		CREATE TABLE doc_status_links (path TEXT PRIMARY KEY, status TEXT, target_repo TEXT, tags TEXT, updated_at TEXT NOT NULL);
		CREATE TABLE ticket_links (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT, ticket_key TEXT, role TEXT, added_by TEXT);
		CREATE TABLE audit_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, path TEXT, before_status TEXT, after_status TEXT, source TEXT, note TEXT, ticket_key TEXT);
	`);
	db.prepare("INSERT INTO _sqlx_migrations (version, description, success) VALUES (?, 'x', 1)").run(version);
	db.prepare("INSERT INTO doc_status_links (path, status, target_repo, tags, updated_at) VALUES (?, 'in-progress', 'cairn', null, '2026-05-23T00:00:00Z')").run(
		DOC,
	);
	db.prepare("INSERT INTO ticket_links (path, ticket_key, role, added_by) VALUES (?, 'CAI-34', 'primary', 'test')").run(DOC);
	db.prepare(
		"INSERT INTO audit_entries (timestamp, path, before_status, after_status, source, note, ticket_key) VALUES ('2026-05-23T01:00:00Z', ?, 'backlog', 'in-progress', 'app', null, 'CAI-34')",
	).run(DOC);
	db.close();
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "cairn-db-test-"));
	dbPath = join(dir, "aidb-hub.db");
});
afterEach(async () => {
	await rm(dir, {recursive: true, force: true});
});

describe("getDocStatus", () => {
	it("reads status + linked tickets at the expected schema version", () => {
		buildDb(dbPath, EXPECTED_SCHEMA_VERSION);
		const status = getDocStatus(DOC, dbPath);
		expect(status?.status).toBe("in-progress");
		expect(status?.targetRepo).toBe("cairn");
		expect(status?.tickets).toEqual([{ticketKey: "CAI-34", role: "primary"}]);
	});

	it("FAILS CLOSED on a drifted schema version (returns null, no throw)", () => {
		buildDb(dbPath, EXPECTED_SCHEMA_VERSION + 1);
		expect(getDocStatus(DOC, dbPath)).toBeNull();
	});

	it("degrades to null when the DB file is absent", () => {
		expect(getDocStatus(DOC, join(dir, "missing.db"))).toBeNull();
	});
});

describe("getAuditTrail", () => {
	it("returns recent audit rows newest-first", () => {
		buildDb(dbPath, EXPECTED_SCHEMA_VERSION);
		const audit = getAuditTrail(DOC, 10, dbPath);
		expect(audit).toHaveLength(1);
		expect(audit[0].afterStatus).toBe("in-progress");
		expect(audit[0].ticketKey).toBe("CAI-34");
	});

	it("returns [] on a drifted schema (fail-closed)", () => {
		buildDb(dbPath, 99);
		expect(getAuditTrail(DOC, 10, dbPath)).toEqual([]);
	});
});
