import {fileSymlinkSkip, linkDirectory} from "../../../test-support/symlink.mts";
const fileSymlinkSuffix = fileSymlinkSkip ? ` (${fileSymlinkSkip})` : "";
/*
 * CAI-278: what the corpus write lock does when two real OS processes want the same corpus.
 *
 * Every contention assertion here spawns a child process. An in-process pair would share the SQLite
 * connection cache and the event loop, so it can agree with itself about a lock that does not
 * actually exclude anything across processes, which is the only case that matters.
 */
import {type ChildProcessWithoutNullStreams, spawn, spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {CorpusWriteLockError} from "@cairn/core";
import {NodeCorpusWriteLock, resolveCorpusWriteLockPath} from "./corpus-write-lock-node.ts";
import {CORPUS_CORE_TEST_HANG_CEILING_MS} from "../vitest.config.ts";
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const CHILD = join(SRC_DIR, "corpus-write-lock-child.ts");
const RESOURCE = "_global/personal/demo/a-doc.md";
const KILL_PROCESS_TREE_SKIP_REASON = "Windows does not provide POSIX SIGKILL process-group semantics";

let dir: string;
let databasePath: string;
const running: ChildProcessWithoutNullStreams[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cairn-corpus-lock-test-"));
	databasePath = join(dir, "corpus-write-lock.db");
});

afterEach(async () => {
	let cleanupFailed = false;
	let cleanupFailure: unknown;
	for (const child of running.splice(0)) {
		try {
			await killProcessTree(child);
		} catch (error: unknown) {
			if (!cleanupFailed) cleanupFailure = error;
			cleanupFailed = true;
		}
	}
	rmSync(dir, {recursive: true, force: true});
	if (cleanupFailed) throw cleanupFailure;
});

function startChild(args: string[], env: Record<string, string> = {}): ChildProcessWithoutNullStreams {
	const child = spawn(process.execPath, ["--import", "tsx", CHILD, ...args], {
		env: {...process.env, CAIRN_CORPUS_WRITE_LOCK_DB: databasePath, ...env},
		stdio: ["pipe", "pipe", "pipe"],
		// POSIX cleanup signals the process group; Windows cleanup uses taskkill's process tree option.
		detached: process.platform !== "win32",
	  windowsHide: true,
	});
	running.push(child);
	return child;
}

async function killProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
	if (child.pid === undefined) return;
	if (child.exitCode === null && child.signalCode === null) {
		if (process.platform === "win32") {
			const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
				encoding: "utf8",
				windowsHide: true,
			});
			if (result.error !== undefined) throw result.error;
			if (result.status !== 0 && child.exitCode === null && child.signalCode === null) {
				throw new Error(`taskkill could not stop process tree ${String(child.pid)}: ${result.stderr.trim()}`);
			}
		} else {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (error: unknown) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
	}
	await waitForExit(child);
}

/** Resolve when the child prints `line`, or reject with whatever it printed instead. */
function waitForLine(child: ChildProcessWithoutNullStreams, line: string): Promise<void> {
	return new Promise((resolve, reject) => {
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
			if (out.split("\n").includes(line)) resolve();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			err += chunk.toString();
		});
		child.on("exit", (code) => reject(new Error(`child exited ${code} before printing ${line}\nstdout:${out}\nstderr:${err}`)));
		child.on("error", reject);
	});
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
	if (child.exitCode !== null) return Promise.resolve(child.exitCode);
	if (child.signalCode !== null) return Promise.resolve(null);
	return new Promise((resolve, reject) => {
		child.once("exit", resolve);
		child.once("error", reject);
	});
}

/** "exit 0", or the exit code with the child's error text, so a refused writer never reads like a lost edit. */
function endOf(child: ChildProcessWithoutNullStreams): Promise<string> {
	return new Promise((resolve) => {
		let errorText = "";
		child.stderr.on("data", (chunk: Buffer) => {
			errorText += chunk.toString();
		});
		child.once("error", (error) => resolve(String(error)));
		child.once("close", (code) => resolve(code === 0 ? "exit 0" : `exit ${String(code)}: ${errorText}`));
	});
}

