import {detectSuffix, type TypeSuffix} from "./aidb-parser";
import {splitFrontmatter} from "./topic-parser";
import {type Document, isScalar, parseDocument} from "yaml";

/*
 * @cairn/core: the AIDB doc-kind taxonomy registry (C27.1).
 *
 * Encodes the conventions from `docs/aidb-conventions.md` + `handoff-conventions.md`
 * as data: each writeable doc kind, how to recognize it (filename suffix +
 * folder), and what it requires (filename shape, folder placement, frontmatter).
 * This is the shared source the MCP server uses to (a) TEACH an external agent
 * the conventions (`aidb_conventions` tool) and (b) ENFORCE them at write time
 * (reject malformed writes with instructive errors).
 *
 * Pure: no IO, no Tauri. ADRs are intentionally absent: auto-creating MADR
 * `adrs/NNNN-*.md` is out of C27 scope (design §8.2 #5).
 */

export interface DocKindRule {
	/** Stable id used by corpus listings and AIDB search. */
	id: string;
	label: string;
	/** One-line "reach for this when…" shown by the discovery tool. */
	whenToUse: string;
	/** Filename suffix token (last `-`-segment, or two for `pr-review`/`incident-live`).
	 *  null for handoff (recognized by the `-handoff` filename). */
	filenameSuffix: string | null;
	/** Canonical folder-layout the path must match (the exact shape the app's
	 *  indexes expect, not just "contains a segment"). Absent = any project folder. */
	pathPattern?: {re: RegExp; hint: string};
	/** `required` → filename MUST start `YYYY-MM-DD-`; `forbidden` → must NOT;
	 *  `optional` → either. */
	datePrefix: "required" | "forbidden" | "optional";
	/** Frontmatter keys that MUST be present and non-empty. */
	requiredFrontmatter: string[];
	/** Keys whose value (when present) must be one of a closed vocabulary. The
	 *  presence check is separate (requiredFrontmatter): this only validates the
	 *  VALUE, so an optional enum field is still enum-checked when supplied. */
	enumFields?: Record<string, readonly string[]>;
	/** Keys that SHOULD be present (surfaced as guidance, not enforced). */
	recommendedFrontmatter?: string[];
	/** When true and `Modality` (parsed from frontmatter) is an AI variant, the
	 *  body must carry an `AgentRuntime:` block (handoff spec). */
	requiresAgentRuntime?: boolean;
	/** When true (postmortem), enforce the affects_stack rule: a non-empty
	 *  affects_stack OR a no_affects_stack_reason must be present. */
	requiresStackOrReason?: boolean;
	exampleFilename: string;
}

// Project folder = `_global/<org>/<repo>/…` or `_global/personal/<project>/…`,
// i.e. two segments under `_global`. The incident-doc subdirs and handoffs sit
// directly under that.
//
// Each kind gets its OWN folder pattern. These four shared one alternation, which
// proved only that a file sat in SOME incident folder, never that it sat in the one
// its kind belongs to: a `-logbook.md` under `runbooks/` validated clean, as did a
// `-runbook.md` under `logbooks/`. Keep them separate.
const projectSubdirRe = (subdir: string) => new RegExp(`^_global/[^/]+/[^/]+/${subdir}/[^/]+\\.md$`);
const POSTMORTEM_SUBDIR_RE = projectSubdirRe("postmortems");
const INCIDENT_LIVE_SUBDIR_RE = projectSubdirRe("live");
const RUNBOOK_SUBDIR_RE = projectSubdirRe("runbooks");
const LOGBOOK_SUBDIR_RE = projectSubdirRe("logbooks");
const REPORTS_FOLDER_RE = /^_global\/[^/]+\/[^/]+\/reports\//u;
const ORCHESTRATION_REPORT_LAYOUT_RE = /^_global\/[^/]+\/[^/]+\/reports\/\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*-report\.md$/u;
const TRANSCRIPT_SUBDIR_RE = projectSubdirRe("transcripts");
const HANDOFF_LAYOUT_RE = /^_global\/[^/]+\/[^/]+\/handoffs\/\d{4}-\d{2}-\d{2}-.+-handoff\.md$/;

