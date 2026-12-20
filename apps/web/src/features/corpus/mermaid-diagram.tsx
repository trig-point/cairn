import {useEffect, useId, useRef, useState} from "react";
import {useTheme} from "./adapters/theme.ts";
import {Maximize2, Minus, Plus, RotateCcw} from "lucide-react";
import {Dialog, DialogContent, DialogTitle} from "../../shared/ui/index.ts";

/*
 * C39: render a fenced ```mermaid block as an SVG diagram in the C18
 * reader. Many AIDB docs embed Mermaid (e.g. the AWS backup architecture
 * doc), so this is a pure renderer with no LLM/Phase-D dependency.
 *
 * Design notes:
 *  - mermaid is heavy (~native d3 + dagre), so it is dynamic-import()ed
 *    here: it lands in its own lazy chunk and only loads once a doc
 *    actually contains a mermaid block, keeping it out of the main bundle.
 *  - securityLevel:"strict" runs mermaid's built-in DOMPurify over the
 *    rendered SVG. The SVG is injected via dangerouslySetInnerHTML AFTER
 *    react-markdown's rehype-sanitize has already run on the source body,
 *    so mermaid's own sanitiser is the only guard on this output, strict
 *    is load-bearing, not cosmetic.
 *  - theme keys off next-themes' resolvedTheme (.dark class on <html>);
 *    a light/dark switch re-renders the diagram with mermaid's matching
 *    built-in theme (the effect deps include resolvedTheme).
 *  - on a parse/render error we fall back to the raw source in a <pre> +
 *    an inline error note, rather than dropping the block silently.
 */
