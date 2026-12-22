import {chmod, mkdir, mkdtemp, rm, utimes, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {clearCorpusCache} from "./corpus.ts";
import {formatTopics} from "./topics.ts";

let root: string;
const POSIX_PERMISSION_SKIP = process.platform === "win32";
const POSIX_PERMISSION_SKIP_SUFFIX = POSIX_PERMISSION_SKIP
	? " (Windows does not enforce POSIX chmod permissions)"
	: "";

async function writeFixture(relativePath: string, content: string): Promise<void> {
	const absolutePath = join(root, relativePath);
	await mkdir(dirname(absolutePath), {recursive: true});
	await writeFile(absolutePath, content, "utf8");
}

async function writeDocument(relativePath: string, mtimeMs = 1_000): Promise<void> {
	await writeFixture(relativePath, `# ${relativePath}\n\nDocument body.\n`);
	await utimes(join(root, relativePath), mtimeMs / 1_000, mtimeMs / 1_000);
}

async function writeTopic(
	slug: string,
	title: string,
	documents: string[],
	tickets: string[],
	body: string,
): Promise<void> {
	const lines = [
		"---",
		`title: ${title}`,
		"docs:",
		...documents.map((documentPath) => `  - ${documentPath}`),
		"tickets:",
		...tickets.map((ticket) => `  - ${ticket}`),
		"---",
		body,
	];
	await writeFixture(`_topics/${slug}.md`, lines.join("\n"));
}

function options(): {corpus: {aidbRoot: string; forceFresh: true}} {
	return {corpus: {aidbRoot: root, forceFresh: true}};
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-topics-test-"));
	clearCorpusCache();
});

afterEach(async () => {
	clearCorpusCache();
	await rm(root, {recursive: true, force: true});
});

