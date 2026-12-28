import type {ParsedDoc} from "./aidb-parser";

/*
 * C18.1a: Obsidian-style `[[wikilink]]` parsing + vault resolution +
 * a backlink reverse index. Pure (no React/DOM/Tauri) so the resolution
 * rules, the actual risk surface, are unit-tested; the remark plugin
 * and the reader pane that consume this are the thin manual-smoke layer.
 *
 * Resolution rules (from the 2026-05-16 options-analysis design
 * contract, "Wikilinks and Aliases" / "Wikilink Resolution and
 * Backlinks"): case-insensitive; space/underscore/hyphen are
 * equivalent; try an exact path match first, then filename, then the
 * doc's H1 title; ambiguous targets resolve deterministically (shortest
 * path, then lexical) and are flagged; unresolved targets are not
 * dropped: the caller renders them as a muted non-link.
 */

// [[ target (#subpath)? (|alias)? ]]: target excludes ] | #,
// subpath excludes ] |, alias excludes ]. The target is `*` (not `+`)
// so an intra-doc heading link `[[#Heading]]` / `[[#Heading|alias]]`
// (empty target, subpath only: Obsidian's same-note link) parses;
// splitWikilinks then rejects an empty match (no target AND no
// subpath, e.g. `[[]]` / `[[|x]]`). Global; callers clone it so
// lastIndex never leaks between calls.
export const WIKILINK_RE = /\[\[([^\]|#]*)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/;

export interface WikilinkToken {
	/** Full matched source, e.g. `[[Foo#Bar|baz]]`: kept for round-trip. */
	raw: string;
	/** Link target as typed (path / filename / title), trimmed. */
	target: string;
	/** Optional `#heading` or `#^block` subpath, trimmed (no leading #).
	 *  Explicitly `| undefined` so the builder may set the key to undefined under
	 *  exactOptionalPropertyTypes (the established token shape: always all keys). */
	subpath?: string | undefined;
	/** Optional display alias after `|`, trimmed. (See `subpath` re: `| undefined`.) */
	alias?: string | undefined;
}

export type WikilinkPiece =
	| {type: "text"; value: string}
	| {type: "wikilink"; token: WikilinkToken};

/**
 * Split a plain string into ordered text / wikilink pieces. Used both by
 * the remark plugin (per text node) and the backlink scan (per body).
 */
export function splitWikilinks(value: string): WikilinkPiece[] {
	const out: WikilinkPiece[] = [];
	const re = new RegExp(WIKILINK_RE.source, "g");
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(value)) !== null) {
		if (m.index > last) {
			out.push({type: "text", value: value.slice(last, m.index)});
		}
		// Group 1 is `*` (always participates when the pattern matches), so it's
		// a string; `?? ""` satisfies noUncheckedIndexedAccess without a `!`.
		const target = (m[1] ?? "").trim();
		const subpath = m[2]?.trim();
		const alias = m[3]?.trim();
		if (target === "" && !subpath) {
			// `[[]]` / `[[|alias]]`: neither a doc target nor a heading.
			// Not a link; keep the literal source so it round-trips.
			out.push({type: "text", value: m[0]});
		} else {
			out.push({
				type: "wikilink",
				token: {
					raw: m[0],
					target,
					subpath: subpath ? subpath : undefined,
					alias: alias ? alias : undefined,
				},
			});
		}
		last = m.index + m[0].length;
		// Zero-length guard (defensive: the pattern always consumes ≥4).
		if (m[0].length === 0) re.lastIndex++;
	}
	if (last < value.length) {
		out.push({type: "text", value: value.slice(last)});
	}
	return out;
}

function stem(basename: string): string {
	return basename.replace(/\.md$/i, "");
}

/** Filename / title key: case-insensitive, space≈underscore≈hyphen. */
function normName(s: string): string {
	return s
		.toLowerCase()
		.replace(/\.md$/i, "")
		.replace(/[\s_-]+/g, " ")
		.trim();
}

/** Like normName() but keeps `/` separators. */
function normPath(s: string): string {
	return s
		.toLowerCase()
		.replace(/\.md$/i, "")
		.replace(/^\.\/+/, "")
		.split("/")
		.map((seg) => seg.replace(/[\s_-]+/g, " ").trim())
		.filter((seg) => seg !== "")
		.join("/");
}

export interface WikiResolution {
	/** Root-relative path of the resolved doc (canonical = ParsedDoc.path). */
	path: string;
	/** True when ≥2 docs matched at the winning tier (deterministic pick). */
	ambiguous: boolean;
}

export interface WikiResolver {
	resolve(target: string): WikiResolution | null;
}

function pushUniq(map: Map<string, string[]>, key: string, relPath: string) {
	if (!key) return;
	const list = map.get(key);
	if (!list) {
		map.set(key, [relPath]);
		return;
	}
	if (!list.includes(relPath)) list.push(relPath);
}

function pick(list: string[] | undefined): WikiResolution | null {
	if (!list || list.length === 0) return null;
	const sorted = [...list].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
	const [first] = sorted;
	if (first === undefined) return null;
	return {path: first, ambiguous: list.length > 1};
}

/**
 * Build a resolver over the current doc set. Three tiers, tried in
 * order: full relative path → filename stem → H1 title.
 */
export function buildWikiResolver(docs: readonly ParsedDoc[]): WikiResolver {
	const pathMap = new Map<string, string[]>();
	const nameMap = new Map<string, string[]>();
	const titleMap = new Map<string, string[]>();
	for (const d of docs) {
		pushUniq(pathMap, normPath(d.path), d.path);
		pushUniq(nameMap, normName(stem(d.basename)), d.path);
		if (d.h1) pushUniq(titleMap, normName(d.h1), d.path);
	}
	return {
		resolve(target: string): WikiResolution | null {
			const t = target.trim();
			if (t === "") return null;
			return (
				pick(pathMap.get(normPath(t))) ??
				pick(nameMap.get(normName(t))) ??
				pick(titleMap.get(normName(t))) ??
				null
			);
		},
	};
}

/** Inline `` `code` `` and fenced ```code``` stripped so a `[[x]]` shown
 *  as a code sample doesn't manufacture a phantom backlink. The remark
 *  plugin skips code nodes structurally; this is the index's equivalent. */
function stripCode(body: string): string {
	return body.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

/**
 * Reverse index: resolved-target rel-path → sorted list of doc rel-paths
 * that link to it. Self-links and unresolved targets are excluded.
 * `bodies` is absolute-path-keyed (the established aidb-index contract);
 * callers pass `aidbRoot` to rebuild the absolute key.
 */
export function buildBacklinkIndex(
	docs: readonly ParsedDoc[],
	bodies: ReadonlyMap<string, string>,
	aidbRoot: string,
): Map<string, string[]> {
	const scan = backlinkScan(docs, bodies, aidbRoot);
	for (;;) {
		const step = scan.next();
		if (step.done) return step.value;
	}
}

const BACKLINK_BATCH_DOCS = 64;

/** `buildBacklinkIndex` with a `yield` between batches of documents. */
export function* backlinkScan(
	docs: readonly ParsedDoc[],
	bodies: ReadonlyMap<string, string>,
	aidbRoot: string,
): Generator<void, Map<string, string[]>, void> {
	const resolver = buildWikiResolver(docs);
	const rev = new Map<string, Set<string>>();
	for (const [position, d] of docs.entries()) {
		if (position % BACKLINK_BATCH_DOCS === BACKLINK_BATCH_DOCS - 1) yield;
		const body = bodies.get(`${aidbRoot}/${d.path}`);
		if (!body) continue;
		for (const piece of splitWikilinks(stripCode(body))) {
			if (piece.type !== "wikilink") continue;
			const r = resolver.resolve(piece.token.target);
			if (!r) continue;
			if (r.path === d.path) continue;
			let set = rev.get(r.path);
			if (!set) {
				set = new Set();
				rev.set(r.path, set);
			}
			set.add(d.path);
		}
	}
	const out = new Map<string, string[]>();
	for (const [target, sources] of rev) {
		out.set(target, [...sources].sort());
	}
	return out;
}
