/*
 * Heading-aligned chunks for hybrid search (CAI-2373, openspec aidb-hybrid-search D4).
 *
 * Sections are cut on fence-aware ATX headings (@cairn/core `scanHeadings`, as `chunk.ts` uses).
 * A section whose rendered text exceeds the target is split into windows of at most the target,
 * preferring paragraph then line boundaries, with 15 percent of the target overlapping between
 * consecutive windows. A line is broken into words when keeping it whole would lose that overlap
 * or leave a window under half full. Every chunk's rendered text is its context header plus its section text;
 * later tasks embed, keyword-index and hash that rendered text, so `renderChunkHeader` is a contract.
 *
 * `splitFrontmatter` strips frontmatter (as in `chunkDoc`), after one leading byte-order mark, and
 * only its `title` is read. Staging control keys (`inbox_op`, `base_sha256` and the rest) are never
 * chunked, so a staged copy and its promoted form produce identical chunks. If an opening `---`
 * has no closing fence, `splitFrontmatter` treats the whole file as body (as for `chunkDoc`), so
 * those lines are chunked as text.
 *
 * `chunk.ts` stays as it is: the similarity tools depend on its output unchanged (D11).
 */
import {extractH1, parseFrontmatter, scanHeadings, splitFrontmatter, type HeadingScan} from "@cairn/core";

// Bump on any change to chunk boundaries, the header format or the rendered text; indexed chunks under another version are rebuilt.
export const SEARCH_CHUNKER_VERSION = "search-chunks/1";

const OVERLAP_FRACTION = 0.15;
const PARAGRAPH_CUT_MIN_FILL = 0.5;
// Upper bound on characters scanned per token when cutting an unbroken run; a cut shorter than the maximum is still valid.
const CUT_SCAN_CHARS_PER_TOKEN = 16;
// A merging tokenizer merges inside a token, so a prefix that fits is looked for in the first token's first characters only.
const FIRST_TOKEN_SCAN_CHARS = 64;

/**
 * Counts tokens the way the embedding model will. The chunker never tokenizes on its own.
 *
 * Contract: one token spans at most 64 UTF-16 code units after its first character. When a single
 * character does not fit beside the header, the chunker looks for a fitting prefix only within that
 * span; a longer token is emitted as a chunk flagged `oversize`, never silently exceeding the target.
 */
export interface TokenCounter {
	countTokens(text: string): number;
}

/** Half-open character range `[start, end)` in the raw document, frontmatter included in the offsets. */
export interface CharRange {
	start: number;
	end: number;
}

export interface SearchChunk {
	/** 0-based position of the chunk in its document. */
	ordinal: number;
	/** Heading texts from the outermost ancestor down to the chunk's section; empty before the first heading. */
	headingChain: readonly string[];
	/** The whole section's range, shared by every window cut from that section. */
	sectionRange: CharRange;
	/** This chunk's own range; `text` is exactly `content.slice(textRange.start, textRange.end)`. */
	textRange: CharRange;
	text: string;
	/** `renderChunkHeader(...)`, a blank line, then `text`. */
	rendered: string;
	/** `countTokens(rendered)`. */
	tokenCount: number;
	/** True only when a single unsplittable token, with the header, still exceeds the target. */
	oversize: boolean;
}

export type SearchChunkResult =
	| {status: "chunked"; title: string | null; chunks: readonly SearchChunk[]}
	| {status: "empty"; reason: "empty-document" | "frontmatter-only"; chunks: readonly []};

export interface SearchChunkInput {
	/** Corpus-relative path, rendered verbatim in the header. */
	path: string;
	/** Raw document content, frontmatter included. */
	content: string;
	tokenizer: TokenCounter;
	/** Maximum rendered tokens per chunk, header included. */
	targetTokens: number;
}