// Closed vocabularies from docs/aidb-conventions.md + handoff-conventions.md.
// Values are matched case-insensitively, dequoted (see validateDocConvention).
const SEVERITY = ["critical", "high", "medium"] as const;
const ROOT_CAUSE_CATEGORY = ["race", "config", "api-contract", "logic", "webview-compat", "data-integrity"] as const;
const PUB = ["draft", "review", "published"] as const;
const DATA_CLASS = ["public", "internal", "restricted"] as const;
const AUTHORITATIVE_SRC = ["code", "this-doc"] as const;
const MODALITY = ["ai-to-ai", "ai-to-human", "ai-to-mixed", "human-to-human", "human-to-ai"] as const;
const LOGBOOK_TIER = ["micro", "full"] as const;
const LOGBOOK_OUTCOME = ["to-standard", "recovered", "partial", "blocked", "declined"] as const;

/** Ordered most-specific first. The special kinds (folder + suffix) precede the
 *  general suffix-only docs; handoff is matched by filename ahead of suffix. */
export const DOC_KINDS: DocKindRule[] = [
	{
		id: "handoff",
		label: "Handoff",
		whenToUse:
			"A point-in-time snapshot one work session leaves for the next (state of play, next actions, traps). Not evergreen docs.",
		filenameSuffix: null,
		pathPattern: {
			re: HANDOFF_LAYOUT_RE,
			hint: "_global/<org>/<project>/handoffs/YYYY-MM-DD-<slug>-handoff.md",
		},
		datePrefix: "required",
		requiredFrontmatter: [
			"ConventionVersion",
			"Author",
			"Written",
			"Branch",
			"PR",
			"Verified",
			"Expires",
			"Modality",
			"Supersedes",
			"AuthoritativeSrc",
			"DataClass",
		],
		enumFields: {Modality: MODALITY, AuthoritativeSrc: AUTHORITATIVE_SRC, DataClass: DATA_CLASS},
		recommendedFrontmatter: ["SupersededBy"],
		requiresAgentRuntime: true,
		exampleFilename: "_global/personal/cairn/handoffs/2026-05-23-monorepo-handoff.md",
	},
	{
		id: "postmortem",
		label: "Postmortem",
		whenToUse:
			"The canonical record of a recurrence-worthy bug: symptom, RCA, fix, recurrence log. One per distinct problem.",
		filenameSuffix: "postmortem",
		pathPattern: {
			re: POSTMORTEM_SUBDIR_RE,
			hint: "_global/<org>/<repo>/postmortems/ (or _global/personal/<project>/postmortems/)",
		},
		datePrefix: "required",
		requiredFrontmatter: ["severity", "symptom", "root_cause_category", "affected_components", "pub"],
		enumFields: {severity: SEVERITY, root_cause_category: ROOT_CAUSE_CATEGORY, pub: PUB},
		requiresStackOrReason: true,
		exampleFilename: "_global/personal/proj/postmortems/2026-05-23-sqlite-wal-postmortem.md",
	},
	{
		id: "incident-live",
		label: "Incident (live)",
		whenToUse:
			"An ephemeral real-time log captured WHILE an incident is active. Refined into a -postmortem afterward (separate file).",
		filenameSuffix: "incident-live",
		pathPattern: {
			re: INCIDENT_LIVE_SUBDIR_RE,
			hint: "_global/<org>/<repo>/live/ (or _global/personal/<project>/live/)",
		},
		datePrefix: "required",
		requiredFrontmatter: [],
		enumFields: {DataClass: DATA_CLASS},
		recommendedFrontmatter: ["DataClass"],
		exampleFilename: "_global/personal/proj/live/2026-05-23-prod-outage-incident-live.md",
	},
	{
		id: "runbook",
		label: "Runbook",
		whenToUse:
			"An evergreen operational how-to for a known recurring failure. Stable filename (no date prefix), confirmed via last_verified.",
		filenameSuffix: "runbook",
		pathPattern: {
			re: RUNBOOK_SUBDIR_RE,
			hint: "_global/<org>/<repo>/runbooks/ (or _global/personal/<project>/runbooks/)",
		},
		datePrefix: "forbidden",
		requiredFrontmatter: ["last_verified"],
		exampleFilename: "_global/personal/proj/runbooks/litestream-restore-runbook.md",
	},
	{
		id: "logbook",
		label: "Logbook",
		whenToUse:
			"An end-of-shift session record distilled from evidence: intended vs observed outcome, lessons, next actions. Micro tier for an ordinary session, full after-action review when a trigger fires.",
		filenameSuffix: "logbook",
		pathPattern: {
			re: LOGBOOK_SUBDIR_RE,
			hint: "_global/<org>/<repo>/logbooks/ (or _global/personal/<project>/logbooks/)",
		},
		datePrefix: "required",
		requiredFrontmatter: ["tier"],
		enumFields: {tier: LOGBOOK_TIER, outcome: LOGBOOK_OUTCOME},
		recommendedFrontmatter: ["outcome"],
		exampleFilename: "_global/personal/proj/logbooks/2026-05-23-session-logbook.md",
	},
	{
		id: "orchestration-report",
		label: "Orchestration report",
		whenToUse: "Summarize work across a crew's lanes, including what shipped, what is blocked, and what needs a decision.",
		filenameSuffix: "report",
		pathPattern: {
			re: ORCHESTRATION_REPORT_LAYOUT_RE,
			hint: "_global/<org>/<project>/reports/YYYY-MM-DD-<topic>-report.md",
		},
		datePrefix: "required",
		requiredFrontmatter: ["DataClass"],
		enumFields: {DataClass: DATA_CLASS},
		recommendedFrontmatter: ["crew", "tickets"],
		exampleFilename: "_global/trig-point/cairn/reports/2026-05-23-fleet-rollout-report.md",
	},
	{
		id: "transcript",
		label: "Meeting transcript",
		whenToUse:
			"A recorded meeting: the notetaker's summary and the full transcript. One per meeting; the transcript is the record, not a rewrite of it.",
		filenameSuffix: "transcript",
		pathPattern: {
			re: TRANSCRIPT_SUBDIR_RE,
			hint: "_global/<org>/<project>/transcripts/ (or _global/personal/<project>/transcripts/)",
		},
		datePrefix: "required",
		requiredFrontmatter: ["meeting_date", "DataClass"],
		enumFields: {DataClass: DATA_CLASS},
		recommendedFrontmatter: ["meeting_id"],
		exampleFilename: "_global/acme/meetings/transcripts/2026-05-05-billing-sync-transcript.md",
	},
	{
		id: "plan",
		label: "Plan",
		whenToUse: "An implementation or feature plan.",
		filenameSuffix: "plan",
		datePrefix: "optional",
		requiredFrontmatter: [],
		exampleFilename: "auth-rework-plan.md",
	},
	{
		id: "investigation",
		label: "Investigation",
		whenToUse: "Root-cause analysis of a bug (the default landing type for any bug).",
		filenameSuffix: "investigation",
		datePrefix: "optional",
		requiredFrontmatter: [],
		exampleFilename: "login-loop-investigation.md",
	},
	{
		id: "analysis",
		label: "Analysis",
		whenToUse: "An audit, comparison, or trade-off doc.",
		filenameSuffix: "analysis",
		datePrefix: "optional",
		requiredFrontmatter: [],
		exampleFilename: "state-lib-analysis.md",
	},
	{
		id: "research",
		label: "Research",
		whenToUse: "Evidence-backed research whose promotion is checked against its attached claim ledger.",
		filenameSuffix: "research",
		datePrefix: "optional",
		requiredFrontmatter: [],
		exampleFilename: "provider-comparison-research.md",
	},
	{
		id: "proposal",
		label: "Proposal",
		whenToUse: "A refactoring or design proposal.",
		filenameSuffix: "proposal",
		datePrefix: "optional",
		requiredFrontmatter: [],
		exampleFilename: "storage-boundary-proposal.md",
	},
	{
		id: "notes",
		label: "Notes",
		whenToUse: "Session notes or scratch context. Date-prefix when they're tied to a day/standup.",
		filenameSuffix: "notes",
		datePrefix: "optional",
		requiredFrontmatter: [],
		exampleFilename: "2026-05-23-auth-debug-notes.md",
	},
	{
		id: "guide",
		label: "Guide",
		whenToUse: "A how-to / setup guide.",
		filenameSuffix: "guide",
		datePrefix: "optional",
		requiredFrontmatter: [],
		exampleFilename: "local-dev-setup-guide.md",
	},
	{
		id: "pr-review",
		label: "PR review",
		whenToUse: "A code-review write-up for a specific PR (verdict + findings).",
		filenameSuffix: "pr-review",
		datePrefix: "optional",
		requiredFrontmatter: [],
		recommendedFrontmatter: ["pr", "repo", "verdict"],
		exampleFilename: "acme-936-pr-233-styling-pr-review.md",
	},
];

