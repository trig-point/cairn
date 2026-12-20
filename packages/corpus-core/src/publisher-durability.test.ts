const posixSkipSuffix = process.platform === "win32" ? " (Windows does not support POSIX lifetime pipes or directory fsync)" : "";
import {createHash} from "node:crypto";
import {once} from "node:events";
import {spawn, type ChildProcess} from "node:child_process";
import {closeSync, constants, openSync, writeFileSync} from "node:fs";
import filesystem, {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {createInterface} from "node:readline";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {withDocumentWriteLock} from "./publish-policy.ts";
import {syncPublishedDirectories} from "./publisher-durability.ts";
import {publishToLive} from "./stage-live.ts";
import {stageToInbox} from "./stage.ts";
import {CORPUS_CORE_TEST_HANG_CEILING_MS} from "../vitest.config.ts";
let root: string;
const children: ChildProcess[] = [];
const stageModuleUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "stage.ts")).href;
const publisherModuleUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "publisher-durability.ts")).href;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-publisher-durability-"));
	await authorizeRoot(root);
});

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null) child.kill();
		if (child.exitCode === null) await once(child, "exit").catch(() => undefined);
	}
	vi.unstubAllEnvs();
	await rm(root, {recursive: true, force: true});
});

async function startPublisherChild(descriptor: "pipe" | "file"): Promise<{
	child: ChildProcess;
	lifetime: NodeJS.WritableStream | null;
	readResult: () => Promise<Record<string, unknown>>;
}> {
	const script = `
import {createInterface} from "node:readline";
import {stageToInbox} from ${JSON.stringify(stageModuleUrl)};
const input = createInterface({input: process.stdin});
process.stdout.write("ready\\n");
await new Promise((resolve) => input.once("line", resolve));
try {
  const result = await stageToInbox("child/doc.md", "# child\\n", process.env.CAIRN_TEST_ROOT);
  process.stdout.write(JSON.stringify({ok: true, result}) + "\\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ok: false, code: error?.code, message: error?.message}) + "\\n");
}
process.exit(0);
`;
	let descriptorFd: number | undefined;
	if (descriptor === "file") {
		const filePath = join(root, "lifetime-regular-file");
		writeFileSync(filePath, "regular descriptor\n", "utf8");
		descriptorFd = openSync(filePath, constants.O_RDONLY);
	}
	const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
		env: {...process.env, CAIRN_TEST_ROOT: root, CAIRN_PUBLISHER_LIFETIME_FD: "3"},
		stdio: ["pipe", "pipe", "pipe", descriptor === "pipe" ? "pipe" : descriptorFd!],
	  windowsHide: true,
	});
	if (descriptorFd !== undefined) closeSync(descriptorFd);
	children.push(child);
	if (!child.stdout || !child.stdin) throw new Error("publisher child did not expose stdio");
	const output = createInterface({input: child.stdout});
	const [ready] = (await once(output, "line")) as unknown[];
	if (ready !== "ready") throw new Error(`publisher child was not ready: ${String(ready)}`);
	return {
		child,
		lifetime: descriptor === "pipe" ? (child.stdio[3] as NodeJS.WritableStream) : null,
		readResult: async () => {
			const [line] = (await once(output, "line")) as unknown[];
			return JSON.parse(String(line)) as Record<string, unknown>;
		},
	};
}

async function withChildHangCeiling<T>(work: () => Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`publisher child exceeded ${CORPUS_CORE_TEST_HANG_CEILING_MS}ms hang ceiling`)), CORPUS_CORE_TEST_HANG_CEILING_MS);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

