import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {PromoteSecretScanFailedError, ResearchStoreAbsentError} from "./inbox/index.ts";
import {promoteInbox} from "./inbox-publisher.ts";

// The publisher's own scanner, replaced for this file only: the redactor keeps the real patterns.
vi.mock("./secret-scan.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("./secret-scan.ts")>()),
	scanForSecrets: () => {
		throw new Error("scanner module failed");
	},
}));

let scratch: string;
let root: string;

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-promotion-stub-")));
	root = join(scratch, "authoring");
	await mkdir(root, {recursive: true});
	await authorizeRoot(root);
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(scratch, {recursive: true, force: true});
});

describe("promoteInbox with a scanner that cannot run (CAI-2067)", () => {
	it("refuses secret-scan-failed and leaves the entry staged with nothing written", async () => {
		const relative = "_global/personal/proj/plan.md";
		const stagedPath = join(root, "_inbox", ...relative.split("/"));
		await mkdir(dirname(stagedPath), {recursive: true});
		const staged = "---\nsource: mcp:test\ntrust: untrusted\n---\n# Plan\n";
		await writeFile(stagedPath, staged, "utf8");

		const error = await promoteInbox(root, stagedPath, {
			researchEvidenceReader: {read: () => Promise.reject(new ResearchStoreAbsentError("/nowhere/research-runs.db"))},
		}).then(() => null, (caught: unknown) => caught);

		expect(error).toBeInstanceOf(PromoteSecretScanFailedError);
		expect(((error as Error).cause as Error).message).toBe("scanner module failed");
		await expect(readFile(stagedPath, "utf8")).resolves.toBe(staged);
		await expect(readdir(join(root, "_global", "personal", "proj"))).rejects.toThrow(/ENOENT/);
	});
});