const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}-/;
const EMPTY_LIST_RE = /^\[\s*\]$/;
const AI_MODALITIES = new Set(["ai-to-ai", "ai-to-human", "ai-to-mixed", "human-to-ai"]);

function basenameOf(relPath: string): string {
	return relPath.slice(relPath.lastIndexOf("/") + 1);
}

export function detectDocSuffix(relPath: string): TypeSuffix {
	const suffix = detectSuffix(basenameOf(relPath));
	return suffix === "orchestration-report" && !ORCHESTRATION_REPORT_LAYOUT_RE.test(relPath) ? "none" : suffix;
}

interface DocConventionOptions {
	existingDocument?: boolean;
}

/**
 * Identify a doc kind by filename or reserved folder. Returns null for an
 * unrecognized shape (which the MCP stages with a needs-classification marker
 * rather than rejecting: design §7a).
 */
export function matchDocKind(relPath: string, options: DocConventionOptions = {}): DocKindRule | null {
	const basename = basenameOf(relPath);
	const stem = basename.replace(/\.md$/i, "");
	if (REPORTS_FOLDER_RE.test(relPath)) return DOC_KINDS.find((kind) => kind.id === "orchestration-report") ?? null;
	if (stem.endsWith("-handoff")) return DOC_KINDS.find((k) => k.id === "handoff") ?? null;
	const kindId = detectSuffix(basename);
	if (kindId === "orchestration-report" && options.existingDocument) return null;
	return DOC_KINDS.find((kind) => kind.id === kindId) ?? null;
}

