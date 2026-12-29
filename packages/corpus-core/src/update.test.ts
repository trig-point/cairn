import {fileSymlinkSkip, linkDirectory} from "../../../test-support/symlink.mts";
const fileSymlinkSuffix = fileSymlinkSkip ? ` (${fileSymlinkSkip})` : "";
import {createHash} from "node:crypto";
import {mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile, symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {WriteError} from "./errors.ts";
import {AGENT_PROFILE_DIRECTORY} from "./inbox/agent-profile-path.ts";
import {discardInbox, promoteInbox} from "./inbox-publisher.ts";
import {MAX_CONTENT_BYTES} from "./sanitize.ts";
import {getDoc} from "./read.ts";
import {aidbUpdate, type UpdateRequest} from "./update.ts";
import {updateSuccessText} from "./write-forwarding.ts";
let root: string;
const NOW = () => new Date("2026-05-25T12:00:00.000Z");
// A path with no recognized type suffix → kind "none" → convention-passes, so
// these tests exercise the edit/stage logic without per-kind frontmatter rules.
const REL = "_global/personal/home/apartment.md";
async function seedLive(rel: string, content: string): Promise<string> {
	const abs = join(root, rel);
	await mkdir(dirname(abs), {recursive: true});
	await writeFile(abs, content, "utf8");
	return abs;
}

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await fn();
	} catch (e) {
		return e instanceof WriteError ? e.code : "OTHER";
	}
	return undefined;
}

async function errorMessage(fn: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await fn();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return undefined;
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-mcp-update-"));
	await authorizeRoot(root);
});
afterEach(async () => {
	await rm(root, {recursive: true, force: true});
});

const LIVE = ["---", "title: Apartment", "tags: [home]", "---", "# Apartment", "", "## Summary", "shallow", "", "## Wifi", "ssid"].join("\n");
const CAP_ADJACENT_BODY = `# Apartment\n\n${"x".repeat(MAX_CONTENT_BYTES - 200 - Buffer.byteLength("# Apartment\n\n", "utf8"))}`;