/**
 * The context header that opens every chunk's rendered text:
 *
 *     Path: <corpus-relative path>
 *     Title: <frontmatter title, else the first H1>    (omitted when there is neither)
 *     Section: <heading> > <heading> > <heading>       (omitted before the first heading)
 *
 * The rendered text is this header, one blank line, then the section text. Changing the format
 * changes every chunk hash, so it requires a `SEARCH_CHUNKER_VERSION` bump.
 */
export function renderChunkHeader(path: string, title: string | null, headingChain: readonly string[]): string {
	const lines = [`Path: ${path}`];
	if (title !== null) lines.push(`Title: ${title}`);
	if (headingChain.length > 0) lines.push(`Section: ${headingChain.join(" > ")}`);
	return lines.join("\n");
}

/**
 * Cut one document into search chunks. A document whose body is empty or whitespace returns
 * `status: "empty"` with zero chunks; a `"chunked"` result always holds at least one chunk.
 * Throws `RangeError` when `targetTokens` is not a positive integer, or when a section's context
 * header fills the target by itself.
 */
export function chunkForSearch(input: SearchChunkInput): SearchChunkResult {
	const {path, content, tokenizer, targetTokens} = input;
	if (!Number.isInteger(targetTokens) || targetTokens <= 0) {
		throw new RangeError(`targetTokens must be a positive integer, got ${targetTokens}`);
	}
	const byteOrderMarkLength = content.startsWith("\uFEFF") ? 1 : 0;
	const {frontmatter, body} = splitFrontmatter(content.slice(byteOrderMarkLength));
	if (body.trim() === "") {
		return {status: "empty", reason: frontmatter === null ? "empty-document" : "frontmatter-only", chunks: []};
	}
	const title = documentTitle(frontmatter, body);
	const overlapTokens = Math.round(targetTokens * OVERLAP_FRACTION);
	const chunks: SearchChunk[] = [];
	// `splitFrontmatter` returns a suffix of the content, so body offsets map back by this shift.
	for (const section of splitSections(content, content.length - body.length)) {
		const header = renderChunkHeader(path, title, section.headingChain);
		const headerTokens = tokenizer.countTokens(renderText(header, ""));
		if (headerTokens >= targetTokens) {
			throw new RangeError(`targetTokens ${targetTokens} leaves no room after the ${headerTokens}-token context header of ${path}`);
		}
		const context: WindowContext = {
			raw: content,
			tokenizer,
			target: targetTokens,
			header,
			budget: targetTokens - headerTokens,
			overlapTokens,
			maxPiece: Math.max(1, overlapTokens),
		};
		for (const window of windowSection(context, sectionUnits(context, section))) {
			chunks.push({
				ordinal: chunks.length,
				headingChain: section.headingChain,
				sectionRange: {start: section.start, end: section.end},
				...window,
			});
		}
	}
	return {status: "chunked", title, chunks};
}

interface Section extends CharRange {
	headingChain: readonly string[];
}

interface WindowContext {
	raw: string;
	tokenizer: TokenCounter;
	target: number;
	header: string;
	/** Target minus the header's tokens; an estimate, since token counts need not add up. */
	budget: number;
	overlapTokens: number;
	/** Largest token count of one piece when an oversize line is cut below line level. */
	maxPiece: number;
}

interface Unit extends CharRange {
	tokens: number;
	blank: boolean;
	/** A whole non-blank line, which the overlap walk may still break into words. */
	splittable: boolean;
}

type ChunkWindow = Omit<SearchChunk, "ordinal" | "headingChain" | "sectionRange">;

function documentTitle(frontmatter: string | null, body: string): string | null {
	const frontmatterTitle = frontmatter === null ? "" : parseFrontmatter(frontmatter).title.trim();
	if (frontmatterTitle !== "") return frontmatterTitle;
	const h1 = extractH1(body)?.trim() ?? "";
	return h1 === "" ? null : h1;
}

function renderText(header: string, text: string): string {
	return `${header}\n\n${text}`;
}

