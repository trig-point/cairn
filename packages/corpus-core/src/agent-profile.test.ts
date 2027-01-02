import type {BigIntStats, Stats} from "node:fs";
import {chmod, link, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
vi.mock("node:fs/promises", async () => {
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	return {...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open)};
});
import {lstat, open} from "node:fs/promises";
import {AgentProfileStore, type AgentProfileDraft} from "./agent-profile.ts";
import {sha256} from "./agent-profile-records.ts";
import {AGENT_PROFILE_DIRECTORY} from "./inbox/agent-profile-path.ts";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";

const nativeFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const FIRST_FILE_ID = 6917529027654773621n;
const SECOND_FILE_ID = 6917529027654773622n;

function withInode<StatInfo extends Stats | BigIntStats>(info: StatInfo, inode: bigint): StatInfo {
	return Object.assign(info, {ino: typeof info.ino === "bigint" ? inode : Number(inode)});
}

let scratch: string;
let root: string;
let store: AgentProfileStore;
const lockFile = "CAIRN_CORPUS_WRITE_LOCK_DB";

function draft(content: string): AgentProfileDraft {
	return {author: "operator", files: [{kind: "markdown", path: "AGENTS.md", content}]};
}

beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "cairn-profile-test-"));
	root = join(scratch, "corpus");
	await mkdir(root);
	await authorizeRoot(root);
	store = new AgentProfileStore({authoringRoot: root, hostId: "test-host", env: {
		...process.env, [lockFile]: join(scratch, "lock.db"),
	}});
});

afterEach(async () => rm(scratch, {recursive: true, force: true}));

it("refuses forbidden draft content before creating the store or lock", async () => {
	const {head} = await store.history();
	for (const content of ["Authorization: Bearer topsecret123", "gh" + "p_" + "a".repeat(36)]) {
		await expect(store.submitProposal(head, draft(content))).rejects.toMatchObject({
			code: "FORBIDDEN", message: "Forbidden profile content in files[0].content",
		});
	}
	await expect(store.submitProposal(head, {
		author: "operator", files: [{kind: "markdown", path: "../AGENTS.md", content: "ordinary"}],
	})).rejects.toMatchObject({code: "INVALID"});
	await expect(store.submitProposal(head, draft("http://" + ":".repeat(60_000))))
		.rejects.toMatchObject({code: "LIMIT"});
	expect(await readdir(root)).toEqual([]);
	expect(await readdir(scratch)).toEqual(["corpus"]);
});

it("refuses even dormant Git metadata before storing a draft", async () => {
	const {head} = await store.history();
	await mkdir(join(root, ".git"));
	await expect(store.submitProposal(head, draft("Review the lane."))).rejects.toMatchObject({
		code: "UNSAFE", message: "Agent profiles require a corpus folder without Git metadata",
	});
	expect(await readdir(root)).toEqual([".git"]);
	await rm(join(root, ".git"), {recursive: true});
	await writeFile(join(root, "HEAD"), "ref: refs/heads/main\n");
	await mkdir(join(root, "objects"));
	await expect(store.submitProposal(head, draft("Review the lane."))).rejects.toMatchObject({code: "UNSAFE"});
});

function settled(read: ReturnType<AgentProfileStore["approved"]>): Promise<string> {
	return read.then(({revision}) => revision === null ? "no profile" : revision.author, (error: unknown) => String((error as {code?: unknown}).code));
}

const selectionRows = [
	{root: "a plain root", writes: true, selected: "operator", targeted: "CONFLICT", setup: async () => {
		const proposal = await store.submitProposal((await store.history()).head, draft("Review the lane.\n"));
		await store.publish(proposal.base, proposal.digest, () => true);
	}},
	{root: "a Git root with a profile", writes: false, selected: "UNSAFE", targeted: "UNSAFE", setup: async () => {
		await mkdir(join(root, AGENT_PROFILE_DIRECTORY), {mode: 0o700});
		await mkdir(join(root, ".git"));
	}},
	{root: "a Git root without a profile", writes: false, selected: "no profile", targeted: "UNSAFE", setup: () => mkdir(join(root, ".git"))},
];
for (const row of selectionRows) {
	it.skipIf(row.writes && process.platform === "win32")(`reads the approved selection on ${row.root}`, async () => {
		await row.setup();
		expect([await settled(store.approved()), await settled(store.approved("epoch-a", "a".repeat(64)))]).toEqual([row.selected, row.targeted]);
	});
}

