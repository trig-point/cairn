import {linkDirectory as symlink} from "../../../test-support/symlink.mts";
/*
 * Authorization has to bind to the path that is written, not to the path that
 * was passed in, and it has to fail closed when it cannot resolve one.
 *
 * These are not variations on the guard's own suite. Each covers a way an
 * authorized root still reaches somewhere else: a static `_inbox` alias into a
 * snapshot, a dangling link at the leaf, and a root that cannot be resolved at
 * all. The guard's suite passes every one of them without these.
 */
import {createHash} from "node:crypto";
import {lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, relative} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {CORPUS_CONFIG_ENV, assertDestinationAuthorized, assertWriteAuthorized, shortHostname} from "./corpus-write-guard.ts";
import {CorpusWriteRefusedError} from "./errors.ts";
import {publishToLive} from "./stage-live.ts";
import {stageToInbox} from "./stage.ts";
let scratch: string;
let previousConfig: string | undefined;

interface TreeEntry {
	path: string;
	size: number;
	mtimeMs: number;
	ino: number;
	sha256: string | null;
}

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

async function writeConfig(corpusHome: string, authoringRoot: string, host?: string): Promise<void> {
	await writeFile(
		join(scratch, "config.json"),
		JSON.stringify({
			corpusHome,
			remoteUrl: "fixture",
			fetchIntervalMinutes: 5,
			freshnessWindowMinutes: 15,
			canonical: {host: host ?? shortHostname(), authoringRoot},
		}),
		"utf8",
	);
}

beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "cairn-destination-"));
	previousConfig = process.env[CORPUS_CONFIG_ENV];
	process.env[CORPUS_CONFIG_ENV] = join(scratch, "config.json");
});

afterEach(async () => {
	if (previousConfig === undefined) delete process.env[CORPUS_CONFIG_ENV];
	else process.env[CORPUS_CONFIG_ENV] = previousConfig;
	await rm(scratch, {recursive: true, force: true});
});

describe("a static inbox alias into a writable snapshot", () => {
	let authoringRoot: string;
	let corpusHome: string;
	let snapshot: string;

	beforeEach(async () => {
		authoringRoot = join(scratch, "authoring");
		corpusHome = join(scratch, "corpus");
		snapshot = join(corpusHome, "snapshots", "abc");
		await mkdir(authoringRoot, {recursive: true});
		await mkdir(snapshot, {recursive: true});
		await writeFile(join(snapshot, ".snapshot.json"), "{}", "utf8");
		await symlink(snapshot, join(authoringRoot, "_inbox"));
		await writeConfig(corpusHome, authoringRoot);
	});

	it("refuses stageToInbox and leaves the snapshot byte-identical", async () => {
		const before = await listTree(snapshot);
		const err = await refusal(() => stageToInbox("probe.md", "snapshot modified", authoringRoot));
		expect(err.reason).toBe("DESTINATION_IS_SNAPSHOT");
		expect(err.code).toBe("CORPUS_WRITE_REFUSED");
		expect(await listTree(snapshot)).toStrictEqual(before);
	});

	it("refuses publishToLive when the authoring root itself aliases a snapshot", async () => {
		const aliasedRoot = join(scratch, "aliased");
		await symlink(snapshot, aliasedRoot);
		await writeConfig(corpusHome, aliasedRoot);
		const before = await listTree(snapshot);
		const err = await refusal(() => publishToLive("handoffs/2026-09-15-x-handoff.md", "body", aliasedRoot));
		expect(["ROOT_IS_SNAPSHOT", "DESTINATION_IS_SNAPSHOT"]).toContain(err.reason);
		expect(await listTree(snapshot)).toStrictEqual(before);
	});

	it("still stages into a configured authoring root with a real inbox", async () => {
		const plainRoot = join(scratch, "plain");
		await mkdir(plainRoot, {recursive: true});
		await writeConfig(corpusHome, plainRoot);
		const result = await stageToInbox("probe.md", "body", plainRoot);
		expect(result.absolutePath).toBe(join(await realpath(plainRoot), "_inbox", "probe.md"));
	});
});

describe("a dangling link at the leaf, pointing into a snapshot", () => {
	/*
	 * The link exists; only its target does not. A resolver that asks realpath
	 * first sees the failure, calls the leaf a missing segment, steps over it and
	 * authorizes the link's own path, and the write then follows the link and
	 * creates the target wherever it points. stage and publish survive this on
	 * their O_NOFOLLOW temp plus rename; the suggestions writer did not.
	 */
	let authoringRoot: string;
	let corpusHome: string;
	let snapshot: string;

	beforeEach(async () => {
		authoringRoot = join(scratch, "authoring");
		corpusHome = join(scratch, "corpus");
		snapshot = join(corpusHome, "snapshots", "abc");
		await mkdir(join(authoringRoot, "_inbox"), {recursive: true});
		await mkdir(snapshot, {recursive: true});
		await writeFile(join(snapshot, ".snapshot.json"), "{}", "utf8");
		await writeConfig(corpusHome, authoringRoot);
	});

	it("refuses the directory form, an inbox aliasing a snapshot that does not exist yet", async () => {
		await rm(join(authoringRoot, "_inbox"), {recursive: true, force: true});
		await symlink(join(corpusHome, "snapshots", ".tmp-abcdef"), join(authoringRoot, "_inbox"));
		const err = await refusal(() => stageToInbox("probe.md", "body", authoringRoot));
		expect(err.reason).toBe("DESTINATION_DANGLING_SYMLINK");
		await expect(stat(join(corpusHome, "snapshots", ".tmp-abcdef"))).rejects.toThrow();
	});

	it("still resolves a destination whose leaf is simply absent", async () => {
		expect(await assertDestinationAuthorized(join(authoringRoot, "_inbox", "not-created-yet.md"))).toBe(
			join(await realpath(authoringRoot), "_inbox", "not-created-yet.md"),
		);
	});
});

