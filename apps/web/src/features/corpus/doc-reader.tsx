import {useEffect, useMemo, useRef, useState} from "react";
import {Link2} from "lucide-react";
import {CollapsibleSectionHeader, MetaText} from "./ui/index.ts";
import {useReaderAlign} from "./adapters/use-reader-align.ts";
import {useReaderFontSize} from "./adapters/use-reader-font-size.ts";
import {folderOf} from "./adapters/path.ts";
import type {ParsedDoc} from "./core/index.ts";
import {useShell} from "./adapters/shell-context.tsx";
import {useStore} from "./adapters/store.ts";
import {DocFindBar} from "./doc-find-bar.tsx";
import {MarkdownView} from "./markdown-view.tsx";
import {useDocFind} from "./use-doc-find.ts";
import {buildBacklinkIndex, buildWikiResolver} from "./core/index.ts";

/*
 * C18.0r, the single-active-doc reading surface (2026-05-16
 * reader-surface decision, AIDB analysis doc). A full-panel reader:
 * reading and metadata-editing are different shapes, so they get
 * different surfaces. This one is read-only and wide; the Radix
 * metadata Sheet stays untouched and is launched separately ("Edit
 * metadata" here). Deliberately NOT side-by-side / three-panel /
 * Sheet-over-TOC: that is deferred until after C18.1 proves the
 * nav model (Codex CRITICAL: a Radix overlay can't be sub-column
 * constrained without re-triggering the WebKit2 DismissableLayer bug).
 *
 * C18.1a adds wikilink resolution + a backlinks pane. Wikilink and
 * backlink clicks route through the canonical `openReader` identity
 * (shell-context), so the reader is the single nav target, list,
 * Sheet, wikilink, and backlink all resolve one doc, not four.
 *
 * Prose width is the invariant: MarkdownView clamps its own measure
 * (~78ch) and centres it, so the wide panel improves legibility
 * rather than producing overlong lines.
 */
interface DocReaderProps {
	doc: ParsedDoc;
	/** Indexed body for `${root}/${doc.path}` (absolute-keyed upstream). */
	body: string | undefined;
	/** The body has not been read yet, so its absence is no claim that the document is empty. */
	bodyLoading?: boolean;
	/** The body shown is the last loaded one; reading it again failed. */
	bodyUnconfirmed?: boolean;
	root: string;
	/** Step back ONE doc in the nav stack (Backspace). CAI-71: the visible
	 *  back affordance moved to `DetailHostHeader` at the parent; this
	 *  callback is kept on DocReader to drive the keyboard binding only. */
	onBack: () => void;
	/** Exit the reader entirely: straight back to the list, skipping
	 *  the whole back-stack (Esc). CAI-71: keyboard-only; the host-header
	 *  back affordance walks one-step-at-a-time, but Esc keeps the
	 *  fast-exit shortcut. */
	onClose: () => void;
	/** Open the metadata Sheet for this same doc (separate overlay). */
	onEditMetadata: () => void;
	/** True while the metadata Sheet is open over the reader, suppresses
	 *  the reader's own Esc so it doesn't close underneath the Sheet's
	 *  own Escape handling. */
	metadataOpen: boolean;
}

function docLabel(doc: ParsedDoc | undefined, relPath: string): string {
	if (doc?.h1) return doc.h1;
	const base = (doc?.basename ?? relPath.split("/").pop() ?? relPath).replace(/\.md$/i, "");
	return base;
}