it("publishes each reviewed head once and restores the complete history under a fresh epoch", async () => {
	const {head: empty} = await store.history();
	if (process.platform === "win32") {
		await expect(store.submitProposal(empty, draft("First revision\n"))).rejects.toMatchObject({code: "UNSAFE"});
		expect(await readdir(root)).toEqual([]);
		return;
	}
	const first = await store.submitProposal(empty, draft("First revision\n"));
	expect(first.base).toEqual({...empty, epoch: (await store.history()).head.epoch});
	expect(first.base.epoch).not.toBeNull();
	expect((await store.submitProposal(empty, draft("First revision\n"))).digest).toBe(first.digest);
	expect((await store.approved()).revision).toBeNull();
	const file = join(root, AGENT_PROFILE_DIRECTORY, "proposals", first.digest + ".json");
	expect((await stat(file)).mode & 0o777).toBe(0o600);
	const competing = await store.submitProposal(first.base, draft("Competing proposal\n"));
	const published = await store.publish(first.base, first.digest, () => true);
	await expect(store.publish(first.base, competing.digest, () => true)).rejects.toMatchObject({code: "CONFLICT"});
	const next = await store.submitProposal(published, draft("Second revision\n"));
	const nextHead = await store.publish(published, next.digest, () => true);
	const rollback = await store.previewRollback(published.revision!, "operator");
	await expect(store.rollback(nextHead, published.revision!, "operator", next.digest, () => true)).rejects.toMatchObject({code: "CONFLICT"});
	const selected = await store.rollback(nextHead, published.revision!, "operator", rollback.digest, () => true);
	const before = await store.history();
	expect(before.revisions.map((revision) => revision.rollbackOf)).toEqual([null, null, published.revision]);
	expect(before.revisions[2]?.files).toEqual(before.revisions[0]?.files);
	expect(before.revisions[2]?.diff).toContain("-Second revision");

	const backup = join(scratch, "backup");
	await cp(root, backup, {recursive: true});
	const bytes = await readFile(join(backup, AGENT_PROFILE_DIRECTORY, "approved.json"));
	const verified = store.verifyBackup(bytes);
	await writeFile(join(root, "corpus-note.md"), "keep this document");
	await expect(store.restore(selected, verified.digest, Buffer.concat([bytes, Buffer.from(" ")]), () => true))
		.rejects.toMatchObject({code: "CONFLICT"});
	const restored = await store.restore(selected, verified.digest, bytes, () => true);
	expect(restored.epoch).not.toBe(selected.epoch);
	expect(restored.revision).toBe(selected.revision);
	expect((await store.history()).revisions).toEqual(before.revisions);
	await expect(store.approved(selected.epoch!, selected.revision!)).rejects.toMatchObject({code: "CONFLICT"});
	expect(await readFile(join(root, "corpus-note.md"), "utf8")).toBe("keep this document");
});

it.skipIf(process.platform === "win32")("recovers proposal capacity when stale files survive publication", async () => {
	const {head: empty} = await store.history();
	const first = await store.submitProposal(empty, draft("First revision\n"));
	for (let index = 1; index < 32; index += 1) {
		await store.submitProposal(first.base, draft(`Pending draft ${index}\n`));
	}
	await expect(store.submitProposal(first.base, draft("Over the limit\n"))).rejects.toMatchObject({code: "LIMIT"});
	const pending = join(root, AGENT_PROFILE_DIRECTORY, "proposals");
	const stale = join(scratch, "stale");
	await cp(pending, stale, {recursive: true});
	const published = await store.publish(first.base, first.digest, () => true);
	await cp(stale, pending, {recursive: true});
	const next = await store.submitProposal(published, draft("New proposal\n"));
	expect(await readdir(pending)).toEqual([next.digest + ".json"]);
});

