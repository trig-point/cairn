import {linkSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe, expect, it} from "vitest";

import {

	createBundleStalenessCheck,
} from "./bundle-staleness.ts";

describe("createBundleStalenessCheck", () => {

	it("detects a replaced hard-link entry and recovers when the original inode is restored", () => {
		const root = mkdtempSync(join(tmpdir(), "mcp-hardlink-check-"));
		try {
			const loaded = join(root, "server-loaded.mjs");
			const replacement = join(root, "server-new.mjs");
			const entry = join(root, "server.mjs");
			const staging = join(root, "entry-next");
			writeFileSync(loaded, "original");
			writeFileSync(replacement, "replacement");
			linkSync(loaded, entry);
			const check = createBundleStalenessCheck("real-build", loaded);
			expect(check().kind).toBe("current");
			linkSync(replacement, staging);
			renameSync(staging, entry);
			expect(check().kind).toBe("stale");
			linkSync(loaded, staging);
			renameSync(staging, entry);
			expect(check().kind).toBe("current");
		} finally {
			rmSync(root, {recursive: true, force: true});
		}
	});

	it("checks the current entry afresh and recovers after an unresolved entry is reset", () => {
		const root = mkdtempSync(join(tmpdir(), "mcp-staleness-check-"));
		try {
			const loaded = join(root, "server-loaded.mjs");
			writeFileSync(loaded, "");
			const check = createBundleStalenessCheck("real-build", loaded);
			expect(check().kind).toBe("unknown");
			(process.platform === "win32" ? linkSync : symlinkSync)(loaded, join(root, "server.mjs"));
			expect(check()).toEqual({kind: "current"});
		} finally {
			rmSync(root, {recursive: true, force: true});
		}
	});
});
