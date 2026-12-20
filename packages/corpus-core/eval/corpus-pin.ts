/*
 * Pins the corpus a run read: a digest over every document the corpus loader serves (path and
 * content hash), plus the git commit when the root is a repository. The manifest is authoritative,
 * because a working tree can differ from its commit.
 */
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {promisify} from "node:util";

import {loadCorpus} from "../src/corpus.ts";

import {EvalError} from "./errors.ts";
import {byCodeUnits} from "./inputs.ts";

const execFileAsync = promisify(execFile);

export interface CorpusPin {
	readonly root: string;
	readonly documentCount: number;
	readonly manifestDigest: string;
	readonly git: {readonly commit: string; readonly dirty: boolean} | {readonly unavailable: string};
}

async function gitState(root: string): Promise<CorpusPin["git"]> {
	try {
		const commit = (await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"], { windowsHide: true })).stdout.trim();
		const status = (await execFileAsync("git", ["-C", root, "status", "--porcelain"], {maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout;
		return {commit, dirty: status.trim().length > 0};
	} catch (error) {
		return {unavailable: (error as Error).message.split("\n")[0]};
	}
}

export async function pinCorpus(corpusRoot: string): Promise<CorpusPin> {
	const corpus = await loadCorpus({aidbRoot: corpusRoot, forceFresh: true});
	const paths = corpus.docs.map((doc) => doc.path).sort(byCodeUnits);
	const manifest = createHash("sha256");
	for (const path of paths) {
		const content = await readFile(join(corpus.root, path));
		manifest.update(`${path}\t${createHash("sha256").update(content).digest("hex")}\n`);
	}
	return {
		root: corpus.root,
		documentCount: paths.length,
		manifestDigest: `sha256:${manifest.digest("hex")}`,
		git: await gitState(corpus.root),
	};
}

/** The corpus a frozen query set was checked against, as its `split.json` records it. */
export interface RecordedCorpus {
	readonly commit: string;
	readonly manifestDigest: string;
}

/** Refuses a corpus other than the recorded one, so a different corpus cannot certify the set. */
export function assertRecordedCorpus(pin: CorpusPin, recorded: RecordedCorpus): void {
	if (pin.manifestDigest !== recorded.manifestDigest) {
		throw new EvalError("CORPUS_PIN_MISMATCH", `the corpus manifest is ${pin.manifestDigest}, the set records ${recorded.manifestDigest}`);
	}
	const commit = "commit" in pin.git ? pin.git.commit : `unavailable (${pin.git.unavailable})`;
	if (commit !== recorded.commit) throw new EvalError("CORPUS_PIN_MISMATCH", `the corpus commit is ${commit}, the set records ${recorded.commit}`);
}
