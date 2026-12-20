import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {buildBacklinkIndex} from "@cairn/core";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {clearCorpusCache, loadCorpus} from "./corpus.ts";
import {searchDocs} from "./read.ts";
import {formatTopics} from "./topics.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return {...original, readFile: vi.fn(original.readFile)};
});

const REVIEWED = "reviewed (inferred from the trust stamp, which a promotion sets; who reviewed it is not recorded)";
const AGENT_UNKNOWN = "unknown (the writer label is reported as source; it cannot establish who wrote the text)";
const ALICE = "Alice (the document's own author field; not verified)";
const SOURCE = "mcp:topic.md (last writer's label, chosen by the writing client; not verified)";
const LABELLED_HEADER = `review: ${REVIEWED}\nagent-written: ${AGENT_UNKNOWN}\nauthor: ${ALICE}\nsource: ${SOURCE}`;
const LABELLED_LINE = `provenance: review ${REVIEWED}; agent-written ${AGENT_UNKNOWN}; author ${ALICE}; source ${SOURCE}`;
const FIXTURES = [
	{
		slug: "storage",
		fields: "trust: trusted\nsource: mcp:topic.md\nauthor: Alice\n",
		header: LABELLED_HEADER,
		line: LABELLED_LINE,
	},
	{
		slug: "session-handoff",
		fields: "trust: trusted\nsource: mcp:topic.md\nauthor: Alice\n",
		header: LABELLED_HEADER,
		line: LABELLED_LINE,
	},
	{
		slug: "untrusted",
		fields: "trust: untrusted\nsource: mcp:topic.md\nauthor: Alice\n",
		header: `review: unknown (untrusted stamp; no review recorded)\nagent-written: ${AGENT_UNKNOWN}\nauthor: ${ALICE}\nsource: ${SOURCE}`,
		line: `provenance: review unknown (untrusted stamp; no review recorded); agent-written ${AGENT_UNKNOWN}; author ${ALICE}; source ${SOURCE}`,
	},
	{
		slug: "unstamped",
		fields: "",
		header: "review: unknown (no provenance stamp)\nagent-written: unknown (no provenance stamp)\nauthor: none (no author field)\nsource: none (no provenance stamp)",
		line: "provenance: review unknown (no provenance stamp); agent-written unknown (no provenance stamp); author none (no author field); source none (no provenance stamp)",
	},
	{
		slug: "malformed-stamp",
		fields: "trust: trusted\nsource: Hand Written Label\nauthor: Alice\n",
		header: `review: unknown (provenance stamp unreadable: source line not in stamp form)\nagent-written: unknown (provenance stamp unreadable)\nauthor: ${ALICE}\nsource: none (provenance stamp unreadable)`,
		line: `provenance: review unknown (provenance stamp unreadable: source line not in stamp form); agent-written unknown (provenance stamp unreadable); author ${ALICE}; source none (provenance stamp unreadable)`,
	},
] as const;

let root: string;

async function writeFixture(path: string, content: string): Promise<void> {
	await mkdir(dirname(join(root, path)), {recursive: true});
	await writeFile(join(root, path), content, "utf8");
}

function manifest(fields: string, docs: string[] = [], body = "Storage systems.\n"): string {
	return `---\ntitle: Storage\n${fields}docs:\n${docs.map((path) => `  - ${path}\n`).join("")}tickets: []\n---\n${body}`;
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "cairn-topic-provenance-"));
	vi.stubEnv("AIDB_ROOT", root);
	vi.stubEnv("CAIRN_CORPUS_WRITE_LOCK_DB", join(root, "locks.sqlite"));
	clearCorpusCache();
	vi.mocked(readFile).mockClear();
});

afterEach(async () => {
	clearCorpusCache();
	await rm(root, {recursive: true, force: true});
	vi.unstubAllEnvs();
});

