import {linkDirectory as symlink} from "../../../test-support/symlink.mts";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {type CorpusWriteRefusalCode, CorpusWriteRefusedError, WriteError} from "./errors.ts";
import {PromoteStaleError, ResearchStoreAbsentError, type ResearchEvidenceReader} from "./inbox/index.ts";
import {AGENT_PROFILE_DIRECTORY} from "./inbox/agent-profile-path.ts";
import {discardInbox, isInboxPath, listInbox, promoteInbox, promotesToPath} from "./inbox-publisher.ts";
/** No research store on this machine, the fresh-install case: every promotion here is ordinary. */
const noResearchStore: ResearchEvidenceReader = {
	read: () => Promise.reject(new ResearchStoreAbsentError("/nowhere/research-runs.db")),
};
const PROMOTE_OPTIONS = {researchEvidenceReader: noResearchStore};

const LIVE_RELATIVE = "_global/personal/proj/notes.md";
const CREATE_RELATIVE = "_global/personal/proj/new-doc.md";
const LIVE_BODY = "# Notes\n\nfirst line\nsecond line\n";
const EDITED_BODY = "# Notes\n\nfirst line\nchanged line\n";

let scratch: string;
let root: string;

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

async function put(relativePath: string, content: string): Promise<string> {
	const absolute = join(root, ...relativePath.split("/"));
	await mkdir(dirname(absolute), {recursive: true});
	await writeFile(absolute, content, "utf8");
	return absolute;
}

async function stageCreate(): Promise<string> {
	return put(`_inbox/${CREATE_RELATIVE}`, "---\nsource: mcp:test\ntrust: untrusted\n---\n# New doc\n");
}

async function stageUpdate(): Promise<string> {
	return put(
		`_inbox/${LIVE_RELATIVE}`,
		`---\ninbox_op: update\nupdates_path: ${LIVE_RELATIVE}\nbase_sha256: ${sha256(LIVE_BODY)}\n---\n${EDITED_BODY}`,
	);
}

/** Every file under the scratch tree with its bytes, so a refusal can be shown to have changed nothing. */
async function treeSnapshot(directory: string = scratch, files = new Map<string, string>()): Promise<Map<string, string>> {
	for (const entry of await readdir(directory, {withFileTypes: true})) {
		const absolute = join(directory, entry.name);
		if (entry.isDirectory()) await treeSnapshot(absolute, files);
		else if (entry.isFile()) files.set(absolute, await readFile(absolute, "utf8"));
	}
	return files;
}

async function refusalOf(operation: Promise<unknown>): Promise<CorpusWriteRefusalCode> {
	const error = await operation.then(
		() => null,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(CorpusWriteRefusedError);
	return (error as CorpusWriteRefusedError).reason;
}

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-inbox-publisher-")));
	root = join(scratch, "authoring");
	await mkdir(root, {recursive: true});
	await authorizeRoot(root);
	await put(LIVE_RELATIVE, LIVE_BODY);
});

afterEach(async () => {
	await rm(scratch, {recursive: true, force: true});
});

