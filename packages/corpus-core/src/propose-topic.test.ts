import {chmod, mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import filesystem from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {clearCorpusCache} from "./corpus.ts";
import {WriteError} from "./errors.ts";
import {aidbProposeTopic, titleFromSlug} from "./propose-topic.ts";
import {aidbWrite} from "./write.ts";

let root: string;
const NOW = () => new Date("2026-05-23T12:00:00.000Z");
const POSIX_PERMISSION_SKIP = process.platform === "win32";
const POSIX_PERMISSION_SKIP_SUFFIX = POSIX_PERMISSION_SKIP
	? " (Windows does not enforce POSIX chmod permissions)"
	: "";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-mcp-propose-"));
	await authorizeRoot(root);
	clearCorpusCache();
});
afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	await rm(root, {recursive: true, force: true});
	clearCorpusCache();
});

async function seedTopic(slug: string, title: string): Promise<void> {
	await mkdir(join(root, "_topics"), {recursive: true});
	const content = ["---", `title: ${title}`, "docs: []", "tickets: []", "---", ""].join("\n");
	await writeFile(join(root, "_topics", `${slug}.md`), content, "utf8");
}

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await fn();
	} catch (e) {
		return e instanceof WriteError ? e.code : "OTHER";
	}
	return undefined;
}

describe("titleFromSlug", () => {
	it("humanizes a kebab slug", () => {
		expect(titleFromSlug("macro-economics")).toBe("Macro Economics");
		expect(titleFromSlug("politics")).toBe("Politics");
	});
});

