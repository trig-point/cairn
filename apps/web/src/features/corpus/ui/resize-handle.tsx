import {useCallback, useRef, useState} from "react";

/*
 * E2 : shared horizontal-resize primitive (first consumer: the CAI-101 peek
 * rail; later the list/detail split + topic rail). A thin draggable separator
 * that resizes the panel on ONE side of it. The panel's width is owned by the
 * caller (controlled): `value` in, `onResize` during drag (live), `onCommit`
 * on release : so the caller decides when to persist (commit, not every move).
 *
 * Pointer drag uses pointer capture so the gesture survives the cursor leaving
 * the 1px bar. Keyboard: the separator is focusable (role="separator") and
 * Arrow keys nudge by `step`. Double-click fires `onToggle` (callers wire it to
 * collapse↔restore).
 *
 * `side` says which panel the handle resizes: "left" (default) = the panel to
 * the handle's LEFT (dragging right grows it : e.g. the peek rail); "right" =
 * the panel to its right (dragging right shrinks it).
 */

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export function ResizeHandle({
	value,
	min,
	max,
	onResize,
	onCommit,
	onToggle,
	step = 16,
	side = "left",
	ariaLabel,
}: {
	value: number;
	min: number;
	max: number;
	onResize: (next: number) => void;
	onCommit?: (next: number) => void;
	onToggle?: () => void;
	step?: number;
	side?: "left" | "right";
	ariaLabel: string;
}) {
	const [dragging, setDragging] = useState(false);
	// Drag origin captured on pointerdown; latest width tracked so pointerup can
	// commit the final value without depending on a stale `value` closure.
	// `moved` distinguishes a real drag from a plain click : a click must NOT
	// commit (no spurious settings write) or flicker `dragging`, or the
	// double-click-to-collapse feels laggy.
	const origin = useRef<{x: number; w: number} | null>(null);
	const latest = useRef(value);
	const moved = useRef(false);

	const onPointerDown = useCallback(
		(event: React.PointerEvent) => {
			if (event.button !== 0) return;
			event.preventDefault();
			// preventDefault() blocks the element from auto-focusing on click, so
			// focus it explicitly : otherwise the separator never gets keyboard
			// focus and the Arrow-key resize is dead.
			(event.currentTarget as HTMLElement).focus();
			// Optional-chained: jsdom (tests) doesn't implement pointer capture.
			(event.target as Element).setPointerCapture?.(event.pointerId);
			origin.current = {x: event.clientX, w: value};
			latest.current = value;
			moved.current = false;
		},
		[value],
	);

	const onPointerMove = useCallback(
		(event: React.PointerEvent) => {
			if (!origin.current) return;
			if (!moved.current) {
				moved.current = true;
				setDragging(true);
			}
			const rawDelta = event.clientX - origin.current.x;
			const delta = side === "left" ? rawDelta : -rawDelta;
			const next = clamp(origin.current.w + delta, min, max);
			latest.current = next;
			onResize(next);
		},
		[side, min, max, onResize],
	);

	const endDrag = useCallback(
		(event: React.PointerEvent) => {
			if (!origin.current) return;
			(event.target as Element).releasePointerCapture?.(event.pointerId);
			origin.current = null;
			// Only a real drag commits; a plain click is a no-op (the
			// double-click handler owns collapse/restore).
			if (moved.current) {
				setDragging(false);
				onCommit?.(latest.current);
			}
			moved.current = false;
		},
		[onCommit],
	);

	const onKeyDown = useCallback(
		(event: React.KeyboardEvent) => {
			if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
			event.preventDefault();
			// Collapsed (value below the drag range, e.g. 0 via the toggle):
			// resizing is disabled : only the GROW key restores to `min`, the
			// shrink key is a no-op. Prevents "ArrowLeft expands a collapsed rail"
			// Clamp would otherwise pull 0 up to min.
			const growKey = side === "left" ? "ArrowRight" : "ArrowLeft";
			if (value < min) {
				if (event.key === growKey) {
					onResize(min);
					onCommit?.(min);
				}
				return;
			}
			const dir = side === "left" ? 1 : -1;
			const sign = event.key === "ArrowRight" ? dir : -dir;
			const next = clamp(value + sign * step, min, max);
			if (next === value) return; // at the clamp boundary : no redundant commit
			onResize(next);
			onCommit?.(next);
		},
		[side, value, step, min, max, onResize, onCommit],
	);

	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={ariaLabel}
			// Clamp the reported value into [min,max] : a collapsed rail's real
			// width (0) is below `min`, and aria-valuenow must stay in range.
			aria-valuenow={Math.round(clamp(value, min, max))}
			aria-valuemin={min}
			aria-valuemax={max}
			tabIndex={0}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={endDrag}
			onPointerCancel={endDrag}
			onKeyDown={onKeyDown}
			onDoubleClick={onToggle}
			// 1px visual rule; a wider transparent hit-area via negative margin so
			// the grab target is comfortable without shifting layout.
			className={[
				"relative w-px shrink-0 cursor-col-resize self-stretch outline-none",
				"before:absolute before:inset-y-0 before:-left-1 before:-right-1 before:content-['']",
				dragging ? "bg-accent" : "bg-border hover:bg-accent/60 focus-visible:bg-accent/60",
			].join(" ")}
		/>
	);
}
