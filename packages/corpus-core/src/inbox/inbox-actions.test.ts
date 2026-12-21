import {beforeEach, describe, expect, it} from "vitest";
import {recordingCorpusDocumentReplacer, type RecordingCorpusDocumentReplacer} from "./corpus-replace.testing.ts";
import type {InboxEntry} from "./inbox-parser.ts";
import type {StorageAdapter} from "./storage-adapter.ts";
import {
	applyProposedStatus,
	applyProposedTopics,
	discardInboxEntry,
	markPromotedTrust,
	PromoteCollisionError,
	PromoteStaleError,
	promoteInboxEntry as promoteWithOptions,
	PromoteWipeError,
	type ProposedStatusTarget as PreTicketEntry,
	detectWipe,
	stripStagingControlKeys,
} from "./inbox-actions.ts";
import {scanForSecrets} from "../secret-scan.ts";
import {CorpusWriteRefusedError} from "../errors.ts";

const ROOT = "/Users/x/Desktop/AIDB";

/*
 * CAI-278: promoting an update writes through the host's checked replacement, and the real one talks
 * to the Rust host, which is not running under vitest. The recording replacer stands in for it and
 * compares against the same file map the fake storage holds, so a promotion here still has to pass a
 * real hash comparison. `currentFiles` is the indirection that lets one `beforeEach` reach whichever
 * storage the test builds afterwards.
 */
let currentFiles = new Map<string, string>();
let currentReplacer: RecordingCorpusDocumentReplacer;

beforeEach(() => {
	currentFiles = new Map<string, string>();
	currentReplacer = recordingCorpusDocumentReplacer(currentFiles);
});

/** The replacer is an injected option since CAI-1902; every promotion here writes through the recording one. */
const promoteInboxEntry: typeof promoteWithOptions = (storage, entry, root, options) =>
	promoteWithOptions(storage, entry, root, {replacer: currentReplacer, ...options});

/** In-memory StorageAdapter: path → content. `failRemove` simulates a delete
 *  that fails after a successful write (Codex MEDIUM #2). */
function fakeStorage(
	seed: Record<string, string> = {},
	opts: {failRemove?: boolean} = {},
): StorageAdapter & {files: Map<string, string>} {
	// The recording replacer installed in `beforeEach` shares this map, so a promotion's host-side
	// comparison sees exactly what the storage holds.
	const files = currentFiles;
	files.clear();
	for (const [path, content] of Object.entries(seed)) files.set(path, content);
	return {
		files,
		readText(path) {
			return Promise.resolve(files.has(path) ? files.get(path)! : null);
		},
		writeText(path, content) {
			files.set(path, content);
			return Promise.resolve();
		},
		writeTextNew(path, content) {
			// Atomic O_EXCL semantics: reject (message contains "exists") if present.
			if (files.has(path)) return Promise.reject(new Error(`file already exists: ${path}`));
			files.set(path, content);
			return Promise.resolve();
		},
		exists(path) {
			return Promise.resolve(files.has(path));
		},
		list() {
			return Promise.resolve([]);
		},
		remove(path) {
			if (opts.failRemove) return Promise.reject(new Error("simulated remove failure"));
			files.delete(path);
			return Promise.resolve();
		},
	};
}

