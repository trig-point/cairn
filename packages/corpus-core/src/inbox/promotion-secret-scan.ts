import {frontmatterScanLines} from "@cairn/core";

/*
 * The secret scan a promotion runs on the exact text it is about to write (CAI-2067). The scanner is
 * injected because this module must stay browser-safe; the Node publisher passes `scanForSecrets`.
 * No view can accept anything: each only adds findings, and any finding refuses the promotion.
 */

/** One credential shape the scanner matched, on a 1-based line of the text it was given. */
interface PromotionSecretMatch {
	kind: string;
	line: number;
}

export type PromotionSecretScanner = (text: string) => readonly PromotionSecretMatch[];

/**
 * Where a finding sits, never what it matched: `text` is a line of the written document,
 * `frontmatter` the start of a parsed frontmatter entry, `path` the destination path.
 */
export type PromotionSecretFinding = Readonly<{
	kind: string;
	where: "text" | "frontmatter" | "path";
	line: number | null;
	column: number | null;
}>;

/** The scan found token-like content in what the promotion would write, so nothing was written. */
export class PromoteSecretDetectedError extends Error {
	readonly findings: readonly PromotionSecretFinding[];
	/** A topic proposal can never be promoted with a finding. */
	readonly topicProposal: boolean;

	constructor(findings: readonly PromotionSecretFinding[], topicProposal: boolean) {
		super(
			`not promoted: this entry contains token-like content (${findings.map(describeFinding).join("; ")}). ` +
				"Edit the staged entry so the match is gone, or discard it." +
				(topicProposal ? " Topic proposals cannot be promoted with token-like content." : ""),
		);
		this.name = "PromoteSecretDetectedError";
		this.findings = findings;
		this.topicProposal = topicProposal;
	}
}

/** The scan could not run or answered in a shape it cannot read, so the promotion fails closed. */
export class PromoteSecretScanFailedError extends Error {
	constructor(cause?: unknown) {
		super("not promoted: the secret scan could not run; the entry is still staged", {cause});
		this.name = "PromoteSecretScanFailedError";
	}
}

/** Kind and position only, so the text never repeats what matched. */
function describeFinding(finding: PromotionSecretFinding): string {
	if (finding.where === "path") return `${finding.kind} in the destination path`;
	const column = finding.column === null ? "" : `, column ${String(finding.column)}`;
	const place = finding.where === "frontmatter" ? "a frontmatter entry at line" : "line";
	return `${finding.kind} at ${place} ${String(finding.line)}${column}`;
}

/** A malformed answer is a scan that did not run, never a clean one. */
function checkedMatches(scanner: PromotionSecretScanner, text: string): readonly PromotionSecretMatch[] {
	const matches: unknown = scanner(text);
	if (!Array.isArray(matches)) throw new TypeError("the secret scanner did not return a list");
	const lineCount = text.split("\n").length;
	for (const match of matches as unknown[]) {
		const candidate = match as Partial<PromotionSecretMatch> | null;
		const wellFormed = typeof candidate === "object" && candidate !== null
			&& typeof candidate.kind === "string" && candidate.kind !== ""
			&& Number.isInteger(candidate.line) && (candidate.line as number) >= 1 && (candidate.line as number) <= lineCount;
		if (!wellFormed) throw new TypeError("the secret scanner returned a malformed match");
	}
	return matches as readonly PromotionSecretMatch[];
}

/**
 * Every finding in the bytes a promotion would write to `destination`, through three views of the
 * same text: the raw bytes, one line per parsed frontmatter scalar, and the destination path.
 * Throws `PromoteSecretScanFailedError` when the scanner is missing, throws, or answers malformed.
 */
function scanPromotionCandidate(
	scanner: PromotionSecretScanner | undefined,
	bytes: string,
	destination: string,
): PromotionSecretFinding[] {
	if (typeof scanner !== "function") throw new PromoteSecretScanFailedError(new TypeError("no secret scanner was given"));
	try {
		const findings: PromotionSecretFinding[] = checkedMatches(scanner, bytes).map((match) => ({
			kind: match.kind,
			where: "text",
			line: match.line,
			column: null,
		}));
		const scanLines = frontmatterScanLines(bytes);
		if (scanLines.length > 0) {
			for (const match of checkedMatches(scanner, scanLines.map((scanLine) => scanLine.text).join("\n"))) {
				const source = scanLines[match.line - 1];
				if (source === undefined) throw new TypeError("the secret scanner named a line it was not given");
				findings.push({kind: match.kind, where: "frontmatter", line: source.line, column: source.column});
			}
		}
		for (const match of checkedMatches(scanner, destination)) {
			findings.push({kind: match.kind, where: "path", line: null, column: null});
		}
		return findings;
	} catch (error) {
		throw new PromoteSecretScanFailedError(error);
	}
}

/** Refuses before any write when the candidate has a finding or the scan cannot run. */
export function assertPromotionCandidateClean(
	scanner: PromotionSecretScanner | undefined,
	bytes: string,
	destination: string,
	topicProposal: boolean,
): void {
	const findings = scanPromotionCandidate(scanner, bytes, destination);
	if (findings.length > 0) throw new PromoteSecretDetectedError(findings, topicProposal);
}
