import {forwardRef, memo, useEffect, useRef, type CSSProperties} from "react";
import {toast} from "sonner";
import {BookOpen, Copy, SquarePlus} from "lucide-react";
import {MetaText} from "./ui/index.ts";
import {ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger, Tooltip, TooltipContent, TooltipTrigger} from "../../shared/ui/index.ts";
import {folderOf} from "./adapters/path.ts";
import type {ParsedDoc} from "./core/index.ts";
import {
	getPrimaryEpic,
	type PreTicketEntry,
} from "./adapters/status-store.ts";
import {TopicAccentBars} from "./adapters/topic-accent-bars.tsx";
import type {DocRowPrimaryAction, NewTabGesture} from "./adapters/keybind-actions.ts";
import {matchesNewTabGesture} from "./adapters/use-keybind.ts";

/** aria-label verb tracking the configured left-click target, so a screen
 *  reader announces what the row will actually do (C33). */
const PRIMARY_ACTION_VERB: Record<DocRowPrimaryAction, string> = {
	reader: "Read",
	sheet: "Open details for",
	editor: "Open in editor:",
	launch: "Launch Claude on",
};

interface DocRowProps {
	doc: ParsedDoc;
	entry: PreTicketEntry | null;
	root: string;
	focused?: boolean;
	index?: number;
	style?: CSSProperties;
	measureIndex?: number;
	ariaSetSize?: number;
	ariaPosInSet?: number;
	primaryAction: DocRowPrimaryAction;
	newTabGesture: NewTabGesture;
	onPointerFocus?: (index: number) => void;
	/** Primary action - open the full-panel reader (C18.0r). */
	onOpenPrimary: (doc: ParsedDoc, entry: PreTicketEntry | null) => void;
	onOpenReader: (path: string) => void;
	onOpenTab: (path: string) => void;
	/** C40 - multi-select. When true, a modifier-click selects instead of
	 *  opening: ⌘/ctrl-click toggles this row, shift-click range-selects from the
	 *  anchor. A plain click still runs the primary action. */
	selectable?: boolean;
	selected?: boolean;
	/** True once ≥1 row is selected - reveals the leading checkbox so the user
	 *  can keep selecting by plain-clicking boxes (no modifier needed). Hidden
	 *  again when the selection is cleared. */
	selectionActive?: boolean;
	/** Select this row. `shiftKey` → range-select from the last-toggled row
	 *  (the parent owns the anchor); otherwise toggle this one. */
	onToggleSelect?: (index: number, shiftKey: boolean) => void;
	/** C37.2 - palette keys for the left-edge accent bars (up to 3, in rail
	 *  order, leftmost = primary identity, others = membership overlays).
	 *  Pre-computed at the view level via `topicColorKeysForDoc` so per-row
	 *  rendering doesn't defeat Zustand's reference-equality bailout. */
	topicColors?: string[];
	/** C37.2 - reserve the 11 px bar slot even when this row has zero colors,
	 *  so column alignment holds across rows in a list that has at least one
	 *  colored doc. Set by `AidbView` based on whether any visible doc has
	 *  colored-topic membership; collapses the slot to 0 when none do. */
	reserveBarSlot?: boolean;
}

export interface DocRowPrimaryActionHandlers {
	reader(): void;
	detail(): void;
	editor(): void;
	launch(): void;
}

export function dispatchDocRowPrimaryAction(
	primaryAction: DocRowPrimaryAction,
	handlers: DocRowPrimaryActionHandlers,
): void {
	switch (primaryAction) {
		case "sheet":
			handlers.detail();
			return;
		case "editor":
			handlers.editor();
			return;
		case "launch":
			handlers.launch();
			return;
		case "reader":
		default:
			handlers.reader();
	}
}

/**
 * 32-px collapsed row. Click anywhere opens the full-panel reader
 * (C18.0r). The web context menu keeps navigation and path-copy actions;
 * write affordances remain desktop-only.
 */
