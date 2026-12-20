import {describe, expect, it} from "vitest";

import {adapterDigest, renderTemplate, resolveAdapter, truncateAndRenormalize, vectorNorm, type EmbeddingAdapter} from "./bakeoff-adapters.ts";

/** Every leaf field's path, so the digest test cannot skip a field added later. */
function leafPaths(value: unknown, prefix: readonly string[] = []): string[][] {
	if (value !== null && typeof value === "object") return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => leafPaths(entry, [...prefix, key]));
	return [[...prefix]];
}

function withLeaf(adapter: EmbeddingAdapter, path: readonly string[]): EmbeddingAdapter {
	const copy = structuredClone(adapter) as unknown as Record<string, unknown>;
	let cursor = copy;
	for (const key of path.slice(0, -1)) cursor = cursor[key] as Record<string, unknown>;
	const last = path[path.length - 1];
	const current = cursor[last];
	cursor[last] = typeof current === "number" ? current + 1 : typeof current === "boolean" ? !current : `${String(current)}x`;
	return copy as unknown as EmbeddingAdapter;
}

describe("adapter digest", () => {
	const base = resolveAdapter("qwen3-embedding-0.6b");

	it("changes when any single field changes", () => {
		const unchanged = leafPaths(base).filter((path) => adapterDigest(withLeaf(base, path)) === adapterDigest(base));
		expect(unchanged).toEqual([]);
	});

	it.each([
		["runtime image", ["runtime", "image"]],
		["runtime image digest", ["runtime", "imageDigest"]],
		["runtime version", ["runtime", "version"]],
		["tokenizer", ["tokenizer", "sha256"]],
		["query template", ["queryTemplate"]],
		["passage template", ["passageTemplate"]],
		["pooling", ["pooling"]],
		["model revision", ["model", "revision"]],
		["native dimension", ["nativeDimension"]],
	])("pins the %s", (_label, path) => {
		expect(adapterDigest(withLeaf(base, path))).not.toBe(adapterDigest(base));
	});

});

describe("adapters", () => {

	it("renders the query template around the query and leaves passages raw", () => {
		const adapter = resolveAdapter("qwen3-embedding-4b");
		expect(renderTemplate(adapter.queryTemplate, "where is the cache")).toBe("Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: where is the cache");
		expect(renderTemplate(adapter.passageTemplate, "raw text")).toBe("raw text");
		expect(() => renderTemplate("no slot", "text")).toThrow(/INVALID_ARGUMENTS/);
	});
});

describe("truncation", () => {
	it("keeps the leading components and renormalizes", () => {
		const truncated = truncateAndRenormalize(new Float32Array([3, 4, 12]), 2);
		expect([...truncated]).toEqual([Math.fround(0.6), Math.fround(0.8)]);
		expect(Math.abs(vectorNorm(truncated) - 1)).toBeLessThanOrEqual(1e-5);
	});

});
