import {createHash} from "node:crypto";
import {beforeEach, describe, expect, it} from "vitest";
import {scanForSecrets} from "../secret-scan.ts";
import {recordingCorpusDocumentReplacer, type RecordingCorpusDocumentReplacer} from "./corpus-replace.testing.ts";
import {promoteInboxEntry, type PromoteInboxOptions} from "./inbox-actions.ts";
import type {InboxEntry} from "./inbox-parser.ts";
import {
	PromoteSecretDetectedError,
	PromoteSecretScanFailedError,
	type PromotionSecretScanner,
} from "./promotion-secret-scan.ts";
import type {ResearchEvidenceReader} from "./research-promotion-gate.ts";
import type {StorageAdapter} from "./storage-adapter.ts";

const ROOT = "/scratch/AIDB";
const DOC = "_global/personal/proj/plan.md";
const TOPIC = "_topics/macroeconomics.md";

// Built at run time so no credential-shaped literal sits in the source.
const githubToken = (fill: string): string => `${"gh"}${"p_"}${fill.repeat(36).slice(0, 36)}`;
const assignmentValue = (fill: string): string => fill.repeat(24).slice(0, 24);
const TOKEN = githubToken("Qz7");
const ASSIGNED = assignmentValue("Kw9");

let files: Map<string, string>;
let replacer: RecordingCorpusDocumentReplacer;

beforeEach(() => {
	files = new Map<string, string>();
	replacer = recordingCorpusDocumentReplacer(files);
});

function storage(seed: Record<string, string>): StorageAdapter {
	for (const [path, content] of Object.entries(seed)) files.set(path, content);
	return {
		readText: (path) => Promise.resolve(files.get(path) ?? null),
		writeText: (path, content) => {
			files.set(path, content);
			return Promise.resolve();
		},
		writeTextNew: (path, content) => {
			if (files.has(path)) return Promise.reject(new Error(`file already exists: ${path}`));
			files.set(path, content);
			return Promise.resolve();
		},
		exists: (path) => Promise.resolve(files.has(path)),
		list: () => Promise.resolve([]),
		remove: (path) => {
			files.delete(path);
			return Promise.resolve();
		},
	};
}

const unattached: ResearchEvidenceReader = {read: (documentId) => Promise.resolve({
	documentId,
	attachment: null,
	fanoutRun: null,
	fanoutClaims: [],
	ledgerRun: null,
	ledgerResultPresent: false,
	clusters: [],
	untupled: [],
	verificationRun: null,
	verificationOutcomes: [],
})};

function options(secretScan: PromotionSecretScanner = scanForSecrets, extra: Partial<PromoteInboxOptions> = {}): PromoteInboxOptions {
	return {secretScan, researchEvidenceReader: unattached, replacer, ...extra};
}

