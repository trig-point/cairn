import {isValidElement, useCallback, useMemo, useRef, useState} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSlug from "rehype-slug";
import rehypeSanitize from "rehype-sanitize";
import {convertFileSrc, openUrl} from "./adapters/opener.ts";
import {CollapsibleSectionHeader} from "./ui/index.ts";
import {extractToc, splitFrontmatter} from "./core/index.ts";
import {
	mermaidSourceFromCodeProps,
	resolveDocRelativeAssetPath,
	SANITIZE_SCHEMA,
	wikilinkUrlTransform,
} from "./markdown-pipeline.ts";
import {useReaderAlign} from "./adapters/use-reader-align.ts";
import {isSameOriginAddress, rehypeImagesAsLinks, type ImagePolicy} from "@cairn/chat-view/markdownImages";
import {MermaidDiagram} from "./mermaid-diagram.tsx";
import {remarkWindowsPaths} from "@cairn/chat-view/windowsPaths";
import {remarkWikilink, WIKILINK_INTERNAL_SCHEME} from "./remark-wikilink.ts";
import type {WikiResolution} from "./core/index.ts";

/*
 * C18.0, read-only Markdown VIEW. Scope per the 2026-05-16 options
 * analysis (AIDB): GFM + heading slugs/anchors + a collapsible TOC.
 * Wikilinks/backlinks (C18.1), transclusion (C18.3v) added later;
 * Mermaid diagrams added in C39 (see the `pre` override + mermaid-diagram).
 * Shiki/KaTeX/scrollspy (C18.5v) remain deferred.
 *
 * The pipeline never serialises back to Markdown, rendering cannot
 * mutate the on-disk file, which is the whole point of the two-engine
 * split (editing is the separate, deferred C18E).
 */

// SANITIZE_SCHEMA + wikilinkUrlTransform moved to ./markdown-pipeline
// (pure, regression-tested). rehype-sanitize still runs LAST in the
// rehype chain so it also scrubs any raw HTML in the body.
//
// rehype-autolink-headings was REMOVED: behavior:"wrap" wraps the whole
// heading in an <a>, which produces invalid nested <a> (hydration
// error) for any heading that already contains a link, e.g. a
// `## Tier 2 … [ACME-915](jira)` heading. rehype-slug still adds the
// heading `id`, so the TOC jump and intra-doc `[[#Heading]]` wikilinks
// (both scroll by id via scrollToHeading) are unaffected. The
// self-link-on-the-heading affordance is redundant given those two
// nav paths and is not worth re-introducing the nesting hazard.
function rehypePluginsFor(imageBaseDir: string | undefined) {
	// An image loads only from the plane's own origin, judged on the address the img would carry.
	const policy: ImagePolicy = {
		keepImage: (source) => typeof window !== "undefined" && isSameOriginAddress(
			imageSourceFor(source, imageBaseDir),
			document.baseURI,
			window.location.origin,
		),
	};
	return [rehypeSlug, [rehypeImagesAsLinks, policy], [rehypeSanitize, SANITIZE_SCHEMA]] as const;
}


export interface MarkdownViewProps {
	markdown: string;
	/** C18.1a, resolves `[[target]]` to a doc rel-path. When omitted,
	 *  wikilinks render as plain text (the C18.0 behavior). */
	wikilinkResolver?: (target: string) => WikiResolution | null;
	/** Called when a resolved wikilink is clicked, with the doc rel-path. */
	onNavigate?: ((relPath: string) => void) | undefined;
	/** C18.2v, absolute dir of the doc being rendered. When set, a
	 *  doc-relative image `src` (`./assets/…`) is resolved against it and
	 *  rewritten through the Tauri asset protocol so it actually loads.
	 *  Omitted → images render with their raw src (the C18.1 behavior). */
	imageBaseDir?: string;
	/** A narrow panel: the UI type size, tight spacing, full width and no table of contents. */
	compact?: boolean;
}

