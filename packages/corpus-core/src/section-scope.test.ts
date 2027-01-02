import {chmod, link, mkdir, mkdtemp, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {fileSymlinkSkip} from "../../../test-support/symlink.mts";
import {clearCorpusCache} from "./corpus.ts";
import {EMBED_DIM} from "./embed.ts";
import {ReadError} from "./errors.ts";
import type {SearchEmbedding} from "./hybrid.ts";
import {searchDocs} from "./read.ts";
import {readProvenance} from "./read-provenance.ts";
import {computeScopeFingerprint, CorpusSectionValidationError, createFileCorpusSectionPort,
	isPathInSectionScope, normalizeSectionScope, type CorpusSectionPort} from "./section-port.ts";
import {closeVecStore, vecCacheCount} from "./vec-store.ts";
const canonicalNodeId = "host";
const allowedPrefix = "_global/personal/apparel";
const protectedPrefix = "_global/personal/apparel-private";
const docPath = `${allowedPrefix}/coat.md`, wrap = `${allowedPrefix}/wrap.md`, request = {query: "wool"};
const paths = (docs: {path: string}[]) => docs.map(({path}) => path);
const docContent = "# Coat\n\nWool keeps you warm.\n";
const definition = {canonicalNodeId, allowedPrefixes: [allowedPrefix]};
const missing = {code: "NOT_FOUND", message: "No such corpus document"};
let scratch: string, root: string;
const corpus = () => ({aidbRoot: root, forceFresh: true});
const filePort = (embedding?: SearchEmbedding) => createFileCorpusSectionPort({canonicalNodeId, definition, protectedPrefixes: [protectedPrefix], corpus: corpus(), embedding});
async function write(path: string, content = docContent): Promise<void> {
	await mkdir(dirname(join(root, path)), {recursive: true});
	await writeFile(join(root, path), content);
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
	const scope = normalizeSectionScope({...definition, allowedPrefixes: [allowedPrefix, ...reserved], excludedPrefixes: blocked,
		includedPaths: [...blocked.map((path) => `${path}/sample.md`), "loose.md"],
	}, [blocked[0]], canonicalNodeId);
	expect(isPathInSectionScope(scope, docPath)).toBe(true);
	expect(isPathInSectionScope(scope, "loose.md")).toBe(true);
	expect(isPathInSectionScope(scope, "loose.md/nested.md")).toBe(false);
	for (const path of [...reserved, ...blocked, protectedPrefix, `${allowedPrefix}2`]) expect(isPathInSectionScope(scope, `${path}/sample.md`), path).toBe(false);
	const protectedOnly = normalizeSectionScope(definition, [blocked[0]], canonicalNodeId);
	expect(isPathInSectionScope(protectedOnly, `${blocked[0]}/sample.md`)).toBe(false);
	expect(isPathInSectionScope(protectedOnly, `${allowedPrefix}/PROTECTED/sample.md`)).toBe(false);
	expect(isPathInSectionScope(protectedOnly, `${allowedPrefix}/protected./sample.md`)).toBe(false);
	const sigmaPrefix = `${allowedPrefix}/οσ`;
	const finalSigmaPath = `${allowedPrefix}/ος/sample.md`;
	for (const sigmaScope of [normalizeSectionScope(definition, [sigmaPrefix], canonicalNodeId),
		normalizeSectionScope({...definition, excludedPrefixes: [sigmaPrefix]}, [], canonicalNodeId)]) {
		expect(isPathInSectionScope(sigmaScope, finalSigmaPath)).toBe(false);
	}
	const exact = normalizeSectionScope({...definition, allowedPrefixes: [], includedPaths: ["café/coat.md"]}, [], canonicalNodeId);
	expect(isPathInSectionScope(exact, "cafe\u0301/coat.md")).toBe(true);
	expect(isPathInSectionScope(exact, "café/wrap.md")).toBe(false);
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
		for (const call of [() => port.get(docPath), () => port.list(), () => port.search(request)]) await expect(call()).rejects.toMatchObject(missing);
	}
});
it("fingerprints normalized rules and changes on narrowing or withdrawal", () => {
	const initial = normalizeSectionScope(definition, [protectedPrefix, "other"], canonicalNodeId);
	const equivalent = normalizeSectionScope({...definition, allowedPrefixes: [`./${allowedPrefix}/`, allowedPrefix]},
		["other", protectedPrefix.toUpperCase()], canonicalNodeId);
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
	if (!fileSymlinkSkip) await symlink(join(root, docPath), join(root, allowedPrefix, "linked.md"), "file");
	await link(join(root, protectedPrefix, "sample.md"), join(root, allowedPrefix, "linked-copy.md"));
	const skipped = ["node_modules", "_inbox"].map((name) => `${allowedPrefix}/${name}/sample.md`);
	for (const path of skipped) await write(path);
	const port = filePort();
	for (const path of [
		`${allowedPrefix}/missing.md`, `${allowedPrefix}/linked/sample.md`, `${protectedPrefix}/sample.md`,
		"_topics/sample.md", `${allowedPrefix}/../apparel-private/sample.md`, `${allowedPrefix}/sample.html`,
		...skipped, docPath.toUpperCase(),
		`${allowedPrefix}/linked.md`, `${allowedPrefix}/linked-copy.md`, `${allowedPrefix}/secrets./doc.md`,
	]) {
		await expect(port.get(path), path).rejects.toMatchObject(missing);
	}
	expect(paths(await port.list())).toEqual([docPath]);
	expect(paths((await port.search(request)).hits)).toEqual([docPath]);
});

