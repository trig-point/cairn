import GithubSlugger from "github-slugger";
import {
	isIntraDocWikilink,
	splitWikilinks,
	wikilinkLabel,
	type WikiResolution,
} from "./core/index.ts";

/*
 * C18.1a, a small remark plugin that turns `[[wikilink]]` runs inside
 * text nodes into links (resolved) or muted spans (unresolved). No new
 * dependency: we don't pull `remark-wiki-link` (its resolution model
 * isn't ours) and we don't pull `unist-util-visit` (a hand recursion
 * over `children` is enough and keeps the bundle flat per the C18
 * budget). The plugin only ever ADDS nodes from parsed text, it never
 * serialises back, so it cannot corrupt the on-disk Markdown (the whole
 * point of the view/edit split).
 *
 * Resolved target → an `<a>` whose href is the internal scheme
 * `aidb-doc:<encoded rel path>`; the MarkdownView anchor component
 * intercepts that scheme and routes it through the C18.0r reader
 * (`openReader`). The scheme is whitelisted in MarkdownView's
 * rehype-sanitize `protocols.href`, without that, sanitize would strip
 * the href and the link would go dead.
 */

export const WIKILINK_INTERNAL_SCHEME = "aidb-doc:";

// Minimal mdast shape: typing @types/mdast isn't a dep and react-markdown's
// plugin types are looser than this anyway (MarkdownView casts them).
interface MdNode {
	type: string;
	value?: string;
	children?: MdNode[];
	url?: string;
	title?: string | null;
	data?: {hName?: string; hProperties?: Record<string, unknown>};
}

type Resolve = (target: string) => WikiResolution | null;

function resolvedLinkNode(label: string, res: WikiResolution): MdNode {
	const className = ["aidb-wikilink"];
	if (res.ambiguous) className.push("aidb-wikilink-ambiguous");
	return {
		type: "link",
		url: `${WIKILINK_INTERNAL_SCHEME}${encodeURIComponent(res.path)}`,
		title: res.ambiguous ? `Ambiguous link: opens ${res.path}` : res.path,
		data: {hProperties: {className}},
		children: [{type: "text", value: label}],
	};
}

/*
 * `[[#Heading]]` / `[[#Heading|alias]]`: a link to a heading in the
 * SAME doc. Emit a normal fragment link `#<slug>`; the slug is the
 * github-slugger form, byte-identical to the `id` rehype-slug puts on
 * the heading (both reset their slugger per doc). A lone slug points
 * at the first occurrence: duplicate-heading disambiguation is a V1
 * limitation, not a correctness bug. The MarkdownView anchor component
 * intercepts `#` hrefs and scrolls within the reader's own scroll
 * container (the same scoped jump the TOC uses), so it works in the
 * nested scroller and never mutates the SPA's location.hash.
 */
function intraDocLinkNode(label: string, heading: string): MdNode {
	const slug = new GithubSlugger().slug(heading);
	return {
		type: "link",
		url: `#${slug}`,
		title: `Jump to “${heading}”`,
		data: {hProperties: {className: ["aidb-wikilink"]}},
		children: [{type: "text", value: label}],
	};
}

function unresolvedNode(label: string, target: string): MdNode {
	return {
		type: "wikilinkUnresolved",
		data: {
			hName: "span",
			hProperties: {
				className: ["aidb-wikilink-unresolved"],
				title: `Unresolved link: ${target}`,
			},
		},
		children: [{type: "text", value: label}],
	};
}

// Carried over from the desktop unchanged (task 5.8): splitting this walker
// to satisfy the complexity ceiling would fork the two copies.
// eslint-disable-next-line sonarjs/cognitive-complexity
function transform(node: MdNode, resolve: Resolve): void {
	if (!Array.isArray(node.children)) return;
	// Never build a link inside a link (nested <a> is invalid + the outer
	// link already owns the click). Code nodes carry `value`, not text
	// children, so they're skipped for free.
	if (node.type === "link") return;

	const next: MdNode[] = [];
	for (const child of node.children) {
		if (child.type === "text" && typeof child.value === "string") {
			const pieces = splitWikilinks(child.value);
			if (pieces.length === 1 && pieces[0]?.type === "text") {
				next.push(child);
				continue;
			}
			for (const piece of pieces) {
				if (piece.type === "text") {
					if (piece.value) next.push({type: "text", value: piece.value});
					continue;
				}
				const label = wikilinkLabel(piece.token);
				if (isIntraDocWikilink(piece.token)) {
					next.push(intraDocLinkNode(label, piece.token.subpath as string));
					continue;
				}
				const res = resolve(piece.token.target);
				next.push(res ? resolvedLinkNode(label, res) : unresolvedNode(label, piece.token.target));
			}
			continue;
		}
		transform(child, resolve);
		next.push(child);
	}
	node.children = next;
}

/**
 * remark plugin factory. Pass the resolver built from the current doc
 * set (`buildWikiResolver`). Returns a unified transformer.
 */
export function remarkWikilink(resolve: Resolve) {
	return () => (tree: MdNode) => {
		transform(tree, resolve);
	};
}