export function DocReader({
	doc,
	body,
	bodyLoading = false,
	bodyUnconfirmed = false,
	root,
	onBack,
	onClose,
	metadataOpen,
}: DocReaderProps) {
	// C28.1, per-field selectors so the reader doesn't re-render when
	// unrelated store slices change (a watcher bumping tickets/topics/etc.
	// while the heavy markdown reader is mounted). All three are stable refs.
	const aidbDocs = useStore((s) => s.aidbDocs);
	const aidbBodies = useStore((s) => s.aidbBodies);
	const aidbRoot = useStore((s) => s.aidbRoot);
	const {openReader} = useShell();
	const font = useReaderFontSize();
	const scrollRef = useRef<HTMLDivElement>(null);
	const find = useDocFind(scrollRef, doc.path, !metadataOpen);

	const wikilinkResolver = useMemo(() => {
		const resolver = buildWikiResolver(aidbDocs);
		return (target: string) => resolver.resolve(target);
	}, [aidbDocs]);
	const backlinkIndex = useMemo(
		() => buildBacklinkIndex(aidbDocs, aidbBodies, aidbRoot ?? ""),
		[aidbDocs, aidbBodies, aidbRoot],
	);
	const docByPath = useMemo(
		() => new Map<string, ParsedDoc>(aidbDocs.map((d) => [d.path, d] as const)),
		[aidbDocs],
	);
	const backlinks = backlinkIndex.get(doc.path) ?? [];

	useEffect(() => {
		function onKey(e: KeyboardEvent) {
			// While the metadata Sheet is open it owns the keyboard
			// (Radix DismissableLayer handles Escape); don't also drive
			// reader nav underneath it.
			//
			// CAI-71 follow-up: `metadataOpen` is a prop and only
			// reflects the Sheet opened FROM this reader (Edit metadata
			// button). A `DetailHostOverlay` opened from elsewhere (a
			// doc-row "Edit details" context-menu while the reader is
			// active for a different doc) sits on top of the reader the
			// same way, and Radix's non-modal Dialog doesn't `stopProp`
			// its Esc: so the reader's window listener fires next and
			// exits the doc tab. Query the DOM for any open overlay as a
			// catch-all guard. (The Cmd+F find bar already has its own
			// capture-phase Esc handler: see use-doc-find.ts; the
			// `find.open` guard stays for Backspace.)
			if (document.querySelector('[data-detail-host-overlay][data-state="open"]')) return;
			if (metadataOpen) return;
			// Find owns the keyboard while open (its own capture-phase
			// handler closes it on Esc); don't drive reader nav under it.
			if (find.open) return;
			// Esc = exit all the way to the list (the deliberate skip,
			// regardless of stack depth). Backspace = step back one doc.
			if (e.key === "Escape") {
				e.preventDefault();
				onClose();
				return;
			}
			if (e.key === "Backspace") {
				e.preventDefault();
				onBack();
			}
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [metadataOpen, onClose, onBack, find.open]);

	const hasBody = !!body && body.trim() !== "";

	return (
		<div className="relative flex min-h-0 flex-1 flex-col gap-3 px-5 py-4">
			<DocFindBar find={find} />
			{/*
			 * CAI-71: back-chevron + breadcrumb chrome moved to
			 * `DetailHostHeader` at the parent (aidb-view wraps DocReader in
			 * `DetailHost` so the chip↔pane bond reads uniformly across
			 * doc/ticket/topic detail surfaces in E0). The font-size group
			 * and Edit-metadata / Open-in-editor actions stay content-owned
			 * here: they're reader-specific concerns (font-size persists
			 * per-reader; the metadata Sheet is opened over the reader).
			 *
			 * Below the host header, the path + suffix sub-row gives the
			 * full root-relative path (the host's KIND ▸ title breadcrumb
			 * only shows the title) alongside the reader-action toolbar.
			 */}
			<div className="flex items-start gap-2 border-b pb-3">
				<div className="min-w-0 flex-1">
					<p
						className="truncate font-mono text-xs text-muted-foreground"
						title={doc.path}
					>
						{doc.path}
					</p>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{doc.suffix !== "none" && (
						<MetaText className="mr-1">{doc.suffix}</MetaText>
					)}
					<div
						className="mr-1 flex items-center overflow-hidden rounded-md border"
						role="group"
						aria-label="Reader text size"
					>
						<button
							type="button"
							onClick={font.decrease}
							disabled={!font.canDecrease}
							title="Smaller reader text"
							aria-label="Smaller reader text"
							className="px-2 py-1 text-[11px] leading-none text-muted-foreground hover:bg-accent/10 hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
						>
							A−
						</button>
						<button
							type="button"
							onClick={font.reset}
							disabled={font.isDefault}
							title="Reset reader text size"
							aria-label="Reset reader text size"
							className="border-x px-2 py-1 text-[13px] font-medium leading-none text-muted-foreground hover:bg-accent/10 hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
						>
							A
						</button>
						<button
							type="button"
							onClick={font.increase}
							disabled={!font.canIncrease}
							title="Larger reader text"
							aria-label="Larger reader text"
							className="px-2 py-1 text-[15px] leading-none text-muted-foreground hover:bg-accent/10 hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent"
						>
							A+
						</button>
					</div>
				</div>
			</div>

			<div ref={scrollRef} data-walk="corpus-reader-content" className="min-h-0 flex-1 overflow-y-auto pr-1">
				{hasBody && bodyUnconfirmed ? (
					<p role="status" data-walk="corpus-reader-body-unconfirmed" className="pb-2 text-xs text-muted-foreground">
						Could not read this document again; showing the last loaded version.
					</p>
				) : null}
				{hasBody ? (
					<MarkdownView
						markdown={body}
						wikilinkResolver={wikilinkResolver}
						onNavigate={openReader}
						imageBaseDir={
							folderOf(doc.path)
								? `${root}/${folderOf(doc.path)}`
								: root
						}
					/>
				) : bodyLoading ? (
					<p role="status" data-walk="corpus-reader-body-loading" className="py-6 text-center text-sm text-muted-foreground">
						Loading document…
					</p>
				) : (
					<p className="py-6 text-center text-sm text-muted-foreground">
						No indexed content.
					</p>
				)}

				{backlinks.length > 0 && (
					<BacklinksPane
						sources={backlinks}
						docByPath={docByPath}
						onOpen={openReader}
					/>
				)}
			</div>
		</div>
	);
}

function BacklinksPane({
	sources,
	docByPath,
	onOpen,
}: {
	sources: string[];
	docByPath: Map<string, ParsedDoc>;
	onOpen: (relPath: string) => void;
}) {
	const [open, setOpen] = useState(true);
	// CAI-96: keep the backlinks card aligned with the prose column above it.
	const {align} = useReaderAlign();
	return (
		<div
			className={`mt-6 w-full max-w-[78ch] rounded border border-border bg-surface-content/40 ${
				align === "left" ? "" : "mx-auto"
			}`}
		>
			<CollapsibleSectionHeader
				open={open}
				onToggle={() => setOpen((v) => !v)}
				icon={<Link2 className="size-3" />}
				label="Linked from"
				count={sources.length}
			/>
			{open && (
				<ul className="flex flex-col gap-0.5 px-2 pb-2">
					{sources.map((src) => {
						const d = docByPath.get(src);
						const folder = folderOf(src);
						return (
							<li key={src}>
								<button
									type="button"
									onClick={() => onOpen(src)}
									className="flex w-full items-baseline gap-1.5 truncate rounded px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-surface-sunken/40 hover:text-foreground"
									title={src}
								>
									<span className="truncate text-foreground">{docLabel(d, src)}</span>
									{folder && (
										<span className="shrink-0 truncate text-[10px] text-muted-foreground/70">
											{folder}
										</span>
									)}
								</button>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