describe("listInbox", () => {
	it("omits reserved knowledge destinations and resolved aliases from inbox previews", async () => {
		const privatePath = await put("_Knowledge/record.md", LIVE_BODY);
		await symlink(dirname(privatePath), join(root, "knowledge-alias"));
		await put("_inbox/_Knowledge/record.md", EDITED_BODY);
		await put("_inbox/knowledge-alias/record.md",
			`---\ninbox_op: update\nupdates_path: knowledge-alias/record.md\nbase_sha256: ${sha256(LIVE_BODY)}\n---\n${EDITED_BODY}`);
		const publicPath = await stageCreate();
		expect((await listInbox(root)).map(({entry}) => entry.path)).toEqual([publicPath]);
	});

	it("keeps listing when a public update destination is a dangling link", async () => {
		const update = await stageUpdate();
		const create = await stageCreate();
		await rm(join(root, LIVE_RELATIVE));
		const missing = join(root, "removed-topic");
		await mkdir(missing);
		const liveParent = dirname(join(root, LIVE_RELATIVE));
		await rm(liveParent, {recursive: true});
		await symlink(missing, liveParent);
		await rm(missing, {recursive: true});
		const entries = await listInbox(root);
		expect(entries.map(({entry}) => entry.path).sort()).toEqual([create, update].sort());
		expect(entries.find(({entry}) => entry.path === update)?.live).toBeNull();
	});

	it("keeps profile paths and aliases out of inbox preview and promotion", async () => {
		const privatePath = await put(`${AGENT_PROFILE_DIRECTORY}/private.md`, LIVE_BODY);
		await symlink(join(root, AGENT_PROFILE_DIRECTORY), join(root, "profile-alias"));
		const direct = `${AGENT_PROFILE_DIRECTORY}/private.md`;
		const alias = "profile-alias/private.md";
		const stagedDirect = await put(`_inbox/${direct}`, EDITED_BODY);
		const stagedAlias = await put(`_inbox/${alias}`,
			`---\ninbox_op: update\nupdates_path: ${alias}\nbase_sha256: ${sha256(LIVE_BODY)}\n---\n${EDITED_BODY}`);
		await put("_inbox/profile-alias/new-doc.md", EDITED_BODY);
		const publicPath = await stageCreate();
		expect((await listInbox(root)).map(({entry}) => entry.path)).toEqual([publicPath]);
		await expect(promoteInbox(root, stagedDirect, PROMOTE_OPTIONS)).rejects.toMatchObject({code: "ESCAPES_INBOX"});
		expect(await refusalOf(promoteInbox(root, stagedAlias, PROMOTE_OPTIONS))).toBe("DESTINATION_ESCAPES_AUTHORING_ROOT");
		expect(await readFile(privatePath, "utf8")).toBe(LIVE_BODY);
	});

	it("returns each staged entry, with the live document and review diff for an update", async () => {
		const createPath = await stageCreate();
		const updatePath = await stageUpdate();
		const listings = await listInbox(root);

		expect(listings.map((listing) => listing.entry.path).sort()).toEqual([createPath, updatePath].sort());
		const create = listings.find((listing) => listing.entry.op === "create");
		expect(create?.live).toBeNull();
		expect(create?.diff).toBeNull();
		const update = listings.find((listing) => listing.entry.op === "update");
		expect(update?.live).toBe(LIVE_BODY);
		expect(update?.diff).toEqual(
			expect.arrayContaining([
				{type: "del", text: "second line"},
				{type: "add", text: "changed line"},
			]),
		);
		expect(update?.diff?.some((row) => row.text.startsWith("base_sha256"))).toBe(false);
	});

	it("returns nothing when no inbox exists yet", async () => {
		await expect(listInbox(root)).resolves.toEqual([]);
	});
});

