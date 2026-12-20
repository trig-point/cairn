import { useEffect, useRef } from "react";

import {
  clampRailWidth,
  railDragStep,
  railWidthBounds,
  railWidthKeyDelta,
  type RailDragAxis,
  type RailDragStart,
} from "../../../shared/railWidth.ts";
import { railSelectionSuppressionClass } from "./railDragSelection.ts";
import { useRailEffectiveWidth } from "../../../shared/railEffectiveWidth.ts";
import type { RailWidthControls } from "../state/useRailWidthStore.ts";
import "./FleetRail.css";

interface DragOrigin {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly start: RailDragStart;
  /** A finger's drag waits for its first clear movement; a mouse drag always resizes. */
  axis: RailDragAxis;
  /**
   * The strip is the handle itself. A band drag starts on the rail under the handle's touch area,
   * which takes no taps, so it holds the pointer only once it resizes.
   */
  readonly source: "strip" | "band";
}

export function RailResizeHandle({
  width,
  setWidth,
  resetWidth,
}: RailWidthControls): React.JSX.Element {
  const dragOrigin = useRef<DragOrigin | null>(null);
  const handleRef = useRef<HTMLButtonElement | null>(null);
  const widthRef = useRef({ width, setWidth });
  widthRef.current = { width, setWidth };
  const reportedWidth = useRailEffectiveWidth() ?? width;

  useEffect(() => () => {
    // A route change mid-drag would otherwise leave the page unselectable.
    dragOrigin.current = null;
    document.documentElement.classList.remove(railSelectionSuppressionClass);
  }, []);

  useEffect(() => {
    const handleElement = handleRef.current;
    const column = handleElement?.parentElement;
    if (handleElement === null || column === null || column === undefined) {
      return undefined;
    }
    return listenForBandDrags(handleElement, column, dragOrigin, widthRef);
  }, []);

  const endDrag = (pointerId: number, handleElement: HTMLButtonElement): void => {
    if (dragOrigin.current?.source !== "strip" || dragOrigin.current.pointerId !== pointerId) {
      return;
    }
    dragOrigin.current = null;
    document.documentElement.classList.remove(railSelectionSuppressionClass);
    if (handleElement.hasPointerCapture(pointerId)) {
      handleElement.releasePointerCapture(pointerId);
    }
  };

  return (
    <button
      aria-label="Fleet rail width"
      aria-orientation="vertical"
      aria-valuemax={railWidthBounds.maximum}
      aria-valuemin={railWidthBounds.minimum}
      aria-valuenow={reportedWidth}
      className="fleet-rail__resize-handle"
      data-rail-width={reportedWidth}
      ref={handleRef}
      role="separator"
      type="button"
      onDoubleClick={() => resetWidth()}
      onKeyDown={(keyboardEvent) => {
        const widthDelta = railWidthKeyDelta(keyboardEvent.key, keyboardEvent.shiftKey);
        if (widthDelta === null) {
          return;
        }
        keyboardEvent.preventDefault();
        const steppedFrom = renderedRailWidth(keyboardEvent.currentTarget) ?? width;
        resizeRail(keyboardEvent.currentTarget.parentElement, clampRailWidth(steppedFrom + widthDelta), setWidth);
      }}
      onLostPointerCapture={(pointerEvent) => {
        endDrag(pointerEvent.pointerId, pointerEvent.currentTarget);
      }}
      onPointerCancel={(pointerEvent) => {
        endDrag(pointerEvent.pointerId, pointerEvent.currentTarget);
      }}
      onPointerDown={(pointerEvent) => {
        if (dragOrigin.current !== null) {
          return;
        }
        // Without this, the drag sweeps a text selection across the page.
        pointerEvent.preventDefault();
        const scroller = railScroller(pointerEvent.currentTarget);
        dragOrigin.current = {
          pointerId: pointerEvent.pointerId,
          clientX: pointerEvent.clientX,
          clientY: pointerEvent.clientY,
          start: {
            width: renderedRailWidth(pointerEvent.currentTarget) ?? width,
            // A rail with nothing to scroll gives a vertical drag nothing to do, so it resizes.
            scrollTop: scroller === null || scroller.scrollHeight <= scroller.clientHeight ? null : scroller.scrollTop,
          },
          axis: pointerEvent.pointerType === "touch" ? "pending" : "across",
          source: "strip",
        };
        document.documentElement.classList.add(railSelectionSuppressionClass);
        capturePointer(pointerEvent.currentTarget, pointerEvent.pointerId);
      }}
      onPointerMove={(pointerEvent) => {
        const currentDrag = dragOrigin.current;
        if (currentDrag === null || currentDrag.source !== "strip" || currentDrag.pointerId !== pointerEvent.pointerId) {
          return;
        }
        const step = railDragStep(
          currentDrag.start,
          currentDrag.axis,
          pointerEvent.clientX - currentDrag.clientX,
          pointerEvent.clientY - currentDrag.clientY,
        );
        currentDrag.axis = step.axis;
        const scroller = railScroller(pointerEvent.currentTarget);
        if (step.scrollTop !== null && scroller !== null) {
          scroller.scrollTop = step.scrollTop;
        }
        if (step.width !== null) {
          resizeRail(pointerEvent.currentTarget.parentElement, step.width, setWidth);
        }
      }}
      onPointerUp={(pointerEvent) => {
        endDrag(pointerEvent.pointerId, pointerEvent.currentTarget);
      }}
    />
  );
}