interface FrontmatterEntry {
	/** Trimmed inline value after the colon ("" when the value is a block). */
	inline: string;
	/** True when an indented continuation follows (a YAML list/nested block). */
	hasBlock: boolean;
}

/** Parse top-level frontmatter keys → their inline value + whether a block
 *  follows. CRLF-tolerant (splits on \r?\n). */
function parseFrontmatterEntries(content: string): Map<string, FrontmatterEntry> {
	const out = new Map<string, FrontmatterEntry>();
	const {frontmatter} = splitFrontmatter(content);
	if (frontmatter === null) return out;
	// The last line keeps its \r (the closing fence follows it), and `.` in the regex below does not match \r.
	const lines = frontmatter.replace(/\r$/, "").split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const m = /^([A-Za-z][\w-]*):(.*)$/.exec(lines[i] ?? "");
		if (!m) continue;
		const inline = (m[2] ?? "").trim();
		const hasBlock = /^\s+\S/.test(lines[i + 1] ?? "");
		out.set(m[1] ?? "", {inline, hasBlock});
	}
	return out;
}

/** A required scalar/list field is satisfied if present with an inline value
 *  or a continuation block. */
function isSatisfied(entry: FrontmatterEntry | undefined): boolean {
	return entry !== undefined && (entry.inline.length > 0 || entry.hasBlock);
}

