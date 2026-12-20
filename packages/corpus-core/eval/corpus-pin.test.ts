import {rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {clearCorpusCache} from "../src/corpus.ts";

import {assertRecordedCorpus, pinCorpus, type CorpusPin} from "./corpus-pin.ts";
import {scratchCorpus} from "./test-support.ts";

const COMMIT = "515a1dbd6edc813ab962165b868fef30bc520827";
let root: string;

beforeEach(async () => {
	clearCorpusCache();
	root = await scratchCorpus();
});

afterEach(async () => {
	clearCorpusCache();
	await rm(root, {recursive: true, force: true});
});

function atCommit(pin: CorpusPin, commit: string): CorpusPin {
	return {...pin, git: {commit, dirty: false}};
}

describe("the recorded-corpus check", () => {
	it("accepts the corpus the set records", async () => {
		const pin = atCommit(await pinCorpus(root), COMMIT);
		expect(() => assertRecordedCorpus(pin, {commit: COMMIT, manifestDigest: pin.manifestDigest})).not.toThrow();
	});

	it("refuses a corpus whose served documents differ, at the same commit", async () => {
		const recorded = atCommit(await pinCorpus(root), COMMIT);
		await writeFile(join(root, "_global/storage/2026-01-02-fsync-policy-notes.md"), "# Fsync policy\n\nChanged.\n");
		clearCorpusCache();
		const changed = atCommit(await pinCorpus(root), COMMIT);
		expect(() => assertRecordedCorpus(changed, {commit: COMMIT, manifestDigest: recorded.manifestDigest})).toThrow(/^CORPUS_PIN_MISMATCH: the corpus manifest/);
	});

	it("refuses a different commit, and a corpus with no git commit to compare", async () => {
		const pin = await pinCorpus(root);
		const recorded = {commit: COMMIT, manifestDigest: pin.manifestDigest};
		expect(() => assertRecordedCorpus(atCommit(pin, "0".repeat(40)), recorded)).toThrow(/^CORPUS_PIN_MISMATCH: the corpus commit/);
		expect(() => assertRecordedCorpus({...pin, git: {unavailable: "not a git repository"}}, recorded)).toThrow(/^CORPUS_PIN_MISMATCH: .*unavailable/);
	});
});
