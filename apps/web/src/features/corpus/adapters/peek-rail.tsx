import {topicColorVar} from "./topic-color.ts";
import type {IndicatorTone} from "../row-indicator.ts";

/*
 * CAI-99 (E0 B2): the peek rail: a fixed 52 px minimap/status gutter that
 * stands in for a view's list while a detail/reader occupies the pane. It is
 * NOT a second nav: no titles, labels, or group headers. Each row is one list
 * item rendered as a status dot + up to 3 thin topic-color bars; the active
 * item is highlighted, multi-selected items are subtly marked, and the title
 * surfaces only on hover (native `title` tooltip, deliberately cheap so a
 * 100+-row corpus doesn't mount 100+ Radix tooltip portals).
 *
 * Presentational ONLY. All data arrives via props (no `useStore` here, C28.2
 * selector ratchet; the owning view pre-computes items, mirroring the
 * `topicColorKeysForDoc` precompute so the rail never defeats reference-
 * equality bailout). Interaction is delegated: the view decides what a click /
 * modifier-click / middle-click means (activate vs new-tab vs multi-select).
 */

/* CAI-101: shared sizing. DEFAULT is the gutter width; below TITLE_THRESHOLD
 * the rail is dots-only, at/above it doc titles render (rail → mini-list). MIN
 * is the smallest drag-open width (collapse-to-0 is a discrete toggle, not a
 * drag target); MAX caps the split-pane creep. */
export const PEEK_RAIL_DEFAULT_WIDTH = 52;
export const PEEK_RAIL_MIN_WIDTH = 44;
export const PEEK_RAIL_MAX_WIDTH = 360;
export const PEEK_RAIL_TITLE_THRESHOLD = 180;

const MAX_BARS = 3;

export interface PeekRailItem {
	/** Stable id (e.g. doc path), passed back to `onActivate`. */
	id: string;
	/** Surfaced only as the hover tooltip; never rendered inline. */
	title: string;
	/** Drives the status dot treatment (reuses the doc-row indicator tones). */
	tone: IndicatorTone;
	/** Up to 3 topic-color palette keys (resolved via `topicColorVar`). */
	topicColors: readonly string[];
}

/** Dot treatment per tone: mirrors `RowStatus` in doc-row.tsx, condensed to a
 *  dot. Tokens only (no hardcoded color, theming guardrail). */
function dotClass(tone: IndicatorTone): string {
	switch (tone) {
		case "pipeline":
			return "bg-accent";
		case "promoted":
			return "border border-foreground/40 bg-transparent";
		case "unclassified":
			return "border border-dashed border-muted-foreground/50 bg-transparent";
		case "library":
			return "bg-muted-foreground/30";
	}
}

export function PeekRail({
	items,
	activeId,
	selectedIds,
	onActivate,
	width = PEEK_RAIL_DEFAULT_WIDTH,
	ariaLabel = "List minimap",
}: {
	items: readonly PeekRailItem[];
	activeId: string | null;
	selectedIds?: ReadonlySet<string>;
	/** Fired for both left-click and middle-click (the view inspects
	 *  `e.button` + modifiers to choose activate / new-tab / select). */
	onActivate: (id: string, e: React.MouseEvent) => void;
	/** CAI-101: current rail width (px). At/above TITLE_THRESHOLD the rail
	 *  discloses doc titles and becomes a compact list. */
	width?: number;
	ariaLabel?: string;
}) {
	// Below the threshold the rail is a pure dots-gutter (centered dot); at/above
	// it left-aligns and reveals titles, becoming a mini list.
	const showTitles = width >= PEEK_RAIL_TITLE_THRESHOLD;
	return (
		<nav
			aria-label={ariaLabel}
			className="flex h-full shrink-0 flex-col gap-px overflow-y-auto overflow-x-hidden border-r border-border-strong bg-surface-chrome py-1"
			style={{width: `${width}px`}}
		>
			{items.map((item) => {
				const active = item.id === activeId;
				const selected = selectedIds?.has(item.id) ?? false;
				return (
					<button
						key={item.id}
						type="button"
						title={item.title}
						aria-label={item.title}
						aria-current={active ? "true" : undefined}
						onClick={(e) => onActivate(item.id, e)}
						onAuxClick={(e) => {
							// Route middle-click through the same handler; the view
							// maps button===1 to "open in new background tab".
							if (e.button === 1) onActivate(item.id, e);
						}}
						className={[
							"relative flex h-6 w-full shrink-0 items-center transition-colors",
							showTitles ? "justify-start pl-3 pr-2" : "justify-center",
							active ? "bg-accent/15" : "hover:bg-surface-chrome-hover",
						].join(" ")}
					>
						{/* Left-edge active marker: the chip↔pane bond cue. */}
						{active ? (
							<span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-accent" />
						) : null}
						{/* Topic-color bars (≤3), left-aligned, mirrors TopicAccentBars. */}
						<span aria-hidden className="absolute inset-y-1 left-1 flex items-stretch gap-px">
							{item.topicColors.slice(0, MAX_BARS).map((key, i) => (
								<span
									key={`${i}:${key}`}
									className="w-[2px] rounded-[1px]"
									style={{backgroundColor: topicColorVar(key)}}
								/>
							))}
						</span>
						{/* Status dot. Selected rows gain a subtle accent ring. */}
						<span
							aria-hidden
							className={[
								"size-2 shrink-0 rounded-full",
								dotClass(item.tone),
								selected ? "ring-2 ring-accent/50 ring-offset-1 ring-offset-background" : "",
							].join(" ")}
						/>
						{/* Title disclosure (wide mode only): the rail becomes a list. */}
						{showTitles ? (
							<span className="ml-2 min-w-0 flex-1 truncate text-left text-xs text-foreground">
								{item.title}
							</span>
						) : null}
					</button>
				);
			})}
		</nav>
	);
}
