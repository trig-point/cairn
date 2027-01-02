import {fileSymlinkSkip, linkDirectory} from "../../../test-support/symlink.mts";
const fileSymlinkSuffix = fileSymlinkSkip ? ` (${fileSymlinkSkip})` : "";
import type {BigIntStats, Stats} from "node:fs";
import {lstat, mkdir, mkdtemp, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
vi.mock("node:fs/promises", async () => {
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	return {
		...actual,
		lstat: vi.fn(actual.lstat),
		readdir: vi.fn(actual.readdir),
		readFile: vi.fn(actual.readFile),
		stat: vi.fn(actual.stat),
	};
});
vi.mock("@cairn/core", async () => {
	const actual = await vi.importActual<typeof import("@cairn/core")>("@cairn/core");
	return {...actual, parseTopic: vi.fn(actual.parseTopic)};
});

import {readdir, readFile, stat} from "node:fs/promises";
import {parseTopic} from "@cairn/core";
import {clearCorpusCache, isTopicCoverageFailureForSlug, loadCorpus, loadTopics} from "./corpus.ts";
import {formatDispositionMatches, lookupDisposition} from "./read.ts";
import type {CorpusCoverageFailure} from "./corpus.ts";
import {CORPUS_CHECK_INTERVAL_MS} from "./corpus-cache.ts";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {publishToLive} from "./stage-live.ts";
const nativeFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

function failReaddirAt(target: string, failure: Error): void {
	vi.mocked(readdir).mockImplementation((path, options) => path === target ? Promise.reject(failure) : nativeFs.readdir(path, options as never) as never);
}

function failStatAt(target: string, failure: Error): void {
	vi.mocked(stat).mockImplementation((path, options) => path === target ? Promise.reject(failure) : nativeFs.stat(path, options as never));
}

interface CoverageFailureRecord {
	path: string;
	operation: string;
	reason: string;
}

const PATH_LEAK_PATTERN = /(?:^|[\s('"`])\/[^\s'"`]*|\[path redacted\]["']?\s+[A-Za-z0-9._-]+[\\/][^\s'"`]*/u;

let root: string;

async function writeFixture(relativePath: string, content: string): Promise<void> {
	const absolutePath = join(root, relativePath);
	await mkdir(dirname(absolutePath), {recursive: true});
	await writeFile(absolutePath, content, "utf8");
}

function coverageFailures(corpus: unknown): CoverageFailureRecord[] {
	if (!corpus || typeof corpus !== "object" || !("coverageFailures" in corpus)) {
		return [];
	}
	return (corpus as {coverageFailures: CoverageFailureRecord[]}).coverageFailures;
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-corpus-test-"));
	await mkdir(join(root, "_topics"), {recursive: true});
	clearCorpusCache();
	vi.mocked(readdir).mockReset().mockImplementation(nativeFs.readdir);
	vi.mocked(lstat).mockClear();
	vi.mocked(readFile).mockClear();
	vi.mocked(stat).mockReset().mockImplementation(nativeFs.stat);
	vi.mocked(parseTopic).mockClear();
});

afterEach(async () => {
	clearCorpusCache();
	await rm(root, {recursive: true, force: true});
});

describe("corpus change cache", () => {
	let clock: number;
	const readCached = () => loadCorpus({aidbRoot: root, now: () => clock});
	beforeEach(async () => { clock = 0; await writeFixture("cached.md", "# Original\n"); });
	it.each([
		["keeps parsed documents across a ten-second gap", 10_000, "cached.md", 0, null],
		["reuses a parse-failed view across a ten-second gap", 10_000, "cached.md", 0, "parse"],
		["reuses a read-failed view only inside the check interval", CORPUS_CHECK_INTERVAL_MS, "cached.md", 1, "readFile"],
	] as const)("%s", async (_title, elapsed, path, count, operation) => {
		if (operation === "parse") await writeFixture("_topics/broken.md", "# No frontmatter\n");
		if (operation === "readFile") vi.mocked(readFile).mockImplementation((path, options) => path === join(root, "cached.md") ? Promise.reject(new Error("unreadable")) : nativeFs.readFile(path, options as never));
		try {
			const first = await readCached();
			if (operation) expect(first.coverageFailures).toEqual([expect.objectContaining({operation})]);
			vi.mocked(readFile).mockClear();
			clock = CORPUS_CHECK_INTERVAL_MS - 1;
			expect((await readCached()).docs).toBe(first.docs);
			clock = elapsed;
			const second = await readCached();
			if (operation !== "readFile") expect(second.docs).toBe(first.docs);
			expect(vi.mocked(readFile).mock.calls.filter(([file]) => file === join(root, path))).toHaveLength(count);
		} finally { vi.mocked(readFile).mockImplementation(nativeFs.readFile); }
	});
	it("does no walk inside the check interval", async () => {
		await readCached();
		vi.mocked(readdir).mockClear();
		clock = CORPUS_CHECK_INTERVAL_MS - 1;
		await readCached();
		expect(readdir).not.toHaveBeenCalled();
	});
	it("serves a Cairn write immediately", async () => {
		await authorizeRoot(root);
		await readCached();
		await publishToLive("cached.md", "# Updated\n", root, {overwrite: true});
		expect((await readCached()).bodies.get(`${root}/cached.md`)).toBe("# Updated\n");
	});
	it("sees an external edit on the first read after the interval", async () => {
		const first = await readCached();
		await writeFixture("cached.md", "# External edit\n");
		expect((await readCached()).bodies).toBe(first.bodies);
		clock = CORPUS_CHECK_INTERVAL_MS + 1;
		expect((await readCached()).bodies.get(`${root}/cached.md`)).toBe("# External edit\n");
	});
	it("keeps the parsed corpus on a forced read over unchanged files", async () => {
		const first = await readCached();
		vi.mocked(readFile).mockClear();
		const forced = await loadCorpus({aidbRoot: root, forceFresh: true, now: () => clock});
		expect(forced.bodies).toBe(first.bodies);
		expect(forced.docs).toBe(first.docs);
		expect(readFile).not.toHaveBeenCalled();
	});
	it("shows an external edit on a forced read inside the check interval", async () => {
		await readCached();
		await writeFixture("cached.md", "# External edit\n");
		const forced = await loadCorpus({aidbRoot: root, forceFresh: true, now: () => clock});
		expect(forced.bodies.get(`${root}/cached.md`)).toBe("# External edit\n");
	});
	it("compares again for a forced read that arrives during an older comparison", async () => {
		await readCached();
		let compared!: () => void;
		let resume!: () => void;
		const reached = new Promise<void>((resolve) => { compared = resolve; });
		const released = new Promise<void>((resolve) => { resume = resolve; });
		vi.mocked(lstat).mockImplementation((async (path: string, options: never) => {
			const info = await nativeFs.lstat(path, options);
			if (path === join(root, "cached.md")) {
				compared();
				await released;
			}
			return info;
		}) as never);
		try {
			clock = CORPUS_CHECK_INTERVAL_MS;
			const older = readCached();
			await reached;
			await writeFixture("cached.md", "# External edit\n");
			const forced = loadCorpus({aidbRoot: root, forceFresh: true, now: () => clock});
			resume();
			await older;
			expect((await forced).bodies.get(`${root}/cached.md`)).toBe("# External edit\n");
		} finally { vi.mocked(lstat).mockImplementation(nativeFs.lstat); }
	});
	it("shares one comparison between forced reads that wait at once", async () => {
		await readCached();
		let resume!: () => void;
		const released = new Promise<void>((resolve) => { resume = resolve; });
		vi.mocked(lstat).mockClear().mockImplementation((async (path: string, options: never) => {
			await released;
			return nativeFs.lstat(path, options);
		}) as never);
		try {
			clock = CORPUS_CHECK_INTERVAL_MS;
			const older = readCached();
			const forced = () => loadCorpus({aidbRoot: root, forceFresh: true, now: () => clock});
			const waiting = [forced(), forced(), forced()];
			resume();
			await Promise.all([older, ...waiting]);
			expect(vi.mocked(lstat).mock.calls.filter(([path]) => path === join(root, "cached.md"))).toHaveLength(2);
		} finally { vi.mocked(lstat).mockImplementation(nativeFs.lstat); }
	});
	it.each(["the folder itself", "a link to the folder"])("keeps the reads' corpus when a caller without the identity names %s", async (named) => {
		const folder = await nativeFs.realpath(root);
		const info = await nativeFs.stat(folder, {bigint: true});
		const reads = () => loadCorpus({aidbRoot: folder, rootIdentity: {dev: info.dev, ino: info.ino}, now: () => clock});
		const link = `${folder}-link`;
		await nativeFs.symlink(folder, link, "junction");
		try {
			const first = await reads();
			await loadCorpus({aidbRoot: named === "the folder itself" ? folder : link, now: () => clock});
			expect((await reads()).bodies).toBe(first.bodies);
		} finally { await nativeFs.rm(link); }
	});
	it("retries and retains a forced parse when a file changes during its build", async () => {
		vi.mocked(readFile).mockImplementationOnce(async () => {
			await writeFixture("cached.md", "# Changed during parse\n");
			return "# Original\n";
		});
		const forced = await loadCorpus({aidbRoot: root, forceFresh: true, now: () => clock});
		expect(forced.bodies.get(`${root}/cached.md`)).toBe("# Changed during parse\n");
		expect((await readCached()).docs).toBe(forced.docs);
	});
	it("checks topic manifests inside document-excluded directories", async () => {
		const topicPath = "_topics/_inbox/cached.md";
		await writeFixture(topicPath, "---\ntitle: Original\n---\n");
		await readCached();
		await writeFixture(topicPath, "---\ntitle: Changed\n---\n");
		clock = CORPUS_CHECK_INTERVAL_MS + 1;
		expect((await readCached()).topicManifests?.get(join(root, topicPath))?.content).toContain("title: Changed");
	});

	it("does not scan the reserved knowledge folder when rechecking the corpus", async () => {
		await writeFixture("_Knowledge/record.md", "# Original log\n");
		await readCached();
		await writeFixture("_Knowledge/record.md", "# Changed log\n");
		vi.mocked(readdir).mockClear();
		clock = CORPUS_CHECK_INTERVAL_MS;
		expect((await readCached()).docs.map((document) => document.path)).toEqual(["cached.md"]);
		expect(vi.mocked(readdir).mock.calls.map(([path]) => path)).not.toContain(join(root, "_Knowledge"));
	});
});

describe("loadCorpus coverage", () => {
	it("surfaces a readdir failure as a coverage record", async () => {
		const failure = new Error("permission denied");
		failReaddirAt(root, failure);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({path: root, operation: "readdir", reason: failure.message}),
		]);
	});

	it("surfaces an unreadable _topics directory as a coverage record", async () => {
		const failure = Object.assign(new Error("permission denied"), {code: "EACCES", syscall: "scandir"});
		failReaddirAt(join(root, "_topics"), failure);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({
				path: join(root, "_topics"),
				operation: "readdir",
				reason: "EACCES: scandir",
			}),
		]);
	});

	it("does not record a missing optional _topics directory", async () => {
		await rm(join(root, "_topics"), {recursive: true, force: true});

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(corpus.topics).toEqual([]);
		expect(coverageFailures(corpus)).toEqual([]);
	});

	it("follows a valid root symlink consistently for documents and topics", async () => {
		const targetRoot = await mkdtemp(join(tmpdir(), "cairn-corpus-symlink-target-"));
		const linkedRoot = `${targetRoot}-link`;
		try {
			await mkdir(join(targetRoot, "_topics"), {recursive: true});
			await writeFile(join(targetRoot, "document.md"), "# Document\n", "utf8");
			await writeFile(join(targetRoot, "_topics", "home.md"), "---\ntitle: Home\ndocs: []\ntickets: []\n---\n", "utf8");
			await linkDirectory(targetRoot, linkedRoot);

			const corpus = await loadCorpus({aidbRoot: linkedRoot, forceFresh: true});

			expect(corpus.docs.map((document) => document.path)).toContain("document.md");
			expect(corpus.topics.map((topic) => topic.slug)).toContain("home");
			expect(corpus.coverageFailures).toEqual([]);
		} finally {
			await rm(linkedRoot, {recursive: true, force: true});
			await rm(targetRoot, {recursive: true, force: true});
		}
	});

	it("records and skips a live _topics symlink outside the corpus", async () => {
		const topicsPath = join(root, "_topics");
		const outsideRoot = await mkdtemp(join(tmpdir(), "cairn-topics-outside-"));
		try {
			await rm(topicsPath, {recursive: true, force: true});
			await writeFile(join(outsideRoot, "external-topic.md"), "---\ntitle: External Topic\n---\n", "utf8");
			await linkDirectory(outsideRoot, topicsPath);

			const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

			expect(corpus.topics.some((topic) => topic.slug === "external-topic")).toBe(false);
			expect(coverageFailures(corpus)).toEqual([
				expect.objectContaining({path: topicsPath, operation: "readdir"}),
			]);
		} finally {
			await rm(outsideRoot, {recursive: true, force: true});
		}
	});

	it("records an ENOENT for a nested _topics directory", async () => {
		const nestedPath = join(root, "_topics", "nested");
		const failure = Object.assign(new Error("nested directory disappeared"), {code: "ENOENT", syscall: "scandir"});
		await mkdir(nestedPath);
		failReaddirAt(nestedPath, failure);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({path: nestedPath, operation: "readdir", reason: "ENOENT: scandir"}),
		]);
	});

	it("records an ENOENT for a dangling _topics symlink", async () => {
		const topicsPath = join(root, "_topics");
		await rm(topicsPath, {recursive: true, force: true});
		await linkDirectory(join(root, "missing-topics-target"), topicsPath);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({path: topicsPath, operation: "readdir", reason: "refusing to follow symlink"}),
		]);
	});

	it(`records a symlinked topic manifest as a slug-scoped failure${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		const outsideRoot = await mkdtemp(join(tmpdir(), "cairn-topic-manifest-outside-"));
		try {
			const linkPath = join(root, "_topics", "home.md");
			const targetPath = join(outsideRoot, "home.md");
			await writeFile(targetPath, "---\ntitle: Home\n---\n", "utf8");
			await symlink(targetPath, linkPath);

			const result = await loadTopics(root);

			expect(result.topics).toEqual([]);
			expect(result.coverageFailures).toEqual([
				expect.objectContaining({path: linkPath, operation: "readFile", reason: "refusing to follow symlink"}),
			]);
		} finally {
			await rm(outsideRoot, {recursive: true, force: true});
		}
	});

	it("records a symlinked topic directory as a broad enumeration failure", async () => {
		const outsideRoot = await mkdtemp(join(tmpdir(), "cairn-topic-directory-outside-"));
		try {
			const linkPath = join(root, "_topics", "nested");
			await linkDirectory(outsideRoot, linkPath);

			const result = await loadTopics(root);

			expect(result.topics).toEqual([]);
			expect(result.coverageFailures).toEqual([
				expect.objectContaining({path: linkPath, operation: "readdir", reason: "refusing to follow symlink"}),
			]);
		} finally {
			await rm(outsideRoot, {recursive: true, force: true});
		}
	});

	it("surfaces a topic readFile failure as a coverage record", async () => {
		const topicPath = "_topics/storage.md";
		await writeFixture(topicPath, "---\ntitle: Storage\n---\n");
		const failure = new Error("topic read failed");
		vi.mocked(readFile).mockRejectedValueOnce(failure);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({
				path: join(root, topicPath),
				operation: "readFile",
				reason: failure.message,
			}),
		]);
	});

	it("surfaces a topic stat failure as a coverage record", async () => {
		const topicPath = "_topics/storage.md";
		await writeFixture(topicPath, "---\ntitle: Storage\n---\n");
		const failure = new Error("topic stat failed");
		failStatAt(join(root, topicPath), failure);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({
				path: join(root, topicPath),
				operation: "stat",
				reason: failure.message,
			}),
		]);
	});

	it("records a root failure when the root disappears before optional _topics is checked", async () => {
		const failure = Object.assign(new Error("root disappeared"), {code: "ENOENT", syscall: "stat"});
		vi.mocked(stat).mockResolvedValueOnce({dev: 1, ino: 1, isDirectory: () => true} as never);
		vi.mocked(stat).mockRejectedValueOnce(failure);
		vi.mocked(lstat).mockRejectedValueOnce(Object.assign(new Error("topics disappeared"), {code: "ENOENT", syscall: "lstat"}));

		const result = await loadTopics(root);

		expect(result.topics).toEqual([]);
		expect(result.coverageFailures).toEqual([
			expect.objectContaining({path: root, operation: "readdir", reason: "ENOENT: stat"}),
		]);
	});

	it("surfaces a topic parse null as a coverage record", async () => {
		const topicPath = "_topics/no-frontmatter.md";
		await writeFixture(topicPath, "# No frontmatter\n");

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({
				path: join(root, topicPath),
				operation: "parse",
				reason: "topic manifest has no frontmatter",
			}),
		]);
	});

	it("surfaces a thrown topic parse failure as a coverage record", async () => {
		const topicPath = "_topics/invalid.md";
		await writeFixture(topicPath, "---\ntitle: Invalid\n---\n");
		const failure = new Error("topic parse failed");
		vi.mocked(parseTopic).mockImplementationOnce(() => {
			throw failure;
		});

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({
				path: join(root, topicPath),
				operation: "parse",
				reason: failure.message,
			}),
		]);
	});

	it("surfaces a readFile failure as a coverage record", async () => {
		const documentPath = "_global/personal/cairn/2026-08-08-failed-logbook.md";
		await writeFixture(documentPath, "# Failed logbook\n");
		const failure = new Error("read failed");
		vi.mocked(readFile).mockRejectedValueOnce(failure);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({
				path: join(root, documentPath),
				operation: "readFile",
				reason: failure.message,
			}),
		]);
	});

	it("surfaces a stat failure as a coverage record", async () => {
		const documentPath = "_global/personal/cairn/2026-08-08-failed-stat-logbook.md";
		await writeFixture(documentPath, "# Failed stat logbook\n");
		const failure = new Error("stat failed");
		failStatAt(join(root, documentPath), failure);

		const corpus = await loadCorpus({aidbRoot: root, forceFresh: true});

		expect(coverageFailures(corpus)).toEqual([
			expect.objectContaining({
				path: join(root, documentPath),
				operation: "stat",
				reason: failure.message,
			}),
		]);
	});

	it("does not render a clean disposition miss when an unread document was dropped", async () => {
		const unreadablePath = join(root, "_global/personal/cairn/2026-08-08-unread-logbook.md");
		await writeFixture("_global/personal/cairn/2026-08-08-unread-logbook.md", "# Unread logbook\n");
		await writeFixture("_global/personal/cairn/2026-08-08-readable-logbook.md", "# Readable logbook\n");
		const failure = Object.assign(
			new Error(`EACCES: permission denied, open '${unreadablePath}'`),
			{code: "EACCES", syscall: "open"},
		);
		vi.mocked(readFile).mockRejectedValueOnce(failure);

		const refusal = await lookupDisposition({
			dedupeKey: "missing-key",
			corpus: {aidbRoot: root, forceFresh: true},
		}).catch((error: unknown) => error);

		expect(refusal).toMatchObject({code: "CORPUS_INCOMPLETE"});
		const message = refusal instanceof Error ? refusal.message : String(refusal);
		expect(message).toContain("[UNAVAILABLE readFile] _global/personal/cairn/2026-08-08-");
		expect(message).not.toContain(root);
		expect(message).not.toMatch(PATH_LEAK_PATTERN);
		expect(message).toContain("Filesystem operation failed.");
		expect(message).not.toContain("EACCES: open");
	});

	it("strips every corpus-root occurrence from an unstructured coverage reason", async () => {
		await writeFixture("_global/personal/cairn/2026-08-08-unstructured-error-logbook.md", "# Logbook\n");
		const sentinelPath = join(tmpdir(), "CAI-2073 Sentinel", "My Documents", "secret-notes.md");
		vi.mocked(readFile).mockRejectedValueOnce(new Error(`${root}/first ${root}/second; cannot read '${sentinelPath}'`));

		const refusal = await lookupDisposition({
			dedupeKey: "missing-key",
			corpus: {aidbRoot: root, forceFresh: true},
		}).catch((error: unknown) => error);

		expect(refusal).toMatchObject({code: "CORPUS_INCOMPLETE"});
		const message = refusal instanceof Error ? refusal.message : String(refusal);
		expect(message).not.toContain(root);
		expect(message).not.toMatch(PATH_LEAK_PATTERN);
		expect(message).not.toContain("CAI-2073 Sentinel");
		expect(message).toContain("<corpus>/first <corpus>/second");
	});

	it("reports complete coverage and preserves the clean miss for a readable corpus", async () => {
		await writeFixture("_global/personal/cairn/2026-08-08-readable-logbook.md", "# Readable logbook\n");

		const result = await lookupDisposition({
			dedupeKey: "missing-key",
			corpus: {aidbRoot: root, forceFresh: true},
		});

		expect(coverageFailures(result)).toEqual([]);
		expect(formatDispositionMatches(result)).toBe("No exact dedupe_key match among 1 readable logbook(s).");
	});
});

describe("loadTopics coverage", () => {
	it("returns a coverage failure when the topic directory cannot be read", async () => {
		const failure = Object.assign(new Error("permission denied"), {code: "EACCES", syscall: "scandir"});
		vi.mocked(readdir).mockRejectedValueOnce(failure);

		const result = await loadTopics(root);

		expect(result.topics).toEqual([]);
		expect(result.coverageFailures).toEqual([
			expect.objectContaining({
				path: join(root, "_topics"),
				operation: "readdir",
				reason: "EACCES: scandir",
			}),
		]);
	});

	it("reports complete coverage for a readable empty topic set", async () => {
		const result = await loadTopics(root);

		expect(result.topics).toEqual([]);
		expect(result.coverageFailures).toEqual([]);
	});

	it("records a missing AIDB root as a corpus load failure", async () => {
		await rm(root, {recursive: true, force: true});

		const result = await loadTopics(root);

		expect(result.topics).toEqual([]);
		expect(result.coverageFailures).toEqual([
			expect.objectContaining({path: root, operation: "readdir"}),
		]);
	});

	it("fails closed for an unrecognized topic coverage operation", () => {
		const unrecognizedFailure = {
			path: join(root, "_topics", "home.md"),
			operation: "unexpected",
			reason: "unexpected operation",
		} as unknown as CorpusCoverageFailure;

		expect(isTopicCoverageFailureForSlug(unrecognizedFailure, root, "home")).toBe(true);
	});

	it("reports a root replaced with an id differing only past MAX_SAFE_INTEGER during topic scan", async () => {
		const firstId = 6917529027654773621n;
		const secondId = 6917529027654773622n;
		await rm(join(root, "_topics"), {recursive: true, force: true});
		let rootReads = 0;
		vi.mocked(stat).mockImplementation((async (...args: Parameters<typeof nativeFs.stat>) => {
			const info = await nativeFs.stat(...args);
			if (args[0] !== root) return info;
			rootReads += 1;
			const inode = rootReads === 1 ? firstId : secondId;
			return Object.assign(info, {ino: typeof info.ino === "bigint" ? inode : Number(inode)}) as Stats | BigIntStats;
		}) as typeof stat);
		try {
			const result = await loadTopics(root);
			expect(result.coverageFailures).toEqual([
				expect.objectContaining({path: root, operation: "readdir", reason: "corpus root changed during topic scan"}),
			]);
		} finally {
			vi.mocked(stat).mockImplementation(nativeFs.stat);
		}
	});
});
