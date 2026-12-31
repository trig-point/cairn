import {chmod, mkdir, mkdtemp, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {clearCorpusCache} from "./corpus.ts";
import * as embed from "./embed.ts";
import {ReadError} from "./errors.ts";
import {getLastVecBuildStats} from "./hybrid.ts";
import {searchDocs} from "./read.ts";
import {readProvenance} from "./read-provenance.ts";
import {
	computeScopeFingerprint, CorpusSectionValidationError, createFileCorpusSectionPort,
	isPathInSectionScope, normalizeSectionScope, type CorpusSectionPort,
} from "./section-port.ts";
import {closeVecStore, vecCacheCount} from "./vec-store.ts";

const canonicalNodeId = "host";
const allowedPrefix = "_global/personal/apparel";
const protectedPrefix = "_global/personal/apparel-private";
const docPath = `${allowedPrefix}/coat.md`;
const docContent = "# Coat\n\nWool keeps you warm.\n";
const definition = {canonicalNodeId, allowedPrefixes: [allowedPrefix]};
const missing = {code: "NOT_FOUND", message: "No such corpus document"};
let scratch: string;
let root: string;
const corpus = () => ({aidbRoot: root, forceFresh: true});
const filePort = () => createFileCorpusSectionPort({
	canonicalNodeId, definition, protectedPrefixes: [protectedPrefix], corpus: corpus(),
});

async function write(path: string, content = docContent): Promise<void> {
	const full = join(root, path);
	await mkdir(dirname(full), {recursive: true});
	await writeFile(full, content);
}

beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "cairn-section-"));
	root = join(scratch, "docs");
	await write(docPath);
	vi.stubEnv("CAIRN_VEC_DB", join(scratch, "vectors.sqlite"));
});

afterEach(async () => {
	closeVecStore();
	clearCorpusCache();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(scratch, {recursive: true, force: true});
});

it("enforces reserved roots, case-folded segment boundaries, and rule precedence", () => {
	const reserved = ["_inbox", "_topics", "_knowledge", "_agent-profiles"];
	const blocked = [`${allowedPrefix}/protected`, `${allowedPrefix}/excluded`];
	const scope = normalizeSectionScope({
		canonicalNodeId,
		allowedPrefixes: [allowedPrefix, ...reserved],
		excludedPrefixes: blocked,
		includedPaths: [...blocked.map((path) => `${path}/sample.md`), "loose.md"],
	}, [blocked[0]], canonicalNodeId);
	expect(isPathInSectionScope(scope, docPath.toUpperCase())).toBe(true);
	expect(isPathInSectionScope(scope, "loose.md")).toBe(true);
	expect(isPathInSectionScope(scope, "loose.md/nested.md")).toBe(false);
	for (const path of [...reserved, ...blocked, protectedPrefix]) {
		expect(isPathInSectionScope(scope, `${path}/sample.md`), path).toBe(false);
	}
	const protectedOnly = normalizeSectionScope(definition, [blocked[0]], canonicalNodeId);
	expect(isPathInSectionScope(protectedOnly, `${blocked[0]}/sample.md`)).toBe(false);
});

it("refuses absent or malformed grants, missing protection rules, and the wrong host", async () => {
	for (const options of [
		{definition, canonicalNodeId},
		{definition: {...definition, allowedPrefixes: []}, protectedPrefixes: [], canonicalNodeId},
		{definition, protectedPrefixes: ["/invalid"], canonicalNodeId},
		{definition, protectedPrefixes: [], canonicalNodeId: "another-host"},
		{protectedPrefixes: [], canonicalNodeId},
	]) {
		const port = createFileCorpusSectionPort({...options, corpus: corpus()});
		await expect(port.get(docPath)).rejects.toMatchObject(missing);
		await expect(port.list()).rejects.toMatchObject(missing);
		await expect(port.search({query: "wool"})).rejects.toMatchObject(missing);
	}
});

it("fingerprints normalized rules and changes on narrowing or withdrawal", () => {
	const initial = normalizeSectionScope(definition, [protectedPrefix, "other"], canonicalNodeId);
	const equivalent = normalizeSectionScope(
		{...definition, allowedPrefixes: [`./${allowedPrefix.toUpperCase()}/`, allowedPrefix]},
		["other", protectedPrefix.toUpperCase()], canonicalNodeId,
	);
	const narrowed = normalizeSectionScope({...definition, allowedPrefixes: [], includedPaths: [docPath]}, [protectedPrefix, "other"], canonicalNodeId);
	const withdrawn = normalizeSectionScope(undefined, [protectedPrefix, "other"], canonicalNodeId);
	expect(computeScopeFingerprint(equivalent)).toBe(computeScopeFingerprint(initial));
	expect(computeScopeFingerprint(narrowed)).not.toBe(computeScopeFingerprint(initial));
	expect(computeScopeFingerprint(withdrawn)).not.toBe(computeScopeFingerprint(narrowed));
});

it("returns the same document error for missing, reserved, escaped, HTML, and symlink paths", async () => {
	await write(`${protectedPrefix}/sample.md`);
	await write(`${allowedPrefix}/sample.html`, "<p>HTML</p>");
	await symlink(join(root, protectedPrefix), join(root, allowedPrefix, "linked"), "junction");
	const port = filePort();
	for (const path of [
		`${allowedPrefix}/missing.md`, `${allowedPrefix}/linked/sample.md`, `${protectedPrefix}/sample.md`,
		"_topics/sample.md", `${allowedPrefix}/../apparel-private/sample.md`, `${allowedPrefix}/sample.html`,
	]) {
		await expect(port.get(path), path).rejects.toMatchObject(missing);
	}
});

