import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, beforeAll, expect, it} from "vitest";
import {backlinkScan} from "@cairn/core";

import {bridgeScan} from "./bridges.ts";
import {clearCorpusCache, loadCorpus, type Corpus} from "./corpus.ts";
import {nearDuplicatesScan} from "./dedupe.ts";
import {labelScan} from "./labels.ts";
import {runInTurns} from "./turns.ts";

const DOCS = 200;
let root: string;
let corpus: Corpus;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-turns-"));
	for (const org of ["one", "two"]) await mkdir(join(root, "_global", org), {recursive: true});
	for (let number = 0; number < DOCS; number++) {
		await writeFile(join(root, "_global", number % 2 === 0 ? "one" : "two", `page-${number}.md`), `# Page ${number}\n\n${"words ".repeat(80)}\n`);
	}
	clearCorpusCache();
	corpus = await loadCorpus({aidbRoot: root});
});

afterAll(async () => { await rm(root, {recursive: true, force: true}); });

// Every look at the clock finds a turn's time used up, so each turn is one batch.
function steps(): () => number {
	let time = 0;
	return () => (time += 1_000);
}

const vector = () => new Float32Array([1, 0]);
const scans: [string, () => Generator<void, unknown, void>][] = [
	["bridges", () => bridgeScan(corpus, {vecs: corpus.docs.map(() => [vector()]), texts: corpus.docs.map(() => ["words"])})],
	["duplicates", () => nearDuplicatesScan(corpus, {chunks: corpus.docs.map((_, docIdx) => ({docIdx, vec: vector()}))} as never)],
	["labels", () => labelScan(corpus, {chunks: corpus.docs.map((_, docIdx) => ({docIdx, vec: vector()}))} as never)],
	["backlinks", () => backlinkScan(corpus.docs, corpus.bodies, corpus.root)],
];

it.each(scans)("the %s scan gives way and stops when canceled", async (_name, scan) => {
	const controller = new AbortController();
	setImmediate(() => controller.abort());
	await expect(runInTurns(scan(), controller.signal, steps())).rejects.toThrow(/aborted/iu);
});

it("a read that compares the files during a long scan does not wait one batch per file", async () => {
	let answered = false;
	let turns = 0;
	function* long(): Generator<void, void, void> {
		// The ceiling only ends a scan whose read never comes back.
		while (!answered && turns < 100_000) { turns++; yield; }
	}
	const scan = runInTurns(long(), undefined, steps());
	await loadCorpus({aidbRoot: root, forceFresh: true});
	answered = true;
	await scan;
	// One batch before the comparison and one or two as it ends, however long it takes.
	expect(turns).toBeLessThan(4);
});

it("a long scan ends while comparisons follow each other without a gap", async () => {
	let ended = false;
	function* long(): Generator<void, void, void> {
		for (let batch = 0; batch < 20; batch++) yield;
	}
	const scan = runInTurns(long(), undefined, steps()).then(() => { ended = true; });
	const compare = () => loadCorpus({aidbRoot: root, forceFresh: true});
	let running = compare();
	let comparisons = 1;
	// The ceiling only ends the reads of a scan that stands still.
	for (; !ended && comparisons < 200; comparisons++) {
		const waiting = compare();
		await running;
		running = waiting;
	}
	await running;
	await scan;
	expect(comparisons).toBeLessThan(100);
});
