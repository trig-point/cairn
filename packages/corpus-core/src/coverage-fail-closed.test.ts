import {chmod, mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {clearCorpusCache} from "./corpus.ts";
import {
	findDuplicates,
	getBacklinks,
	getDoc,
	getGraph,
	getIndexStatus,
	lookupDisposition,
	searchDocs,
	searchRecurrence,
	suggestBridges,
	suggestLabels,
} from "./read.ts";

const POSIX_PERMISSION_SKIP = process.platform === "win32";
const POSIX_PERMISSION_SKIP_SUFFIX = POSIX_PERMISSION_SKIP
	? " (Windows does not enforce POSIX chmod permissions)"
	: "";

describe("search coverage boundary", () => {
	let root: string | undefined;

	afterEach(async () => {
		clearCorpusCache();
		if (root !== undefined) await rm(root, {recursive: true, force: true});
	});

	it(`fails closed when a document cannot be read${POSIX_PERMISSION_SKIP_SUFFIX}`, {skip: POSIX_PERMISSION_SKIP}, async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-coverage-fail-closed-"));
		const readablePath = join(root, "readable.md");
		const unreadablePath = join(root, "unreadable.md");
		await mkdir(dirname(readablePath), {recursive: true});
		await writeFile(readablePath, "# Readable\n\nneedle\n");
		await writeFile(unreadablePath, "# Unreadable\n\nneedle\n");
		await chmod(unreadablePath, 0o000);
		try {
			await expect(searchDocs({query: "needle", corpus: {aidbRoot: root, forceFresh: true}})).rejects.toMatchObject({
				code: "CORPUS_INCOMPLETE",
			});
		} finally {
			await chmod(unreadablePath, 0o600);
		}
	});

	it("reports unreadable HTML in search and recovers when it becomes readable", {skip: POSIX_PERMISSION_SKIP}, async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-html-coverage-"));
		const path = join(root, "artifact.html");
		await writeFile(path, '<!doctype html><title>Artifact</title><meta name="aidb:kind" content="notes"><p>basalt</p>');
		await writeFile(join(root, "notes.md"), "# Notes\n");
		const corpus = {aidbRoot: root, forceFresh: true};
		const search = () => searchDocs({query: "basalt", regex: true, corpus});
		await chmod(path, 0o000);
		try {
			await expect(search()).rejects.toMatchObject({code: "CORPUS_INCOMPLETE"});
			await expect(getDoc({relativePath: "notes.md", corpus})).resolves.toMatchObject({content: "# Notes\n"});
		} finally {
			await chmod(path, 0o600);
		}
		expect((await search()).map((hit) => hit.path)).toEqual(["artifact.html"]);
	});

	it(`fails closed across every corpus-wide read tool${POSIX_PERMISSION_SKIP_SUFFIX}`, {skip: POSIX_PERMISSION_SKIP}, async () => {
		root = await mkdtemp(join(tmpdir(), "cairn-coverage-all-reads-"));
		const readablePath = join(root, "readable.md");
		const unreadablePath = join(root, "unreadable.md");
		await writeFile(readablePath, "# Readable\n\nneedle\n");
		await writeFile(unreadablePath, "# Unreadable\n\nneedle\n");
		await chmod(unreadablePath, 0o000);
		const corpus = {aidbRoot: root, forceFresh: true};
		const refusalCases: Array<{name: string; run: () => Promise<unknown>}> = [
			{name: "getDoc", run: () => getDoc({relativePath: "readable.md", corpus})},
			{name: "getBacklinks", run: () => getBacklinks("readable.md", corpus)},
			{name: "getGraph", run: () => getGraph({doc: "readable.md", corpus})},
			{name: "searchRecurrence", run: () => searchRecurrence({query: "needle", corpus})},
			{name: "findDuplicates", run: () => findDuplicates({corpus})},
			{name: "suggestLabels", run: () => suggestLabels({corpus})},
			{name: "suggestBridges", run: () => suggestBridges({corpus})},
			{name: "getIndexStatus", run: () => getIndexStatus({corpus})},
			{name: "lookupDisposition", run: () => lookupDisposition({dedupeKey: "CAI-1431", corpus})},
		];
		try {
			for (const refusalCase of refusalCases) {
				clearCorpusCache();
				await expect(refusalCase.run(), refusalCase.name).rejects.toMatchObject({code: "CORPUS_INCOMPLETE"});
			}
		} finally {
			await chmod(unreadablePath, 0o600);
		}
	});
});