it("initialization creates a valid empty store and leaves it available to another process after rerun", async () => {
	const lock = new NodeCorpusWriteLock({databasePath});
	await lock.initialize();
	await lock.initialize();
	const database = new DatabaseSync(databasePath, {readOnly: true});
	try {
		expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
		expect(database.prepare("SELECT name FROM pragma_table_info('corpus_write_lock') ORDER BY cid").all().map((row) => row.name)).toEqual(["slot", "resource", "holder", "acquired_at_ms"]);
		expect(database.prepare("SELECT COUNT(*) AS count FROM corpus_write_lock").get()?.count).toBe(0);
	} finally {
		database.close();
	}
	const child = startChild(["try-acquire", RESOURCE]);
	await waitForLine(child, "ACQUIRED");
	expect(await waitForExit(child)).toBe(0);
});

it("initialization excludes another process throughout its commit callback", async () => {
	const lock = new NodeCorpusWriteLock({databasePath});
	await lock.initialize(async () => {
		const contender = startChild(["try-acquire", RESOURCE], {CAIRN_TEST_BUSY_TIMEOUT_MS: "0"});
		await waitForLine(contender, "REFUSED BUSY");
		expect(await waitForExit(contender)).toBe(0);
	});
	const contender = startChild(["try-acquire", RESOURCE]);
	await waitForLine(contender, "ACQUIRED");
	expect(await waitForExit(contender)).toBe(0);
});

it("failed initialization callbacks release the lock and retain the initialized schema for recovery", async () => {
	const lock = new NodeCorpusWriteLock({databasePath});
	const refusal = new Error("eligibility refused");
	await expect(lock.initialize(() => Promise.reject(refusal))).rejects.toBe(refusal);
	const database = new DatabaseSync(databasePath, {readOnly: true});
	try {
		expect(database.prepare("SELECT COUNT(*) AS count FROM corpus_write_lock").get()?.count).toBe(0);
	} finally {
		database.close();
	}
	const contender = startChild(["try-acquire", RESOURCE]);
	await waitForLine(contender, "ACQUIRED");
	expect(await waitForExit(contender)).toBe(0);
});

describe("resolveCorpusWriteLockPath", () => {
	it("puts the lock under HOME, outside the research evidence store", () => {
		const homeDirectory = "/home/someone";
		const resolved = resolveCorpusWriteLockPath({HOME: homeDirectory});
		expect(resolved).toBe(join(homeDirectory, ".local", "state", "cairn", "corpus-write-lock.db"));
		expect(resolved).not.toContain("research-runs");
	});

	it("refuses an empty override rather than silently using the default", () => {
		expect(() => resolveCorpusWriteLockPath({HOME: "/home/someone", CAIRN_CORPUS_WRITE_LOCK_DB: "  "}))
			.toThrow(CorpusWriteLockError);
	});

	it("refuses when HOME is unset instead of falling back, because the Rust half refuses too", () => {
		// A fall back to the password database here would put the two runtimes on DIFFERENT files in the
		// one environment where neither side could notice, which is worse than refusing.
		const thrown = (() => {
			try {
				resolveCorpusWriteLockPath({});
				return null;
			} catch (error) {
				return error;
			}
		})();
		expect(thrown).toBeInstanceOf(CorpusWriteLockError);
		expect((thrown as CorpusWriteLockError).code).toBe("UNAVAILABLE");
	});
});

