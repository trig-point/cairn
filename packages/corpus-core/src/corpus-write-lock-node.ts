/*
 * CAI-278: the Node half of the corpus write lock, used by `create_handoff`.
 *
 * The Rust host in apps/tauri/src-tauri/src/corpus_lock.rs is the other half. The two never talk to
 * each other: they contend by opening the SAME database file and each taking its single write lock
 * with `BEGIN IMMEDIATE`. That means the default path and the schema below are a cross-language
 * contract, and the check that they still agree is the cross-runtime contention test, which only
 * passes if both sides landed on the same file.
 * The dangling-symlink guard has one intentional code difference: Node reports `UNAVAILABLE` for the
 * coordinator database, while Rust reports `FORBIDDEN` for a document destination.
 */
import {lstatSync, mkdirSync, realpathSync} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";

import {
	CORPUS_WRITE_LOCK_BUSY_TIMEOUT_MS,
	CORPUS_WRITE_LOCK_DB_ENV,
	CORPUS_WRITE_LOCK_RELATIVE_PATH,
	CORPUS_WRITE_LOCK_SCHEMA_SQL,
	CorpusWriteLockError,
	type CorpusWriteLock,
	type CorpusWriteLockHandle,
} from "@cairn/core";

const SQLITE_BUSY = 5;
const SQLITE_BUSY_SNAPSHOT = 517;

/*
 * Database paths this process already holds, so a second acquire here refuses immediately.
 *
 * Without it the refusal still happens, but expensively and by accident. `node:sqlite` is
 * SYNCHRONOUS, so a competing `BEGIN IMMEDIATE` in this process blocks the event loop for the whole
 * busy timeout. That same event loop is the only thing that could run the current holder's async
 * section as far as its release, so the wait is guaranteed to fail, and it stalls everything else for
 * seconds first. Refusing on a fact this process already knows costs nothing and stalls nothing.
 *
 * Keyed by path rather than a single flag because one process legitimately holds locks on different
 * coordinator databases, which is what the tests do.
 */
const databasePathsHeldByThisProcess = new Set<string>();

/**
 * Where this process will contend. An explicit override that cannot be used is an error rather than a
 * reason to fall back to the default, because a silent fall back would put two writers on two
 * different locks while both reported success.
 */
export function resolveCorpusWriteLockPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env[CORPUS_WRITE_LOCK_DB_ENV];
	if (override !== undefined) {
		if (override.trim() === "") {
			throw new CorpusWriteLockError("UNAVAILABLE", `${CORPUS_WRITE_LOCK_DB_ENV} is set but empty`);
		}
		return override;
	}
	// `$HOME` only, with no fall back to the password database. The Rust half reads `$HOME` and refuses
	// when it is unset, so falling back here would put the two runtimes on different files in exactly
	// the environment where neither could tell.
	const home = env.HOME;
	if (!home) {
		throw new CorpusWriteLockError(
			"UNAVAILABLE",
			`$HOME is unset, so the corpus write lock path is unknown. Set ${CORPUS_WRITE_LOCK_DB_ENV} to name it explicitly.`,
		);
	}
	return join(home, ...CORPUS_WRITE_LOCK_RELATIVE_PATH.split("/"));
}

