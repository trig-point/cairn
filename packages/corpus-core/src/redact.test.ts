import {describe, expect, it} from "vitest";
import {hasPinnedSecret, redactPinnedSecrets, redactSecrets} from "./redact.ts";

describe("redactSecrets", () => {
	it("detects the same JWT-shaped text as the pinned reader", () => {
		const start = "ey" + "J" + "a".repeat(10);
		const middle = "b".repeat(10);
		const end = "c".repeat(10);
		for (const sample of [`${start}.${middle}.${end}`, `prefix-${start}.${middle}.${end}--`,
			`prefix${start}.${middle}.${end}`, `${start}.short.${end}`, `.${middle}.${end}`]) {
			expect(hasPinnedSecret(sample)).toBe(redactPinnedSecrets(sample).count > 0);
		}
	});
	it("scrubs a GitHub token and reports the count", () => {
		const {text, count} = redactSecrets("token = gh" + "p_" + "a".repeat(36));
		expect(text).not.toContain("gh" + "p_");
		expect(text).toContain("‹redacted:");
		expect(count).toBeGreaterThanOrEqual(1);
	});

	it("redacts every occurrence, not just the first", () => {
		const key = "AK" + "IA" + "B".repeat(16);
		const {text} = redactSecrets(`${key}\nand again ${key}`);
		expect(text).not.toContain(key);
		expect(text.match(/‹redacted:/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
	});

	it("labels an s" + "k-ant- key Anthropic, not OpenAI (pattern-order regression)", () => {
		// An Anthropic key also matches the generic OpenAI key shape. Redaction applies
		// patterns sequentially, so the more-specific Anthropic pattern must run
		// FIRST or the marker carries the wrong kind (surfaced in C27.2 smoke).
		const {text} = redactSecrets("ANTHROPIC_API_KEY=s" + "k-ant-api03-" + "a1b2c3d4e5".repeat(3));
		expect(text).toContain("‹redacted:Anthropic API key›");
		expect(text).not.toContain("OpenAI");
	});

	it("leaves clean prose untouched", () => {
		const clean = "# A doc\n\nNothing secret here, just a 40-hex sha 0123456789abcdef0123456789abcdef01234567.";
		const {text, count} = redactSecrets(clean);
		expect(text).toBe(clean);
		expect(count).toBe(0);
	});
	it("counts credential spans as the pinned reader does", () => {
		const assignment = "password = " + "a.".repeat(12) + "a";
		const pem = ["-----BEGIN " + "PRIVATE KEY-----", "password = " + "a".repeat(20),
			"-----END " + "PRIVATE KEY-----"].join("\n");
		const dottedKey = "s" + "k-" + "a.".repeat(12) + "a";
		expect(redactPinnedSecrets(assignment)).toEqual({text: "‹redacted:credential assignment›", count: 1});
		expect(redactPinnedSecrets(pem)).toEqual({text: "‹redacted:PEM private key block›", count: 1});
		expect(redactPinnedSecrets(dottedKey)).toEqual({text: "‹redacted:OpenAI API key›", count: 1});
	});
});