export interface ConventionValidation {
	/** The matched kind, or null if unrecognized (allowed to stage as generic). */
	kind: DocKindRule | null;
	/** Human-readable, agent-actionable violations. Empty = passes. */
	errors: string[];
}

interface ParsedFrontmatter {
	errors: readonly {message: string}[];
	warnings: readonly {message: string}[];
	get(key: string, keepScalar: true): unknown;
}

function normalizedScalarValue(parsedFrontmatter: ParsedFrontmatter | null, key: string): string | null {
	const parsedValue = parsedFrontmatter?.get(key, true);
	return isScalar(parsedValue) ? String(parsedValue.value).trim().toLowerCase() : null;
}

/**
 * A doc's frontmatter parsed as YAML the way it is stored, ending with its own line break: without it
 * the yaml library accepts an unclosed quote that ends in \". Null when the doc has no frontmatter.
 * The convention check and the handoff chain-head guard both read through this one parse.
 */
export function parseFrontmatterYaml(content: string): Document | null {
	const {frontmatter} = splitFrontmatter(content);
	return frontmatter === null ? null : parseDocument(`${frontmatter}\n`);
}

/** Every YAML error and warning in a parsed frontmatter, worded as convention violations. */
export function frontmatterYamlErrors(parsedFrontmatter: ParsedFrontmatter | null): string[] {
	const diagnostics = [...(parsedFrontmatter?.errors ?? []), ...(parsedFrontmatter?.warnings ?? [])];
	return diagnostics.map((diagnostic) => `frontmatter must be valid YAML: ${diagnostic.message}`);
}

function validatePathAndDate(kind: DocKindRule, relPath: string): string[] {
	const errors: string[] = [];
	const basename = basenameOf(relPath);
	if (kind.pathPattern && !kind.pathPattern.re.test(relPath)) {
		errors.push(`a "${kind.id}" must live at: ${kind.pathPattern.hint}: got "${relPath}".`);
	}
	if (kind.datePrefix === "required" && !DATE_PREFIX_RE.test(basename)) {
		errors.push(`a "${kind.id}" filename must start with a YYYY-MM-DD- date prefix (got "${basename}").`);
	}
	if (kind.datePrefix === "forbidden" && DATE_PREFIX_RE.test(basename)) {
		errors.push(
			`a "${kind.id}" filename must NOT have a date prefix (it's evergreen): use last_verified instead (got "${basename}").`,
		);
	}
	return errors;
}

function validateEnumFields(
	kind: DocKindRule,
	fields: Map<string, FrontmatterEntry>,
	parsedFrontmatter: ParsedFrontmatter | null,
): string[] {
	const errors: string[] = [];
	for (const [key, allowed] of Object.entries(kind.enumFields ?? {})) {
		if (!fields.has(key)) continue;
		const value = normalizedScalarValue(parsedFrontmatter, key);
		if (value === null) {
			errors.push(`a "${kind.id}" ${key} must be a scalar value.`);
			continue;
		}
		if (!allowed.includes(value)) {
			errors.push(`a "${kind.id}" ${key} must be one of: ${allowed.join(" | ")} (got "${value}").`);
		}
	}
	return errors;
}

/**
 * Validate a staged file against its doc kind's conventions. An unrecognized
 * kind passes (empty errors): only recognized kinds are held to their rules.
 */
