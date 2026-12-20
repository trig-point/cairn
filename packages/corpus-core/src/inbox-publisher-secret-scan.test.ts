import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi, type MockInstance} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {PromoteSecretDetectedError, ResearchStoreAbsentError, type ResearchEvidenceReader} from "./inbox/index.ts";
import {promoteInbox, redactedDestination} from "./inbox-publisher.ts";

const noResearchStore: ResearchEvidenceReader = {
	read: () => Promise.reject(new ResearchStoreAbsentError("/nowhere/research-runs.db")),
};
const PROMOTE_OPTIONS = {researchEvidenceReader: noResearchStore};
const DOC = "_global/personal/proj/plan.md";

// Built at run time so no credential-shaped literal sits in the source.
const TOKEN = `${"gh"}${"p_"}${"Rt4".repeat(12)}`;

let scratch: string;
let root: string;
let stderrWrite: MockInstance<typeof process.stderr.write>;

async function put(relativePath: string, content: string): Promise<string> {
	const absolute = join(root, ...relativePath.split("/"));
	await mkdir(dirname(absolute), {recursive: true});
	await writeFile(absolute, content, "utf8");
	return absolute;
}

async function treeSnapshot(directory: string = scratch, files = new Map<string, string>()): Promise<Map<string, string>> {
	for (const entry of await readdir(directory, {withFileTypes: true})) {
		const absolute = join(directory, entry.name);
		if (entry.isDirectory()) await treeSnapshot(absolute, files);
		else if (entry.isFile()) files.set(absolute, await readFile(absolute, "utf8"));
	}
	return files;
}

function auditLines(): string[] {
	return stderrWrite.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.includes("[cairn-mcp audit]"));
}

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-promotion-scan-")));
	root = join(scratch, "authoring");
	await mkdir(root, {recursive: true});
	await authorizeRoot(root);
	stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
	stderrWrite.mockRestore();
	await rm(scratch, {recursive: true, force: true});
});

describe("promoteInbox rescans the entry before it lands (CAI-2067)", () => {
	it("refuses a token written into the staged file after staging, and the tree is unchanged", async () => {
		// Written straight to disk, so no staging scan ever saw it.
		const stagedPath = await put(`_inbox/${DOC}`, `---\nsource: mcp:test\ntrust: untrusted\n---\n# Plan\n\n${TOKEN}\n`);
		const before = await treeSnapshot();

		await expect(promoteInbox(root, stagedPath, PROMOTE_OPTIONS)).rejects.toBeInstanceOf(PromoteSecretDetectedError);
		expect(await treeSnapshot()).toEqual(before);
		const [line] = auditLines();
		expect(line).toContain('"outcome":"rejected"');
		expect(line).toContain("GitHub personal access token at line 7");
		expect(line).not.toContain(TOKEN);
	});

	it("redacts a destination path that carries the token in every audit field", async () => {
		const promotesTo = `_global/personal/proj/${TOKEN}.md`;
		const stagedPath = await put(`_inbox/${promotesTo}`, "---\nsource: mcp:test\n---\n# Clean\n");

		const error = await promoteInbox(root, stagedPath, PROMOTE_OPTIONS).then(() => null, (caught: unknown) => caught);
		expect(error).toBeInstanceOf(PromoteSecretDetectedError);
		expect((error as PromoteSecretDetectedError).findings).toEqual([
			{kind: "GitHub personal access token", where: "path", line: null, column: null},
		]);
		await expect(readFile(join(root, promotesTo), "utf8")).rejects.toThrow(/ENOENT/);
		const lines = auditLines();
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain(TOKEN);
		expect(lines[0]).toContain("‹redacted:GitHub personal access token›");
		expect(redactedDestination(promotesTo)).toBe("_global/personal/proj/‹redacted:GitHub personal access token›.md");
	});

	it("keeps a token-bearing top-level key and a nested parent key out of the audit line", async () => {
		for (const staged of [
			`---\nsource: mcp:test\n${TOKEN}: yes\n---\n# Plan\n`,
			`---\nsource: mcp:test\n${TOKEN}:\n  child: value\n---\n# Plan\n`,
		]) {
			stderrWrite.mockClear();
			const stagedPath = await put(`_inbox/${DOC}`, staged);
			await expect(promoteInbox(root, stagedPath, PROMOTE_OPTIONS)).rejects.toBeInstanceOf(PromoteSecretDetectedError);
			expect(auditLines()).toHaveLength(1);
			expect(auditLines()[0]).not.toContain(TOKEN);
			await expect(readFile(stagedPath, "utf8")).resolves.toBe(staged);
		}
	});

	it("promotes a clean entry through the real scanner", async () => {
		const stagedPath = await put(`_inbox/${DOC}`, "---\nsource: mcp:test\ntrust: untrusted\n---\n# Plan\n");
		await promoteInbox(root, stagedPath, PROMOTE_OPTIONS);
		await expect(readFile(join(root, DOC), "utf8")).resolves.toBe("---\nsource: mcp:test\ntrust: trusted\n---\n# Plan\n");
	});
});
