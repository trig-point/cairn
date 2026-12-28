import {mkdtemp, readFile, readdir, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

import type {HandoffRecord} from "./cockpit-handoff.ts";

// Keep os.homedir() in the temporary fixture on both POSIX and Windows.
let home: string;
let prevHome: string | undefined;
let prevUserProfile: string | undefined;

beforeEach(async () => {
	prevHome = process.env.HOME;
	prevUserProfile = process.env.USERPROFILE;
	home = await mkdtemp(join(tmpdir(), "cairn-handoff-test-"));
	process.env.HOME = home;
	process.env.USERPROFILE = home;
});

afterEach(async () => {
	if (prevHome === undefined) delete process.env.HOME;
	else process.env.HOME = prevHome;
	if (prevUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = prevUserProfile;
	await rm(home, {recursive: true, force: true});
});

const {writeHandoff, handoffDir, MAX_SUMMARY_BYTES} = await import("./cockpit-handoff.ts");

describe("writeHandoff", () => {
	it("queues under the home cache folder whatever XDG_CACHE_HOME says", () => {
		vi.stubEnv("XDG_CACHE_HOME", join(home, "moved"));
		expect(handoffDir()).toBe(join(home, ".cache", "cairn", "cockpit", "handoff"));
		vi.unstubAllEnvs();
	});

	it("persists a descriptor with all fields into the handoff queue", async () => {
		const res = await writeHandoff({
			summary: "# Handoff\nDid X, remains Y.",
			title: "CAI-149 transfer",
			cwd: "/Users/me/proj",
			source: "warp:claude",
		});

		expect(res.path).toBe(join(handoffDir(), `${res.id}.json`));
		const record = JSON.parse(await readFile(res.path, "utf8")) as HandoffRecord;
		expect(record).toMatchObject({
			id: res.id,
			title: "CAI-149 transfer",
			summary: "# Handoff\nDid X, remains Y.",
			cwd: "/Users/me/proj",
			source: "warp:claude",
		});
		expect(typeof record.createdAt).toBe("string");
		expect(Number.isNaN(Date.parse(record.createdAt))).toBe(false);
	});

	it("defaults title and source, nulls a blank cwd", async () => {
		const res = await writeHandoff({summary: "work", title: "", cwd: "  "});
		const record = JSON.parse(await readFile(res.path, "utf8")) as HandoffRecord;
		expect(record.title).toBe("Session handoff");
		expect(record.source).toBe("mcp:unknown");
		expect(record.cwd).toBeNull();
	});

	it("rejects an empty summary", async () => {
		await expect(writeHandoff({summary: "   ", title: "t"})).rejects.toThrow(/summary is empty/);
	});

	it("rejects a summary over the byte cap", async () => {
		const huge = "x".repeat(MAX_SUMMARY_BYTES + 1);
		await expect(writeHandoff({summary: huge, title: "t"})).rejects.toThrow(/over the .* cap/);
	});

	it("leaves no temp file behind (atomic publish)", async () => {
		await writeHandoff({summary: "work", title: "t"});
		const entries = await readdir(handoffDir());
		expect(entries.every((e) => e.endsWith(".json") && !e.startsWith("."))).toBe(true);
		expect(entries).toHaveLength(1);
	});
});