describe("aidbUpdate: staging + markers", () => {
	it("preserves updates to a legacy report outside the orchestration reports folder", async () => {
		const relativePath = "_global/personal/proj/2026-05-25-apartment-report.md";
		await seedLive(relativePath, "# Apartment\n");
		const result = await aidbUpdate({
			relativePath,
			mode: "replace",
			content: "# Apartment\n\nUpdated body.",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		expect(result.promotesTo).toBe(relativePath);
		expect(await readFile(result.absolutePath, "utf8")).toContain("Updated body.");
	});

	it("stages a full-replace under _inbox mirroring the path, with update markers", async () => {
		await seedLive(REL, LIVE);
		const res = await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: "# Apartment\n\nmuch deeper content",
			source: "mcp:claude-desktop",
			aidbRoot: root,
			now: NOW,
		});
		expect(res.stagedRelativePath).toBe(`_inbox/${REL}`);
		expect(res.promotesTo).toBe(REL);
		expect(res.baseSha256).toBe(createHash("sha256").update(LIVE, "utf8").digest("hex"));

		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_op: update");
		expect(onDisk).toContain(`updates_path: ${REL}`);
		expect(onDisk).toContain(`base_sha256: ${res.baseSha256}`);
		expect(onDisk).toContain("trust: untrusted");
		expect(onDisk).toContain("much deeper content");
	});

	it("preserves the live doc's own frontmatter keys", async () => {
		await seedLive(REL, LIVE);
		const res = await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: "# Apartment\n\nnew",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("title: Apartment");
		expect(onDisk).toContain("tags: [home]");
	});

	it("replace_section edits only the named section", async () => {
		await seedLive(REL, LIVE);
		const res = await aidbUpdate({
			relativePath: REL,
			mode: "replace_section",
			section: "Summary",
			content: "a far more substantial, detailed summary",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("## Summary\na far more substantial, detailed summary");
		expect(onDisk).not.toContain("shallow");
		expect(onDisk).toContain("## Wifi\nssid"); // sibling untouched
	});
});

describe("aidbUpdate: guards", () => {
	it("refuses live and staged updates to the reserved knowledge folder", async () => {
		for (const directory of ["_knowledge", "_Knowledge", "_KNOWLEDGE"]) {
			for (const prefix of ["", "./_inbox/"]) {
				await expect(aidbUpdate({relativePath: `${prefix}${directory}/record.md`, mode: "replace",
					content: "# Edited\n", source: "mcp:test", aidbRoot: root, now: NOW})).rejects.toMatchObject({
					code: "INVALID_PATH", message: "_knowledge/ is reserved for the knowledge log",
				});
			}
		}
	});

	it("refuses an update whose path resolves into the reserved knowledge folder", async () => {
		const privatePath = await seedLive("_Knowledge/record.md", LIVE);
		await linkDirectory(dirname(privatePath), join(root, "knowledge-alias"));
		await expect(aidbUpdate({relativePath: "knowledge-alias/record.md", mode: "replace",
			content: "# Edited\n", source: "mcp:test", aidbRoot: root, now: NOW})).rejects.toMatchObject({
			code: "INVALID_PATH", message: "_knowledge/ is reserved for the knowledge log",
		});
		expect(await readFile(privatePath, "utf8")).toBe(LIVE);
	});

	it("refuses a generic update that resolves to a profile document", async () => {
		const profile = await seedLive(`${AGENT_PROFILE_DIRECTORY}/private.md`, "# Private\n");
		await linkDirectory(join(root, AGENT_PROFILE_DIRECTORY), join(root, "profile-alias"));
		const linkedRoot = join(root, "linked-root");
		await linkDirectory(root, linkedRoot);
		await expect(aidbUpdate({relativePath: "profile-alias/private.md", mode: "replace", content: "# Changed\n",
			source: "mcp:x", aidbRoot: linkedRoot, now: NOW})).rejects.toMatchObject({code: "NOT_FOUND"});
		expect(await readFile(profile, "utf8")).toBe("# Private\n");
	});

	it("NOT_FOUND when the live doc does not exist", async () => {
		expect(
			await code(() =>
				aidbUpdate({relativePath: REL, mode: "replace", content: "x", source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("NOT_FOUND");
	});

	it("SECTION_NOT_FOUND for an unknown heading", async () => {
		await seedLive(REL, LIVE);
		expect(
			await code(() =>
				aidbUpdate({
					relativePath: REL,
					mode: "replace_section",
					section: "Nonexistent",
					content: "x",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("SECTION_NOT_FOUND");
	});

	it("refuses _topics/ (owned by the topic-writer)", async () => {
		expect(
			await code(() =>
				aidbUpdate({
					relativePath: "_topics/home.md",
					mode: "replace",
					content: "x",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("INVALID_PATH");
	});

	// Test contract corrected because: aidb_update now intentionally SUPPORTS
	// editing an already-staged _inbox/ doc in place (it's already quarantined:
	// no live file to protect), reversing the prior blanket "_inbox/ paths are
	// refused" requirement. See the in-place suite below.
	it("NOT_FOUND for an _inbox/ path with no staged doc", async () => {
		expect(
			await code(() =>
				aidbUpdate({
					relativePath: "_inbox/_global/personal/home/nope.md",
					mode: "replace",
					content: "x",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("NOT_FOUND");
	});

	it(`refuses to edit a symlink${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		const realAbs = await seedLive("_global/personal/home/real.md", LIVE);
		const linkAbs = join(root, "_global/personal/home/link.md");
		await symlink(realAbs, linkAbs);
		expect(
			await code(() =>
				aidbUpdate({
					relativePath: "_global/personal/home/link.md",
					mode: "replace",
					content: "x",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("SYMLINK_IN_PATH");
	});

	it("refuses token-like content unless allow_secrets", async () => {
		await seedLive(REL, LIVE);
		expect(
			await code(() =>
				aidbUpdate({
					relativePath: REL,
					mode: "replace",
					content: "# A\n\nAKIAIOSFODNN7EXAMPLE",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("SECRET_DETECTED");
	});

	it("is create-only at the staging path: a second pending update collides without destroying the first", async () => {
		await seedLive(REL, LIVE);
		const args = {relativePath: REL, mode: "replace" as const, content: "# A\n\none", source: "mcp:x", aidbRoot: root, now: NOW};
		const first = await aidbUpdate(args);
		expect(await code(() => aidbUpdate({...args, content: "# A\n\ntwo"}))).toBe("ALREADY_EXISTS");
		// The collision must NOT delete the already-staged doc (the cleanup path
		// only reclaims a target THIS call published): the first edit survives.
		const onDisk = await readFile(first.absolutePath, "utf8");
		expect(onDisk).toContain("one");
		expect(onDisk).not.toContain("two");
	});
});

describe("aidbUpdate: in-place edit of a staged _inbox/ doc", () => {
	async function seedInbox(rel: string, content: string): Promise<string> {
		const abs = join(root, "_inbox", rel);
		await mkdir(dirname(abs), {recursive: true});
		await writeFile(abs, content, "utf8");
		return abs;
	}

	it("allows a cap-adjacent refinement when staging metadata is over the cap", async () => {
		await seedLive(REL, LIVE);
		const first = await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: CAP_ADJACENT_BODY,
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		expect(first.bytesWritten).toBeGreaterThan(MAX_CONTENT_BYTES);

		const res = await aidbUpdate({
			relativePath: `_inbox/${REL}`,
			mode: "replace",
			content: CAP_ADJACENT_BODY,
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(res.bytesWritten).toBe(Buffer.byteLength(onDisk, "utf8"));
		expect(res.bytesWritten).toBeGreaterThan(MAX_CONTENT_BYTES);
		expect(onDisk).toContain("trust: untrusted");
		expect(onDisk).toContain("inbox_op: update");
		expect(onDisk).toContain(CAP_ADJACENT_BODY);
	});

	it("reports the promoted byte count when the promoted result exceeds the cap", async () => {
		await seedLive(REL, LIVE);
		const first = await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: CAP_ADJACENT_BODY,
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const oversizedBody = `${CAP_ADJACENT_BODY}${"y".repeat(200)}`;
		const message = await errorMessage(() =>
			aidbUpdate({
				relativePath: `_inbox/${REL}`,
				mode: "replace",
				content: oversizedBody,
				source: "mcp:x",
				aidbRoot: root,
				now: NOW,
			}),
		);
		const match = message?.match(/^result is (\d+) bytes; max is (\d+)$/);
		expect(match).not.toBeNull();
		const reportedBytes = Number(match?.[1]);
		expect(match?.[2]).toBe(String(MAX_CONTENT_BYTES));
		expect(reportedBytes).toBeGreaterThan(MAX_CONTENT_BYTES);
		expect(reportedBytes).toBeLessThan(first.bytesWritten + 200);
	});

	it("edits a staged CREATE in place (overwrite), staying a create", async () => {
		const STAGED = ["---", "trust: untrusted", "source: mcp:claude-desktop", "---", "# Apartment", "", "## Summary", "first draft"].join("\n");
		const abs = await seedInbox(REL, STAGED);
		const res = await aidbUpdate({
			relativePath: `_inbox/${REL}`,
			mode: "replace_section",
			section: "Summary",
			content: "revised draft",
			source: "mcp:claude-desktop",
			aidbRoot: root,
			now: NOW,
		});
		// Lands back on the SAME staged path, in place, not a second file.
		expect(res.inPlace).toBe(true);
		expect(res.stagedRelativePath).toBe(`_inbox/${REL}`);
		expect(res.promotesTo).toBe(REL);
		expect(res.baseSha256).toBe(""); // a staged create has no live base
		const onDisk = await readFile(abs, "utf8");
		expect(onDisk).toContain("revised draft");
		expect(onDisk).not.toContain("first draft");
		expect(onDisk).toContain("trust: untrusted");
		expect(onDisk).not.toContain("inbox_op: update"); // still a create
	});

	it.each([
		{state: "existing staged copy", startsStaged: true},
		{state: "initially absent staged copy", startsStaged: false},
	])("refuses a stale edit with $state and allows retry", async ({startsStaged}) => {
		const stagedPath = `_inbox/${REL}`;
		const relativePath = startsStaged ? stagedPath : REL;
		await seedLive(relativePath, LIVE);
		const edit = {relativePath, mode: "append_section" as const, section: "Summary", source: "mcp:x", aidbRoot: root};
		const firstAppend = "First writer's change";
		const secondAppend = "Second writer's change";
		let winningContent: Buffer | undefined;
		const staleCode = await code(() => aidbUpdate({...edit, content: firstAppend, beforeStage: async () => {
			const winner = await aidbUpdate({...edit, content: secondAppend});
			winningContent = await readFile(winner.absolutePath);
		}}));
		expect(staleCode).toBe("STAGED_DOC_CONFLICT");
		expect(await readFile(join(root, stagedPath))).toEqual(winningContent);

		const retry = await aidbUpdate({...edit, relativePath: stagedPath, content: firstAppend});
		const onDisk = await readFile(retry.absolutePath, "utf8");
		expect(onDisk).toContain(`## Summary\nshallow\n\n${secondAppend}\n${firstAppend}\n## Wifi`);
	});

	it("refuses to stage a live edit after a competing edit is staged and published", async () => {
		const live = await seedLive(REL, LIVE);
		const edit = {aidbRoot: root, relativePath: REL, mode: "append_section" as const, section: "Summary", source: "mcp:race"};
		const next = "New live revision";
		const beforeStage = async () => {
			const competing = await aidbUpdate({...edit, content: next});
			await promoteInbox(root, competing.absolutePath);
		};
		await expect(aidbUpdate({...edit, content: "Stale live revision", beforeStage})).rejects.toMatchObject({code: "STAGED_DOC_CONFLICT"});
		expect(await readFile(live, "utf8")).toContain(next);
		await expect(readFile(join(root, "_inbox", REL))).rejects.toMatchObject({code: "ENOENT"});
	});

	it("conflicts when the pending staged copy is discarded during a live edit", async () => {
		const live = await seedLive(REL, LIVE);
		const staged = await seedInbox(REL, LIVE);
		const edit = {aidbRoot: root, relativePath: REL, mode: "replace" as const, content: "# Proposed revision\n", source: "mcp:race"};
		const stagedPath = await realpath(staged);
		await expect(aidbUpdate({...edit, beforeStage: () => discardInbox(root, stagedPath)})).rejects.toMatchObject({code: "STAGED_DOC_CONFLICT"});
		await expect(readFile(staged)).rejects.toMatchObject({code: "ENOENT"});
		await expect(readFile(live, "utf8")).resolves.toBe(LIVE);
	});

	it("commits concurrent edits to different staged documents in one process", async () => {
		const stagedPaths = [`_inbox/${REL}`, `_inbox/${REL.replace("apartment.md", "house.md")}`];
		await Promise.all(stagedPaths.map((path) => seedLive(path, LIVE)));
		let ready = 0;
		let release!: () => void;
		const bothReady = new Promise<void>((resolve) => { release = resolve; });
		const beforeStage = async () => {
			ready += 1;
			if (ready === stagedPaths.length) release();
			await bothReady;
		};
		const errors = await Promise.all(stagedPaths.map((relativePath) => code(() => aidbUpdate({
			relativePath, mode: "append_section", section: "Summary", content: "Added to the staged doc",
			source: "mcp:x", aidbRoot: root, beforeStage,
		}))));
		expect(errors).toEqual([undefined, undefined]);
		for (const path of stagedPaths) expect(await readFile(join(root, path), "utf8")).toContain("Added to the staged doc");
	});

	it("preserves inbox_op/updates_path/base_sha256 when refining a staged UPDATE", async () => {
		const BASE = "deadbeef".repeat(8); // 64 hex chars
		const STAGED = [
			"---",
			"trust: untrusted",
			"source: mcp:claude-desktop",
			"inbox_op: update",
			`updates_path: ${REL}`,
			`base_sha256: ${BASE}`,
			"---",
			"# Apartment",
			"",
			"## Summary",
			"staged edit",
		].join("\n");
		const abs = await seedInbox(REL, STAGED);
		const res = await aidbUpdate({
			relativePath: `_inbox/${REL}`,
			mode: "replace_section",
			section: "Summary",
			content: "refined edit",
			source: "mcp:claude-desktop",
			aidbRoot: root,
			now: NOW,
		});
		expect(res.inPlace).toBe(true);
		expect(res.baseSha256).toBe(BASE); // same live base carried through
		const onDisk = await readFile(abs, "utf8");
		expect(onDisk).toContain("inbox_op: update");
		expect(onDisk).toContain(`updates_path: ${REL}`);
		expect(onDisk).toContain(`base_sha256: ${BASE}`);
		expect(onDisk).toContain("refined edit");
		expect(onDisk).not.toContain("staged edit");
	});

	it(`refuses a symlink at the staged path${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		const realAbs = await seedInbox("_global/personal/home/real.md", LIVE);
		const linkAbs = join(root, "_inbox", "_global/personal/home/link.md");
		await symlink(realAbs, linkAbs);
		expect(
			await code(() =>
				aidbUpdate({
					relativePath: "_inbox/_global/personal/home/link.md",
					mode: "replace",
					content: "x",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("SYMLINK_IN_PATH");
	});

	it("refuses a symlinked _inbox/ ancestor (can't redirect the read onto the live tree)", async () => {
		// _topics/ holds a real doc; a symlinked _inbox ancestor points at it.
		// Editing through that link must be rejected BEFORE the file is read:
		// otherwise edit/secret/convention errors leak off a non-inbox file.
		const topicAbs = join(root, "_topics", "home.md");
		await mkdir(dirname(topicAbs), {recursive: true});
		await writeFile(topicAbs, LIVE, "utf8");
		await mkdir(join(root, "_inbox"), {recursive: true});
		await linkDirectory(join(root, "_topics"), join(root, "_inbox", "sneak"));
		expect(
			await code(() =>
				aidbUpdate({
					relativePath: "_inbox/sneak/home.md",
					mode: "replace",
					content: "x",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("SYMLINK_IN_PATH");
	});

	it("fails closed on a corrupt staged update (inbox_op:update, missing base_sha256)", async () => {
		const STAGED = ["---", "trust: untrusted", "inbox_op: update", `updates_path: ${REL}`, "---", "# A", "", "## Summary", "x"].join("\n");
		await seedInbox(REL, STAGED);
		expect(
			await code(() =>
				aidbUpdate({relativePath: `_inbox/${REL}`, mode: "replace_section", section: "Summary", content: "y", source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("INVALID_FRONTMATTER");
	});

	it("fails closed when a staged update's updates_path doesn't match its location", async () => {
		const BASE = "abcdef12".repeat(8);
		const STAGED = ["---", "trust: untrusted", "inbox_op: update", "updates_path: _global/personal/home/OTHER.md", `base_sha256: ${BASE}`, "---", "# A", "", "## Summary", "x"].join("\n");
		await seedInbox(REL, STAGED);
		expect(
			await code(() =>
				aidbUpdate({relativePath: `_inbox/${REL}`, mode: "replace_section", section: "Summary", content: "y", source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("INVALID_FRONTMATTER");
	});
});

// CAI-294: topic-proposal semantics on update: omit preserves, list replaces,
// [] clears; validation matches aidb_write.
describe("aidbUpdate: topics", () => {
	async function seedTopic(slug: string): Promise<void> {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", `${slug}.md`), `---\ntitle: ${slug}\ndocs: []\ntickets: []\n---\n`, "utf8");
	}

	it("stamps a validated proposal on a live-doc update", async () => {
		await seedLive(REL, LIVE);
		await seedTopic("home");
		const res = await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: "# Apartment\n\nnew",
			source: "mcp:x",
			topics: ["home"],
			aidbRoot: root,
			now: NOW,
		});
		expect(await readFile(res.absolutePath, "utf8")).toContain("inbox_topics: home");
	});

	it("rejects an unknown slug with UNKNOWN_TOPIC", async () => {
		await seedLive(REL, LIVE);
		await seedTopic("home");
		expect(
			await code(() =>
				aidbUpdate({relativePath: REL, mode: "replace", content: "# A", source: "mcp:x", topics: ["nope"], aidbRoot: root, now: NOW}),
			),
		).toBe("UNKNOWN_TOPIC");
	});

	it("in-place edit with topics omitted PRESERVES the staged proposal (section mode too)", async () => {
		await seedLive(REL, LIVE);
		await seedTopic("home");
		await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: "# Apartment\n\n## Summary\nfirst",
			source: "mcp:x",
			topics: ["home"],
			aidbRoot: root,
			now: NOW,
		});
		const res = await aidbUpdate({
			relativePath: `_inbox/${REL}`,
			mode: "replace_section",
			content: "refined",
			section: "Summary",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_topics: home");
		expect(onDisk).toContain("refined");
	});

	it("in-place edit with topics [] CLEARS the staged proposal", async () => {
		await seedLive(REL, LIVE);
		await seedTopic("home");
		await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: "# Apartment\n\nv1",
			source: "mcp:x",
			topics: ["home"],
			aidbRoot: root,
			now: NOW,
		});
		const res = await aidbUpdate({
			relativePath: `_inbox/${REL}`,
			mode: "replace",
			content: "# Apartment\n\nv2",
			source: "mcp:x",
			topics: [],
			aidbRoot: root,
			now: NOW,
		});
		expect(await readFile(res.absolutePath, "utf8")).not.toContain("inbox_topics");
	});

	it("in-place edit with a new list REPLACES the staged proposal", async () => {
		await seedLive(REL, LIVE);
		await seedTopic("home");
		await seedTopic("wifi");
		await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: "# Apartment\n\nv1",
			source: "mcp:x",
			topics: ["home"],
			aidbRoot: root,
			now: NOW,
		});
		const res = await aidbUpdate({
			relativePath: `_inbox/${REL}`,
			mode: "replace",
			content: "# Apartment\n\nv2",
			source: "mcp:x",
			topics: ["wifi"],
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_topics: wifi");
		expect(onDisk).not.toContain("inbox_topics: home");
	});

	it("a live doc's smuggled inbox_topics does not survive a topic-less update", async () => {
		await seedLive(REL, ["---", "title: Apartment", "inbox_topics: evil", "---", "# Apartment"].join("\n"));
		const res = await aidbUpdate({
			relativePath: REL,
			mode: "replace",
			content: "# Apartment\n\nnew",
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		expect(await readFile(res.absolutePath, "utf8")).not.toContain("inbox_topics");
	});
});

// CAI-296: status/clear semantics on update.
describe("aidbUpdate: status", () => {
	it("refuses setting and clearing HTML workflow status", async () => {
		for (const proposal of [{status: "Review"}, {clearStatus: true}]) {
			await expect(aidbUpdate({relativePath: "page.html", mode: "replace", content: "", source: "mcp:x",
				aidbRoot: root, now: NOW, ...proposal})).rejects.toMatchObject({message: "HTML does not support workflow status"});
		}
	});
	it("stamps a validated status on a live-doc update", async () => {
		await seedLive(REL, LIVE);
		const res = await aidbUpdate({relativePath: REL, mode: "replace", content: "# A\n\nx", source: "mcp:x", status: "Review", aidbRoot: root, now: NOW});
		expect(await readFile(res.absolutePath, "utf8")).toContain("inbox_status: Review");
	});

	it("rejects an unknown status with UNKNOWN_STATUS", async () => {
		await seedLive(REL, LIVE);
		expect(
			await code(() => aidbUpdate({relativePath: REL, mode: "replace", content: "# A", source: "mcp:x", status: "Bogus", aidbRoot: root, now: NOW})),
		).toBe("UNKNOWN_STATUS");
	});

	it("rejects status + clear_status together (STATUS_CONFLICT)", async () => {
		await seedLive(REL, LIVE);
		expect(
			await code(() => aidbUpdate({relativePath: REL, mode: "replace", content: "# A", source: "mcp:x", status: "Guide", clearStatus: true, aidbRoot: root, now: NOW})),
		).toBe("STATUS_CONFLICT");
	});

	it("clear_status stamps the clear marker", async () => {
		await seedLive(REL, LIVE);
		const res = await aidbUpdate({relativePath: REL, mode: "replace", content: "# A", source: "mcp:x", clearStatus: true, aidbRoot: root, now: NOW});
		expect(await readFile(res.absolutePath, "utf8")).toContain("inbox_status_clear: true");
	});

	it("in-place edit with status omitted PRESERVES the staged proposal", async () => {
		await seedLive(REL, LIVE);
		await aidbUpdate({relativePath: REL, mode: "replace", content: "# A\n\n## Summary\nfirst", source: "mcp:x", status: "Scoping", aidbRoot: root, now: NOW});
		const res = await aidbUpdate({relativePath: `_inbox/${REL}`, mode: "replace_section", content: "refined", section: "Summary", source: "mcp:x", aidbRoot: root, now: NOW});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_status: Scoping");
		expect(onDisk).toContain("refined");
	});

	it("in-place edit with a new status REPLACES the staged proposal", async () => {
		await seedLive(REL, LIVE);
		await aidbUpdate({relativePath: REL, mode: "replace", content: "# A\n\nv1", source: "mcp:x", status: "Idea", aidbRoot: root, now: NOW});
		const res = await aidbUpdate({relativePath: `_inbox/${REL}`, mode: "replace", content: "# A\n\nv2", source: "mcp:x", status: "Investigating", aidbRoot: root, now: NOW});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_status: Investigating");
		expect(onDisk).not.toContain("inbox_status: Idea");
	});
});

describe("aidbUpdate: logbook disposition YAML (CAI-1257)", () => {
	const LOGBOOK_REL = "_global/personal/proj/logbooks/2026-05-23-shift-logbook.md";
	const LOGBOOK_LIVE = ["---", "tier: full", "---", "# Shift", "", "## Notes", "nothing yet", ""].join("\n");
	const block = (evidenceLine: string) =>
		["```yaml", "schema_version: 1", "dispositions:", "  - id: d1", "    dedupe_key: proj/thing", `    evidence: ${evidenceLine}`, "parked: []", "```"].join("\n");

	it("rejects an edit that leaves the disposition block unreadable", async () => {
		await seedLive(LOGBOOK_REL, LOGBOOK_LIVE);
		expect(
			await code(() =>
				aidbUpdate({relativePath: LOGBOOK_REL, mode: "append_section", section: "Notes", content: block("E01, E02"), source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("CONVENTION_VIOLATION");
	});

	it("stages an edit whose disposition block parses", async () => {
		await seedLive(LOGBOOK_REL, LOGBOOK_LIVE);
		const res = await aidbUpdate({relativePath: LOGBOOK_REL, mode: "append_section", section: "Notes", content: block("[E01, E02]"), source: "mcp:x", aidbRoot: root, now: NOW});
		expect(res.bytesWritten).toBeGreaterThan(0);
	});
});

describe("aidbUpdate with the approval switched off", () => {
	const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
	const OLD_SHA = sha("an earlier text");
	const liveAbs = () => join(root, ...REL.split("/"));
	const stagedAbs = () => join(root, "_inbox", ...REL.split("/"));

	async function admission(): Promise<NonNullable<UpdateRequest["directPublish"]>> {
		const real = await realpath(root);
		const {dev, ino} = await stat(real, {bigint: true});
		return {root: real, identity: {dev, ino}};
	}

	async function edit(overrides: Partial<UpdateRequest> = {}): Promise<UpdateRequest> {
		return {
			relativePath: REL, mode: "replace", content: "# Apartment\n\nnew body", source: "mcp:x", aidbRoot: root, now: NOW,
			directPublish: await admission(), ...overrides,
		};
	}

	beforeEach(() => {
		process.env.CAIRN_CORPUS_WRITE_LOCK_DB = join(root, "corpus-write-lock.db");
	});
	afterEach(() => {
		delete process.env.CAIRN_CORPUS_WRITE_LOCK_DB;
	});

	const table = (["replace", "replace_section", "append_section"] as const).flatMap((mode) =>
		(["current", "old", "missing"] as const).flatMap((base) =>
			[false, true].map((waiting) => ({mode, base, waiting}))));

	async function arrange({mode, base, waiting}: (typeof table)[number]) {
		await seedLive(REL, LIVE);
		if (waiting) await aidbUpdate({relativePath: REL, mode: "append_section", section: "Wifi", content: "queued", source: "mcp:q", aidbRoot: root, now: NOW});
		const expected = base === "missing" ? {} : {expectedSha256: base === "current" ? sha(LIVE) : OLD_SHA};
		const text = mode === "replace" ? {content: "# Apartment\n\nnew text"} : {content: "new text", section: "Summary"};
		return {mode, ...text, ...expected};
	}

	it.each(table)("switched on: $mode with $base expected text, waiting copy $waiting, never touches the live file", async (row) => {
		const request = await edit({...await arrange(row), directPublish: undefined});
		if (row.waiting) await expect(aidbUpdate(request)).rejects.toMatchObject({code: "ALREADY_EXISTS"});
		else expect((await aidbUpdate(request)).stagedRelativePath).toBe(`_inbox/${REL}`);
		expect(await readFile(liveAbs(), "utf8")).toBe(LIVE);
	});

	it.each(table)("switched off: $mode with $base expected text, waiting copy $waiting, goes live only over that text", async (row) => {
		const request = await edit(await arrange(row));
		const copy = row.waiting ? await readFile(stagedAbs(), "utf8") : undefined;
		const refusal = row.mode === "append_section" || row.base === "current" ? undefined
			: row.base === "old" ? "LIVE_DOC_CONFLICT" : "EXPECTED_HASH_REQUIRED";
		if (refusal !== undefined) {
			await expect(aidbUpdate(request)).rejects.toMatchObject({code: refusal});
			expect(await readFile(liveAbs(), "utf8")).toBe(LIVE);
			return;
		}
		const result = await aidbUpdate(request);
		const live = await readFile(liveAbs(), "utf8");
		expect(live).toContain("new text");
		if (row.mode === "append_section") expect(live).toContain("shallow");
		expect(result).toMatchObject({stagedRelativePath: REL, promotesTo: REL, inPlace: true, baseSha256: sha(LIVE), contentSha256: sha(live)});
		const answer = updateSuccessText(result);
		expect(answer).toContain(`Updated live at ${REL}`);
		expect(answer).not.toMatch(/handoff|staged/iu);
		if (copy === undefined) return;
		expect(answer).toContain(`A copy still waits at _inbox/${REL}`);
		expect(await readFile(stagedAbs(), "utf8")).toBe(copy);
		const real = await realpath(root);
		await expect(promoteInbox(real, join(real, "_inbox", ...REL.split("/")))).rejects.toThrow(/stale/u);
		expect(await readFile(liveAbs(), "utf8")).toBe(live);
	});

	it("refuses the second of two writers who read the same text and keeps the first one's", async () => {
		await seedLive(REL, LIVE);
		const {sha256} = await getDoc({relativePath: REL, corpus: {aidbRoot: root}});
		await aidbUpdate(await edit({content: "# Apartment\n\nfirst writer", expectedSha256: sha256}));
		await expect(aidbUpdate(await edit({content: "# Apartment\n\nsecond writer", expectedSha256: sha256})))
			.rejects.toMatchObject({code: "LIVE_DOC_CONFLICT"});
		expect(await readFile(liveAbs(), "utf8")).toContain("first writer");
	});

	it("leaves a text that changed after it was read, just before the replace", async () => {
		await seedLive(REL, LIVE);
		const outside = `${LIVE}\nwritten outside the lock`;
		const request = await edit({mode: "append_section", section: "Wifi", beforeStage: async () => {await seedLive(REL, outside);}});
		await expect(aidbUpdate(request)).rejects.toMatchObject({code: "LIVE_DOC_CONFLICT"});
		expect(await readFile(liveAbs(), "utf8")).toBe(outside);
	});

	it("refuses to remove more than half of a longer document until allow_wipe says it is meant", async () => {
		const long = `# Apartment\n\n${"a long line of text\n".repeat(200)}`;
		await seedLive(REL, long);
		const request = await edit({expectedSha256: sha(long)});
		await expect(aidbUpdate(request)).rejects.toThrow(new RegExp(`from ${long.length} to \\d+ characters`, "u"));
		expect(await readFile(liveAbs(), "utf8")).toBe(long);
		await aidbUpdate({...request, allowWipe: true});
		expect(await readFile(liveAbs(), "utf8")).toContain("new body");
	});

	it("counts no gate record when it measures what an update would remove", async () => {
		const long = `---\nverification_override: ${"x".repeat(9000)}\n---\n# Apartment\n\n${"a long line of text\n".repeat(200)}`;
		await seedLive(REL, long);
		await expect(aidbUpdate(await edit({expectedSha256: sha(long)}))).rejects.toMatchObject({code: "WOULD_DELETE_BODY"});
		expect(await readFile(liveAbs(), "utf8")).toBe(long);
	});

	it.each(["replace", "replace_section", "append_section"] as const)("refuses %s on an HTML page and keeps its bytes", async (mode) => {
		const page = "<!doctype html>\n<h2>Summary</h2>\n<p>old</p>\n";
		const path = "_global/personal/fixture/page.html";
		await seedLive(path, page);
		const request = await edit({relativePath: path, mode, section: "Summary", expectedSha256: sha(page)});
		await expect(aidbUpdate(request)).rejects.toMatchObject({code: "INVALID_PATH"});
		expect(await readFile(join(root, ...path.split("/")), "utf8")).toBe(page);
	});

	it.each(["trust: trusted", "reviewed_by: someone", "approved: true", undefined])("says a review mark is gone only when there was one: %s", async (mark) => {
		const text = mark === undefined ? LIVE : `---\n${mark}\n---\n${LIVE}`;
		await seedLive(REL, text);
		const answer = updateSuccessText(await aidbUpdate(await edit({mode: "append_section", section: "Wifi"})));
		expect(answer.includes("The document is no longer marked as reviewed.")).toBe(mark !== undefined);
		expect(await readFile(liveAbs(), "utf8")).not.toMatch(/trust: trusted|reviewed_by|approved:/u);
	});

	it("sets the status on the live file and removes it with clear_status", async () => {
		await seedLive(REL, LIVE);
		const append = {mode: "append_section", section: "Wifi"} as const;
		await aidbUpdate(await edit({...append, status: "Reference"}));
		expect(await readFile(liveAbs(), "utf8")).toContain("status: Reference");
		await aidbUpdate(await edit({...append, clearStatus: true}));
		expect(await readFile(liveAbs(), "utf8")).not.toMatch(/^status:|inbox_status/mu);
	});

	it("refuses a secret in the final text even with allow_secrets", async () => {
		await seedLive(REL, LIVE);
		const request = await edit({mode: "append_section", section: "Wifi", content: "gh" + "p_" + "a".repeat(36), allowSecrets: true});
		await expect(aidbUpdate(request)).rejects.toMatchObject({code: "SECRET_DETECTED",
			message: "This document contains secret-like text, so it can't be updated directly."});
		expect(await readFile(liveAbs(), "utf8")).toBe(LIVE);
	});

	it("gives no sha256 for a document it redacted, so a replace of it has none to name", async () => {
		await seedLive(REL, `${LIVE}\n${"gh" + "p_" + "a".repeat(36)}`);
		const doc = await getDoc({relativePath: REL, corpus: {aidbRoot: root}});
		expect(doc.redactions).toBe(1);
		expect(doc.sha256).toBeUndefined();
	});
});