export function MermaidDiagram({chart}: {chart: string}) {
	const {resolvedTheme} = useTheme();
	const reactId = useId();
	const [svg, setSvg] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [expanded, setExpanded] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		let cancelled = false;
		setError(null);

		void (async () => {
			try {
				const {default: mermaid} = await import("mermaid");
				mermaid.initialize({
					startOnLoad: false,
					securityLevel: "strict",
					theme: resolvedTheme === "dark" ? "dark" : "default",
					// Mermaid 12 moved these types to ELK and the neo look. A top-level layout would also override mindmap's own layout.
					flowchart: {layout: "dagre"},
					class: {layout: "dagre"},
					state: {layout: "dagre"},
					er: {layout: "dagre"},
					requirement: {layout: "dagre"},
					look: "classic",
				});
				// mermaid ids must be a valid DOM id selector; useId() emits
				// colons (`:r0:`) which break querySelector, so strip them.
				const renderId = `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
				const {svg: rendered, bindFunctions} = await mermaid.render(renderId, chart);
				if (cancelled) return;
				setSvg(rendered);
				// bindFunctions wires up interactivity (e.g. click handlers in
				// flowcharts). Apply after the SVG is in the DOM on next tick.
				if (bindFunctions && containerRef.current) {
					queueMicrotask(() => {
						if (!cancelled && containerRef.current) bindFunctions(containerRef.current);
					});
				}
			} catch (err) {
				if (cancelled) return;
				setError(err instanceof Error ? err.message : String(err));
			}
		})();

		return () => {
			cancelled = true;
		};
	}, [chart, resolvedTheme, reactId]);

	if (error) {
		return (
			<div className="my-3 rounded border border-destructive/40 bg-destructive/5 p-3">
				<p className="mb-1.5 text-[0.8em] font-medium text-destructive">
					Mermaid diagram failed to render
				</p>
				<pre className="overflow-x-auto rounded bg-surface-sunken p-2 text-[0.8em] text-muted-foreground">
					<code>{chart}</code>
				</pre>
				<p className="mt-1.5 text-[0.75em] text-muted-foreground">{error}</p>
			</div>
		);
	}

	if (svg === null) {
		// Pre-render placeholder keeps layout from jumping while the lazy
		// mermaid chunk + render resolve.
		return (
			<div className="my-3 rounded bg-surface-sunken/40 p-3 text-[0.8em] text-muted-foreground">
				Rendering diagram…
			</div>
		);
	}

	return (
		<>
			{/* Click anywhere on the diagram to expand it, embedded diagrams
			    render small inside the ~78ch reading measure, so a zoomable
			    modal is the actual usable view for anything non-trivial. */}
			<button
				type="button"
				onClick={() => setExpanded(true)}
				aria-label="Expand diagram"
				className="group relative my-3 block w-full cursor-zoom-in overflow-x-auto rounded bg-surface-sunken/30 p-3 transition-colors hover:bg-surface-sunken/50"
			>
				<div
					ref={containerRef}
					className="flex justify-center [&_svg]:h-auto [&_svg]:max-w-full"
					// SVG sanitised by mermaid (securityLevel:"strict") before injection.
					dangerouslySetInnerHTML={{__html: svg}}
				/>
				<span className="pointer-events-none absolute top-2 right-2 rounded bg-surface-overlay/80 p-1 text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover:opacity-100">
					<Maximize2 className="size-3.5" />
				</span>
			</button>
			<MermaidExpandedModal svg={svg} open={expanded} onOpenChange={setExpanded} />
		</>
	);
}

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.25;

/*
 * Full-size zoomable view of an already-rendered diagram. Reuses the same
 * sanitised SVG string the inline view holds: mermaid is NOT re-run, and
 * scales it with a CSS transform inside a scrollable (pan) container.
 *
 * The modal copy carries the same element ids as the inline SVG while open
 * (Radix only mounts content when open). That's a duplicate-id a11y nit,
 * not a render bug: the SVGs are byte-identical, so every internal
 * url(#marker) reference resolves to a visually-identical node either way.
 * Re-running mermaid for a unique-id copy isn't worth the cost/async.
 */
function MermaidExpandedModal({
	svg,
	open,
	onOpenChange,
}: {
	svg: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [zoom, setZoom] = useState(1);
	// Reset zoom each time the modal opens so it always starts fit-ish.
	useEffect(() => {
		if (open) setZoom(1);
	}, [open]);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="flex h-[90vh] w-[95vw] max-w-[95vw] flex-col gap-0 p-0 sm:max-w-[95vw]"
			>
				<DialogTitle className="sr-only">Diagram (expanded)</DialogTitle>
				<div className="flex items-center gap-1 border-b border-border px-3 py-2">
					<span className="mr-auto text-xs font-medium text-muted-foreground">
						Diagram
					</span>
					<button
						type="button"
						aria-label="Zoom out"
						onClick={() => setZoom((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP))}
						disabled={zoom <= ZOOM_MIN}
						className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					>
						<Minus className="size-4" />
					</button>
					<span className="w-12 text-center text-xs tabular-nums text-muted-foreground">
						{Math.round(zoom * 100)}%
					</span>
					<button
						type="button"
						aria-label="Zoom in"
						onClick={() => setZoom((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP))}
						disabled={zoom >= ZOOM_MAX}
						className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
					>
						<Plus className="size-4" />
					</button>
					<button
						type="button"
						aria-label="Reset zoom"
						onClick={() => setZoom(1)}
						className="ml-1 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
					>
						<RotateCcw className="size-4" />
					</button>
				</div>
				{/* Scrollable pan surface. mermaid stamps the <svg> with a small
				    intrinsic width + inline max-width cap, so we override the cap
				    and drive size by the wrapper width (zoom×100% of the modal):
				    at 100% the diagram fills the modal width, and because SVG is
				    vector it scales crisply with no transform blur. Overflow gives
				    natural pan once it's wider/taller than the surface. */}
				<div className="flex-1 overflow-auto p-4">
					<div
						className="mx-auto [&_svg]:!h-auto [&_svg]:!max-w-none [&_svg]:!w-full"
						style={{width: `${zoom * 100}%`}}
						// Same mermaid-sanitised SVG as the inline view.
						dangerouslySetInnerHTML={{__html: svg}}
					/>
				</div>
			</DialogContent>
		</Dialog>
	);
}
