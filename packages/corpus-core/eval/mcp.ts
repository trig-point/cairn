/*
 * End-to-end search timing through the real corpus MCP over stdio: the built `packages/mcp`
 * server, spawned with a scratch Cairn config that names this machine the canonical corpus node
 * and AIDB_ROOT set to the corpus under evaluation. Each call therefore pays the server's own
 * per-call config load and read-root resolution, as an agent's call does.
 */
import {existsSync} from "node:fs";
import {mkdir, mkdtemp, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {cairnFolder} from "@cairn/contract/config";
import {CORPUS_READER_MCP_CLIENT_NAME} from "@cairn/contract";
import {buildInstallConfig} from "@cairn/contract/install-config";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {DEFAULT_REQUEST_TIMEOUT_MSEC} from "@modelcontextprotocol/sdk/shared/protocol.js";
import {ErrorCode, McpError} from "@modelcontextprotocol/sdk/types.js";

import {EvalError} from "./errors.ts";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
export const MCP_SERVER_BUNDLE = resolve(EVAL_DIR, "..", "..", "mcp", "dist", "server.mjs");
const EVAL_NODE_ID = "search-eval";
/** The read-root token `packages/mcp` prints when the canonical node serves AIDB_ROOT. */
export const AIDB_ROOT_READ_ROOT = "canonical-authoring (AIDB_ROOT)";
const STDERR_TAIL_LINES = 20;
/** The tool's own default, so each timed call costs what an agent's default call costs. */
export const MCP_SEARCH_LIMIT = 20;
/**
 * The cold first call loads the corpus and, in hybrid mode, the model and the dense index; over
 * 2,287 documents on a loaded machine that took longer than the SDK's 60 s default.
 */
export const DEFAULT_WARMUP_TIMEOUT_MS = 15 * 60_000;
/** The bound on each timed call, the SDK's own default stated explicitly. */
export const SEARCH_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MSEC;

export interface ToolAnswer {
	readonly text: string;
	readonly isError: boolean;
}

export interface SearchClient {
	/** What was spawned and the version it reported, for the report. */
	readonly server: {readonly command: string; readonly version: string};
	/** The `read root:` token every answer must carry, proving which corpus was served. */
	readonly readRoot: string;
	/** Refuses with MCP_SEARCH_TIMEOUT when no answer arrives within `timeoutMs`. */
	search(query: string, timeoutMs: number): Promise<ToolAnswer>;
	indexStatus(): Promise<ToolAnswer>;
	/** The host's last stderr lines, for a failure message. */
	stderrTail(): string;
	close(): Promise<void>;
}

function toolAnswer(result: unknown): ToolAnswer {
	const record = result as {content?: unknown; isError?: unknown};
	const parts = Array.isArray(record.content) ? (record.content as unknown[]) : [];
	const text = parts
		.map((part) => (typeof part === "object" && part !== null && (part as {type?: unknown}).type === "text" ? String((part as {text?: unknown}).text) : ""))
		.join("\n");
	return {text, isError: record.isError === true};
}

export function searchClientOver(
	client: Client,
	identity: {readonly command: string; readonly readRoot: string},
	stderrTail: () => string,
	cleanup: () => Promise<void> = () => Promise.resolve(),
): SearchClient {
	return {
		server: {command: identity.command, version: client.getServerVersion()?.version ?? "unreported"},
		readRoot: identity.readRoot,
		search: async (query, timeoutMs) => {
			try {
				return toolAnswer(await client.callTool({name: "aidb_search", arguments: {query, limit: MCP_SEARCH_LIMIT}}, undefined, {timeout: timeoutMs}));
			} catch (error) {
				if (error instanceof McpError && error.code === Number(ErrorCode.RequestTimeout)) {
					throw new EvalError("MCP_SEARCH_TIMEOUT", `aidb_search gave no answer within ${timeoutMs} ms: ${error.message}\n${stderrTail()}`);
				}
				// A host that exits mid-run closes the connection; its stderr says why.
				if (error instanceof McpError) throw new EvalError("MCP_SEARCH_FAILED", `aidb_search for "${query}": ${error.message}\n${stderrTail()}`);
				throw error;
			}
		},
		indexStatus: async () => toolAnswer(await client.callTool({name: "index_status", arguments: {}})),
		stderrTail,
		close: async () => {
			await client.close();
			await cleanup();
		},
	};
}

/**
 * A scratch XDG config home whose Cairn config makes this machine the canonical corpus node, with
 * paths.corpusRoot (the snapshot home) in the scratch directory: read-root.ts serves AIDB_ROOT
 * only on the canonical node and only outside that snapshot home.
 */
export async function writeEvalHostConfig(scratch: string): Promise<string> {
	const configHome = join(scratch, "config");
	const base = buildInstallConfig({
		role: "member",
		nodeId: EVAL_NODE_ID,
		uplinkUrl: "ws://127.0.0.1:9",
		environment: {HOME: scratch, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: join(scratch, "state")},
	});
	const config = {
		...base,
		corpus: {...base.corpus, canonicalNodeId: EVAL_NODE_ID},
		paths: {...base.paths, corpusRoot: join(scratch, "corpus-home")},
	};
	await mkdir(cairnFolder(configHome), {recursive: true});
	await writeFile(join(cairnFolder(configHome), "config.json"), JSON.stringify(config, null, 2), "utf8");
	return configHome;
}

export async function connectEvalHost(corpusRoot: string, environment: Readonly<Record<string, string>>): Promise<SearchClient> {
	if (!existsSync(MCP_SERVER_BUNDLE)) {
		throw new EvalError("MCP_SERVER_MISSING", `${MCP_SERVER_BUNDLE} is not built; run pnpm turbo run build --filter=@cairn/mcp`);
	}
	const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-search-eval-host-")));
	const cleanup = () => rm(scratch, {recursive: true, force: true});
	try {
		const configHome = await writeEvalHostConfig(scratch);
		const transport = new StdioClientTransport({
			command: process.execPath,
			args: [MCP_SERVER_BUNDLE],
			env: {...(process.env as Record<string, string>), XDG_CONFIG_HOME: configHome, AIDB_ROOT: corpusRoot, ...environment},
			stderr: "pipe",
		});
		const stderrLines: string[] = [];
		transport.stderr?.on("data", (chunk: Buffer) => {
			stderrLines.push(...chunk.toString("utf8").split("\n").filter((line) => line.length > 0));
			stderrLines.splice(0, Math.max(0, stderrLines.length - STDERR_TAIL_LINES));
		});
		const client = new Client({name: CORPUS_READER_MCP_CLIENT_NAME, version: "1"});
		await client.connect(transport);
		return searchClientOver(client, {command: `node ${MCP_SERVER_BUNDLE}`, readRoot: AIDB_ROOT_READ_ROOT}, () => stderrLines.join("\n"), cleanup);
	} catch (error) {
		await cleanup();
		throw error;
	}
}

const HIT_HEADER = /^(\d+) hit\(s\):$/;
const HIT_LINE = /^(\S.*?\.md)(?:: .*)? \[[^\]]+, matched [a-z+]*\]$/;
const SEARCH_MODE_LINE = /^search mode: (\S+)$/m;
const KEYWORD_ONLY_REASON_LINE = /^Keyword-only: (.+)$/m;
const READ_ROOT_LINE = /^read root: (.+)$/m;