function entry(overrides: Partial<InboxEntry> = {}): InboxEntry {
	const promotesTo = overrides.promotesTo ?? DOC;
	return {
		path: `${ROOT}/_inbox/${promotesTo}`,
		promotesTo,
		title: "Plan",
		source: "mcp:test",
		stagedAt: "2026-09-29T00:00:00.000Z",
		op: "create",
		updatesPath: null,
		baseSha256: null,
		proposedTopics: [],
		proposedStatus: null,
		clearProposedStatus: false,
		mtimeMs: 0,
		...overrides,
	};
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function stagedTopic(body: string): string {
	return `---\ntrust: untrusted\nsource: mcp:x\ninbox_op: create-topic\ntitle: Macroeconomics\ndocs:\ntickets:\n---\n${body}`;
}

async function refusal(promotion: Promise<unknown>): Promise<unknown> {
	return promotion.then(() => null, (caught: unknown) => caught);
}

/** Every file the promotion could have touched, so a refusal can be shown to have written nothing. */
function snapshot(): Map<string, string> {
	return new Map(files);
}

describe("an entry whose content fails the rescan stays staged with the finding named", () => {
	it("refuses a create whose body carries a token, naming the kind and line, and writes nothing", async () => {
		const staged = `---\ntrust: untrusted\n---\n# Plan\n\nuse ${TOKEN} here\n`;
		const target = entry();
		const before = snapshot();
		const error = await refusal(promoteInboxEntry(storage({[target.path]: staged}), target, ROOT, options()));

		expect(error).toBeInstanceOf(PromoteSecretDetectedError);
		const detected = error as PromoteSecretDetectedError;
		expect(detected.findings).toEqual([{kind: "GitHub personal access token", where: "text", line: 6, column: null}]);
		expect(detected.topicProposal).toBe(false);
		expect(detected.message).toContain("GitHub personal access token at line 6");
		expect(detected.message).not.toContain(TOKEN);
		expect(files.get(target.path)).toBe(staged);
		expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
		expect(new Set(files.keys())).toEqual(new Set([...before.keys(), target.path]));
	});

	it("refuses an update whose edit carries a token and leaves the live document untouched", async () => {
		const live = "# Plan\n\nfirst\n";
		const staged = `---\ninbox_op: update\nupdates_path: ${DOC}\nbase_sha256: ${sha256(live)}\n---\n# Plan\n\nkey ${TOKEN}\n`;
		const target = entry({op: "update", updatesPath: DOC, baseSha256: sha256(live)});
		const error = await refusal(promoteInboxEntry(
			storage({[target.path]: staged, [`${ROOT}/${DOC}`]: live}),
			target,
			ROOT,
			options(),
		));

		expect(error).toBeInstanceOf(PromoteSecretDetectedError);
		expect((error as PromoteSecretDetectedError).findings.map((finding) => finding.where)).toEqual(["text"]);
		expect(files.get(`${ROOT}/${DOC}`)).toBe(live);
		expect(files.get(target.path)).toBe(staged);
		expect(replacer.events).toEqual([]);
	});

	it("refuses a topic proposal with a finding, and the refusal says a topic proposal cannot carry one", async () => {
		const staged = stagedTopic(`About markets ${TOKEN}\n`);
		const target = entry({promotesTo: TOPIC, op: "create-topic", title: "Macroeconomics"});
		const error = await refusal(promoteInboxEntry(storage({[target.path]: staged}), target, ROOT, options()));

		expect(error).toBeInstanceOf(PromoteSecretDetectedError);
		expect((error as PromoteSecretDetectedError).topicProposal).toBe(true);
		expect((error as Error).message).toContain("Topic proposals cannot be promoted with token-like content.");
		expect(files.has(`${ROOT}/${TOPIC}`)).toBe(false);
		expect(files.get(target.path)).toBe(staged);
	});

	it("refuses a token carried only by the destination path, naming the path and not the token", async () => {
		const promotesTo = `_global/personal/proj/${TOKEN}.md`;
		const target = entry({promotesTo});
		const error = await refusal(promoteInboxEntry(storage({[target.path]: "# Clean\n"}), target, ROOT, options()));

		expect(error).toBeInstanceOf(PromoteSecretDetectedError);
		expect((error as PromoteSecretDetectedError).findings).toEqual([
			{kind: "GitHub personal access token", where: "path", line: null, column: null},
		]);
		expect((error as Error).message).toContain("in the destination path");
		expect((error as Error).message).not.toContain(TOKEN);
		expect(files.has(`${ROOT}/${promotesTo}`)).toBe(false);
	});

	it("refuses a frontmatter value folded across lines, which only the frontmatter view reads whole", async () => {
		const staged = `---\ntitle: Plan\nnote: my token =\n  ${ASSIGNED}\n---\n# Plan\n`;
		// The control: a line-by-line scan of these bytes finds nothing, so the frontmatter view is what refuses.
		expect(scanForSecrets(staged)).toEqual([]);
		const target = entry();
		const error = await refusal(promoteInboxEntry(storage({[target.path]: staged}), target, ROOT, options()));

		expect(error).toBeInstanceOf(PromoteSecretDetectedError);
		expect((error as PromoteSecretDetectedError).findings).toEqual([
			{kind: "credential assignment", where: "frontmatter", line: 3, column: 1},
		]);
		expect((error as Error).message).not.toContain(ASSIGNED);
		expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
	});

	it("refuses when the status stamp re-renders a folded value onto one written line", async () => {
		const staged = `---\ntitle: Plan\nnote: my token =\n  ${ASSIGNED}\ninbox_status: Idea\n---\n# Plan\n`;
		const target = entry({proposedStatus: "Idea"});
		const scanned: string[] = [];
		const recording: PromotionSecretScanner = (text) => {
			scanned.push(text);
			return scanForSecrets(text);
		};
		const error = await refusal(promoteInboxEntry(
			storage({[target.path]: staged}),
			target,
			ROOT,
			options(recording, {proposedStatusInFrontmatter: true}),
		));

		expect(error).toBeInstanceOf(PromoteSecretDetectedError);
		// The rendered candidate joined the fold, so the raw view of the bytes it would write matches too.
		expect(scanned[0]).toContain(`note: my token = ${ASSIGNED}`);
		expect((error as PromoteSecretDetectedError).findings.map((finding) => finding.where)).toContain("text");
		expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
	});

	it("names a token-bearing top-level key or nested parent key by position only", async () => {
		// The parent key of a nested entry has a line of its own, so the finding names the key's line.
		for (const [staged, frontmatterLine] of [
			[`---\ntitle: Plan\n${TOKEN}: yes\n---\n# Plan\n`, 3],
			[`---\ntitle: Plan\n${TOKEN}:\n  child: value\n---\n# Plan\n`, 3],
		] as const) {
			const target = entry();
			files.clear();
			const error = await refusal(promoteInboxEntry(storage({[target.path]: staged}), target, ROOT, options()));

			expect(error).toBeInstanceOf(PromoteSecretDetectedError);
			const detected = error as PromoteSecretDetectedError;
			expect(detected.findings.map((finding) => [finding.where, finding.line])).toEqual([["text", 3], ["frontmatter", frontmatterLine]]);
			expect(JSON.stringify(detected.findings)).not.toContain(TOKEN);
			expect(detected.message).not.toContain(TOKEN);
			expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
		}
	});
});

describe("a scanner failure at promotion leaves the entry staged", () => {
	const failures: Array<[string, PromotionSecretScanner | undefined]> = [
		["a scanner that throws", () => {
			throw new Error("scanner exploded");
		}],
		["a scanner that answers something other than a list", () => "clean" as unknown as []],
		["a match with no kind", () => [{kind: "", line: 1}]],
		["a match on a line the text does not have", () => [{kind: "made up", line: 9_999}]],
		["no scanner at all", undefined],
	];

	for (const [name, scanner] of failures) {
		it(`refuses secret-scan-failed for ${name}, with nothing written`, async () => {
			const staged = "---\ntrust: untrusted\n---\n# Plan\n";
			const target = entry();
			const error = await refusal(promoteInboxEntry(
				storage({[target.path]: staged}),
				target,
				ROOT,
				{...options(), secretScan: scanner} as PromoteInboxOptions,
			));

			expect(error).toBeInstanceOf(PromoteSecretScanFailedError);
			expect((error as Error).message).toBe("not promoted: the secret scan could not run; the entry is still staged");
			expect((error as Error).cause).toBeDefined();
			expect(files.get(target.path)).toBe(staged);
			expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
		});
	}

	it("refuses an update and a topic proposal the same way when the scanner throws", async () => {
		const throwing: PromotionSecretScanner = () => {
			throw new Error("scanner exploded");
		};
		const live = "# Plan\n\nfirst\n";
		const update = entry({op: "update", updatesPath: DOC, baseSha256: sha256(live)});
		const updateStaged = `---\ninbox_op: update\nupdates_path: ${DOC}\nbase_sha256: ${sha256(live)}\n---\n# Plan\n\nsecond\n`;
		await expect(promoteInboxEntry(
			storage({[update.path]: updateStaged, [`${ROOT}/${DOC}`]: live}),
			update,
			ROOT,
			options(throwing),
		)).rejects.toBeInstanceOf(PromoteSecretScanFailedError);
		expect(files.get(`${ROOT}/${DOC}`)).toBe(live);
		expect(replacer.events).toEqual([]);

		const topic = entry({promotesTo: TOPIC, op: "create-topic"});
		await expect(promoteInboxEntry(storage({[topic.path]: stagedTopic("About markets\n")}), topic, ROOT, options(throwing)))
			.rejects.toBeInstanceOf(PromoteSecretScanFailedError);
		expect(files.has(`${ROOT}/${TOPIC}`)).toBe(false);
	});
});

describe("a frontmatter alias is read as the value it resolves to (CAI-2067)", () => {
	const aliased = assignmentValue("Pd3");
	const cases: ReadonlyArray<Readonly<{name: string; frontmatter: string; line: number}>> = [
		{name: "an alias under a secret-looking key", frontmatter: `value: &credential ${aliased}\napi_key: *credential`, line: 4},
		{name: "an alias inside a sequence under a secret-looking key", frontmatter: `value: &credential ${aliased}\napi_key:\n  - *credential`, line: 5},
		// One hit per pattern: the first alias site in the walk is named; the merge site is proven in @cairn/core's test.
		{name: "a merge key that pulls in an aliased assignment", frontmatter: `value: &credential ${aliased}\nshared: &shared\n  api_key: *credential\ntarget:\n  <<: *shared`, line: 5},
	];

	for (const {name, frontmatter, line} of cases) {
		it(`refuses ${name}, naming the alias site, with nothing written`, async () => {
			const staged = `---\ntitle: Plan\n${frontmatter}\n---\n# Plan\n`;
			// The control: no single line of these bytes matches, so only the resolved alias can refuse.
			expect(scanForSecrets(staged)).toEqual([]);
			const target = entry();
			const error = await refusal(promoteInboxEntry(storage({[target.path]: staged}), target, ROOT, options()));

			expect(error).toBeInstanceOf(PromoteSecretDetectedError);
			const findings = (error as PromoteSecretDetectedError).findings;
			expect(findings.every((finding) => finding.kind === "credential assignment" && finding.where === "frontmatter")).toBe(true);
			expect(findings.map((finding) => finding.line)).toContain(line);
			expect(JSON.stringify(findings) + (error as Error).message).not.toContain(aliased);
			expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
			expect(files.get(target.path)).toBe(staged);
		});
	}

	it("refuses an alias to its own enclosing collection as a scan that could not run", async () => {
		const staged = "---\ntitle: Plan\nloop: &loop\n  - *loop\n---\n# Plan\n";
		const target = entry();
		const error = await refusal(promoteInboxEntry(storage({[target.path]: staged}), target, ROOT, options()));

		expect(error).toBeInstanceOf(PromoteSecretScanFailedError);
		expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
		expect(files.get(target.path)).toBe(staged);
	});
});

describe("a frontmatter key is read as the string it resolves to, whatever its value (CAI-2067)", () => {
	// The key's first character written as a YAML hex escape, so the raw bytes never spell the token.
	const escapedKey = `"\\x${TOKEN.charCodeAt(0).toString(16)}${TOKEN.slice(1)}"`;

	for (const emptyValue of ["{}", "[]"]) {
		it(`refuses an escaped token-shaped key whose value is ${emptyValue}, naming the key's line`, async () => {
			const staged = `---\ntitle: Plan\n${escapedKey}: ${emptyValue}\n---\n# Plan\n`;
			// The control: no single line of these bytes matches, so only the resolved key can refuse.
			expect(scanForSecrets(staged)).toEqual([]);
			const target = entry();
			const error = await refusal(promoteInboxEntry(storage({[target.path]: staged}), target, ROOT, options()));

			expect(error).toBeInstanceOf(PromoteSecretDetectedError);
			expect((error as PromoteSecretDetectedError).findings).toEqual([
				{kind: "GitHub personal access token", where: "frontmatter", line: 3, column: 1},
			]);
			expect((error as Error).message).not.toContain(TOKEN);
			expect(files.has(`${ROOT}/${DOC}`)).toBe(false);
			expect(files.get(target.path)).toBe(staged);
		});
	}
});

describe("a clean entry promotes", () => {
	it("writes exactly the bytes it scanned, for a create, an update and a topic proposal", async () => {
		const scanned: string[] = [];
		const recording: PromotionSecretScanner = (text) => {
			scanned.push(text);
			return scanForSecrets(text);
		};

		const create = entry();
		await promoteInboxEntry(storage({[create.path]: "---\ntrust: untrusted\n---\n# Plan\n"}), create, ROOT, options(recording));
		expect(files.get(`${ROOT}/${DOC}`)).toBe("---\ntrust: trusted\n---\n# Plan\n");
		expect(scanned).toEqual(["---\ntrust: trusted\n---\n# Plan\n", "trust: trusted", DOC]);

		scanned.length = 0;
		const live = files.get(`${ROOT}/${DOC}`) ?? "";
		const update = entry({op: "update", updatesPath: DOC, baseSha256: sha256(live)});
		const updateStaged = `---\ninbox_op: update\nupdates_path: ${DOC}\nbase_sha256: ${sha256(live)}\ntrust: untrusted\n---\n# Plan, again\n`;
		await promoteInboxEntry(storage({[update.path]: updateStaged}), update, ROOT, options(recording));
		expect(files.get(`${ROOT}/${DOC}`)).toBe("---\ntrust: trusted\n---\n# Plan, again\n");
		expect(scanned[0]).toBe(files.get(`${ROOT}/${DOC}`));

		scanned.length = 0;
		const topic = entry({promotesTo: TOPIC, op: "create-topic"});
		await promoteInboxEntry(storage({[topic.path]: stagedTopic("About markets\n")}), topic, ROOT, options(recording));
		expect(scanned[0]).toBe(files.get(`${ROOT}/${TOPIC}`));
		expect(scanned.at(-1)).toBe(TOPIC);
	});
});