describe("a second acquire inside the SAME process", () => {
	it("refuses a second acquire while this process owns the lock", async () => {
		const lock = new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 5_000});
		const held = await lock.acquire(RESOURCE);

		const refusal = await lock.acquire("_global/personal/demo/another-doc.md").catch((error: unknown) => error);

		expect(refusal).toBeInstanceOf(CorpusWriteLockError);
		expect((refusal as CorpusWriteLockError).code).toBe("BUSY");
		expect((refusal as CorpusWriteLockError).message).toContain("already holds");

		await held.release();
	});

	/** Take the lock, then require another spelling of the same file to meet the in-process guard. */
	async function expectSecondSpellingRefused(otherSpelling: string): Promise<void> {
		expect(otherSpelling).not.toBe(databasePath);
		const held = await new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 5_000}).acquire(RESOURCE);
		const refusal = await new NodeCorpusWriteLock({databasePath: otherSpelling, busyTimeoutMs: 5_000})
			.acquire(RESOURCE)
			.catch((error: unknown) => error);

		expect((refusal as CorpusWriteLockError).code).toBe("BUSY");
		expect((refusal as CorpusWriteLockError).message).toContain("already holds");
		await held.release();
	}

	it("treats a path walking through a parent segment as the same lock", async () => {
		// Built by concatenation, not `join`, which would collapse the `..` before it ever reached us.
		await expectSecondSpellingRefused(`${dir}/sub/../corpus-write-lock.db`);
	});

	it("treats a path through a symlinked directory as the same lock", async () => {
		const linked = join(dir, "linked");
		await linkDirectory(dir, linked);
		await expectSecondSpellingRefused(join(linked, "corpus-write-lock.db"));
	});

	/*
	 * The two cases resolving only the DIRECTORY cannot see. In the first the database file is itself
	 * the symlink, so its directory is already canonical and the alias survives. In the second nothing
	 * on the path exists yet, so a resolve that gives up at the first missing component never follows
	 * the symlinked ancestor above it.
	 */
	/* A filesystem error for a missing path differs from one for a symlink pointing nowhere;
	 * only the first indicates absence. Opening the database would follow the dangling link.
	 */
	it(`refuses a dangling symlink rather than treating it as an absent database${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, () => {
		const dangling = join(dir, "dangling.db");
		symlinkSync(join(dir, "no-such-target.db"), dangling, "file");

		// The path is canonicalized in the constructor, so the refusal lands before any acquire.
		let thrown: unknown;
		try {
			new NodeCorpusWriteLock({databasePath: dangling, busyTimeoutMs: 500});
		} catch (error) {
			thrown = error;
		}

		expect((thrown as CorpusWriteLockError).code).toBe("UNAVAILABLE");
		expect((thrown as CorpusWriteLockError).message).toContain("target does not exist");
	});

	it("refuses a database below a dangling symlinked directory", async () => {
		const linkedDirectory = join(dir, "docs");
		const absentDirectory = join(dir, "missing-directory");
		await linkDirectory(absentDirectory, linkedDirectory);

		let thrown: unknown;
		try {
			new NodeCorpusWriteLock({databasePath: join(linkedDirectory, "evil.md"), busyTimeoutMs: 500});
		} catch (error) {
			thrown = error;
		}

		expect((thrown as CorpusWriteLockError).code).toBe("UNAVAILABLE");
		expect(existsSync(absentDirectory)).toBe(false);
	});

	it(`treats a symlink TO the database file as the same lock${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		const alias = join(dir, "alias.db");
		symlinkSync(databasePath, alias, "file");
		await expectSecondSpellingRefused(alias);
	});

	it("treats a not-yet-created database below a symlinked directory as the same lock", async () => {
		const realHome = mkdtempSync(join(tmpdir(), "cai-278-missing-below-symlink-"));
		const linkedHome = join(dir, "linked-home");
		await linkDirectory(realHome, linkedHome);
		const throughTheLink = join(linkedHome, "state", "corpus-write-lock.db");
		const direct = join(realHome, "state", "corpus-write-lock.db");

		const held = await new NodeCorpusWriteLock({databasePath: direct, busyTimeoutMs: 5_000}).acquire(RESOURCE);
		const refusal = await new NodeCorpusWriteLock({databasePath: throughTheLink, busyTimeoutMs: 5_000})
			.acquire(RESOURCE)
			.catch((error: unknown) => error);

		expect((refusal as CorpusWriteLockError).code).toBe("BUSY");
		expect((refusal as CorpusWriteLockError).message).toContain("already holds");
		await held.release();
		rmSync(realHome, {recursive: true, force: true});
	});

	it("lets the next section in once the first releases", async () => {
		const lock = new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 5_000});
		await (await lock.acquire(RESOURCE)).release();
		await (await lock.acquire(RESOURCE)).release();
	});

	it("lets the next section in after an abandoned one, not just a released one", async () => {
		const lock = new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 5_000});
		await (await lock.acquire(RESOURCE)).abandon();
		await (await lock.acquire(RESOURCE)).release();
	});
});