describe("publisher lifetime", () => {
	it(`stays orphaned after EOF and descriptor reuse${posixSkipSuffix}`, {skip: process.platform === "win32"}, async () => {
		await withChildHangCeiling(async () => {
			const script = `
import {createHash} from "node:crypto";
import {once} from "node:events";
import {createServer, connect} from "node:net";
import {createInterface} from "node:readline";
import {assertPublisherAlive} from ${JSON.stringify(publisherModuleUrl)};
import {stageToInbox} from ${JSON.stringify(stageModuleUrl)};
const input = createInterface({input: process.stdin});
process.stdout.write("ready\\n");
await once(input, "line");
try {
  await assertPublisherAlive();
  process.stdout.write("first ALIVE\\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ok: false, code: error?.code, message: error?.message}) + "\\n");
  process.exit(0);
}
await once(input, "line");
const server = createServer();
await new Promise((resolve) => server.listen(0, resolve));
const address = server["address"]();
if (!address || typeof address === "string") throw new Error("server did not expose a port");
const connection = once(server, "connection");
const client = connect(address.port, "127.0.0.1");
await once(client, "connect");
await connection;
try {
  await stageToInbox("child/fd-reuse.md", "# child\\n", process.env.CAIRN_TEST_ROOT);
  process.stdout.write(JSON.stringify({ok: true}) + "\\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ok: false, code: error?.code, message: error?.message}) + "\\n");
}
client.destroy();
server.close();
process.exit(0);
`;
			const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
				cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
				env: {...process.env, CAIRN_TEST_ROOT: root, CAIRN_PUBLISHER_LIFETIME_FD: "3"},
				stdio: ["pipe", "pipe", "pipe", "pipe"],
			  windowsHide: true,
			});
			children.push(child);
			if (!child.stdin || !child.stdout || !child.stdio[3]) throw new Error("publisher child did not expose stdio");
			const output = createInterface({input: child.stdout});
			const [ready] = (await once(output, "line")) as unknown[];
			expect(ready).toBe("ready");
			child.stdin.write("first\n");
			const [first] = (await once(output, "line")) as unknown[];
			expect(first).toBe("first ALIVE");
			(child.stdio[3] as NodeJS.WritableStream).end();
			child.stdin.write("reuse\n");
			const [resultLine] = (await once(output, "line")) as unknown[];
			const result = JSON.parse(String(resultLine)) as Record<string, unknown>;
			expect(result).toMatchObject({ok: false, code: "PUBLISHER_ORPHANED"});
			await expect(readFile(join(root, "_inbox", "child", "fd-reuse.md"), "utf8")).rejects.toThrow();
		});
	});

	it("publishes from a child while the parent pipe stays open", async () => {
		await withChildHangCeiling(async () => {
			const publisher = await startPublisherChild("pipe");
			publisher.child.stdin!.write("go\n");
			const result = await publisher.readResult();
			expect(result.ok).toBe(true);
			await expect(readFile(join(root, "_inbox", "child", "doc.md"), "utf8")).resolves.toBe("# child\n");
		});
	});

	it(`rejects a closed parent pipe before publication${posixSkipSuffix}`, {skip: process.platform === "win32"}, async () => {
		await withChildHangCeiling(async () => {
			const publisher = await startPublisherChild("pipe");
			(publisher.lifetime as NodeJS.WritableStream).end();
			publisher.child.stdin!.write("go\n");
			const result = await publisher.readResult();
			expect(result).toMatchObject({ok: false, code: "PUBLISHER_ORPHANED"});
			await expect(readFile(join(root, "_inbox", "child", "doc.md"), "utf8")).rejects.toThrow();
		});
	});

	it(`rejects bytes followed by EOF instead of mistaking buffered data for life${posixSkipSuffix}`, {skip: process.platform === "win32"}, async () => {
		await withChildHangCeiling(async () => {
			const publisher = await startPublisherChild("pipe");
			const lifetime = publisher.lifetime as NodeJS.WritableStream;
			lifetime.write("x");
			lifetime.end();
			publisher.child.stdin!.write("go\n");
			const result = await publisher.readResult();
			expect(result).toMatchObject({ok: false, code: "PUBLISHER_ORPHANED"});
			await expect(readFile(join(root, "_inbox", "child", "doc.md"), "utf8")).rejects.toThrow();
		});
	});

	it(`rejects a regular-file descriptor${posixSkipSuffix}`, {skip: process.platform === "win32"}, async () => {
		await withChildHangCeiling(async () => {
			const publisher = await startPublisherChild("file");
			publisher.child.stdin!.write("go\n");
			const result = await publisher.readResult();
			expect(result).toMatchObject({ok: false, code: "PUBLISHER_ORPHANED"});
			await expect(readFile(join(root, "_inbox", "child", "doc.md"), "utf8")).rejects.toThrow();
		});
	});
});

describe("directory barrier", () => {
	it(`syncs the target parent, each created ancestor, and its parent${posixSkipSuffix}`, {skip: process.platform === "win32"}, async () => {
		const calls: string[] = [];
		await syncPublishedDirectories("/root/created/child/doc.md", "/root", ["/root/created"], {
			syncDirectory: (directory) => {
				calls.push(directory);
				return Promise.resolve();
			},
		});

		expect(calls).toEqual(["/root/created/child", "/root/created", "/root"]);
	});

	it(`keeps the barrier order when mkdir reports created directories in reverse order${posixSkipSuffix}`, {skip: process.platform === "win32"}, async () => {
		const calls: string[] = [];
		await syncPublishedDirectories("/root/created/child/doc.md", "/root", ["/root/created", "/root/created/child"], {
			syncDirectory: (directory) => {
				calls.push(directory);
				return Promise.resolve();
			},
		});

		expect(calls).toEqual(["/root/created/child", "/root/created", "/root"]);
	});

	it(`rejects a created directory above the synchronization root${posixSkipSuffix}`, {skip: process.platform === "win32"}, async () => {
		await expect(
			syncPublishedDirectories("/root/live/child/doc.md", "/root/live", ["/root"], {
				syncDirectory: () => Promise.resolve(),
			}),
		).rejects.toThrow("created directory escapes root");
	});
});