function trimRange(raw: string, start: number, end: number): CharRange | null {
	let trimmedStart = start;
	while (trimmedStart < end && /\s/.test(raw.charAt(trimmedStart))) trimmedStart++;
	let trimmedEnd = end;
	while (trimmedEnd > trimmedStart && /\s/.test(raw.charAt(trimmedEnd - 1))) trimmedEnd--;
	return trimmedStart < trimmedEnd ? {start: trimmedStart, end: trimmedEnd} : null;
}

function lineStartOffsets(text: string): number[] {
	const starts = [0];
	for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
	return starts;
}

/** Each heading starts a section running to the next heading; text before the first heading is a section with no chain. */
function splitSections(raw: string, bodyStart: number): Section[] {
	const body = raw.slice(bodyStart);
	const lineStarts = lineStartOffsets(body);
	const headings = scanHeadings(body);
	const offsetOfLine = (line: number | undefined): number =>
		bodyStart + (line === undefined ? body.length : (lineStarts[line] ?? body.length));
	const sections: Section[] = [];
	const pushSection = (start: number, end: number, headingChain: readonly string[]): void => {
		const range = trimRange(raw, start, end);
		if (range !== null) sections.push({...range, headingChain});
	};
	pushSection(bodyStart, offsetOfLine(headings[0]?.line), []);
	const openHeadings: HeadingScan[] = [];
	headings.forEach((heading, index) => {
		while ((openHeadings.at(-1)?.depth ?? 0) >= heading.depth) openHeadings.pop();
		openHeadings.push(heading);
		pushSection(offsetOfLine(heading.line), offsetOfLine(headings[index + 1]?.line), openHeadings.map((open) => open.text));
	});
	return sections;
}

/** Lines are the default unit; a line too long for one window is broken into words, and an oversize word into pieces. */
function sectionUnits(context: WindowContext, section: Section): Unit[] {
	const {raw, tokenizer} = context;
	const units: Unit[] = [];
	let start = section.start;
	while (start < section.end) {
		const newline = raw.indexOf("\n", start);
		const end = newline < 0 || newline >= section.end ? section.end : newline + 1;
		const text = raw.slice(start, end);
		const tokens = tokenizer.countTokens(text);
		if (tokens > context.budget && text.trim() !== "") units.push(...wordUnits(context, start, end));
		else units.push({start, end, tokens, blank: text.trim() === "", splittable: text.trim() !== ""});
		start = end;
	}
	return units;
}

function wordUnits(context: WindowContext, start: number, end: number): Unit[] {
	const {raw, tokenizer} = context;
	const units: Unit[] = [];
	// The first word absorbs the line's leading whitespace and each word its trailing whitespace, so units tile the line.
	let cursor = start;
	for (const match of raw.slice(start, end).matchAll(/\S+\s*/g)) {
		const wordEnd = start + match.index + match[0].length;
		const tokens = tokenizer.countTokens(raw.slice(cursor, wordEnd));
		if (tokens > context.maxPiece) units.push(...pieceUnits(context, cursor, wordEnd));
		else units.push({start: cursor, end: wordEnd, tokens, blank: false, splittable: false});
		cursor = wordEnd;
	}
	return units;
}

function pieceUnits(context: WindowContext, start: number, end: number): Unit[] {
	const {raw, tokenizer, maxPiece} = context;
	const units: Unit[] = [];
	let cursor = start;
	while (cursor < end) {
		const pieceStart = cursor;
		const scanEnd = snapToCodePoint(raw, Math.min(end, pieceStart + maxPiece * CUT_SCAN_CHARS_PER_TOKEN));
		const cut = largestPrefixEnd(raw, codePointEnd(raw, pieceStart), scanEnd, (candidate) =>
			tokenizer.countTokens(raw.slice(pieceStart, candidate)) <= maxPiece,
		);
		units.push({start: pieceStart, end: cut, tokens: tokenizer.countTokens(raw.slice(pieceStart, cut)), blank: false, splittable: false});
		cursor = cut;
	}
	return units;
}

