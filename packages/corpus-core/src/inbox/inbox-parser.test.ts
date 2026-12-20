import {describe, expect, it} from "vitest";
import path from "node:path";
import {isInboxPath, parseInboxEntry, promotesToPath} from "./inbox-parser.ts";

const ROOT = "/Users/x/Desktop/AIDB";
const STAGED = `${ROOT}/_inbox/_global/personal/proj/2026-05-23-foo-notes.md`;

describe("isInboxPath", () => {
	it("accepts a .md under _inbox/", () => {
		expect(isInboxPath(STAGED, ROOT)).toBe(true);
		expect(isInboxPath(`${ROOT}/_inbox/bare.md`, ROOT)).toBe(true);
	});
	it("rejects files outside _inbox/", () => {
		expect(isInboxPath(`${ROOT}/_global/personal/proj/foo.md`, ROOT)).toBe(false);
	});
	it("rejects non-markdown", () => {
		expect(isInboxPath(`${ROOT}/_inbox/x.txt`, ROOT)).toBe(false);
	});
	it("does not match a sibling dir whose name starts with _inbox", () => {
		expect(isInboxPath(`${ROOT}/_inbox-archive/x.md`, ROOT)).toBe(false);
	});
	it("tolerates a trailing slash on root", () => {
		expect(isInboxPath(STAGED, `${ROOT}/`)).toBe(true);
	});
});

describe("promotesToPath", () => {
	it("strips the _inbox/ prefix to yield the live-tree path", () => {
		expect(promotesToPath(STAGED, ROOT)).toBe("_global/personal/proj/2026-05-23-foo-notes.md");
	});
	it("returns null for a non-inbox path", () => {
		expect(promotesToPath(`${ROOT}/_global/foo.md`, ROOT)).toBeNull();
	});
	it("preserves a backslash in a POSIX filename", () => {
		const backslashName = ROOT + "/_inbox/folder\\doc.md";
		const slashName = ROOT + "/_inbox/folder/doc.md";

		expect(promotesToPath(backslashName, ROOT)).toBe("folder\\doc.md");
		expect(promotesToPath(slashName, ROOT)).toBe("folder/doc.md");
		expect(promotesToPath(backslashName, ROOT)).not.toBe(promotesToPath(slashName, ROOT));
	});
	it("converts Windows separators to POSIX ids", () => {
		const windowsRoot = "C:\\corpus";
		const stagedPath = path.win32.join(windowsRoot, "_inbox", "folder", "doc.md");

		expect(promotesToPath(stagedPath, windowsRoot)).toBe("folder/doc.md");
	});
	it("keeps the staged path native and normalizes Windows update ids", () => {
		const windowsRoot = "C:\\corpus";
		const stagedPath = path.win32.join(windowsRoot, "_inbox", "folder", "doc.md");
		const updateContent = ["---", "inbox_op: update", "updates_path: folder\\doc.md", "---", "# Foo"].join("\n");
		const entry = parseInboxEntry(stagedPath, updateContent, 0, windowsRoot, "folder\\doc.md");

		expect(entry?.path).toBe(stagedPath);
		expect(entry?.promotesTo).toBe("folder/doc.md");
		expect(entry?.updatesPath).toBe("folder/doc.md");
	});
});

describe("parseInboxEntry", () => {
	const content = [
		"---",
		"trust: untrusted",
		"source: mcp:claude-desktop",
		"cairn_mcp_version: 0.1.0",
		"convention_version: 1",
		"staged_at: 2026-05-23T12:00:00.000Z",
		"---",
		"# Foo Title",
		"",
		"body",
	].join("\n");

	it("derives promotesTo, title, and provenance", () => {
		const entry = parseInboxEntry(STAGED, content, 123, ROOT);
		expect(entry).not.toBeNull();
		expect(entry!.promotesTo).toBe("_global/personal/proj/2026-05-23-foo-notes.md");
		expect(entry!.title).toBe("Foo Title");
		expect(entry!.source).toBe("mcp:claude-desktop");
		expect(entry!.stagedAt).toBe("2026-05-23T12:00:00.000Z");
		expect(entry!.mtimeMs).toBe(123);
	});

	it("defaults op to 'create' with null update fields when no inbox_op marker", () => {
		const entry = parseInboxEntry(STAGED, content, 0, ROOT);
		expect(entry!.op).toBe("create");
		expect(entry!.updatesPath).toBeNull();
		expect(entry!.baseSha256).toBeNull();
	});

	it("parses an update entry's op + control markers (C27.4)", () => {
		const updateContent = [
			"---",
			"trust: untrusted",
			"source: mcp:claude-desktop",
			"inbox_op: update",
			"updates_path: _global/personal/proj/2026-05-23-foo-notes.md",
			"base_sha256: deadbeef",
			"---",
			"# Foo Title",
			"deeper body",
		].join("\n");
		const entry = parseInboxEntry(STAGED, updateContent, 0, ROOT);
		expect(entry!.op).toBe("update");
		expect(entry!.updatesPath).toBe("_global/personal/proj/2026-05-23-foo-notes.md");
		expect(entry!.baseSha256).toBe("deadbeef");
	});

	it("falls back to basename when there is no H1", () => {
		const entry = parseInboxEntry(STAGED, "no heading here", 0, ROOT);
		expect(entry!.title).toBe("2026-05-23-foo-notes.md");
		expect(entry!.source).toBeNull();
		expect(entry!.stagedAt).toBeNull();
	});

	it("returns null for a path outside _inbox/", () => {
		expect(parseInboxEntry(`${ROOT}/_global/foo.md`, content, 0, ROOT)).toBeNull();
	});
});

