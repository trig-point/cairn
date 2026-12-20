import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {clearCorpusCache} from "../src/corpus.ts";

import {pinCorpus} from "./corpus-pin.ts";
import {resolveEngine} from "./engines.ts";
import {DEFAULT_WARMUP_TIMEOUT_MS} from "./mcp.ts";
import {runEvaluation} from "./run.ts";
import {scratchCorpus} from "./test-support.ts";

const QUERIES = [
	'{"id":"q-vector","query":"vector cache","split":"dev","tags":["easy"]}',
	'{"id":"q-ticket","query":"CAI-221?","split":"test","tags":["exact-identifier"]}',
].join("\n");

let root: string;
let work: string;
let tick: number;

beforeEach(async () => {
	clearCorpusCache();
	root = await scratchCorpus();
	work = await mkdtemp(join(tmpdir(), "cairn-eval-in-process-"));
	await writeFile(join(work, "queries.jsonl"), QUERIES);
	tick = 0;
});

afterEach(async () => {
	clearCorpusCache();
	await rm(root, {recursive: true, force: true});
	await rm(work, {recursive: true, force: true});
});

describe("a run of an engine the MCP does not serve", () => {
	it("never connects to an MCP, times ranking in process, and says so in the report", async () => {
		let connects = 0;
		const {report, files} = await runEvaluation(
			{
				corpusRoot: root,
				queriesPath: join(work, "queries.jsonl"),
				engine: resolveEngine("fts5-keyword"),
				split: "all",
				outDir: work,
				latencyRepeats: 1,
				warmupTimeoutMs: DEFAULT_WARMUP_TIMEOUT_MS,
			},
			{
				now: () => new Date(Date.UTC(2026, 9, 6, 12, 0, 0)),
				clock: () => (tick += 2),
				pinCorpus,
				connect: () => {
					connects++;
					return Promise.reject(new Error("an engine with mcp: null must not connect"));
				},
			},
		);
		expect(connects).toBe(0);
		expect(report.checks.servedEngine).toBeNull();
		expect(report.checks.mcpAgreement).toBeNull();
		expect(report.latency).toMatchObject({transport: "in-process", samples: 2, repeats: 1, p50Ms: 2, p95Ms: 2, maxMs: 2});
		expect(report.latency.transport === "in-process" && typeof report.latency.indexBuildMs === "number").toBe(true);
		expect(report.queries.map((query) => query.rankings.keyword?.[0])).toEqual(["_global/storage/2026-01-01-vector-cache-notes.md", "_global/tickets/2026-01-03-gpu-run-notes.md"]);
		const markdown = await readFile(files.markdown, "utf8");
		expect(markdown).toContain("- MCP: this engine is not served through the MCP, so no index_status or aidb_search agreement check ran");
		expect(markdown).toContain("Not served through the MCP, so this is in-process ranking time");
		expect(markdown).not.toContain("MCP aidb_search order equals");
		expect(markdown).not.toContain("MCP index_status engine");
		expect(JSON.parse(await readFile(files.json, "utf8"))).toStrictEqual(JSON.parse(JSON.stringify(report)));
	});
});
