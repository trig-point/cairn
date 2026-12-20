import {
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";

/*
 * C18.4v, in-doc find (⌘/Ctrl+F), scoped to the reader scroll
 * container. Matches are painted with the CSS Custom Highlight API:
 * Ranges over the live text nodes, registered via CSS.highlights,
 * the DOM is never mutated, so react-markdown's rendered subtree is
 * left intact (wrapping text in <mark> would fight reconciliation).
 *
 * Cross-element matches (text split by inline <strong>/<a>/etc.) are
 * intentionally out of scope for v1: per-text-node only. Reading
 * prose is overwhelmingly plain runs; the handoff scoped this ~S.
 */

const ALL = "aidb-find";
const ACTIVE = "aidb-find-active";

const supportsHighlight =
	typeof CSS !== "undefined" &&
	"highlights" in CSS &&
	typeof Highlight !== "undefined";

/**
 * Non-overlapping, case-insensitive start offsets of `needle` in
 * `haystack`. Pure + DOM-free so it is unit-testable; the TreeWalker
 * below just feeds each text node's value through it.
 */
export function matchIndices(haystack: string, needle: string): number[] {
	if (!needle) return [];
	const hay = haystack.toLowerCase();
	const find = needle.toLowerCase();
	const out: number[] = [];
	let from = 0;
	for (;;) {
		const at = hay.indexOf(find, from);
		if (at === -1) break;
		out.push(at);
		from = at + find.length;
	}
	return out;
}

function collectRanges(root: HTMLElement, query: string): Range[] {
	if (!query) return [];
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
		acceptNode(node) {
			return node.nodeValue && node.nodeValue.trim() !== ""
				? NodeFilter.FILTER_ACCEPT
				: NodeFilter.FILTER_REJECT;
		},
	});
	const ranges: Range[] = [];
	let node = walker.nextNode();
	while (node) {
		const value = node.nodeValue ?? "";
		for (const start of matchIndices(value, query)) {
			const range = document.createRange();
			range.setStart(node, start);
			range.setEnd(node, start + query.length);
			ranges.push(range);
		}
		node = walker.nextNode();
	}
	return ranges;
}

/*
 * WebKit2 (the Tauri webview) does NOT repaint previously-highlighted
 * text when its entry is removed from the CSS.highlights registry,
 * the highlight visually lingers until some incidental repaint
 * (scroll/resize). Reported in the feedback journal 2026-05-18. Fix:
 * register the Highlight objects ONCE and only ever mutate their
 * contents (.clear()/.add()); mutating a live registered highlight
 * DOES invalidate + repaint, and it's the more idiomatic API use.
 */
let hlAll: Highlight | null = null;
let hlActive: Highlight | null = null;

function ensureHighlights(): boolean {
	if (!supportsHighlight) return false;
	if (!hlAll) {
		hlAll = new Highlight();
		CSS.highlights.set(ALL, hlAll);
	}
	if (!hlActive) {
		hlActive = new Highlight();
		CSS.highlights.set(ACTIVE, hlActive);
	}
	return true;
}

function clearPaint(): void {
	hlAll?.clear();
	hlActive?.clear();
}

function paint(ranges: Range[], activeIndex: number): void {
	if (!ensureHighlights()) return;
	hlAll!.clear();
	hlActive!.clear();
	ranges.forEach((range, index) => {
		if (index === activeIndex) hlActive!.add(range);
		else hlAll!.add(range);
	});
}

function scrollToRange(range: Range): void {
	const el =
		range.startContainer.parentElement ??
		(range.startContainer as Element | null);
	el?.scrollIntoView({block: "center", behavior: "smooth"});
}

export interface DocFind {
	open: boolean;
	query: string;
	setQuery: (next: string) => void;
	count: number;
	/** 1-based position of the active match, 0 when none. */
	position: number;
	next: () => void;
	prev: () => void;
	close: () => void;
	/** Open + focus the bar (also the ⌘F handler's effect). */
	requestOpen: () => void;
	inputRef: RefObject<HTMLInputElement | null>;
	supported: boolean;
}

/**
 * @param containerRef the reader's scroll container (search scope)
 * @param resetKey changes when the doc changes, clears find state
 * @param active false while the metadata Sheet owns the keyboard
 */
export function useDocFind(
	containerRef: RefObject<HTMLElement | null>,
	resetKey: string,
	active: boolean,
): DocFind {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const [count, setCount] = useState(0);
	const rangesRef = useRef<Range[]>([]);
	const inputRef = useRef<HTMLInputElement | null>(null);

	const close = useCallback(() => {
		setOpen(false);
		clearPaint();
		rangesRef.current = [];
		setCount(0);
		setActiveIndex(0);
	}, []);

	const requestOpen = useCallback(() => {
		setOpen(true);
		// Defer focus to after the bar mounts/paints.
		requestAnimationFrame(() => {
			inputRef.current?.focus();
			inputRef.current?.select();
		});
	}, []);

	// New doc → tear find down (ranges point at the old tree).
	useEffect(() => {
		close();
		setQuery("");
	}, [resetKey, close]);

	// Recompute + repaint whenever the query (or open state) changes.
	useEffect(() => {
		if (!open) return;
		const root = containerRef.current;
		if (!root) return;
		const ranges = collectRanges(root, query);
		rangesRef.current = ranges;
		setCount(ranges.length);
		setActiveIndex((current) =>
			ranges.length === 0 ? 0 : Math.min(current, ranges.length - 1),
		);
	}, [open, query, containerRef]);

	// Paint the active highlight + scroll it into view.
	useEffect(() => {
		if (!open) return;
		const ranges = rangesRef.current;
		paint(ranges, activeIndex);
		const target = ranges[activeIndex];
		if (target) scrollToRange(target);
	}, [open, activeIndex, count]);

	const step = useCallback((delta: number) => {
		const total = rangesRef.current.length;
		if (total === 0) return;
		setActiveIndex((current) => (current + delta + total) % total);
	}, []);
	const next = useCallback(() => step(1), [step]);
	const prev = useCallback(() => step(-1), [step]);

	// ⌘F / Ctrl+F intercept. Capture phase + preventDefault so the
	// WKWebView's native find panel never opens. Escape closes find
	// here too (capture, so it beats the reader's Esc=close-reader)
	//, covers the case where focus has left the find input.
	useEffect(() => {
		if (!active) return;
		function onKey(event: KeyboardEvent) {
			if (
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				event.key.toLowerCase() === "f"
			) {
				event.preventDefault();
				requestOpen();
				return;
			}
			if (open && event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				close();
			}
		}
		window.addEventListener("keydown", onKey, {capture: true});
		return () =>
			window.removeEventListener("keydown", onKey, {capture: true});
	}, [active, requestOpen, open, close]);

	// Drop highlights if the component using us unmounts.
	useEffect(() => clearPaint, []);

	const position = count === 0 ? 0 : activeIndex + 1;

	return {
		open,
		query,
		setQuery,
		count,
		position,
		next,
		prev,
		close,
		requestOpen,
		inputRef,
		supported: supportsHighlight,
	};
}
