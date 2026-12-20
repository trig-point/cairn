/*
 * CAI-2067 oracles for the parsed-frontmatter view. Every string the YAML parser resolves (each key
 * at any depth, each scalar value) appears whole in some view line, and the view finds every
 * credential kind the scanner finds in the alias-expanded frontmatter. The expected side reads the
 * document with the yaml library's own parse and stringify and never calls frontmatterScanLines.
 */
import {frontmatterScanLines} from "@cairn/core";
import fc from "fast-check";
import {describe, expect, it} from "vitest";
import {parse, stringify} from "yaml";
import {scanForSecrets} from "./secret-scan.ts";

const KEYS = ["api_key", "secret_token", "password", "note", "title"] as const;

// Built at run time so no credential-shaped literal sits in the source.
function anchoredValue(kind: number, seed: string): string {
	if (kind === 0) return `${"gh"}${"p_"}${`${seed}Zq8`.repeat(8).slice(0, 36)}`;
	if (kind === 1) return `${seed}Wt5`.repeat(4).slice(0, 24);
	return `api_key = ${`${seed}Rb2`.repeat(4).slice(0, 24)}`;
}

type Shape = "alias" | "list" | "nested" | "merge" | "empty-map" | "empty-list" | "flow-map" | "flow-list" | "tagged" | "quoted";
type KeyStyle = "plain" | "hex-escaped" | "unicode-escaped" | "single-quoted" | "token";

const SHAPES: readonly Shape[] = ["alias", "list", "nested", "merge", "empty-map", "empty-list", "flow-map", "flow-list", "tagged", "quoted"];

/** The key as written: escapes and quotes change the bytes, never the string the parser resolves. */
function writtenKey(key: string, style: KeyStyle, seed: string): string {
	const hex = (text: string): string => `"\\x${text.charCodeAt(0).toString(16)}${text.slice(1)}"`;
	if (style === "hex-escaped") return hex(key);
	if (style === "unicode-escaped") return `"\\u${key.charCodeAt(0).toString(16).padStart(4, "0")}${key.slice(1)}"`;
	if (style === "single-quoted") return `'${key}'`;
	if (style === "token") return hex(anchoredValue(0, seed));
	return key;
}

const frontmatterArbitrary = fc.record({
	anchors: fc.array(fc.record({kind: fc.integer({min: 0, max: 2}), seed: fc.stringMatching(/^[a-z0-9]{8}$/)}), {minLength: 1, maxLength: 3}),
	uses: fc.array(
		fc.record({
			shape: fc.constantFrom(...SHAPES),
			key: fc.constantFrom(...KEYS),
			keyStyle: fc.constantFrom<KeyStyle>("plain", "hex-escaped", "unicode-escaped", "single-quoted", "token"),
			anchor: fc.nat(),
			seed: fc.stringMatching(/^[a-z0-9]{8}$/),
		}),
		{minLength: 1, maxLength: 4},
	),
}).map(({anchors, uses}) => {
	const lines = anchors.map((anchor, index) => `anchor_${String(index)}: &value${String(index)} "${anchoredValue(anchor.kind, anchor.seed)}"`);
	uses.forEach((use, index) => {
		const alias = `*value${String(use.anchor % anchors.length)}`;
		const key = writtenKey(`${use.key}_${String(index)}`, use.keyStyle, `${use.seed}${String(index)}`);
		if (use.shape === "alias") lines.push(`${key}: ${alias}`);
		if (use.shape === "list") lines.push(`${key}:`, `  - ${alias}`);
		if (use.shape === "nested") lines.push(`${key}:`, `  child: ${alias}`);
		if (use.shape === "merge") lines.push(`shared_${String(index)}: &shared${String(index)}`, `  ${key}: ${alias}`, `target_${String(index)}:`, `  <<: *shared${String(index)}`);
		if (use.shape === "empty-map") lines.push(`${key}: {}`);
		if (use.shape === "empty-list") lines.push(`${key}: []`);
		if (use.shape === "flow-map") lines.push(`${key}: {inner_key: ${alias}, "quoted inner": plain word}`);
		if (use.shape === "flow-list") lines.push(`${key}: [${alias}, plain, {}]`);
		if (use.shape === "tagged") lines.push(`${key}: !!str 12345`);
		if (use.shape === "quoted") lines.push(`${key}: "\\x${use.seed.charCodeAt(0).toString(16)}${use.seed.slice(1)} value"`);
	});
	return lines.join("\n");
});

/** Every key at any depth and every primitive value of the parsed plain value, read without the view. */
function resolvedStrings(value: unknown, into: string[] = []): string[] {
	if (Array.isArray(value)) {
		for (const item of value) resolvedStrings(item, into);
	} else if (value !== null && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			into.push(key);
			resolvedStrings(item, into);
		}
	} else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		into.push(String(value));
	}
	return into;
}

// The view documents one normalization, whitespace runs collapsed to a space; the expected side applies it too.
function collapsedWhitespace(text: string): string {
	return text.replace(/\s+/gu, " ");
}

function kinds(text: string): string[] {
	return [...new Set(scanForSecrets(text).map((match) => match.kind))].sort();
}

describe("the frontmatter view reads what the YAML parser resolves (CAI-2067)", () => {
	it("holds every resolved key and scalar value whole in some view line", () => {
		fc.assert(
			fc.property(frontmatterArbitrary, (frontmatter) => {
				const viewLines = frontmatterScanLines(`---\n${frontmatter}\n---\n`).map((scanLine) => scanLine.text);
				const missing = resolvedStrings(parse(frontmatter) as unknown)
					.map(collapsedWhitespace)
					.filter((resolved) => !viewLines.some((line) => line.includes(resolved)));
				expect(missing).toEqual([]);
			}),
			{numRuns: 200},
		);
	});

	it("finds every credential kind the scanner finds in the alias-expanded frontmatter", () => {
		fc.assert(
			fc.property(frontmatterArbitrary, (frontmatter) => {
				const expanded = stringify(parse(frontmatter) as unknown);
				const viewText = frontmatterScanLines(`---\n${frontmatter}\n---\n`).map((scanLine) => scanLine.text).join("\n");
				const missing = kinds(expanded).filter((kind) => !kinds(viewText).includes(kind));
				expect(missing).toEqual([]);
			}),
			{numRuns: 200},
		);
	});
});
