import {describe, expect, it} from "vitest";
import {WriteError} from "./errors.ts";
import {findCaseAlias} from "./case-alias.ts";

/** An in-memory directory tree, keyed by absolute directory path, so the case rule runs the same on any filesystem. */
function listingOf(tree: Record<string, string[]>): (directory: string) => Promise<string[]> {
	return (directory) => {
		const entries = tree[directory.replaceAll("\\", "/")];
		if (entries === undefined) {
			const missing = Object.assign(new Error(`ENOENT: ${directory}`), {code: "ENOENT"});
			return Promise.reject(missing);
		}
		return Promise.resolve(entries);
	};
}

const TREE = {
	"/root": ["_global"],
	"/root/_global": ["personal"],
	"/root/_global/personal": ["proj"],
	"/root/_global/personal/proj": ["handoffs"],
	"/root/_global/personal/proj/handoffs": ["2026-10-08-alpha-handoff.md", "INDEX.md"],
};

describe("findCaseAlias", () => {
	it("returns null for a path that matches the tree exactly", async () => {
		expect(await findCaseAlias("/root", "_global/personal/proj/handoffs/2026-10-08-alpha-handoff.md", listingOf(TREE))).toBeNull();
	});

	it("returns the real path when the filename differs only in case", async () => {
		expect(await findCaseAlias("/root", "_global/personal/proj/handoffs/2026-10-08-alpha-HANDOFF.md", listingOf(TREE))).toBe(
			"_global/personal/proj/handoffs/2026-10-08-alpha-handoff.md",
		);
	});

	it("returns the real path when a folder differs only in case", async () => {
		expect(await findCaseAlias("/root", "_global/Personal/proj/handoffs/INDEX.md", listingOf(TREE))).toBe(
			"_global/personal/proj/handoffs/INDEX.md",
		);
	});

	it("returns null when nothing on disk matches, even ignoring case", async () => {
		expect(await findCaseAlias("/root", "_global/personal/proj/handoffs/2026-10-08-beta-handoff.md", listingOf(TREE))).toBeNull();
		expect(await findCaseAlias("/root", "_global/personal/other/notes.md", listingOf(TREE))).toBeNull();
	});

	it("prefers an exact entry over a case variant that also exists", async () => {
		const both = {...TREE, "/root/_global/personal/proj/handoffs": ["2026-10-08-alpha-handoff.md", "2026-10-08-alpha-HANDOFF.md"]};
		expect(await findCaseAlias("/root", "_global/personal/proj/handoffs/2026-10-08-alpha-HANDOFF.md", listingOf(both))).toBeNull();
	});

	it("reports a listing failure other than a missing folder as an IO error", async () => {
		const failing = (): Promise<string[]> => Promise.reject(Object.assign(new Error("EACCES: denied"), {code: "EACCES"}));
		await expect(findCaseAlias("/root", "_global/notes.md", failing)).rejects.toSatisfy(
			(error: unknown) => error instanceof WriteError && error.code === "IO_ERROR",
		);
	});
});
