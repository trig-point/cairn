import {createHash} from "node:crypto";
import {lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, relative, resolve} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {
	CORPUS_CONFIG_ENV,
	CORPUS_CONFIG_RELATIVE_PATH,
	assertDestinationAuthorized,
	assertWriteAuthorized,
	corpusConfigPath,
	parseCorpusConfig,
	shortHostname,
} from "./corpus-write-guard.ts";
import {CorpusWriteRefusedError, WriteError} from "./errors.ts";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {publishToLive} from "./stage-live.ts";
import {stageToInbox} from "./stage.ts";

let base: string;
let authoringRoot: string;
let corpusHome: string;
let snapshotRoot: string;

const SNAPSHOT_SHA = "0f1e2d3c4b5a69788796a5b4c3d2e1f0deadbeef";

interface TreeEntry {
	path: string;
	size: number;
	mtimeMs: number;
	ino: number;
	sha256: string | null;
}

/** Path, size, mtime, inode and content hash of every entry under `root`. */
async function listTree(root: string): Promise<TreeEntry[]> {
	const entries: TreeEntry[] = [];
	async function walk(current: string): Promise<void> {
		for (const name of (await readdir(current)).sort()) {
			const absolute = join(current, name);
			const stats = await lstat(absolute);
			entries.push({
				path: relative(root, absolute),
				size: stats.size,
				mtimeMs: stats.mtimeMs,
				ino: stats.ino,
				sha256: stats.isFile() ? createHash("sha256").update(await readFile(absolute)).digest("hex") : null,
			});
			if (stats.isDirectory()) await walk(absolute);
		}
	}
	await walk(root);
	return entries;
}

async function refusal(fn: () => Promise<unknown>): Promise<CorpusWriteRefusedError> {
	try {
		await fn();
	} catch (err) {
		if (err instanceof CorpusWriteRefusedError) return err;
		throw new Error(`expected a CorpusWriteRefusedError, got ${String(err)}`, {cause: err});
	}
	throw new Error("expected a refusal, the call succeeded");
}

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "cairn-guard-"));
	authoringRoot = join(base, "AIDB");
	corpusHome = join(base, "corpus-home");
	snapshotRoot = join(corpusHome, "snapshots", SNAPSHOT_SHA);
	await mkdir(join(authoringRoot, "_global", "personal", "proj"), {recursive: true});
	await writeFile(join(authoringRoot, "_global", "personal", "proj", "existing.md"), "# existing\n", "utf8");
	await mkdir(join(snapshotRoot, "_global", "personal", "proj"), {recursive: true});
	await writeFile(join(snapshotRoot, "_global", "personal", "proj", "existing.md"), "# existing\n", "utf8");
	await writeFile(
		join(snapshotRoot, ".snapshot.json"),
		JSON.stringify({
			commit: SNAPSHOT_SHA,
			materializedAt: "2026-09-14T00:00:00.000Z",
			fetchedTip: SNAPSHOT_SHA,
			fetchedAt: "2026-09-14T00:00:00.000Z",
		}),
		"utf8",
	);
	await authorizeRoot(authoringRoot, {corpusHome});
});

afterEach(async () => {
	await rm(base, {recursive: true, force: true});
});