describe("aidbProposeTopic", () => {
	it("refuses topic seeds in the reserved knowledge folder in any case", async () => {
		for (const directory of ["_knowledge", "_Knowledge", "_KNOWLEDGE"]) {
			await expect(aidbProposeTopic({slug: "example", title: "Example", seedDocs: [`${directory}/record.md`],
				source: "mcp:test", aidbRoot: root, now: NOW})).rejects.toMatchObject({
				code: "INVALID_PATH", message: "_knowledge/ is reserved for the knowledge log",
			});
		}
	});

	it("refuses to drop a seed added after reading a staged topic manifest", async () => {
		const propose = (seed: string) => aidbProposeTopic({slug: "race", title: "Race", seedDocs: [seed], source: "mcp:test", aidbRoot: root});
		const {absolutePath} = await propose("initial.md");
		const read = filesystem.readFile;
		const intercept = vi.spyOn(filesystem, "readFile").mockImplementation(async (...args) => {
			const bytes = await read(...args);
			if (args[0] === absolutePath) {
				intercept.mockRestore();
				syncBuiltinESMExports();
				await propose("interleaved.md");
			}
			return bytes;
		});
		syncBuiltinESMExports();

		await expect(propose("retry.md")).rejects.toMatchObject({code: "STAGED_DOC_CONFLICT"});
		expect(await readFile(absolutePath, "utf8")).toContain("- interleaved.md");
		await propose("retry.md");
		const manifest = await readFile(absolutePath, "utf8");
		for (const seed of ["initial.md", "interleaved.md", "retry.md"]) expect(manifest).toContain(`- ${seed}`);
	});

	it("returns the staged document when its topic proposal conflicts", async () => {
		const propose = await aidbProposeTopic({slug: "race", title: "Race", seedDocs: ["initial.md"], source: "mcp:test", aidbRoot: root});
		const relativePath = "_global/personal/test/race-note.md";
		const read = filesystem.readFile;
		const competing = Buffer.from("---\ntitle: Race\ndocs: [initial.md, competing.md]\ntickets: []\n---\n");
		const intercept = vi.spyOn(filesystem, "readFile").mockImplementation(async (...args) => {
			const bytes = await read(...args);
			if (args[0] === propose.absolutePath) {
				intercept.mockRestore();
				syncBuiltinESMExports();
				await writeFile(propose.absolutePath, competing);
			}
			return bytes;
		});
		syncBuiltinESMExports();
		const result = await aidbWrite({relativePath, content: "# Saved document\n", source: "mcp:test", aidbRoot: root, topics: ["race"], create: true});
		expect(result.topicWarning).toContain(`[STAGED_DOC_CONFLICT] The document was staged. Check topic "race" and retry its proposal with "${relativePath}" as a seed.`);
		expect(await readFile(result.absolutePath, "utf8")).toContain("# Saved document");
		expect(await readFile(propose.absolutePath)).toEqual(competing);
	});

	it("keeps the success audit distinct from a topic lock release failure", async () => {
		const exec: (this: DatabaseSync, sql: string) => void = Reflect.get(DatabaseSync.prototype, "exec");
		vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
			exec.call(this, sql);
			if (sql === "COMMIT") throw new Error("lock release failed after commit");
		});
		const audit = vi.spyOn(process.stderr, "write");
		const topic = await aidbProposeTopic({slug: "release", title: "Release", source: "mcp:test", aidbRoot: root});
		const entries = audit.mock.calls.flatMap<unknown>(([line]) => {
			const prefix = "[cairn-mcp audit] ";
			return typeof line === "string" && line.startsWith(prefix) ? [JSON.parse(line.slice(prefix.length)) as unknown] : [];
		});
		expect(entries).toEqual([
			expect.objectContaining({outcome: "lock-release-failed", resolved: null}),
			expect.objectContaining({outcome: "created", resolved: topic.absolutePath, sha256: topic.contentSha256}),
		]);
	});
	it("stages a _topics/<slug>.md manifest into _inbox marked create-topic", async () => {
		const res = await aidbProposeTopic({
			slug: "macroeconomics",
			title: "Macroeconomics",
			description: "The geopolitics of money.",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		expect(res.promotesTo).toBe("_topics/macroeconomics.md");
		expect(res.stagedRelativePath).toBe("_inbox/_topics/macroeconomics.md");

		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_op: create-topic");
		expect(onDisk).toContain("trust: untrusted");
		expect(onDisk).toContain("title: Macroeconomics");
		expect(onDisk).toContain("The geopolitics of money.");
	});

	it("seeds the docs list with the given live-tree paths", async () => {
		const res = await aidbProposeTopic({
			slug: "finance",
			title: "Finance",
			seedDocs: ["_global/personal/finance/2026-07-05-note.md"],
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("- _global/personal/finance/2026-07-05-note.md");
	});

	it("rejects a non-canonical slug", async () => {
		expect(
			await code(() => aidbProposeTopic({slug: "Macro Econ", title: "X", source: "mcp:x", aidbRoot: root, now: NOW})),
		).toBe("INVALID_TOPIC_SLUG");
	});

	it("rejects an empty title", async () => {
		expect(
			await code(() => aidbProposeTopic({slug: "finance", title: "   ", source: "mcp:x", aidbRoot: root, now: NOW})),
		).toBe("INVALID_TOPIC_TITLE");
	});

	it("rejects proposing a slug that already exists", async () => {
		await seedTopic("politics", "Politics");
		expect(
			await code(() => aidbProposeTopic({slug: "politics", title: "Politics", source: "mcp:x", aidbRoot: root, now: NOW})),
		).toBe("TOPIC_EXISTS");
	});

	it("returns TOPIC_EXISTS when a known topic has an unrelated malformed manifest", async () => {
		await seedTopic("politics", "Politics");
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		expect(
			await code(() => aidbProposeTopic({slug: "politics", title: "Politics", source: "mcp:x", aidbRoot: root, now: NOW})),
		).toBe("TOPIC_EXISTS");
	});

	it("mints an absent topic despite an unrelated malformed manifest", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		const result = await aidbProposeTopic({
			slug: "politics",
			title: "Politics",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.promotesTo).toBe("_topics/politics.md");
		expect(await readFile(result.absolutePath, "utf8")).toContain("title: Politics");
	});

	it("refuses to mint when the requested canonical manifest is malformed", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		let message = "";
		try {
			await aidbProposeTopic({slug: "in-progress", title: "In Progress", source: "mcp:x", aidbRoot: root, now: NOW});
		} catch (error) {
			expect(error).toBeInstanceOf(WriteError);
			expect((error as WriteError).code).toBe("CORPUS_INCOMPLETE");
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).not.toContain(root);
		expect(message).toContain("_topics/in-progress.md");
		await expect(readFile(join(root, "_inbox", "_topics", "in-progress.md"), "utf8")).rejects.toThrow();
	});

	it(`refuses to mint when the topic directory is unreadable${POSIX_PERMISSION_SKIP_SUFFIX}`, {skip: POSIX_PERMISSION_SKIP}, async () => {
		const topicsPath = join(root, "_topics");
		await mkdir(topicsPath, {recursive: true});
		await chmod(topicsPath, 0);

		try {
			expect(
				await code(() =>
					aidbProposeTopic({slug: "finance", title: "Finance", source: "mcp:x", aidbRoot: root, now: NOW}),
				),
			).toBe("CORPUS_INCOMPLETE");
			await expect(readFile(join(root, "_inbox", "_topics", "finance.md"), "utf8")).rejects.toThrow();
		} finally {
			await chmod(topicsPath, 0o755);
		}
	});

	it("rejects a seed doc that points into _inbox/ or _topics/ (never a dangling ref)", async () => {
		expect(
			await code(() =>
				aidbProposeTopic({
					slug: "finance",
					title: "Finance",
					seedDocs: ["_inbox/_global/x.md"],
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("INVALID_PATH");
		expect(
			await code(() =>
				aidbProposeTopic({slug: "finance", title: "Finance", seedDocs: ["_topics/x.md"], source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("INVALID_PATH");
	});
});

describe("aidbWrite create:true (mint unknown topic)", () => {
	const REL = "_global/personal/finance/2026-07-05-macro-note.md";

	it("mints an unknown slug as a proposed topic seeded with the doc", async () => {
		const res = await aidbWrite({
			relativePath: REL,
			content: "# Macro note",
			source: "mcp:x",
			topics: ["macroeconomics"],
			create: true,
			aidbRoot: root,
			now: NOW,
		});
		// the doc records the membership so it joins the topic on promote
		const docOnDisk = await readFile(res.absolutePath, "utf8");
		expect(docOnDisk).toContain("inbox_topics: macroeconomics");

		// a proposed topic manifest was staged, seeded with the doc's LIVE path
		const topicOnDisk = await readFile(join(root, "_inbox", "_topics", "macroeconomics.md"), "utf8");
		expect(topicOnDisk).toContain("inbox_op: create-topic");
		expect(topicOnDisk).toContain(`- ${REL}`);
		expect(topicOnDisk).toContain("title: Macroeconomics");
	});

	it("still rejects an unknown slug without create:true (with a mint hint)", async () => {
		let message = "";
		try {
			await aidbWrite({relativePath: REL, content: "# X", source: "mcp:x", topics: ["macroeconomics"], aidbRoot: root, now: NOW});
		} catch (e) {
			expect((e as WriteError).code).toBe("UNKNOWN_TOPIC");
			message = (e as Error).message;
		}
		expect(message).toContain("create:true");
	});

	it("mixes known + minted: known membership kept, unknown minted", async () => {
		await seedTopic("politics", "Politics");
		const res = await aidbWrite({
			relativePath: REL,
			content: "# X",
			source: "mcp:x",
			topics: ["politics", "macroeconomics"],
			create: true,
			aidbRoot: root,
			now: NOW,
		});
		const docOnDisk = await readFile(res.absolutePath, "utf8");
		expect(docOnDisk).toContain("inbox_topics: politics, macroeconomics");
		// only the unknown one is minted
		const topicOnDisk = await readFile(join(root, "_inbox", "_topics", "macroeconomics.md"), "utf8");
		expect(topicOnDisk).toContain("inbox_op: create-topic");
	});

	it("bulk assignment: a 2nd doc proposing the same new topic succeeds and UNIONS its seed", async () => {
		const relA = "_global/personal/finance/2026-07-05-a.md";
		const relB = "_global/personal/finance/2026-07-05-b.md";
		const first = await aidbWrite({relativePath: relA, content: "# A", source: "mcp:x", topics: ["macroeconomics"], create: true, aidbRoot: root, now: NOW});
		const second = await aidbWrite({relativePath: relB, content: "# B", source: "mcp:x", topics: ["macroeconomics"], create: true, aidbRoot: root, now: NOW});
		expect(await readFile(second.absolutePath, "utf8")).toContain("inbox_topics: macroeconomics");
		// the single staged manifest accumulates BOTH docs' live paths, so promoting
		// the docs before the topic can't lose the 2nd doc's membership.
		const topicOnDisk = await readFile(join(root, "_inbox", "_topics", "macroeconomics.md"), "utf8");
		expect(topicOnDisk).toContain(`- ${relA}`);
		expect(topicOnDisk).toContain(`- ${relB}`);
		expect(first.absolutePath).not.toBe(second.absolutePath);
	});

	it("does not orphan a topic proposal when the doc write fails (mint runs after the doc stages)", async () => {
		// first write stages the doc at REL
		await aidbWrite({relativePath: REL, content: "# X", source: "mcp:x", aidbRoot: root, now: NOW});
		// a create:true write to the SAME doc path fails (create-only): the topic
		// must NOT be minted, since minting runs only after the doc stages.
		await expect(
			aidbWrite({relativePath: REL, content: "# X2", source: "mcp:x", topics: ["orphan-topic"], create: true, aidbRoot: root, now: NOW}),
		).rejects.toMatchObject({code: "ALREADY_EXISTS"});
		await expect(readFile(join(root, "_inbox", "_topics", "orphan-topic.md"), "utf8")).rejects.toThrow();
	});

	it("rejects a non-canonical slug even under create:true", async () => {
		expect(
			await code(() =>
				aidbWrite({relativePath: REL, content: "# X", source: "mcp:x", topics: ["Macro Econ"], create: true, aidbRoot: root, now: NOW}),
			),
		).toBe("INVALID_TOPIC_SLUG");
	});
});