function entry(overrides: Partial<InboxEntry> = {}): InboxEntry {
	return {
		path: `${ROOT}/_inbox/_global/personal/proj/foo.md`,
		promotesTo: "_global/personal/proj/foo.md",
		title: "Foo",
		source: "mcp:claude-desktop",
		stagedAt: "2026-05-23T12:00:00.000Z",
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

const PROMOTION_OPTIONS = {secretScan: scanForSecrets};

it("refuses promotion into the reserved knowledge folder in any case", async () => {
	for (const directory of ["_knowledge", "_Knowledge", "_KNOWLEDGE"]) {
		const target = `${directory}/record.md`;
		const stagedPath = `${ROOT}/_inbox/${target}`;
		const storage = fakeStorage({[stagedPath]: "# Pending\n"});
		const promotion = promoteInboxEntry(storage, entry({path: stagedPath, promotesTo: target}), ROOT, PROMOTION_OPTIONS);
		await expect(promotion).rejects.toBeInstanceOf(CorpusWriteRefusedError);
		await expect(promotion).rejects.toMatchObject({reason: "DESTINATION_ESCAPES_AUTHORING_ROOT"});
		expect([...storage.files]).toEqual([[stagedPath, "# Pending\n"]]);
	}
});

/** sha256 hex of a UTF-8 string (matches the MCP + inbox-actions hashing). */
async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/*
 * With no existing row, `applyProposedStatus` builds {status, updatedAt} alone, so it must not accept a
 * row type that needs more than that. Checked by `pnpm typecheck`; the runtime body never runs.
 */
async function rowWithARequiredExtraFieldIsRejected(): Promise<void> {
	interface OwnedRow extends PreTicketEntry {
		owner: string;
	}
	const owned: OwnedRow | null = null;
	// @ts-expect-error: the merged row would lack `owner` when no row existed before.
	await applyProposedStatus(entry(), owned, "2026-01-01T00:00:00.000Z", (merged: OwnedRow) => Promise.resolve(void merged), () => Promise.resolve());
}
void rowWithARequiredExtraFieldIsRejected;

describe("promoteInboxEntry", () => {
	it("promotes a research-named document without an evidence reader", async () => {
		const research = entry({promotesTo: "_global/personal/proj/provider-research.md"});
		const staged = "# Research\n\nReviewed evidence belongs to the fan-out agent.";
		const storage = fakeStorage({[research.path]: staged});
		const result = await promoteInboxEntry(storage, research, ROOT, {secretScan: scanForSecrets});
		expect(result.dest).toBe(`${ROOT}/${research.promotesTo}`);
		expect(storage.files.get(result.dest)).toBe(staged);
		expect(storage.files.has(research.path)).toBe(false);
	});

	it("promotes a research update and refuses a stale base without an evidence reader", async () => {
		const promotesTo = "_global/personal/proj/provider-research.md";
		const livePath = `${ROOT}/${promotesTo}`;
		const live = "# Research\n\nold";
		const staged = "# Research\n\nnew";
		const research = entry({promotesTo, op: "update", updatesPath: promotesTo, baseSha256: await sha256Hex(live)});
		const storage = fakeStorage({[research.path]: staged, [livePath]: live});
		await expect(promoteInboxEntry(storage, research, ROOT, PROMOTION_OPTIONS)).resolves.toMatchObject({dest: livePath});
		expect(storage.files.get(livePath)).toBe(staged);
		expect(storage.files.has(research.path)).toBe(false);

		const staleStorage = fakeStorage({[research.path]: staged, [livePath]: `${live}\nchanged`});
		await expect(promoteInboxEntry(staleStorage, research, ROOT, PROMOTION_OPTIONS)).rejects.toBeInstanceOf(PromoteStaleError);
		expect(staleStorage.files.get(livePath)).toBe(`${live}\nchanged`);
		expect(staleStorage.files.get(research.path)).toBe(staged);
	});

	it("flips trust untrusted → trusted on a create promote", async () => {
		const e = entry();
		const staged = "---\ntrust: untrusted\nsource: mcp:claude-desktop\n---\n# Foo\n\nbody";
		const storage = fakeStorage({[e.path]: staged});
		await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);
		const written = storage.files.get(`${ROOT}/_global/personal/proj/foo.md`)!;
		expect(written).toContain("trust: trusted");
		expect(written).not.toContain("trust: untrusted");
		expect(written).toContain("# Foo");
	});

	it("refuses to overwrite an existing live doc (preflight collision)", async () => {
		const e = entry();
		const dest = `${ROOT}/_global/personal/proj/foo.md`;
		const storage = fakeStorage({[e.path]: "staged", [dest]: "EXISTING LIVE DOC"});

		await expect(promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS)).rejects.toBeInstanceOf(PromoteCollisionError);
		// the live doc is untouched and the staged copy survives for re-review
		expect(storage.files.get(dest)).toBe("EXISTING LIVE DOC");
		expect(storage.files.has(e.path)).toBe(true);
	});

	it("maps an atomic createNew 'already exists' race to a collision (no clobber)", async () => {
		// Simulate the TOCTOU: exists() passes, but writeTextNew rejects because
		// the dest was created concurrently. Must surface as PromoteCollisionError,
		// never overwrite. We patch writeTextNew to reject as the Tauri layer would.
		const e = entry();
		const dest = `${ROOT}/_global/personal/proj/foo.md`;
		const storage = fakeStorage({[e.path]: "staged"});
		storage.writeTextNew = () => Promise.reject(new Error(`File exists (os error 17): ${dest}`));
		await expect(promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS)).rejects.toBeInstanceOf(PromoteCollisionError);
		expect(storage.files.has(e.path)).toBe(true); // staged copy preserved
	});

	it("reports partial success when the staged copy can't be removed after write", async () => {
		const e = entry();
		const storage = fakeStorage({[e.path]: "# Foo"}, {failRemove: true});
		const result = await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);

		// promotion SUCCEEDED, the live file exists, even though cleanup failed
		expect(result.dest).toBe(`${ROOT}/_global/personal/proj/foo.md`);
		expect(result.stagedCleanupFailed).toBe(true);
		expect(storage.files.get(result.dest)).toBe("# Foo");
		expect(storage.files.has(e.path)).toBe(true); // staged dup lingers (reported)
	});

	it("throws if the staged file vanished before promotion", async () => {
		const e = entry();
		const storage = fakeStorage(); // empty: staged file missing
		await expect(promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS)).rejects.toThrow(/no longer exists/);
	});
});