// CAI-294: proposed topic memberships (`inbox_topics` control key).
describe("parseInboxEntry: proposedTopics", () => {
	const ROOT = "/Users/x/Desktop/AIDB";
	const STAGED = `${ROOT}/_inbox/_global/personal/proj/2026-05-23-foo-notes.md`;
	const withTopics = (value: string) =>
		["---", "trust: untrusted", `inbox_topics: ${value}`, "---", "# Foo"].join("\n");

	it("splits the comma-separated scalar into slugs", () => {
		const entry = parseInboxEntry(STAGED, withTopics("home, wifi"), 0, ROOT);
		expect(entry!.proposedTopics).toEqual(["home", "wifi"]);
	});

	it("drops non-canonical tokens (tamper: traversal, uppercase, spaces)", () => {
		const entry = parseInboxEntry(STAGED, withTopics("../escape, Home, a b, ok-slug"), 0, ROOT);
		expect(entry!.proposedTopics).toEqual(["ok-slug"]);
	});

	it("absent key → empty list", () => {
		const entry = parseInboxEntry(STAGED, "# Foo", 0, ROOT);
		expect(entry!.proposedTopics).toEqual([]);
	});
});

// CAI-296: proposed status (inbox_status / inbox_status_clear).
describe("parseInboxEntry: proposedStatus", () => {
	const ROOT = "/Users/x/Desktop/AIDB";
	const STAGED = `${ROOT}/_inbox/_global/personal/proj/2026-05-23-foo-notes.md`;
	const withFm = (lines: string[]) => ["---", ...lines, "---", "# Foo"].join("\n");

	it("parses a valid status", () => {
		const entry = parseInboxEntry(STAGED, withFm(["inbox_status: Guide"]), 0, ROOT);
		expect(entry!.proposedStatus).toBe("Guide");
		expect(entry!.clearProposedStatus).toBe(false);
	});

	it("drops an unknown/tampered status to null", () => {
		const entry = parseInboxEntry(STAGED, withFm(["inbox_status: Nonsense"]), 0, ROOT);
		expect(entry!.proposedStatus).toBeNull();
	});

	it("absent → null status, no clear", () => {
		const entry = parseInboxEntry(STAGED, "# Foo", 0, ROOT);
		expect(entry!.proposedStatus).toBeNull();
		expect(entry!.clearProposedStatus).toBe(false);
	});
});

describe("parseInboxEntry: create-topic (CAI-302)", () => {
	const TOPIC_STAGED = `${ROOT}/_inbox/_topics/macroeconomics.md`;
	const content = [
		"---",
		"trust: untrusted",
		"source: mcp:x",
		"inbox_op: create-topic",
		"title: Macroeconomics",
		"docs:",
		"  - _global/personal/finance/note.md",
		"tickets:",
		"---",
		"Body.",
	].join("\n");

	it("detects the create-topic op and labels by the topic title", () => {
		const parsed = parseInboxEntry(TOPIC_STAGED, content, 0, ROOT);
		expect(parsed?.op).toBe("create-topic");
		expect(parsed?.promotesTo).toBe("_topics/macroeconomics.md");
		expect(parsed?.title).toBe("Macroeconomics");
	});

	it("carries no proposed doc topics/status of its own", () => {
		const parsed = parseInboxEntry(TOPIC_STAGED, content, 0, ROOT);
		expect(parsed?.proposedTopics).toEqual([]);
		expect(parsed?.proposedStatus).toBeNull();
	});

	it("drops proposal markers written into a staged manifest, so no chips show for a promote that applies none", () => {
		const tampered = content.replace("inbox_op: create-topic", "inbox_op: create-topic\ninbox_topics: home, wifi\ninbox_status: Guide\ninbox_status_clear: true");
		const parsed = parseInboxEntry(TOPIC_STAGED, tampered, 0, ROOT);
		expect(parsed?.op).toBe("create-topic");
		expect(parsed?.proposedTopics).toEqual([]);
		expect(parsed?.proposedStatus).toBeNull();
		expect(parsed?.clearProposedStatus).toBe(false);
	});
});