/** True when the path itself is there, without following it. A dangling symlink answers true. */
function pathExistsWithoutFollowing(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * One spelling per database file, so the guard above cannot be walked around by naming the same file
 * two ways: a `..` segment, a symlinked directory, a symlink to the file, or a missing file below one.
 * Walks upward only on ENOENT, because a first acquire legitimately has no file yet.
 */
function canonicalDatabasePath(databasePath: string): string {
	const absolute = resolve(databasePath);
	const missingTail: string[] = [];
	let cursor = absolute;
	for (;;) {
		try {
			return join(realpathSync(cursor), ...missingTail);
		} catch (error) {
			if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
				throw new CorpusWriteLockError(
					"UNAVAILABLE",
					`could not resolve the corpus write lock path ${absolute}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			// ENOENT covers two different things and only one is absence: a dangling symlink reports it
			// too, and opening the database would follow the link. The coordinator half also refuses it.
			if (pathExistsWithoutFollowing(cursor)) {
				throw new CorpusWriteLockError(
					"UNAVAILABLE",
					`the corpus write lock path ${cursor} is a symlink whose target does not exist; refusing to open through it`,
				);
			}
			const parent = dirname(cursor);
			if (parent === cursor) return absolute;
			missingTail.unshift(basename(cursor));
			cursor = parent;
		}
	}
}

function isBusy(error: unknown): boolean {
	const code = (error as {errcode?: unknown} | null)?.errcode;
	if (code === SQLITE_BUSY || code === SQLITE_BUSY_SNAPSHOT) return true;
	const message = error instanceof Error ? error.message : String(error);
	return /\b(?:busy|locked)\b/i.test(message);
}

class NodeCorpusWriteLockHandle implements CorpusWriteLockHandle {
	constructor(
		readonly resource: string,
		private readonly database: DatabaseSync,
		private readonly databasePath: string,
	) {}

	release(): Promise<void> {
		try {
			this.database.exec("DELETE FROM corpus_write_lock WHERE slot = 1");
			this.database.exec("COMMIT");
			return Promise.resolve();
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		} finally {
			this.close();
		}
	}

	abandon(): Promise<void> {
		// Never rejects: this runs on the failure path, where a second error would replace the first one
		// the caller actually needs to see. Closing the connection drops the lock regardless.
		try {
			this.database.exec("ROLLBACK");
		} catch {
			/* the transaction may already be gone; the close below is what releases the lock */
		}
		this.close();
		return Promise.resolve();
	}

	private close(): void {
		databasePathsHeldByThisProcess.delete(this.databasePath);
		try {
			this.database.close();
		} catch {
			/* an unclosable handle is released when the process exits */
		}
	}
}

export interface NodeCorpusWriteLockOptions {
	databasePath?: string;
	busyTimeoutMs?: number;
	holder?: string;
	env?: NodeJS.ProcessEnv;
}

export class NodeCorpusWriteLock implements CorpusWriteLock {
	private readonly databasePath: string;
	private readonly busyTimeoutMs: number;
	private readonly holder: string;

	constructor(options: NodeCorpusWriteLockOptions = {}) {
		this.databasePath = canonicalDatabasePath(options.databasePath ?? resolveCorpusWriteLockPath(options.env));
		this.busyTimeoutMs = options.busyTimeoutMs ?? CORPUS_WRITE_LOCK_BUSY_TIMEOUT_MS;
		this.holder = options.holder ?? `node:${process.pid}`;
	}

	async initialize(beforeCommit?: () => Promise<void>): Promise<void> {
		// Persist the initialized schema even if marker publication is interrupted.
		await (await this.acquire("corpus-init")).release();
		if (beforeCommit === undefined) return;
		const handle = await this.acquire("corpus-init");
		try {
			await beforeCommit();
			await handle.release();
		} catch (error) {
			await handle.abandon();
			throw error;
		}
	}

	async acquire(resource: string): Promise<CorpusWriteLockHandle> {
		if (databasePathsHeldByThisProcess.has(this.databasePath)) {
			throw new CorpusWriteLockError(
				"BUSY",
				`this process already holds the corpus write lock at ${this.databasePath}, so it cannot take it again for "${resource}". Nothing was written. Finish the section that holds it first.`,
				resource,
			);
		}
		const database = this.open();
		try {
			// `BEGIN IMMEDIATE` takes the database's write lock now rather than at the first write, which
			// is the whole point: a plain `BEGIN` would let two writers both start, both read, and only
			// then discover the collision, with one of them already past its decision.
			database.exec("BEGIN IMMEDIATE");
		} catch (error) {
			database.close();
			if (isBusy(error)) {
				throw new CorpusWriteLockError(
					"BUSY",
					`another writer held the corpus write lock for ${this.busyTimeoutMs}ms while this one waited to write "${resource}". Nothing was written. Retry.`,
					resource,
				);
			}
			throw new CorpusWriteLockError("UNAVAILABLE", `could not take the corpus write lock: ${describe(error)}`, resource);
		}
		// Recorded only after BEGIN IMMEDIATE succeeded, so a refused acquire never marks this process
		// as a holder and never locks out the next legitimate one.
		databasePathsHeldByThisProcess.add(this.databasePath);
		const handle = new NodeCorpusWriteLockHandle(resource, database, this.databasePath);
		try {
			database.exec(CORPUS_WRITE_LOCK_SCHEMA_SQL);
			database
				.prepare("INSERT OR REPLACE INTO corpus_write_lock (slot, resource, holder, acquired_at_ms) VALUES (1, ?, ?, ?)")
				.run(resource, this.holder, Date.now());
		} catch (error) {
			await handle.abandon();
			throw new CorpusWriteLockError("UNAVAILABLE", `could not record corpus write ownership: ${describe(error)}`, resource);
		}
		return handle;
	}

	private open(): DatabaseSync {
		try {
			mkdirSync(dirname(this.databasePath), {recursive: true, mode: 0o700});
		} catch (error) {
			throw new CorpusWriteLockError(
				"UNAVAILABLE",
				`could not create the directory for the corpus write lock at ${this.databasePath}: ${describe(error)}`,
			);
		}
		let database: DatabaseSync;
		try {
			database = new DatabaseSync(this.databasePath);
		} catch (error) {
			throw new CorpusWriteLockError(
				"UNAVAILABLE",
				`could not open the corpus write lock at ${this.databasePath}: ${describe(error)}`,
			);
		}
		try {
			// Both pragmas are per-connection and neither may run inside a transaction, so they belong
			// here rather than after `BEGIN IMMEDIATE`.
			database.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
			database.exec("PRAGMA journal_mode = WAL");
		} catch (error) {
			database.close();
			throw new CorpusWriteLockError(
				"UNAVAILABLE",
				`could not configure the corpus write lock at ${this.databasePath}: ${describe(error)}`,
			);
		}
		return database;
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
