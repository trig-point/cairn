import type {ParsedTopic} from "./topic-parser";

/*
 * Topic-file writer (C14b). Counterpart to topic-parser.ts: takes the
 * narrow-subset model {title, docs, tickets} + a prose body and renders a
 * markdown file that round-trips back through `parseTopic`.
 *
 * Deliberate limitation: only `title` / `docs` / `tickets` are modelled, so
 * any *other* frontmatter key a user hand-added (or YAML comments, or key
 * ordering) is dropped on the next programmatic write. That's the whole
 * documented topic spec: single-user tool, the trade is "manifests get
 * normalised" for "writer stays a pure function we can test". If the spec
 * grows, this is the place to widen it.
 *
 * The serialiser quotes a value only when the parser's narrow grammar would
 * otherwise mis-read it. `stripQuotes` over there slices the first/last
 * char without unescaping, so we never emit a backslash escape: if a value
 * contains a double quote we fall back to single quotes (and vice-versa).
 * Realistically titles and AIDB paths contain neither.
 */

const SPECIAL_LEADING = new Set([
	"-",
	"?",
	":",
	"[",
	"]",
	"{",
	"}",
	"#",
	"&",
	"*",
	"!",
	"|",
	">",
	"'",
	'"',
	"%",
	"@",
	"`",
]);

function needsQuoting(value: string): boolean {
	if (value.length === 0) return true;
	if (value !== value.trim()) return true; // leading/trailing whitespace
	if (SPECIAL_LEADING.has(value[0]!)) return true;
	if (value.includes("#")) return true; // would start a comment to a stricter parser
	if (/:\s/.test(value)) return true; // `key: value`-looking
	return false;
}

function quoteScalar(value: string): string {
	if (!needsQuoting(value)) return value;
	if (!value.includes('"')) return `"${value}"`;
	if (!value.includes("'")) return `'${value}'`;
	// Both quote chars present: extraordinarily unlikely for a topic title
	// or path. Double-quote and accept that a re-parse keeps the inner `"`s;
	// the file is still human-readable and the user can fix it by hand.
	return `"${value}"`;
}

export interface TopicManifest {
	title: string;
	docs: string[];
	tickets: string[];
	/** C19 sparse-int sort key. Omitted from output when undefined so existing
	 *  topics that haven't been reordered stay clean (no migration needed). */
	order?: number;
	/** C37 user-chosen palette key. Omitted when undefined so an uncolored
	 *  topic stays clean. MUST be carried through every write path or it gets
	 *  silently stripped (the modelled-fields trap this file documents). */
	color?: string;
	/** C70 archived flag. Omitted when undefined/false so an unarchived topic stays clean. */
	archived?: boolean;
}

/**
 * Render a topic file: frontmatter block (always emits `title:` / `docs:` /
 * `tickets:` headers, even when a list is empty, so a hand-editor sees where
 * to add entries) followed by the prose body. The body's leading newlines
 * and trailing whitespace are normalised: `splitFrontmatter` strips leading
 * newlines on read anyway, so this just keeps writes idempotent.
 */
export function serializeTopicFile(manifest: TopicManifest, body: string): string {
	const lines: string[] = ["---", `title: ${quoteScalar(manifest.title)}`];
	// `order` lands between `title` and `docs:` when present. Omitted entirely
	// when undefined so the first-ever reorder doesn't trigger a no-op rewrite
	// of every existing topic (Codex pushed back against the canvas's mass-
	// migrate-on-first-drop verdict for this exact reason).
	if (manifest.order !== undefined && Number.isFinite(manifest.order)) {
		lines.push(`order: ${manifest.order}`);
	}
	// C37 color sits next to the other scalar metadata, before the lists.
	if (manifest.color !== undefined && manifest.color.length > 0) {
		lines.push(`color: ${quoteScalar(manifest.color)}`);
	}
	// C70 archived sits with the other scalar metadata, before the lists.
	if (manifest.archived === true) {
		lines.push("archived: true");
	}
	lines.push("docs:");
	for (const docPath of manifest.docs) lines.push(`  - ${quoteScalar(docPath)}`);
	lines.push("tickets:");
	for (const ticketKey of manifest.tickets) lines.push(`  - ${quoteScalar(ticketKey)}`);
	lines.push("---");
	const frontmatter = `${lines.join("\n")}\n`;
	const trimmedBody = body.replace(/^\n+/, "").replace(/\s+$/, "");
	return trimmedBody.length > 0 ? `${frontmatter}\n${trimmedBody}\n` : frontmatter;
}

export function addDocPath(topic: ParsedTopic, docPath: string): ParsedTopic {
	const path = docPath.trim();
	if (path.length === 0 || topic.docs.includes(path)) return topic;
	return {...topic, docs: [...topic.docs, path]};
}

// ---- slugs ----

/**
 * Derive a filesystem-safe slug from a free-text title. Lowercase, ASCII
 * word chars only, runs of whitespace / underscores collapse to a single
 * dash, leading/trailing dashes trimmed. Returns "" when nothing survives
 * (e.g. a title that's all punctuation): the caller should treat "" as
 * "needs a manual slug".
 */
export function slugify(title: string): string {
	return title
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^\w\s-]/g, "")
		.trim()
		.replace(/[\s_]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** A slug is valid if it's the kind of thing `slugify` produces and is safe as a filename stem. */
export function isValidSlug(slug: string): boolean {
	return /^[a-z0-9][a-z0-9-]*$/.test(slug);
}
