/*
 * @cairn/mcp: heading-aware Markdown chunking for dense retrieval (CAI-118b).
 *
 * The D1.0 spike (CAI-117) proved chunking is non-negotiable for dense
 * retrieval: a whole-doc single vector blurs the one passage that drives
 * relevance, losing to keyword; section-level chunks rescued it (related-docs
 * hit@5 0.36 → 0.47). This ports the spike's `chunk_doc` (spike/d1-rag/
 * chunked.py): strip frontmatter, split on headings, merge tiny sections up to
 * ~1500 chars, hard-split oversize ones, drop sub-120-char scraps, prepend the
 * doc H1 to each chunk for light "contextual chunking".
 *
 * One deliberate improvement over the spike: section boundaries come from
 * @cairn/core `scanHeadings` (the shared fence-aware ATX parser) instead of the
 * spike's naive `^#{1,6}\s` regex, so a `#` inside a fenced code block no longer
 * manufactures a bogus section break. Strictly cleaner chunks; the spike's
 * whole-doc-loses-to-chunks lesson is unaffected by the splitter nuance.
 */
import {extractH1, scanHeadings, splitFrontmatter} from "@cairn/core";

const MAX_CHARS = 1500;
const MIN_CHARS = 120;

/** Whole-doc passage for SEARCH retrieval. The spike measured whole-doc dense
 *  (h1 + content, model-truncated) at 0.89 hybrid MRR for search; chunked dense
 *  measured WORSE on the same eval (0.80 MRR, named@10 0.84: it adds max-pool
 *  noise and blurs the named-doc signal on title-overlap queries). So search
 *  embeds one whole-doc vector; `chunkDoc` below is retained for the discovery
 *  slice (CAI-120 related-docs), where chunking IS the lever. Mirrors embed.py:
 *  `(h1 + "\n") + body[:8000]` after canonicalizing staging content to its
 *  post-promotion form. */
export const EMBED_CHARS = 8000;

const STAGING_CONTROL_KEYS = new Set([
	"inbox_op",
	"updates_path",
	"base_sha256",
	"inbox_topics",
	"inbox_status",
	"inbox_status_clear",
]);

function canonicalEmbedContent(rawContent: string): string {
	const {frontmatter, body} = splitFrontmatter(rawContent);
	if (frontmatter === null) return rawContent;
	let hasStagingControls = false;
	const keptLines = frontmatter
		.split(/\r?\n/)
		.filter((line) => {
			const separatorIndex = line.indexOf(":");
			const key = separatorIndex < 0 ? "" : line.slice(0, separatorIndex).trim();
			const isStagingControl = STAGING_CONTROL_KEYS.has(key);
			if (isStagingControl) hasStagingControls = true;
			return !isStagingControl;
		});
	if (!hasStagingControls) return rawContent;
	const canonicalLines = keptLines.map((line) => /^trust:[ \t]*untrusted[ \t]*$/.test(line) ? "trust: trusted" : line);
	return `---\n${canonicalLines.join("\n")}\n---\n${body}`;
}

export function docEmbedText(rawContent: string, plainTextTitle?: string): string {
	if (plainTextTitle !== undefined) return `${plainTextTitle}\n${rawContent.slice(0, EMBED_CHARS)}`;
	const canonicalContent = canonicalEmbedContent(rawContent);
	const h1 = extractH1(canonicalContent);
	return (h1 ? `${h1}\n` : "") + canonicalContent.slice(0, EMBED_CHARS);
}

/** A clean leading snippet (frontmatter stripped) for a semantic-only search
 *  hit: what we show when there's no lexical token overlap to anchor on. */
export function docSnippetText(rawContent: string, plainText = false): string {
	const body = plainText ? rawContent : splitFrontmatter(rawContent).body;
	return body.trim().slice(0, 400);
}

/** Split a doc body into heading-anchored sections, then pack them into chunks.
 *  Returns chunk texts with the doc H1 prepended; never empty (a doc with no
 *  qualifying section falls back to its leading 1500 chars). */
export function chunkDoc(rawContent: string): string[] {
	const {body} = splitFrontmatter(rawContent);
	const h1 = extractH1(rawContent);
	const lines = body.split("\n");

	// Section boundaries = heading line indices (fence-aware). A pre-heading
	// preamble (lines before the first heading) is its own section.
	const headLines = scanHeadings(body).map((h) => h.line);
	const starts = headLines.length === 0 ? [0] : headLines[0] > 0 ? [0, ...headLines] : headLines;
	const sections: string[] = [];
	for (let i = 0; i < starts.length; i++) {
		const end = i + 1 < starts.length ? starts[i + 1] : lines.length;
		sections.push(lines.slice(starts[i], end).join("\n"));
	}

	// Pack: merge small adjacent sections up to MAX_CHARS; hard-split oversize.
	// Ported from chunked.py (ordering quirk on oversize sections preserved:
	// chunk order is irrelevant to max-pool cosine retrieval).
	const chunks: string[] = [];
	let buf = "";
	for (const raw of sections) {
		const s = raw.trim();
		if (s.length === 0) continue;
		if (s.length > MAX_CHARS) {
			for (let j = 0; j < s.length; j += MAX_CHARS) chunks.push(s.slice(j, j + MAX_CHARS));
		} else if (buf.length + s.length < MAX_CHARS) {
			buf = `${buf}\n\n${s}`.trim();
		} else {
			if (buf) chunks.push(buf);
			buf = s;
		}
	}
	if (buf) chunks.push(buf);

	let kept = chunks.filter((c) => c.length >= MIN_CHARS);
	if (kept.length === 0) kept = [body.slice(0, MAX_CHARS)];
	const prefix = h1 ? `${h1} \u2014 ` : "";
	return kept.map((c) => prefix + c);
}