describe("acquiring the corpus write lock", () => {
	it("hands the lock back after a release, so the next caller gets it", async () => {
		const lock = new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 200});
		const first = await lock.acquire(RESOURCE);
		expect(first.resource).toBe(RESOURCE);
		await first.release();
		const second = await lock.acquire(RESOURCE);
		await second.release();
	});

	it("refuses a second-process acquire while the first process holds the lock", async () => {
		const holder = startChild(["hold", RESOURCE]);
		await waitForLine(holder, "READY");

		const lock = new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 0});
		const refusal = await lock.acquire(RESOURCE).catch((error: unknown) => error);

		expect(refusal).toBeInstanceOf(CorpusWriteLockError);
		expect((refusal as CorpusWriteLockError).code).toBe("BUSY");
		holder.stdin.write("RELEASE\n");
		await waitForExit(holder);
	}, CORPUS_CORE_TEST_HANG_CEILING_MS);

	it("becomes available again once the holding process releases", async () => {
		const holder = startChild(["hold", RESOURCE]);
		await waitForLine(holder, "READY");
		holder.stdin.write("RELEASE\n");
		await waitForExit(holder);

		const lock = new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 2_000});
		const handle = await lock.acquire(RESOURCE);
		await handle.release();
	}, CORPUS_CORE_TEST_HANG_CEILING_MS);

	const killProcessTreeTestName = process.platform === "win32"
		? `recovers when the holding process is KILLED rather than releasing (skipped: ${KILL_PROCESS_TREE_SKIP_REASON})`
		: "recovers when the holding process is KILLED rather than releasing";
	it.skipIf(process.platform === "win32")(killProcessTreeTestName, async () => {
		const holder = startChild(["hold", RESOURCE]);
		await waitForLine(holder, "READY");
		await killProcessTree(holder);
		await waitForExit(holder);

		// No lease expiry is involved: the operating system closed the dead process's connection, and
		// SQLite drops the write lock with it. This is why ownership can be non-expiring and still
		// survive a crash.
		const lock = new NodeCorpusWriteLock({databasePath, busyTimeoutMs: 5_000});
		const handle = await lock.acquire(RESOURCE);
		await handle.release();
	}, CORPUS_CORE_TEST_HANG_CEILING_MS);
});

describe("the lost update the lock exists to prevent", () => {
	async function runInterleavedAppend(mode: "locked" | "unlocked"): Promise<string> {
		const target = join(dir, "target.txt");
		writeFileSync(target, "A");
		const firstWriter = startChild(["read-modify-write", RESOURCE, target, "B", mode]);
		const firstEnd = endOf(firstWriter);
		await waitForLine(firstWriter, "READ");
		const secondWriter = startChild(["append", RESOURCE, target, "C", mode], {
			CAIRN_TEST_BUSY_TIMEOUT_MS: String(CORPUS_CORE_TEST_HANG_CEILING_MS),
		});
		const secondEnd = endOf(secondWriter);
		await waitForLine(secondWriter, mode === "locked" ? "WAITING" : "WROTE");
		firstWriter.stdin.write("CONTINUE\n");
		expect(await Promise.all([firstEnd, secondEnd])).toEqual(["exit 0", "exit 0"]);
		return readFileSync(target, "utf8");
	}

	it("loses one writer's edit with no lock and no error from either side", async () => {
		expect(await runInterleavedAppend("unlocked")).toBe("AB");
	}, CORPUS_CORE_TEST_HANG_CEILING_MS);

	it("keeps both edits when both writers take the lock", async () => {
		expect(await runInterleavedAppend("locked")).toBe("ABC");
	}, CORPUS_CORE_TEST_HANG_CEILING_MS);

	it("refuses a writer that doesn't wait while another holds the lock, and leaves the file as it was", async () => {
		const target = join(dir, "target.txt");
		writeFileSync(target, "A");
		const holder = startChild(["read-modify-write", RESOURCE, target, "B", "locked"]);
		const holderEnd = endOf(holder);
		await waitForLine(holder, "READ");
		const refused = startChild(["append", RESOURCE, target, "C", "locked"], {CAIRN_TEST_BUSY_TIMEOUT_MS: "0"});
		expect(await endOf(refused)).toMatch(/^exit 1: [^]*another writer held the corpus write lock for 0ms/u);
		expect(readFileSync(target, "utf8")).toBe("A");
		holder.stdin.write("CONTINUE\n");
		expect(await holderEnd).toBe("exit 0");
		expect(readFileSync(target, "utf8")).toBe("AB");
	}, CORPUS_CORE_TEST_HANG_CEILING_MS);
});
