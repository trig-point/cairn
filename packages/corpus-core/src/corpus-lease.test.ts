import {linkDirectory as symlink} from "../../../test-support/symlink.mts";
import filesystem, {mkdir, readdir, realpath, rm, writeFile} from "node:fs/promises";
import {mkdtemp} from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {join, sep} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {pinCorpusRoot} from "./corpus-lease.ts";
import {publishCurrent} from "./snapshot/current-pointer.mts";
const FIRST_SHA = "1111111111111111111111111111111111111111";
const SECOND_SHA = "2222222222222222222222222222222222222222";

let fixtureHome: string;
let priorConfigPath: string | undefined;

beforeEach(async () => {
	fixtureHome = await mkdtemp(join(tmpdir(), "cairn-lease-test-"));
	priorConfigPath = process.env.AIDB_CORPUS_CONFIG;
	process.env.AIDB_CORPUS_CONFIG = join(fixtureHome, "config.json");
	await mkdir(join(fixtureHome, "snapshots", FIRST_SHA), {recursive: true});
	await mkdir(join(fixtureHome, "snapshots", SECOND_SHA), {recursive: true});
	await mkdir(join(fixtureHome, "leases"), {recursive: true});
	await publishCurrent(fixtureHome, join(fixtureHome, "snapshots", FIRST_SHA), FIRST_SHA);
	await writeFile(
		process.env.AIDB_CORPUS_CONFIG,
		JSON.stringify({
			corpusHome: fixtureHome,
			remoteUrl: "file:///fixture",
			fetchIntervalMinutes: 5,
			freshnessWindowMinutes: 15,
			canonical: {host: "fixture", authoringRoot: fixtureHome},
		}),
	);
});

afterEach(async () => {
	if (priorConfigPath === undefined) delete process.env.AIDB_CORPUS_CONFIG;
	else process.env.AIDB_CORPUS_CONFIG = priorConfigPath;
	await rm(fixtureHome, {recursive: true, force: true});
});