describe("promoteInbox", () => {
	it("does not admit a staged entry with a reserved knowledge destination", async () => {
		const stagedPath = await put("_inbox/_Knowledge/record.md", EDITED_BODY);
		expect(isInboxPath(stagedPath, root)).toBe(false);
		expect(promotesToPath(stagedPath, root)).toBeNull();
		await expect(promoteInbox(root, stagedPath, PROMOTE_OPTIONS)).rejects.toMatchObject({code: "ESCAPES_INBOX"});
		await expect(discardInbox(root, stagedPath)).rejects.toMatchObject({code: "ESCAPES_INBOX"});
		expect(await readFile(stagedPath, "utf8")).toBe(EDITED_BODY);
	});

	it("refuses a promotion whose destination resolves into the reserved knowledge folder", async () => {
		const privatePath = await put("_Knowledge/record.md", LIVE_BODY);
		await symlink(dirname(privatePath), join(root, "knowledge-alias"));
		const stagedPath = await put("_inbox/knowledge-alias/pending.md", EDITED_BODY);
		const before = await treeSnapshot();
		expect(await refusalOf(promoteInbox(root, stagedPath, PROMOTE_OPTIONS))).toBe("DESTINATION_ESCAPES_AUTHORING_ROOT");
		expect(await treeSnapshot()).toEqual(before);
	});

	it("moves a staged create into the live tree, marks it trusted and removes the staged copy", async () => {
		const stagedPath = await stageCreate();
		const result = await promoteInbox(root, stagedPath, PROMOTE_OPTIONS);

		expect(result).toEqual({
			dest: join(root, CREATE_RELATIVE),
			stagedCleanupFailed: false,
			lockReleaseFailed: false,
			status: {applied: null, cleared: false},
			topics: {applied: [], skipped: [], failed: []},
		});
		await expect(readFile(join(root, CREATE_RELATIVE), "utf8")).resolves.toBe(
			"---\nsource: mcp:test\ntrust: trusted\n---\n# New doc\n",
		);
		await expect(readFile(stagedPath, "utf8")).rejects.toThrow(/ENOENT/);
	});

	it("overwrites the live document for an update, through the locked checked replace", async () => {
		const stagedPath = await stageUpdate();
		const result = await promoteInbox(root, stagedPath, PROMOTE_OPTIONS);

		expect(result).toMatchObject({dest: join(root, LIVE_RELATIVE), stagedCleanupFailed: false, lockReleaseFailed: false});
		const live = await readFile(join(root, LIVE_RELATIVE), "utf8");
		expect(live.endsWith(EDITED_BODY)).toBe(true);
		expect(live).not.toMatch(/inbox_op|updates_path|base_sha256/);
	});

	it("refuses an update whose live document moved since staging, and writes nothing", async () => {
		const stagedPath = await stageUpdate();
		await put(LIVE_RELATIVE, `${LIVE_BODY}someone else's edit\n`);
		const before = await treeSnapshot();

		await expect(promoteInbox(root, stagedPath, PROMOTE_OPTIONS)).rejects.toBeInstanceOf(PromoteStaleError);
		expect(await treeSnapshot()).toEqual(before);
	});

	it("creates a live subdirectory that does not exist yet, as the desktop adapter does", async () => {
		const stagedPath = await put("_inbox/_global/personal/fresh-project/first.md", "# First\n");
		const result = await promoteInbox(root, stagedPath, PROMOTE_OPTIONS);

		expect(result.dest).toBe(join(root, "_global/personal/fresh-project/first.md"));
		await expect(readFile(result.dest, "utf8")).resolves.toBe("# First\n");
	});

	it("creates no directory when the destination refuses, here a new subdirectory under a link into a snapshot", async () => {
		const snapshot = join(scratch, "corpus-home", "snapshots", "abc123");
		await mkdir(snapshot, {recursive: true});
		await mkdir(join(root, "_global"), {recursive: true});
		await symlink(snapshot, join(root, "_global", "linked"));
		const stagedPath = await put("_inbox/_global/linked/fresh/doc.md", "# Doc\n");
		const before = await treeSnapshot();

		expect(await refusalOf(promoteInbox(root, stagedPath, PROMOTE_OPTIONS))).toBe("DESTINATION_IS_SNAPSHOT");
		expect(await treeSnapshot()).toEqual(before);
		await expect(readdir(snapshot)).resolves.toEqual([]);
	});

	it("refuses a staged path outside _inbox/ rather than trusting the caller's target", async () => {
		const error = await promoteInbox(root, join(root, LIVE_RELATIVE), PROMOTE_OPTIONS).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(WriteError);
		expect((error as WriteError).code).toBe("ESCAPES_INBOX");
	});
});

describe.each([
	["promoteInbox", (staged: string) => promoteInbox(root, staged, PROMOTE_OPTIONS)],
	["discardInbox", (staged: string) => discardInbox(root, staged)],
] as const)("%s and a staged path that walks out of _inbox/", (_name, operation) => {
	it("refuses ${root}/_inbox/../<live doc> with ESCAPES_INBOX and leaves the live file alone", async () => {
		await mkdir(join(root, "_inbox"), {recursive: true});
		const before = await treeSnapshot();

		const error = await operation(`${root}/_inbox/../${LIVE_RELATIVE}`).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(WriteError);
		expect((error as WriteError).code).toBe("ESCAPES_INBOX");
		expect(await treeSnapshot()).toEqual(before);
	});
});

// NTFS refuses these names outright or turns them into alternate data streams, so the staged files
// can only exist on a POSIX host.
describe.skipIf(process.platform === "win32").each([
	["promoteInbox", (staged: string) => promoteInbox(root, staged, PROMOTE_OPTIONS)],
	["discardInbox", (staged: string) => discardInbox(root, staged)],
] as const)("%s and a staged id a Windows host cannot hold", (_name, operation) => {
	it.each([
		["a drive-letter segment", "_inbox/0/C:/D:_/outside.md"],
		["a colon in the file name", "_inbox/_global/personal/proj/notes:v2.md"],
		["a colon in a folder name", "_inbox/_global/proj:old/notes.md"],
	])("refuses %s with ESCAPES_INBOX and writes nothing", async (_kind, stagedRelative) => {
		const stagedPath = await put(stagedRelative, "---\nsource: mcp:test\n---\n# Outside\n");
		const before = await treeSnapshot();

		const error = await operation(stagedPath).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(WriteError);
		expect((error as WriteError).code).toBe("ESCAPES_INBOX");
		expect(await treeSnapshot()).toEqual(before);
	});

	it("leaves those entries out of the inbox listing", async () => {
		await put("_inbox/0/C:/D:_/outside.md", "---\nsource: mcp:test\n---\n# Outside\n");
		await put("_inbox/_global/personal/proj/notes:v2.md", "---\nsource: mcp:test\n---\n# Stream\n");
		const createPath = await stageCreate();

		expect((await listInbox(root)).map((listing) => listing.entry.path)).toEqual([createPath]);
	});
});