function renderedRailWidth(handleElement: HTMLButtonElement): number | undefined {
  const columnElement = handleElement.parentElement;
  return columnElement === null
    ? undefined
    : Math.round(columnElement.getBoundingClientRect().width);
}

function resizeRail(column: HTMLElement | null, width: number, setWidth: RailWidthControls["setWidth"]): void {
  const grid = column?.parentElement;
  const center = column?.nextElementSibling;
  if (column === null || !grid || !center) return;
  const centerMinimum = Number.parseFloat(getComputedStyle(center).minWidth);
  const available = Math.round(grid.getBoundingClientRect().width - centerMinimum);
  const nextWidth = Math.min(width, available);
  // Keep the saved preference when the divider doesn't visibly move.
  if (nextWidth !== Math.round(column.getBoundingClientRect().width)) {
    setWidth(nextWidth);
  }
}

/** The rail's scroll box, which sits beside the handle in the shell's rail column. */
function railScroller(handleElement: HTMLButtonElement): Element | null {
  return handleElement.previousElementSibling;
}

function capturePointer(captor: Element, pointerId: number): void {
  try {
    captor.setPointerCapture(pointerId);
  } catch {
    // An inactive pointer cannot be captured; the move events still arrive.
  }
}

type WidthControls = Pick<RailWidthControls, "width" | "setWidth">;

/** Text fields keep their own touch gestures (caret, selection), so a drag never starts on one. */
const editableTarget = "input, textarea, select, [contenteditable=\"true\"]";

/**
 * On touch the handle's 44 px area passes taps through to the rail controls under it (only its strip
 * takes them), so a finger that starts there and moves sideways is read from the rail column: it
 * resizes once it clearly runs across, and a vertical swipe is left to the rail's own scrolling.
 */
function listenForBandDrags(
  handleElement: HTMLButtonElement,
  column: HTMLElement,
  dragOrigin: React.RefObject<DragOrigin | null>,
  widthRef: React.RefObject<WidthControls>,
): () => void {
  const endBandDrag = (pointerId: number): void => {
    const currentDrag = dragOrigin.current;
    if (currentDrag?.source !== "band" || currentDrag.pointerId !== pointerId) {
      return;
    }
    dragOrigin.current = null;
    document.documentElement.classList.remove(railSelectionSuppressionClass);
    if (column.hasPointerCapture(pointerId)) {
      column.releasePointerCapture(pointerId);
    }
  };
  const onPointerDown = (pointerEvent: PointerEvent): void => {
    const target = pointerEvent.target;
    if (
      dragOrigin.current !== null
      || pointerEvent.pointerType !== "touch"
      || !(target instanceof Element)
      || target === handleElement
      || target.closest(editableTarget) !== null
      || getComputedStyle(handleElement).pointerEvents !== "none"
    ) {
      return;
    }
    const band = handleElement.getBoundingClientRect();
    if (pointerEvent.clientX < band.left || pointerEvent.clientX > band.right) {
      return;
    }
    const scroller = railScroller(handleElement);
    dragOrigin.current = {
      pointerId: pointerEvent.pointerId,
      clientX: pointerEvent.clientX,
      clientY: pointerEvent.clientY,
      // The rail scrolls a vertical swipe itself, so a band drag never treats one as a resize.
      start: { width: renderedRailWidth(handleElement) ?? widthRef.current.width, scrollTop: scroller?.scrollTop ?? 0 },
      axis: "pending",
      source: "band",
    };
  };
  const onPointerMove = (pointerEvent: PointerEvent): void => {
    const currentDrag = dragOrigin.current;
    if (currentDrag?.source !== "band" || currentDrag.pointerId !== pointerEvent.pointerId) {
      return;
    }
    const step = railDragStep(
      currentDrag.start,
      currentDrag.axis,
      pointerEvent.clientX - currentDrag.clientX,
      pointerEvent.clientY - currentDrag.clientY,
    );
    currentDrag.axis = step.axis;
    if (step.width === null) {
      return;
    }
    if (!column.hasPointerCapture(pointerEvent.pointerId)) {
      document.documentElement.classList.add(railSelectionSuppressionClass);
      capturePointer(column, pointerEvent.pointerId);
    }
    resizeRail(column, step.width, widthRef.current.setWidth);
  };
  const onPointerEnd = (pointerEvent: PointerEvent): void => endBandDrag(pointerEvent.pointerId);
  // Taking capture releases the touch's implicit capture on the row it started on; only the
  // column's own loss ends the drag.
  const onLostCapture = (pointerEvent: PointerEvent): void => {
    if (pointerEvent.target === column) {
      endBandDrag(pointerEvent.pointerId);
    }
  };
  column.addEventListener("pointerdown", onPointerDown);
  column.addEventListener("pointermove", onPointerMove);
  column.addEventListener("pointerup", onPointerEnd);
  column.addEventListener("pointercancel", onPointerEnd);
  column.addEventListener("lostpointercapture", onLostCapture);
  return () => {
    column.removeEventListener("pointerdown", onPointerDown);
    column.removeEventListener("pointermove", onPointerMove);
    column.removeEventListener("pointerup", onPointerEnd);
    column.removeEventListener("pointercancel", onPointerEnd);
    column.removeEventListener("lostpointercapture", onLostCapture);
  };
}