function topicPort(topicSlugs: readonly string[], protectedPrefixes?: readonly string[], onDiagnostic?: (message: string) => void) {
	return createFileCorpusSectionPort({kind: "topics", canonicalNodeId, topicSlugs, corpus: corpus(),
		...(protectedPrefixes === undefined ? {} : {protectedPrefixes}),
		...(onDiagnostic === undefined ? {} : {onDiagnostic})});
}

const topicManifest = (...docs: string[]) => `---\ntitle: Clothing\ndocs:\n${docs.map((path) => `  - ${path}\n`).join("")}---\n`;

it("unions picked topic documents and skips malformed entries without granting folders", async () => {
	await write(wrap);
	await write("folder.md/nested.md");
	await write("other.md");
	await write("_topics/outerwear.md", topicManifest(docPath, "../escape.md", "folder.md", "missing.md"));
	await write("_topics/layers.md", topicManifest(wrap, docPath, "other.html"));
	await write("_topics/other.md", topicManifest("other.md"));
	await write("_topics/broken.md", "# This file has no topic manifest\n");
	await write("_topics/empty.md", topicManifest());
	await mkdir(join(root, "_topics", "unreadable.md"));
	const onDiagnostic = vi.fn<(message: string) => void>();
	const port = topicPort(["outerwear", "layers", "broken", "empty", "missing", "unreadable"], undefined, onDiagnostic);
	expect(paths(await port.list())).toEqual([docPath, wrap]);
	expect(onDiagnostic.mock.calls).toEqual([["Could not read corpus topic unreadable (NOT_FOUND)"]]);
	expect(paths((await port.search(request)).hits).sort()).toEqual([docPath, wrap]);
	for (const path of ["folder.md/nested.md", "folder.md", "other.md", "missing.md"]) {
		await expect(port.get(path)).rejects.toMatchObject(missing);
	}
});

it("rereads topic membership for every operation and grants nothing after reset", async () => {
	const manifest = "_topics/outerwear.md";
	const port = topicPort(["outerwear"]);
	await expect(port.get(docPath)).rejects.toMatchObject(missing);
	await write(manifest, topicManifest(docPath));
	await expect(port.get(docPath)).resolves.toMatchObject({path: docPath});
	expect(await topicPort([]).list()).toEqual([]);
	await write(manifest, topicManifest());
	await expect(port.get(docPath)).rejects.toMatchObject(missing);
	expect(await port.list()).toEqual([]);
	expect(await port.search(request)).toEqual({hits: [], searchMode: "keyword-only"});
});