const DocRowComponent = forwardRef<HTMLLIElement, DocRowProps>(function DocRow({
	doc,
	entry,
	root,
	focused = false,
	index,
	onPointerFocus,
	onOpenReader,
	selectable = false,
	selected = false,
	selectionActive = false,
	onToggleSelect,
	topicColors,
	reserveBarSlot = false,
	style,
	measureIndex,
	ariaSetSize,
	ariaPosInSet,
	primaryAction,
	newTabGesture,
	onOpenPrimary,
	onOpenTab,
}: DocRowProps, forwardedRef) {
	const primaryEpic = getPrimaryEpic(entry);
	const folder = folderOf(doc.path);
	const tags = entry?.tags ?? [];
	const interactiveElement = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (focused) interactiveElement.current?.focus({preventScroll: true});
	}, [focused]);

	async function copyPath() {
		const absolute = `${root}/${doc.path}`;
		try {
			await navigator.clipboard.writeText(absolute);
			toast.success("Path copied");
		} catch (error) {
			toast.error(`Failed to copy: ${(error as Error).message}`);
		}
	}

	return (
		<li
			ref={forwardedRef}
			data-index={measureIndex}
			style={style}
			aria-setsize={ariaSetSize}
			aria-posinset={ariaPosInSet}
			className="flex flex-col"
		>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div
						ref={interactiveElement}
						role="button"
						tabIndex={0}
						aria-label={`${PRIMARY_ACTION_VERB[primaryAction]} ${doc.basename}`}
						data-row-idx={index}
						data-walk="corpus-tree-row"
						onClick={(event) => {
							// CAI-100 slice D2 - modifier-click opens the doc as
							// a NEW background tab. F3 design rule: a non-⌘/⇧
							// modifier is the new-tab gesture (default ⌥); `⌘`/`⇧`
							// stay reserved for C40 multi-select (handled below).
							// The gesture is user-configurable (Behavior settings)
							// and resolved through `matchesNewTabGesture`. D1
							// shipped this hardcoded as ⌥.
							if (matchesNewTabGesture(event, newTabGesture)) {
								event.preventDefault();
								onOpenTab(doc.path);
								return;
							}
							// C40 - a modifier-click selects instead of opening:
							// shift = range from anchor, ⌘/ctrl = toggle this row.
							// A plain click runs the configured primary action.
							if (selectable && (event.shiftKey || event.metaKey || event.ctrlKey)) {
								event.preventDefault();
								onToggleSelect?.(index ?? 0, event.shiftKey);
								return;
							}
							onOpenPrimary(doc, entry);
						}}
						onAuxClick={(event) => {
							// Middle-click = same as ⌥-click - open in a new
							// background tab. Browser-tab parity.
							if (event.button === 1) {
								event.preventDefault();
								onOpenTab(doc.path);
							}
						}}
						onKeyDown={(event) => {
							// Skip when the event originated from a focused child
							// (e.g. the Launch button) - that has its own handler.
							if (event.target !== event.currentTarget) return;
							if (event.key === "Enter" || event.key === " ") {
								// Devin (PR #98 #4 + #5) - stopPropagation here
								// is load-bearing. The row div has DOM focus
								// when it was last clicked, so the React
								// onKeyDown fires; the bubbled native event
								// would ALSO be picked up by the window-level
								// keydown listener in aidb-view, which calls
								// `el.click()` → openPrimary AGAIN OR (for
								// ⌥Enter) hits its own openTab branch. Result
								// was a double-fire - two duplicate background
								// tabs on a single ⌥Enter, or two primary-
								// action invocations on plain Enter. The
								// double-fire was pre-existing for Enter but
								// only became visible-as-bug under the slice-
								// D1 ⌥Enter path where each fire is non-
								// idempotent (always-append for newTab).
								event.stopPropagation();
								// CAI-100 slice D2 - modifier+Enter mirrors the
								// modifier-click rule: open this doc as a new
								// background tab instead of running the primary
								// action. Keyboard nav parity for keyboard-only
								// users. Resolves through the same configurable
								// gesture as the click path (default ⌥Enter).
								if (
									event.key === "Enter" &&
									matchesNewTabGesture(event, newTabGesture)
								) {
									event.preventDefault();
									onOpenTab(doc.path);
									return;
								}
								event.preventDefault();
								onOpenPrimary(doc, entry);
							}
						}}
						onMouseDown={(event) => {
							// Only adopt focus on left-click - let right-click route
							// through the ContextMenu without stealing focus.
							if (event.button === 0) onPointerFocus?.(index ?? 0);
						}}
						className={[
							"group relative flex h-8 w-full cursor-pointer items-center gap-2 rounded-md border px-2 text-left transition-colors",
							"hover:bg-surface-content/70 focus-visible:outline-2 focus-visible:outline-ring",
							selected ? "border-accent bg-accent/10" : "bg-surface-content",
							focused
								? "border-accent/60 ring-1 ring-accent/40 ring-offset-1 ring-offset-surface-content"
								: "",
						].join(" ")}
					>
						{/* C37.2 - left-edge topic-color accent bar(s). Outermost: bars
						 *  are identity, checkbox is interaction, RowStatus is current
						 *  state. List-conditional slot reservation prevents the 11 px
						 *  slot from eating the title-truncation budget on lists with
						 *  no topic coloring at all. */}
						{(reserveBarSlot || (topicColors && topicColors.length > 0)) && (
							<TopicAccentBars colors={topicColors ?? []} />
						)}
						{selectable && selectionActive && (
							<input
								type="checkbox"
								checked={selected}
								// Once selection is active, a plain checkbox click toggles
								// (no modifier needed); shift still range-selects. Stop the
								// row's open-action from firing.
								onClick={(event) => {
									event.stopPropagation();
									onToggleSelect?.(index ?? 0, event.shiftKey);
								}}
								onChange={() => {}}
								className="size-3.5 shrink-0 cursor-pointer accent-accent"
								aria-label={`Select ${doc.basename}`}
							/>
						)}
						{doc.suffix !== "none" && <MetaText>{doc.suffix}</MetaText>}
						<span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
							{doc.h1 ?? doc.basename}
							{folder && (
								<span className="ml-1.5 text-[11px] text-muted-foreground/70">
									{folder}
								</span>
							)}
						</span>
						{primaryEpic && <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{primaryEpic}</span>}
						{tags.length > 0 && <TagCountChip tags={tags} />}
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent>
					<ContextMenuItem onClick={() => onOpenReader(doc.path)}>
						<BookOpen />
						Read in panel
					</ContextMenuItem>
					<ContextMenuItem
						onClick={() => onOpenTab(doc.path)}
					>
						<SquarePlus />
						Open in new tab
					</ContextMenuItem>
					<ContextMenuSeparator />
					<ContextMenuItem onClick={() => void copyPath()}>
						<Copy />
						Copy path
					</ContextMenuItem>
				</ContextMenuContent>
			</ContextMenu>
		</li>
	);
});

