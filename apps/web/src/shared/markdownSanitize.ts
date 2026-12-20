import {defaultSchema} from "rehype-sanitize";

/** The sanitize schema for every markdown body the web app renders: the corpus reader and the chat. */
// rehype-sanitize runs LAST so it also scrubs any raw HTML in the body.
// Its default schema strips the `id` rehype-slug adds, so re-allow it
// (the TOC jump + intra-doc `[[#Heading]]` wikilinks resolve by that
// id). rehype-autolink-headings was removed (nested-<a> hazard); the
// retained `a` aria/tabIndex allows are harmless + shared with wikilinks.
export const SANITIZE_SCHEMA = {
	...defaultSchema,
	// rehype-sanitize defaults to clobberPrefix "user-content-" and
	// clobbers id/name: that rewrites rehype-slug's `id="heading"` to
	// `id="user-content-heading"`, so TOC slugs and intra-doc
	// `[[#Heading]]` `#anchor` hrefs no longer resolve. These are local
	// trusted docs in a single-doc view; disable the prefix so anchors
	// match. Script/dangerous-HTML stripping is unaffected.
	clobberPrefix: "",
	// C18.1a: allow the internal wikilink scheme on href, else sanitize
	// strips it (default protocols.href is http/https/irc/ircs/mailto/
	// xmpp) and resolved wikilinks go dead. NOTE this is NOT sufficient
	// on its own: react-markdown's own urlTransform also has to allow
	// it (see wikilinkUrlTransform); the two sanitisers are independent.
	protocols: {
		...defaultSchema.protocols,
		href: [...(defaultSchema.protocols?.href ?? []), "aidb-doc"],
	},
	attributes: {
		...defaultSchema.attributes,
		"*": [...(defaultSchema.attributes?.["*"] ?? []), "id"],
		// `className` is needed for the wikilink resolved/ambiguous
		// visual. The default `a` schema value-RESTRICTS className to
		// `data-footnote-backref` (entry `["className","data-footnote-
		// backref"]`), so a bare "className" addition is silently
		// filtered back to []. Drop that restrictive tuple and re-add
		// className with our class tokens (keeping the footnote value).
		a: [
			...(defaultSchema.attributes?.a ?? []).filter(
				(entry) => !(Array.isArray(entry) && entry[0] === "className"),
			),
			"ariaHidden",
			"tabIndex",
			["className", "aidb-wikilink", "aidb-wikilink-ambiguous", "data-footnote-backref"],
		],
		span: [...(defaultSchema.attributes?.span ?? []), "className"],
	},
};
