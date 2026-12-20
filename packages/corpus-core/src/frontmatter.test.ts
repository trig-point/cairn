import {describe, expect, it} from "vitest";
import {WriteError} from "./errors.ts";
import {stampProvenance, type Provenance} from "./frontmatter.ts";

const PROV: Provenance = {
	source: "mcp:claude-desktop",
	serverVersion: "0.1.0",
	conventionVersion: "1",
	stagedAt: "2026-05-23T12:00:00.000Z",
};

describe("stampProvenance", () => {
	it("creates a frontmatter block when the body has none", () => {
		const out = stampProvenance("# Hello\n\nbody", PROV);
		expect(out.startsWith("---\n")).toBe(true);
		expect(out).toContain("trust: untrusted");
		expect(out).toContain("source: mcp:claude-desktop");
		expect(out).toContain("cairn_mcp_version: 0.1.0");
		expect(out).toContain("convention_version: 1");
		expect(out).toContain("staged_at: 2026-05-23T12:00:00.000Z");
		expect(out).toContain("# Hello\n\nbody");
	});

	it("preserves the caller's own non-managed frontmatter keys", () => {
		const input = "---\ntitle: My Doc\nseverity: high\n---\nbody text";
		const out = stampProvenance(input, PROV);
		expect(out).toContain("title: My Doc");
		expect(out).toContain("severity: high");
		expect(out).toContain("trust: untrusted");
		expect(out).toContain("body text");
	});

	it("stamps the C27.4 update markers when prov.update is set, and refuses a forged copy", () => {
		const input = "---\ntitle: Doc\ninbox_op: update\nbase_sha256: forged\n---\nbody";
		const out = stampProvenance(input, {...PROV, update: {updatesPath: "_global/x.md", baseSha256: "abc123"}});
		expect(out).toContain("inbox_op: update");
		expect(out).toContain("updates_path: _global/x.md");
		expect(out).toContain("base_sha256: abc123");
		// the caller's forged base_sha256 is dropped (managed key)
		expect(out).not.toContain("base_sha256: forged");
		expect(out).toContain("title: Doc");
	});

	it("does not stamp update markers when prov.update is absent", () => {
		const out = stampProvenance("# H\n\nbody", PROV);
		expect(out).not.toContain("inbox_op:");
		expect(out).not.toContain("updates_path:");
	});

	it("forces trust:untrusted even if the caller claims otherwise", () => {
		const input = "---\ntrust: trusted\nsource: human\n---\nbody";
		const out = stampProvenance(input, PROV);
		expect(out).toContain("trust: untrusted");
		expect(out).not.toContain("trust: trusted");
		// caller's forged source is replaced by the stamped one
		expect(out).toContain("source: mcp:claude-desktop");
		expect(out).not.toContain("source: human");
	});

	it("preserves CRLF frontmatter fields instead of demoting them to the body", () => {
		// Codex HIGH: a per-splitter mismatch (validator accepts \r\n, stamper only
		// \n) would push the caller's frontmatter into the body, losing required
		// fields. Stamper must recognize CRLF and keep them in the block.
		const input = "---\r\nseverity: high\r\nsymptom: x\r\n---\r\n# RCA\r\nbody";
		const out = stampProvenance(input, PROV);
		const [, block] = out.split("---\n");
		expect(block).toContain("severity: high"); // still IN the frontmatter block
		expect(block).toContain("symptom: x");
		expect(block).toContain("trust: untrusted");
		// the body should not have absorbed the caller's frontmatter keys
		const body = out.slice(out.indexOf("\n---\n") + 5);
		expect(body).not.toContain("severity: high");
		expect(body).toContain("# RCA");
	});

	it("stamps trust:trusted when prov.trust is 'trusted' (CAI-276 direct-to-live)", () => {
		const out = stampProvenance("# H\n\nbody", {...PROV, trust: "trusted"});
		expect(out).toContain("trust: trusted");
		expect(out).not.toContain("trust: untrusted");
	});

	it("defaults trust to untrusted when prov.trust is omitted", () => {
		const out = stampProvenance("# H\n\nbody", PROV);
		expect(out).toContain("trust: untrusted");
		expect(out).not.toContain("trust: trusted");
	});

	it("rejects a malformed source identifier", () => {
		let caught: string | undefined;
		try {
			stampProvenance("body", {...PROV, source: "bad source!"});
		} catch (e) {
			caught = e instanceof WriteError ? e.code : "OTHER";
		}
		expect(caught).toBe("INVALID_FRONTMATTER");
	});
});

// CAI-294: the inbox_topics control key.
describe("stampProvenance: inbox_topics", () => {
	it("emits the comma-separated proposal when inboxTopics is non-empty", () => {
		const out = stampProvenance("# H\n\nbody", {...PROV, inboxTopics: ["home", "wifi"]});
		expect(out).toContain("inbox_topics: home, wifi");
	});

	it("emits nothing for an empty/absent proposal", () => {
		expect(stampProvenance("# H", {...PROV, inboxTopics: []})).not.toContain("inbox_topics");
		expect(stampProvenance("# H", PROV)).not.toContain("inbox_topics");
	});

	it("inbox_topics is a managed key: a caller-supplied copy is replaced", () => {
		const smuggled = ["---", "inbox_topics: evil", "keep: me", "---", "body"].join("\n");
		const out = stampProvenance(smuggled, {...PROV, inboxTopics: ["home"]});
		expect(out).toContain("inbox_topics: home");
		expect(out).not.toContain("evil");
		expect(out).toContain("keep: me");
	});
});

// CAI-296: inbox_status / inbox_status_clear control keys.
describe("stampProvenance: inbox_status", () => {
	it("emits inbox_status for a proposed status", () => {
		expect(stampProvenance("# H", {...PROV, inboxStatus: "Guide"})).toContain("inbox_status: Guide");
	});

	it("emits inbox_status_clear for a clear proposal", () => {
		const out = stampProvenance("# H", {...PROV, inboxStatusClear: true});
		expect(out).toContain("inbox_status_clear: true");
	});

	it("both are managed: caller-supplied copies are replaced", () => {
		const smuggled = ["---", "inbox_status: Review", "keep: me", "---", "body"].join("\n");
		const out = stampProvenance(smuggled, {...PROV, inboxStatus: "Guide"});
		expect(out).toContain("inbox_status: Guide");
		expect(out).not.toContain("inbox_status: Review");
		expect(out).toContain("keep: me");
	});
});
