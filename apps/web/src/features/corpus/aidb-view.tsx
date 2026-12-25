// The desktop tokens are scoped to .corpus-desktop, which this component's root
// carries. Importing here means no consumer, route or story, can forget them.
import "./ui/corpus-desktop.css";
import {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps} from "react";
import {Loader2Icon, RefreshCcw} from "lucide-react";
import {scoreBm25, tokenize} from "./core/index.ts";
import {bodyIndexCoverage, bodyIndexFor, indexBodySlice, type BodyIndexCoverage} from "./body-index.ts";
import {buildLaunchPlan} from "./adapters/claude-code-launcher.ts";
import {openPath} from "./adapters/opener.ts";
import {ProjectResolver} from "./adapters/project-resolver.ts";
import {useDebouncedValue} from "./adapters/use-debounced-value.ts";
import {useLayoutRange} from "../../shared/layoutRange.ts";
import {CorpusDesktop, ResizeHandle} from "./ui/index.ts";
import {Button, Input} from "../../shared/ui/index.ts";
import {DetailHost} from "./adapters/detail-host.tsx";
import {DetailHostHeader} from "./adapters/detail-host-header.tsx";
import {useShell} from "./adapters/shell-context.tsx";
import {matchesNewTabGesture} from "./adapters/use-keybind.ts";
import {
	PeekRail,
	PEEK_RAIL_DEFAULT_WIDTH,
	PEEK_RAIL_MAX_WIDTH,
	PEEK_RAIL_MIN_WIDTH,
	type PeekRailItem,
} from "./adapters/peek-rail.tsx";
import {useLinkedDocument, type InboxMachine, type LinkedDocument} from "./linked-document.ts";
import {rowIndicator} from "./row-indicator.ts";
import {useAidbNav, useNavStoreApi, usePatchAidb} from "./adapters/nav-context.tsx";
import {VIEWS} from "./adapters/views.ts";
import {allKnownTags} from "./adapters/status-store.ts";
import {useStore} from "./adapters/store.ts";
import {topicColorKeysForDoc} from "./adapters/topics-helpers.ts";
import {applySelectionToggle} from "./selection.ts";
import {BulkActionBar} from "./bulk-action-bar.tsx";
import {DocDetailOverlay} from "./doc-detail-content.tsx";
import {DocReader} from "./doc-reader.tsx";
import {dispatchDocRowPrimaryAction, DocRow} from "./doc-row.tsx";
import {getPrimaryEpic, type PreTicketEntry} from "./adapters/status-store.ts";
import {SUFFIX_FILTERS, entryBucket, type StatusFilter} from "./filters.ts";
import {toast} from "sonner";
import type {ParsedDoc} from "./core/index.ts";
import {useVirtualizer} from "@tanstack/react-virtual";

/** Trailing debounce on the search query before BM25 re-ranks (CAI-163). */
const SEARCH_DEBOUNCE_MS = 150;
const EMPTY_TOPIC_COLORS: string[] = [];

const STATUS_BUCKET_LABEL: Record<Exclude<StatusFilter, "all">, string> = {
	pipeline: "Pipeline",
	promoted: "Promoted",
	library: "Library",
	unclassified: "Unclassified",
};

const STATUS_BUCKET_ORDER: Exclude<StatusFilter, "all">[] = [
	"pipeline",
	"promoted",
	"library",
	"unclassified",
];

function coverageLabel(coverage: BodyIndexCoverage, documentCount: number): string {
	const label = `body search covers ${String(coverage.covered)} of ${String(documentCount)} documents`;
	if (coverage.outdated === 0) return label;
	return `${label}; ${String(coverage.outdated)} changed documents still match their earlier text`;
}

/** Runs `callback` in a later task, letting the browser paint first; returns a cancel. */
function afterYield(callback: () => void): () => void {
	const channel = new MessageChannel();
	channel.port1.onmessage = () => {
		channel.port1.close();
		callback();
	};
	channel.port2.postMessage(null);
	return () => channel.port1.close();
}

function isTextEditingTarget(t: EventTarget | null): boolean {
	if (!(t instanceof HTMLElement)) return false;
	if (t instanceof HTMLInputElement) return true;
	if (t instanceof HTMLTextAreaElement) return true;
	return t.isContentEditable;
}

const NO_INBOX_MACHINE: InboxMachine = {nodeId: undefined, known: false};

function HiddenOnPhone({children}: {children: React.ReactNode}): React.ReactNode {
	return useLayoutRange() === "phone" ? null : children;
}