describe.each([
	["promoteInbox", (staged: string) => promoteInbox(root, staged, PROMOTE_OPTIONS)],
	["discardInbox", (staged: string) => discardInbox(root, staged)],
] as const)("%s and a staged path with a .. segment inside _inbox/", (_name, operation) => {
	it("refuses the raw path rather than normalizing the .. away", async () => {
		await stageCreate();
		const before = await treeSnapshot();

		const error = await operation(`${root}/_inbox/stale/../${CREATE_RELATIVE}`).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(WriteError);
		expect((error as WriteError).code).toBe("ESCAPES_INBOX");
		expect(await treeSnapshot()).toEqual(before);
	});
});

describe("discardInbox", () => {
	it("deletes the staged file and leaves the live tree alone", async () => {
		const stagedPath = await stageUpdate();
		await discardInbox(root, stagedPath);

		await expect(readFile(stagedPath, "utf8")).rejects.toThrow(/ENOENT/);
		await expect(readFile(join(root, LIVE_RELATIVE), "utf8")).resolves.toBe(LIVE_BODY);
	});

	it("treats an already-removed staged file as done", async () => {
		const stagedPath = await stageCreate();
		await rm(stagedPath);
		await expect(discardInbox(root, stagedPath)).resolves.toBeUndefined();
	});
});

/*
 * The refusal cases: each operation, pointed at a root the operator did not name as canonical, must
 * refuse with the guard's typed code and leave every byte of the tree where it was.
 */
describe.each([
	["listInbox", (target: string, staged: string) => listInbox(target).then(() => staged)],
	["promoteInbox", (target: string, staged: string) => promoteInbox(target, staged, PROMOTE_OPTIONS)],
	["discardInbox", (target: string, staged: string) => discardInbox(target, staged)],
] as const)("%s refuses outside the canonical pair", (_name, operation) => {
	it("on a root that is not the authoring root (NOT_AUTHORING_ROOT)", async () => {
		const stagedPath = await stageCreate();
		const otherRoot = join(scratch, "other");
		await mkdir(otherRoot);
		await authorizeRoot(otherRoot);
		const before = await treeSnapshot();

		expect(await refusalOf(operation(root, stagedPath))).toBe("NOT_AUTHORING_ROOT");
		expect(await treeSnapshot()).toEqual(before);
	});

	it("on an installed snapshot, even one the config names (ROOT_IS_SNAPSHOT)", async () => {
		const corpusHome = join(scratch, "corpus-home");
		const snapshotRoot = join(corpusHome, "snapshots", "abc123");
		await mkdir(join(snapshotRoot, "_inbox", "_global"), {recursive: true});
		const stagedPath = join(snapshotRoot, "_inbox", "_global", "doc.md");
		await writeFile(stagedPath, "# Snapshot doc\n");
		await authorizeRoot(snapshotRoot, {corpusHome});
		const before = await treeSnapshot();

		expect(await refusalOf(operation(snapshotRoot, stagedPath))).toBe("ROOT_IS_SNAPSHOT");
		expect(await treeSnapshot()).toEqual(before);
	});

	it("on a host that is not the canonical host (NOT_CANONICAL_HOST)", async () => {
		const stagedPath = await stageCreate();
		await authorizeRoot(root, {host: "not-this-machine"});
		const before = await treeSnapshot();

		expect(await refusalOf(operation(root, stagedPath))).toBe("NOT_CANONICAL_HOST");
		expect(await treeSnapshot()).toEqual(before);
	});

	it("when _inbox is a link into the snapshot store (DESTINATION_IS_SNAPSHOT)", async () => {
		const snapshotInbox = join(scratch, "corpus-home", "snapshots", "abc123", "_inbox");
		await mkdir(join(snapshotInbox, "_global"), {recursive: true});
		await writeFile(join(snapshotInbox, "_global", "doc.md"), "# Snapshot doc\n");
		await symlink(snapshotInbox, join(root, "_inbox"));
		const before = await treeSnapshot();

		expect(await refusalOf(operation(root, join(root, "_inbox", "_global", "doc.md")))).toBe("DESTINATION_IS_SNAPSHOT");
		expect(await treeSnapshot()).toEqual(before);
	});
});
