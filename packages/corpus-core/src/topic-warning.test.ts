import {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import type {Corpus} from "./corpus.ts";
import type {VecIndex} from "./hybrid.ts";

const embedPassages = vi.fn<(texts: string[]) => Promise<Float32Array[] | null>>();
const getVecIndex = vi.fn<(corpus: Corpus) => Promise<VecIndex | null>>();
const withTimeout = vi.fn<(promise: Promise<unknown>, timeoutMs: number, label: string) => Promise<unknown>>(
	(promise) => promise,
);
vi.mock("./embed.ts", () => ({
	embedPassages: (texts: string[]) => embedPassages(texts),
	withTimeout: (promise: Promise<unknown>, timeoutMs: number, label: string) => withTimeout(promise, timeoutMs, label),
}));
vi.mock("./hybrid.ts", () => ({
	getVecIndex: (corpus: Corpus) => getVecIndex(corpus),
}));

const {aidbUpdate} = await import("./update.ts");
const {aidbWrite} = await import("./write.ts");
const {prependTopicWarning, topicWarningForStage} = await import("./topic-warning.ts");

let root: string;
const NOW = () => new Date("2026-08-13T12:00:00.000Z");

function vector(cosine: number): Float32Array {
	return Float32Array.from([cosine, Math.sqrt(Math.max(0, 1 - cosine * cosine))]);
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-mcp-topic-warning-"));
	await authorizeRoot(root);
	vi.clearAllMocks();
	withTimeout.mockImplementation((promise: Promise<unknown>) => promise);
	embedPassages.mockImplementation((texts: string[]) => Promise.resolve(texts.map(() => vector(1))));
	getVecIndex.mockImplementation((corpus: Corpus): Promise<VecIndex> => Promise.resolve({
		docs: corpus.docs,
		chunks: corpus.docs.map((_document, docIndex) => ({docIdx: docIndex, vec: vector(0.85), text: ""})),
	}));
});

afterEach(async () => {
	await rm(root, {recursive: true, force: true});
});

async function seedLive(relativePath: string, content: string): Promise<void> {
	const absolutePath = join(root, relativePath);
	await mkdir(dirname(absolutePath), {recursive: true});
	await writeFile(absolutePath, content, "utf8");
}

async function seedTopic(slug: string, title: string, documentPaths: string[]): Promise<void> {
	const topicDirectory = join(root, "_topics");
	await mkdir(topicDirectory, {recursive: true});
	const documentLines = documentPaths.map((documentPath) => `  - ${documentPath}`);
	const content = [
		"---",
		`title: ${title}`,
		"docs:",
		...documentLines,
		"tickets: []",
		"---",
		"",
	].join("\n");
	await writeFile(join(topicDirectory, `${slug}.md`), content, "utf8");
}

async function seedSuggestionCorpus(): Promise<void> {
	await seedLive("p/n1.md", "# Neighbour one\n\nbody");
	await seedLive("p/n2.md", "# Neighbour two\n\nbody");
	await seedTopic("home", "Home", ["p/n1.md", "p/n2.md"]);
}

function successText(result: {stagedRelativePath: string; bytesWritten: number; promotesTo: string; contentSha256: string}): string {
	return `Staged to ${result.stagedRelativePath} (${result.bytesWritten} bytes). Promote to ${result.promotesTo} to make it live. sha256=${result.contentSha256}.`;
}

