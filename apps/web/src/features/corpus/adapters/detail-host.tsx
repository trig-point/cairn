import {Dialog as DialogPrimitive} from "radix-ui";
import {useLayoutEffect, useRef, type ReactNode} from "react";
import {usePortalContainer} from "../../../shared/ui/index.ts";

/*
 * E0.pre, DetailHost shell. Owns the "above" pane that detail surfaces
 * (Docs / Tickets / Topics) render through.
 *
 * Two render modes:
 *
 *   - **inline** (default): host renders as a flex child of its parent.
 *     Used by the Topics slice (slice 1/3) where the topics rail + host
 *     share a row inside the main panel.
 *
 *   - **overlay**: host renders as a right-anchored panel layered above
 *     the main panel via Radix Dialog `modal={false}`. Used by the
 *     Tickets slice (slice 2/3) so a ticket clicked from anywhere
 *     (Topics rail, doc-row, audit row, …) opens above the current list
 *     without unmounting it. `modal={false}` is deliberate, design
 *     decision #9 of `2026-05-29-e0-pre-detailhost-design.md` rules out
 *     a modal scrim ("would re-introduce the modal feel rejected in
 *     C33 capture-mode"). Esc + outside-click dismissal come from the
 *     Dialog primitive's DismissableLayer; focus management is
 *     non-trapping to match the no-modal posture.
 *
 * Surface tokens follow the canvas-original taxonomy (decision #8): host
 * pane = `surface-content` (the raised document surface). The chip↔pane
 * bond is realised by that elevation shift against the recessed chrome.
 *
 * Elevation (E3): inline = left 1 px `border-strong` (the chrome↔content
 * seam) + shallow left inset-shadow + the content-vs-chrome surface
 * shift. Overlay = `surface-overlay` (brighter than content) + an outer
 * drop shadow at the leading edge.
 *
 * The shell-level mount + tab state model land in slice 3/3 (Docs);
 * `overlay` is a transitional shape that the Docs slice subsumes into
 * the tab-strip model.
 */
export function DetailHost({
	header,
	children,
	bareBody = false,
}: {
	header?: ReactNode | undefined;
	children: ReactNode;
	/*
	 * Default = host wraps the body in `overflow-y-auto px-5 py-4` so
	 * scroll + padding are uniform across detail surfaces (Topics, doc
	 * metadata). Opt-out for surfaces whose content owns its own scroll
	 * container: CAI-71 DocReader does this because its Cmd+F find-bar
	 * walks results inside a scrollRef it owns; layering the host's
	 * overflow-y-auto over the reader's would produce a double scrollbar
	 * and de-couple find navigation from the visible viewport. When
	 * `bareBody` is true the child is responsible for its own padding,
	 * overflow, and `min-h-0 flex-1` sizing inside the host's flex-col.
	 */
	bareBody?: boolean | undefined;
}) {
	return (
		<div
			className={[
				"flex h-full min-h-0 flex-col bg-surface-content",
				"border-l border-border-strong",
				"shadow-[inset_4px_0_8px_-6px_var(--corpus-detail-edge-shadow)]",
			].join(" ")}
		>
			{header}
			{bareBody ? (
				<div className="flex min-h-0 flex-1 flex-col">{children}</div>
			) : (
				<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
			)}
		</div>
	);
}

/*
 * Overlay variant: see DetailHost JSDoc for rationale. Kept as a sibling
 * component (not an `overlay` prop on DetailHost) so the inline mode
 * stays a pure render with no Dialog overhead, and the overlay mode's
 * a11y contract (Title + Description) is enforced through TypeScript.
 */
export function DetailHostOverlay({
	open,
	onDismiss,
	a11yTitle,
	a11yDescription,
	header,
	children,
}: {
	open: boolean;
	onDismiss: () => void;
	/** Required for screen-reader labelling: Radix Dialog enforces a
	 *  labelled-by target. Rendered inside a `sr-only` VisuallyHidden span. */
	a11yTitle: string;
	a11yDescription?: string | undefined;
	header?: ReactNode | undefined;
	children: ReactNode;
}) {
	// Suppress the very first outside-pointer / focus-loss events after
	// the overlay opens. Without this, opening from a Radix ContextMenu
	// item (right-click doc → "Edit details") immediately dismisses: the
	// pointer event that selected the menu item is still propagating
	// when the new non-modal Dialog mounts, so DismissableLayer treats
	// it as an outside-click. useLayoutEffect (not useEffect) sets the
	// guard synchronously before the browser paints, useEffect runs
	// AFTER paint, so the dismissing event can fire first. 200 ms is
	// generous enough to outlast ContextMenu close + focus restore,
	// imperceptible to a deliberate outside-click.
	const justOpenedRef = useRef(false);
	useLayoutEffect(() => {
		if (!open) return;
		justOpenedRef.current = true;
		const id = window.setTimeout(() => {
			justOpenedRef.current = false;
		}, 200);
		return () => window.clearTimeout(id);
	}, [open]);

	function guarded(e: {preventDefault(): void}) {
		if (justOpenedRef.current) {
			e.preventDefault();
			return;
		}
		onDismiss();
	}

	return (
		<DialogPrimitive.Root
			open={open}
			onOpenChange={(next) => {
				if (!next) onDismiss();
			}}
			modal={false}
		>
			<DialogPrimitive.Portal container={usePortalContainer()}>
				<DialogPrimitive.Content
					data-detail-host-overlay=""
					onEscapeKeyDown={() => onDismiss()}
					onPointerDownOutside={guarded}
					onFocusOutside={guarded}
					onInteractOutside={guarded}
					className={[
						"fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col bg-surface-overlay outline-none",
						"border-l border-border shadow-2xl",
						"data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=closed]:duration-200",
						"data-[state=open]:animate-in data-[state=open]:slide-in-from-right data-[state=open]:duration-300",
					].join(" ")}
				>
					<DialogPrimitive.Title className="sr-only">{a11yTitle}</DialogPrimitive.Title>
					<DialogPrimitive.Description className="sr-only">
						{a11yDescription ?? a11yTitle}
					</DialogPrimitive.Description>
					{header}
					<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
