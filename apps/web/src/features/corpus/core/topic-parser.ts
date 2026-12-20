export interface ParsedTopic {
	slug: string;
	title: string;
	docs: string[];
	tickets: string[];
	/** Sparse-int sort key for C19 drag-reorder. `undefined` = unordered tail
	 *  (`(order ?? Infinity, slug asc)`). Step=100 by convention; lazy
	 *  rebalance triggers when adjacent gap drops below 2. */
	order?: number;
	/** C37 : user-chosen palette key (e.g. "rose"). Resolves to a theme token
	 *  at render via `topicColorVar`; unknown/undefined falls back to the
	 *  default topic hue. Stored as an opaque string here so the parser stays
	 *  free of the UI palette. */
	color?: string;
	/** C70 : archived topics are hidden from default views. */
	archived?: boolean;
	body: string;
	mtimeMs: number;
}

const FRONTMATTER_DELIM = "---";

/**
 * Split a topic file into its frontmatter block and prose body. Returns
 * `{frontmatter: null, body: content}` when there's no `---\n...\n---`
 * preamble : the caller decides whether that's an error (file in `_topics/`
 * with no manifest is treated as malformed by the index).
 */
export function splitFrontmatter(content: string): {frontmatter: string | null; body: string} {
	if (!content.startsWith(`${FRONTMATTER_DELIM}\n`) && !content.startsWith(`${FRONTMATTER_DELIM}\r\n`)) {
		return {frontmatter: null, body: content};
	}
	const lines = content.split("\n");
	// First line is the opening `---`. Look for the closing `---`.
	let closeIdx = -1;
	for (let lineIndex = 1; lineIndex < lines.length; lineIndex++) {
		const trimmed = (lines[lineIndex] ?? "").trim();
		if (trimmed === FRONTMATTER_DELIM) {
			closeIdx = lineIndex;
			break;
		}
	}
	if (closeIdx === -1) return {frontmatter: null, body: content};
	const frontmatter = lines.slice(1, closeIdx).join("\n");
	const body = lines.slice(closeIdx + 1).join("\n").replace(/^\n+/, "");
	return {frontmatter, body};
}
