import {describe, expect, it} from "vitest";

import {
	bundleFileName,
	orphanedStagingFiles,
	prunableBundles,
	stagingFileName,
} from "./bundle-identity.ts";

describe("orphanedStagingFiles", () => {
	const bundle = "server-4de6180-20260821T174549029Z.mjs";
	const dead = stagingFileName(4242, bundle);
	const live = stagingFileName(777, bundle);
	const isRunning = (pid: number) => pid === 777;

	it("reclaims a staging file whose build is gone", () => {
		expect(orphanedStagingFiles([dead, live, bundle], isRunning)).toEqual([dead]);
	});
});

describe("bundleFileName", () => {

	it("separates two builds inside the same second", () => {
		// Truncating to the second collapsed these to one name, so a server
		// comparing resolved paths would read two bundles as the same build.
		const first = bundleFileName("4de6180-dirty", "2026-08-21T17:45:49.029Z");
		const second = bundleFileName("4de6180-dirty", "2026-08-21T17:45:49.731Z");
		expect(first).not.toBe(second);
	});
});

describe("prunableBundles", () => {
	const newestFirst = ["server-e.mjs", "server-d.mjs", "server-c.mjs", "server-b.mjs", "server-a.mjs"];

	it("keeps the newest and prunes the rest", () => {
		expect(prunableBundles(newestFirst, ["server-e.mjs"], 2)).toEqual([
			"server-c.mjs",
			"server-b.mjs",
			"server-a.mjs",
		]);
	});

	it("spares the entry target published by an overlapping build", () => {
		// This build made server-e; a concurrent build published server-b and the
		// entry now points there. Pruning server-b would dangle the entry.
		expect(prunableBundles(newestFirst, ["server-e.mjs", "server-b.mjs"], 2)).toEqual([
			"server-c.mjs",
			"server-a.mjs",
		]);
	});
});
