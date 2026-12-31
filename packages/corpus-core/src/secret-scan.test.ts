import {describe, expect, it} from "vitest";
import {scanForSecrets} from "./secret-scan.ts";

describe("scanForSecrets", () => {
	it("passes clean prose", () => {
		expect(scanForSecrets("# Notes\n\nWe decided to use pnpm because of strict linking.")).toEqual(
			[],
		);
	});

	it("flags a short Harborwall app API key", () => {
		expect(scanForSecrets(["hwapp", "v1", "abc"].join("_")).map((hit) => hit.kind)).toEqual(["Harborwall app API key"]);
		expect(scanForSecrets(["hwapp", "v1", ""].join("_"))).toEqual([]);
	});

	it("flags a GitHub PAT", () => {
		const hits = scanForSecrets("token = gh" + "p_" + "a".repeat(36));
		expect(hits.some((h) => h.kind.includes("GitHub"))).toBe(true);
	});

	it("flags an AWS access key id", () => {
		expect(scanForSecrets("aws id AK" + "IAIOSFODNN7EXAMPLE").length).toBeGreaterThan(0);
	});

	it("flags the newer GitHub, Linear, Google and private key shapes", () => {
		const made = "aB3dE6gH9k".repeat(8);
		const jwt = `${"ey"}J${made}.${"ey"}J${made}.${made}`;
		for (const [kind, text] of [
			["GitHub refresh token", `gh${"r_"}${made}`],
			["GitHub installation token", `gh${"s_"}123456_${jwt}`],
			["Linear API key", `lin${"_api_"}${made.slice(0, 40)}`],
			["Google API key", `AI${"za"}${made.slice(0, 34)}-`],
			["PEM private key block", "-----BEGIN ENCRYPTED PRIVATE " + "KEY-----"],
			["PEM private key block", "-----BEGIN PGP PRIVATE " + "KEY BLOCK-----"],
		] as const) {
			expect(scanForSecrets(`key ${text} end`).map((hit) => hit.kind)).toContain(kind);
		}
	});

	it("flags a PEM private key header", () => {
		const hits = scanForSecrets("-----BEGIN OPENSSH PRIVATE KEY-----\nstuff");
		expect(hits.some((h) => h.kind.includes("PEM"))).toBe(true);
	});

	it("flags a credential assignment", () => {
		const hits = scanForSecrets('api_key = "abcdef0123456789ghij"');
		expect(hits.length).toBeGreaterThan(0);
	});

	it("flags a hyphenated OpenAI project key (s" + "k-proj-…)", () => {
		// Regression: the original OpenAI pattern allowed no hyphen after the prefix, so it missed this key.
		const hits = scanForSecrets("OPENAI_API_KEY=s" + "k-proj-" + "a1b2c3d4e5".repeat(3));
		expect(hits.some((h) => h.kind.includes("OpenAI"))).toBe(true);
	});

	it("flags an Anthropic s" + "k-ant- key", () => {
		const hits = scanForSecrets("ANTHROPIC_API_KEY=s" + "k-ant-api03-" + "a1b2c3d4e5".repeat(3));
		expect(hits.some((h) => h.kind === "Anthropic API key")).toBe(true);
	});

	it("flags an AWS secret access key assignment inside a compound key", () => {
		// Regression: the original \b-before-keyword regex couldn't match inside
		// `aws_secret_access_key` (underscore-delimited, no word boundary).
		const hits = scanForSecrets("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY");
		expect(hits.length).toBeGreaterThan(0);
	});

	it("flags the passphrase line that setup prints, and not the line without one", () => {
		const made = "aB3-E6_H9k".repeat(5).slice(0, 43);
		expect(scanForSecrets(`Sidecar passphrase: ${made}`).map((hit) => hit.kind)).toEqual(["Cairn sidecar passphrase"]);
		expect(scanForSecrets("Sidecar passphrase was set earlier; stored in the config file.")).toEqual([]);
	});

	it("does NOT flag a bare 40-hex git SHA (false-positive guard)", () => {
		// AIDB docs cite commit hashes constantly: these must stay clean.
		expect(scanForSecrets("fixed in 9491f34a1b2c3d4e5f60718293a4b5c6d7e8f90")).toEqual([]);
	});

	it("reports the line number of the first hit", () => {
		const hits = scanForSecrets("line one\nline two\npassword: hunter2hunter2hunter2");
		expect(hits[0]?.line).toBe(3);
	});

	it("does not flag short, low-entropy values that merely look like keywords", () => {
		expect(scanForSecrets("the password is short")).toEqual([]);
	});
});
