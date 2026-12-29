import filesystem, {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {CORPUS_READER_MCP_CLIENT_NAME, SUGGEST_TOPICS_INTERNAL_READ} from "@cairn/contract";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {InMemoryTransport} from "@modelcontextprotocol/sdk/inMemory.js";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {docEmbedText, EMBED_CHARS} from "./chunk.ts";
import {clearCorpusCache, type Corpus} from "./corpus.ts";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import type {VecIndex} from "./hybrid.ts";

const embedPassages = vi.fn<(texts: string[]) => Promise<Float32Array[] | null>>();
const getVecIndex = vi.fn<(corpus: Corpus) => Promise<VecIndex | null>>();
vi.mock("./embed.ts", () => ({
	EMBED_DIM: 384,
	EMBED_MODEL_ID: "bge-small-en-v1.5",
	denseEnabled: () => true,
	denseUnavailableReason: () => null,
	embedPassages: (texts: string[]) => embedPassages(texts),
	embedQuery: () => Promise.resolve(null),
	withTimeout: <Value>(promise: Promise<Value>) => promise,
}));
vi.mock("./hybrid.ts", () => ({
	denseRank: () => Promise.resolve(null),
	getLastVecBuildStats: () => null,
	getVecIndex: (corpus: Corpus) => getVecIndex(corpus),
	rrfFuseScored: () => [],
}));

const {aidbUpdate} = await import("./update.ts");
const {aidbWrite} = await import("./write.ts");
const {registerCorpusTools} = await import("./register-tools.ts");
const {
	PENDING_TOPIC_SUGGESTIONS_LINE,
	TOPIC_WARNING_TIMEOUT_MS,
	prependTopicWarning,
	topicWarningForStage,
} = await import("./topic-warning.ts");
const {suggestTopicsForEmbedText, TOPIC_SUGGESTION_READER_WAIT_MS} = await import("./read.ts");

let root: string;
const NOW = () => new Date("2026-08-13T12:00:00.000Z");

function vector(cosine: number): Float32Array {
	return Float32Array.from([cosine, Math.sqrt(Math.max(0, 1 - cosine * cosine))]);
}

function responseText(response: unknown): string {
	const content = (response as {content?: {text?: string}[]}).content ?? [];
	return content.map((part) => part.text ?? "").join("\n");
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-mcp-topic-warning-"));
	await authorizeRoot(root);
	clearCorpusCache();
	vi.clearAllMocks();
	embedPassages.mockImplementation((texts: string[]) => Promise.resolve(texts.map(() => vector(1))));
	getVecIndex.mockImplementation((corpus: Corpus): Promise<VecIndex> => Promise.resolve({
		docs: corpus.docs,
		chunks: corpus.docs.map((_document, docIndex) => ({docIdx: docIndex, vec: vector(0.85), text: ""})),
	}));
});

afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	clearCorpusCache();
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

async function connectServer(
	deps: Partial<Parameters<typeof registerCorpusTools>[1]> = {},
	clientName = "topic-warning-test",
): Promise<Client> {
	const server = new McpServer({name: "cairn-aidb", version: "0.0.0+test"});
	registerCorpusTools(server, {
		buildHash: "test",
		buildTime: "test",
		resolveReadRoot: () => Promise.resolve({root, source: "canonical-authoring"}),
		...deps,
	});
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({name: clientName, version: "1"});
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return client;
}