export function MarkdownView({
	markdown,
	wikilinkResolver,
	onNavigate,
	imageBaseDir,
	compact = false,
}: MarkdownViewProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	// CAI-96: content-alignment preference: "left" drops the mx-auto centering
	// so the ~78ch column sits flush-left against the panel.
	const {align} = useReaderAlign();
	// Strip any leading `---` YAML frontmatter so the metadata block isn't
	// rendered as a body paragraph (it carries no headings/prose meant for the
	// reader). Passthrough when absent, splitFrontmatter returns body=content.
	const body = useMemo(() => splitFrontmatter(markdown).body, [markdown]);
	const toc = useMemo(() => extractToc(body), [body]);

	const rehypePlugins = useMemo(() => rehypePluginsFor(imageBaseDir), [imageBaseDir]);
	const remarkPlugins = useMemo(
		() => (wikilinkResolver ? [remarkGfm, remarkWindowsPaths, remarkWikilink(wikilinkResolver)] : [remarkGfm, remarkWindowsPaths]),
		[wikilinkResolver],
	);
	const scrollToHeading = useCallback((slug: string) => {
		// Scope the lookup to this render so ids can't collide with the
		// rest of the app's DOM. CSS.escape guards slugs with punctuation.
		const target = containerRef.current?.querySelector(`#${CSS.escape(slug)}`);
		target?.scrollIntoView({behavior: "smooth", block: "start"});
	}, []);

	const components = useMemo(
		() => ({
			a: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
				<AnchorAwareLink {...props} onNavigate={onNavigate} onAnchor={scrollToHeading} />
			),
			img: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
				<AssetAwareImage {...props} baseDir={imageBaseDir} />
			),
			// C39: a fenced ```mermaid block renders as a diagram instead of
			// the styled <pre>. Detect it from the wrapped <code>'s props and
			// swap the chrome for MermaidDiagram; every other code block falls
			// through to the normal <pre> (keeps the [&_pre] bg/scroll rules).
			pre: (props: React.HTMLAttributes<HTMLPreElement>) => {
				const child = props.children;
				if (isValidElement(child)) {
					const chart = mermaidSourceFromCodeProps(
						child.props as {className?: unknown; children?: unknown},
					);
					if (chart !== null) return <MermaidDiagram chart={chart} />;
				}
				return <pre {...props} />;
			},
		}),
		[onNavigate, scrollToHeading, imageBaseDir],
	);

	return (
		<div ref={containerRef} className="flex flex-col gap-3">
			{!compact && toc.length > 1 && <TableOfContents toc={toc} onJump={scrollToHeading} />}
			<div
				/*
				 * C18.3v: the whole body sizes off one CSS var so the
				 * reader font is user-adjustable (see use-reader-font-size).
				 * Base = 0.875rem == the old `text-sm`, so an unset
				 * preference is pixel-identical to pre-C18.3v. Every child
				 * rule below is `em`-relative: one var scales it all.
				 */
				style={{fontSize: compact ? "var(--step-0)" : "var(--reader-font-size, 0.875rem)"}}
				className={[
					// Clamp the reading measure (~78ch). Centered by default
					// (mx-auto) so the wider sheet improves legibility instead of
					// producing overlong lines; CAI-96 "left" pref drops the
					// centering to sit flush-left. Wide blocks (pre/table) scroll within.
					compact || align === "left" ? "" : "mx-auto",
					compact ? "w-full leading-normal text-foreground" : "w-full max-w-[78ch] leading-relaxed text-foreground",
					// C18.5v: headings tinted per level (color encodes structure;
					// size/weight still differentiate too).
					"[&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-[1.3em] [&_h1]:font-semibold [&_h1]:text-md-h1",
					"[&_h2]:mt-4 [&_h2]:mb-2 [&_h2]:text-[1.15em] [&_h2]:font-semibold [&_h2]:text-md-h2",
					"[&_h3]:mt-3 [&_h3]:mb-1.5 [&_h3]:text-[1em] [&_h3]:font-semibold [&_h3]:text-md-h3",
					"[&_h4]:mt-3 [&_h4]:mb-1 [&_h4]:text-[1em] [&_h4]:font-medium [&_h4]:text-md-h4",
					compact ? "[&_p]:my-1 [&_ul]:my-1 [&_ol]:my-1 [&_li]:my-0" : "[&_p]:my-2 [&_ul]:my-2 [&_ol]:my-2 [&_li]:my-0.5",
					"[&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5",
					// C18.5v: tint list markers so structure scans.
					"[&_li]:marker:text-md-marker",
					"[&_a]:text-md-link [&_a]:underline [&_a]:underline-offset-2",
					// C18.1a wikilinks: dotted = resolved internal link
					// (distinct from solid external/md links), dashed muted
					// = unresolved.
					"[&_.aidb-wikilink]:cursor-pointer [&_.aidb-wikilink]:decoration-dotted",
					"[&_.aidb-wikilink-unresolved]:text-muted-foreground [&_.aidb-wikilink-unresolved]:underline [&_.aidb-wikilink-unresolved]:decoration-dashed [&_.aidb-wikilink-unresolved]:underline-offset-2",
					// C18.5v: inline code warm-tinted; block code (pre>code) resets to
					// foreground below so a whole code block isn't washed one color
					// (Shiki syntax highlighting is deferred).
					"[&_code]:rounded [&_code]:bg-surface-sunken [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em] [&_code]:text-md-code",
					// Border carries the inset read: at low (dark) lightness the
					// sunken↔content step reads flat, so the well needs an edge.
					"[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:border [&_pre]:border-border-subtle [&_pre]:bg-surface-sunken [&_pre]:p-3",
					"[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-foreground",
					// C18.5v: blockquote gets a tinted border + faint fill.
					"[&_blockquote]:border-l-2 [&_blockquote]:border-md-quote [&_blockquote]:bg-md-quote-bg [&_blockquote]:rounded-r [&_blockquote]:py-1 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
					"[&_table]:my-3 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[0.85em]",
						// C18.5v: faint zebra fill on even body rows to track a row
						// across wide tables.
						"[&_tbody_tr:nth-child(even)]:bg-md-row-alt",
					// C18.5v: table header row gets a faint fill.
					"[&_th]:border [&_th]:border-border [&_th]:bg-md-table-header [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold",
					"[&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1",
					"[&_hr]:my-4 [&_hr]:border-border",
					"[&_img]:my-2 [&_img]:max-w-full [&_img]:rounded",
				].join(" ")}
			>
				<ReactMarkdown
					remarkPlugins={remarkPlugins}
					/* casts: react-markdown's plugin tuple typing is looser than
					   our `as const` array; the shapes are correct at runtime. */
					rehypePlugins={rehypePlugins as never}
					urlTransform={wikilinkUrlTransform}
					components={components}
				>
					{body}
				</ReactMarkdown>
			</div>
		</div>
	);
}

