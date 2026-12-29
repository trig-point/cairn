import {createHash} from "node:crypto";
import {chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile} from "node:fs/promises";
import filesystem from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {splitFrontmatter} from "@cairn/core";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {clearCorpusCache} from "./corpus.ts";
import {WriteError} from "./errors.ts";
import {promoteInbox, publishTopic} from "./inbox-publisher.ts";
import {aidbProposeTopic, publishDocumentTopics, titleFromSlug} from "./propose-topic.ts";
import {aidbUpdate} from "./update.ts";
import {aidbWrite, type WriteRequest} from "./write.ts";
import {topicProposalSuccessText} from "./write-forwarding.ts";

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

describe("new topics with the approval switched off", () => {
	const DOC = "_global/personal/finance/2026-07-05-macro-note.md";
	const OTHER = "_global/personal/finance/2026-07-05-other-note.md";
	const SECRET = "gh" + "p_" + "a".repeat(36);
	const EXPIRED = {remainingMs: () => 0};
	const topicPath = (slug: string) => join(root, "_topics", `${slug}.md`);
	const read = (rel: string) => readFile(join(root, ...rel.split("/")), "utf8").catch(() => null);

	beforeEach(() => {
		process.env.CAIRN_CORPUS_WRITE_LOCK_DB = join(root, "corpus-write-lock.db");
	});
	afterEach(() => {
		delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
	});

	async function admission(): Promise<NonNullable<WriteRequest["directPublish"]>> {
		const real = await realpath(root);
		const {dev, ino} = await stat(real, {bigint: true});
		return {root: real, identity: {dev, ino}};
	}

	async function write(relativePath: string, topics: string[], overrides: Partial<WriteRequest> = {}) {
		return aidbWrite({relativePath, content: "# Macro note", source: "mcp:x", topics, create: true, aidbRoot: root, now: NOW,
			directPublish: await admission(), ...overrides});
	}

	async function propose(seedDocs: string[], overrides: {title?: string; description?: string} = {}) {
		return aidbProposeTopic({slug: "macro", title: "Macro", seedDocs, source: "mcp:x", aidbRoot: root, now: NOW,
			directPublish: await admission(), ...overrides});
	}

	const table = [false, true].flatMap((off) => ([["new", ["macro"]], ["existing", ["home"]], ["both", ["macro", "home"]]] as const)
		.map(([kind, topics]) => ({off, kind, topics: [...topics]})));

	it.each(table)("writes a document with topics ($kind), approval switched off: $off", async ({off, topics}) => {
		await seedTopic("home", "Home");
		await write(DOC, topics, off ? {} : {directPublish: undefined});
		expect(await read(DOC) !== null).toBe(off);
		if (topics.includes("macro")) {
			expect(await read("_topics/macro.md") !== null).toBe(off);
			expect(await read("_inbox/_topics/macro.md") !== null).toBe(!off);
		}
		if (topics.includes("home")) expect((await read("_topics/home.md"))?.includes(DOC)).toBe(off);
		if (off) expect(await read("_topics/macro.md") ?? "").not.toMatch(/inbox_|trust:/u);
	});

	it("publishes a new topic from an update too", async () => {
		await write(DOC, []);
		await aidbUpdate({relativePath: DOC, mode: "append_section", section: "Macro note", content: "x", source: "mcp:x", topics: ["macro"],
			create: true, aidbRoot: root, now: NOW, directPublish: await admission()});
		expect(await read("_topics/macro.md")).toContain(DOC);
	});

	it("says what is live when a new topic fails, and the named proposal repeats it", async () => {
		const result = await write(DOC, ["macro"], {deadline: EXPIRED, content: "# Macro note"});
		expect(await read(DOC)).not.toBeNull();
		expect(await read("_topics/macro.md")).toBeNull();
		expect(result.topicWarning).toContain(`The document is live at ${DOC}. Topic "macro": [DEADLINE_EXCEEDED]`);
		expect(result.topicWarning).toContain(`Repeat with aidb_propose_topic: slug "macro", title "Macro", seed_docs ["${DOC}"].`);
		await propose([DOC], {title: "Macro"});
		expect(await read("_topics/macro.md")).toContain(DOC);
	});

	it("names an update as the repeat for an existing topic, and it adds the document", async () => {
		await seedTopic("home", "Home");
		const result = await write(DOC, ["home"], {deadline: EXPIRED, content: "# Macro note"});
		expect(result.topicWarning).toContain(`Repeat with aidb_update of ${DOC}: mode "replace", content the document's current body without frontmatter, expected_sha256 from aidb_get, and topics ["home"].`);
		expect(await read("_topics/home.md")).not.toContain(DOC);
		const live = await read(DOC) ?? "";
		await aidbUpdate({relativePath: DOC, mode: "replace", content: splitFrontmatter(live).body, source: "mcp:x", topics: ["home"],
			expectedSha256: createHash("sha256").update(live, "utf8").digest("hex"), aidbRoot: root, now: NOW, directPublish: await admission()});
		expect(await read("_topics/home.md")).toContain(DOC);
	});

	it("refuses a proposal with no live document and names the ones it leaves out", async () => {
		await expect(propose([OTHER])).rejects.toThrow("Name at least one live document in seed_docs, or write the document with create:true.");
		expect(await read("_topics/macro.md")).toBeNull();
		await write(DOC, []);
		const result = await propose([DOC, OTHER]);
		expect(topicProposalSuccessText(result)).toContain(`Left out, not found: ${OTHER}.`);
		expect(await read("_topics/macro.md")).not.toContain(OTHER);
	});

	it("publishes over a waiting proposal, keeps it and refuses to promote it", async () => {
		await aidbProposeTopic({slug: "macro", title: "Macro", source: "mcp:q", aidbRoot: root, now: NOW});
		const waiting = await read("_inbox/_topics/macro.md");
		await write(DOC, []);
		expect((await propose([DOC])).topicWarning).toContain("A proposal for this topic still waits at _inbox/_topics/macro.md.");
		const live = await read("_topics/macro.md");
		const real = await realpath(root);
		await expect(promoteInbox(real, join(real, "_inbox", "_topics", "macro.md"))).rejects.toThrow();
		expect(await read("_topics/macro.md")).toBe(live);
		expect(await read("_inbox/_topics/macro.md")).toBe(waiting);
	});

	it("keeps both documents when two writers create the same topic at once", async () => {
		await Promise.all([write(DOC, ["macro"]), write(OTHER, ["macro"])]);
		const topic = await read("_topics/macro.md");
		expect(topic).toContain(DOC);
		expect(topic).toContain(OTHER);
	});

	it("writes nothing to a topic file it cannot read and says so", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(topicPath("macro"), "# not a manifest\n", "utf8");
		await expect(write(DOC, ["macro"])).rejects.toMatchObject({code: "CORPUS_INCOMPLETE"});
		expect(await read("_topics/macro.md")).toBe("# not a manifest\n");
	});

	it.each([["title", {title: SECRET}], ["text", {description: SECRET}]])("refuses a proposal with a secret in its %s", async (_name, overrides) => {
		await write(DOC, []);
		await expect(propose([DOC], overrides)).rejects.toMatchObject({code: "SECRET_DETECTED"});
		expect(await read("_topics/macro.md")).toBeNull();
	});

	it.each([false, true])("adds nothing to a topic whose text holds a secret, approval switched off: %s", async (off) => {
		await seedTopic("home", "Home");
		const held = `${await read("_topics/home.md")}${SECRET}\n`;
		await writeFile(topicPath("home"), held, "utf8");
		if (off) {
			await expect(write(DOC, ["home"])).rejects.toMatchObject({code: "SECRET_DETECTED",
				message: 'Nothing was written: topic "home" holds secret-like text. The document can be written without this topic.'});
			expect(await read(DOC)).toBeNull();
		} else {
			const staged = await write(DOC, ["home"], {directPublish: undefined});
			const real = await realpath(root);
			const promoted = await promoteInbox(real, join(real, ...staged.stagedRelativePath.split("/")));
			expect(promoted.topics.failed).toEqual(["home"]);
		}
		expect(await read("_topics/home.md")).toBe(held);
	});

	it.each([false, true])("handles a handoff's name by the switch, approval switched off: %s", async (off) => {
		const rel = "_global/personal/cairn/handoffs/2026-07-05-note-handoff.md";
		const attempt = write(rel, [], off ? {} : {directPublish: undefined});
		if (off) await expect(attempt).rejects.toThrow("create_handoff");
		else await expect(attempt).rejects.toThrow(/violates the AIDB conventions/u);
	});

	function failLookup(method: "stat" | "open" | "rename" | "readFile", matches: (path: string) => boolean): void {
		const original = filesystem[method] as (...args: unknown[]) => Promise<never>;
		vi.spyOn(filesystem, method).mockImplementation(async (...args: unknown[]) => {
			if (matches(String(method === "rename" ? args[1] : args[0]))) throw Object.assign(new Error("refused"), {code: "EACCES"});
			return original(...args);
		});
		syncBuiltinESMExports();
	}

	it("still answers for the live document when the topic lookup after a failure throws", async () => {
		failLookup("readFile", (path) => path.endsWith(join("_topics", "macro.md")));
		const result = await write(DOC, ["macro"], {deadline: EXPIRED});
		expect(result.topicWarning).toContain('Could not read topic "macro" to see whether the document is in it (EACCES)');
		expect(await read(DOC)).not.toBeNull();
	});

	it.each(["write", "proposal"])("says a live topic is live when the waiting proposal cannot be looked up, from a %s", async (from) => {
		if (from === "proposal") await write(DOC, []);
		failLookup("stat", (path) => path.endsWith(join("_inbox", "_topics", "macro.md")));
		const result = from === "write" ? await write(DOC, ["macro"]) : await propose([DOC]);
		expect(result.topicWarning).toContain("Could not check whether a proposal still waits");
		expect(result.topicWarning).not.toContain("not in topic");
		expect(await read("_topics/macro.md")).toContain(DOC);
	});

	it.skipIf(POSIX_PERMISSION_SKIP)("says a topic may have been published when its save is unconfirmed", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		failLookup("open", (path) => path.endsWith(join("/", "_topics")));
		const result = await write(DOC, ["macro"]);
		expect(result.topicWarning).toContain('Topic "macro": The save is unconfirmed: it may have been published. Topic "macro" lists the document');
		expect(result.topicWarning).not.toContain("not in topic");
	});

	it("holds a new topic of a document to the admitted root", async () => {
		await write(DOC, []);
		const warnings: string[] = [];
		const real = await realpath(root);
		await publishDocumentTopics(real, DOC, ["macro"], ["macro"], {admission: {root: real, identity: {dev: 0n, ino: 0n}}, published: () => undefined, failed: () => undefined}, warnings);
		expect(warnings.join()).toContain("[ESCAPES_ROOT]");
		expect(await read("_topics/macro.md")).toBeNull();
	});

	it("says a proposal's title was not used when the topic was there already", async () => {
		await write(DOC, []);
		// Another writer creates the topic after this proposal saw none, before it takes the lock.
		const original = filesystem.stat;
		vi.spyOn(filesystem, "stat").mockImplementation((async (path: string) => {
			if (path.endsWith(DOC.split("/").at(-1) ?? DOC) && await read("_topics/macro.md") === null) await seedTopic("macro", "First");
			return original(path);
		}) as never);
		syncBuiltinESMExports();
		const result = await propose([DOC], {title: "Second"});
		expect(result.topicWarning).toContain("The topic was there already; the documents were added, title and description were not used.");
		expect(await read("_topics/macro.md")).toContain("title: First");
	});

	const auditFor = (stderr: {mock: {calls: unknown[][]}}, requested: string) =>
		stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(`"requested":"${requested}"`));

	it("names a proposal's audit line after the trimmed slug", async () => {
		await write(DOC, []);
		const stderr = vi.spyOn(process.stderr, "write");
		await aidbProposeTopic({slug: " macro ", title: "Macro", seedDocs: [DOC], source: "mcp:x", aidbRoot: root, now: NOW, directPublish: await admission()});
		await expect(aidbProposeTopic({slug: " macro ", title: "Macro", source: "mcp:x", aidbRoot: root, now: NOW, directPublish: await admission()})).rejects.toThrow();
		expect(auditFor(stderr, "_topics/macro.md")).toHaveLength(2);
	});

	it("writes no audit line for a topic that already listed the document", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(topicPath("home"), `---\ntitle: Home\ndocs:\n  - ${DOC}\ntickets: []\n---\n`, "utf8");
		const stderr = vi.spyOn(process.stderr, "write");
		await write(DOC, ["home"]);
		expect(auditFor(stderr, "_topics/home.md")).toEqual([]);
	});

	it("records the cause of a topic that failed and still adds the others", async () => {
		await seedTopic("home", "Home");
		await seedTopic("work", "Work");
		failLookup("rename", (path) => path.endsWith(join("_topics", "home.md")));
		const stderr = vi.spyOn(process.stderr, "write");
		const result = await write(DOC, ["home", "work"]);
		expect(result.topicWarning).toContain('Topic "home": [IO_ERROR] It is not in topic "home".');
		expect(await read("_topics/work.md")).toContain(DOC);
		const [line] = auditFor(stderr, "_topics/home.md");
		expect(line).toContain('"outcome":"topic-membership-failed"');
		expect(line).toContain("refused");
	});

	it("adds the second writer's document when its publication finds the topic made", async () => {
		await write(DOC, []);
		await write(OTHER, []);
		const real = await realpath(root);
		const publish = (doc: string) => publishTopic(real, "macro", [doc], {seed: {title: "Macro", body: ""}, reportReleaseFailure: () => undefined});
		expect((await publish(DOC)).kind).toBe("create");
		expect((await publish(OTHER)).kind).toBe("add");
		expect(await read("_topics/macro.md")).toContain(DOC);
		expect(await read("_topics/macro.md")).toContain(OTHER);
	});

	it("refuses to write over a topic file that cannot be read", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(topicPath("macro"), "# not a manifest\n", "utf8");
		await expect(publishTopic(await realpath(root), "macro", [DOC], {reportReleaseFailure: () => undefined}))
			.rejects.toThrow("_topics/macro.md could not be read. Nothing was written to it.");
		expect(await read("_topics/macro.md")).toBe("# not a manifest\n");
	});

	it("keeps order, colour and archived when it adds a document", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(topicPath("home"), "---\ntitle: Home\ndocs: []\ntickets: []\norder: 3\ncolor: '#123456'\narchived: true\n---\nbody\n", "utf8");
		await write(DOC, ["home"]);
		const topic = await read("_topics/home.md");
		for (const kept of ["order: 3", "#123456", "archived: true", "body", DOC]) expect(topic).toContain(kept);
	});

	it("gives up on a held topic lock when the deadline leaves no wait", async () => {
		await write(DOC, []);
		const real = await realpath(root);
		// Another process holds the lock database, as a second publisher would.
		const holder = new DatabaseSync(join(root, "corpus-write-lock.db"));
		holder.exec("BEGIN IMMEDIATE");
		try {
			await expect(publishTopic(real, "macro", [DOC], {seed: {title: "Macro", body: ""}, deadline: {remainingMs: () => 100},
				reportReleaseFailure: () => undefined})).rejects.toMatchObject({code: "DEADLINE_EXCEEDED"});
		} finally {
			holder.exec("ROLLBACK");
			holder.close();
		}
	});

	it("records an audit line for the topic it publishes", async () => {
		const stderr = vi.spyOn(process.stderr, "write");
		await write(DOC, ["macro"]);
		const lines = stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('"requested":"_topics/macro.md"'));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('"outcome":"published"');
	});
});
