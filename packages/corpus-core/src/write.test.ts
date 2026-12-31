import {fileSymlinkSkip, linkDirectory} from "../../../test-support/symlink.mts";
const fileSymlinkSuffix = fileSymlinkSkip ? ` (${fileSymlinkSkip})` : "";
import {chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {loadCorpus, loadTopics} from "./corpus.ts";
import {WriteError} from "./errors.ts";
import {aidbWrite, publishStoredPrReview} from "./write.ts";
import {PUBLISH_POLICY_FILENAME, RIGHTS_CHECK_MILLISECONDS, readDirectPublishAdmission, type PublishPrivacy} from "./publish-policy.ts";
import {corpusConfigPath} from "./corpus-write-guard.ts";
let root: string;
const policyPath = () => join(dirname(corpusConfigPath()), PUBLISH_POLICY_FILENAME);

async function savePolicy(approvalRequired: boolean, authoringRoot?: string): Promise<void> {
	await writeFile(policyPath(), JSON.stringify({version: 1, authoringRoot: authoringRoot ?? await realpath(root), approvalRequired}));
}
const NOW = () => new Date("2026-05-23T12:00:00.000Z");
const POSIX_PERMISSION_SKIP = process.platform === "win32";
const POSIX_PERMISSION_SKIP_SUFFIX = POSIX_PERMISSION_SKIP
	? " (Windows does not enforce POSIX chmod permissions)"
	: "";
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-mcp-test-"));
	await authorizeRoot(root);
});
afterEach(async () => {
	await rm(root, {recursive: true, force: true});
	await rm(policyPath(), {force: true});
});

async function code(fn: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await fn();
	} catch (e) {
		return e instanceof WriteError ? e.code : "OTHER";
	}
	return undefined;
}