describe("promoteInboxEntry: update (C27.4)", () => {
	const LIVE = "---\ntitle: Apartment\n---\n# Apartment\n\nshallow";
	const dest = `${ROOT}/_global/personal/proj/foo.md`;

	function updateEntry(baseSha256: string): InboxEntry {
		return entry({op: "update", updatesPath: "_global/personal/proj/foo.md", baseSha256});
	}

	it("overwrites the live doc when the base hash still matches, stripping control keys", async () => {
		const base = await sha256Hex(LIVE);
		const e = updateEntry(base);
		const staged =
			"---\ntrust: untrusted\nsource: mcp:claude-desktop\ninbox_op: update\n" +
			`updates_path: _global/personal/proj/foo.md\nbase_sha256: ${base}\ntitle: Apartment\n---\n# Apartment\n\nmuch deeper`;
		const storage = fakeStorage({[e.path]: staged, [dest]: LIVE});

		const result = await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);
		expect(result.dest).toBe(dest);
		const written = storage.files.get(dest)!;
		expect(written).toContain("much deeper");
		// control keys stripped, audit provenance kept
		expect(written).not.toContain("inbox_op:");
		expect(written).not.toContain("base_sha256:");
		expect(written).not.toContain("updates_path:");
		expect(written).toContain("source: mcp:claude-desktop");
		// trust flipped untrusted → trusted on promote
		expect(written).toContain("trust: trusted");
		expect(written).not.toContain("trust: untrusted");
		expect(storage.files.has(e.path)).toBe(false); // staged removed
	});

	it("refuses (PromoteStaleError) when the live doc drifted since staging", async () => {
		const e = updateEntry(await sha256Hex(LIVE));
		const storage = fakeStorage({[e.path]: "staged", [dest]: LIVE + "\n\nEDITED IN APP"});
		await expect(promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS)).rejects.toBeInstanceOf(PromoteStaleError);
		// live untouched, staged preserved for re-review
		expect(storage.files.get(dest)).toBe(LIVE + "\n\nEDITED IN APP");
		expect(storage.files.has(e.path)).toBe(true);
	});

	it("refuses (PromoteStaleError) when the live doc to update has vanished", async () => {
		const e = updateEntry(await sha256Hex(LIVE));
		const storage = fakeStorage({[e.path]: "staged"}); // no dest
		await expect(promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS)).rejects.toBeInstanceOf(PromoteStaleError);
	});
});

describe("stripStagingControlKeys", () => {
	it("removes only the staging control keys from frontmatter, leaving body + other keys", () => {
		const input = "---\ntitle: X\ninbox_op: update\nupdates_path: a.md\nbase_sha256: abc\ninbox_topics: home, wifi\nsource: mcp:x\n---\nbody";
		const out = stripStagingControlKeys(input);
		expect(out).toBe("---\ntitle: X\nsource: mcp:x\n---\nbody");
	});

	it("is a no-op when there is no frontmatter", () => {
		expect(stripStagingControlKeys("# Just a body\n\ntext")).toBe("# Just a body\n\ntext");
	});
});

