import {ChevronsRight, FileText, Plus, Ticket, X} from "lucide-react";
import {useMemo} from "react";
import {ColorDot, IconButton} from "../ui/index.ts";
import {Popover, PopoverContent, PopoverTrigger} from "../../../shared/ui/index.ts";
import {topicColorKeyForTicket} from "./topics-helpers.ts";
import {topicColorVar} from "./topic-color.ts";
import {useStore} from "./store.ts";
import {useShell} from "./shell-context.tsx";
import type {ReaderTab, TabKind} from "./shell-context.tsx";
import {useNav} from "./nav-context.tsx";
import {VIEWS, type ViewId} from "./views.ts";

/*
 * CAI-67 slice B: workspace tab strip (chrome only).
 *
 * Reads `tabs` / `activeTabIndex` from the shell context and renders the
 * horizontal chip row above the main pane. Wires chip click → setActiveTab
 * and close-button → closeTab; the slice-A state machine handles LRU /
 * origin-floor return on its own.
 *
 * Design contract `2026-05-29-e0-pre-detailhost-design.md` § Chrome:
 *
 *  - Per-kind chip anatomy. Doc = file glyph + H1 / basename. Ticket =
 *    ticket glyph (key tinted via C37.1 `topicColorKeyForTicket`) + summary.
 *    Topic = topic dot in topic color + title.
 *  - 180 px hard cap on chip width; ellipsis; native `title=` tooltip.
 *  - Overflow `»` Radix Popover past INLINE_CAP visible chips. Active chip
 *    never overflows: the visible window slides so the active index sits
 *    inside it.
 *  - Persistent compact strip with `+` at zero tabs (decision #13, new-tab
 *    discoverability). `+` invokes the command palette so the user can pick
 *    a doc/ticket/topic to open. (`⌥T` keybind in slice D will reuse the
 *    same action.)
 *  - Chip↔pane bond via the E3 surface taxonomy (elevation, not physical
 *    fusion). Active chip wears `bg-surface-tab-active` (== `surface-content`,
 *    the raised document surface), borderless, so it reads as a raised pill
 *    on the recessed strip. Inactive chips + the strip's own row sit on
 *    `bg-surface-chrome`. True browser-tab fusion (tab merging into the pane
 *    edge) is NOT possible with the F1 shell-level strip: it spans the whole
 *    view (rail | reader) and the active tab sits above the rail, not its
 *    pane. Fusion = a strip-relocation slice (F1 revisit), tracked separately.
 *
 * No per-chip status-dot in this initial slice: `rowIndicator` requires
 * mounting per-row store reads (statuses, jiraMirror, ticket cache) and
 * defeats the precompute pattern called out in the Codex hazards. Slice B
 * ships with the kind glyph; a follow-on can layer the dot at the rail
 * level alongside the topic bars where the precompute already lives.
 */

const INLINE_CAP = 7;
const CHIP_MAX_PX = 180;

export function TabStrip() {
	/*
	 * `useShell()` returns the full ShellApi (no selector form). The strip
	 * re-renders on any shell-context mutation today; HAZARD #1 from the
	 * design doc (split shell context / sibling provider for tab state) is
	 * NOT addressed in this slice: the existing posture stays, slice B
	 * just adds the chrome on top.
	 */
	const {tabs, activeTabIndex, setActiveTab, closeTab, openBlankTab} = useShell();

	/*
	 * `+` button → a fresh blank tab on the current floor (browser ⌘T parity),
	 * focused. CAI-92: was "duplicate the active doc", which copied the reader
	 * state; the operator wanted a new tab to land on the section's list instead.
	 */
	function handleNewTabClick() {
		openBlankTab();
	}

	// Window the visible chips around the active index so the active chip
	// never overflows (design decision: "active chip never overflows:
	// visible window rotates"). Place active at the centre when possible.
	const windowStart = useMemo(() => {
		if (tabs.length <= INLINE_CAP) return 0;
		const half = Math.floor(INLINE_CAP / 2);
		const maxStart = tabs.length - INLINE_CAP;
		const desired = activeTabIndex - half;
		return Math.max(0, Math.min(maxStart, desired));
	}, [tabs.length, activeTabIndex]);

	const visible = tabs.slice(windowStart, windowStart + INLINE_CAP);
	const overflowCount = tabs.length - visible.length;

	return (
		<div
			data-testid="tab-strip"
			data-vib-zone="ui"
			role="tablist"
			aria-label="Open workspace tabs"
			className="flex h-9 shrink-0 items-center gap-1 border-b border-border bg-surface-chrome px-2"
		>
			{visible.map((tab, i) => {
				const index = windowStart + i;
				return (
					<TabChip
						/*
						 * CAI-82: stable per-tab id as the React key. Survives
						 * in-tab wikilink nav (content path mutates but id holds,
						 * so the chip no longer remounts) AND distinguishes two
						 * tabs sharing the same content (the duplicate / wikilink-
						 * chain case) without the old `path:index` composite.
						 */
						key={tab.id}
						tab={tab}
						active={index === activeTabIndex}
						onActivate={() => setActiveTab(index)}
						onClose={() => closeTab(index)}
						index={index}
					/>
				);
			})}
			{overflowCount > 0 && (
				<OverflowMenu
					tabs={tabs}
					activeTabIndex={activeTabIndex}
					setActiveTab={setActiveTab}
					closeTab={closeTab}
				/>
			)}
			<button
				type="button"
				onClick={handleNewTabClick}
				data-testid="tab-strip-new"
				aria-label="New tab"
				className="ml-1 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-surface-chrome-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				<Plus className="size-3.5" aria-hidden />
			</button>
		</div>
	);
}