describe("aidbWrite", () => {
	it("refuses writes to the reserved knowledge folder in any case", async () => {
		for (const directory of ["_knowledge", "_Knowledge", "_KNOWLEDGE"]) {
			await expect(aidbWrite({relativePath: `${directory}/record.md`, content: "# Record\n",
				source: "mcp:test", aidbRoot: root, now: NOW})).rejects.toMatchObject({
				code: "INVALID_PATH", message: "_knowledge/ is reserved for the knowledge log",
			});
		}
	});

	it("is create-only: a second write to the same path fails", async () => {
		const rel = "_global/foo.md";
		await aidbWrite({relativePath: rel, content: "one", source: "mcp:x", aidbRoot: root, now: NOW});
		expect(
			await code(() =>
				aidbWrite({relativePath: rel, content: "two", source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("ALREADY_EXISTS");
	});

	it("stages concurrent creates in one writer process", async () => {
		const input = {content: "# Notes\n", source: "mcp:test", aidbRoot: root};
		const results = await Promise.all([
			aidbWrite({...input, relativePath: "first.md"}),
			aidbWrite({...input, relativePath: "second.md"}),
		]);
		expect(results.map((result) => result.stagedRelativePath)).toEqual(["_inbox/first.md", "_inbox/second.md"]);
	});

	it("refuses token-like content by default", async () => {
		expect(
			await code(() =>
				aidbWrite({
					relativePath: "_global/leak.md",
					content: "key = gh" + "p_" + "a".repeat(36),
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("SECRET_DETECTED");
	});

	it("allows token-like content when explicitly overridden", async () => {
		const res = await aidbWrite({
			relativePath: "_global/example.md",
			content: "Example PAT format: gh" + "p_" + "a".repeat(36),
			source: "mcp:x",
			allowSecrets: true,
			aidbRoot: root,
			now: NOW,
		});
		expect(res.bytesWritten).toBeGreaterThan(0);
	});

	it("rejects a recognized doc kind that violates its conventions", async () => {
		// A -postmortem missing required frontmatter + date prefix + folder.
		expect(
			await code(() =>
				aidbWrite({
					relativePath: "_global/personal/proj/login-postmortem.md",
					content: "# RCA\n\nno frontmatter",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("CONVENTION_VIOLATION");
	});

	it("rejects a postmortem with junk enum values (value validation)", async () => {
		const content = [
			"---",
			"severity: banana",
			"symptom: x",
			"root_cause_category: gremlins",
			"affected_components: ui",
			"affects_stack: [wry]",
			"pub: yes",
			"---",
		].join("\n");
		expect(
			await code(() =>
				aidbWrite({
					relativePath: "_global/personal/proj/postmortems/2026-05-23-x-postmortem.md",
					content,
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("CONVENTION_VIOLATION");
	});

	it("stages a well-formed postmortem", async () => {
		const content = [
			"---",
			"severity: high",
			"symptom: login loops",
			"root_cause_category: race",
			"affected_components: auth",
			"affects_stack: [sqlite-wal]",
			"pub: draft",
			"---",
			"# RCA",
		].join("\n");
		const res = await aidbWrite({
			relativePath: "_global/personal/proj/postmortems/2026-05-23-login-postmortem.md",
			content,
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		expect(res.stagedRelativePath).toContain("_inbox/");
	});

	it("rejects content over the size cap", async () => {
		expect(
			await code(() =>
				aidbWrite({
					relativePath: "_global/big.md",
					content: "x".repeat(256 * 1024 + 1),
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("CONTENT_TOO_LARGE");
	});

	it(`does not follow or clobber a symlink planted at the target leaf${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		const inbox = join(root, "_inbox");
		await mkdir(inbox, {recursive: true});
		const outside = await mkdtemp(join(tmpdir(), "cairn-mcp-leaf-"));
		const decoy = join(outside, "decoy.md");
		try {
			// Attacker plants `_inbox/pwned.md` → outside/decoy.md. The create must
			// NOT follow it (which would write through to decoy); link sees the
			// existing leaf and refuses (create-only).
			await symlink(decoy, join(inbox, "pwned.md"));
			const result = await code(() =>
				aidbWrite({
					relativePath: "pwned.md",
					content: "payload",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			);
			expect(result === "ALREADY_EXISTS" || result === "SYMLINK_IN_PATH").toBe(true);
			// the symlink target must remain uncreated: nothing was followed
			await expect(readFile(decoy, "utf8")).rejects.toThrow();
		} finally {
			await rm(outside, {recursive: true, force: true});
		}
	});

	it("audits a rejected write (secret) to stderr", async () => {
		const lines: string[] = [];
		const orig = process.stderr.write.bind(process.stderr);
		process.stderr.write = (chunk: string | Uint8Array) => {
			lines.push(chunk.toString());
			return true;
		};
		try {
			await code(() =>
				aidbWrite({
					relativePath: "_global/leak.md",
					content: "key = gh" + "p_" + "a".repeat(36),
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			);
		} finally {
			process.stderr.write = orig;
		}
		const audit = lines.find((l) => l.includes("[cairn-mcp audit]"));
		expect(audit).toBeDefined();
		expect(audit).toContain('"outcome":"rejected"');
		expect(audit).toContain('"code":"SECRET_DETECTED"');
	});

	it("refuses to write through a symlinked ancestor that escapes _inbox/", async () => {
		// Attacker plants `_inbox/escape` → /tmp (outside the corpus). A write to
		// `escape/evil.md` must be refused, not followed.
		const inbox = join(root, "_inbox");
		await mkdir(inbox, {recursive: true});
		const outside = await mkdtemp(join(tmpdir(), "cairn-mcp-outside-"));
		try {
			await linkDirectory(outside, join(inbox, "escape"));
			const result = await code(() =>
				aidbWrite({
					relativePath: "escape/evil.md",
					content: "pwned",
					source: "mcp:x",
					aidbRoot: root,
					now: NOW,
				}),
			);
			expect(result === "SYMLINK_IN_PATH" || result === "ESCAPES_INBOX").toBe(true);
		} finally {
			await rm(outside, {recursive: true, force: true});
		}
	});
});

// CAI-294: proposed topic memberships on write.
describe("aidbWrite: topics", () => {
	const REL = "_global/personal/home/apartment.md";

	async function seedTopic(slug: string, title: string, docs: string[] = []): Promise<void> {
		await mkdir(join(root, "_topics"), {recursive: true});
		const docLines = docs.map((docPath) => `  - ${docPath}`);
		const content = ["---", `title: ${title}`, docs.length > 0 ? "docs:" : "docs: []", ...docLines, "tickets: []", "---", ""].join("\n");
		await writeFile(join(root, "_topics", `${slug}.md`), content, "utf8");
	}

	it("stamps validated topics as the inbox_topics control key (deduped)", async () => {
		await seedTopic("home", "Home");
		await seedTopic("wifi", "Wifi");
		const res = await aidbWrite({
			relativePath: REL,
			content: "# Apartment",
			source: "mcp:x",
			topics: ["home", "wifi", "home"],
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_topics: home, wifi");
	});

	it("accepts a readable topic when an unrelated manifest is malformed", async () => {
		await seedTopic("home", "Home");
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		const res = await aidbWrite({
			relativePath: REL,
			content: "# Apartment",
			source: "mcp:x",
			topics: ["home"],
			aidbRoot: root,
			now: NOW,
		});

		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_topics: home");
	});

	it("mints a topic when only a non-canonical sync artifact is present", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", ".!51184!billing-sync.md"), "", "utf8");

		const res = await aidbWrite({
			relativePath: REL,
			content: "# Apartment",
			source: "mcp:x",
			topics: ["home"],
			create: true,
			aidbRoot: root,
			now: NOW,
		});

		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_topics: home");
		expect(await readFile(join(root, "_inbox", "_topics", "home.md"), "utf8")).toContain("title: Home");
	});

	it("accepts a topic assignment through a valid symlinked root", async () => {
		const targetRoot = await mkdtemp(join(tmpdir(), "cairn-symlinked-root-target-"));
		const linkedRoot = `${targetRoot}-link`;
		try {
			await mkdir(join(targetRoot, "_topics"), {recursive: true});
			await writeFile(join(targetRoot, "_topics", "home.md"), "---\ntitle: Home\ndocs: []\ntickets: []\n---\n", "utf8");
			await writeFile(join(targetRoot, "existing.md"), "# Existing\n", "utf8");
			await linkDirectory(targetRoot, linkedRoot);
			await authorizeRoot(linkedRoot);

			const result = await aidbWrite({
				relativePath: REL,
				content: "# Apartment",
				source: "mcp:x",
				topics: ["home"],
				aidbRoot: linkedRoot,
				now: NOW,
			});
			const corpus = await loadCorpus({aidbRoot: linkedRoot, forceFresh: true});

			expect(await readFile(result.absolutePath, "utf8")).toContain("inbox_topics: home");
			expect(corpus.docs.map((document) => document.path)).toContain("existing.md");
			expect(corpus.topics.map((topic) => topic.slug)).toContain("home");
			expect(corpus.coverageFailures).toEqual([]);
		} finally {
			await rm(linkedRoot, {recursive: true, force: true});
			await rm(targetRoot, {recursive: true, force: true});
		}
	});

	it("permits a topic-assigning create when the root has no _topics directory", async () => {
		await rm(join(root, "_topics"), {recursive: true, force: true});

		const coverage = await loadTopics(root);
		const result = await aidbWrite({
			relativePath: REL,
			content: "# Apartment",
			source: "mcp:x",
			topics: ["home"],
			create: true,
			aidbRoot: root,
			now: NOW,
		});

		expect(coverage.coverageFailures).toEqual([]);
		expect(await readFile(result.absolutePath, "utf8")).toContain("inbox_topics: home");
		expect(await readFile(join(root, "_inbox", "_topics", "home.md"), "utf8")).toContain("title: Home");
	});

	it("refuses to mint when the AIDB root is missing", async () => {
		await rm(root, {recursive: true, force: true});

		expect(
			await code(() =>
				aidbWrite({
					relativePath: REL,
					content: "# Apartment",
					source: "mcp:x",
					topics: ["home"],
					create: true,
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("CORPUS_INCOMPLETE");
		await expect(readFile(join(root, "_inbox", REL), "utf8")).rejects.toThrow();
	});

	it(`refuses to mint when the requested topic manifest is symlinked${fileSymlinkSuffix}`, {skip: Boolean(fileSymlinkSkip)}, async () => {
		const outsideRoot = await mkdtemp(join(tmpdir(), "cairn-symlinked-topic-outside-"));
		try {
			await mkdir(join(root, "_topics"), {recursive: true});
			const targetPath = join(outsideRoot, "home.md");
			await writeFile(targetPath, "---\ntitle: Home\n---\n", "utf8");
			await symlink(targetPath, join(root, "_topics", "home.md"));

			expect(
				await code(() =>
					aidbWrite({
						relativePath: REL,
						content: "# Apartment",
						source: "mcp:x",
						topics: ["home"],
						create: true,
						aidbRoot: root,
						now: NOW,
					}),
				),
			).toBe("CORPUS_INCOMPLETE");
			await expect(readFile(join(root, "_inbox", REL), "utf8")).rejects.toThrow();
			await expect(readFile(join(root, "_inbox", "_topics", "home.md"), "utf8")).rejects.toThrow();
		} finally {
			await rm(outsideRoot, {recursive: true, force: true});
		}
	});

	it("accepts a known create topic when another manifest is malformed", async () => {
		await seedTopic("home", "Home");
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		const res = await aidbWrite({
			relativePath: REL,
			content: "# Apartment",
			source: "mcp:x",
			topics: ["home"],
			create: true,
			aidbRoot: root,
			now: NOW,
		});

		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).toContain("inbox_topics: home");
		await expect(readFile(join(root, "_inbox", "_topics", "home.md"), "utf8")).rejects.toThrow();
	});

	it("returns UNKNOWN_TOPIC for an absent topic with an unrelated malformed manifest", async () => {
		await seedTopic("home", "Home");
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		expect(
			await code(() =>
				aidbWrite({
					relativePath: REL,
					content: "# Apartment",
					source: "mcp:x",
					topics: ["missing"],
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("UNKNOWN_TOPIC");
		await expect(readFile(join(root, "_inbox", REL), "utf8")).rejects.toThrow();
	});

	it("refuses assignment when the requested topic manifest is malformed", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		expect(
			await code(() =>
				aidbWrite({
					relativePath: REL,
					content: "# Apartment",
					source: "mcp:x",
					topics: ["in-progress"],
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("CORPUS_INCOMPLETE");
		await expect(readFile(join(root, "_inbox", REL), "utf8")).rejects.toThrow();
	});

	it("mints an absent create topic despite an unrelated malformed manifest", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		const result = await aidbWrite({
			relativePath: REL,
			content: "# Apartment",
			source: "mcp:x",
			topics: ["missing"],
			create: true,
			aidbRoot: root,
			now: NOW,
		});

		expect(await readFile(result.absolutePath, "utf8")).toContain("inbox_topics: missing");
		expect(await readFile(join(root, "_inbox", "_topics", "missing.md"), "utf8")).toContain("title: Missing");
	});

	it("refuses to mint when the requested create topic manifest is malformed", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", "in-progress.md"), "# Work in progress\n", "utf8");

		expect(
			await code(() =>
				aidbWrite({
					relativePath: REL,
					content: "# Apartment",
					source: "mcp:x",
					topics: ["in-progress"],
					create: true,
					aidbRoot: root,
					now: NOW,
				}),
			),
		).toBe("CORPUS_INCOMPLETE");
		await expect(readFile(join(root, "_inbox", REL), "utf8")).rejects.toThrow();
		await expect(readFile(join(root, "_inbox", "_topics", "in-progress.md"), "utf8")).rejects.toThrow();
	});

	it("rejects an unknown slug with UNKNOWN_TOPIC naming the valid slugs", async () => {
		await seedTopic("home", "Home");
		let message = "";
		try {
			await aidbWrite({
				relativePath: REL,
				content: "# Apartment",
				source: "mcp:x",
				topics: ["nope"],
				aidbRoot: root,
				now: NOW,
			});
		} catch (e) {
			expect(e).toBeInstanceOf(WriteError);
			expect((e as WriteError).code).toBe("UNKNOWN_TOPIC");
			message = (e as Error).message;
		}
		expect(message).toContain("nope");
		expect(message).toContain("home");
	});

	it(`refuses assignment when the topic directory is unreadable${POSIX_PERMISSION_SKIP_SUFFIX}`, {skip: POSIX_PERMISSION_SKIP}, async () => {
		const topicsPath = join(root, "_topics");
		await mkdir(topicsPath, {recursive: true});
		await chmod(topicsPath, 0);

		try {
			expect(
				await code(() =>
					aidbWrite({relativePath: REL, content: "# Apartment", source: "mcp:x", topics: ["home"], aidbRoot: root, now: NOW}),
				),
			).toBe("CORPUS_INCOMPLETE");
			await expect(readFile(join(root, "_inbox", REL), "utf8")).rejects.toThrow();
		} finally {
			await chmod(topicsPath, 0o755);
		}
	});

	it(`refuses topic minting when the topic directory is unreadable${POSIX_PERMISSION_SKIP_SUFFIX}`, {skip: POSIX_PERMISSION_SKIP}, async () => {
		const topicsPath = join(root, "_topics");
		await mkdir(topicsPath, {recursive: true});
		await chmod(topicsPath, 0);

		try {
			expect(
				await code(() =>
					aidbWrite({
						relativePath: REL,
						content: "# Apartment",
						source: "mcp:x",
						topics: ["home"],
						create: true,
						aidbRoot: root,
						now: NOW,
					}),
				),
			).toBe("CORPUS_INCOMPLETE");
			await expect(readFile(join(root, "_inbox", REL), "utf8")).rejects.toThrow();
			await expect(readFile(join(root, "_inbox", "_topics", "home.md"), "utf8")).rejects.toThrow();
		} finally {
			await chmod(topicsPath, 0o755);
		}
	});

	it("suggests the nearest slug (CAI-302) for a close typo", async () => {
		await seedTopic("macroeconomics", "Macroeconomics");
		let message = "";
		try {
			await aidbWrite({
				relativePath: REL,
				content: "# Apartment",
				source: "mcp:x",
				topics: ["macro-economics"],
				aidbRoot: root,
				now: NOW,
			});
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).toContain("Did you mean");
		expect(message).toContain("macroeconomics");
	});

	it("rejects non-canonical slugs (uppercase, comma, traversal) even if a matching file existed", async () => {
		await seedTopic("home", "Home");
		for (const bad of ["Home", "a,b", "../escape", "a b"]) {
			expect(
				await code(() =>
					aidbWrite({relativePath: REL, content: "# A", source: "mcp:x", topics: [bad], aidbRoot: root, now: NOW}),
				),
			).toBe("UNKNOWN_TOPIC");
		}
	});

	it("empty topics array is a no-op (no inbox_topics key)", async () => {
		const res = await aidbWrite({
			relativePath: REL,
			content: "# Apartment",
			source: "mcp:x",
			topics: [],
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).not.toContain("inbox_topics");
	});

	it("a body-smuggled inbox_topics key is dropped, not trusted", async () => {
		const smuggled = ["---", "inbox_topics: evil", "---", "# Apartment"].join("\n");
		const res = await aidbWrite({
			relativePath: REL,
			content: smuggled,
			source: "mcp:x",
			aidbRoot: root,
			now: NOW,
		});
		const onDisk = await readFile(res.absolutePath, "utf8");
		expect(onDisk).not.toContain("inbox_topics");
	});

	it("topics whose manifest filename is non-canonical are not assignable", async () => {
		await mkdir(join(root, "_topics"), {recursive: true});
		await writeFile(join(root, "_topics", "Bad Slug.md"), "---\ntitle: Bad\ndocs: []\ntickets: []\n---\n", "utf8");
		expect(
			await code(() =>
				aidbWrite({relativePath: REL, content: "# A", source: "mcp:x", topics: ["Bad Slug"], aidbRoot: root, now: NOW}),
			),
		).toBe("UNKNOWN_TOPIC");
	});
});

// CAI-296: proposed workflow status on write.
describe("aidbWrite: status", () => {
	const REL = "_global/personal/home/apartment.md";

	it("stamps a validated status as inbox_status", async () => {
		const res = await aidbWrite({relativePath: REL, content: "# A", source: "mcp:x", status: "Guide", aidbRoot: root, now: NOW});
		expect(await readFile(res.absolutePath, "utf8")).toContain("inbox_status: Guide");
	});

	it("accepts a multi-word status (Final Review)", async () => {
		const res = await aidbWrite({relativePath: REL, content: "# A", source: "mcp:x", status: "Final Review", aidbRoot: root, now: NOW});
		expect(await readFile(res.absolutePath, "utf8")).toContain("inbox_status: Final Review");
	});

	it("rejects an unknown status with UNKNOWN_STATUS naming the valid set", async () => {
		let message = "";
		try {
			await aidbWrite({relativePath: REL, content: "# A", source: "mcp:x", status: "Nonsense", aidbRoot: root, now: NOW});
		} catch (e) {
			expect((e as WriteError).code).toBe("UNKNOWN_STATUS");
			message = (e as Error).message;
		}
		expect(message).toContain("Nonsense");
		expect(message).toContain("Guide");
	});

	it("absent status stamps no inbox_status key", async () => {
		const res = await aidbWrite({relativePath: REL, content: "# A", source: "mcp:x", aidbRoot: root, now: NOW});
		expect(await readFile(res.absolutePath, "utf8")).not.toContain("inbox_status");
	});

	it("a body-smuggled inbox_status is dropped, not trusted", async () => {
		const smuggled = ["---", "inbox_status: Guide", "---", "# A"].join("\n");
		const res = await aidbWrite({relativePath: REL, content: smuggled, source: "mcp:x", aidbRoot: root, now: NOW});
		expect(await readFile(res.absolutePath, "utf8")).not.toContain("inbox_status");
	});
});

describe("aidbWrite: logbook disposition YAML (CAI-1257)", () => {
	const LOGBOOK_REL = "_global/personal/proj/logbooks/2026-05-23-shift-logbook.md";
	const logbookWith = (evidenceLine: string) =>
		["---", "tier: full", "---", "# Shift", "", "```yaml", "schema_version: 1", "dispositions:", "  - id: d1", "    dedupe_key: proj/thing", `    evidence: ${evidenceLine}`, "parked: []", "```", ""].join("\n");

	it("rejects a logbook whose disposition block the readback parser cannot read", async () => {
		// `E01, E02` is one YAML string, not an array, which is exactly the shape that made
		// ten live logbooks UNAVAILABLE to aidb_disposition_lookup.
		expect(
			await code(() =>
				aidbWrite({relativePath: LOGBOOK_REL, content: logbookWith("E01, E02"), source: "mcp:x", aidbRoot: root, now: NOW}),
			),
		).toBe("CONVENTION_VIOLATION");
	});

	it("stages a logbook whose disposition block parses", async () => {
		const res = await aidbWrite({relativePath: LOGBOOK_REL, content: logbookWith("[E01, E02]"), source: "mcp:x", aidbRoot: root, now: NOW});
		expect(res.bytesWritten).toBeGreaterThan(0);
	});
});

describe("aidbWrite: a header that does not parse as written", () => {
	it("refuses a header whose last line opens a quote it never closes, with nothing staged", async () => {
		const rel = "_global/personal/proj/postmortems/2026-05-23-x-postmortem.md";
		const header = ["severity: high", "root_cause_category: logic", "affected_components: ui", "affects_stack: [sqlite-wal]", "pub: draft", 'symptom: "x\\"'];
		const content = ["---", ...header, "---", "# Postmortem", ""].join("\n");
		expect(await code(() => aidbWrite({relativePath: rel, content, source: "mcp:x", aidbRoot: root, now: NOW}))).toBe("CONVENTION_VIOLATION");
		await expect(readFile(join(root, "_inbox", ...rel.split("/")), "utf8")).rejects.toThrow();
	});
});

describe("direct agent publication", () => {
	it.skipIf(POSIX_PERMISSION_SKIP)("retains the admitted mode after approval is restored mid-request", async () => {
		await savePolicy(false);
		const admitted = await readDirectPublishAdmission(root);
		expect(admitted).toBeDefined();
		await savePolicy(true);
		const input = {relativePath: "nested/direct.md", content: "---\napproved_by: someone\n---\n# Searchable\n", source: "mcp:test", aidbRoot: root};
		const published = await aidbWrite({...input, directPublish: admitted!});
		expect(published.publicationMode).toBe("direct");
		expect(published.stagedRelativePath).toBe(input.relativePath);
		const content = await readFile(join(root, input.relativePath), "utf8");
		expect(content).toContain("trust: untrusted");
		expect(content).not.toContain("approved_by");
		expect(await readDirectPublishAdmission(root)).toBeUndefined();
		expect((await aidbWrite({...input, relativePath: "nested/review.md"})).publicationMode).toBe("review");
	});

	const rights = (assertApprovalOff: PublishPrivacy["assertApprovalOff"]): PublishPrivacy => ({
		assertDirectory: () => Promise.resolve(), assertFile: () => Promise.resolve(), assertApprovalOff,
	});

	it.each(["The policy directory is not private", "The rights check did not finish in time"])(
		"stages the write and says why when the rights check answers %s", async (reason) => {
			await savePolicy(false);
			let said: string | undefined;
			const admitted = await readDirectPublishAdmission(root, rights(() => Promise.reject(new Error(reason))),
				(cause) => { said = cause; });
			expect(admitted).toBeUndefined();
			const staged = await aidbWrite({relativePath: "why.md", content: "# Why\n", source: "mcp:test", aidbRoot: root, approvalReason: said});
			expect(staged.publicationMode).toBe("review");
			expect(staged.topicWarning).toContain(`could not confirm that approval is off: ${reason}`);
		});

	it("stages in time when the rights check never answers until its limit", async () => {
		await savePolicy(false);
		const limit = new AbortController();
		let asked: () => void = () => undefined;
		const checking = new Promise<void>((resolve) => { asked = resolve; });
		const silent = rights(() => new Promise<void>((_resolve, reject) => {
			limit.signal.addEventListener("abort", () => { reject(new Error("The rights check did not finish in time")); });
			asked();
		}));
		let remaining = 30_000;
		let said: string | undefined;
		const admission = readDirectPublishAdmission(root, silent, (cause) => { said = cause; });
		await checking;
		remaining -= RIGHTS_CHECK_MILLISECONDS;
		limit.abort();
		expect(await admission).toBeUndefined();
		const staged = await aidbWrite({relativePath: "slow.md", content: "# Slow\n", source: "mcp:test", aidbRoot: root,
			approvalReason: said, deadline: {remainingMs: () => remaining}});
		expect(staged.publicationMode).toBe("review");
		expect(staged.topicWarning).toContain("did not finish in time");
	});

	it("says no reason when no approval setting is stored", async () => {
		const said: string[] = [];
		expect(await readDirectPublishAdmission(root, rights(() => Promise.resolve()), (cause) => said.push(cause))).toBeUndefined();
		expect(said).toEqual([]);
	});

	it("requires approval for missing, malformed, or foreign policy", async () => {
		expect(await readDirectPublishAdmission(root)).toBeUndefined();
		await writeFile(policyPath(), "{");
		expect(await readDirectPublishAdmission(root)).toBeUndefined();
		await savePolicy(false, join(root, "other"));
		expect(await readDirectPublishAdmission(root)).toBeUndefined();
		await savePolicy(false);
		if (!POSIX_PERMISSION_SKIP) await chmod(policyPath(), 0o666);
		expect(await readDirectPublishAdmission(root)).toBeUndefined();
		if (!fileSymlinkSkip) {
			await savePolicy(false);
			const decoy = join(root, "policy.json");
			await writeFile(decoy, await readFile(policyPath()));
			await rm(policyPath());
			await symlink(decoy, policyPath(), "file");
			expect(await readDirectPublishAdmission(root)).toBeUndefined();
		}
	});

	it.skipIf(POSIX_PERMISSION_SKIP)("refuses reserved paths, final-byte secrets and pending destinations before a live write", async () => {
		await savePolicy(false);
		const admitted = await readDirectPublishAdmission(root);
		expect(admitted).toBeDefined();
		const staged = {relativePath: "existing.md", source: "mcp:test", content: "# Queued\n", aidbRoot: root};
		await aidbWrite(staged);
		await mkdir(join(root, "_inbox", "Queued"));
		await writeFile(join(root, "_inbox", "Queued", "Case.md"), "# Existing");
		for (const [relativePath, content, expected] of [
			["node_modules/hidden.md", "# Reserved\n", "INVALID_PATH"],
			["gh" + "p_" + "a".repeat(36) + ".md", "# Notes\n", "SECRET_DETECTED"],
			[staged.relativePath, "# Live contender\n", "ALREADY_EXISTS"],
			["queued/case.md", "# Case contender\n", "ALREADY_EXISTS"],
		]) {
			const request = {...staged, relativePath, content, allowSecrets: true, directPublish: admitted!};
			expect(await code(() => aidbWrite(request))).toBe(expected);
			await expect(readFile(join(root, relativePath))).rejects.toMatchObject({code: "ENOENT"});
		}
	});
});

it("host review publication preserves exact bytes and refuses secrets before replacement", async () => {
	const path = `_global/example/repo/pr-reviews/${"a".repeat(64)}-pr-review.md`;
	const header = "---\nkind: pr-review\nsource: host:reviews.db\n---\n\n";
	await publishStoredPrReview(root, path, header + "# Original\n");
	const correction = header + "# Résumé correction\n";
	await publishStoredPrReview(root, path, correction);
	await expect(readFile(join(root, path), "utf8")).resolves.toBe(correction);
	const fakeSecret = "ghp\\_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
	await expect(publishStoredPrReview(root, path, header + fakeSecret)).rejects.toMatchObject({code: "SECRET_DETECTED"});
	await expect(readFile(join(root, path), "utf8")).resolves.toBe(correction);
});