export function parseKeywordOnlyReason(text: string): string | null {
	return KEYWORD_ONLY_REASON_LINE.exec(text)?.[1] ?? null;
}

export interface ParsedSearch {
	readonly paths: readonly string[];
	readonly searchMode: string;
	readonly readRoot: string;
}

/** Reads `register-tools.ts`'s `aidb_search` text back into ranked paths; any drift in that format refuses by name. */
export function parseSearchAnswer(text: string): ParsedSearch {
	const mode = SEARCH_MODE_LINE.exec(text);
	if (mode === null) throw new EvalError("MCP_RESPONSE_UNPARSEABLE", `aidb_search answer has no "search mode:" line: ${text.slice(0, 200)}`);
	const readRoot = READ_ROOT_LINE.exec(text);
	if (readRoot === null) throw new EvalError("MCP_RESPONSE_UNPARSEABLE", `aidb_search answer has no "read root:" line: ${text.slice(0, 200)}`);
	const body = text.replace(/^Keyword-only: [^\n]+\n+/u, "");
	if (body.startsWith("No matches for ")) return {paths: [], searchMode: mode[1], readRoot: readRoot[1]};
	const lines = body.split("\n");
	const header = HIT_HEADER.exec(lines[0] ?? "");
	if (header === null) throw new EvalError("MCP_RESPONSE_UNPARSEABLE", `aidb_search answer has no hit count: ${text.slice(0, 200)}`);
	const paths = lines.flatMap((line) => {
		const hit = HIT_LINE.exec(line);
		return hit === null ? [] : [hit[1]];
	});
	if (paths.length !== Number(header[1])) {
		throw new EvalError("MCP_RESPONSE_UNPARSEABLE", `aidb_search announced ${header[1]} hits but ${paths.length} hit lines parsed`);
	}
	return {paths, searchMode: mode[1], readRoot: readRoot[1]};
}

