import {existsSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {closeVecStore, getCachedVectors, hashChunk, putVectors} from "./vec-store.ts";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cairn-vec-test-"));
	process.env.CAIRN_VEC_DB = join(dir, "vec.db");
});
afterEach(() => {
	closeVecStore();
	delete process.env.CAIRN_VEC_DB;
	rmSync(dir, {recursive: true, force: true});
});

describe("hashChunk", () => {
	it("is deterministic and content-sensitive", () => {
		expect(hashChunk("abc")).toBe(hashChunk("abc"));
		expect(hashChunk("abc")).not.toBe(hashChunk("abd"));
	});
});

describe("vec-store round-trip", () => {
	it("keeps its default database in the home cache folder whatever XDG_CACHE_HOME says", () => {
		delete process.env.CAIRN_VEC_DB;
		vi.stubEnv("HOME", dir);
		vi.stubEnv("USERPROFILE", dir);
		vi.stubEnv("XDG_CACHE_HOME", join(dir, "moved"));
		putVectors([{hash: "h", vec: Float32Array.from([1])}]);
		expect(existsSync(join(dir, ".cache", "cairn", "aidb-vec.db"))).toBe(true);
		vi.unstubAllEnvs();
	});

	it("stores and retrieves float vectors by hash", () => {
		const a = Float32Array.from([0.1, -0.2, 0.3, 0.4]);
		const b = Float32Array.from([1, 2, 3, 4]);
		putVectors([
			{hash: "h1", vec: a},
			{hash: "h2", vec: b},
		]);
		const got = getCachedVectors(["h1", "h2", "missing"]);
		expect(got.size).toBe(2);
		expect(Array.from(got.get("h1") as Float32Array)).toEqual(Array.from(a));
		expect(Array.from(got.get("h2") as Float32Array)).toEqual(Array.from(b));
		expect(got.has("missing")).toBe(false);
	});

	it("persists across a reopen (cache survives the session)", () => {
		putVectors([{hash: "keep", vec: Float32Array.from([9, 8, 7])}]);
		closeVecStore(); // drop handle; same CAIRN_VEC_DB path reopens
		const got = getCachedVectors(["keep"]);
		expect(Array.from(got.get("keep") as Float32Array)).toEqual([9, 8, 7]);
	});

	it("upsert replaces an existing hash", () => {
		putVectors([{hash: "h", vec: Float32Array.from([1, 1])}]);
		putVectors([{hash: "h", vec: Float32Array.from([2, 2])}]);
		expect(Array.from(getCachedVectors(["h"]).get("h") as Float32Array)).toEqual([2, 2]);
	});

	it("handles an empty request", () => {
		expect(getCachedVectors([]).size).toBe(0);
		expect(() => putVectors([])).not.toThrow();
	});
});