it("keeps protected and reserved paths and aliases closed in topic scope", async () => {
	const protectedDoc = `${protectedPrefix}/sample.md`;
	const reservedDoc = "_agent-profiles/prompt.md";
	await write(protectedDoc);
	await write(reservedDoc);
	await mkdir(join(root, "_topics"));
	await symlink(join(root, protectedPrefix), join(root, "linked"), "junction");
	const alias = "linked/sample.md";
	const hardLink = "hard-link.md";
	const linkedTopicDoc = "linked-topic-document.md";
	const hardLinkSource = `${protectedPrefix}/hard-link-source.md`;
	await write(linkedTopicDoc);
	await write(hardLinkSource);
	await write("linked-topic-manifest.md", topicManifest(linkedTopicDoc));
	await link(join(root, "linked-topic-manifest.md"), join(root, "_topics", "linked.md"));
	await link(join(root, hardLinkSource), join(root, hardLink));
	await write("_topics/outerwear.md", topicManifest(docPath, protectedDoc, reservedDoc, alias, hardLink, "_topics/outerwear.md"));
	const port = topicPort(["outerwear", "linked"], [protectedPrefix.toUpperCase()]);
	expect(paths(await port.list())).toEqual([docPath]);
	for (const path of [protectedDoc, reservedDoc, alias, hardLink, linkedTopicDoc, "_topics/outerwear.md"]) {
		await expect(port.get(path)).rejects.toMatchObject(missing);
	}
});

it("reads a picked document without opening unreadable siblings", {skip: process.platform === "win32"}, async () => {
	await write(wrap);
	await write("_topics/outerwear.md", topicManifest(docPath, wrap));
	await chmod(join(root, wrap), 0o000);
	try {
		const port = topicPort(["outerwear"], []);
		await expect(port.get(docPath)).resolves.toMatchObject({path: docPath, content: docContent});
		await expect(port.get(wrap)).rejects.toMatchObject(missing);
	} finally {
		await chmod(join(root, wrap), 0o600);
	}
});

it("rejects invalid query input before reading the corpus or embedding", async () => {
	const port = filePort();
	for (const request of [{query: ""}, {query: "a".repeat(513)}, {query: "wool", regex: true}, {query: "wool", regex: false}]) {
		await expect(port.search(request)).rejects.toBeInstanceOf(CorpusSectionValidationError);
	}
	vi.stubEnv("CAIRN_DISABLE_DENSE", "0");
	await expect(port.search({query: "a".repeat(512)})).resolves.toEqual({hits: [], searchMode: "keyword-only"});
});

it("counts supplementary characters once at the scoped search limit", async () => {
	const port = filePort();
	const query = "\u{10400}".repeat(512);
	await expect(port.search({query})).resolves.toEqual({hits: [], searchMode: "keyword-only"});
	await expect(port.search({query: `${query}\u{10400}`})).rejects.toBeInstanceOf(CorpusSectionValidationError);
});

