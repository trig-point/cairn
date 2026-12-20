import {describe, expect, it} from "vitest";
import {matchDocKind, renderConventionsGuide, validateDocConvention} from "./doc-taxonomy";

const P = "_global/personal/proj";

const enumValidationCases = [
	{
		kind: "postmortem",
		path: `${P}/postmortems/2026-05-23-x-postmortem.md`,
		field: "severity",
		validValue: "high",
		baseFields: [
			"symptom: x",
			"root_cause_category: logic",
			"affected_components: ui",
			"affects_stack: [sqlite-wal]",
			"pub: draft",
		],
	},
	{
		kind: "handoff",
		path: `${P}/handoffs/2026-05-23-x-handoff.md`,
		field: "DataClass",
		validValue: "internal",
		baseFields: [
			"ConventionVersion: 2",
			"Author: Operator",
			"Written: 2026-05-23",
			"Branch: main",
			"PR: n/a",
			"Verified: 2026-05-23",
			"Expires: 2026-06-13",
			"Modality: human-to-human",
			"Supersedes: none",
			"AuthoritativeSrc: code",
		],
	},
	{
		kind: "incident-live",
		path: `${P}/live/2026-05-23-x-incident-live.md`,
		field: "DataClass",
		validValue: "internal",
		baseFields: [],
	},
	{
		kind: "logbook",
		path: `${P}/logbooks/2026-05-23-x-logbook.md`,
		field: "tier",
		validValue: "micro",
		baseFields: [],
	},
	{
		kind: "transcript",
		path: `${P}/transcripts/2026-05-23-x-transcript.md`,
		field: "DataClass",
		validValue: "restricted",
		baseFields: ["meeting_date: 2026-05-23"],
	},
] as const;

const TRANSCRIPT_FRONTMATTER = ["---", "meeting_date: 2026-05-23", "DataClass: restricted", "---", "# Summary"].join("\n");
const REPORT_FRONTMATTER = "---\nDataClass: internal\ncrew: fleet\n---\n# Fleet rollout";

function enumFixture(baseFields: readonly string[], enumLines: readonly string[]): string {
	return ["---", ...baseFields, ...enumLines, "---", "# Body"].join("\n");
}

function handoffFixture(modalityLines: readonly string[]): string {
	return enumFixture(
		[
			"ConventionVersion: 2",
			"Author: Operator",
			"Written: 2026-05-23",
			"Branch: main",
			"PR: n/a",
			"Verified: 2026-05-23",
			"Expires: 2026-06-13",
			"Supersedes: none",
			"AuthoritativeSrc: code",
			"DataClass: internal",
		],
		modalityLines,
	);
}

describe("matchDocKind", () => {
	it("recognizes suffix-based kinds", () => {
		expect(matchDocKind(`${P}/postmortems/2026-05-23-x-postmortem.md`)?.id).toBe("postmortem");
		expect(matchDocKind(`${P}/runbooks/x-runbook.md`)?.id).toBe("runbook");
		expect(matchDocKind(`${P}/logbooks/2026-05-23-x-logbook.md`)?.id).toBe("logbook");
		expect(matchDocKind(`${P}/live/2026-05-23-x-incident-live.md`)?.id).toBe("incident-live");
		expect(matchDocKind(`${P}/transcripts/2026-05-23-x-transcript.md`)?.id).toBe("transcript");
		expect(matchDocKind(`${P}/auth-plan.md`)?.id).toBe("plan");
		expect(matchDocKind(`${P}/provider-comparison-research.md`)?.id).toBe("research");
		expect(matchDocKind(`${P}/x-pr-review.md`)?.id).toBe("pr-review");
	});
});