describe("assertWriteAuthorized", () => {
	it("authorizes the configured authoring root and returns its resolved path", async () => {
		await expect(assertWriteAuthorized(authoringRoot)).resolves.toBe(await realpath(authoringRoot));
	});

	it("refuses when this host carries no canonical configuration", async () => {
		await unlink(corpusConfigPath(process.env));
		const err = await refusal(() => assertWriteAuthorized(authoringRoot));
		expect(err.reason).toBe("NO_CANONICAL_CONFIG");
	});

	it("refuses when the config names a different canonical host", async () => {
		const expectedHost = shortHostname();
		await authorizeRoot(authoringRoot, {corpusHome, host: "some-other-machine"});
		const err = await refusal(() => assertWriteAuthorized(authoringRoot));
		expect(err.reason).toBe("NOT_CANONICAL_HOST");
		expect(err.message).toContain(`this host is ${expectedHost}`);
		expect(expectedHost.length).toBeGreaterThan(0);
	});

	it("refuses an explicitly mismatched observed host", async () => {
		const err = await refusal(() => assertWriteAuthorized(authoringRoot, process.env, "some-other-machine"));
		expect(err.reason).toBe("NOT_CANONICAL_HOST");
		expect(err.message).toContain("this host is some-other-machine");
	});

	it("refuses a scratch root on the canonical host that is not the authoring root", async () => {
		const scratch = join(base, "scratch");
		await mkdir(scratch, {recursive: true});
		const err = await refusal(() => assertWriteAuthorized(scratch));
		expect(err.reason).toBe("NOT_AUTHORING_ROOT");
	});

	it("refuses an installed snapshot root", async () => {
		const err = await refusal(() => assertWriteAuthorized(snapshotRoot));
		expect(err.reason).toBe("ROOT_IS_SNAPSHOT");
	});

	it("still refuses a snapshot root whose marker was deleted", async () => {
		await unlink(join(snapshotRoot, ".snapshot.json"));
		const err = await refusal(() => assertWriteAuthorized(snapshotRoot));
		expect(err.reason).toBe("ROOT_IS_SNAPSHOT");
	});

	it("refuses an authoring root retargeted into the snapshot store", async () => {
		await authorizeRoot(snapshotRoot, {corpusHome});
		const err = await refusal(() => assertWriteAuthorized(snapshotRoot));
		expect(err.reason).toBe("ROOT_IS_SNAPSHOT");
	});

	it("refuses loudly when a snapshot marker is planted in the authoring tree", async () => {
		await writeFile(join(authoringRoot, ".snapshot.json"), "{}", "utf8");
		const err = await refusal(() => assertWriteAuthorized(authoringRoot));
		expect(err.reason).toBe("SNAPSHOT_MARKER_PRESENT");
		expect(err.message).toContain("remove it if this tree is really the authoring tree");
	});
});

describe("a machine the operator's record or a fault says is not the host", () => {
	const at = "2027-01-15T18:30:00.000Z";
	const entry = (number: number, machine: string, outcome: "open" | "started" | "done" = "done") =>
		({role: "host", number, machine, previousMachine: null, at, by: "operator", how: "button", outcome});
	const own = [entry(3, "this")];

	it.each([
		{name: "a fault", record: {version: 1, entries: own}, fault: {version: 1, machine: "other", number: 3, at}, says: "other answers as host (number 3)"},
		{name: "an open move", record: {version: 1, entries: [...own, entry(4, "other", "open")]}, says: "Moving host to other"},
		{name: "another machine", record: {version: 1, entries: [...own, entry(4, "other")]}, says: "other is host (number 4)"},
		{name: "a damaged record", record: "{", says: "Can't read"},
	])("refuses every corpus write on $name", async ({record, fault, says}) => {
		const home = await realpath(await mkdtemp(join(tmpdir(), "cairn-stopped-host-")));
		vi.stubEnv("XDG_CONFIG_HOME", join(home, "config"));
		vi.stubEnv("XDG_STATE_HOME", join(home, "state"));
		try {
			const state = join(home, "state", "cairn");
			await mkdir(state, {recursive: true, mode: 0o700});
			await mkdir(join(home, "config", "cairn"), {recursive: true});
			await writeFile(join(home, "config", "cairn", "config.json"), JSON.stringify({daemon: {nodeId: "this"}}));
			await writeFile(join(state, "host-record.json"), JSON.stringify({version: 1, entries: [entry(3, "this", "started")]}), {mode: 0o600});
			await expect(assertWriteAuthorized(authoringRoot)).resolves.toBe(await realpath(authoringRoot));

			await writeFile(join(state, "host-record.json"), typeof record === "string" ? record : JSON.stringify(record), {mode: 0o600});
			if (fault !== undefined) await writeFile(join(state, "host-fault.json"), JSON.stringify(fault), {mode: 0o600});
			const before = await listTree(authoringRoot);
			for (const write of [
				() => stageToInbox("_global/personal/proj/new.md", "# new\n", authoringRoot),
				() => publishToLive("_global/personal/proj/handoffs/2026-09-14-x-handoff.md", "body", authoringRoot),
				() => assertDestinationAuthorized(join(authoringRoot, "_inbox")),
			]) {
				const err = await refusal(write);
				expect(err.reason).toBe("HOST_STOPPED");
				expect(err.message).toContain(says);
			}
			expect(await listTree(authoringRoot)).toStrictEqual(before);
		} finally {
			vi.unstubAllEnvs();
			await rm(home, {recursive: true, force: true});
		}
	});
});