export interface ParsedIndexStatus {
	readonly engine: string;
	readonly model: string;
	readonly dimension: number;
	readonly embedderEnabled: boolean;
}

export function parseIndexStatus(text: string): ParsedIndexStatus {
	const engine = /^engine: (\S+)$/m.exec(text);
	const embedder = /^embedder: (\S+) \((\d+)d\)(: DISABLED)?$/m.exec(text);
	if (engine === null || embedder === null) {
		throw new EvalError("MCP_RESPONSE_UNPARSEABLE", `index_status answer lacks engine or embedder lines: ${text.slice(0, 200)}`);
	}
	return {engine: engine[1], model: embedder[1], dimension: Number(embedder[2]), embedderEnabled: embedder[3] === undefined};
}

/** Nearest rank: the smallest sample with at least `percent` of samples at or below it. */
export function percentile(samples: readonly number[], percent: number): number {
	if (samples.length === 0) throw new RangeError("percentile of no samples");
	const sorted = [...samples].sort((left, right) => left - right);
	const rank = Math.max(1, Math.ceil((percent / 100) * sorted.length));
	return sorted[rank - 1];
}

export interface TimedAnswer {
	readonly queryId: string;
	readonly elapsedMs: number;
	readonly answer: ToolAnswer;
}

export interface LatencyMeasurement {
	/** The cold first call (corpus load, plus the model and dense index in hybrid mode) is reported, not sampled. */
	readonly warmupMs: number;
	readonly samples: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly maxMs: number;
	readonly answers: readonly TimedAnswer[];
}

export async function measureSearchLatency(
	client: SearchClient,
	queries: readonly {readonly id: string; readonly query: string}[],
	options: {
		readonly now: () => number;
		readonly repeats: number;
		readonly warmupTimeoutMs: number;
		readonly expectedSearchMode: "hybrid" | "keyword-only";
	},
): Promise<LatencyMeasurement> {
	if (queries.length === 0) throw new EvalError("EMPTY_QUERY_SET", "no queries to time");
	const timed = async (queryId: string, query: string, timeoutMs: number): Promise<TimedAnswer> => {
		const started = options.now();
		const answer = await client.search(query, timeoutMs);
		const elapsedMs = options.now() - started;
		if (answer.isError) {
			throw new EvalError("MCP_SEARCH_FAILED", `aidb_search failed for ${queryId}: ${answer.text}\n${client.stderrTail()}`);
		}
		const mode = SEARCH_MODE_LINE.exec(answer.text);
		if (mode === null) {
			throw new EvalError("MCP_RESPONSE_UNPARSEABLE", `aidb_search answer has no "search mode:" line: ${answer.text.slice(0, 200)}`);
		}
		if (mode[1] !== options.expectedSearchMode) {
			const reason = parseKeywordOnlyReason(answer.text);
			throw new EvalError(
				"SEARCH_MODE_MISMATCH",
				`aidb_search for ${queryId} answered in ${mode[1]} mode; expected ${options.expectedSearchMode}${reason === null ? "" : ` (${reason})`}`,
			);
		}
		return {queryId, elapsedMs, answer};
	};
	let warmup: TimedAnswer;
	try {
		warmup = await timed(queries[0].id, queries[0].query, options.warmupTimeoutMs);
	} catch (error) {
		if (error instanceof EvalError && error.code === "MCP_SEARCH_TIMEOUT") {
			throw new EvalError("MCP_WARMUP_TIMEOUT", `the cold first aidb_search exceeded --warmup-timeout-ms ${options.warmupTimeoutMs}: ${error.message}`);
		}
		throw error;
	}
	const answers: TimedAnswer[] = [];
	for (let round = 0; round < options.repeats; round++) {
		for (const query of queries) answers.push(await timed(query.id, query.query, SEARCH_TIMEOUT_MS));
	}
	const elapsed = answers.map((answer) => answer.elapsedMs);
	return {
		warmupMs: warmup.elapsedMs,
		samples: elapsed.length,
		p50Ms: percentile(elapsed, 50),
		p95Ms: percentile(elapsed, 95),
		maxMs: Math.max(...elapsed),
		answers,
	};
}
