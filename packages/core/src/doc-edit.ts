/*
 * @cairn/core: pure document-body editing for the C27.4 review-gated update
 * flow. The MCP reads the live doc, applies one of these edits server-side, and
 * stages the COMPLETE result into `_inbox/` so the in-app diff is always whole-
 * doc (never a patch the human has to apply mentally). No IO, no frontmatter
 * handling (the caller splits/preserves frontmatter around this).
 */
import {scanHeadings} from "./markdown-toc";

export type EditMode = "replace" | "replace_section" | "append_section";

export interface EditDocSectionOptions {
	mode: EditMode;
	/** New body (replace) or section content (section modes). */
	content: string;
	/** Heading text for section modes; `#` markers + whitespace are ignored. */
	section?: string;
}

/** Thrown when a section-mode edit names a heading that doesn't exist. Carries
 *  the available heading list so the agent can correct the call. */
export class SectionNotFoundError extends Error {
	readonly section: string;
	readonly available: string[];
	constructor(section: string, available: string[]) {
		super(
			`section not found: "${section}". Available headings: ` +
				(available.length > 0 ? available.map((h) => `"${h}"`).join(", ") : "(none)"),
		);
		this.name = "SectionNotFoundError";
		this.section = section;
		this.available = available;
	}
}

/**
 * CAI-379: thrown when `replace_section` targets a title H1 whose section spans the whole document.
 * That call destroys the body, and it has never once been what the caller meant.
 */
export class WholeBodyReplaceError extends Error {
	readonly section: string;
	constructor(section: string) {
		super(
			`refusing replace_section on "${section}": it is the document's title heading, so its section ` +
				`runs to end-of-file: this would DELETE the entire body. ` +
				`Use mode "append_section" to add content under the title (non-destructive), target a ` +
				`sub-heading ("## Section") to replace one part, or use mode "replace" if you really do ` +
				`intend to supply the whole body.`,
		);
		this.name = "WholeBodyReplaceError";
		this.section = section;
	}
}

/**
 * Apply a body edit and return the new body.
 *
 * - `replace`: returns `content` verbatim (whole-body replace; `section` ignored).
 * - `replace_section`: replaces everything from AFTER the matched heading line up
 *   to (not including) the next heading of the same-or-shallower depth with
 *   `content`. The heading line itself is kept.
 * - `append_section`: inserts `content` at the END of that section span, before
 *   the next same-or-shallower heading, preserving existing section content.
 *
 * Section matching is case-insensitive on the heading text and fence-aware (a
 * `#` inside a code block is never a section boundary: `scanHeadings`). Throws
 * `SectionNotFoundError` for a section mode whose heading isn't present.
 */
export function editDocSection(body: string, opts: EditDocSectionOptions): string {
	if (opts.mode === "replace") return opts.content;

	const wanted = (opts.section ?? "").replace(/^#+/, "").trim();
	const headings = scanHeadings(body);
	if (wanted === "") {
		throw new SectionNotFoundError(opts.section ?? "", headings.map((h) => h.text));
	}
	const idx = headings.findIndex((h) => h.text.toLowerCase() === wanted.toLowerCase());
	if (idx === -1) {
		throw new SectionNotFoundError(opts.section ?? "", headings.map((h) => h.text));
	}

	const lines = body.split("\n");
	const heading = headings[idx];
	if (!heading) throw new SectionNotFoundError(opts.section ?? "", headings.map((h) => h.text)); // unreachable (idx checked)
	const {line: headingLine, depth} = heading;
	// The section runs until the next heading of the same or a shallower level
	// (a deeper sub-heading is part of this section), or to EOF.
	let endLine = lines.length;
	for (let j = idx + 1; j < headings.length; j++) {
		const hj = headings[j];
		if (hj && hj.depth <= depth) {
			endLine = hj.line;
			break;
		}
	}

	const contentLines = opts.content.split("\n");
	if (opts.mode === "replace_section") {
		// CAI-379: a title-H1's "section" runs to EOF (there is no next same-or-shallower heading), so
		// replace_section on it silently discards the ENTIRE document body. That has destroyed two docs
		// (a 168KB plan and a 188KB scorecard, both reduced to ~1.2KB and then promoted over the live
		// copy, on a corpus with no version history). Nobody has ever meant it: `replace` is the mode
		// for a whole-body rewrite. Refuse, and say which mode they actually wanted.
		// The dangerous heading is the document's TITLE: the FIRST heading, whose section is therefore the
		// whole body. A LATER H1 that merely runs to EOF is a legitimate final section: replacing it drops
		// only that section, which is what the caller asked for. Guarding on `depth === 1 && spans-to-EOF`
		// alone would refuse that, and a guard that blocks real work gets disabled. [Devin, #284]
		if (idx === 0 && depth === 1 && endLine === lines.length) {
			throw new WholeBodyReplaceError(heading.text);
		}
		return [...lines.slice(0, headingLine + 1), ...contentLines, ...lines.slice(endLine)].join("\n");
	}
	// append_section
	return [...lines.slice(0, endLine), ...contentLines, ...lines.slice(endLine)].join("\n");
}
