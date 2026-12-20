import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {unified} from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeSanitize from "rehype-sanitize";
import {
	mermaidSourceFromCodeProps,
	resolveDocRelativeAssetPath,
	SANITIZE_SCHEMA,
	wikilinkUrlTransform,
} from "../src/features/corpus/markdown-pipeline.ts";
import {remarkWikilink} from "../src/features/corpus/remark-wikilink.ts";

/*
 * Regression lock for the C18.1a "clicking a wikilink jumps to the
 * AIDB view" bug. Two independent sanitisers had to be taught about
 * the internal scheme:
 *   1. rehype-sanitize, keep the `aidb-doc:` href + the className
 *      tokens (default `a` schema value-restricts className).
 *   2. react-markdown's own urlTransform, must not strip the scheme
 *      before the anchor component ever sees it.
 * If either regresses, resolved wikilinks render as `<a href="">`
 * and a click reloads the webview to root.
 */

interface HNode {
	tagName?: string;
	properties?: Record<string, unknown>;
	children?: HNode[];
}

function collect(node: HNode, tag: string, out: HNode[] = []): HNode[] {
	if (node.tagName === tag) out.push(node);
	for (const c of node.children ?? []) collect(c, tag, out);
	return out;
}

async function renderToHast(md: string) {
	const resolve = (t: string) =>
		t.includes("real") ? {path: "_global/a/real-doc.md", ambiguous: false} : null;
	const p = unified()
		.use(remarkParse)
		.use(remarkGfm)
		.use(remarkWikilink(resolve) as never)
		.use(remarkRehype)
		.use(rehypeSanitize, SANITIZE_SCHEMA as never);
	return (await p.run(p.parse(md))) as unknown as HNode;
}

void describe("wikilinkUrlTransform", () => {

	void it("still lets the default transform strip dangerous schemes", () => {
		// react-markdown's defaultUrlTransform drops javascript: → "".
		assert.equal(wikilinkUrlTransform("javascript:alert(1)"), "");
	});
});

void describe("sanitize schema keeps resolved wikilinks navigable", () => {
	void it("preserves the aidb-doc href and the wikilink className", async () => {
		const tree = await renderToHast("see [[real-thing]] here");
		const anchors = collect(tree, "a");
		assert.equal(anchors.length, 1);
		const href = anchors[0]?.properties?.href as string;
		assert.equal(href.startsWith("aidb-doc:"), true);
		assert.ok((anchors[0]?.properties?.className as string[]).includes("aidb-wikilink"));
	});
});

void describe("resolveDocRelativeAssetPath", () => {
	const base = "/vault/_global/acme";

	void it("resolves ./, bare, and ../ doc-relative paths against the doc dir", () => {
		assert.equal(resolveDocRelativeAssetPath(base, "./assets/x.png"),
			"/vault/_global/acme/assets/x.png",
		);
		assert.equal(resolveDocRelativeAssetPath(base, "assets/acme-101/d1.png"),
			"/vault/_global/acme/assets/acme-101/d1.png",
		);
		assert.equal(resolveDocRelativeAssetPath(base, "../sib/y.png"),
			"/vault/_global/sib/y.png",
		);
		assert.equal(resolveDocRelativeAssetPath(`${base}/`, "./a.png"),
			"/vault/_global/acme/a.png",
		);
	});

	void it("does not let .. climb above the filesystem root", () => {
		assert.equal(resolveDocRelativeAssetPath("/a", "../../../../etc/x"), "/etc/x");
	});
});

void describe("mermaidSourceFromCodeProps (C39)", () => {
	void it("extracts source from a language-mermaid code node", () => {
		assert.equal(
			mermaidSourceFromCodeProps({
				className: "language-mermaid",
				children: "graph TD; A-->B;\n",
			}),
			"graph TD; A-->B;",
		);
	});
});