it.skipIf(process.platform === "win32")("reclaims durable draft capacity from an expired legacy proposal", async () => {
	const input = draft("Legacy draft\n");
	const {digest, ...legacy} = await store.submitProposal((await store.history()).head, input);
	const pending = join(root, AGENT_PROFILE_DIRECTORY, "proposals");
	const bytes = JSON.stringify(legacy);
	const legacyDigest = sha256(bytes);
	const legacyPath = join(pending, legacyDigest + ".json");
	await writeFile(legacyPath, bytes, {mode: 0o600});
	await rm(join(pending, digest + ".json"));
	await store.submitProposal(legacy.base, draft("Second lane draft\n"), "lane");
	await expect(store.submitProposal(legacy.base, draft("Third lane draft\n"), "lane")).rejects.toThrow("Profile lane draft limit reached.");
	for (let index = 2; index < 32; index += 1) await store.submitProposal(legacy.base, draft(`Pending draft ${index}\n`));
	await expect(store.submitProposal(legacy.base, draft("Over the limit\n"))).rejects.toThrow("Profile proposal limit reached");
	expect((await store.submitProposal(legacy.base, input, "lane")).digest).toBe(legacyDigest);
	const future = new Date(Date.now() + 60 * 60 * 1000);
	await utimes(legacyPath, future, future);
	await expect(store.publish(legacy.base, legacyDigest, () => true)).rejects.toThrow("Profile draft expired.");
	const replacement = await store.submitProposal(legacy.base, input, "lane");
	expect(replacement.digest).not.toBe(legacyDigest);
	await expect(stat(legacyPath)).rejects.toMatchObject({code: "ENOENT"});
	expect(await store.history()).toEqual({head: legacy.base, revisions: []});
});

it.skipIf(process.platform === "win32")("recovers a proposal interrupted after its atomic link", async () => {
	const {head: empty} = await store.history();
	const input = draft("First revision\n");
	const first = await store.submitProposal(empty, input);
	const pending = join(root, AGENT_PROFILE_DIRECTORY, "proposals");
	await link(join(pending, first.digest + ".json"), join(pending, ".profile-ace1f8f7-f99f-4daa-965d-8b6fcd49904d.tmp"));
	expect((await store.readProposal(first.digest)).digest).toBe(first.digest);
	expect((await store.submitProposal(empty, input)).digest).toBe(first.digest);
	expect(await readdir(pending)).toEqual([first.digest + ".json"]);
});

it.skipIf(process.platform === "win32")("refuses a group-writable lock in a searchable directory", async () => {
	await chmod(scratch, 0o755);
	const lock = join(scratch, "lock.db");
	await writeFile(lock, "");
	await chmod(lock, 0o660);
	const {head} = await store.history();
	await expect(store.submitProposal(head, draft("Ordinary profile\n"))).rejects.toMatchObject({code: "UNSAFE"});
	expect(await readdir(root)).toEqual([]);
});

it.skipIf(process.platform === "win32")("refuses an approved file replaced with an id differing only past MAX_SAFE_INTEGER", async () => {
	const proposal = await store.submitProposal((await store.history()).head, draft("Review the lane.\n"));
	await store.publish(proposal.base, proposal.digest, () => true);
	const statePath = join(root, AGENT_PROFILE_DIRECTORY, "approved.json");
	vi.mocked(lstat).mockImplementation(async (...args) => {
		const info = await nativeFs.lstat(...args);
		return args[0] === statePath ? withInode(info, FIRST_FILE_ID) : info;
	});
	vi.mocked(open).mockImplementation(async (...args) => {
		const handle = await nativeFs.open(...args);
		if (args[0] !== statePath) return handle;
		const readStat = handle.stat.bind(handle);
		handle.stat = ((options?: Parameters<typeof handle.stat>[0]) =>
			readStat(options).then((info) => withInode(info, SECOND_FILE_ID))) as typeof handle.stat;
		return handle;
	});
	try {
		await expect(store.approved()).rejects.toMatchObject({code: "UNSAFE", message: "Profile file changed while opening"});
	} finally {
		vi.mocked(lstat).mockImplementation(nativeFs.lstat);
		vi.mocked(open).mockImplementation(nativeFs.open);
	}
});

it.skipIf(process.platform === "win32")("refuses a corpus folder replaced with an id differing only past MAX_SAFE_INTEGER", async () => {
	let rootReads = 0;
	vi.mocked(lstat).mockImplementation(async (...args) => {
		const info = await nativeFs.lstat(...args);
		if (args[0] !== root) return info;
		rootReads += 1;
		return withInode(info, rootReads <= 2 ? FIRST_FILE_ID : SECOND_FILE_ID);
	});
	try {
		await expect(store.withApproved(() => "unexpected")).rejects.toMatchObject({code: "CONFLICT", message: "Corpus folder changed"});
	} finally {
		vi.mocked(lstat).mockImplementation(nativeFs.lstat);
	}
});