function codePointEnd(raw: string, index: number): number {
	return index + ((raw.codePointAt(index) ?? 0) > 0xffff ? 2 : 1);
}

function snapToCodePoint(raw: string, index: number): number {
	const before = raw.charCodeAt(index - 1);
	return index > 0 && index < raw.length && before >= 0xd800 && before <= 0xdbff ? index - 1 : index;
}

/** Largest end in `[floor, ceiling]` that `fits`, assuming `fits` holds up to some point and fails after it; `floor` when none fits. */
function largestPrefixEnd(raw: string, floor: number, ceiling: number, fits: (end: number) => boolean): number {
	if (ceiling <= floor || fits(ceiling)) return Math.max(floor, ceiling);
	let good = floor;
	let bad = ceiling;
	while (bad - good > 1) {
		const middle = Math.floor((good + bad) / 2);
		if (fits(middle)) good = middle;
		else bad = middle;
	}
	return Math.max(floor, snapToCodePoint(raw, good));
}

function renderedTokens(context: WindowContext, start: number, end: number): number {
	const range = trimRange(context.raw, start, end);
	const text = range === null ? "" : context.raw.slice(range.start, range.end);
	return context.tokenizer.countTokens(renderText(context.header, text));
}

/** Windows of consecutive units; each window after the first starts inside the previous one's last 15 percent. */
function windowSection(context: WindowContext, units: Unit[]): ChunkWindow[] {
	const windows: ChunkWindow[] = [];
	let first = 0;
	let covered = 0;
	while (covered < units.length) {
		let end = windowEnd(context, units, first);
		// The overlap left no room for a new unit, so this window restarts without overlap.
		if (end <= covered) end = windowEnd(context, units, (first = covered));
		const window = toChunkWindow(context, units, first, end);
		if (window !== null) windows.push(window);
		if (end >= units.length) break;
		const next = overlapStart(context, units, first, end);
		first = next.start;
		covered = next.end;
	}
	return windows;
}

/** End index of the window starting at `first`; may split units in place. */
function windowEnd(context: WindowContext, units: Unit[], first: number): number {
	let end = greedyEnd(context, units, first);
	while (end > first + 1 && renderedTokens(context, unitAt(units, first).start, unitAt(units, end - 1).end) > context.target) end--;
	const firstUnit = unitAt(units, first);
	if (end === first + 1 && renderedTokens(context, firstUnit.start, firstUnit.end) > context.target) {
		splitToFit(context, units, first);
		return end;
	}
	return end < units.length ? paragraphCut(units, first, end) : end;
}

/** Take units while the estimate fits the budget; a long line that would leave the window under half full is taken word by word. */
function greedyEnd(context: WindowContext, units: Unit[], first: number): number {
	let end = first + 1;
	let estimate = unitAt(units, first).tokens;
	for (let next = units[end]; next !== undefined; next = units[end]) {
		if (estimate + next.tokens <= context.budget) {
			estimate += next.tokens;
			end++;
		} else if (next.splittable && estimate < context.budget * PARAGRAPH_CUT_MIN_FILL) {
			units.splice(end, 1, ...wordUnits(context, next.start, next.end));
		} else {
			break;
		}
	}
	return end;
}

function unitAt(units: readonly Unit[], index: number): Unit {
	const unit = units[index];
	if (unit === undefined) throw new RangeError(`unit index ${index} out of range`);
	return unit;
}