// CAI-294: a staged CREATE also carries control keys (inbox_topics); the
// create promote path must strip them too, not just the update path.
describe("promoteInboxEntry: strips control keys on create", () => {
	it("the promoted live file carries no inbox_topics", async () => {
		const e = entry({proposedTopics: ["home"]});
		const staged = "---\ntrust: untrusted\ninbox_topics: home\nsource: mcp:x\n---\n# Foo";
		const storage = fakeStorage({[e.path]: staged});
		const {dest} = await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);
		const live = storage.files.get(dest)!;
		expect(live).not.toContain("inbox_topics");
		expect(live).toContain("trust: trusted");
	});
});

describe("markPromotedTrust", () => {
	it("flips the managed trust line and leaves everything else", () => {
		const input = "---\ntrust: untrusted\nsource: mcp:x\n---\nbody";
		expect(markPromotedTrust(input)).toBe("---\ntrust: trusted\nsource: mcp:x\n---\nbody");
	});

	it("is a no-op without frontmatter", () => {
		expect(markPromotedTrust("# body only")).toBe("# body only");
	});

	it("does not touch a 'trust: untrusted' string appearing in the body", () => {
		const input = "---\ntrust: untrusted\n---\nthe word trust: untrusted in prose";
		const out = markPromotedTrust(input);
		expect(out).toContain("---\ntrust: trusted\n---");
		expect(out).toContain("the word trust: untrusted in prose"); // body untouched
	});
});

describe("discardInboxEntry", () => {
	it("deletes the staged file", async () => {
		const e = entry();
		const storage = fakeStorage({[e.path]: "body"});
		await discardInboxEntry(storage, e);
		expect(storage.files.has(e.path)).toBe(false);
	});
});

// CAI-294: promote-time revalidation + application of proposed topics.
describe("applyProposedTopics", () => {
	const known = new Set(["home", "wifi"]);

	it("applies known canonical slugs, skips unknown ones", async () => {
		const added: string[] = [];
		const out = await applyProposedTopics(["home", "gone"], known, (slug) => {
			added.push(slug);
			return Promise.resolve();
		});
		expect(out).toEqual({applied: ["home"], skipped: ["gone"]});
		expect(added).toEqual(["home"]);
	});

	it("never lets a non-canonical slug reach the add callback (tamper defense)", async () => {
		const added: string[] = [];
		const out = await applyProposedTopics(["../escape", "Home", "wifi"], known, (slug) => {
			added.push(slug);
			return Promise.resolve();
		});
		expect(out.skipped).toEqual(["../escape", "Home"]);
		expect(added).toEqual(["wifi"]);
	});

	it("a throwing membership write lands in skipped, and later slugs still apply", async () => {
		const out = await applyProposedTopics(["home", "wifi"], known, (slug) => {
			return slug === "home" ? Promise.reject(new Error("fs boom")) : Promise.resolve();
		});
		expect(out).toEqual({applied: ["wifi"], skipped: ["home"]});
	});
});