interface TabChipProps {
	tab: ReaderTab;
	active: boolean;
	onActivate: (this: void) => void;
	onClose: (this: void) => void;
	index: number;
}

function TabChip({tab, active, onActivate, onClose, index}: TabChipProps) {
	const label = useChipLabel(tab);
	const accent = useChipAccent(tab.content);
	return (
		<div
			role="tab"
			aria-selected={active}
			/*
			 * Devin #5: tablist a11y. Only the active chip sits in tab
			 * order; the others are reachable via arrow keys (future
			 * slice: full keyboard nav lands with the C33 keybind work
			 * in slice D). `tabIndex=-1` keeps the element programmatic-
			 * focusable so scripted focus still works.
			 */
			tabIndex={active ? 0 : -1}
			data-tab-index={index}
			data-tab-active={active || undefined}
			onClick={onActivate}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onActivate();
				}
			}}
			onAuxClick={(e) => {
				// Middle-click closes: browser tab parity.
				if (e.button === 1) {
					e.preventDefault();
					onClose();
				}
			}}
			title={label.tooltip}
			style={{maxWidth: CHIP_MAX_PX}}
			className={[
				"group inline-flex h-7 cursor-pointer items-center gap-1.5 truncate rounded-sm border px-2 text-xs",
				"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
				active
					? "border-transparent bg-surface-tab-active text-foreground"
					: "border-transparent bg-surface-chrome text-muted-foreground hover:bg-surface-chrome-hover hover:text-foreground",
			].join(" ")}
		>
			<ChipGlyph kind={tab.content.kind} colorVar={accent} />
			<span
				className="truncate"
				style={accent && tab.content.kind === "ticket" ? {color: accent} : undefined}
			>
				{label.short}
			</span>
			<IconButton
				size="sm"
				onClick={(e) => {
					e.stopPropagation();
					onClose();
				}}
				aria-label={`Close tab ${label.short}`}
				className="ml-0.5 text-muted-foreground/70 opacity-0 group-hover:opacity-100 group-data-[tab-active]:opacity-100"
			>
				<X className="size-3" aria-hidden />
			</IconButton>
		</div>
	);
}

function ChipGlyph({kind, colorVar}: {kind: TabKind["kind"]; colorVar: string | null}) {
	if (kind === "topic") {
		return <ColorDot size="xs" color={colorVar ?? topicColorVar(undefined)} />;
	}
	if (kind === "ticket") {
		return <Ticket className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
	}
	return <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
}

interface OverflowMenuProps {
	tabs: ReaderTab[];
	activeTabIndex: number;
	setActiveTab: (this: void, i: number) => void;
	closeTab: (this: void, i: number) => void;
}

function OverflowMenu({tabs, activeTabIndex, setActiveTab, closeTab}: OverflowMenuProps) {
	return (
		<Popover>
			<PopoverTrigger asChild>
				<button
					type="button"
					data-testid="tab-strip-overflow"
					aria-label={`${tabs.length} tabs (overflow menu)`}
					className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-surface-chrome-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					<ChevronsRight className="size-3.5" aria-hidden />
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={6}
				className="w-80 max-w-[24rem] p-1"
			>
				<ul className="flex max-h-80 flex-col overflow-y-auto">
					{tabs.map((tab, index) => (
						<OverflowRow
							key={tab.id}
							tab={tab}
							active={index === activeTabIndex}
							onActivate={() => setActiveTab(index)}
							onClose={() => closeTab(index)}
						/>
					))}
				</ul>
			</PopoverContent>
		</Popover>
	);
}

function OverflowRow({
	tab,
	active,
	onActivate,
	onClose,
}: {
	tab: ReaderTab;
	active: boolean;
	onActivate: (this: void) => void;
	onClose: (this: void) => void;
}) {
	const label = useChipLabel(tab);
	const accent = useChipAccent(tab.content);
	return (
		<li
			className={[
				"group flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm",
				active ? "bg-surface-content-selected text-foreground" : "text-muted-foreground hover:bg-muted/40 hover:text-foreground",
			].join(" ")}
			onClick={onActivate}
		>
			<ChipGlyph kind={tab.content.kind} colorVar={accent} />
			<span className="flex-1 truncate" title={label.tooltip}>
				{label.short}
			</span>
			<button
				type="button"
				onClick={(e) => {
					e.stopPropagation();
					onClose();
				}}
				aria-label={`Close tab ${label.short}`}
				className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground group-hover:opacity-100"
			>
				<X className="size-3" aria-hidden />
			</button>
		</li>
	);
}