describe("validateDocConvention", () => {
	it("accepts a dated orchestration report with frontmatter in the project reports folder", () => {
		const {kind, errors} = validateDocConvention(`${P}/reports/2026-05-23-fleet-rollout-report.md`, REPORT_FRONTMATTER);
		expect(kind?.id).toBe("orchestration-report");
		expect(errors).toEqual([]);
	});

	it.each([
		["missing date", `${P}/reports/fleet-rollout-report.md`],
		["missing topic", `${P}/reports/2026-05-23-report.md`],
		["wrong suffix", `${P}/reports/2026-05-23-fleet-rollout-notes.md`],
		["wrong folder", `${P}/logbooks/2026-05-23-fleet-rollout-report.md`],
		["nested folder", `${P}/reports/fleet/2026-05-23-fleet-rollout-report.md`],
	])("rejects an orchestration report with a %s", (_case, path) => {
		const {kind, errors} = validateDocConvention(path, REPORT_FRONTMATTER);
		expect(kind?.id).toBe("orchestration-report");
		expect(errors).toEqual(expect.arrayContaining([expect.stringContaining("reports/YYYY-MM-DD-<topic>-report.md")]));
	});

	it.each([
		["missing", "# Fleet rollout", "requires these frontmatter fields (present + non-empty): DataClass"],
		["empty", "---\nDataClass:\n---\n# Fleet rollout", "requires these frontmatter fields (present + non-empty): DataClass"],
		["invalid", "---\nDataClass: confidential\n---\n# Fleet rollout", "DataClass must be one of: public | internal | restricted"],
	])("rejects an orchestration report with a %s data classification", (_case, content, error) => {
		const {errors} = validateDocConvention(`${P}/reports/2026-05-23-fleet-rollout-report.md`, content);
		expect(errors).toEqual(expect.arrayContaining([expect.stringContaining(error)]));
	});

	it("documents the orchestration report path and required frontmatter", () => {
		const section = renderConventionsGuide().split("## Orchestration report (orchestration-report)\n")[1]?.split("\n## ")[0];
		expect(section).toContain("reports/YYYY-MM-DD-<topic>-report.md");
		expect(section).toContain("Required frontmatter: DataClass.");
		expect(section).toContain("reports/2026-05-23-fleet-rollout-report.md");
	});

	it.each([
		["commented", ["Modality: ai-to-ai # ordinary"]],
		["block", ["Modality:", "  ai-to-ai"]],
	] as const)("requires AgentRuntime for a %s AI Modality scalar", (_shape, modalityLines) => {
		const content = handoffFixture(modalityLines);
		const {errors} = validateDocConvention(`${P}/handoffs/2026-05-23-x-handoff.md`, content);
		expect(errors.some((error) => error.includes("AgentRuntime"))).toBe(true);
	});

	it.each([
		["duplicate key", ["severity: high", "severity: banana"]],
		["unresolved tag", ["severity: !custom high"]],
		["document boundary", ["severity: high", "...", "severity: banana"]],
	] as const)("reports %s YAML diagnostics before enum validation", (_shape, severityLines) => {
		const content = enumFixture(
			["symptom: x", "root_cause_category: logic", "affected_components: ui", "affects_stack: [sqlite-wal]", "pub: draft"],
			severityLines,
		);
		const {errors} = validateDocConvention(`${P}/postmortems/2026-05-23-x-postmortem.md`, content);
		expect(errors.some((error) => error.includes("frontmatter must be valid YAML"))).toBe(true);
	});

	describe.each(enumValidationCases)("$kind enum scalar validation", ({path, field, validValue, baseFields}) => {

		it("accepts a valid scalar followed by an inline YAML comment", () => {
			const content = enumFixture(baseFields, [`${field}: ${validValue} # ordinary session`]);
			expect(validateDocConvention(path, content).errors).toEqual([]);
		});
	});

	it("passes a well-formed postmortem", () => {
		const content = [
			"---",
			"severity: high",
			"symptom: login loops on token refresh",
			"root_cause_category: race",
			"affected_components: auth",
			"affects_stack: [sqlite-wal]",
			"pub: published",
			"---",
			"# RCA",
		].join("\n");
		const {kind, errors} = validateDocConvention(`${P}/postmortems/2026-05-23-login-postmortem.md`, content);
		expect(kind?.id).toBe("postmortem");
		expect(errors).toEqual([]);
	});

	it("flags missing required postmortem frontmatter", () => {
		const content = ["---", "symptom: x", "pub: draft", "affects_stack: []", "---", "# RCA"].join("\n");
		const {errors} = validateDocConvention(`${P}/postmortems/2026-05-23-x-postmortem.md`, content);
		expect(errors.some((e) => /severity/.test(e) && /root_cause_category/.test(e))).toBe(true);
	});

	it("flags a postmortem with neither affects_stack nor no_affects_stack_reason", () => {
		const content = [
			"---",
			"severity: medium",
			"symptom: x",
			"root_cause_category: logic",
			"affected_components: ui",
			"pub: draft",
			"---",
		].join("\n");
		const {errors} = validateDocConvention(`${P}/postmortems/2026-05-23-x-postmortem.md`, content);
		expect(errors.some((e) => /affects_stack/.test(e) && /no_affects_stack_reason/.test(e))).toBe(true);
	});

	it("passes affects_stack: [] WHEN no_affects_stack_reason is given", () => {
		const content = [
			"---",
			"severity: medium",
			"symptom: x",
			"root_cause_category: logic",
			"affected_components: ui",
			"affects_stack: []",
			"no_affects_stack_reason: repo-specific",
			"pub: draft",
			"---",
		].join("\n");
		const {errors} = validateDocConvention(`${P}/postmortems/2026-05-23-x-postmortem.md`, content);
		expect(errors).toEqual([]);
	});

	it("flags a postmortem at the wrong path layout", () => {
		const content = [
			"---",
			"severity: medium",
			"symptom: x",
			"root_cause_category: logic",
			"affected_components: ui",
			"affects_stack: [sqlite-wal]",
			"pub: draft",
			"---",
		].join("\n");
		// directly under the project, not in postmortems/
		const flat = validateDocConvention(`${P}/2026-05-23-x-postmortem.md`, content);
		expect(flat.errors.some((e) => /must live at/.test(e))).toBe(true);
		// nested under an archive/: must NOT pass (Codex: index won't surface it)
		const nested = validateDocConvention(
			`_global/personal/proj/archive/postmortems/2026-05-23-x-postmortem.md`,
			content,
		);
		expect(nested.errors.some((e) => /must live at/.test(e))).toBe(true);
	});

	it("flags a missing date prefix on a postmortem", () => {
		const content = [
			"---",
			"severity: medium",
			"symptom: x",
			"root_cause_category: logic",
			"affected_components: ui",
			"affects_stack: []",
			"pub: draft",
			"---",
		].join("\n");
		const {errors} = validateDocConvention(`${P}/postmortems/x-postmortem.md`, content);
		expect(errors.some((e) => /date prefix/.test(e))).toBe(true);
	});

	it("flags a runbook that has a date prefix or lacks last_verified", () => {
		const dated = validateDocConvention(`${P}/runbooks/2026-05-23-x-runbook.md`, "# R");
		expect(dated.errors.some((e) => /must NOT have a date prefix/.test(e))).toBe(true);
		expect(dated.errors.some((e) => /last_verified/.test(e))).toBe(true);
	});

	it("passes a well-formed logbook", () => {
		const content = ["---", "tier: micro", "outcome: to-standard", "---", "## Micro-log"].join("\n");
		const {kind, errors} = validateDocConvention(`${P}/logbooks/2026-05-23-session-logbook.md`, content);
		expect(kind?.id).toBe("logbook");
		expect(errors).toEqual([]);
	});

	// The four incident kinds once shared one folder regex, so each validated clean
	// inside any of the others' directories. Table-driven so a fifth kind added to
	// the family cannot quietly reintroduce it.
	it("rejects every incident kind parked in a sibling kind's folder", () => {
		const cases: {folder: string; basename: string; content: string}[] = [
			{folder: "postmortems", basename: "2026-05-23-x-logbook.md", content: "---\ntier: micro\n---\n# L"},
			{folder: "runbooks", basename: "2026-05-23-x-logbook.md", content: "---\ntier: micro\n---\n# L"},
			{folder: "live", basename: "2026-05-23-x-logbook.md", content: "---\ntier: micro\n---\n# L"},
			{folder: "logbooks", basename: "x-runbook.md", content: "---\nlast_verified: 2026-05-23\n---\n# R"},
			{folder: "logbooks", basename: "2026-05-23-x-incident-live.md", content: "# I"},
			{folder: "logbooks", basename: "2026-05-23-x-transcript.md", content: TRANSCRIPT_FRONTMATTER},
			{folder: "transcripts", basename: "2026-05-23-x-logbook.md", content: "---\ntier: micro\n---\n# L"},
		];
		for (const {folder, basename, content} of cases) {
			const {errors} = validateDocConvention(`${P}/${folder}/${basename}`, content);
			expect(errors.some((error) => /must live at/.test(error)), `${folder}/${basename}`).toBe(true);
		}
	});

	it("passes a well-formed transcript", () => {
		const {kind, errors} = validateDocConvention(`${P}/transcripts/2026-05-23-billing-sync-transcript.md`, TRANSCRIPT_FRONTMATTER);
		expect(kind?.id).toBe("transcript");
		expect(errors).toEqual([]);
	});

	// The parser split on \n and left the last frontmatter line with its \r, which `.` in
	// the key regex does not match, so the last key of a CRLF file read as absent.
	it.each([
		["transcript", `${P}/transcripts/2026-05-23-x-transcript.md`, ["---", "meeting_date: 2026-05-23", "DataClass: restricted", "---", "# T"]],
		["logbook", `${P}/logbooks/2026-05-23-x-logbook.md`, ["---", "outcome: to-standard", "tier: micro", "---", "# L"]],
	] as const)("reads the last frontmatter key of a CRLF %s", (_kind, path, lines) => {
		expect(validateDocConvention(path, lines.join("\r\n")).errors).toEqual([]);
	});

	it("flags an AI-modality handoff missing the AgentRuntime block", () => {
		const content = [
			"---",
			"ConventionVersion: 2",
			"Author: Claude",
			"Written: 2026-05-23",
			"Branch: main @ abc123",
			"PR: n/a",
			"Verified: 2026-05-23",
			"Expires: 2026-06-13",
			"Modality: ai-to-ai",
			"Supersedes: none",
			"AuthoritativeSrc: code",
			"DataClass: internal",
			"---",
			"# Handoff",
		].join("\n");
		const {errors} = validateDocConvention(`${P}/handoffs/2026-05-23-x-handoff.md`, content);
		expect(errors.some((e) => /AgentRuntime/.test(e))).toBe(true);
	});

	it("passes a complete AI handoff with AgentRuntime", () => {
		const content = [
			"---",
			"ConventionVersion: 2",
			"Author: Claude",
			"Written: 2026-05-23",
			"Branch: main @ abc123",
			"PR: n/a",
			"Verified: 2026-05-23",
			"Expires: 2026-06-13",
			"Modality: ai-to-ai",
			"Supersedes: none",
			"AuthoritativeSrc: code",
			"DataClass: internal",
			"---",
			"AgentRuntime:",
			"  Tool: claude-code",
			"# Handoff",
		].join("\n");
		const {errors} = validateDocConvention(`${P}/handoffs/2026-05-23-x-handoff.md`, content);
		expect(errors).toEqual([]);
	});

	it("flags a quoted AI Modality handoff missing AgentRuntime (Codex: quote bypass)", () => {
		const content = [
			"---",
			"ConventionVersion: 2",
			"Author: Claude",
			"Written: 2026-05-23",
			"Branch: main @ abc123",
			"PR: n/a",
			"Verified: 2026-05-23",
			"Expires: 2026-06-13",
			'Modality: "ai-to-ai"',
			"Supersedes: none",
			"AuthoritativeSrc: code",
			"DataClass: internal",
			"---",
			"# Handoff (no AgentRuntime block)",
		].join("\n");
		const {errors} = validateDocConvention(`${P}/handoffs/2026-05-23-x-handoff.md`, content);
		expect(errors.some((e) => /AgentRuntime/.test(e))).toBe(true);
	});

	it("flags junk values in postmortem enum fields (present but invalid)", () => {
		const content = [
			"---",
			"severity: banana",
			"symptom: x",
			"root_cause_category: gremlins",
			"affected_components: ui",
			"affects_stack: [sqlite-wal]",
			"pub: yes",
			"---",
		].join("\n");
		const {errors} = validateDocConvention(`${P}/postmortems/2026-05-23-x-postmortem.md`, content);
		expect(errors.some((e) => /severity must be one of/.test(e))).toBe(true);
		expect(errors.some((e) => /root_cause_category must be one of/.test(e))).toBe(true);
		expect(errors.some((e) => /pub must be one of/.test(e))).toBe(true);
	});

	it("accepts valid enum values case-insensitively and dequoted", () => {
		const content = [
			"---",
			'severity: "High"',
			"symptom: x",
			"root_cause_category: API-Contract",
			"affected_components: ui",
			"affects_stack: [wry]",
			"pub: Published",
			"---",
		].join("\n");
		expect(validateDocConvention(`${P}/postmortems/2026-05-23-x-postmortem.md`, content).errors).toEqual([]);
	});

	it("passes a plain plan (suffix only, no frontmatter required)", () => {
		expect(validateDocConvention(`${P}/auth-plan.md`, "# Plan").errors).toEqual([]);
	});

	it("does not hold an unrecognized shape to any rules", () => {
		const {kind, errors} = validateDocConvention(`${P}/musings.md`, "whatever");
		expect(kind).toBeNull();
		expect(errors).toEqual([]);
	});
});
