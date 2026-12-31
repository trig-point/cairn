import {chmod, mkdir, mkdtemp, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {clearCorpusCache} from "./corpus.ts";
import {EMBED_DIM} from "./embed.ts";
import {ReadError} from "./errors.ts";
import {getLastVecBuildStats, type SearchEmbedding} from "./hybrid.ts";
import {searchDocs} from "./read.ts";
import {readProvenance} from "./read-provenance.ts";
import {
	computeScopeFingerprint, CorpusSectionValidationError, createFileCorpusSectionPort,
	isPathInSectionScope, normalizeSectionScope, type CorpusSectionPort,
} from "./section-scope.ts";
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
const filePort = (embedding?: SearchEmbedding) => createFileCorpusSectionPort({
	canonicalNodeId, definition, protectedPrefixes: [protectedPrefix], corpus: corpus(), embedding,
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
	expect(isPathInSectionScope(scope, docPath)).toBe(true);
	expect(isPathInSectionScope(scope, docPath.toUpperCase())).toBe(false);
	expect(isPathInSectionScope(scope, `${allowedPrefix}2/sample.md`)).toBe(false);
	expect(isPathInSectionScope(scope, "loose.md")).toBe(true);
	expect(isPathInSectionScope(scope, "loose.md/nested.md")).toBe(false);
	for (const path of [...reserved, ...blocked, protectedPrefix]) {
		expect(isPathInSectionScope(scope, `${path}/sample.md`), path).toBe(false);
	}
	const protectedOnly = normalizeSectionScope(definition, [blocked[0]], canonicalNodeId);
	expect(isPathInSectionScope(protectedOnly, `${blocked[0]}/sample.md`)).toBe(false);
	expect(isPathInSectionScope(protectedOnly, `${allowedPrefix}/PROTECTED/sample.md`)).toBe(false);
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
		{...definition, allowedPrefixes: [`./${allowedPrefix}/`, allowedPrefix]},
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
	const skipped = [`${allowedPrefix}/node_modules/sample.md`, `${allowedPrefix}/_inbox/sample.md`];
	for (const path of skipped) await write(path);
	const port = filePort();
	for (const path of [
		`${allowedPrefix}/missing.md`, `${allowedPrefix}/linked/sample.md`, `${protectedPrefix}/sample.md`,
		"_topics/sample.md", `${allowedPrefix}/../apparel-private/sample.md`, `${allowedPrefix}/sample.html`,
		...skipped, docPath.toUpperCase(),
	]) {
		await expect(port.get(path), path).rejects.toMatchObject(missing);
	}
	expect((await port.list()).map(({path}) => path)).toEqual([docPath]);
	expect((await port.search({query: "wool"})).hits.map(({path}) => path)).toEqual([docPath]);
});

it("rejects invalid query input before reading the corpus or embedding", async () => {
	const port = filePort();
	for (const request of [{query: ""}, {query: "a".repeat(513)}, {query: "wool", regex: true}, {query: "wool", regex: false}]) {
		await expect(port.search(request)).rejects.toBeInstanceOf(CorpusSectionValidationError);
	}
	vi.stubEnv("CAIRN_DISABLE_DENSE", "0");
	await expect(port.search({query: "a".repeat(512)})).resolves.toEqual({hits: [], searchMode: "keyword-only"});
});

it("keeps scoped hits, order, scores, and counts separate in both cache warm-up orders", async () => {
	const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const vector = Float32Array.from({length: EMBED_DIM}, (_, index) => Number(index === 0));
	const passages = vi.fn((texts: string[]) => Promise.resolve(texts.map(() => vector)));
	const embedding: SearchEmbedding = {passages, query: () => Promise.resolve(vector)};
	await write(`${allowedPrefix}/wrap.md`, "# Wrap\n\nWool and linen.\n");
	const request = {query: "wool"};
	for (const dense of [false, true]) {
		vi.stubEnv("CAIRN_DISABLE_DENSE", dense ? "0" : "1");
		const outside = `${protectedPrefix}/warm.md`;
		const initialVectors = vecCacheCount();
		const port = filePort(dense ? embedding : undefined);
		const baseline = await port.search(request);
		expect(baseline.searchMode).toBe(dense ? "hybrid" : "keyword-only");
		expect(vecCacheCount()).toBe(initialVectors);
		expect(baseline.hits.map(({path}) => path).sort()).toEqual([docPath, `${allowedPrefix}/wrap.md`]);
		await write(outside, "# Wool\n\nWool wool wool.\n");
		for (const globalFirst of [false, true]) {
			clearCorpusCache();
			const global = async () => {
				vi.stubEnv("CAIRN_DISABLE_DENSE", "1");
				try { return await searchDocs({...request, corpus: corpus()}); }
				finally { vi.stubEnv("CAIRN_DISABLE_DENSE", dense ? "0" : "1"); }
			};
			if (globalFirst) expect((await global()).map(({path}) => path)).toContain(outside);
			const indexStats = getLastVecBuildStats();
			const vectorCount = vecCacheCount();
			stderr.mockClear();
			passages.mockClear();
			expect(await port.search(request)).toEqual(baseline);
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
	const malformed = () => Promise.resolve([Float32Array.of(1)]);
	await expect(filePort({...embedding, passages: malformed}).search(request))
		.resolves.toMatchObject({searchMode: "keyword-only"});
	await expect(filePort({...embedding, query: () => Promise.resolve(Float32Array.of(1))}).search(request))
		.resolves.toMatchObject({searchMode: "keyword-only"});
});

it("ignores coverage failures outside the section and redacts failures inside it", {skip: process.platform === "win32"}, async () => {
	const outside = `${protectedPrefix}/unreadable.md`;
	await write(outside);
	const failure = {code: "CORPUS_INCOMPLETE", message: "Corpus section coverage is incomplete"};
	const diagnostics = vi.spyOn(process.stderr, "write");
	await chmod(join(root, outside), 0o000);
	try {
		await expect(filePort().get(docPath)).resolves.toMatchObject({path: docPath});
		expect(diagnostics.mock.calls.some(([line]) => String(line).includes(outside))).toBe(false);
		for (const relative of ["unreadable.md", "unreadable/note.md", "unreadable note.md"]) {
			const inside = `${allowedPrefix}/${relative}`;
			await write(inside);
			const blocked = join(root, allowedPrefix, relative.split("/")[0]);
			await chmod(blocked, 0o000);
			try {
				const port = filePort();
				await expect(port.get(relative.includes(" ") ? docPath : inside)).rejects.toMatchObject(failure);
				await expect(port.list()).rejects.toMatchObject(failure);
				await expect(port.search({query: "wool"})).rejects.toMatchObject(failure);
			} finally {
				await chmod(blocked, 0o700);
			}
		}
	} finally {
		await chmod(join(root, outside), 0o700);
	}
});

async function checkPort(port: CorpusSectionPort): Promise<void> {
	expect((await port.list()).map(({path}) => path)).toEqual([docPath, `${allowedPrefix}/wrap.md`]);
	expect(await port.get(docPath)).toMatchObject({path: docPath, content: docContent});
	await expect(port.get("elsewhere.md")).rejects.toMatchObject(missing);
	expect((await port.search({query: "wool"})).hits.map(({path}) => path)).toEqual([docPath]);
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
		list: () => Promise.resolve([item, {...item, path: wrap, h1: "Wrap"}]),
		get: (path) => path === docPath ? Promise.resolve({...item, content: docContent, redactions: 0})
			: Promise.reject(new ReadError("NOT_FOUND", missing.message)),
		search: () => Promise.resolve({hits: [{...item, score: 1, matchedIn: ["body"], snippet: null, provenance: readProvenance(docPath, docContent)}], searchMode: "keyword-only"}),
	};
	await checkPort(host);
	await checkPort(memory);
	await write(wrap, `# password = ${"a".repeat(24)}\n\nLinen\n`);
	const {h1} = await host.get(wrap);
	expect(h1).toContain("‹redacted:");
	expect(await host.list()).toContainEqual(expect.objectContaining({path: wrap, h1}));
	expect((await host.search({query: "linen"})).hits[0]?.h1).toBe(h1);
});