/*
 * Per-field selector helpers: keep useStore reads narrow so the strip
 * doesn't fan-out re-render on unrelated store mutations (C28.2 guard
 * BASELINE 0). Each hook subscribes to exactly the slice it needs.
 */

interface ChipLabel {
	short: string;
	tooltip: string;
}

/*
 * CAI-92: the chip names WHERE THE TAB CURRENTLY IS, not the last doc it
 * opened. A tab shows a reader only when its content reader is actually open
 * on its current floor (`nav.view`); otherwise it's showing that floor's list,
 * so the chip reads the floor name ("Docs" / "Tickets" / "Graph" / …). Reading
 * `nav.view` per-tab is why the chip subscribes to the nav store.
 *
 * Reader-open detection is per kind:
 *  - doc:    on the Docs floor with a non-empty back-stack (depth ≥ 1).
 *  - ticket: on the Tickets floor.
 *  - topic:  on the Topics floor.
 * A doc tab backed out to the list, or navigated to another floor, drops to
 * the floor name (the bug the operator reported: "Docs" list but chip said the doc).
 */
function floorLabel(view: ViewId): string {
	return VIEWS.find((v) => v.id === view)?.label ?? "Tab";
}

function useChipLabel(tab: ReaderTab): ChipLabel {
	const content = tab.content;
	const navView = useNav((s) => s.entries[tab.id]?.view ?? tab.origin);
	const docTitle = useDocTitle(content.kind === "doc" ? activeDocPath(content) : null);
	const ticketSummary = useTicketSummary(content.kind === "ticket" ? content.key : null);
	const topicTitle = useTopicTitle(content.kind === "topic" ? content.slug : null);

	if (content.kind === "doc") {
		// Doc tabs are the common case + the one the operator reported: a doc tab shows
		// its reader only on the Docs floor with a non-empty stack. Backed out
		// to the list, or navigated to another floor (Tickets/Graph/…), the
		// chip reads that floor's name instead of the stale doc title.
		const readerOpen = navView === "aidb" && content.backStack.length > 0;
		if (!readerOpen) {
			const floor = floorLabel(navView);
			return {short: floor, tooltip: floor};
		}
		const path = activeDocPath(content);
		const title = docTitle ?? basenameOf(path);
		return {short: title, tooltip: `${title}\n${path}`};
	}
	// Ticket / topic tabs are reserved reader kinds that fundamentally
	// represent their entity, so the chip always names it (the floor-name
	// treatment is doc-tab-only for now).
	if (content.kind === "ticket") {
		const summary = ticketSummary;
		return {
			short: summary ? `${content.key} · ${summary}` : content.key,
			tooltip: summary ? `${content.key}: ${summary}` : content.key,
		};
	}
	const title = topicTitle ?? content.slug;
	return {short: title, tooltip: `${title}\n#${content.slug}`};
}

function useChipAccent(content: TabKind): string | null {
	/*
	 * Devin #2: both selectors return the COMPUTED `string | null` from
	 * inside the selector instead of the raw `s.topics` array. zustand's
	 * default Object.is equality then bails out on every topic mutation
	 * that doesn't change THIS ticket's first-colored topic / THIS
	 * topic's color. The previous shape resubscribed the entire chip
	 * subtree on any topic edit (add/remove/reorder).
	 */
	const ticketColorKey = useStore((s) => {
		if (content.kind !== "ticket") return null;
		return topicColorKeyForTicket(s.topics, content.key);
	});
	const topicColor = useStore((s) => {
		if (content.kind !== "topic") return null;
		return s.topics.find((t) => t.slug === content.slug)?.color ?? null;
	});
	if (content.kind === "ticket") {
		return ticketColorKey ? topicColorVar(ticketColorKey) : null;
	}
	if (content.kind === "topic") {
		return topicColor ? topicColorVar(topicColor) : topicColorVar(undefined);
	}
	return null;
}

function useDocTitle(path: string | null): string | null {
	return useStore((s) => {
		if (!path) return null;
		const doc = s.aidbDocs.find((d) => d.path === path);
		return doc?.h1 ?? null;
	});
}

function useTicketSummary(key: string | null): string | null {
	return useStore((s) => {
		if (!key) return null;
		const cache = s.settings.ticketCache;
		if (!cache) return null;
		const buckets = [cache.jira, cache.referencedJira, cache.topicJira ?? []];
		for (const bucket of buckets) {
			const hit = bucket.find((issue) => issue.key === key);
			if (hit) return hit.summary;
		}
		return null;
	});
}

function useTopicTitle(slug: string | null): string | null {
	return useStore((s) => {
		if (!slug) return null;
		return s.topics.find((t) => t.slug === slug)?.title ?? null;
	});
}

function activeDocPath(content: Extract<TabKind, {kind: "doc"}>): string {
	const top = content.backStack[content.backStack.length - 1];
	return top ?? content.path;
}

function basenameOf(path: string): string {
	const last = path.split("/").pop() ?? path;
	return last.replace(/\.md$/i, "");
}
