import {defaultUrlTransform} from "react-markdown";
import {WIKILINK_INTERNAL_SCHEME} from "./remark-wikilink.ts";

/*
 * Pure markdown-pipeline policy (sanitize schema + url transform),
 * split out of markdown-view.tsx so the C18.1a wikilink integration
 *, the seam where the "click goes to the AIDB view" bug lived, can
 * be regression-tested without rendering React.
 */

export {SANITIZE_SCHEMA} from "@cairn/chat-view/markdownSanitize";

/*
 * react-markdown runs its own urlTransform on every href/src and
 * (by default) drops any protocol it doesn't know, it only keeps
 * http/https/mailto/tel + relative. Our internal `aidb-doc:` wikilink
 * scheme isn't in that set, so without this it gets stripped to ""
 * BEFORE the anchor component sees it; clicking an `<a href="">` then
 * reloads the webview to root (looked like "jumps to the AIDB view").
 * rehype-sanitize's protocol allowlist does NOT cover this, that's a
 * separate sanitiser. Preserve our scheme, defer everything else to
 * the default (so external-link XSS protection is unchanged).
 */
export function wikilinkUrlTransform(url: string): string {
	if (url.startsWith(WIKILINK_INTERNAL_SCHEME)) return url;
	return defaultUrlTransform(url);
}

/*
 * C18.2v, resolve a doc-relative image `src` to an absolute filesystem
 * path under the AIDB tree. Per `docs/aidb-conventions.md` ("Inline
 * images embedded in a doc") only doc-relative refs (`./assets/…`,
 * `../…`, bare `assets/…`) are supported; anything absolute/remote/data
 * or a `#`/protocol URL is left to render (or fail) as authored.
 *
 * Pure (no Tauri). Returns the absolute path, or `null` to mean "do not
 * rewrite: pass the original src through." The caller feeds a non-null
 * result to `convertFileSrc`; doing the rewrite in the <img> COMPONENT
 * (post-sanitise, post-urlTransform) deliberately sidesteps both the
 * rehype-sanitize protocol filter AND react-markdown's urlTransform,
 * the asset URL we inject never traverses the markdown pipeline, so
 * neither sanitiser can strip it (the dual-sanitiser trap that bit the
 * wikilink href). The on-disk markdown still only ever contains a plain
 * relative string, which sanitises normally.
 */
export function resolveDocRelativeAssetPath(
	baseDirAbs: string,
	src: string,
): string | null {
	const s = src.trim();
	if (s === "") return null;
	// Leave anything that isn't a plain relative path untouched:
	// scheme URLs (http:, https:, data:, blob:, asset:, mailto:, the
	// aidb-doc: wikilink scheme), protocol-relative `//host`, in-page
	// `#anchor`, and absolute/root paths (the convention forbids these,
	// rendering them broken is the intended signal to the author).
	if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
	if (s.startsWith("//")) return null;
	if (s.startsWith("#")) return null;
	if (s.startsWith("/")) return null;

	const base = baseDirAbs.replace(/\/+$/, "");
	const segments = base.split("/");
	for (const raw of s.split("/")) {
		const seg = raw.trim();
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			// Don't let `..` climb above the filesystem root; the asset
			// scope (aidbRoot) is the real security boundary regardless.
			if (segments.length > 1) segments.pop();
			continue;
		}
		segments.push(seg);
	}
	return segments.join("/");
}

/*
 * C39: flatten a react-markdown code node's `children` to its raw text.
 * For a fenced block it is normally a single string, but can arrive as an
 * array of string fragments; non-string nodes are ignored (a fenced code
 * body never contains element children in this pipeline).
 */
function codeChildrenToText(children: unknown): string {
	if (typeof children === "string") return children;
	if (Array.isArray(children)) return children.filter((c) => typeof c === "string").join("");
	return "";
}

/*
 * C39: detect a fenced ```mermaid block. react-markdown renders block
 * code as <pre><code class="language-mermaid">…</code></pre>; the reader's
 * `pre` override calls this with the inner <code> element's props to
 * decide whether to swap the styled <pre> chrome for a rendered diagram.
 * Returns the source (trailing newline trimmed), or null for any other
 * code block (which renders as a normal styled <pre>).
 */
export function mermaidSourceFromCodeProps(props: {
	className?: unknown;
	children?: unknown;
}): string | null {
	const className = typeof props.className === "string" ? props.className : "";
	if (!/\blanguage-mermaid\b/.test(className)) return null;
	return codeChildrenToText(props.children).replace(/\n$/, "");
}