/** Replace `units[index]` with the largest prefix that fits the target, or its first token when nothing fits, plus the rest. */
function splitToFit(context: WindowContext, units: Unit[], index: number): void {
	const {raw, tokenizer} = context;
	const unit = unitAt(units, index);
	const range = trimRange(raw, unit.start, unit.end);
	if (range === null) return;
	const firstCodePointEnd = codePointEnd(raw, range.start);
	let cut: number;
	if (renderedTokens(context, unit.start, firstCodePointEnd) <= context.target) {
		cut = largestPrefixEnd(raw, firstCodePointEnd, unit.end, (candidate) => renderedTokens(context, unit.start, candidate) <= context.target);
	} else {
		// The first code point does not fit; take the first token (the longest prefix costing no more than it), or a
		// multi-code-point prefix of it that fits, since a merging tokenizer can count a longer string as less.
		const firstTokenCount = tokenizer.countTokens(raw.slice(range.start, firstCodePointEnd));
		const firstTokenEnd = largestPrefixEnd(raw, firstCodePointEnd, unit.end, (candidate) => tokenizer.countTokens(raw.slice(range.start, candidate)) <= firstTokenCount);
		cut = longestFittingPrefix(context, unit.start, firstCodePointEnd, firstTokenEnd) ?? firstTokenEnd;
	}
	if (cut >= unit.end) return;
	const head = {start: unit.start, end: cut};
	const tail = {start: cut, end: unit.end};
	units.splice(
		index,
		1,
		{...head, tokens: tokenizer.countTokens(raw.slice(head.start, head.end)), blank: false, splittable: false},
		{...tail, tokens: tokenizer.countTokens(raw.slice(tail.start, tail.end)), blank: raw.slice(tail.start, tail.end).trim() === "", splittable: false},
	);
}

/** Longest prefix of the unit at `start` ending on a code point in `(floor, ceiling]`, within FIRST_TOKEN_SCAN_CHARS of
 *  `floor`, that fits the target; checked one boundary at a time because a merging tokenizer's counts need not grow. */
function longestFittingPrefix(context: WindowContext, start: number, floor: number, ceiling: number): number | null {
	const scanCeiling = Math.min(ceiling, floor + FIRST_TOKEN_SCAN_CHARS);
	let longest: number | null = null;
	for (let end = codePointEnd(context.raw, floor); end <= scanCeiling; end = codePointEnd(context.raw, end)) {
		if (renderedTokens(context, start, end) <= context.target) longest = end;
	}
	return longest;
}

/** Pull a full window's end back to just after a blank line, unless that drops it below half its tokens. */
function paragraphCut(units: readonly Unit[], first: number, end: number): number {
	if (unitAt(units, end - 1).blank) return end;
	let total = 0;
	for (let index = first; index < end; index++) total += unitAt(units, index).tokens;
	let prefix = total;
	for (let cut = end - 1; cut > first; cut--) {
		prefix -= unitAt(units, cut).tokens;
		if (prefix < total * PARAGRAPH_CUT_MIN_FILL) break;
		if (unitAt(units, cut - 1).blank) return cut;
	}
	return end;
}

/** Start of the next window, walking back from `end` within `overlapTokens`. A line that would overshoot is
 *  broken into words in place, so `end` comes back shifted; `units[first]` is never taken whole. */
function overlapStart(context: WindowContext, units: Unit[], first: number, end: number): {start: number; end: number} {
	let start = end;
	let shiftedEnd = end;
	let overlap = 0;
	while (start - 1 >= first && overlap < context.overlapTokens) {
		const unit = unitAt(units, start - 1);
		const fits = overlap + unit.tokens <= context.overlapTokens;
		if (!fits && unit.splittable) {
			const words = wordUnits(context, unit.start, unit.end);
			units.splice(start - 1, 1, ...words);
			start += words.length - 1;
			shiftedEnd += words.length - 1;
			continue;
		}
		if (!fits || start - 1 === first) break;
		start--;
		overlap += unit.tokens;
	}
	return {start, end: shiftedEnd};
}

function toChunkWindow(context: WindowContext, units: readonly Unit[], first: number, end: number): ChunkWindow | null {
	const range = trimRange(context.raw, unitAt(units, first).start, unitAt(units, end - 1).end);
	if (range === null) return null;
	const text = context.raw.slice(range.start, range.end);
	const rendered = renderText(context.header, text);
	const tokenCount = context.tokenizer.countTokens(rendered);
	return {textRange: range, text, rendered, tokenCount, oversize: tokenCount > context.target};
}
