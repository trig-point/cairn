import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDispositionBlock } from "./disposition-parser";

// Held apart from the key it fills so the config guard does not read a long slug as a key.
const ORPHANED_GATE_SPLIT = "flotilla/gate-split-orphaned-by-external-pr";

function fixture(name: string): string {
	return readFileSync(fileURLToPath(new URL(`./test-fixtures/${name}`, import.meta.url)), "utf8");
}

describe("parseDispositionBlock", () => {

	it("keeps selected dispositions and parked candidates distinct", () => {
		const result = parseDispositionBlock(fixture("beta-logbook.md"));

		expect(result.status).toBe("parsed");
		if (result.status !== "parsed") throw new Error("Expected a parsed disposition block");
		expect(result.dispositions).toHaveLength(2);
		expect(result.parked).toHaveLength(1);
		expect(result.dispositions[0]).toMatchObject({
			id: "D1",
			dedupe_key: ORPHANED_GATE_SPLIT,
			state: "selected",
			evidence: ["E03", "E13", "E18"],
			revisit_when: null,
		});
		expect(result.parked[0]).toMatchObject({
			id: "P1",
			state: "parked",
			replacement_text: null,
		});
	});

	it("parses literal multiline fields and nullable parked fields from the Alpha fixture", () => {
		const result = parseDispositionBlock(fixture("alpha-logbook.md"));

		expect(result.status).toBe("parsed");
		if (result.status !== "parsed") throw new Error("Expected a parsed disposition block");
		expect(result.dispositions).toHaveLength(1);
		expect(result.parked).toHaveLength(1);
		expect(result.dispositions[0]?.replacement_text).toContain("Name every external surface");
		expect(result.parked[0]?.issue_subtype).toBeNull();
		expect(result.parked[0]?.revisit_when).toContain("fifth panel");
	});

	it("reports malformed YAML instead of returning an empty success", () => {
		const result = parseDispositionBlock(fixture("malformed-logbook.md"));

		expect(result.status).toBe("malformed");
		if (result.status !== "malformed") {
			throw new Error("Expected a malformed disposition block");
		}
		expect(result.error).toContain("YAML");
	});

	it("reports an unterminated disposition fence rather than absent", () => {
		const truncated = "# Logbook\n\n```yaml\ndispositions:\n  - id: D1\n    dedupe_key: x\n";
		const result = parseDispositionBlock(truncated);

		expect(result.status).toBe("malformed");
		if (result.status !== "malformed") throw new Error("Expected malformed");
		expect(result.error).toContain("Unterminated");
	});

	it("refuses to let a leading block shadow a broken later block", () => {
		const shadowed = [
			"```yaml",
			"dispositions: []",
			"parked: []",
			"```",
			"",
			"```yaml",
			"dispositions:",
			"  - id: [unclosed",
			"parked: []",
			"```",
		].join("\n");
		const result = parseDispositionBlock(shadowed);

		expect(result.status).toBe("malformed");
		if (result.status !== "malformed") throw new Error("Expected malformed");
		expect(result.error).toContain("block 2 of 2");
	});

	it("merges entries across a multi-shift logbook's disposition blocks", () => {
		const entry = (identifier: string, key: string) => [
			`  - id: ${identifier}`,
			`    dedupe_key: ${key}`,
			"    type: skill-update",
			"    state: selected",
			"    route: pr",
			"    priority: local",
			"    issue_subtype: null",
			"    target: t",
			"    owner: o",
			"    evidence: [E01]",
			"    replacement_text: null",
			"    rationale: r",
			"    revisit_when: null",
		].join("\n");
		const twoShifts = [
			"## Shift 1",
			"```yaml",
			"dispositions:",
			entry("D1", "scope/first-shift"),
			"parked: []",
			"```",
			"## Shift 2",
			"```yaml",
			"dispositions:",
			entry("D2", "scope/second-shift"),
			"parked: []",
			"```",
		].join("\n");
		const result = parseDispositionBlock(twoShifts);

		expect(result.status).toBe("parsed");
		if (result.status !== "parsed") throw new Error("Expected parsed");
		expect(result.dispositions.map((disposition) => disposition.dedupe_key)).toEqual([
			"scope/first-shift",
			"scope/second-shift",
		]);
	});

	it("keeps a yaml example quoted inside another fenced block out of the parse", () => {
		const quoted = [
			"# Logbook",
			"",
			"```markdown",
			"Example of the disposition format:",
			"```yaml",
			"dispositions: []",
			"parked: []",
			"```",
			"```",
		].join("\n");

		expect(parseDispositionBlock(quoted).status).toBe("absent");
	});

	it("rejects an entry that omits dedupe_key rather than parsing it keyless", () => {
		const keyless = [
			"```yaml",
			"dispositions:",
			"  - id: D1",
			"    type: skill-update",
			"    state: selected",
			"    route: pr",
			"    priority: local",
			"    issue_subtype: null",
			"    target: t",
			"    owner: o",
			"    evidence: [E01]",
			"    replacement_text: null",
			"    rationale: r",
			"    revisit_when: null",
			"parked: []",
			"```",
		].join("\n");
		const result = parseDispositionBlock(keyless);

		expect(result.status).toBe("malformed");
		if (result.status !== "malformed") throw new Error("Expected malformed");
		expect(result.error).toContain("dedupe_key");
	});

	it("keeps a block that records zero decisions distinct from no block at all", () => {
		const empty = parseDispositionBlock("```yaml\ndispositions: []\nparked: []\n```\n");
		const missing = parseDispositionBlock("# Logbook\n\nnothing here\n");

		expect(empty.status).toBe("parsed");
		expect(missing.status).toBe("absent");
	});

	it("treats an omitted evidence list as no evidence, the shape the skill's omit rule produces", () => {
		// /logbook SKILL.md: when the run id or manifest path cannot be determined,
		// the author omits evidence rather than writing unresolvable session-scoped
		// IDs. Rejecting that shape made one such logbook fail the whole corpus read.
		const omitted = [
			"```yaml",
			"dispositions: []",
			"parked:",
			"  - id: P1",
			"    dedupe_key: scope/no-run-manifest",
			"    type: skill-update",
			"    state: parked",
			"    route: pr",
			"    priority: local",
			"    issue_subtype: null",
			"    target: t",
			"    owner: o",
			"    replacement_text: null",
			"    rationale: r",
			"    revisit_when: null",
			"```",
		].join("\n");
		const result = parseDispositionBlock(omitted);

		expect(result.status).toBe("parsed");
		if (result.status !== "parsed") throw new Error("Expected parsed");
		expect(result.parked[0]?.evidence).toEqual([]);
		expect(result.parked[0]?.dedupe_key).toBe("scope/no-run-manifest");
	});

	it("reports unquoted prose containing a colon as malformed, the live-corpus failure", () => {
		const prose = [
			"```yaml",
			"dispositions: []",
			"parked:",
			"  - id: P1",
			"    dedupe_key: k",
			"    type: acknowledge",
			"    state: parked",
			"    route: decline",
			"    priority: local",
			"    issue_subtype: null",
			"    target: t",
			"    owner: o",
			"    evidence: [E01]",
			"    replacement_text: null",
			"    rationale: Demoted when a stronger item arrived. Not lost: the trap is recorded already.",
			"    revisit_when: null",
			"```",
		].join("\n");
		const result = parseDispositionBlock(prose);

		expect(result.status).toBe("malformed");
		if (result.status !== "malformed") throw new Error("Expected malformed");
		expect(result.error).toContain("Nested mappings");
	});
});