describe("formatTopics", () => {
	it("omits reserved knowledge references from the topic roster and inspection", async () => {
		await writeDocument("docs/public.md");
		await writeTopic("example", "Example", ["docs/public.md", "/_Knowledge/record.md"], [], "Example topic.");
		expect(await formatTopics(options())).toContain("example: Example (1 doc)");
		const inspection = await formatTopics({slug: "example", ...options()});
		expect(inspection).toContain("Member docs (1; newest modified first):\ndocs/public.md");
		expect(inspection).not.toContain("/_Knowledge/record.md");
	});

	it("inspects a real topic with prose, members, tickets, and newest-first members", async () => {
		const olderPath = "_global/personal/cairn/2026-08-10-older.md";
		const newerPath = "_global/personal/cairn/2026-08-12-newer.md";
		await writeDocument(olderPath, 1_000);
		await writeDocument(newerPath, 2_000);
		await writeTopic("storage", "Storage", [olderPath, newerPath], ["CAI-34"], "Storage systems and their operational notes.\n");

		const output = await formatTopics({slug: "storage", ...options()});

		expect(output).toContain("Topic: storage");
		expect(output).toContain("Title: Storage");
		expect(output).toContain("Manifest prose:\nStorage systems and their operational notes.");
		expect(output).toContain(`Tickets (1):\nCAI-34`);
		expect(output.indexOf(newerPath)).toBeLessThan(output.indexOf(olderPath));
	});

	it("adds one-line descriptions in roster mode without inventing an empty description", async () => {
		await writeTopic("empty", "Empty", [], [], "\n\n");
		await writeTopic("storage", "Storage", [], [], "Storage systems and their operational notes.\n\nMore detail.\n");

		const output = await formatTopics(options());

		expect(output).toContain("storage: Storage (0 docs) | Storage systems and their operational notes.");
		expect(output).toContain("empty: Empty (0 docs)");
		expect(output).not.toContain("empty: Empty (0 docs) |");
	});

	it("returns a nearest-match hint for an unknown or non-canonical slug", async () => {
		await writeTopic("storage", "Storage", [], [], "Storage systems.\n");

		const output = await formatTopics({slug: "Storage", ...options()});

		expect(output).toBe('No topic found for "Storage". Did you mean: storage?');
	});

	it("ignores a non-canonical empty manifest across roster and slug modes", async () => {
		await writeTopic("storage", "Storage", [], [], "Storage systems.\n");
		await writeFixture("_topics/.!51184!billing-sync.md", "");

		const roster = await formatTopics(options());
		const inspection = await formatTopics({slug: "storage", ...options()});
		const nearest = await formatTopics({slug: "Storage", ...options()});

		expect(roster).toContain("storage: Storage");
		expect(roster).not.toContain("UNAVAILABLE");
		expect(inspection).toContain("Topic: storage");
		expect(nearest).toBe('No topic found for "Storage". Did you mean: storage?');
	});

	it("reports partial coverage while retaining parsed topics", async () => {
		await writeTopic("storage", "Storage", [], [], "Storage systems.\n");
		await writeFixture("_topics/broken-topic.md", "# No frontmatter\n");

		const output = await formatTopics(options());

		expect(output).toContain("Topic lookup PARTIAL");
		expect(output).toContain("roster may be incomplete");
		expect(output).toContain("storage: Storage");
		expect(output).toContain("broken-topic.md");
		expect(output).toContain("topic manifest has no frontmatter");
	});

	it("reports total unavailability when the corpus cannot load", async () => {
		const invalidRoot = join(root, "not-a-directory");
		await writeFile(invalidRoot, "not a directory", "utf8");

		const output = await formatTopics({corpus: {aidbRoot: invalidRoot, forceFresh: true}});

		expect(output).toContain("Topic lookup UNAVAILABLE: corpus could not be loaded");
		expect(output).toContain("[UNAVAILABLE readdir] .:");
		expect(output).not.toContain(invalidRoot);
	});


	it(`reports partial coverage when topic discovery cannot read the manifest directory${POSIX_PERMISSION_SKIP_SUFFIX}`, {skip: POSIX_PERMISSION_SKIP}, async () => {
		const topicsPath = join(root, "_topics");
		await mkdir(topicsPath, {recursive: true});
		await chmod(topicsPath, 0);

		try {
			const output = await formatTopics({slug: "storage", ...options()});

			expect(output).toContain("Topic lookup PARTIAL");
			expect(output).toContain("Corpus coverage incomplete:");
			expect(output).toContain('No topic found for "storage".');
		} finally {
			await chmod(topicsPath, 0o755);
		}
	});

	it("does not return a stale topic after the manifest changes", async () => {
		await writeTopic("storage", "Old title", [], [], "Old prose.\n");
		await formatTopics({slug: "storage", ...options()});

		await writeTopic("storage", "New title", [], [], "New prose.\n");

		const output = await formatTopics({slug: "storage", corpus: {aidbRoot: root}});

		expect(output).toContain("Title: New title");
		expect(output).toContain("New prose.");
		expect(output).not.toContain("Old title");
		expect(output).not.toContain("Old prose.");
	});

	it("distinguishes a real zero-member topic from a nonexistent topic", async () => {
		await writeTopic("empty", "Empty", [], [], "No members yet.\n");

		const existingOutput = await formatTopics({slug: "empty", ...options()});
		const missingOutput = await formatTopics({slug: "does-not-exist", ...options()});

		expect(existingOutput).toContain("Member docs (0; topic exists with zero members):");
		expect(missingOutput).toContain('No topic found for "does-not-exist".');
		expect(missingOutput).not.toContain("Member docs");
	});

	it("reports unavailable when a member modification time is unknown", async () => {
		const missingDocumentPath = "_global/personal/cairn/missing-member.md";
		const knownDocumentPaths: string[] = [];
		for (let documentIndex = 0; documentIndex < 50; documentIndex += 1) {
			const documentPath = `_global/personal/cairn/boundary-${String(documentIndex + 1).padStart(2, "0")}.md`;
			knownDocumentPaths.push(documentPath);
			await writeDocument(documentPath, 1_000 + documentIndex);
		}
		await writeTopic("partial", "Partial", [missingDocumentPath, ...knownDocumentPaths], [], "A partial topic.\n");

		const output = await formatTopics({slug: "partial", ...options()});

		expect(output).toContain("Topic inspection UNAVAILABLE");
		expect(output).toContain("modification times are incomplete");
		expect(output).toContain(missingDocumentPath);
		expect(output).toContain(knownDocumentPaths[knownDocumentPaths.length - 1]);
		expect(output).not.toContain("newest modified first");
		expect(output).not.toContain("capped at");
	});

	it.each([
		{memberCount: 49, expectedHeader: "Member docs (49; newest modified first):"},
		{memberCount: 50, expectedHeader: "Member docs (50; newest modified first):"},
		{memberCount: 51, expectedHeader: "Member docs (50 of 51; capped at 50, 1 omitted; newest modified first):"},
	])("reports the exact member-cap boundary for $memberCount members", async ({memberCount, expectedHeader}) => {
		const documentPaths: string[] = [];
		for (let documentIndex = 0; documentIndex < memberCount; documentIndex += 1) {
			const documentPath = `_global/personal/cairn/boundary-${String(documentIndex + 1).padStart(2, "0")}.md`;
			documentPaths.push(documentPath);
			await writeDocument(documentPath, 1_000);
		}
		const topicSlug = `boundary-${memberCount}`;
		await writeTopic(topicSlug, "Boundary", documentPaths, [], "A boundary topic.\n");

		const output = await formatTopics({slug: topicSlug, ...options()});

		expect(output).toContain(expectedHeader);
	});
});