describe("per-request snapshot leases", () => {
	it("pins current, creates one lease, and removes it on release", async () => {
		const lease = await pinCorpusRoot(join(fixtureHome, "current"));
		expect(lease.root).toBe(await realpath(join(fixtureHome, "snapshots", FIRST_SHA)));
		expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(1);
		await lease.release();
		expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(0);
	});

	it("refuses when the lease store cannot be created", async () => {
		await rm(join(fixtureHome, "leases"), {recursive: true, force: true});
		await writeFile(join(fixtureHome, "leases"), "not a directory");
		await expect(pinCorpusRoot(join(fixtureHome, "current"))).rejects.toMatchObject({
			code: "SNAPSHOT_LEASE_UNAVAILABLE",
		});
	});

	it("repins after current moves before the next request", async () => {
		const firstLease = await pinCorpusRoot(join(fixtureHome, "current"));
		await firstLease.release();
		await publishCurrent(fixtureHome, join(fixtureHome, "snapshots", SECOND_SHA), SECOND_SHA);
		const secondLease = await pinCorpusRoot(join(fixtureHome, "current"));
		expect(secondLease.root).toBe(await realpath(join(fixtureHome, "snapshots", SECOND_SHA)));
		await secondLease.release();
	});

	it("uses the installer pointer file when the current symlink is absent", async () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		await rm(join(fixtureHome, "current"), {force: true});
		await publishCurrent(fixtureHome, join(fixtureHome, "snapshots", SECOND_SHA), SECOND_SHA, "win32");
		try {
			const lease = await pinCorpusRoot(join(fixtureHome, "current"));
			expect(lease.root).toBe(await realpath(join(fixtureHome, "snapshots", SECOND_SHA)));
			expect(lease.commit).toBe(SECOND_SHA);
			expect(await readdir(join(fixtureHome, "leases", SECOND_SHA))).toHaveLength(1);
			await lease.release();
		} finally {
			platform.mockRestore();
		}
	});

	it("does not use current.json for a missing POSIX symlink", async () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		await rm(join(fixtureHome, "current"), {force: true});
		await publishCurrent(fixtureHome, join(fixtureHome, "snapshots", SECOND_SHA), SECOND_SHA, "win32");
		try {
			await expect(pinCorpusRoot(join(fixtureHome, "current"))).rejects.toMatchObject({
				code: "IO_ERROR",
				message: expect.stringContaining("CURRENT_MISSING") as unknown as string,
			});
		} finally {
			platform.mockRestore();
		}
	});

	it("leases the resolved directory when win32 metadata declares another commit", async () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		await rm(join(fixtureHome, "current"), {force: true});
		await publishCurrent(fixtureHome, join(fixtureHome, "snapshots", FIRST_SHA), SECOND_SHA, "win32");
		try {
			const lease = await pinCorpusRoot(join(fixtureHome, "current"));
			expect(lease.commit).toBe(FIRST_SHA);
			expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(1);
			await expect(readdir(join(fixtureHome, "leases", SECOND_SHA))).rejects.toThrow();
			await lease.release();
		} finally {
			platform.mockRestore();
		}
	});

	it("fails closed when the corpus home cannot be resolved", async () => {
		const originalRealpath = filesystem.realpath;
		filesystem.realpath = (async (target: Parameters<typeof originalRealpath>[0]) => {
			if (target === fixtureHome) throw new Error("corpus home unavailable");
			return originalRealpath(target);
		}) as typeof filesystem.realpath;
		syncBuiltinESMExports();
		try {
			await expect(pinCorpusRoot(join(fixtureHome, "current"))).rejects.toMatchObject({code: "IO_ERROR"});
			expect(await readdir(join(fixtureHome, "leases"))).toHaveLength(0);
		} finally {
			filesystem.realpath = originalRealpath;
			syncBuiltinESMExports();
		}
	});

	it("leases a symlink outside the corpus home that resolves into a snapshot", async () => {
		const externalHome = await mkdtemp(join(tmpdir(), "cairn-lease-external-"));
		try {
			const relocatedRoot = join(externalHome, "relocated");
			await symlink(join(fixtureHome, "snapshots", FIRST_SHA), relocatedRoot);
			const lease = await pinCorpusRoot(relocatedRoot);
			expect(lease.commit).toBe(FIRST_SHA);
			expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(1);
			await lease.release();
		} finally {
			await rm(externalHome, {recursive: true, force: true});
		}
	});

	it("repins inside one request when current moves after the first lease", async () => {
		const originalWriteFile = filesystem.writeFile;
		let leaseWrites = 0;
		filesystem.writeFile = (async (...argumentsList: Parameters<typeof filesystem.writeFile>) => {
			const writePath = typeof argumentsList[0] === "string" ? argumentsList[0] : "";
			if (writePath.startsWith(`${join(fixtureHome, "leases")}${sep}`)) {
				leaseWrites += 1;
				if (leaseWrites === 1) {
					await publishCurrent(fixtureHome, join(fixtureHome, "snapshots", SECOND_SHA), SECOND_SHA);
				}
			}
			return originalWriteFile(...argumentsList);
		}) as typeof filesystem.writeFile;
		syncBuiltinESMExports();
		try {
			const lease = await pinCorpusRoot(join(fixtureHome, "current"));
			expect(leaseWrites).toBe(2);
			expect(lease.commit).toBe(SECOND_SHA);
			expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(0);
			expect(await readdir(join(fixtureHome, "leases", SECOND_SHA))).toHaveLength(1);
			await lease.release();
		} finally {
			filesystem.writeFile = originalWriteFile;
			syncBuiltinESMExports();
		}
	});

	it("leases a direct snapshot root even when configuration is absent", async () => {
		await rm(process.env.AIDB_CORPUS_CONFIG!);
		const lease = await pinCorpusRoot(join(fixtureHome, "snapshots", FIRST_SHA));
		expect(lease.commit).toBe(FIRST_SHA);
		expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(1);
		await lease.release();
	});

	it("leases a direct snapshot root with a non-SHA fixture name", async () => {
		const namedSnapshot = join(fixtureHome, "snapshots", "A");
		await mkdir(namedSnapshot, {recursive: true});
		const lease = await pinCorpusRoot(namedSnapshot);
		expect(lease.commit).toBe("A");
		expect(await readdir(join(fixtureHome, "leases", "A"))).toHaveLength(1);
		await lease.release();
		expect(await readdir(join(fixtureHome, "leases", "A"))).toHaveLength(0);
	});

	it("returns the resolved root for a snapshot alias to a plain directory", async () => {
		const plainRoot = await mkdtemp(join(tmpdir(), "cairn-lease-plain-"));
		const alias = join(fixtureHome, "snapshots", "alias");
		try {
			await symlink(plainRoot, alias);
			const lease = await pinCorpusRoot(alias);
			expect(lease.root).toBe(await realpath(plainRoot));
			expect(lease.commit).toBeNull();
			await lease.release();
		} finally {
			await rm(plainRoot, {recursive: true, force: true});
		}
	});

	it("retries a release after a transient unlink failure", async () => {
		const originalRm = filesystem.rm;
		let attempts = 0;
		const replacementRm: typeof filesystem.rm = async (...argumentsList: Parameters<typeof filesystem.rm>) => {
			const target = argumentsList[0];
			if (String(target).includes(`${sep}leases${sep}${FIRST_SHA}${sep}`) && attempts++ === 0) {
				throw new Error("transient unlink");
			}
			return originalRm(...argumentsList);
		};
		filesystem.rm = replacementRm;
		syncBuiltinESMExports();
		try {
			const lease = await pinCorpusRoot(join(fixtureHome, "current"));
			await expect(lease.release()).rejects.toThrow("transient unlink");
			expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(1);
			await lease.release();
			expect(await readdir(join(fixtureHome, "leases", FIRST_SHA))).toHaveLength(0);
		} finally {
			filesystem.rm = originalRm;
			syncBuiltinESMExports();
		}
	});

});
