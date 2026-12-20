import assert from "node:assert/strict";
import {lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, it} from "node:test";

import {corpusPaths} from "./config.mts";
import {CurrentPointerError, publishCurrent, resolveCurrent, usesPointerFile} from "./current-pointer.mts";
import {fileSymlinkSkip} from "../../../../test-support/symlink.mts";

const FIRST = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SECOND = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

let home: string;

async function snapshotDir(commit: string): Promise<string> {
	const directory = join(corpusPaths(home).snapshots, commit);
	await mkdir(directory, {recursive: true});
	return directory;
}

async function failureCode(fn: () => Promise<unknown>): Promise<string> {
	try {
		await fn();
	} catch (err) {
		if (err instanceof CurrentPointerError) return err.code;
		throw err;
	}
	throw new Error("expected a CurrentPointerError, the call succeeded");
}

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "cairn-current-"));
});

afterEach(async () => {
	await rm(home, {recursive: true, force: true});
});

void describe("the POSIX symlink pointer", () => {
	void it("publishes and resolves a snapshot", {skip: fileSymlinkSkip}, async () => {
		const target = await snapshotDir(FIRST);
		await publishCurrent(home, target, FIRST, "darwin");
		assert.deepEqual(await resolveCurrent(home, "darwin"), {path: target});
	});

	void it("replaces the pointer in place without ever removing it", {skip: process.platform === "win32" ? "Windows reports EPERM when renaming the replacement symlink over the existing POSIX pointer." : false}, async () => {
		await publishCurrent(home, await snapshotDir(FIRST), FIRST, "darwin");
		const second = await snapshotDir(SECOND);
		await publishCurrent(home, second, SECOND, "darwin");
		assert.equal((await resolveCurrent(home, "darwin")).path, second);
		assert.equal(await readlink(corpusPaths(home).current), second);
	});

	void it("leaves no temporary symlink behind", {skip: fileSymlinkSkip}, async () => {
		await publishCurrent(home, await snapshotDir(FIRST), FIRST, "darwin");
		await assert.rejects(() => lstat(corpusPaths(home).currentTemp));
	});

	void it("refuses when nothing has been installed", async () => {
		assert.equal(await failureCode(() => resolveCurrent(home, "darwin")), "CURRENT_MISSING");
	});

	void it("refuses when a real directory took the pointer's name", async () => {
		await mkdir(corpusPaths(home).current, {recursive: true});
		assert.equal(await failureCode(() => resolveCurrent(home, "darwin")), "CURRENT_IS_DIRECTORY");
	});

	void it("refuses to overwrite a real directory with a symlink", async () => {
		await mkdir(corpusPaths(home).current, {recursive: true});
		const target = await snapshotDir(FIRST);
		assert.equal(await failureCode(() => publishCurrent(home, target, FIRST, "darwin")), "CURRENT_IS_DIRECTORY");
	});

	void it("refuses a plain file at the pointer's name", async () => {
		await mkdir(home, {recursive: true});
		await writeFile(corpusPaths(home).current, "not a symlink", "utf8");
		assert.equal(await failureCode(() => resolveCurrent(home, "darwin")), "CURRENT_UNREADABLE");
	});

	void it("refuses a pointer whose snapshot is gone", {skip: fileSymlinkSkip}, async () => {
		const target = await snapshotDir(FIRST);
		await publishCurrent(home, target, FIRST, "darwin");
		await rm(target, {recursive: true, force: true});
		assert.equal(await failureCode(() => resolveCurrent(home, "darwin")), "CURRENT_TARGET_MISSING");
	});
});

void describe("the Windows pointer file", () => {
	void it("routes only win32 to the pointer file", () => {
		assert.equal(usesPointerFile("win32"), true);
		assert.equal(usesPointerFile("darwin"), false);
		assert.equal(usesPointerFile("linux"), false);
	});

	void it("publishes a pointer file carrying the snapshot path and its commit", async () => {
		const target = await snapshotDir(FIRST);
		await publishCurrent(home, target, FIRST, "win32");
		assert.deepEqual(await resolveCurrent(home, "win32"), {path: target, commit: FIRST});
		assert.deepEqual(JSON.parse(await readFile(corpusPaths(home).currentPointer, "utf8")), {
			snapshot: target,
			commit: FIRST,
		});
	});

	void it("replaces the pointer by rename, so it is never absent between snapshots", async () => {
		await publishCurrent(home, await snapshotDir(FIRST), FIRST, "win32");
		const second = await snapshotDir(SECOND);
		await publishCurrent(home, second, SECOND, "win32");
		assert.deepEqual(await resolveCurrent(home, "win32"), {path: second, commit: SECOND});
		await assert.rejects(() => lstat(corpusPaths(home).currentPointerTemp));
	});

	void it("refuses when no pointer file has been written", async () => {
		assert.equal(await failureCode(() => resolveCurrent(home, "win32")), "CURRENT_MISSING");
	});

	void it("refuses when a real directory took the pointer file's name", async () => {
		await mkdir(corpusPaths(home).currentPointer, {recursive: true});
		assert.equal(await failureCode(() => resolveCurrent(home, "win32")), "CURRENT_IS_DIRECTORY");
	});

	for (const [label, body] of [
		["is not JSON", "not json"],
		["carries no snapshot path", JSON.stringify({commit: FIRST})],
		["carries no commit", JSON.stringify({snapshot: "/tmp/x"})],
	] as const) {
		void it(`refuses a pointer file that ${label}`, async () => {
			await mkdir(home, {recursive: true});
			await writeFile(corpusPaths(home).currentPointer, body, "utf8");
			assert.equal(await failureCode(() => resolveCurrent(home, "win32")), "CURRENT_UNREADABLE");
		});
	}

	void it("does not include malformed pointer contents in the unreadable reason", async () => {
		const parserSentinel = "CAI-2073-pointer-sentinel";
		await mkdir(home, {recursive: true});
		await writeFile(corpusPaths(home).currentPointer, parserSentinel, "utf8");

		const refusal = await resolveCurrent(home, "win32").catch((error: unknown) => error);

		assert.equal(refusal instanceof CurrentPointerError ? refusal.code : "", "CURRENT_UNREADABLE");
		assert.match((refusal as Error).message, /is not readable JSON$/u);
		assert.doesNotMatch((refusal as Error).message, /CAI-2073-pointer-sentinel|Unexpected token|not valid JSON/u);
	});

	void it("refuses a pointer file naming a snapshot that is gone", async () => {
		const target = await snapshotDir(FIRST);
		await publishCurrent(home, target, FIRST, "win32");
		await rm(target, {recursive: true, force: true});
		assert.equal(await failureCode(() => resolveCurrent(home, "win32")), "CURRENT_TARGET_MISSING");
	});
});
