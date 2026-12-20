/*
 * Topic file shape (C14):
 *
 *   ---
 *   title: Billing Sync Regroup
 *   docs:
 *     - _global/acme/.../2026-05-07-billing-sync-regroup-notes.md
 *   tickets:
 *     - ACME-101
 *     - ACME-102
 *   ---
 *   Free-form prose body.
 *
 * Topics are markdown files at `<aidbRoot>/_topics/<slug>.md`. The slug is
 * the filename stem; the title is whatever the YAML says (often the same
 * as the slug humanized).
 *
 * The parser is bespoke: we don't have a YAML dep and don't need one. It
 * supports the narrow subset above: top-level scalar `key: value` and
 * top-level list `key:\n  - item`. Anything more elaborate (nested maps,
 * inline arrays, quoted values with embedded colons) is out of scope.
 */

export interface ParsedTopic {
	slug: string;
	title: string;
	docs: string[];
	tickets: string[];
	/** Sparse-int sort key for C19 drag-reorder. `undefined` = unordered tail
	 *  (`(order ?? Infinity, slug asc)`). Step=100 by convention; lazy
	 *  rebalance triggers when adjacent gap drops below 2. */
	order?: number;
	/** C37: user-chosen palette key (e.g. "rose"). Resolves to a theme token
	 *  at render via `topicColorVar`; unknown/undefined falls back to the
	 *  default topic hue. Stored as an opaque string here so the parser stays
	 *  free of the UI palette. */
	color?: string;
	/** C70: archived topics are hidden from default views. */
	archived?: boolean;
	body: string;
	mtimeMs: number;
}

export interface TopicFrontmatter {
	title: string;
	docs: string[];
	tickets: string[];
	order?: number;
	color?: string;
	archived?: boolean;
}

const FRONTMATTER_DELIM = "---";

function stripQuotes(s: string): string {
	const t = s.trim();
	if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
		return t.slice(1, -1);
	}
	return t;
}

/**
 * Split a topic file into its frontmatter block and prose body. Returns
 * `{frontmatter: null, body: content}` when there's no `---\n...\n---`
 * preamble: the caller decides whether that's an error (file in `_topics/`
 * with no manifest is treated as malformed by the index).
 */
export function splitFrontmatter(content: string): {frontmatter: string | null; body: string} {
	if (!content.startsWith(`${FRONTMATTER_DELIM}\n`) && !content.startsWith(`${FRONTMATTER_DELIM}\r\n`)) {
		return {frontmatter: null, body: content};
	}
	const lines = content.split("\n");
	// First line is the opening `---`. Look for the closing `---`.
	let closeIdx = -1;
	for (let i = 1; i < lines.length; i++) {
		const trimmed = (lines[i] ?? "").trim();
		if (trimmed === FRONTMATTER_DELIM) {
			closeIdx = i;
			break;
		}
	}
	if (closeIdx === -1) return {frontmatter: null, body: content};
	const frontmatter = lines.slice(1, closeIdx).join("\n");
	const body = lines.slice(closeIdx + 1).join("\n").replace(/^\n+/, "");
	return {frontmatter, body};
}

/**
 * Parse the narrow-subset YAML frontmatter into `{title, docs, tickets}`.
 * Unknown keys are ignored. Missing keys produce safe defaults (empty
 * string / empty array): the caller validates as needed.
 */
export function parseFrontmatter(frontmatter: string): TopicFrontmatter {
	const out: TopicFrontmatter = {title: "", docs: [], tickets: []};
	const lines = frontmatter.split("\n");
	let listKey: keyof TopicFrontmatter | null = null;
	for (const raw of lines) {
		const line = raw.replace(/\s+$/, "");
		if (line.trim().length === 0) {
			listKey = null;
			continue;
		}
		const listItem = line.match(/^\s+-\s+(.*)$/);
		if (listItem && listKey) {
			const item = stripQuotes(listItem[1] ?? "");
			if (item.length > 0) {
				if (listKey === "docs") out.docs.push(item);
				else if (listKey === "tickets") out.tickets.push(item);
				// `title` is a scalar: list items under it are ignored by design.
			}
			continue;
		}
		const scalar = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
		if (!scalar) continue;
		const key = scalar[1] ?? "";
		const value = stripQuotes(scalar[2] ?? "");
		if (value.length > 0) {
			// Inline scalar value, e.g. `title: Billing Sync Regroup`.
			if (key === "title") {
				out.title = value;
			} else if (key === "order") {
				// C19: integer sort key. Guard NaN / non-finite → undefined so
				// a hand-edited garbage value doesn't pollute the sort.
				const parsed = Number(value);
				if (Number.isFinite(parsed)) out.order = parsed;
			} else if (key === "color") {
				// C37: opaque palette key. Validation/fallback lives in the
				// render-side resolver, not here.
				out.color = value;
			} else if (key === "archived") {
				// C70: binary archived flag. Only `true` → true; anything else → undefined.
				if (value === "true") out.archived = true;
			}
			listKey = null;
		} else {
			// Empty after the colon: next non-blank indented `-` lines belong
			// to this key.
			if (key === "docs" || key === "tickets") listKey = key;
			else listKey = null;
		}
	}
	return out;
}

/**
 * Top-level entry point used by the topic index. Returns `null` for
 * frontmatter-less files (the index logs and skips them rather than
 * surfacing a malformed topic).
 */
export function parseTopic(
	absPath: string,
	content: string,
	mtimeMs: number,
): ParsedTopic | null {
	const {frontmatter, body} = splitFrontmatter(content);
	if (frontmatter === null) return null;
	const fm = parseFrontmatter(frontmatter);
	const basename = absPath.split("/").pop() ?? absPath;
	const slug = basename.replace(/\.md$/i, "");
	return {
		slug,
		title: fm.title.length > 0 ? fm.title : slug,
		docs: fm.docs,
		tickets: fm.tickets.map((k) => k.toUpperCase()),
		...(fm.order !== undefined ? {order: fm.order} : {}),
		...(fm.color !== undefined ? {color: fm.color} : {}),
		...(fm.archived !== undefined ? {archived: fm.archived} : {}),
		body,
		mtimeMs,
	};
}