function stylesEqual(previousStyle: CSSProperties | undefined, nextStyle: CSSProperties | undefined): boolean {
	if (previousStyle === nextStyle) return true;
	if (previousStyle === undefined || nextStyle === undefined) return false;
	const previousKeys = Object.keys(previousStyle) as Array<keyof CSSProperties>;
	const nextKeys = Object.keys(nextStyle) as Array<keyof CSSProperties>;
	if (previousKeys.length !== nextKeys.length) return false;
	return previousKeys.every((propertyName) => Object.is(previousStyle[propertyName], nextStyle[propertyName]));
}

function docRowPropsEqual(previousProps: DocRowProps, nextProps: DocRowProps): boolean {
	return (
		previousProps.doc === nextProps.doc &&
		previousProps.entry === nextProps.entry &&
		previousProps.root === nextProps.root &&
		previousProps.focused === nextProps.focused &&
		previousProps.index === nextProps.index &&
		stylesEqual(previousProps.style, nextProps.style) &&
		previousProps.measureIndex === nextProps.measureIndex &&
		previousProps.ariaSetSize === nextProps.ariaSetSize &&
		previousProps.ariaPosInSet === nextProps.ariaPosInSet &&
		previousProps.primaryAction === nextProps.primaryAction &&
		previousProps.newTabGesture === nextProps.newTabGesture &&
		previousProps.onPointerFocus === nextProps.onPointerFocus &&
		previousProps.onOpenPrimary === nextProps.onOpenPrimary &&
		previousProps.onOpenReader === nextProps.onOpenReader &&
		previousProps.onOpenTab === nextProps.onOpenTab &&
		previousProps.selectable === nextProps.selectable &&
		previousProps.selected === nextProps.selected &&
		previousProps.selectionActive === nextProps.selectionActive &&
		previousProps.onToggleSelect === nextProps.onToggleSelect &&
		previousProps.topicColors === nextProps.topicColors &&
		previousProps.reserveBarSlot === nextProps.reserveBarSlot
	);
}

export const DocRow = memo(DocRowComponent, docRowPropsEqual);


function TagCountChip({tags}: {tags: string[]}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="shrink-0 rounded bg-surface-sunken px-1.5 py-0 text-[10px] text-muted-foreground">
					#{tags.length}
				</span>
			</TooltipTrigger>
			<TooltipContent side="top" align="end">
				<div className="flex flex-wrap gap-1">
					{tags.map((tag) => (
						<span key={tag} className="font-mono text-[10px]">
							#{tag}
						</span>
					))}
				</div>
			</TooltipContent>
		</Tooltip>
	);
}
