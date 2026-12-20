import {execFile} from "node:child_process";
import {mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {POOL_SCHEMA_VERSION} from "./pool.ts";

const execFileAsync = promisify(execFile);
const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
// node --import tsx, not .bin/tsx: on Windows .bin holds only tsx.CMD and tsx.ps1.

const POOL = {
	schemaVersion: POOL_SCHEMA_VERSION,
	depth: 20,
	corpusManifestDigest: "sha256:corpus",
	queriesDigest: "sha256:queries",
	sources: [{name: "fused", engine: "today", retriever: "fused", report: "today.json", createdAt: "2026-10-05T13:30:00.000Z"}],
	pairs: [
		{queryId: "q1", query: "which port", split: "dev", doc: "a.md", ranks: {fused: 1}, poolRank: 1},
		{queryId: "q1", query: "which port", split: "dev", doc: "b.md", ranks: {fused: 2}, poolRank: 2},
	],
};

const grade = (doc: string, judge: string, value: number) =>
	JSON.stringify({
		query_id: "q1",
		doc,
		judge,
		model: `${judge}-model`,
		prompt_version: "v2",
		prompt_digest: "sha256:prompt",
		graded_at: "2026-10-06T00:00:00.000Z",
		grade: value,
		reason: "",
		quote: "",
		attempts: 1,
		settings: {},
	});

describe("labeling agreement", () => {
	let scratch: string;
	beforeEach(async () => {
		scratch = await realpath(await mkdtemp(join(tmpdir(), "cai2375-labeling-")));
		await writeFile(join(scratch, "pool.json"), JSON.stringify(POOL));
	});
	afterEach(async () => {
		await rm(scratch, {recursive: true, force: true});
	});

	const agreement = (grades: string) =>
		execFileAsync(process.execPath, ["--import", "tsx", "eval/labeling.ts", "agreement", "--pool", join(scratch, "pool.json"), "--grades", grades, "--prompt-version", "v2", "--seats", "sonnet,codex"], {cwd: PACKAGE_DIR, windowsHide: true });

	// A judge run may still be appending: agreement must read without truncating or completing its last line.
	it.each([
		["a torn final line", `${grade("a.md", "sonnet", 2)}\n${grade("a.md", "codex", 2)}\n${grade("b.md", "sonnet", 0)}\n${grade("b.md", "codex", 1)}\n{"query_id":"q1","doc":"b.m`],
		["a complete final line with no newline", `${grade("a.md", "sonnet", 2)}\n${grade("a.md", "codex", 2)}\n${grade("b.md", "sonnet", 0)}\n${grade("b.md", "codex", 1)}\n${grade("b.md", "muse", 1)}`],
	])("leaves a grades file with %s byte-identical", async (_name, text) => {
		const grades = join(scratch, "grades.jsonl");
		await writeFile(grades, text);
		const before = await readFile(grades);
		const {stdout} = await agreement(grades);
		expect(JSON.parse(stdout)).toHaveProperty("table");
		expect(await readFile(grades)).toStrictEqual(before);
	});
});