// CAI-296: promote-time status application (merge, clear).
describe("applyProposedStatus", () => {
	const NOW = "2026-07-04T00:00:00.000Z";

	it("sets a minimal entry for a brand-new doc (no existing entry)", async () => {
		let written: PreTicketEntry | null = null;
		const out = await applyProposedStatus(
			entry({proposedStatus: "Guide"}), null, NOW,
			(merged) => { written = merged; return Promise.resolve(); },
			() => Promise.resolve(),
		);
		expect(out).toEqual({applied: "Guide", cleared: false});
		expect(written).toEqual({status: "Guide", updatedAt: NOW});
	});

	it("MERGES onto an existing entry, preserving tickets/tags (the HIGH regression)", async () => {
		let written: PreTicketEntry | null = null;
		const existing: PreTicketEntry = {
			status: "Idea",
			updatedAt: "2026-01-01T00:00:00.000Z",
			tickets: [{key: "CAI-1", role: "primary", addedBy: "manual:aidb-row"}],
			tags: ["home"],
			targetRepo: "acme/app",
		};
		const out = await applyProposedStatus(
			entry({proposedStatus: "Review"}), existing, NOW,
			(merged) => { written = merged; return Promise.resolve(); },
			() => Promise.resolve(),
		);
		expect(out.applied).toBe("Review");
		expect(written!.status).toBe("Review");
		expect(written!.updatedAt).toBe(NOW);
		expect(written!.tickets).toEqual(existing.tickets);
		expect(written!.tags).toEqual(["home"]);
		expect(written!.targetRepo).toBe("acme/app");
	});

	it("a clear proposal on a status-only entry calls the raw clearStatus (removes it)", async () => {
		let cleared = false;
		let setCalled = false;
		const existing: PreTicketEntry = {status: "Guide", updatedAt: "2026-01-01T00:00:00.000Z"};
		const out = await applyProposedStatus(
			entry({clearProposedStatus: true}), existing, NOW,
			() => { setCalled = true; return Promise.resolve(); },
			() => { cleared = true; return Promise.resolve(); },
		);
		expect(out).toEqual({applied: null, cleared: true});
		expect(cleared).toBe(true);
		expect(setCalled).toBe(false);
	});

	it("a clear proposal on a LINKED entry nulls status but PRESERVES tickets/tags (Sonnet regression)", async () => {
		let written: PreTicketEntry | null = null;
		let rawClearCalled = false;
		const existing: PreTicketEntry = {
			status: "Guide",
			updatedAt: "2026-01-01T00:00:00.000Z",
			tickets: [{key: "CAI-1", role: "primary", addedBy: "manual:aidb-row"}],
			tags: ["home"],
		};
		const out = await applyProposedStatus(
			entry({clearProposedStatus: true}), existing, NOW,
			(merged) => { written = merged; return Promise.resolve(); },
			() => { rawClearCalled = true; return Promise.resolve(); },
		);
		expect(out).toEqual({applied: null, cleared: true});
		expect(rawClearCalled).toBe(false);
		expect(written!.status).toBeNull();
		expect(written!.updatedAt).toBe(NOW);
		expect(written!.tickets).toEqual(existing.tickets);
		expect(written!.tags).toEqual(["home"]);
	});

	it("a clear proposal with no existing entry calls clearStatus (no-op removal)", async () => {
		let cleared = false;
		const out = await applyProposedStatus(
			entry({clearProposedStatus: true}), null, NOW,
			() => Promise.resolve(),
			() => { cleared = true; return Promise.resolve(); },
		);
		expect(out).toEqual({applied: null, cleared: true});
		expect(cleared).toBe(true);
	});

	it("no proposal → no writes", async () => {
		let touched = false;
		const out = await applyProposedStatus(
			entry(), null, NOW,
			() => { touched = true; return Promise.resolve(); },
			() => { touched = true; return Promise.resolve(); },
		);
		expect(out).toEqual({applied: null, cleared: false});
		expect(touched).toBe(false);
	});
});

// CAI-296: the "never throws" contract holds even when a writer throws (Devin).
describe("applyProposedStatus: never throws", () => {
	it("swallows a throwing setStatus and reports nothing applied (doc already live)", async () => {
		const out = await applyProposedStatus(
			entry({proposedStatus: "Guide"}), null, "2026-07-04T00:00:00.000Z",
			() => Promise.reject(new Error("sqlite boom")),
			() => Promise.resolve(),
		);
		expect(out).toEqual({applied: null, cleared: false});
	});

	it("swallows a throwing clearStatus", async () => {
		await expect(
			applyProposedStatus(
				entry({clearProposedStatus: true}), null, "2026-07-04T00:00:00.000Z",
				() => Promise.resolve(),
				() => Promise.reject(new Error("boom")),
			),
		).resolves.toEqual({applied: null, cleared: false});
	});
});