describe("condition 1: canonical write allowed, non-canonical write refused", () => {
	it("stages into the authoring root on the canonical host", async () => {
		const result = await stageToInbox("_global/personal/proj/new.md", "# new\n", authoringRoot);
		expect(result.absolutePath).toContain(join(await realpath(authoringRoot), "_inbox"));
	});

	it("refuses stageToInbox against a snapshot root with zero filesystem mutation", async () => {
		const before = await listTree(snapshotRoot);
		const err = await refusal(() => stageToInbox("_global/personal/proj/new.md", "# new\n", snapshotRoot));
		expect(err.reason).toBe("ROOT_IS_SNAPSHOT");
		expect(await listTree(snapshotRoot)).toStrictEqual(before);
	});

	it("refuses publishToLive against a snapshot root with zero filesystem mutation", async () => {
		const before = await listTree(snapshotRoot);
		const err = await refusal(() =>
			publishToLive("_global/personal/proj/handoffs/2026-09-14-x-handoff.md", "body", snapshotRoot),
		);
		expect(err.reason).toBe("ROOT_IS_SNAPSHOT");
		expect(await listTree(snapshotRoot)).toStrictEqual(before);
	});

	it("refuses every mutator on a host with no configuration at all", async () => {
		await unlink(corpusConfigPath(process.env));
		const before = await listTree(authoringRoot);
		expect((await refusal(() => stageToInbox("a/b.md", "x", authoringRoot))).reason).toBe("NO_CANONICAL_CONFIG");
		expect((await refusal(() => publishToLive("a/b.md", "x", authoringRoot))).reason).toBe("NO_CANONICAL_CONFIG");
		expect(await listTree(authoringRoot)).toStrictEqual(before);
	});
});

describe("the refusal the agent sees", () => {
	it("is a WriteError, so the tool renders its code instead of IO_ERROR", async () => {
		const err = await refusal(() => stageToInbox("a/b.md", "x", snapshotRoot));
		expect(err).toBeInstanceOf(WriteError);
		expect(err.code).toBe("CORPUS_WRITE_REFUSED");
		expect(err.message).toBe(
			`root is an installed snapshot: ${await realpath(snapshotRoot)} resolves under ${await realpath(join(corpusHome, "snapshots"))}`,
		);
	});
});

