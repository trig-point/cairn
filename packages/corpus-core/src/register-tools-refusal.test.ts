import path from "node:path";
import {tmpdir} from "node:os";
import {beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import fc from "fast-check";
import type {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

const writeMock = vi.hoisted(() => ({aidbWrite: vi.fn()}));

vi.mock("./write.ts", () => ({aidbWrite: writeMock.aidbWrite}));

import {CorpusWriteRefusedError, formatCorpusCoverageFailures, formatWriteRefusal, ReadError, sanitizeFilesystemRefusalMessage, sanitizeFilesystemRefusalValue, WriteError} from "./errors.ts";
import {registerCorpusTools} from "./register-tools.ts";

type ToolHandler = (input: Record<string, unknown>) => Promise<unknown>;

let aidbWriteHandler: ToolHandler;
const readHandlers = new Map<string, ToolHandler>();
const sentinelPath = path.join(tmpdir(), "CAI-2073-sentinel", "corpus", "current.json");

const guardRefusalCases = [
	{reason: "NO_CANONICAL_CONFIG", prose: "no canonical configuration on this host"},
	{reason: "NOT_CANONICAL_HOST", prose: "host is not the canonical host"},
	{reason: "ROOT_IS_SNAPSHOT", prose: "root is an installed snapshot"},
	{reason: "NOT_AUTHORING_ROOT", prose: "root is not the authoring root"},
	{reason: "SNAPSHOT_MARKER_PRESENT", prose: "root carries a snapshot marker"},
	{reason: "ROOT_UNRESOLVABLE", prose: "root cannot be resolved"},
	{reason: "AUTHORING_ROOT_UNRESOLVABLE", prose: "the configured authoring root cannot be resolved"},
	{reason: "DESTINATION_IS_SNAPSHOT", prose: "the write destination is an installed snapshot"},
	{reason: "DESTINATION_ESCAPES_AUTHORING_ROOT", prose: "the write destination escapes the authoring root"},
	{reason: "DESTINATION_UNRESOLVABLE", prose: "the write destination cannot be resolved"},
	{reason: "DESTINATION_DANGLING_SYMLINK", prose: "the write destination passes through a link that does not resolve"},
] as const;

function getResponseText(response: unknown): string {
	if (typeof response !== "object" || response === null || !("content" in response)) {
		throw new Error("MCP tool response has no content");
	}
	const content = (response as {content: Array<{text?: string}>}).content;
	return content.map((block) => block.text ?? "").join("\n");
}

function containsAbsolutePathIndependently(message: string): boolean {
	const quotedPaths = [...message.matchAll(/(['"])(.*?)\1/gu)].map((match) => match[2] ?? "");
	const bareTokens = message.split(/\s+/u).map((token) => token.replace(/[),.;:]+$/u, ""));
	const pathFragments = [...message.matchAll(/[A-Za-z0-9._-]+[\\/][A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)*/gu)]
		.map((match) => match[0]);
	return [...quotedPaths, ...bareTokens].some((candidate) =>
		path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate),
	) || pathFragments.length > 0;
}

function containsRawFilesystemErrorIndependently(message: string): boolean {
	return /\bE[A-Z0-9]{2,}:/u.test(message);
}

const pathWord = fc.stringMatching(/^[a-z0-9._-]{1,14}$/u);
const pathSegment = fc.oneof(
	pathWord,
	fc.tuple(pathWord, pathWord).map(([firstWord, secondWord]) => `${firstWord} ${secondWord}`),
);
const absolutePath = fc.oneof(
	fc.array(pathSegment, {minLength: 2, maxLength: 5}).map((segments) => `/tmp/${segments.join("/")}`),
	fc.array(pathSegment, {minLength: 2, maxLength: 5}).map((segments) => `C:\\Users\\${segments.join("\\")}`),
	fc.array(pathSegment, {minLength: 2, maxLength: 5}).map((segments) => `\\\\server\\share\\${segments.join("\\")}`),
);
const errnoCode = fc.stringMatching(/^E[A-Z0-9]{2,8}$/u).filter((code) => code !== "ERROR" && code !== "E2E");
const pathOnlyRefusal = fc.oneof(
	fc.tuple(
		fc.constantFrom("cannot read", "failed to access", "invalid location:"),
		absolutePath,
	).map(([prefix, filePath]) => `${prefix} '${filePath}'`),
	absolutePath.map((filePath) => `location:${filePath}`),
);
const filesystemRefusal = fc.oneof(
	pathOnlyRefusal,
	fc.tuple(errnoCode, fc.constantFrom("open", "lstat", "rename"), absolutePath)
		.map(([code, operation, filePath]) => `${code}: filesystem failure, ${operation} '${filePath}'`),
	fc.tuple(errnoCode, fc.constantFrom("no such file or directory, open", "permission denied, scandir"))
		.map(([code, reason]) => `${code}: ${reason}`),
);
const pathFreeRefusalMessages = [
	"path is empty",
	"see https://example.invalid/docs",
	"yes / no",
	"ERROR: validation failed",
	"E2E: generated output",
	'topic "storage" already exists: assign to it via the topics param instead of proposing it.',
	"summary is empty: author the handoff before transferring",
	"section not found: Examples: usage. Available headings: Context, Decision",
];

beforeAll(() => {
	const handlers = new Map<string, ToolHandler>();
	const server = {
		registerTool(toolName: string, _definition: unknown, handler: unknown) {
			if (typeof handler === "function") handlers.set(toolName, handler as ToolHandler);
			return {enabled: true};
		},
		server: {
			oninitialized: undefined as (() => void) | undefined,
			getClientVersion: () => undefined,
		},
	} as unknown as McpServer;
	registerCorpusTools(server, {
		buildHash: "test",
		buildTime: "test",
		resolveReadRoot: () =>
			Promise.reject(
				new ReadError(
					"CORPUS_INCOMPLETE",
					`read refused: this machine is not the canonical corpus node, and the snapshot under ${path.dirname(sentinelPath)} has no usable current pointer: ENOENT: no such file or directory, realpath '${sentinelPath}'`,
				),
			),
	});
	const registeredHandler = handlers.get("aidb_write");
	if (registeredHandler === undefined) throw new Error("aidb_write was not registered");
	aidbWriteHandler = registeredHandler;
	for (const toolName of ["aidb_get", "aidb_search", "index_status"]) {
		const readHandler = handlers.get(toolName);
		if (readHandler === undefined) throw new Error(`${toolName} was not registered`);
		readHandlers.set(toolName, readHandler);
	}
});

beforeEach(() => {
	writeMock.aidbWrite.mockReset();
});

describe("staged-write refusal boundary", () => {
	it("preserves the complete fixed reconnect action in text and structured refusals", () => {
		expect(formatWriteRefusal("stale-bundle", "Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup."))
			.toBe("[stale-bundle] Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup.");
		expect(sanitizeFilesystemRefusalValue({message: "Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup.", path: "/tmp/cai2731/private.md"}))
			.toEqual({message: "Cairn was updated. Run /mcp to reconnect, then retry. If it repeats, rerun cairn setup.", path: "[path redacted]"});
	});

	it.each([
		"/mcp",
		"Cairn was updated. Run /mcp/child to reconnect, then retry.",
		"Cairn was updated. Run /mcp to reconnect, then retry. /tmp/cai2731/private.md",
		"Cairn was updated. Run /mcp to reconnect, then retry. ENOENT: open '/tmp/cai2731/private.md'",
		"ENOENT: Cairn was updated. Run /mcp to reconnect, then retry.",
		"Prefix Cairn was updated. Run /mcp to reconnect, then retry.",
		"Cairn was updated. Run /mcp to reconnect, then retry. suffix",
		"Cairn was updated. Run /mcp to reconnect, then retry. ",
	])("keeps redacting paths and diagnostics outside the exact reconnect sentence: %s", message => {
		const sanitized = sanitizeFilesystemRefusalMessage(message);
		expect(sanitized).not.toBe(message);
		expect(containsAbsolutePathIndependently(sanitized)).toBe(false);
		expect(containsRawFilesystemErrorIndependently(sanitized)).toBe(false);
	});

	it("keeps the failure kind while removing generated POSIX, Windows, and errno details", async () => {
		await fc.assert(
			fc.asyncProperty(filesystemRefusal, async (message) => {
				writeMock.aidbWrite.mockRejectedValue(new Error(message));
				const response = await aidbWriteHandler({
					relative_path: "_global/personal/test-notes.md",
					content: "# Test\n",
					source: "mcp:test",
				});
				const replyText = getResponseText(response);

				expect(replyText).toContain("[IO_ERROR]");
				expect(containsAbsolutePathIndependently(replyText)).toBe(false);
				expect(containsRawFilesystemErrorIndependently(replyText)).toBe(false);
			}),
			{numRuns: 100},
		);
	});

	it.each(guardRefusalCases)("preserves $reason while redacting the sentinel path", ({reason, prose}) => {
		const error = new CorpusWriteRefusedError(reason, `refused at ${sentinelPath}`);
		const replyText = formatWriteRefusal(error.code, error.message);

		expect(replyText).toContain("[CORPUS_WRITE_REFUSED]");
		expect(replyText).toContain(prose);
		expect(replyText).not.toContain("CAI-2073-sentinel");
		expect(containsAbsolutePathIndependently(replyText)).toBe(false);
	});

	it.each([
		{
			kind: "quoted POSIX",
			reason: "cannot read",
			message: "cannot read '/tmp/CAI-2073 Sentinel/My Documents/secret-notes.md'",
		},
		{
			kind: "unquoted POSIX",
			reason: "expected a canonical block",
			message: "expected a canonical block in /tmp/CAI-2073 Sentinel/.config/cairn/corpus.json",
		},
		{
			kind: "quoted Windows",
			reason: "cannot read",
			message: String.raw`cannot read "C:\CAI-2073 Sentinel\My Documents\secret-notes.md"`,
		},
		{
			kind: "unquoted Windows",
			reason: "expected a canonical block",
			message: String.raw`expected a canonical block in C:\CAI-2073 Sentinel\.config\cairn\corpus.json`,
		},
	])("redacts the full $kind path while retaining the refusal reason", ({message, reason}) => {
		expect(message).toContain("CAI-2073 Sentinel");
		const replyText = formatWriteRefusal("IO_ERROR", message);

		expect(replyText).toContain("[IO_ERROR]");
		expect(replyText).toContain(reason);
		expect(replyText).not.toContain("CAI-2073 Sentinel");
		expect(replyText).not.toContain("My Documents/secret-notes.md");
		expect(replyText).not.toContain("My Documents\\secret-notes.md");
		expect(containsAbsolutePathIndependently(replyText)).toBe(false);
	});

	it("read, search, and index status refusals keep their code and reason without filesystem details", async () => {
		const calls = [
			["aidb_get", {relative_path: "_global/personal/cairn/example.md"}],
			["aidb_search", {query: "example"}],
			["index_status", {}],
		] as const;
		for (const [toolName, args] of calls) {
			const result = await readHandlers.get(toolName)?.(args);
			const replyText = getResponseText(result);
			expect(replyText).toContain("[CORPUS_INCOMPLETE]");
			expect(replyText).toContain("read refused: this machine");
			expect(replyText).not.toContain("CAI-2073-sentinel");
			expect(replyText).not.toContain("ENOENT:");
		}
	});

	it("coverage refusals keep their relative failure while redacting foreign paths and filesystem errors", () => {
		const failures = formatCorpusCoverageFailures(
			[
				{
					path: path.join(path.dirname(sentinelPath), "unreadable.md"),
					operation: "readFile",
					reason: `readFile failed: EACCES: permission denied, open '${sentinelPath}'`,
				},
			],
			path.dirname(sentinelPath),
		);

		expect(failures).toContain("[UNAVAILABLE readFile] unreadable.md:");
		expect(failures).not.toContain("CAI-2073-sentinel");
		expect(failures).not.toContain("EACCES:");
	});

	it.each(pathFreeRefusalMessages)("leaves a path-free refusal unchanged: %s", async (message) => {
		writeMock.aidbWrite.mockRejectedValue(new WriteError("INVALID_PATH", message));
		const response = await aidbWriteHandler({
			relative_path: "_global/personal/test-notes.md",
			content: "# Test\n",
			source: "mcp:test",
		});

		expect(getResponseText(response)).toBe(`[INVALID_PATH] ${message}`);
	});
});