it("rejects invalid query input before reading the corpus or embedding", async () => {
	const loadClock = vi.fn(() => 0);
	const embedQuery = vi.spyOn(embed, "embedQuery");
	const port = createFileCorpusSectionPort({
		canonicalNodeId, definition, protectedPrefixes: [], corpus: {...corpus(), now: loadClock},
	});
	for (const request of [{query: ""}, {query: "a".repeat(513)}, {query: "wool", regex: true}, {query: "wool", regex: false}]) {
		await expect(port.search(request)).rejects.toBeInstanceOf(CorpusSectionValidationError);
	}
	expect(loadClock).not.toHaveBeenCalled();
	expect(embedQuery).not.toHaveBeenCalled();
	await expect(port.search({query: "a".repeat(512)})).resolves.toEqual([]);
});

it("keeps scoped hits, order, scores, and counts separate in both cache warm-up orders", async () => {
	const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const vector = Float32Array.from({length: embed.EMBED_DIM}, (_, index) => Number(index === 0));
	vi.spyOn(embed, "embedQuery").mockResolvedValue(vector);
	const passages = vi.spyOn(embed, "embedPassages").mockImplementation(async (texts) => texts.map(() => vector));
	await write(`${allowedPrefix}/wrap.md`, "# Wrap\n\nWool and linen.\n");
	const request = {query: "wool"};
	for (const dense of [false, true]) {
		vi.stubEnv("CAIRN_DISABLE_DENSE", dense ? "0" : "1");
		const outside = `${protectedPrefix}/warm.md`;
		const initialVectors = vecCacheCount();
		const baseline = await filePort().search(request);
		expect(vecCacheCount()).toBe(initialVectors);
		expect(baseline.map(({path}) => path).sort()).toEqual([docPath, `${allowedPrefix}/wrap.md`]);
		await write(outside, "# Wool\n\nWool wool wool.\n");
		for (const globalFirst of [false, true]) {
			clearCorpusCache();
			const global = () => searchDocs({...request, corpus: corpus()});
			if (globalFirst) expect((await global()).map(({path}) => path)).toContain(outside);
			const indexStats = getLastVecBuildStats();
			const vectorCount = vecCacheCount();
			stderr.mockClear();
			passages.mockClear();
			expect(await filePort().search(request)).toEqual(baseline);
			expect(stderr).not.toHaveBeenCalled();
			expect(getLastVecBuildStats()).toBe(indexStats);
			expect(vecCacheCount()).toBe(vectorCount);
			const embedded = passages.mock.calls.flat(2);
			expect(embedded).toHaveLength(dense ? 2 : 0);
			expect(embedded.some((text) => text.includes("Wool wool wool."))).toBe(false);
			if (!globalFirst) expect((await global()).map(({path}) => path)).toContain(outside);
		}
		await rm(join(root, outside));
		clearCorpusCache();
	}
});

it("ignores coverage failures outside the section and redacts failures inside it", {skip: process.platform === "win32"}, async () => {
	const outside = `${protectedPrefix}/unreadable.md`;
	await write(outside);
	await chmod(join(root, outside), 0o000);
	await expect(filePort().get(docPath)).resolves.toMatchObject({path: docPath});
	await expect(filePort().list()).resolves.toHaveLength(1);
	const inside = `${allowedPrefix}/unreadable.md`;
	await write(inside);
	await chmod(join(root, inside), 0o000);
	const failure = {code: "CORPUS_INCOMPLETE", message: "Corpus section coverage is incomplete"};
	await expect(filePort().get(docPath)).rejects.toMatchObject(failure);
	await expect(filePort().list()).rejects.toMatchObject(failure);
	await expect(filePort().search({query: "wool"})).rejects.toMatchObject(failure);
});

async function checkPort(port: CorpusSectionPort): Promise<void> {
	expect((await port.list()).map(({path}) => path)).toEqual([docPath, `${allowedPrefix}/wrap.md`]);
	expect(await port.get(docPath)).toMatchObject({path: docPath, content: docContent});
	await expect(port.get("elsewhere.md")).rejects.toMatchObject(missing);
	expect((await port.search({query: "wool"})).map(({path}) => path)).toEqual([docPath]);
}

it("serves the same read contract through file and in-memory adapters", async () => {
	const wrap = `${allowedPrefix}/wrap.md`;
	const host = createFileCorpusSectionPort({
		canonicalNodeId, definition: {...definition, excludedPrefixes: [`${allowedPrefix}/excluded`]},
		protectedPrefixes: [protectedPrefix], corpus: corpus(),
	});
	await write(wrap, "# Wrap\n\nLinen.\n");
	await write("_agent-profiles/profile.md");
	await write(`${allowedPrefix}/page.html`, "<p>Wool</p>");
	await write(`${allowedPrefix}/excluded/sample.md`);
	await write(`${protectedPrefix}/sample.md`);
	const item = {path: docPath, h1: "Coat", suffix: "none" as const, mtimeMs: 0};
	const memory: CorpusSectionPort = {
		async list() { return [item, {...item, path: wrap, h1: "Wrap"}]; },
		async get(path) {
			if (path !== docPath) throw new ReadError("NOT_FOUND", missing.message);
			return {...item, content: docContent, redactions: 0};
		},
		async search() {
			return [{...item, score: 1, matchedIn: ["body"], snippet: null, provenance: readProvenance(docPath, docContent)}];
		},
	};
	await checkPort(host);
	await checkPort(memory);
});
