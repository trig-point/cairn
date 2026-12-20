import {fileSymlinkSkip, linkDirectory} from "../../../test-support/symlink.mts";
const fileSymlinkSuffix = fileSymlinkSkip ? ` (${fileSymlinkSkip})` : "";
import {mkdtemp, mkdir, readdir, readFile, rename, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {holdWithoutDeleteSharing} from "../test/support/windows-file-holder.testing.ts";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {WriteError} from "./errors.ts";
import {publishToLive} from "./stage-live.ts";
let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-live-test-"));
	await authorizeRoot(root);
});
afterEach(async () => {
	await rm(root, {recursive: true, force: true});
});

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await fn();
	} catch (err) {
		return err instanceof WriteError ? err.code : "OTHER";
	}
	return undefined;
}

describe("publishToLive", () => {
	it("writes directly under the live root (no _inbox/ indirection)", async () => {
		const rel = "_global/personal/proj/handoffs/2026-07-02-x-handoff.md";
		const res = await publishToLive(rel, "hello", root);
		expect(res.promotesTo).toBe(rel);
		expect(res.stagedRelativePath).toBe(rel);
		expect(res.absolutePath.endsWith(join(...rel.split("/")))).toBe(true);
		expect(await readFile(res.absolutePath, "utf8")).toBe("hello");
		// no _inbox artifact
		await expect(readFile(join(root, "_inbox", ...rel.split("/")), "utf8")).rejects.toThrow();
	});

	it("is create-only by default: a second publish to the same path fails", async () => {
		const rel = "_global/foo.md";
		await publishToLive(rel, "one", root);
		let waits = 0;
		const result = await code(() => publishToLive(rel, "two", root, {
			waitForRename: () => {
				waits++;
				return Promise.resolve();
			},
		}));
		expect(result).toBe("ALREADY_EXISTS");
		expect(waits).toBe(0);
		expect(await readFile(join(root, rel), "utf8")).toBe("one");
	});

	it("overwrites in place with opts.overwrite (atomic rename)", async () => {
		const rel = "_global/bar.md";
		await publishToLive(rel, "one", root);
		const res = await publishToLive(rel, "two", root, {overwrite: true});
		expect(await readFile(res.absolutePath, "utf8")).toBe("two");
	});

	it("refuses the retry when the target parent changes", {skip: process.platform !== "win32"}, async () => {
		const rel = "_global/bar.md";
		const {absolutePath} = await publishToLive(rel, "one", root);
		const parent = join(root, "_global");
		const movedParent = join(root, "moved");
		const release = await holdWithoutDeleteSharing(absolutePath);
		try {
			await expect(publishToLive(rel, "two", root, {
				overwrite: true,
				waitForRename: async () => {
					await release();
					const [tempFile] = (await readdir(parent)).filter((name) => name.endsWith(".tmp"));
					if (!tempFile) throw new Error("Overwrite temporary file is missing");
					await rename(parent, movedParent);
					await mkdir(parent);
					await writeFile(absolutePath, "replacement parent");
					await rename(join(movedParent, tempFile), join(parent, tempFile));
				},
			})).rejects.toMatchObject({code: "ESCAPES_ROOT"});
			expect(await readFile(absolutePath, "utf8")).toBe("replacement parent");
		} finally {
			await release();
		}
	});

	it("keeps the same temporary file through retries and cleans it up on failure", {skip: process.platform !== "win32"}, async () => {
		const rel = "_global/bar.md";
		const {absolutePath} = await publishToLive(rel, "one", root);
		const parent = join(root, "_global");
		const release = await holdWithoutDeleteSharing(absolutePath);
		const temporaryFiles = async () => (await readdir(parent)).filter((name) => name.endsWith(".tmp"));
		const observations: {names: string[]; content: string | undefined}[] = [];
		try {
			const publication = publishToLive(rel, "two", root, {
				overwrite: true,
				waitForRename: async () => {
					const names = await temporaryFiles();
					const [tempFile] = names;
					const content = tempFile === undefined ? undefined : await readFile(join(parent, tempFile), "utf8");
					observations.push({names, content});
				},
			});
			await expect(publication).rejects.toMatchObject({code: "IO_ERROR"});
			await expect(publication).rejects.toThrow(/EPERM:.*rename/);
			expect(observations.length).toBeGreaterThan(1);
			const firstTemp = observations[0]?.names[0];
			expect(firstTemp).toBeDefined();
			for (const {names, content} of observations) {
				expect(names).toEqual([firstTemp]);
				expect(content).toBe("two");
			}
			expect(await readFile(absolutePath, "utf8")).toBe("one");
			expect(await temporaryFiles()).toEqual([]);
		} finally {
			await release();
		}
	});

	it.each([
		{name: "create", overwrite: false, before: undefined},
		{name: "replace", overwrite: true, before: "one"},
	])("a $name past the deadline refuses with the gate's own error and leaves no staged temp file", async ({overwrite, before}) => {
		const rel = "_global/deadline.md";
		if (before !== undefined) await publishToLive(rel, before, root);
		const refusal = await publishToLive(rel, "two", root, {overwrite, deadline: {remainingMs: () => 0}}).catch((error: unknown) => error);
		expect(refusal).toBeInstanceOf(WriteError);
		expect(refusal).toMatchObject({code: "DEADLINE_EXCEEDED", message: `the write deadline passed before ${overwrite ? "replacing" : "creating"} ${rel}.`});
		expect(await readFile(join(root, rel), "utf8").catch(() => undefined)).toBe(before);
		expect((await readdir(join(root, "_global"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("refuses to write through a symlinked ancestor that escapes the root", async () => {
		const outside = await mkdtemp(join(tmpdir(), "cairn-live-outside-"));
		try {
			await mkdir(join(root, "_global"), {recursive: true});
			await linkDirectory(outside, join(root, "_global", "escape"));
			const result = await code(() => publishToLive("_global/escape/evil.md", "pwned", root));
			expect(result === "SYMLINK_IN_PATH" || result === "ESCAPES_ROOT").toBe(true);
		} finally {
			await rm(outside, {recursive: true, force: true});
		}
	});

	it(`does not follow or clobber a symlink planted at the target leaf${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		const outside = await mkdtemp(join(tmpdir(), "cairn-live-leaf-"));
		const decoy = join(outside, "decoy.md");
		try {
			await mkdir(root, {recursive: true});
			await symlink(decoy, join(root, "pwned.md"));
			const result = await code(() => publishToLive("pwned.md", "payload", root));
			expect(result === "ALREADY_EXISTS" || result === "SYMLINK_IN_PATH").toBe(true);
			await expect(readFile(decoy, "utf8")).rejects.toThrow();
		} finally {
			await rm(outside, {recursive: true, force: true});
		}
	});
});
