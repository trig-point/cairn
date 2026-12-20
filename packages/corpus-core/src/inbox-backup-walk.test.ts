import {fileSymlinkSkip, linkDirectory} from "../../../test-support/symlink.mts";
const fileSymlinkSuffix = fileSymlinkSkip ? ` (${fileSymlinkSkip})` : "";
import {lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {listInboxForBackup} from "./inbox-backup-walk.ts";
import {listInbox} from "./inbox-publisher.ts";
let scratch: string;
let inbox: string;
beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "inbox-backup-walk-")));
	inbox = join(scratch, "_inbox");
	await mkdir(join(inbox, "dev"), {recursive: true});
	await writeFile(join(inbox, "dev", "note.md"), "# note\n");
});

afterEach(async () => {
	await rm(scratch, {recursive: true, force: true});
});

function listed(result: Awaited<ReturnType<typeof listInboxForBackup>>) {
	if (result.kind !== "listed") throw new Error(`expected a listing, got ${result.kind}`);
	return result;
}

describe("listInboxForBackup", () => {
	it("lists staged entries with the facts the second listing compares", async () => {
		const result = listed(await listInboxForBackup(inbox));
		expect(result.entries.map((entry) => entry.relativePath)).toEqual(["dev/note.md"]);
		expect(result.entries[0]?.size).toBe(7);
		expect(result.notRegular).toEqual([]);
		expect(result.excluded).toEqual([]);
	});

	it("records the file ID, volume and modification time as bigints from a bigint lstat, and the size as a number", async () => {
		const [entry] = listed(await listInboxForBackup(inbox)).entries;
		const stats = await lstat(join(inbox, "dev", "note.md"), {bigint: true});
		expect(entry?.inode).toBe(stats.ino);
		expect(entry?.device).toBe(stats.dev);
		expect(entry?.mtimeNs).toBe(stats.mtimeNs);
		expect(typeof entry?.inode).toBe("bigint");
		expect(entry?.size).toBe(7);
	});

	it(`reports a linked note instead of skipping it${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		await writeFile(join(scratch, "outside.md"), "outside\n");
		await symlink(join(scratch, "outside.md"), join(inbox, "dev", "linked.md"));
		const result = listed(await listInboxForBackup(inbox));
		expect(result.notRegular).toEqual(["dev/linked.md"]);
		expect(result.entries.map((entry) => entry.relativePath)).toEqual(["dev/note.md"]);
	});

	it("reports a linked directory and does not walk into it", async () => {
		await mkdir(join(scratch, "elsewhere"));
		await writeFile(join(scratch, "elsewhere", "secret.md"), "outside\n");
		await linkDirectory(join(scratch, "elsewhere"), join(inbox, "linked-dir"));
		const result = listed(await listInboxForBackup(inbox));
		expect(result.notRegular).toEqual(["linked-dir"]);
		expect(result.entries.map((entry) => entry.relativePath)).toEqual(["dev/note.md"]);
	});

	it("leaves a writer's temporary file out quietly, as the publisher does", async () => {
		await writeFile(join(inbox, "dev", ".0123456789abcdef.tmp"), "half a doc");
		const result = listed(await listInboxForBackup(inbox));
		expect(result.entries.map((entry) => entry.relativePath)).toEqual(["dev/note.md"]);
		expect(result.excluded).toEqual([]);
		expect(result.notRegular).toEqual([]);
	});

	it("names a non-markdown file and a dot directory it leaves out", async () => {
		await writeFile(join(inbox, "dev", "notes.txt"), "text\n");
		await mkdir(join(inbox, ".cache"));
		await writeFile(join(inbox, ".cache", "hidden.md"), "# hidden\n");
		const result = listed(await listInboxForBackup(inbox));
		expect(result.excluded).toEqual([".cache/", "dev/notes.txt"]);
		expect(result.entries.map((entry) => entry.relativePath)).toEqual(["dev/note.md"]);
	});

	it("keeps exactly the entries the publisher's own listing shows", async () => {
		await writeFile(join(inbox, "dev", "notes.txt"), "text\n");
		await writeFile(join(inbox, "dev", ".0123456789abcdef.tmp"), "half");
		await mkdir(join(inbox, ".cache"));
		await writeFile(join(inbox, ".cache", "hidden.md"), "# hidden\n");
		await writeFile(join(inbox, "top.md"), "# top\n");
		await authorizeRoot(scratch);
		const backup = listed(await listInboxForBackup(inbox));
		const publisherPaths = (await listInbox(scratch)).map((listing) => listing.entry.path).sort();
		expect(backup.entries.map((entry) => entry.absolutePath).sort()).toEqual(publisherPaths);
	});

	it("reports a missing inbox as missing, not as an empty one", async () => {
		expect(await listInboxForBackup(join(scratch, "no-such-inbox"))).toEqual({kind: "missing"});
		await rm(inbox, {recursive: true});
		await mkdir(inbox);
		expect(listed(await listInboxForBackup(inbox)).entries).toEqual([]);
	});

	it("reports a directory that vanishes mid-walk, never an empty result", async () => {
		const result = await listInboxForBackup(inbox, async (path) => {
			const entries = await readdir(path, {withFileTypes: true});
			if (path === inbox) await rm(join(inbox, "dev"), {recursive: true});
			return entries;
		});
		expect(result).toEqual({kind: "vanished", relativePath: "dev"});
	});
});