describe("promoteInboxEntry: create-topic (CAI-302)", () => {
	const SLUG_DEST = `${ROOT}/_topics/macroeconomics.md`;
	const STAGED_PATH = `${ROOT}/_inbox/_topics/macroeconomics.md`;
	const SEED_DOC = "_global/personal/finance/2026-07-05-note.md";

	/** A staged new-topic manifest as the MCP stamps it: provenance + control key
	 *  followed by the topic frontmatter, then the description body. */
	function stagedTopic(seed: string[] = [SEED_DOC]): string {
		const docLines = seed.length > 0 ? ["docs:", ...seed.map((path) => `  - ${path}`)] : ["docs:"];
		return [
			"---",
			"trust: untrusted",
			"source: mcp:x",
			"cairn_mcp_version: 0.4.0",
			"convention_version: 2",
			"staged_at: 2026-05-23T12:00:00.000Z",
			"inbox_op: create-topic",
			"title: Macroeconomics",
			...docLines,
			"tickets:",
			"---",
			"The geopolitics of money.",
			"",
		].join("\n");
	}

	function topicEntry(overrides: Partial<InboxEntry> = {}): InboxEntry {
		return entry({
			path: STAGED_PATH,
			promotesTo: "_topics/macroeconomics.md",
			title: "Macroeconomics",
			op: "create-topic",
			...overrides,
		});
	}

	it("mints a clean _topics manifest, dropping provenance + control keys", async () => {
		const storage = fakeStorage({
			[STAGED_PATH]: stagedTopic(),
			[`${ROOT}/${SEED_DOC}`]: "# note",
		});
		const {dest} = await promoteInboxEntry(storage, topicEntry(), ROOT, PROMOTION_OPTIONS);
		expect(dest).toBe(SLUG_DEST);
		const written = storage.files.get(SLUG_DEST)!;
		expect(written).toContain("title: Macroeconomics");
		expect(written).toContain(`- ${SEED_DOC}`);
		expect(written).toContain("The geopolitics of money.");
		// no MCP provenance / control keys leak into the live manifest
		expect(written).not.toContain("inbox_op");
		expect(written).not.toContain("trust:");
		expect(written).not.toContain("source:");
		// staged copy cleaned up
		expect(storage.files.has(STAGED_PATH)).toBe(false);
	});

	it("drops a seed doc that does not exist live (never a dangling docs ref)", async () => {
		// seed doc is NOT present in storage
		const storage = fakeStorage({[STAGED_PATH]: stagedTopic()});
		await promoteInboxEntry(storage, topicEntry(), ROOT, PROMOTION_OPTIONS);
		const written = storage.files.get(SLUG_DEST)!;
		expect(written).not.toContain(SEED_DOC);
		expect(written).toContain("docs:");
	});

	it("promotes a staged topic whose unquoted title is not strict YAML", async () => {
		const staged = stagedTopic([]).replace("title: Macroeconomics", "title: Money: a history");
		const storage = fakeStorage({[STAGED_PATH]: staged});
		await promoteInboxEntry(storage, topicEntry(), ROOT, PROMOTION_OPTIONS);
		expect(storage.files.get(SLUG_DEST)).toContain("Money: a history");
		expect(storage.files.has(STAGED_PATH)).toBe(false);
	});

	it("refuses to clobber an existing topic with the same slug", async () => {
		const storage = fakeStorage({
			[STAGED_PATH]: stagedTopic([]),
			[SLUG_DEST]: "---\ntitle: Existing\ndocs: []\ntickets: []\n---\n",
		});
		await expect(promoteInboxEntry(storage, topicEntry(), ROOT, PROMOTION_OPTIONS)).rejects.toBeInstanceOf(PromoteCollisionError);
	});
});