export function AidbView({inbox = NO_INBOX_MACHINE}: {inbox?: InboxMachine}) {
	// C28.1 - per-field selectors. The docs list no longer re-renders when
	// unrelated slices change (topics/handoffs/journal/secrets/jiraMirror/
	// ticketCache). All are stable refs: data fields + useCallback'd writers.
	const aidbDocs = useStore((s) => s.aidbDocs);
	const aidbBodies = useStore((s) => s.aidbBodies);
	const aidbRoot = useStore((s) => s.aidbRoot);
	const aidbReady = useStore((s) => s.aidbReady);
	const settings = useStore((s) => s.settings);
	const topics = useStore((s) => s.topics);

	// C37.2 - pre-compute the per-doc topic colors ONCE per (topics, aidbDocs)
	// change, not per-row per-render. Per-row useStore selectors that build
	// fresh arrays defeat Zustand's reference-equality bailout (see
	// [[project_zustand_decision]]). The reserveBarSlot flag is list-
	// conditional: collapse the 11 px slot to 0 when no doc in the visible
	// corpus carries any colored-topic membership, so doc-title truncation
	// budgets are preserved on lists with no topic coloring at all.
	const docColorMap = useMemo(() => {
		const m = new Map<string, string[]>();
		for (const doc of aidbDocs) {
			const colors = topicColorKeysForDoc(topics, doc.path);
			if (colors.length > 0) m.set(doc.path, colors);
		}
		return m;
	}, [topics, aidbDocs]);
	const reserveBarSlot = docColorMap.size > 0;
	const refreshAidb = useStore((s) => s.refreshAidb);
	const {
		aidbStatusFilter,
		setAidbStatusFilter,
		tabs,
		activeTabIndex,
		readerDocPath,
		readerDepth,
		openReader,
		openTab,
		requestLaunch,
		readerBack,
		closeReader,
	} = useShell();
	// CAI-92 PR2b - the Docs floor's list state is per-tab. It reads from the
	// active tab's nav slice and writes through `patchAidb`, so two tabs on the
	// Docs floor keep independent search / filters / focus, and switching tabs
	// restores each one's. Reads go through the dedicated nav-store context
	// (not `useShell`), so a keystroke here doesn't re-render the rest of the
	// shell (CAI-72). `selected` (bulk-action) stays local + ephemeral;
	// `aidbStatusFilter` stays shell-global; per-tab scrollTop is a follow-up.
	const {suffixFilter, tagFilter, search, focusedIndex, detailPath} = useAidbNav();
	const patchAidb = usePatchAidb();
	// Raw store handle for reading the LIVE focusedIndex inside the keydown
	// handler - rapid j/k repeats fire before React re-renders, so the closure
	// value goes stale (Devin PR 116); `getState()` reflects the previous patch
	// synchronously, so successive presses chain correctly.
	const navStoreApi = useNavStoreApi();
	// C40 - multi-select. The Set persists across filter changes (a selected doc
	// filtered out of view stays selected); the anchor drives shift-range.
	const [selected, setSelected] = useState<Set<string>>(() => new Set());
	const selectionAnchorRef = useRef<number | null>(null);
	const scrollElementRef = useRef<HTMLDivElement>(null);
	const readerReturnScrollTopRef = useRef<number | null>(null);

	// C18.0r - the active doc for the full-panel reader. Identity lives in
	// shell-context (single source of truth); resolve it to a ParsedDoc
	// here; a path outside the listing is read, or looked for among the waiting documents.
	const listedDoc = useMemo(
		() => (readerDocPath ? aidbDocs.find((d) => d.path === readerDocPath) ?? null : null),
		[readerDocPath, aidbDocs],
	);
	const linked = useLinkedDocument(listedDoc ? null : readerDocPath, aidbReady, inbox);
	const readerDoc = listedDoc ?? (linked?.kind === "shown" ? linked.doc : null);
	const aidbUnreadableBodies = useStore((s) => s.aidbUnreadableBodies);
	const readerBodyKey = listedDoc ? `${aidbRoot ?? ""}/${listedDoc.path}` : undefined;
	const readerBody = readerBodyText(linked, readerBodyKey, aidbBodies);
	const aidbUnconfirmedBodies = useStore((s) => s.aidbUnconfirmedBodies);
	const readerBodyUnconfirmed = readerBodyKey !== undefined && aidbUnconfirmedBodies.has(readerBodyKey);
	const readerBodyLoading = readerBodyKey !== undefined
		&& readerBody === undefined
		&& !aidbUnreadableBodies.has(readerBodyKey);

	/*
	 * CAI-71 / CAI-92 - back-affordance label for the DetailHost header. Names
	 * where `readerBack()` walks to, so the chrome doesn't lie (Devin #91).
	 *  - depth > 1 (navigated via wikilink/backlink) → previous doc's title
	 *    (h1 if indexed, otherwise basename), from the back-stack at depth-2.
	 *  - depth 1 (root doc) → the tab origin floor's label ("Docs", "Graph",
	 *    …). Back here returns to that LIST (keeping the tab open) - it does
	 *    NOT close the tab (operator 2026-06-02). The list itself has no reader and
	 *    no header, so the "nothing to go back to" state needs no label.
	 *  - no active doc tab → undefined (block isn't rendered anyway).
	 *
	 * DetailHostHeader applies `max-w-[12ch] truncate` CSS-side, so the
	 * label can pass through untrimmed at any length.
	 */
	const readerBackLabel = useMemo(() => {
		if (readerDocPath === null) return undefined;
		const active = tabs[activeTabIndex];
		if (!active || active.content.kind !== "doc") return undefined;
		if (readerDepth > 1) {
			const stack = active.content.backStack;
			const previousPath = stack[stack.length - 2];
			if (!previousPath) return undefined;
			const previousDoc = aidbDocs.find((d) => d.path === previousPath);
			// `.md` stripped uniformly from every fallback (matches the
			// `docLabel` convention used by the BacklinksPane - Devin
			// review). h1 typically has no extension so the strip is a
			// no-op for that branch.
			return (
				previousDoc?.h1 ??
				previousDoc?.basename ??
				previousPath.split("/").pop() ??
				previousPath
			).replace(/\.md$/i, "");
		}
		// depth 1 → back to the origin floor's list.
		return VIEWS.find((v) => v.id === active.origin)?.label ?? "Back";
	}, [readerDocPath, readerDepth, tabs, activeTabIndex, aidbDocs]);

	const tags = useMemo(() => allKnownTags(settings.statuses), [settings.statuses]);

	// Bucket counts across the whole doc set (independent of filters), so the
	// chips show "what's available" rather than "what's left after filtering."
	const bucketCounts = useMemo(() => {
		const counts: Record<Exclude<StatusFilter, "all">, number> = {
			pipeline: 0,
			promoted: 0,
			library: 0,
			unclassified: 0,
		};
		for (const doc of aidbDocs) {
			const entry = settings.statuses[doc.path] ?? null;
			counts[entryBucket(entry)]++;
		}
		return counts;
	}, [aidbDocs, settings.statuses]);

	const bodyIndex = useMemo(() => bodyIndexFor(aidbDocs, aidbRoot ?? ""), [aidbDocs, aidbRoot]);
	// Every read below goes through this snapshot, so no render mixes one index's results with another's.
	const indexSnapshot = useSyncExternalStore(bodyIndex.subscribe, bodyIndex.getSnapshot, bodyIndex.getSnapshot);
	// Each slice is bounded in posting updates and yields between slices, so a remount
	// or a body burst never holds the main thread for the whole corpus (CAI-2137).
	useEffect(() => {
		let cancelNextSlice: (() => void) | undefined;
		const runSlice = (): void => {
			const remaining = indexBodySlice(bodyIndex, aidbBodies);
			if (remaining) cancelNextSlice = afterYield(runSlice);
		};
		runSlice();
		return () => cancelNextSlice?.();
	}, [aidbBodies, bodyIndex]);
	const coverage = useMemo(() => bodyIndexCoverage(indexSnapshot, aidbBodies), [aidbBodies, indexSnapshot]);

	// Debounce the query that drives ranking so the input stays responsive: a
	// burst of keystrokes re-scores once on the trailing edge, not per key.
	// Scoring touches every doc (and, for a short trailing prefix, a slice of
	// the vocabulary), which is heavy enough to lag at corpus scale. The input
	// itself stays bound to `search`, so typing is never blocked.
	const debouncedSearch = useDebouncedValue(search, SEARCH_DEBOUNCE_MS);

	const filtered = useMemo(() => {
		const tagQ = tagFilter.trim().toLowerCase();
		const passesFilters = (doc: (typeof aidbDocs)[number]): boolean => {
			if (suffixFilter !== "all" && doc.suffix !== suffixFilter) return false;
			const entry = settings.statuses[doc.path] ?? null;
			if (aidbStatusFilter !== "all" && entryBucket(entry) !== aidbStatusFilter) return false;
			if (tagQ) {
				const docTags = entry?.tags ?? [];
				if (!docTags.some((t) => t.toLowerCase().includes(tagQ))) return false;
			}
			return true;
		};
		// No text query (or punctuation-only) → keep the natural doc order, just
		// apply the orthogonal filters.
		if (tokenize(debouncedSearch).length === 0) {
			return aidbDocs.filter(passesFilters);
		}
		// Otherwise rank by BM25 relevance, then drop anything the filters exclude.
		// `prefixLastToken` keeps results live as the user types the last word
		// (`widg` → `widget`).
		return scoreBm25(indexSnapshot.bodyIndex.index, debouncedSearch, {prefixLastToken: true})
			.sort((a, b) => b.score - a.score)
			.map((r) => r.doc)
			.filter(passesFilters);
	}, [aidbDocs, indexSnapshot, settings.statuses, suffixFilter, aidbStatusFilter, tagFilter, debouncedSearch]);
	const searchIsPartial = tokenize(debouncedSearch).length > 0 && coverage.covered < aidbDocs.length;
	const filteredReference = useRef(filtered);
	filteredReference.current = filtered;
	const listVirtualizer = useVirtualizer({
		count: filtered.length,
		getScrollElement: () => scrollElementRef.current,
		estimateSize: () => 38,
		initialRect: {width: 0, height: 900},
		overscan: 10,
		getItemKey: (index) => filtered[index]?.path ?? index,
	});
	const virtualRows = listVirtualizer.getVirtualItems();
	const focusRow = useCallback(
		(index: number) => {
			patchAidb({focusedIndex: index});
			listVirtualizer.scrollToIndex(index, {align: "auto"});
		},
		[listVirtualizer, patchAidb],
	);
	const resetListForFilter = useCallback(() => {
		patchAidb({focusedIndex: null});
		listVirtualizer.scrollToOffset(0);
	}, [listVirtualizer, patchAidb]);

	useEffect(() => {
		if (focusedIndex === null) return;
		if (filtered.length === 0) {
			patchAidb({focusedIndex: null});
			return;
		}
		if (focusedIndex >= filtered.length) {
			focusRow(filtered.length - 1);
		}
	}, [filtered.length, focusRow, focusedIndex, patchAidb]);

	// C40 - toggle a row's selection. Shift extends a contiguous range from the
	// last-toggled row (over the CURRENT filtered order), matching Finder/list
	// conventions. A plain click toggles one and moves the anchor.
	const toggleSelect = useCallback(
		(index: number, shiftKey: boolean) => {
			const currentFiltered = filteredReference.current;
			// Capture the anchor now: `setSelected`'s updater runs lazily. When
			// batched with a pending update, it would read this ref after the write
			// below overwrites it with the new index.
			const anchorAtClick = selectionAnchorRef.current;
			setSelected((prev) =>
				applySelectionToggle(
					prev,
					currentFiltered.map((doc) => doc.path),
					index,
					anchorAtClick,
					shiftKey,
				),
			);
			selectionAnchorRef.current = index;
		},
		[],
	);

	const selectAllFiltered = useCallback(() => {
		setSelected(new Set(filtered.map((d) => d.path)));
	}, [filtered]);

	const clearSelection = useCallback(() => {
		setSelected(new Set());
		selectionAnchorRef.current = null;
	}, []);

	const openRowReader = useCallback(
		(path: string) => {
			readerReturnScrollTopRef.current = scrollElementRef.current?.scrollTop ?? null;
			openReader(path);
		},
		[openReader],
	);
	const readerBackPreservingScroll = useCallback(() => {
		const retainedScrollTop = readerReturnScrollTopRef.current;
		readerBack();
		if (retainedScrollTop === null) return;
		requestAnimationFrame(() => {
			if (scrollElementRef.current !== null) scrollElementRef.current.scrollTop = retainedScrollTop;
		});
	}, [readerBack]);
	const openRowTab = useCallback(
		(path: string) => openTab({kind: "doc", path, backStack: [path]}, {newTab: true}),
		[openTab],
	);
	const toggleRowSelection = useCallback(
		(index: number, shiftKey: boolean) => toggleSelect(index, shiftKey),
		[toggleSelect],
	);
	const openRowPrimary = useCallback(
		(doc: (typeof aidbDocs)[number], entry: PreTicketEntry | null) => {
			dispatchDocRowPrimaryAction(settings.docRowPrimaryAction, {
				reader: () => openRowReader(doc.path),
				detail: () => patchAidb({detailPath: doc.path}),
				editor: () => {
					void openPath(`${aidbRoot ?? ""}/${doc.path}`).catch((error: unknown) => {
						toast.error(`Failed to open ${doc.basename}: ${error instanceof Error ? error.message : String(error)}`);
					});
				},
				launch: () => {
					const project = new ProjectResolver(settings.projectMap).resolve(doc.path);
					const primaryEpic = getPrimaryEpic(entry);
					const ticketKey =
						primaryEpic && /^[A-Z]{2,}-\d+$/.test(primaryEpic) ? primaryEpic : undefined;
					const root = aidbRoot ?? "";
					const plan = buildLaunchPlan({
						variant: project ? "plan-in-repo" : "doc-in-aidb",
						cwd: project ? project.localPath : root,
						docAbsolutePath: `${root}/${doc.path}`,
						suffix: doc.suffix,
						status: entry?.status ?? undefined,
						ticketKey,
					});
					requestLaunch(plan.cwd, plan.prompt);
				},
			});
		},
		[aidbRoot, openRowReader, patchAidb, requestLaunch, settings.docRowPrimaryAction, settings.projectMap],
	);

	// CAI-99 (E0 B2) - peek-rail rows mirror the visible list. Pre-compute the
	// minimap items so the rail (a presentational, store-free component) never
	// derives per-row inside render (C28.2 ratchet + reference-equality bailout,
	// same discipline as docColorMap). The rail only mounts while the reader is
	// open, so this memo is dormant on the plain list.
	const railItems: PeekRailItem[] = useMemo(
		() =>
			filtered.map((doc) => ({
				id: doc.path,
				title: doc.h1 ?? doc.basename,
				tone: rowIndicator(settings.statuses[doc.path] ?? null, settings.jiraMirror).tone,
				topicColors: docColorMap.get(doc.path) ?? [],
			})),
		[filtered, settings.statuses, settings.jiraMirror, docColorMap],
	);

	// Rail click routing mirrors the doc-row matrix: configured gesture (default
	// ⌥) or middle-click → new background tab; ⌘/⇧/⌃ → C40 multi-select toggle;
	// plain click → activate as the reader (foreground swap within the tab,
	// NOT a back-stack push - that's wikilink behaviour).
	const onRailActivate = useCallback(
		(path: string, e: React.MouseEvent) => {
			if (e.button === 1 || matchesNewTabGesture(e, settings.newTabGesture)) {
				openTab({kind: "doc", path, backStack: [path]}, {newTab: true});
				return;
			}
			if (e.shiftKey || e.metaKey || e.ctrlKey) {
				const idx = filtered.findIndex((d) => d.path === path);
				if (idx >= 0) toggleSelect(idx, e.shiftKey);
				return;
			}
			// `replace` → swap the reader's top-of-stack instead of pushing, so
			// rail browsing stays depth-1 (Back returns to the list, not through
			// every doc you glanced at). Devin PR 119.
			openReader(path, {replace: true});
		},
		[filtered, settings.newTabGesture, openTab, openReader, toggleSelect],
	);

	// CAI-101 - peek-rail width is resizable + collapsible, persisted in
	// settings. Local state drives live drag (smooth, no settings write per
	// move); `onCommit` persists on release. Collapse is a discrete toggle
	// (double-click the handle): width 0 ↔ the last open width. Seeded once from
	// settings at mount.
	const updateSettings = useStore((s) => s.updateSettings);
	const [railWidth, setRailWidth] = useState(
		() => settings.peekRailWidth ?? PEEK_RAIL_DEFAULT_WIDTH,
	);
	// The width to restore to when un-collapsing. Persisted (peekRailLastOpenWidth)
	// so collapse → restart → restore keeps the user's last open size (Devin PR 120).
	const lastOpenRailWidth = useRef(
		settings.peekRailLastOpenWidth || railWidth || PEEK_RAIL_DEFAULT_WIDTH,
	);
	// AidbView mounts before the async settings load finishes, so the useState
	// initializer above sees DEFAULT_SETTINGS (52). One-shot hydrate the real
	// persisted width once the store is ready - guarded so it never fights a
	// live drag afterwards (Devin PR 120). `ready` flips once, post-load.
	const storeReady = useStore((s) => s.ready);
	const persistedRailWidth = settings.peekRailWidth;
	const persistedLastOpen = settings.peekRailLastOpenWidth;
	const railWidthHydrated = useRef(false);
	useEffect(() => {
		if (!storeReady || railWidthHydrated.current) return;
		railWidthHydrated.current = true;
		const w = persistedRailWidth ?? PEEK_RAIL_DEFAULT_WIDTH;
		setRailWidth(w);
		lastOpenRailWidth.current =
			persistedLastOpen || (w > 0 ? w : PEEK_RAIL_DEFAULT_WIDTH);
	}, [storeReady, persistedRailWidth, persistedLastOpen]);
	// Persist the effective width + the remembered open width together (atomic
	// write so a force-quit can't tear them). `lastOpenRailWidth.current` must be
	// set by the caller before calling.
	const persistRailWidth = useCallback(
		(effective: number) =>
			void updateSettings({
				peekRailWidth: effective,
				peekRailLastOpenWidth: lastOpenRailWidth.current,
			}),
		[updateSettings],
	);
	const onRailResize = useCallback((w: number) => {
		setRailWidth(w);
		if (w > 0) lastOpenRailWidth.current = w;
	}, []);
	const toggleRailCollapsed = useCallback(() => {
		// NB: compute + persist OUTSIDE setRailWidth's updater - calling the store
		// setter inside a state updater runs it during React's render phase →
		// "Cannot update a component while rendering a different component"
		// (StoreProvider). The updater must stay pure.
		if (railWidth === 0) {
			const restored = lastOpenRailWidth.current || PEEK_RAIL_DEFAULT_WIDTH;
			setRailWidth(restored);
			persistRailWidth(restored);
		} else {
			lastOpenRailWidth.current = railWidth;
			setRailWidth(0);
			persistRailWidth(0);
		}
	}, [railWidth, persistRailWidth]);

	useEffect(() => {
		// Carried over from the desktop unchanged (task 5.8): the keymap is one
		// branch per key, and splitting it here would fork the two copies.
		// eslint-disable-next-line sonarjs/cognitive-complexity
		function onKey(e: KeyboardEvent) {
			// Reader owns the keyboard while it's the active surface - the
			// list is unmounted under it; j/k/Enter must not move a hidden
			// selection or re-open docs behind the reader.
			if (readerDocPath) return;
			if (isTextEditingTarget(e.target)) return;
			// CAI-100 slice D2 - modifier+Enter on the focused row opens that
			// doc in a new background tab (keyboard parity with modifier-click).
			// The gesture is user-configurable (default ⌥Enter); resolved via
			// `matchesNewTabGesture`. This must run BEFORE the generic-modifier
			// bail below so the configured combo (incl. ⌃Enter) gets through.
			if (
				e.key === "Enter" &&
				focusedIndex !== null &&
				matchesNewTabGesture(e, settings.newTabGesture)
			) {
				const focused = filtered[focusedIndex];
				if (focused) {
					e.preventDefault();
					openTab(
						{kind: "doc", path: focused.path, backStack: [focused.path]},
						{newTab: true},
					);
				}
				return;
			}
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (filtered.length === 0) return;
			if (e.key === "j" || e.key === "ArrowDown") {
				e.preventDefault();
				const s = navStoreApi.getState();
				const cur = s.entries[s.activeId]?.aidb.focusedIndex ?? null;
				focusRow(cur === null ? 0 : Math.min(cur + 1, filtered.length - 1));
				return;
			}
			if (e.key === "k" || e.key === "ArrowUp") {
				e.preventDefault();
				const s = navStoreApi.getState();
				const cur = s.entries[s.activeId]?.aidb.focusedIndex ?? null;
				focusRow(cur === null ? 0 : Math.max(cur - 1, 0));
				return;
			}
			if (e.key === "Escape") {
				if (focusedIndex !== null) {
					e.preventDefault();
					patchAidb({focusedIndex: null});
				}
				return;
			}
			if (e.key === "Enter" && focusedIndex !== null) {
				const focused = filtered[focusedIndex];
				if (focused) {
					e.preventDefault();
					openRowPrimary(focused, settings.statuses[focused.path] ?? null);
				}
				return;
			}
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [filtered, focusRow, focusedIndex, readerDocPath, openRowPrimary, openTab, patchAidb, navStoreApi, settings.newTabGesture, settings.statuses]);

	useEffect(() => {
		if (focusedIndex === null) return;
		listVirtualizer.scrollToIndex(focusedIndex, {align: "auto"});
	}, [focusedIndex, listVirtualizer]);

	const changeStatusFilter = useCallback(
		(nextStatusFilter: StatusFilter) => {
			setAidbStatusFilter(nextStatusFilter);
			resetListForFilter();
		},
		[resetListForFilter, setAidbStatusFilter],
	);

	const tagPlaceholder =
		tags.length > 0 ? `Filter by tag (${tags.slice(0, 3).join(", ")}${tags.length > 3 ? "…" : ""})` : "Filter by tag";

	// E0.pre 3b - the list is no longer unmounted when a doc is read.
	// `hidden` keeps the <ul> mounted (with its scroll position + DOM)
	// while the reader takes the visible pane. Component-level state
	// (focusedIndex, selected, search, filter) was already preserved by
	// the early-return-on-readerDoc pattern; this slice picks up the
	// remaining wins: scroll position, list DOM, and any incremental
	// rendering primitives a future virtualized list would rely on.
	//
	// CAI-71 - the DocReader now renders through `DetailHost` (inline
	// mode) so the host chrome (back chevron + `Doc ▸ <title>`
	// breadcrumb in `DetailHostHeader`) wraps it uniformly with the
	// other detail surfaces (Tickets, Topics, doc metadata). The reader's
	// own action toolbar (font-size + Edit metadata + Open in editor)
	// stays content-owned per the slice scope - reader-specific concerns
	// don't belong in the chrome.
	return (
		<CorpusDesktop className="flex h-full flex-col gap-3">
			{readerDocPath !== null ? (
				// CAI-99 (E0 B2) - the list collapses to a 52 px peek rail beside
				// the reader instead of vanishing. The full list stays mounted-
				// but-hidden below (scroll/focus preserved on Back); the rail is
				// the visible minimap while reading.
				<div className="flex h-full min-h-0 flex-1 overflow-hidden">
					{/* A phone has room for the document alone; Back returns to the list. */}
					<HiddenOnPhone>
						{railWidth > 0 ? (
							<PeekRail
								items={railItems}
								activeId={readerDocPath}
								selectedIds={selected}
								onActivate={onRailActivate}
								width={railWidth}
								ariaLabel="Docs minimap"
							/>
						) : null}
						{/* Resizable separator - drag to widen (titles appear past the
						 *  threshold), double-click to collapse/restore. */}
						<ResizeHandle
							value={railWidth}
							min={PEEK_RAIL_MIN_WIDTH}
							max={PEEK_RAIL_MAX_WIDTH}
							onResize={onRailResize}
							onCommit={persistRailWidth}
							onToggle={toggleRailCollapsed}
							side="left"
							ariaLabel="Resize document minimap"
						/>
					</HiddenOnPhone>
					<div className="min-w-0 flex-1 not-first:pl-3">
						<DetailHost
							bareBody
							header={
								<DetailHostHeader
									kind="doc"
									title={readerTitle(readerDoc, linked)}
									backLabel={readerBackLabel}
									onBack={readerBackPreservingScroll}
								/>
							}
						>
							<ReaderContent
								linked={linked}
								doc={readerDoc}
								body={readerBody}
								bodyLoading={readerBodyLoading}
								bodyUnconfirmed={readerBodyUnconfirmed}
								root={aidbRoot ?? ""}
								onBack={readerBackPreservingScroll}
								onClose={closeReader}
								onEditMetadata={(path) => patchAidb({detailPath: path})}
								detailPath={detailPath}
							/>
						</DetailHost>
					</div>
				</div>
			) : null}
			{/* `hidden` (not conditional render) keeps this subtree mounted so the
			    browser preserves its scroll position when the reader closes. */}
			<div
				hidden={readerDocPath !== null}
				className="flex h-full min-h-0 flex-1 flex-col gap-3"
			>
				<div className="flex items-baseline justify-between gap-2">
					<h2 className="text-base font-semibold">Docs</h2>
					<div className="flex items-center gap-2 text-xs text-muted-foreground">
						<span>
							{filtered.length} of {aidbDocs.length}
						</span>
						{searchIsPartial ? (
							<span role="status" data-walk="corpus-search-coverage">
								{coverageLabel(coverage, aidbDocs.length)}
							</span>
						) : null}
						<Button
							size="sm"
							variant="ghost"
							onClick={() => void refreshAidb()}
							disabled={!aidbReady}
						>
							<RefreshCcw className="size-3.5" />
							Refresh
						</Button>
					</div>
				</div>

				<div className="flex flex-col gap-2">
					<Input
						value={search}
						onChange={(event) => {
							patchAidb({search: event.target.value});
							resetListForFilter();
						}}
						placeholder="Search docs by keyword…"
						// Suppress WebKit autocorrect/spellcheck: it pops a "Was?"-style
						// replacement chip over search tokens like "aws".
						spellCheck={false}
						autoCorrect="off"
						autoCapitalize="off"
						autoComplete="off"
					/>
					<div className="flex flex-wrap gap-1.5">
						{SUFFIX_FILTERS.map((suffixOption) => {
							const active = suffixFilter === suffixOption.value;
							return (
								<button
									key={suffixOption.value}
									type="button"
									onClick={() => {
										patchAidb({suffixFilter: suffixOption.value});
										resetListForFilter();
									}}
									className={`rounded-full px-2.5 py-0.5 text-xs transition-colors ${
										active
											? "bg-foreground text-background"
											: "border bg-surface-input text-muted-foreground hover:text-foreground"
									}`}
								>
									{suffixOption.label}
								</button>
							);
						})}
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<StatusBucketChips
							value={aidbStatusFilter}
							counts={bucketCounts}
							onChange={changeStatusFilter}
						/>
						<Input
							value={tagFilter}
							onChange={(event) => {
								patchAidb({tagFilter: event.target.value});
								resetListForFilter();
							}}
							placeholder={tagPlaceholder}
							className="h-8 w-64 text-xs"
							spellCheck={false}
							autoCorrect="off"
							autoCapitalize="off"
							autoComplete="off"
						/>
					</div>
				</div>

				<div
					ref={scrollElementRef}
					data-walk="corpus-document-scroll"
					className="min-h-0 flex-1 overflow-y-auto pr-1"
				>
					{!aidbReady ? (
						<div
							role="status"
							data-walk="corpus-listing-pending"
							className="flex h-full min-h-40 flex-col items-center justify-center gap-3 text-sm text-muted-foreground"
						>
							<Loader2Icon aria-hidden="true" className="size-6 animate-spin" />
							<span>Loading documents…</span>
						</div>
					) : filtered.length === 0 ? (
						<p className="py-6 text-center text-sm text-muted-foreground">
							No docs match the current filter.
						</p>
					) : (
						<ul
							data-walk="corpus-document-list"
							data-selected-count={selected.size}
							className="relative block"
							style={{height: `${listVirtualizer.getTotalSize()}px`}}
						>
							{virtualRows.map((virtualRow) => {
								const doc = filtered[virtualRow.index];
								if (doc === undefined) return null;
								const documentIndex = virtualRow.index;
								return (
									<DocRow
										ref={listVirtualizer.measureElement}
										key={virtualRow.key}
										doc={doc}
										entry={settings.statuses[doc.path] ?? null}
										root={aidbRoot ?? ""}
										focused={documentIndex === focusedIndex}
										index={documentIndex}
										measureIndex={documentIndex}
										ariaSetSize={filtered.length}
										ariaPosInSet={documentIndex + 1}
										style={{
											position: "absolute",
											top: 0,
											left: 0,
											width: "100%",
											height: `${virtualRow.size}px`,
											transform: `translateY(${String(virtualRow.start)}px)`,
										}}
										primaryAction={settings.docRowPrimaryAction}
										newTabGesture={settings.newTabGesture}
										onPointerFocus={focusRow}
										onOpenPrimary={openRowPrimary}
										onOpenReader={openRowReader}
										onOpenTab={openRowTab}
										selectable
										selected={selected.has(doc.path)}
										selectionActive={selected.size > 0}
										onToggleSelect={toggleRowSelection}
										topicColors={docColorMap.get(doc.path) ?? EMPTY_TOPIC_COLORS}
										reserveBarSlot={reserveBarSlot}
									/>
								);
							})}
						</ul>
					)}
				</div>
				{selected.size > 0 ? (
					<BulkActionBar
						selectedPaths={[...selected]}
						filteredCount={filtered.length}
						onSelectAll={selectAllFiltered}
						onClear={clearSelection}
					/>
				) : (
					focusedIndex !== null && (
						<div className="flex items-center justify-between border-t pt-2 text-[10px] text-muted-foreground">
							<span>
								Row {focusedIndex + 1} of {filtered.length}
							</span>
							<span className="font-mono">
								j/k move · ⏎ read · ⌘/⇧-click select
							</span>
						</div>
					)
				)}
			</div>
			{/* Sits at the AidbView root so it overlays both the list AND
			    the reader - opening "Edit metadata" from the reader still
			    surfaces it. Replaces the pre-3b Radix Sheet (modal scrim);
			    now a non-modal DetailHostOverlay per decision #9. */}
			<DocDetailOverlay
				doc={detailPath ? aidbDocs.find((d) => d.path === detailPath) ?? null : null}
				entry={detailPath ? settings.statuses[detailPath] ?? null : null}
				onClose={() => patchAidb({detailPath: null})}
			/>
		</CorpusDesktop>
	);
}

function readerTitle(doc: ParsedDoc | null, linked: LinkedDocument | null): string {
	if (doc !== null) return doc.h1 ?? doc.basename;
	return linked?.kind === "message" ? linked.name : "";
}

function readerBodyText(
	linked: LinkedDocument | null,
	bodyKey: string | undefined,
	bodies: Map<string, string>,
): string | undefined {
	if (linked?.kind === "shown") return linked.body;
	return bodyKey === undefined ? undefined : bodies.get(bodyKey);
}

/** The line shown with no document; Escape and Backspace leave it as they leave one. */
function UnlistedMessage({text, onBack, onClose}: {text: string; onBack: () => void; onClose: () => void}) {
	useEffect(() => {
		function onKey(event: KeyboardEvent) {
			if (event.key !== "Escape" && event.key !== "Backspace") return;
			event.preventDefault();
			if (event.key === "Escape") onClose();
			else onBack();
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onBack, onClose]);
	return (
		<p role="status" data-walk="corpus-reader-unlisted" className="px-5 py-4 text-sm text-muted-foreground">
			{text}
		</p>
	);
}

/** The reader pane: the document and its marks, or the one line saying why there is none. */
function ReaderContent({
	linked,
	doc,
	detailPath,
	onEditMetadata,
	...reader
}: Omit<ComponentProps<typeof DocReader>, "doc" | "onEditMetadata" | "metadataOpen"> & {
	linked: LinkedDocument | null;
	doc: ParsedDoc | null;
	detailPath: string | null;
	onEditMetadata: (path: string) => void;
}) {
	if (doc === null) {
		return <UnlistedMessage text={linked?.kind === "message" ? linked.text : ""} onBack={reader.onBack} onClose={reader.onClose} />;
	}
	const shown = linked?.kind === "shown" ? linked : null;
	return (
		<>
			{shown?.waiting ? (
				<p data-walk="corpus-reader-waiting" className="px-5 pt-3 text-xs text-caution">
					Waiting for approval
				</p>
			) : null}
			{shown?.truncated ? (
				<p data-walk="corpus-reader-truncated" className="px-5 pt-1 text-xs text-muted-foreground">
					Showing only the start of this document.
				</p>
			) : null}
			<DocReader
				{...reader}
				doc={doc}
				onEditMetadata={() => onEditMetadata(doc.path)}
				metadataOpen={detailPath === doc.path}
			/>
		</>
	);
}

function StatusBucketChips({
	value,
	counts,
	onChange,
}: {
	value: StatusFilter;
	counts: Record<Exclude<StatusFilter, "all">, number>;
	onChange: (next: StatusFilter) => void;
}) {
	const totalClassified = STATUS_BUCKET_ORDER.reduce((acc, k) => acc + counts[k], 0);
	// All four buckets render unconditionally in fixed order. Pre-fix this list
	// hid zero-count buckets, which caused chip positions to drift as data
	// changed (Codex review caught the spatial-memory regression). Stable
	// position > visual tightening - and the dimmed treatment of empty buckets
	// communicates "nothing here right now" without removing the target.
	return (
		<div className="flex flex-wrap items-center gap-1.5">
			<BucketChip
				label="All"
				count={totalClassified}
				active={value === "all"}
				onClick={() => onChange("all")}
			/>
			<BucketSeparator />
			{STATUS_BUCKET_ORDER.map((bucket, i) => (
				<span key={bucket} className="contents">
					{i > 0 && <BucketDot />}
					<BucketChip
						label={STATUS_BUCKET_LABEL[bucket]}
						count={counts[bucket]}
						active={value === bucket}
						onClick={() => onChange(bucket)}
						dim={counts[bucket] === 0}
					/>
				</span>
			))}
		</div>
	);
}

function BucketChip({
	label,
	count,
	active,
	onClick,
	dim = false,
}: {
	label: string;
	count: number;
	active: boolean;
	onClick: () => void;
	/** Empty-bucket treatment - recede visually, stay clickable + tab-stoppable. */
	dim?: boolean;
}) {
	const base =
		"inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs transition-colors";
	const variant = active
		? "bg-foreground text-background"
		: dim
			? "border bg-surface-input text-muted-foreground/50 hover:text-foreground"
			: "border bg-surface-input text-muted-foreground hover:text-foreground";
	return (
		<button type="button" onClick={onClick} className={`${base} ${variant}`}>
			<span>{label}</span>
			<span className={`font-mono text-[10px] ${active ? "opacity-70" : dim ? "opacity-40" : "opacity-60"}`}>
				{count}
			</span>
		</button>
	);
}

function BucketSeparator() {
	return <span className="mx-0.5 h-3 w-px bg-border" aria-hidden />;
}

function BucketDot() {
	return <span className="text-xs text-muted-foreground/60" aria-hidden>·</span>;
}
