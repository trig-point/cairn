import type {ParsedDoc} from "./aidb-parser.ts";

/*
 * C18.1a : Obsidian-style `[[wikilink]]` parsing + vault resolution +
 * a backlink reverse index. Pure (no React/DOM/Tauri) so the resolution
 * rules : the actual risk surface : are unit-tested; the remark plugin
 * and the reader pane that consume this are the thin manual-smoke layer.
 *
 * Resolution rules (from the 2026-05-16 options-analysis design
 * contract, "Wikilinks and Aliases" / "Wikilink Resolution and
 * Backlinks"): case-insensitive; space/underscore/hyphen are
 * equivalent; try an exact path match first, then filename, then the
 * doc's H1 title; ambiguous targets resolve deterministically (shortest
 * path, then lexical) and are flagged; unresolved targets are not
 * dropped : the caller renders them as a muted non-link.
 */

// [[ target (#subpath)? (|alias)? ]] : target excludes ] | #,
// subpath excludes ] |, alias excludes ]. The target is `*` (not `+`)
// so an intra-doc heading link `[[#Heading]]` / `[[#Heading|alias]]`
// (empty target, subpath only : Obsidian's same-note link) parses;
// splitWikilinks then rejects an empty match (no target AND no
// subpath, e.g. `[[]]` / `[[|x]]`). Global; callers clone it so
// lastIndex never leaks between calls.
const WIKILINK_RE = /\[\[([^\]|#]*)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/;

export interface WikilinkToken {
	/** Full matched source, e.g. `[[Foo#Bar|baz]]` : kept for round-trip. */
	raw: string;
	/** Link target as typed (path / filename / title), trimmed. */
	target: string;
	/** Optional `#heading` or `#^block` subpath, trimmed (no leading #).
	 *  Explicitly `| undefined` so the builder may set the key to undefined under
	 *  exactOptionalPropertyTypes (the established token shape : always all keys). */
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
	let match: RegExpExecArray | null;
	while ((match = re.exec(value)) !== null) {
		if (match.index > last) {
			out.push({type: "text", value: value.slice(last, match.index)});
		}
		// Group 1 is `*` (always participates when the pattern matches), so it's
		// a string; `?? ""` satisfies noUncheckedIndexedAccess without a `!`.
		const target = (match[1] ?? "").trim();
		const subpath = match[2]?.trim();
		const alias = match[3]?.trim();
		if (target === "" && !subpath) {
			// `[[]]` / `[[|alias]]` : neither a doc target nor a heading.
			// Not a link; keep the literal source so it round-trips.
			out.push({type: "text", value: match[0]});
		} else {
			out.push({
				type: "wikilink",
				token: {
					raw: match[0],
					target,
					subpath: subpath ? subpath : undefined,
					alias: alias ? alias : undefined,
				},
			});
		}
		last = match.index + match[0].length;
		// Zero-length guard (defensive : the pattern always consumes ≥4).
		if (match[0].length === 0) re.lastIndex++;
	}
	if (last < value.length) {
		out.push({type: "text", value: value.slice(last)});
	}
	return out;
}

/** Empty target + a subpath = a link to a heading in the CURRENT doc
 *  (Obsidian `[[#Heading]]`), not a cross-doc link. */
export function isIntraDocWikilink(token: WikilinkToken): boolean {
	return token.target === "" && !!token.subpath;
}

/** The label a wikilink should render: alias if given; else the target
 *  (Obsidian shows `target`, not `target#Heading`); for an intra-doc
 *  link there is no target, so fall back to the heading text. */
export function wikilinkLabel(token: WikilinkToken): string {
	if (token.alias) return token.alias;
	if (token.target !== "") return token.target;
	return token.subpath ?? token.raw;
}

function stem(basename: string): string {
	return basename.replace(/\.md$/i, "");
}

/** Filename / title key: case-insensitive, space≈underscore≈hyphen. */
function normName(value: string): string {
	return value
		.toLowerCase()
		.replace(/\.md$/i, "")
		.replace(/[\s_-]+/g, " ")
		.trim();
}

/** Like normName() but keeps `/` separators. */
function normPath(value: string): string {
	return value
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
	const sorted = [...list].sort(
		(firstPath, secondPath) => firstPath.length - secondPath.length
			|| (firstPath < secondPath ? -1 : firstPath > secondPath ? 1 : 0),
	);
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
	for (const doc of docs) {
		pushUniq(pathMap, normPath(doc.path), doc.path);
		pushUniq(nameMap, normName(stem(doc.basename)), doc.path);
		if (doc.h1) pushUniq(titleMap, normName(doc.h1), doc.path);
	}
	return {
		resolve(target: string): WikiResolution | null {
			const trimmedTarget = target.trim();
			if (trimmedTarget === "") return null;
			return (
				pick(pathMap.get(normPath(trimmedTarget))) ??
				pick(nameMap.get(normName(trimmedTarget))) ??
				pick(titleMap.get(normName(trimmedTarget))) ??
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
	const resolver = buildWikiResolver(docs);
	const rev = new Map<string, Set<string>>();
	for (const doc of docs) {
		const bodyKey = `${aidbRoot}/${doc.path}`;
		// has() first: the web body map treats a missed get as a reader demand.
		if (!bodies.has(bodyKey)) continue;
		const body = bodies.get(bodyKey);
		if (!body) continue;
		for (const piece of splitWikilinks(stripCode(body))) {
			if (piece.type !== "wikilink") continue;
			const resolution = resolver.resolve(piece.token.target);
			if (!resolution) continue;
			if (resolution.path === doc.path) continue;
			let set = rev.get(resolution.path);
			if (!set) {
				set = new Set();
				rev.set(resolution.path, set);
			}
			set.add(doc.path);
		}
	}
	const out = new Map<string, string[]>();
	for (const [target, sources] of rev) {
		out.set(target, [...sources].sort());
	}
	return out;
}