/*
 * In a Tauri webview a bare `<a href="https://…">` would navigate the
 * whole SPA away. Route external links to the system browser; let
 * in-page `#anchor` links fall through to the browser's native
 * fragment scroll (the headings carry matching ids via rehype-slug).
 */
function AnchorAwareLink({
	href,
	children,
	onNavigate,
	onAnchor,
	...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
	onNavigate?: ((relPath: string) => void) | undefined;
	onAnchor?: ((slug: string) => void) | undefined;
}) {
	// In-page `#anchor` (autolinked headings + intra-doc `[[#Heading]]`
	// wikilinks). Native hash nav would scroll the window, not the
	// reader's own scroll container, and would mutate the SPA's
	// location.hash, scroll within the container instead (the same
	// scoped jump the TOC uses).
	if (href && href.startsWith("#") && href.length > 1) {
		const slug = decodeURIComponent(href.slice(1));
		return (
			<a
				{...rest}
				href={href}
				onClick={(e) => {
					e.preventDefault();
					onAnchor?.(slug);
				}}
			>
				{children}
			</a>
		);
	}
	// C18.1a, internal wikilink scheme: never hits the network/SPA
	// router; routes through the reader's openReader instead.
	if (href && href.startsWith(WIKILINK_INTERNAL_SCHEME)) {
		const relPath = decodeURIComponent(href.slice(WIKILINK_INTERNAL_SCHEME.length));
		return (
			<a
				{...rest}
				href={href}
				onClick={(e) => {
					e.preventDefault();
					onNavigate?.(relPath);
				}}
			>
				{children}
			</a>
		);
	}
	const isExternal = !!href && /^https?:\/\//i.test(href);
	if (isExternal) {
		return (
			<a
				{...rest}
				href={href}
				onClick={(e) => {
					e.preventDefault();
					void openUrl(href);
				}}
			>
				{children}
			</a>
		);
	}
	return (
		<a {...rest} href={href}>
			{children}
		</a>
	);
}

/*
 * C18.2v, doc-relative images. A relative `src` (`./assets/…`) can't
 * load in the webview as-is; resolve it against the doc's dir and route
 * through the Tauri asset protocol (`convertFileSrc`). The rewrite
 * happens HERE, in the component, on purpose: the asset URL is injected
 * as a plain DOM attribute after rehype-sanitize and react-markdown's
 * urlTransform have already run on the original relative string, so
 * neither sanitiser can strip the scheme (the dual-sanitiser trap the
 * wikilink href hit). Non-relative src passes through untouched; an
 * off-plane image never gets here (rehypePluginsFor makes it a link).
 */
function AssetAwareImage({
	src,
	baseDir,
	...rest
}: React.ImgHTMLAttributes<HTMLImageElement> & {baseDir?: string | undefined}) {
	const resolved = typeof src === "string" ? imageSourceFor(src, baseDir) : undefined;
	return <img {...rest} src={resolved} />;
}

function imageSourceFor(src: string, baseDir: string | undefined): string {
	const abs = baseDir ? resolveDocRelativeAssetPath(baseDir, src) : null;
	return abs ? convertFileSrc(abs) : src;
}

function TableOfContents({
	toc,
	onJump,
}: {
	toc: ReturnType<typeof extractToc>;
	onJump: (slug: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const minDepth = Math.min(...toc.map((entry) => entry.depth));

	return (
		<div className="rounded border border-border bg-surface-content/40">
			<CollapsibleSectionHeader
				open={open}
				onToggle={() => setOpen((v) => !v)}
				label="Contents"
				count={toc.length}
			/>
			{open && (
				<ul className="flex flex-col gap-0.5 px-2 pb-2">
					{toc.map((entry, i) => (
						<li key={`${entry.slug}-${i}`}>
							<button
								type="button"
								onClick={() => onJump(entry.slug)}
								className="block w-full truncate text-left text-xs text-muted-foreground hover:text-foreground"
								style={{paddingLeft: `${(entry.depth - minDepth) * 12}px`}}
							>
								{entry.text}
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