describe("parseCorpusConfig", () => {
	const valid = {
		corpusHome: "/var/lib/aidb-corpus",
		remoteUrl: "git@github.com:operator/aidb-corpus.git",
		fetchIntervalMinutes: 5,
		freshnessWindowMinutes: 15,
		canonical: {host: "host-a", authoringRoot: "/Users/x/Developer/AIDB"},
	};

	it("accepts a complete config", () => {
		expect(parseCorpusConfig(JSON.stringify(valid))).toStrictEqual(valid);
		const local = {...valid};
		Reflect.deleteProperty(local, "remoteUrl");
		expect(parseCorpusConfig(JSON.stringify(local))).toStrictEqual(local);
	});

	it.each([
		["not json", "{"],
		["an array", "[]"],
		["a bare string", '"nope"'],
		["null", "null"],
		["no canonical block", JSON.stringify({...valid, canonical: undefined})],
		["a canonical block that is an array", JSON.stringify({...valid, canonical: []})],
		["empty host", JSON.stringify({...valid, canonical: {...valid.canonical, host: ""}})],
		["a non-string host", JSON.stringify({...valid, canonical: {...valid.canonical, host: 7}})],
		["no authoring root", JSON.stringify({...valid, canonical: {host: valid.canonical.host}})],
		["relative authoring root", JSON.stringify({...valid, canonical: {...valid.canonical, authoringRoot: "AIDB"}})],
		["a non-string authoring root", JSON.stringify({...valid, canonical: {...valid.canonical, authoringRoot: 7}})],
		["relative corpus home", JSON.stringify({...valid, corpusHome: "corpus"})],
		["a non-string corpus home", JSON.stringify({...valid, corpusHome: 7})],
		["no corpus home", JSON.stringify({...valid, corpusHome: undefined})],
		["an empty remote", JSON.stringify({...valid, remoteUrl: ""})],
		["a non-string remote", JSON.stringify({...valid, remoteUrl: 7})],
		["zero window", JSON.stringify({...valid, freshnessWindowMinutes: 0})],
		["a negative window", JSON.stringify({...valid, freshnessWindowMinutes: -1})],
		["a non-number window", JSON.stringify({...valid, freshnessWindowMinutes: "15"})],
		["zero interval", JSON.stringify({...valid, fetchIntervalMinutes: 0})],
		["a missing interval", JSON.stringify({...valid, fetchIntervalMinutes: undefined})],
		["an infinite interval", '{"corpusHome":"/a","remoteUrl":"r","fetchIntervalMinutes":1e999,"freshnessWindowMinutes":15,"canonical":{"host":"h","authoringRoot":"/b"}}'],
	])("returns null for %s", (_label, raw) => {
		expect(parseCorpusConfig(raw)).toBeNull();
	});

	it("accepts a fractional interval, which a sub-minute schedule needs", () => {
		expect(parseCorpusConfig(JSON.stringify({...valid, fetchIntervalMinutes: 0.5}))?.fetchIntervalMinutes).toBe(0.5);
	});
});

describe("the config location", () => {
	it("is the name the installer and the guard both read", () => {
		expect(CORPUS_CONFIG_ENV).toBe("AIDB_CORPUS_CONFIG");
		expect(CORPUS_CONFIG_RELATIVE_PATH).toBe(join(".config", "aidb-corpus", "config.json"));
	});

	it("prefers an explicit override, trimmed", () => {
		expect(corpusConfigPath({[CORPUS_CONFIG_ENV]: "  /tmp/other.json  "})).toBe(resolve("/tmp/other.json"));
	});

	it("falls back to HOME", () => {
		expect(corpusConfigPath({HOME: "/Users/example"})).toBe(resolve("/Users/example", CORPUS_CONFIG_RELATIVE_PATH));
	});

	it("reads USERPROFILE when HOME is absent", () => {
		expect(corpusConfigPath({USERPROFILE: "/Users/win"})).toBe(resolve("/Users/win", CORPUS_CONFIG_RELATIVE_PATH));
	});

	it("trims USERPROFILE too, so a padded Windows home resolves the same", () => {
		expect(corpusConfigPath({HOME: "   ", USERPROFILE: "  /Users/win  "})).toBe(
			resolve("/Users/win", CORPUS_CONFIG_RELATIVE_PATH),
		);
	});

	it("ignores a blank override and a blank HOME rather than resolving an empty path", () => {
		expect(corpusConfigPath({[CORPUS_CONFIG_ENV]: "   ", HOME: "/Users/example"})).toBe(
			resolve("/Users/example", CORPUS_CONFIG_RELATIVE_PATH),
		);
		expect(corpusConfigPath({HOME: "   "})).toBe(resolve(CORPUS_CONFIG_RELATIVE_PATH));
	});
});