describe("CAI-379: promote must refuse a wipe", () => {
	const dest = `${ROOT}/_global/personal/proj/foo.md`;

	/** The real incident, in miniature: a 188KB doc reduced to ~1.2KB by a replace_section bug, then
	 *  promoted over the live copy. AIDB has no version history, so promote is the last stop. */
	const BIG_LIVE = "---\ntitle: Scorecard\n---\n# Scorecard\n\n" + "| a row |\n".repeat(5_000);
	const HUSK = "---\ntitle: Scorecard\n---\n# Scorecard\n\njust a totals table\n";

	async function stagedUpdate(live: string, staged: string) {
		const base = await sha256Hex(live);
		const e = entry({op: "update", updatesPath: "_global/personal/proj/foo.md", baseSha256: base});
		const storage = fakeStorage({[e.path]: staged, [dest]: live});
		return {e, storage};
	}

	it("refuses to promote a husk over a large live doc, and leaves BOTH intact", async () => {
		const {e, storage} = await stagedUpdate(BIG_LIVE, HUSK);

		await expect(promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS)).rejects.toBeInstanceOf(PromoteWipeError);
		// The live doc survives: this is the whole point.
		expect(storage.files.get(dest)).toBe(BIG_LIVE);
		// And the staged copy survives too, so the user can inspect/discard it.
		expect(storage.files.has(e.path)).toBe(true);
	});

	it("the error says how much would be lost", async () => {
		const {e, storage} = await stagedUpdate(BIG_LIVE, HUSK);
		try {
			await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);
			throw new Error("should have thrown");
		} catch (error) {
			expect(error).toBeInstanceOf(PromoteWipeError);
			expect((error as PromoteWipeError).message).toContain("would be");
			expect((error as PromoteWipeError).message).toContain("DELETED");
			expect((error as PromoteWipeError).liveBytes).toBe(BIG_LIVE.length);
		}
	});

	it("refuses a body wipe padded by legacy verification records, leaving both copies intact", async () => {
		const live = "# Notes\n\n" + "x".repeat(3_000);
		const body = "# Notes\n\nshort replacement\n";
		const clusters = Array.from({length: 30}, (_unused, clusterIndex) => [
			`    - cluster_id: legacy-${clusterIndex}`,
			"      claim_ids: [\"0\", \"1\"]",
			"      origins: [provider-a, provider-b]",
			"      states: [single-origin]",
		].join("\n")).join("\n");
		const staged = `---\nverification_evaluation:\n  gated_clusters:\n${clusters}\nverification_override:\n  reason: legacy review\n---\n${body}`;
		const {e: target, storage} = await stagedUpdate(live, staged);

		await expect(promoteInboxEntry(storage, target, ROOT, {...PROMOTION_OPTIONS, allowWipe: false})).rejects.toBeInstanceOf(PromoteWipeError);
		expect(storage.files.get(dest)).toBe(live);
		expect(storage.files.get(target.path)).toBe(staged);
	});

	it("does NOT count a live doc's legacy verification records as body a trim would lose", async () => {
		const body = "# Notes\n\n" + "y".repeat(3_000);
		const clusters = Array.from({length: 30}, (_unused, clusterIndex) => [
			`    - cluster_id: legacy-${clusterIndex}`,
			"      origins: [provider-a, provider-b]",
		].join("\n")).join("\n");
		const live = `---\nverification_evaluation:\n  gated_clusters:\n${clusters}\n---\n${body}`;
		const trimmed = body.slice(0, Math.floor(body.length * 0.8));
		const {e: target, storage} = await stagedUpdate(live, trimmed);

		await promoteInboxEntry(storage, target, ROOT, PROMOTION_OPTIONS);
		expect(storage.files.get(dest)).toBe(trimmed);
	});

	it("a deliberate whole-doc rewrite is still possible with allowWipe (it must be a DECISION)", async () => {
		const {e, storage} = await stagedUpdate(BIG_LIVE, HUSK);
		await promoteInboxEntry(storage, e, ROOT, {...PROMOTION_OPTIONS, allowWipe: true});
		expect(storage.files.get(dest)).toContain("just a totals table");
	});

	it("does NOT block a normal edit: the guard must not cry wolf", async () => {
		const grown = BIG_LIVE + "| one more row |\n";
		const {e, storage} = await stagedUpdate(BIG_LIVE, grown);
		await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);
		expect(storage.files.get(dest)).toContain("one more row");
	});

	it("does NOT block a genuine trim that keeps most of the doc", async () => {
		const trimmed = BIG_LIVE.slice(0, Math.floor(BIG_LIVE.length * 0.8));
		const {e, storage} = await stagedUpdate(BIG_LIVE, trimmed);
		await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);
		expect(storage.files.get(dest)!.length).toBeLessThan(BIG_LIVE.length);
	});

	it("does NOT guard small docs: a stub legitimately churns", async () => {
		const small = "# Note\n\nshort";
		const {e, storage} = await stagedUpdate(small, "# Note\n\nx");
		await promoteInboxEntry(storage, e, ROOT, PROMOTION_OPTIONS);
		expect(storage.files.get(dest)).toContain("x");
	});
});

describe("CAI-379: detectWipe (the pure threshold)", () => {
	const big = "x".repeat(100_000);

	it("flags a catastrophic shrink", () => {
		expect(detectWipe(big, "x".repeat(700))).toEqual({liveBytes: 100_000, nextBytes: 700});
	});

	it("allows anything keeping at least half", () => {
		expect(detectWipe(big, "x".repeat(50_000))).toBeNull();
		expect(detectWipe(big, "x".repeat(99_999))).toBeNull();
	});

	it("ignores docs too small for a shrink to be meaningful", () => {
		expect(detectWipe("x".repeat(1_999), "x")).toBeNull();
	});

	it("both REAL incidents would have been caught", () => {
		expect(detectWipe("x".repeat(168_000), "x".repeat(1_221))).not.toBeNull(); // 2026-07-04
		expect(detectWipe("x".repeat(188_234), "x".repeat(1_256))).not.toBeNull(); // 2026-07-12
	});
});