describe("topicless write warnings", () => {
	it("warns after staging, keeps the file, and renders ranked suggestions plus the follow-up", async () => {
		await seedSuggestionCorpus();
		const result = await aidbWrite({
			relativePath: "p/pending.md",
			content: "# Pending\n\nnew document",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		await expect(readFile(result.absolutePath, "utf8")).resolves.toContain("# Pending");
		expect(result.topicWarning).toBeDefined();
		const toolText = prependTopicWarning(result.topicWarning, successText(result));
		expect(toolText.startsWith("WARNING: This document was staged with NO topics.")).toBe(true);
		expect(toolText).toContain("`home` | Home | confidence 0.850 | support 2");
		expect(toolText).toContain("exemplars: `p/n1.md`, `p/n2.md`");
		expect(toolText).toContain("Full assignable topic roster:");
		expect(toolText).toContain("Membership is many-to-many");
		expect(toolText).toContain("create: true");
		expect(toolText).toContain("aidb_propose_topic");
		expect(toolText).toContain('relative_path: "_inbox/p/pending.md"');
		expect(toolText.indexOf("Staged to _inbox/p/pending.md")).toBeGreaterThan(toolText.indexOf("Exact follow-up call:"));
	});

	it("keeps suggestions and the roster when a non-canonical manifest is present", async () => {
		await seedSuggestionCorpus();
		await writeFile(join(root, "_topics", ".!51184!billing-sync.md"), "", "utf8");

		const result = await aidbWrite({
			relativePath: "p/non-canonical-artifact.md",
			content: "# Non-canonical artifact",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toContain("`home` | Home | confidence 0.850 | support 2");
		expect(result.topicWarning).toContain("Full assignable topic roster:");
		expect(result.topicWarning).toContain("`home` | Home");
		expect(result.topicWarning).not.toContain("unavailable because the corpus had incomplete coverage");
	});

	it("returns the existing success result without warning or embedding when topics are assigned", async () => {
		await seedTopic("home", "Home", []);
		const result = await aidbWrite({
			relativePath: "p/assigned.md",
			content: "# Assigned",
			source: "mcp:test",
			topics: ["home"],
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toBeUndefined();
		expect(getVecIndex).not.toHaveBeenCalled();
		expect(embedPassages).not.toHaveBeenCalled();
	});

	it("reports unavailable suggestions and still prints the roster", async () => {
		await seedSuggestionCorpus();
		embedPassages.mockResolvedValueOnce(null);
		const result = await aidbWrite({
			relativePath: "p/unavailable.md",
			content: "# Unavailable",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		await expect(readFile(result.absolutePath, "utf8")).resolves.toContain("# Unavailable");
		expect(result.topicWarning).toContain("Ranked topic suggestions: unavailable.");
		expect(result.topicWarning).toContain("embedder did not produce a passage vector");
		expect(result.topicWarning).toContain("Full assignable topic roster:");
		expect(result.topicWarning).toContain("`home` | Home");
	});

	it("reports an index failure explicitly instead of rendering an empty success", async () => {
		await seedSuggestionCorpus();
		getVecIndex.mockRejectedValueOnce(new Error("index exploded"));
		const result = await aidbWrite({
			relativePath: "p/index-failure.md",
			content: "# Index failure",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toContain("index exploded");
		expect(result.topicWarning).toContain("Full assignable topic roster:");
	});

	it("redacts paths and filesystem diagnostics from topic warning failures", async () => {
		await seedSuggestionCorpus();
		const sentinelPath = join(root, "CAI-2073-cache-sentinel", "My Documents", "vec-index");
		const rawError = new Error(`EACCES: permission denied, mkdir '${sentinelPath}'`);
		getVecIndex.mockRejectedValueOnce(rawError);

		const result = await aidbWrite({
			relativePath: "p/sanitized-warning.md",
			content: "# Sanitized warning",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(rawError.message).toContain("CAI-2073-cache-sentinel");
		expect(result.topicWarning).toContain("Ranked topic suggestions: unavailable.");
		expect(result.topicWarning).toContain("because Filesystem operation failed.");
		expect(result.topicWarning).not.toContain("CAI-2073-cache-sentinel");
		expect(result.topicWarning).not.toContain("EACCES:");
	});

	it("returns the staged locator when total warning work times out", async () => {
		await seedSuggestionCorpus();
		let settleIndex: (value: VecIndex | null) => void = () => undefined;
		let markIndexCalled: () => void = () => undefined;
		const indexCallObserved = new Promise<void>((resolve) => {
			markIndexCalled = resolve;
		});
		getVecIndex.mockImplementationOnce(() => {
			markIndexCalled();
			return new Promise<VecIndex | null>((resolve) => {
				settleIndex = resolve;
			});
		});
		withTimeout.mockImplementation((promise: Promise<unknown>, timeoutMs: number, label: string) =>
			label === "topic warning" ? Promise.reject(new Error(`topic warning timed out after ${timeoutMs}ms`)) : promise,
		);

		const result = await aidbWrite({
			relativePath: "p/timed-out.md",
			content: "# Timed out",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});
		await indexCallObserved;
		settleIndex(null);
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(result.stagedRelativePath).toBe("_inbox/p/timed-out.md");
		expect(result.topicWarning).toContain("topic warning timed out");
		expect(result.topicWarning).toContain(result.stagedRelativePath);
	});

	it("lists the topics when the suggestions are not ready in time", async () => {
		await seedSuggestionCorpus();
		let expire: () => void = () => undefined;
		getVecIndex.mockImplementationOnce(() => {
			expire();
			return new Promise<VecIndex | null>(() => undefined);
		});
		withTimeout.mockImplementation((promise: Promise<unknown>, timeoutMs: number, label: string) =>
			label === "topic warning"
				? Promise.race([promise, new Promise((_resolve, reject) => {
					expire = () => reject(new Error(`topic warning timed out after ${timeoutMs}ms`));
				})])
				: promise,
		);

		const result = await aidbWrite({
			relativePath: "p/slow-suggestions.md",
			content: "# Slow suggestions",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toContain("Topic suggestions were not ready in time");
		expect(result.topicWarning).toContain("Full assignable topic roster:");
		expect(result.topicWarning).toContain("`home` | Home | 2 docs");
		expect(result.topicWarning).toContain('relative_path: "_inbox/p/slow-suggestions.md"');
	});

	it("marks the parsed roster partial when corpus coverage is incomplete", async () => {
		await seedSuggestionCorpus();
		await writeFile(join(root, "_topics", "broken.md"), "# not a topic manifest", "utf8");

		const result = await aidbWrite({
			relativePath: "p/incomplete-roster.md",
			content: "# Incomplete roster",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toContain("Full assignable topic roster (partial)");
		expect(result.topicWarning).toContain("coverage");
		expect(result.topicWarning).toContain("`home` | Home");
	});

	it("keeps suggestions and parsed topics visible when a canonical manifest fails", async () => {
		await seedSuggestionCorpus();
		await writeFile(join(root, "_topics", "broken-topic.md"), "# not a topic manifest", "utf8");

		const result = await aidbWrite({
			relativePath: "p/partial-roster.md",
			content: "# Partial roster",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toContain("Ranked topic suggestions:");
		expect(result.topicWarning).toContain("`home` | Home | confidence 0.850 | support 2");
		expect(result.topicWarning).toContain("Full assignable topic roster (partial)");
		expect(result.topicWarning).toContain("`home` | Home");
		expect(result.topicWarning).toContain("broken-topic.md");
		expect(result.topicWarning).toContain("topic manifest has no frontmatter");
	});

	it("marks the fallback roster partial when the staged file cannot be read", async () => {
		await seedSuggestionCorpus();
		await writeFile(join(root, "_topics", "broken.md"), "# not a topic manifest", "utf8");

		const warning = await topicWarningForStage({
			stage: {
				absolutePath: join(root, "_inbox", "missing.md"),
				stagedRelativePath: "_inbox/missing.md",
				promotesTo: "missing.md",
			},
			aidbRoot: root,
		});

		expect(warning).toContain("Full assignable topic roster (partial)");
		expect(warning).toContain("coverage");
		expect(warning).toContain("`home` | Home");
	});

	it("redacts the corpus root and absolute staged path from a read failure warning", async () => {
		const missingStagePath = join(root, "_inbox", "missing.md");
		await rm(missingStagePath, {force: true});

		const warning = await topicWarningForStage({
			stage: {
				absolutePath: missingStagePath,
				stagedRelativePath: "_inbox/missing.md",
				promotesTo: "missing.md",
			},
			aidbRoot: root,
		});

		expect(warning).toContain("[UNAVAILABLE readFile] _inbox/missing.md:");
		expect(warning).not.toContain(root);
		expect(warning).not.toMatch(/(?:^|[\s('"`])\/[^\s'"`]*/);
	});
});

describe("topicless update warnings", () => {
	it("gives aidb_update the same warning after staging the revision", async () => {
		await seedSuggestionCorpus();
		await seedLive("p/target.md", "# Target\n\nold body");
		const result = await aidbUpdate({
			relativePath: "p/target.md",
			mode: "replace",
			content: "# Target\n\nnew body",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		await expect(readFile(result.absolutePath, "utf8")).resolves.toContain("new body");
		expect(result.topicWarning).toContain("This document was staged with NO topics");
		expect(result.topicWarning).toContain('relative_path: "_inbox/p/target.md"');
		expect(result.topicWarning).toContain("`home` | Home | confidence 0.850 | support 2");
	});

	it("does not warn when the live document already belongs to a topic manifest", async () => {
		await seedLive("p/categorized.md", "# Categorized\n\nold body");
		await seedTopic("home", "Home", ["p/categorized.md"]);

		const result = await aidbUpdate({
			relativePath: "p/categorized.md",
			mode: "replace",
			content: "# Categorized\n\nnew body",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toBeUndefined();
		expect(getVecIndex).not.toHaveBeenCalled();
	});
});