describe("topicless write warnings in the writer", () => {
	it("warns after staging with the topic roster and placeholder line without loading corpus or model", async () => {
		await seedSuggestionCorpus();
		const readPaths: string[] = [];
		const originalReadFile = filesystem.readFile.bind(filesystem);
		vi.spyOn(filesystem, "readFile").mockImplementation((...args) => {
			const target = args[0];
			if (typeof target === "string" || target instanceof URL) readPaths.push(String(target));
			return originalReadFile(...args);
		});
		syncBuiltinESMExports();
		const result = await aidbWrite({
			relativePath: "p/pending.md",
			content: "# Pending\n\nnew document",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		await expect(originalReadFile(result.absolutePath, "utf8")).resolves.toContain("# Pending");
		expect(result.topicWarning).toBeDefined();
		const toolText = prependTopicWarning(result.topicWarning, successText(result));
		expect(toolText.startsWith("WARNING: This document was staged with NO topics.")).toBe(true);
		expect(toolText).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
		expect(toolText).toContain("Full assignable topic roster:");
		expect(toolText).toContain("`home` | Home | 2 docs");
		expect(toolText).toContain("Membership is many-to-many");
		expect(toolText).toContain("create: true");
		expect(toolText).toContain("aidb_propose_topic");
		expect(toolText).toContain('relative_path: "_inbox/p/pending.md"');
		expect(toolText.indexOf("Staged to _inbox/p/pending.md")).toBeGreaterThan(toolText.indexOf("Exact follow-up call:"));
		expect(readPaths.some((filePath) => filePath.includes("n1.md") || filePath.includes("n2.md"))).toBe(false);
		expect(getVecIndex).not.toHaveBeenCalled();
		expect(embedPassages).not.toHaveBeenCalled();
	});

	it("keeps the roster when a non-canonical manifest is present", async () => {
		await seedSuggestionCorpus();
		await writeFile(join(root, "_topics", ".!51184!billing-sync.md"), "", "utf8");

		const result = await aidbWrite({
			relativePath: "p/non-canonical-artifact.md",
			content: "# Non-canonical artifact",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
		expect(result.topicWarning).toContain("Full assignable topic roster:");
		expect(result.topicWarning).toContain("`home` | Home");
		expect(result.topicWarning).not.toContain("unavailable because the corpus had incomplete coverage");
		expect(getVecIndex).not.toHaveBeenCalled();
		expect(embedPassages).not.toHaveBeenCalled();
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

	it("marks the parsed roster partial when a canonical topic manifest fails", async () => {
		await seedSuggestionCorpus();
		await writeFile(join(root, "_topics", "broken-topic.md"), "# not a topic manifest", "utf8");

		const result = await aidbWrite({
			relativePath: "p/partial-roster.md",
			content: "# Partial roster",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});

		expect(result.topicWarning).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
		expect(result.topicWarning).toContain("Full assignable topic roster (partial)");
		expect(result.topicWarning).toContain("`home` | Home");
		expect(result.topicWarning).toContain("broken-topic.md");
		expect(result.topicWarning).toContain("topic manifest has no frontmatter");
	});

	it("marks the fallback roster partial when the staged file cannot be read without loading corpus or model", async () => {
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
		expect(warning).not.toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
		expect(getVecIndex).not.toHaveBeenCalled();
		expect(embedPassages).not.toHaveBeenCalled();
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

	it("returns the staged locator with a topic-list timeout notice and placeholder line after 5 s", async () => {
		await seedSuggestionCorpus();
		const stagedPath = join(root, "_inbox", "p", "hanging-topics.md");
		await mkdir(dirname(stagedPath), {recursive: true});
		await writeFile(stagedPath, "# Hanging topics\n\nBody.\n", "utf8");
		vi.useFakeTimers();
		const originalReaddir = filesystem.readdir.bind(filesystem);
		let markTopicsStalled: () => void = () => undefined;
		const topicsStalled = new Promise<void>((resolve) => { markTopicsStalled = resolve; });
		vi.spyOn(filesystem, "readdir").mockImplementation((...args) => {
			const target = args[0];
			if ((typeof target === "string" || target instanceof URL) && String(target).endsWith("_topics")) {
				markTopicsStalled();
				return new Promise(() => undefined);
			}
			return originalReaddir(...args);
		});
		syncBuiltinESMExports();

		const pendingWarning = topicWarningForStage({
			stage: {
				absolutePath: stagedPath,
				stagedRelativePath: "_inbox/p/hanging-topics.md",
				promotesTo: "p/hanging-topics.md",
			},
			aidbRoot: root,
		});
		await topicsStalled;
		await vi.advanceTimersByTimeAsync(TOPIC_WARNING_TIMEOUT_MS);
		const warning = await pendingWarning;

		expect(warning).not.toBeNull();
		expect(warning).toContain("_inbox/p/hanging-topics.md");
		expect(warning).toContain("the topic list was not ready in time");
		expect(warning).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
		expect(getVecIndex).not.toHaveBeenCalled();
		expect(embedPassages).not.toHaveBeenCalled();
	});

	it("gives aidb_update the same placeholder warning after staging and skips categorized docs", async () => {
		await seedSuggestionCorpus();
		await seedLive("p/target.md", "# Target\n\nold body");
		const updated = await aidbUpdate({
			relativePath: "p/target.md",
			mode: "replace",
			content: "# Target\n\nnew body",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});
		await expect(readFile(updated.absolutePath, "utf8")).resolves.toContain("new body");
		expect(updated.topicWarning).toContain("This document was staged with NO topics");
		expect(updated.topicWarning).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
		expect(updated.topicWarning).toContain('relative_path: "_inbox/p/target.md"');
		expect(getVecIndex).not.toHaveBeenCalled();
		expect(embedPassages).not.toHaveBeenCalled();

		await seedLive("p/categorized.md", "# Categorized\n\nold body");
		await seedTopic("home", "Home", ["p/categorized.md"]);
		const categorized = await aidbUpdate({
			relativePath: "p/categorized.md",
			mode: "replace",
			content: "# Categorized\n\nnew body",
			source: "mcp:test",
			aidbRoot: root,
			now: NOW,
		});
		expect(categorized.topicWarning).toBeUndefined();
		expect(getVecIndex).not.toHaveBeenCalled();
	});
});

describe("post-write topic suggestions from the warm reader", () => {
	it("replaces the placeholder with ranked reader suggestions and sends only docEmbedText capped at EMBED_CHARS", async () => {
		await seedSuggestionCorpus();
		vi.stubEnv("AIDB_ROOT", root);
		const readerClient = await connectServer({}, CORPUS_READER_MCP_CLIENT_NAME);
		const forwardedCalls: {tool: string; args: Readonly<Record<string, unknown>>; options: unknown}[] = [];
		const agentClient = await connectServer({
			forwardRead: async (tool, args, options) => {
				forwardedCalls.push({tool, args, options});
				const answer = await readerClient.callTool({name: tool, arguments: {...args}});
				return {
					outcome: "forward",
					result: {
						content: [{type: "text", text: responseText(answer)}],
						...(answer.isError === true ? {isError: true as const} : {}),
					},
				};
			},
		});
		try {
			const longBody = `# Long note\n\n${"signal ".repeat(2000)}`;
			const expectedEmbedText = docEmbedText(longBody).slice(0, EMBED_CHARS);
			const result = await agentClient.callTool({
				name: "aidb_write",
				arguments: {relative_path: "p/long.md", content: longBody, source: "mcp:test"},
			});
			const text = responseText(result);
			expect(result.isError).toBeUndefined();
			expect(text).toContain("`home` | Home | confidence 0.850 | support 2 | exemplars: `p/n1.md`, `p/n2.md`");
			expect(text).not.toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
			expect(text).toContain("Full assignable topic roster:");
			expect(forwardedCalls).toEqual([{
				tool: SUGGEST_TOPICS_INTERNAL_READ,
				args: {embed_text: expectedEmbedText},
				options: {timeoutMs: TOPIC_WARNING_TIMEOUT_MS, retry: false},
			}]);
			expect(expectedEmbedText.length).toBeLessThanOrEqual(EMBED_CHARS);
			// The reader embedded the prepared embed_text directly without re-titling or re-slicing.
			expect(embedPassages).toHaveBeenCalledWith([expectedEmbedText]);
		} finally {
			await Promise.all([agentClient.close(), readerClient.close()]);
		}
	});

	it("keeps the staged write, topic roster, and placeholder line when the reader does not answer within 5 s", async () => {
		await seedSuggestionCorpus();
		vi.stubEnv("AIDB_ROOT", root);
		vi.useFakeTimers();
		let askStarted: () => void = () => undefined;
		const asked = new Promise<void>((resolve) => { askStarted = resolve; });
		const agentClient = await connectServer({
			forwardRead: () => {
				askStarted();
				return new Promise(() => undefined);
			},
		});
		try {
			const pendingWrite = agentClient.callTool({
				name: "aidb_write",
				arguments: {relative_path: "p/timeout.md", content: "# Timeout\n\nbody", source: "mcp:test"},
			});
			await asked;
			await vi.advanceTimersByTimeAsync(TOPIC_WARNING_TIMEOUT_MS);
			const result = await pendingWrite;
			const text = responseText(result);
			expect(result.isError).toBeUndefined();
			expect(text).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
			expect(text).toContain("Full assignable topic roster:");
			expect(text).toContain("`home` | Home | 2 docs");
			expect(text).toContain("Staged to _inbox/p/timeout.md");
			await expect(readFile(join(root, "_inbox", "p", "timeout.md"), "utf8")).resolves.toContain("# Timeout");
		} finally {
			vi.useRealTimers();
			await agentClient.close();
		}
	});

	it("leaves write result, hash, and isError untouched on failed or odd reader replies, and skips questions on errors or assigned topics", async () => {
		await seedSuggestionCorpus();
		vi.stubEnv("AIDB_ROOT", root);
		const readCalls: string[] = [];
		let nextReply: {outcome: "forward" | "refuse" | "local"; result?: {isError?: true; content: {type: "text"; text: string}[]}} = {
			outcome: "forward",
			result: {content: [{type: "text", text: "not-json"}]},
		};
		const agentClient = await connectServer({
			forwardRead: (tool) => {
				readCalls.push(tool);
				return Promise.resolve(nextReply as never);
			},
		});
		try {
			const oddReply = await agentClient.callTool({
				name: "aidb_write",
				arguments: {relative_path: "p/odd.md", content: "# Odd\n\nbody", source: "mcp:test"},
			});
			expect(oddReply.isError).toBeUndefined();
			expect(responseText(oddReply)).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
			expect(responseText(oddReply)).toMatch(/sha256=[0-9a-f]{64}\./u);
			expect(readCalls).toEqual([SUGGEST_TOPICS_INTERNAL_READ]);

			nextReply = {outcome: "forward", result: {isError: true, content: [{type: "text", text: "[host-corpus-restarting] restarting"}]}};
			const errorReply = await agentClient.callTool({
				name: "aidb_write",
				arguments: {relative_path: "p/err-reply.md", content: "# Err reply\n\nbody", source: "mcp:test"},
			});
			expect(errorReply.isError).toBeUndefined();
			expect(responseText(errorReply)).toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
			expect(readCalls).toHaveLength(2);

			// Topics given: no placeholder, so no question.
			const withTopic = await agentClient.callTool({
				name: "aidb_write",
				arguments: {relative_path: "p/tagged.md", content: "# Tagged\n\nbody", topics: ["home"], source: "mcp:test"},
			});
			expect(withTopic.isError).toBeUndefined();
			expect(responseText(withTopic)).not.toContain(PENDING_TOPIC_SUGGESTIONS_LINE);
			expect(readCalls).toHaveLength(2);

			// Failed write: asks nothing.
			const refusedWrite = await agentClient.callTool({
				name: "aidb_write",
				arguments: {relative_path: "p/tagged.md", content: "# Duplicate\n", source: "mcp:test"},
			});
			expect(refusedWrite.isError).toBe(true);
			expect(readCalls).toHaveLength(2);
		} finally {
			await agentClient.close();
		}
	});

	it("returns still loading after 4 s in the reader while leaving the in-flight index build running without starting a second load", async () => {
		await seedSuggestionCorpus();
		vi.useFakeTimers();
		let resolveIndex: (value: VecIndex | null) => void = () => undefined;
		const sharedBuild = new Promise<VecIndex | null>((resolve) => { resolveIndex = resolve; });
		let markIndexStarted: () => void = () => undefined;
		const indexStarted = new Promise<void>((resolve) => { markIndexStarted = resolve; });
		const seenBodies: Corpus["bodies"][] = [];
		const builtCorpora = new WeakSet<Corpus["bodies"]>();
		let startedBuilds = 0;
		getVecIndex.mockImplementation((corpus: Corpus) => {
			seenBodies.push(corpus.bodies);
			if (!builtCorpora.has(corpus.bodies)) {
				builtCorpora.add(corpus.bodies);
				startedBuilds += 1;
				markIndexStarted();
			}
			return sharedBuild;
		});

		const firstCall = suggestTopicsForEmbedText({
			embedText: "# Pending\n\nbody",
			corpus: {aidbRoot: root},
		});
		await indexStarted;
		await vi.advanceTimersByTimeAsync(TOPIC_SUGGESTION_READER_WAIT_MS);
		await expect(firstCall).resolves.toEqual({status: "loading", reason: "still loading"});
		expect(embedPassages).not.toHaveBeenCalled();

		// When the single running load resolves, a subsequent call reuses it and ranks suggestions.
		const secondCall = suggestTopicsForEmbedText({
			embedText: "# Pending\n\nbody",
			corpus: {aidbRoot: root},
		});
		await vi.advanceTimersByTimeAsync(10);
		resolveIndex({
			docs: [
				{path: "p/n1.md", basename: "n1.md", h1: "Neighbour one", suffix: "none", jiraKeys: [], mtimeMs: 1},
				{path: "p/n2.md", basename: "n2.md", h1: "Neighbour two", suffix: "none", jiraKeys: [], mtimeMs: 1},
			],
			chunks: [
				{docIdx: 0, vec: vector(0.85), text: ""},
				{docIdx: 1, vec: vector(0.85), text: ""},
			],
		});
		const secondResult = await secondCall;
		expect(secondResult.status).toBe("ok");
		if (secondResult.status === "ok") {
			expect(secondResult.suggestions[0]?.slug).toBe("home");
		}
		expect(startedBuilds).toBe(1);
		expect(seenBodies).toHaveLength(2);
		expect(seenBodies[0]).toBe(seenBodies[1]);
		expect(embedPassages).toHaveBeenCalledTimes(1);
	});

	it("hides the internal read from agent tools/list and refuses direct agent calls while enabling it for the reader", async () => {
		await seedSuggestionCorpus();
		const agentClient = await connectServer({}, "ordinary-agent");
		const readerClient = await connectServer({}, CORPUS_READER_MCP_CLIENT_NAME);
		try {
			const agentNames = (await agentClient.listTools()).tools.map((tool) => tool.name);
			expect(agentNames).not.toContain(SUGGEST_TOPICS_INTERNAL_READ);
			const refused = await agentClient.callTool({
				name: SUGGEST_TOPICS_INTERNAL_READ,
				arguments: {embed_text: "# Hello\n"},
			});
			expect(refused.isError).toBe(true);
			expect(responseText(refused)).toContain("disabled");

			const allowed = await readerClient.callTool({
				name: SUGGEST_TOPICS_INTERNAL_READ,
				arguments: {embed_text: "# Hello\n"},
			});
			expect(allowed.isError).toBeUndefined();
			expect(JSON.parse(responseText(allowed))).toMatchObject({status: "ok"});
		} finally {
			await Promise.all([agentClient.close(), readerClient.close()]);
		}
	});
});
