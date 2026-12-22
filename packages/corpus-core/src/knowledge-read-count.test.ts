import {lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, expect, it} from "vitest";

import {shortHostname} from "./corpus-write-guard.ts";
import {appendKnowledgeRead, countKnowledgeReads} from "./knowledge-read-count.ts";

let scratch: string;
let directory: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-knowledge-count-")));
	directory = join(scratch, "_knowledge");
	env = {AIDB_CORPUS_CONFIG: join(scratch, "publisher.json")};
	await configure(shortHostname());
});

afterEach(async () => {
	await rm(scratch, {recursive: true, force: true});
});

async function configure(host: string) {
	await writeFile(env.AIDB_CORPUS_CONFIG!, JSON.stringify({
		corpusHome: join(scratch, "corpus-home"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
		canonical: {host, authoringRoot: scratch},
	}));
}

async function knowledgeLog() {
	await mkdir(directory);
	await writeFile(join(directory, "identity.jsonl"), "");
}

function record(status: string, daysAgo = 0) {
	return {time: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), subject: {}, status};
}

it("counts only the reads inside the period, by status", async () => {
	await knowledgeLog();
	for (const entry of [record("measured", 10), record("measured"), record("no-data"), record("no-data")]) {
		await appendKnowledgeRead(directory, entry);
	}
	expect(await countKnowledgeReads(env, 7)).toEqual({reads: 3, byStatus: {measured: 1, "no-data": 2}, damagedLines: 0});
	expect(await countKnowledgeReads(env)).toMatchObject({reads: 4});
});

it("keeps the next record whole and counts past a half line left by a crash", async () => {
	await knowledgeLog();
	await writeFile(join(directory, "reads.jsonl"), "{\"time\":\"20");
	expect(await countKnowledgeReads(env)).toEqual({reads: 0, byStatus: {}, damagedLines: 1});
	await appendKnowledgeRead(directory, record("measured"));
	await appendKnowledgeRead(directory, record("conflict"));
	expect(await countKnowledgeReads(env)).toEqual({reads: 2, byStatus: {measured: 1, conflict: 1}, damagedLines: 1});
	expect((await readFile(join(directory, "reads.jsonl"), "utf8")).split("\n")).toHaveLength(4);
});

it("names an unreadable reads file instead of counting zero", async () => {
	await knowledgeLog();
	const unreadable = {code: "knowledge-reads-unreadable"};
	await writeFile(join(directory, "reads.jsonl"), "not a record\n");
	await expect(countKnowledgeReads(env)).rejects.toMatchObject({...unreadable, message: expect.stringContaining("holds no readable line") as unknown});
	await rm(join(directory, "reads.jsonl"));
	await mkdir(join(directory, "reads.jsonl"));
	await expect(countKnowledgeReads(env)).rejects.toMatchObject(unreadable);
	await expect(countKnowledgeReads({AIDB_CORPUS_CONFIG: scratch})).rejects.toMatchObject({...unreadable, cause: {code: "EISDIR"}});
});

it("refuses a machine without the knowledge log and creates nothing", async () => {
	const noLog = {code: "no-knowledge-log", message: expect.stringContaining("Run this on the corpus host") as unknown};
	await expect(countKnowledgeReads(env)).rejects.toMatchObject(noLog);
	await expect(lstat(directory)).rejects.toMatchObject({code: "ENOENT"});
	await knowledgeLog();
	await configure("another-host");
	await expect(countKnowledgeReads(env)).rejects.toMatchObject(noLog);
	await rm(env.AIDB_CORPUS_CONFIG!);
	await expect(countKnowledgeReads(env)).rejects.toMatchObject(noLog);
});
