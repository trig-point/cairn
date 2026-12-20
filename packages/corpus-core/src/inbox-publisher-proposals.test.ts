import {chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import fc from "fast-check";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {authorizeRoot} from "./corpus-write-guard.fixture.ts";
import {ResearchStoreAbsentError, type ResearchEvidenceReader} from "./inbox/index.ts";
import {promoteInbox} from "./inbox-publisher.ts";

const noResearchStore: ResearchEvidenceReader = {
	read: () => Promise.reject(new ResearchStoreAbsentError("/nowhere/research-runs.db")),
};
const PROMOTE_OPTIONS = {researchEvidenceReader: noResearchStore};
const DOC_RELATIVE = "_global/personal/proj/proposal-doc.md";
const STATUSES = ["Idea", "Scoping", "Investigating", "Final Review", "Reference", "Review", "Postmortem", "Guide"] as const;
const SLUG_POOL = ["alpha", "beta", "gamma-two", "delta", "echo9"] as const;

let scratch: string;

beforeEach(async () => {
	scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-inbox-proposals-")));
});

afterEach(async () => {
	await chmod(scratch, 0o755).catch(() => undefined);
	await rm(scratch, {recursive: true, force: true});
});

async function put(root: string, relativePath: string, content: string): Promise<string> {
	const absolute = join(root, ...relativePath.split("/"));
	await mkdir(dirname(absolute), {recursive: true});
	await writeFile(absolute, content, "utf8");
	return absolute;
}

function topicManifest(slug: string): string {
	return `---\ntitle: ${slug} title\ndocs:\n  - "_global/elsewhere.md"\ntickets:\n---\n\nNotes for ${slug}.\n`;
}

async function freshRoot(name: string, liveTopics: readonly string[]): Promise<string> {
	const root = join(scratch, name, "authoring");
	await mkdir(root, {recursive: true});
	await authorizeRoot(root);
	for (const slug of liveTopics) {
		await put(root, `_topics/${slug}.md`, topicManifest(slug));
	}
	return root;
}

const STATUS_KEY_SPELLINGS = ["status", '"status"', "'status'"] as const;

type Proposal = Readonly<{
	topics: readonly string[];
	status: (typeof STATUSES)[number] | null;
	clear: boolean;
	priorStatus: (typeof STATUSES)[number] | null;
	/** How the prior status key is written; YAML reads all three as the same key. */
	priorStatusKey?: (typeof STATUS_KEY_SPELLINGS)[number];
}>;

function stagedDocument(proposal: Proposal): string {
	const lines = ["---", "source: mcp:test", "trust: untrusted"];
	if (proposal.priorStatus !== null) lines.push(`${proposal.priorStatusKey ?? "status"}: ${proposal.priorStatus}`);
	if (proposal.topics.length > 0) lines.push(`inbox_topics: ${proposal.topics.join(", ")}`);
	if (proposal.status !== null) lines.push(`inbox_status: ${proposal.status}`);
	if (proposal.clear) lines.push("inbox_status_clear: true");
	lines.push("---", "# Proposal doc", "", "Body text.", "");
	return lines.join("\n");
}

/** Read from disk without the parsers under test: the frontmatter lines between the first two fences. */
function frontmatterLines(content: string): string[] {
	const lines = content.split("\n");
	expect(lines[0]).toBe("---");
	const close = lines.indexOf("---", 1);
	expect(close).toBeGreaterThan(0);
	return lines.slice(1, close);
}

/** Every spelling of a top-level status key, so a duplicate or a surviving quoted key is caught. */
const STATUS_LINE = /^(?:status|"status"|'status')\s*:\s*(.*)$/u;

function statusOnDisk(content: string): string | null {
	const statusLines = frontmatterLines(content).filter((line) => STATUS_LINE.test(line));
	expect(statusLines.length).toBeLessThanOrEqual(1);
	const value = statusLines[0]?.match(STATUS_LINE)?.[1]?.trim() ?? null;
	return value?.replace(/^(["'])(.*)\1$/u, "$2") ?? null;
}

function manifestDocs(content: string): string[] {
	const lines = frontmatterLines(content);
	const start = lines.indexOf("docs:");
	const end = lines.indexOf("tickets:");
	return lines.slice(start + 1, end).map((line) => line.replace(/^\s*-\s*/u, "").replace(/^"(.*)"$/u, "$1"));
}

/** The desktop rules, written out independently: a live topic is joined once, anything else is skipped, clear beats set. */
function expectedOutcome(proposal: Proposal, live: ReadonlySet<string>) {
	const unique = proposal.topics.filter((slug, index) => proposal.topics.indexOf(slug) === index);
	const status = proposal.clear ? null : proposal.status ?? proposal.priorStatus;
	return {
		applied: unique.filter((slug) => live.has(slug)),
		skipped: unique.filter((slug) => !live.has(slug)),
		frontmatterStatus: status,
		statusApplied: proposal.clear ? null : proposal.status,
		statusCleared: proposal.clear,
	};
}

describe("promoteInbox applies an entry's proposed topics and status", () => {
	it("adds the document to a live proposed topic's manifest and reports it", async () => {
		const root = await freshRoot("live", ["alpha"]);
		const staged = await put(root, `_inbox/${DOC_RELATIVE}`, stagedDocument({topics: ["alpha"], status: null, clear: false, priorStatus: null}));

		const result = await promoteInbox(root, staged, PROMOTE_OPTIONS);

		expect(result.topics).toEqual({applied: ["alpha"], skipped: [], failed: []});
		const manifest = await readFile(join(root, "_topics", "alpha.md"), "utf8");
		expect(manifestDocs(manifest)).toEqual(["_global/elsewhere.md", DOC_RELATIVE]);
		expect(manifest).toContain("Notes for alpha.");
	});

	it(`reports a topic write that fails after the body landed, rather than throwing or dropping it${process.platform === "win32" ? " (Windows does not enforce POSIX chmod permissions)" : ""}`, {skip: process.platform === "win32"}, async () => {
		const root = await freshRoot("failure", ["alpha", "gamma-two"]);
		const staged = await put(root, `_inbox/${DOC_RELATIVE}`, stagedDocument({topics: ["alpha", "gamma-two"], status: "Guide", clear: false, priorStatus: null}));
		const topicsDir = join(root, "_topics");
		const before = await readFile(join(topicsDir, "alpha.md"), "utf8");
		// No temporary file can be created beside the manifests, so every membership rewrite fails.
		await chmod(topicsDir, 0o555);
		try {
			const result = await promoteInbox(root, staged, PROMOTE_OPTIONS);

			expect(result.topics).toEqual({applied: [], skipped: [], failed: ["alpha", "gamma-two"]});
			expect(result.status).toEqual({applied: "Guide", cleared: false});
		} finally {
			await chmod(topicsDir, 0o755);
		}
		expect(statusOnDisk(await readFile(join(root, DOC_RELATIVE), "utf8"))).toBe("Guide");
		expect(await readFile(join(topicsDir, "alpha.md"), "utf8")).toBe(before);
	});

	it("matches a model of the desktop rules for any mix of live and missing topics, status and clear", async () => {
		const slug = fc.constantFrom(...SLUG_POOL);
		const status = fc.option(fc.constantFrom(...STATUSES), {nil: null});
		// A timed-out property body can outlive afterEach, so keep its writes in a separate tree.
		const modelScratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-inbox-proposals-model-")));
		const root = join(modelScratch, "authoring");
		const topicsDirectory = join(root, "_topics");
		const stagedPath = join(root, "_inbox", DOC_RELATIVE);
		const destinationPath = join(root, DOC_RELATIVE);
		await mkdir(root, {recursive: true});
		await authorizeRoot(root);
		await mkdir(topicsDirectory, {recursive: true});
		await mkdir(dirname(stagedPath), {recursive: true});
		await mkdir(dirname(destinationPath), {recursive: true});
		let previousLiveTopics = new Set<(typeof SLUG_POOL)[number]>();
		const propertyCheck = fc.assert(
			fc.asyncProperty(
				fc.uniqueArray(slug, {maxLength: SLUG_POOL.length}),
				fc.array(slug, {maxLength: 6}),
				status,
				fc.boolean(),
				status,
				fc.constantFrom(...STATUS_KEY_SPELLINGS),
				async (liveTopics, topics, proposedStatus, clear, priorStatus, priorStatusKey) => {
					for (const previousSlug of previousLiveTopics) {
						if (!liveTopics.includes(previousSlug)) await rm(join(topicsDirectory, `${previousSlug}.md`), {force: true});
					}
					for (const liveSlug of liveTopics) {
						await writeFile(join(topicsDirectory, `${liveSlug}.md`), topicManifest(liveSlug), "utf8");
					}
					previousLiveTopics = new Set(liveTopics);
					await rm(destinationPath, {force: true});
					const proposal: Proposal = {topics, status: proposedStatus, clear, priorStatus, priorStatusKey};
					await writeFile(stagedPath, stagedDocument(proposal), "utf8");
					const expected = expectedOutcome(proposal, new Set(liveTopics));

					const result = await promoteInbox(root, stagedPath, PROMOTE_OPTIONS);

					expect(result.topics).toEqual({applied: expected.applied, skipped: expected.skipped, failed: []});
					expect(result.status).toEqual({applied: expected.statusApplied, cleared: expected.statusCleared});
					expect(statusOnDisk(await readFile(join(root, DOC_RELATIVE), "utf8"))).toBe(expected.frontmatterStatus);
					for (const live of liveTopics) {
						const docs = manifestDocs(await readFile(join(root, "_topics", `${live}.md`), "utf8"));
						const joined = expected.applied.includes(live);
						expect(docs).toEqual(joined ? ["_global/elsewhere.md", DOC_RELATIVE] : ["_global/elsewhere.md"]);
					}
					expect((await readdir(join(root, "_topics")).catch(() => [])).length).toBe(liveTopics.length);
				},
			),
			{numRuns: 40},
		);
		await propertyCheck.finally(() => rm(modelScratch, {recursive: true, force: true}));
	});
});