describe("shortHostname", () => {
	it("returns a nonempty short name for the current host", () => {
		expect(shortHostname().length).toBeGreaterThan(0);
	});

	/*
	 * Each of these pins a mutant that survived while changing a specified
	 * outcome: dropping the -s argument, and accepting empty command output
	 * instead of falling back to the OS name. The command is mocked rather than
	 * the machine assumed, because this Mac answers the same either way.
	 */
	it("requires the -s argument, on a host whose full name differs", async () => {
		vi.resetModules();
		vi.doMock("node:child_process", () => ({
			execFileSync: (_command: string, args: string[]) =>
				args.length === 1 && args[0] === "-s" ? "short-host\n" : "short-host.domain.example\n",
		}));
		try {
			const reloaded = await import("./corpus-write-guard.ts");
			expect(reloaded.shortHostname("darwin")).toBe("short-host");
		} finally {
			vi.doUnmock("node:child_process");
			vi.resetModules();
		}
	});

	it("falls back to the OS name when the command succeeds with empty output", async () => {
		vi.resetModules();
		vi.doMock("node:child_process", () => ({execFileSync: () => ""}));
		vi.doMock("node:os", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:os")>();
			return {...actual, hostname: () => "fallback-host.domain.example"};
		});
		try {
			const reloaded = await import("./corpus-write-guard.ts");
			expect(reloaded.shortHostname("darwin")).toBe("fallback-host");
		} finally {
			vi.doUnmock("node:child_process");
			vi.doUnmock("node:os");
			vi.resetModules();
		}
	});

	it("keeps the POSIX and Windows branches distinct when the two forms disagree", async () => {
		vi.resetModules();
		const posixHost = "posix-short-host";
		vi.doMock("node:child_process", () => ({execFileSync: () => `${posixHost}\n`}));
		vi.doMock("node:os", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:os")>();
			return {...actual, hostname: () => "divergent-os-name.local"};
		});
		try {
			const reloaded = await import("./corpus-write-guard.ts");
			expect(reloaded.shortHostname("darwin")).toBe(posixHost);
			expect(reloaded.shortHostname("win32")).toBe("divergent-os-name");
			expect(reloaded.shortHostname("darwin")).not.toBe(reloaded.shortHostname("win32"));
		} finally {
			vi.doUnmock("node:child_process");
			vi.doUnmock("node:os");
			vi.resetModules();
		}
	});

	it("async hostname lookup shares every sync fallback", async () => {
		vi.resetModules();
		let mode: "empty" | "failed" | "windows" | "output" = "output";
		let asyncSpawns = 0;
		vi.doMock("node:child_process", () => ({
			execFileSync: () => {
				if (mode === "output") return "short-host\n";
				if (mode === "windows") throw new Error("sync spawn should not run on Windows");
				if (mode === "failed") throw new Error("spawn failed");
				return "";
			},
			execFile: (_command: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
				asyncSpawns += 1;
				if (mode === "failed") callback(new Error("spawn failed"), "");
				else if (mode === "empty") callback(null, "");
				else callback(null, "short-host\n");
			},
		}));
		vi.doMock("node:os", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:os")>();
			return {...actual, hostname: () => "fallback-host.domain.example"};
		});
		try {
			const reloaded = await import("./corpus-write-guard.ts");
			for (const [nextMode, platform, expected] of [
				["output", "darwin", "short-host"],
				["empty", "darwin", "fallback-host"],
				["failed", "darwin", "fallback-host"],
				["windows", "win32", "fallback-host"],
			] as const) {
				mode = nextMode;
				expect(reloaded.shortHostname(platform)).toBe(expected);
				expect(await reloaded.shortHostnameAsync(platform)).toBe(expected);
			}
			expect(asyncSpawns).toBe(3);
		} finally {
			vi.doUnmock("node:child_process");
			vi.doUnmock("node:os");
			vi.resetModules();
		}
	});
});

describe("snapshot containment", () => {
	it("does not treat a sibling directory as being inside the snapshot store", async () => {
		const sibling = `${join(corpusHome, "snapshots")}-elsewhere`;
		await mkdir(sibling, {recursive: true});
		await authorizeRoot(sibling, {corpusHome});
		await expect(assertWriteAuthorized(sibling)).resolves.toBe(await realpath(sibling));
	});

	/*
	 * An earlier revision authorized a root that did not exist, because a failed
	 * realpath fell back to a lexical resolve. Treating an unresolvable path as
	 * proof of identity is the inverse of what this guard is for, so resolution
	 * is fail-closed and creating a missing authoring root is out of scope.
	 */
	it("refuses a root that does not exist rather than resolving it lexically", async () => {
		const err = await refusal(() => assertWriteAuthorized(join(base, "never-created")));
		expect(err.reason).toBe("ROOT_UNRESOLVABLE");
		expect(err.message).toContain(join(base, "never-created"));
	});
});