export function validateDocConvention(relPath: string, content: string, options?: DocConventionOptions): ConventionValidation {
	const kind = matchDocKind(relPath, options);
	if (kind === null) return {kind: null, errors: []};

	const errors = validatePathAndDate(kind, relPath);

	const fields = parseFrontmatterEntries(content);
	const parsedFrontmatter = parseFrontmatterYaml(content);
	const frontmatterErrors = frontmatterYamlErrors(parsedFrontmatter);
	if (frontmatterErrors.length > 0) return {kind, errors: [...errors, ...frontmatterErrors]};
	const missing = kind.requiredFrontmatter.filter((k) => !isSatisfied(fields.get(k)));
	if (missing.length > 0) {
		errors.push(`a "${kind.id}" requires these frontmatter fields (present + non-empty): ${missing.join(", ")}.`);
	}

	errors.push(...validateEnumFields(kind, fields, parsedFrontmatter));

	// Postmortem: a non-empty affects_stack OR an explicit no_affects_stack_reason.
	// `affects_stack: []` (empty) does NOT satisfy the recurrence requirement.
	if (kind.requiresStackOrReason) {
		const stack = fields.get("affects_stack");
		const stackHasContent =
			stack !== undefined && (stack.hasBlock || (stack.inline.length > 0 && !EMPTY_LIST_RE.test(stack.inline)));
		if (!stackHasContent && !isSatisfied(fields.get("no_affects_stack_reason"))) {
			errors.push(
				`a "${kind.id}" needs a non-empty affects_stack, or no_affects_stack_reason explaining why it's empty (an empty affects_stack: [] alone is not enough).`,
			);
		}
	}

	if (kind.requiresAgentRuntime) {
		const modality = normalizedScalarValue(parsedFrontmatter, "Modality");
		if (modality !== null && AI_MODALITIES.has(modality)) {
			const body = splitFrontmatter(content).body;
			if (!/^\s*AgentRuntime\s*:/m.test(body)) {
				errors.push(
					`an AI-modality "${kind.id}" (Modality: ${modality}) must include an "AgentRuntime:" block (Tool/Model/WorkingDir/MCPServers/Skills/StateRestore) so the next agent can restore the environment.`,
				);
			}
		}
	}

	return {kind, errors};
}

/** Render the registry as agent-readable guidance for the `aidb_conventions`
 *  discovery tool: how to pick a kind + what each requires. */
export function renderConventionsGuide(): string {
	const lines: string[] = [
		"AIDB document conventions. Pick the kind that best fits what you're writing, name the file to match, and include the required frontmatter. `aidb_write` rejects writes that violate a recognized kind's rules.",
		"",
		"Path: AIDB-relative, kebab-case, ending in .md. Project docs go under _global/<org>/<repo>/ or _global/personal/<project>/. Do not write to _topics/ (managed separately) or create ADRs.",
		"",
	];
	for (const k of DOC_KINDS) {
		const filename =
			k.id === "handoff"
				? "ends with -handoff.md"
				: `ends with -${k.filenameSuffix}.md`;
		const date =
			k.datePrefix === "required"
				? "YYYY-MM-DD- date prefix REQUIRED"
				: k.datePrefix === "forbidden"
					? "NO date prefix (evergreen)"
					: "date prefix optional";
		lines.push(`## ${k.label} (${k.id})`);
		lines.push(`- Use when: ${k.whenToUse}`);
		lines.push(`- Filename: ${filename}; ${date}.`);
		if (k.pathPattern) lines.push(`- Path: must be at ${k.pathPattern.hint}.`);
		if (k.requiredFrontmatter.length > 0)
			lines.push(`- Required frontmatter: ${k.requiredFrontmatter.join(", ")}.`);
		for (const [key, allowed] of Object.entries(k.enumFields ?? {}))
			lines.push(`- ${key} must be one of: ${allowed.join(" | ")}.`);
		if (k.requiresStackOrReason)
			lines.push(`- Required (at least one): a non-empty affects_stack, or no_affects_stack_reason.`);
		if (k.recommendedFrontmatter?.length)
			lines.push(`- Recommended frontmatter: ${k.recommendedFrontmatter.join(", ")}.`);
		if (k.requiresAgentRuntime)
			lines.push(`- If written by/for an AI session (Modality ai-*), include an AgentRuntime: block in the body.`);
		lines.push(`- Example: ${k.exampleFilename}`);
		lines.push("");
	}
	lines.push(
		"An unrecognized shape (no known suffix) is allowed but lands generic: prefer matching a kind above so it classifies correctly.",
	);
	return lines.join("\n");
}