async function checkPrivateKeySnippets(embedding: SearchEmbedding, embedded: () => string[]): Promise<void> {
	const password = ["example", "dotted", "password", "value"].join(".");
	for (const [label, keyBody] of [[["PRIVATE", "KEY"].join(" "), "FAKEPEMBODYEXAMPLE"],
		[["PGP", "PRIVATE", "KEY", "BLOCK"].join(" "), "FAKEPGPBODYEXAMPLE"]]) {
		await write(docPath, `# Coat\n-----BEGIN ${label}-----\nWool ${keyBody}\n-----END ${label}-----\nWool password: ${password}\n`);
		const {hits} = await filePort(embedding).search(request);
		const snippet = hits.find(({path}) => path === docPath)?.snippet;
		expect(snippet).toContain("‹redacted:PEM private key block›");
		expect(await filePort().get(docPath)).not.toHaveProperty("sha256");
		for (const secret of [keyBody, password]) {
			expect(snippet).not.toContain(secret);
			expect(embedded().join("\n")).not.toContain(secret);
		}
	}
}
it("keeps scoped hits, order, scores, and counts separate in both cache warm-up orders", async () => {
	const stderr = vi.spyOn(console, "error");
	const vector = Float32Array.from({length: EMBED_DIM}, (_, index) => Number(index === 0));
	const passages = vi.fn((texts: string[]) => Promise.resolve(texts.map(() => vector)));
	const embedding: SearchEmbedding = {passages, query: () => Promise.resolve(vector)};
	await write(wrap, "# Wrap\n\nWool and linen.\n");
	for (const dense of [false, true]) {
		vi.stubEnv("CAIRN_DISABLE_DENSE", dense ? "0" : "1");
		const outside = `${protectedPrefix}/warm.md`;
		const port = filePort(dense ? embedding : undefined);
		const baseline = await port.search(request);
		expect(baseline.searchMode).toBe(dense ? "hybrid" : "keyword-only");
		expect(paths(baseline.hits).sort()).toEqual([docPath, wrap]);
		await write(outside, "# Wool\n\nWool wool wool.\n");
		for (const globalFirst of [false, true]) {
			clearCorpusCache();
			const global = async () => {
				vi.stubEnv("CAIRN_DISABLE_DENSE", "1");
				expect(paths(await searchDocs({...request, corpus: corpus()}))).toContain(outside);
				vi.stubEnv("CAIRN_DISABLE_DENSE", dense ? "0" : "1");
			};
			if (globalFirst) await global();
			const vectorCount = vecCacheCount();
			stderr.mockClear();
			passages.mockClear();
			expect(await port.search(request)).toEqual(baseline);
			expect(stderr).not.toHaveBeenCalled();
			expect(vecCacheCount()).toBe(vectorCount);
			expect(passages.mock.calls.flat(2)).toHaveLength(dense ? 2 : 0);
			if (!globalFirst) await global();
		}
		await rm(join(root, outside));
	}
	const bad = Float32Array.of(1);
	for (const replacement of [{passages: () => Promise.resolve([bad])}, {query: () => Promise.resolve(bad)}]) {
		await expect(filePort({...embedding, ...replacement}).search(request)).resolves.toMatchObject({searchMode: "keyword-only"});
	}
	await checkPrivateKeySnippets(embedding, () => passages.mock.calls.flat(2));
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
				await expect(port.search(request)).rejects.toMatchObject(failure);
			} finally {
				await chmod(blocked, 0o700);
			}
		}
	} finally {
		await chmod(join(root, outside), 0o700);
	}
});
async function checkPort(port: CorpusSectionPort): Promise<void> {
	expect(paths(await port.list())).toEqual([docPath, wrap]);
	expect(await port.get(docPath)).toMatchObject({path: docPath, content: docContent});
	await expect(port.get("elsewhere.md")).rejects.toMatchObject(missing);
	expect(paths((await port.search(request)).hits)).toEqual([docPath]);
}
it("serves the same read contract through file and in-memory adapters", async () => {
	const host = createFileCorpusSectionPort({canonicalNodeId, definition: {...definition, excludedPrefixes: [`${allowedPrefix}/excluded`]},
		protectedPrefixes: [protectedPrefix], corpus: corpus()});
	await write(wrap, "# Wrap\n\nLinen.\n");
	await write(`${allowedPrefix}/excluded/sample.md`);
	const item = {path: docPath, h1: "Coat", suffix: "none" as const, mtimeMs: 0};
	const memory: CorpusSectionPort = {
		list: () => Promise.resolve([item, {...item, path: wrap, h1: "Wrap"}]),
		get: (path) => path === docPath ? Promise.resolve({...item, content: docContent, redactions: 0})
			: Promise.reject(new ReadError("NOT_FOUND", missing.message)),
		search: () => Promise.resolve({hits: [{...item, score: 1, matchedIn: ["body"], snippet: null, provenance: readProvenance(docPath, docContent)}], searchMode: "keyword-only"}),
	};
	for (const port of [host, memory]) await checkPort(port);
	await write(wrap, `# password = ${"a".repeat(24)}\n\nLinen\n`);
	const {h1} = await host.get(wrap);
	expect(h1).toContain("‹redacted:");
	expect(await host.list()).toContainEqual(expect.objectContaining({path: wrap, h1}));
	expect((await host.search({query: "linen"})).hits[0]?.h1).toBe(h1);
});