describe("publish ordering", () => {
	it.each([
		["inbox create", "inbox", false, "link"],
		["inbox overwrite", "inbox", true, "rename"],
		["live create", "live", false, "link"],
		["live overwrite", "live", true, "rename"],
	] as const)("records %s through the real publisher", async (_name, destination, overwrite, publishEvent) => {
		const relativePath = destination === "inbox" ? "ordered/doc.md" : "ordered-live/doc.md";
		const publish = destination === "inbox" ? stageToInbox : publishToLive;
		if (overwrite) {
			await publish(relativePath, "first\n", root);
		}
		const events: string[] = [];
		await publish(relativePath, "second\n", root, {
			...(overwrite ? {overwrite: true} : {}),
			onEvent: (event) => {
				events.push(event);
			},
		});
		expect(events).toEqual(["write", "file-sync", publishEvent, "directory-sync"]);
	});

	it.each([
		["inbox", stageToInbox, "ordered-ambiguous/doc.md"],
		["live", publishToLive, "ordered-live-ambiguous/doc.md"],
	] as const)("keeps a published %s target when post-publish confirmation throws", async (_name, publish, relativePath) => {
		const error = await publish(relativePath, "ambiguous\n", root, {
			onEvent: (event) => {
				if (event === "link" || event === "rename") throw new Error("confirmation unavailable");
			},
		}).catch((caught: unknown) => caught);
		expect(error).toMatchObject({code: "DURABILITY_UNCONFIRMED"});
		const target = join(root, _name === "inbox" ? "_inbox" : "", relativePath);
		await expect(readFile(target, "utf8")).resolves.toBe("ambiguous\n");
	});
});

describe("Windows inbox overwrite", () => {
	const relativePath = "retry/doc.md";
	let target: string;

	beforeEach(async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		vi.useFakeTimers({toFake: ["setTimeout"]});
		vi.setTimerTickMode("nextTimerAsync");
		await authorizeRoot(root);
		target = (await stageToInbox(relativePath, "first\n", root)).absolutePath;
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	it("replaces the staged document after a transient Windows rename EPERM", async () => {
		const originalRename = filesystem.rename;
		const rename = vi.spyOn(filesystem, "rename").mockRejectedValueOnce(
			Object.assign(new Error("rename temporarily refused"), {code: "EPERM"}),
		).mockImplementation(async (source, destination) => {
			await expect(readFile(destination, "utf8")).resolves.toBe("first\n");
			await originalRename(source, destination);
		});
		syncBuiltinESMExports();

		await stageToInbox(relativePath, "second\n", root, {overwrite: true});
		expect(rename.mock.calls.length).toBeGreaterThanOrEqual(2);
		await expect(readFile(target, "utf8")).resolves.toBe("second\n");
	});

	it.each([
		{change: "unchanged bytes", changed: false},
		{change: "changed bytes", changed: true},
	])("rechecks $change after a transient Windows digest read refusal", async ({changed}) => {
		const expectedStagedSha256 = createHash("sha256").update("first\n").digest("hex");
		const read = vi.spyOn(filesystem, "readFile");
		syncBuiltinESMExports();
		const publish = withDocumentWriteLock(relativePath, () => stageToInbox(relativePath, "second\n", root, {
			overwrite: true,
			expectedStagedSha256,
			onEvent: (event) => {
				if (event !== "file-sync") return;
				read.mockImplementationOnce(async () => {
					if (changed) await writeFile(target, "external edit\n");
					throw Object.assign(new Error("staged file held open"), {code: "EBUSY"});
				});
			},
		}), (error) => { throw error; });
		if (changed) await expect(publish).rejects.toMatchObject({code: "STAGED_DOC_CONFLICT"});
		else await publish;
		expect(read.mock.calls.filter(([path]) => path === target)).toHaveLength(2);
		await expect(readFile(target, "utf8")).resolves.toBe(changed ? "external edit\n" : "second\n");
	});

	it("fails immediately when Windows refuses the parent directory check", async () => {
		const statParent = vi.spyOn(filesystem, "lstat");
		syncBuiltinESMExports();
		await expect(stageToInbox(relativePath, "second\n", root, {
			overwrite: true,
			onEvent: (event) => {
				if (event === "file-sync") statParent.mockRejectedValueOnce(
					Object.assign(new Error("parent lookup denied"), {code: "EACCES"}),
				);
			},
		})).rejects.toMatchObject({code: "IO_ERROR", message: "write failed: parent lookup denied"});
		await expect(readFile(target, "utf8")).resolves.toBe("first\n");
	});
});