describe("the destination check stands on its own", () => {
	it("refuses a non-canonical host without waiting for the root check", async () => {
		const authoringRoot = join(scratch, "authoring");
		await mkdir(authoringRoot, {recursive: true});
		await writeConfig(join(scratch, "corpus"), authoringRoot, "some-other-machine");
		const err = await refusal(() => assertDestinationAuthorized(join(authoringRoot, "doc.md")));
		expect(err.reason).toBe("NOT_CANONICAL_HOST");
	});
});

describe("a destination that leaves the authoring tree without entering a snapshot", () => {
	it("refuses an inbox alias pointing somewhere else entirely", async () => {
		const authoringRoot = join(scratch, "authoring");
		const elsewhere = join(scratch, "elsewhere");
		await mkdir(authoringRoot, {recursive: true});
		await mkdir(elsewhere, {recursive: true});
		await symlink(elsewhere, join(authoringRoot, "_inbox"));
		await writeConfig(join(scratch, "corpus"), authoringRoot);

		const before = await listTree(elsewhere);
		const err = await refusal(() => stageToInbox("probe.md", "body", authoringRoot));
		expect(err.reason).toBe("DESTINATION_ESCAPES_AUTHORING_ROOT");
		expect(await listTree(elsewhere)).toStrictEqual(before);
	});

	it("refuses a destination outright when the host has no configuration", async () => {
		const authoringRoot = join(scratch, "authoring");
		await mkdir(authoringRoot, {recursive: true});
		await writeConfig(join(scratch, "corpus"), authoringRoot);
		await unlink(join(scratch, "config.json"));
		const err = await refusal(() => assertDestinationAuthorized(join(authoringRoot, "_inbox", "probe.md")));
		expect(err.reason).toBe("NO_CANONICAL_CONFIG");
	});
});

describe("resolving a destination several levels below anything that exists", () => {
	/* The missing tail is rejoined in order; reversed, a/b/c.md would resolve to
	 * c.md/b/a and land somewhere else entirely. */
	it("keeps the missing path segments in order", async () => {
		const authoringRoot = join(scratch, "authoring");
		await mkdir(authoringRoot, {recursive: true});
		await writeConfig(join(scratch, "corpus"), authoringRoot);
		const deep = join(authoringRoot, "_inbox", "alpha", "beta", "gamma.md");
		expect(await assertDestinationAuthorized(deep)).toBe(join(await realpath(authoringRoot), "_inbox", "alpha", "beta", "gamma.md"));
	});
});

describe("fail-closed resolution", () => {
	it("refuses a canonical root that does not exist rather than resolving it lexically", async () => {
		const missing = join(scratch, "missing");
		await writeConfig(join(scratch, "corpus"), missing);
		const err = await refusal(() => assertWriteAuthorized(missing));
		expect(err.reason).toBe("ROOT_UNRESOLVABLE");
	});

	/*
	 * Named on the destination path, not the root path. The mutant emptied this
	 * refusal's reason there, and every committed control reached the identical
	 * code through assertWriteAuthorized instead, so none of them saw it.
	 */
	it("names AUTHORING_ROOT_UNRESOLVABLE when a destination outlives its configured root", async () => {
		const destination = join(scratch, "present");
		await mkdir(destination, {recursive: true});
		await writeConfig(join(scratch, "corpus"), join(scratch, "removed-authoring"));
		const err = await refusal(() => assertDestinationAuthorized(destination));
		expect(err.reason).toBe("AUTHORING_ROOT_UNRESOLVABLE");
		expect(err.code).toBe("CORPUS_WRITE_REFUSED");
	});

	it("refuses when the root exists but the configured authoring root does not", async () => {
		const present = join(scratch, "present");
		await mkdir(present, {recursive: true});
		await writeConfig(join(scratch, "corpus"), join(scratch, "absent-authoring"));
		const err = await refusal(() => assertWriteAuthorized(present));
		expect(err.reason).toBe("AUTHORING_ROOT_UNRESOLVABLE");
	});

	it("refuses a root argument that does not exist", async () => {
		const authoringRoot = join(scratch, "authoring");
		await mkdir(authoringRoot, {recursive: true});
		await writeConfig(join(scratch, "corpus"), authoringRoot);
		const err = await refusal(() => assertWriteAuthorized(join(scratch, "never-created")));
		expect(err.reason).toBe("ROOT_UNRESOLVABLE");
	});
});

describe("the equality clause of the snapshot containment check", () => {
	/*
	 * The clause it covers is the only thing refusing an authoringRoot that IS
	 * the snapshots directory: the prefix half compares against a trailing
	 * separator, so it never matches the exact path. Reported as an equivalent
	 * mutant at 1e2637f9; it is not one.
	 */
	it("refuses authoringRoot equal to the snapshots directory itself", async () => {
		const corpusHome = join(scratch, "home");
		const root = join(corpusHome, "snapshots");
		await mkdir(root, {recursive: true});
		await writeConfig(corpusHome, root);
		const err = await refusal(() => assertWriteAuthorized(root));
		expect(err.reason).toBe("ROOT_IS_SNAPSHOT");
	});
});