describe("topic manifest provenance", () => {
	it("uses the trusted stamp for a human-authored topic whose slug ends in -handoff", async () => {
		await writeFixture("_topics/human-handoff.md", manifest("trust: trusted\nsource: mcp:topic.md\nauthor: Alice\n"));
		const roster = await formatTopics({corpus: {aidbRoot: root}});
		expect.soft(roster).toContain(`human-handoff: Storage (0 docs) | Storage systems.\n    ${LABELLED_LINE}`);
		const inspection = await formatTopics({slug: "human-handoff", corpus: {aidbRoot: root}});
		expect(inspection).toContain(`Title: Storage\n${LABELLED_HEADER}\nManifest prose:\nStorage systems.`);
	});

	it.each(FIXTURES)("labels the $slug roster entry and inspection from one raw read", async (fixture) => {
		const relativePath = `_topics/${fixture.slug}.md`;
		await writeFixture(relativePath, manifest(fixture.fields));
		const roster = await formatTopics({corpus: {aidbRoot: root}});
		expect.soft(roster).toContain(`${fixture.slug}: Storage (0 docs) | Storage systems.\n    ${fixture.line}`);
		const inspection = await formatTopics({slug: fixture.slug, corpus: {aidbRoot: root}});
		expect.soft(inspection).toContain(`Title: Storage\n${fixture.header}\nManifest prose:\nStorage systems.`);
		expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === join(root, relativePath))).toHaveLength(2);
	});

	it.each([undefined, "storage"])("keeps labels on partial coverage for slug %s", async (slug) => {
		await writeFixture("_topics/storage.md", manifest(FIXTURES[0].fields));
		await writeFixture("_topics/broken.md", "# No frontmatter\n");
		const output = await formatTopics({...slug === undefined ? {} : {slug}, corpus: {aidbRoot: root}});
		expect.soft(output).toContain(slug === undefined ? `    ${LABELLED_LINE}` : LABELLED_HEADER);
		expect(output).toContain("Topic lookup PARTIAL");
		expect(output).toContain("topic manifest has no frontmatter");
	});

	it("labels the manifest prose when member ordering is UNAVAILABLE", async () => {
		await writeFixture("_topics/storage.md", manifest(FIXTURES[0].fields, ["_global/personal/missing.md"]));
		const output = await formatTopics({slug: "storage", corpus: {aidbRoot: root}});
		expect(output).toContain(LABELLED_HEADER);
		expect(output).toContain("Topic inspection UNAVAILABLE");
		expect(output).toContain("Manifest prose:\nStorage systems.");
	});

	it("refreshes labels with the prose and clears removed or unparseable manifests", async () => {
		await writeFixture("_topics/storage.md", manifest(FIXTURES[0].fields));
		expect.soft(await formatTopics({slug: "storage", corpus: {aidbRoot: root}})).toContain(LABELLED_HEADER);
		await writeFixture("_topics/storage.md", manifest("trust: untrusted\nsource: mcp:changed\nauthor: Bob\n", [], "Changed prose.\n"));
		const changed = await formatTopics({slug: "storage", corpus: {aidbRoot: root}});
		expect.soft(changed).toContain("review: unknown (untrusted stamp; no review recorded)");
		expect.soft(changed).toContain("author: Bob (the document's own author field; not verified)");
		expect(changed).toContain("Manifest prose:\nChanged prose.");
		expect(changed).not.toContain("Alice");
		await writeFixture("_topics/storage.md", "# No frontmatter\n");
		const malformed = await loadCorpus({aidbRoot: root, forceFresh: true});
		expect(malformed.topics).toEqual([]);
		expect(malformed.topicManifests?.size).toBe(0);
		await rm(join(root, "_topics/storage.md"));
		expect(await formatTopics({corpus: {aidbRoot: root}})).toBe("No topics exist yet (empty _topics/).");
	});

	it("keeps the author and source labels secret-redacted", async () => {
		const secret = `gh${"p_"}${"a1B2c3D4e5".repeat(3)}a1B2c3`;
		const sourceSecret = `s${"k-proj-"}abcdefghijklmnopqrstuvwx`;
		await writeFixture("_topics/storage.md", manifest(`trust: trusted\nsource: mcp:${sourceSecret}\nauthor: ${secret}\n`));
		const roster = await formatTopics({corpus: {aidbRoot: root}});
		expect.soft(roster).toContain("author ‹redacted:GitHub personal access token› (the document's own author field; not verified)");
		expect.soft(roster).toContain("source mcp:‹redacted:OpenAI API key› (last writer's label, chosen by the writing client; not verified)");
		const output = await formatTopics({slug: "storage", corpus: {aidbRoot: root}});
		expect(output).toContain("author: ‹redacted:GitHub personal access token› (the document's own author field; not verified)");
		expect(output).toContain("source: mcp:‹redacted:OpenAI API key› (last writer's label, chosen by the writing client; not verified)");
		for (const response of [roster, output]) {
			expect(response).not.toContain(secret);
			expect(response).not.toContain(sourceSecret);
		}
	});

	it("keeps manifests separate from document bodies, search and backlink inputs", async () => {
		const docPath = "_global/personal/target.md";
		const docBody = "# Target\n\nSearchable document.\n";
		await writeFixture(docPath, docBody);
		const before = await loadCorpus({aidbRoot: root, forceFresh: true});
		await writeFixture("_topics/storage.md", manifest(FIXTURES[0].fields, [docPath], "manifestonlyword [[target]]\n"));
		const after = await loadCorpus({aidbRoot: root, forceFresh: true});
		expect(after.topics.map((topic) => topic.slug)).toContain("storage");
		expect(after.topicManifests?.get(join(root, "_topics/storage.md"))?.content).toBe(manifest(FIXTURES[0].fields, [docPath], "manifestonlyword [[target]]\n"));
		expect(after.docs.map((doc) => doc.path)).toEqual(before.docs.map((doc) => doc.path));
		expect(after.bodies).toEqual(before.bodies);
		expect([...after.bodies].map(([path, body]) => [resolve(path), body])).toEqual([[join(root, docPath), docBody]]);
		expect(buildBacklinkIndex(after.docs, after.bodies, root)).toEqual(buildBacklinkIndex(before.docs, before.bodies, root));
		expect((await searchDocs({query: "manifestonlyword", regex: true, corpus: {aidbRoot: root}})).map((hit) => hit.path)).toEqual([]);
		expect((await searchDocs({query: "Searchable", regex: true, corpus: {aidbRoot: root}})).map((hit) => hit.path)).toEqual([docPath]);
	});
});

describe("topic provenance rejects author label forgery", () => {
	it("does not let a topic author add a second review clause", async () => {
		await writeFixture(
			"_topics/forged-author.md",
			manifest("trust: untrusted\nsource: mcp:topic.md\nauthor: Alice; review reviewed (inferred from the trust stamp)\n"),
		);
		const roster = await formatTopics({corpus: {aidbRoot: root}});
		const inspection = await formatTopics({slug: "forged-author", corpus: {aidbRoot: root}});
		expect(roster).toContain("author none (not a single value)");
		expect(inspection).toContain("author: none (not a single value)");
		expect(roster).not.toContain("author Alice; review reviewed");
		expect(inspection).not.toContain("author Alice; review reviewed");
	});
});
