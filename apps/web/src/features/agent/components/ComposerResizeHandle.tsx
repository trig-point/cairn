import { useEffect, useRef } from "react";

import { railSelectionSuppressionClass } from "../../fleet/index.ts";
import {
  composerHeightBounds,
  composerHeightFromDrag,
  composerHeightKeyDelta,
} from "../composerHeight.ts";
import type { ComposerHeightControls } from "../state/useComposerHeightStore.ts";
import "./ComposerResizeHandle.css";

interface DragOrigin {
  readonly pointerId: number;
  readonly clientY: number;
  readonly height: number;
}

/** The fleet rail's resize handle turned on its side: it sits on the composer's top edge. */
export function ComposerResizeHandle({
  height,
  maximum,
  setHeight,
  resetHeight,
}: ComposerHeightControls): React.JSX.Element {
  const dragOrigin = useRef<DragOrigin | null>(null);

  useEffect(() => () => {
    // A route change mid-drag would otherwise leave the page unselectable.
    dragOrigin.current = null;
    document.documentElement.classList.remove(railSelectionSuppressionClass);
  }, []);

  const endDrag = (pointerId: number, handleElement: HTMLButtonElement): void => {
    if (dragOrigin.current?.pointerId !== pointerId) {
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
      aria-label="Prompt box height"
      aria-orientation="horizontal"
      aria-valuemax={maximum}
      aria-valuemin={composerHeightBounds.minimum}
      aria-valuenow={height}
      className="composer-resize-handle"
      data-composer-height={height}
      data-composer-resize-handle
      data-touch-exempt="composer-resize-handle"
      role="separator"
      type="button"
      onDoubleClick={() => resetHeight()}
      onKeyDown={(keyboardEvent) => {
        const heightDelta = composerHeightKeyDelta(keyboardEvent.key, keyboardEvent.shiftKey);
        if (heightDelta === null) {
          return;
        }
        keyboardEvent.preventDefault();
        setHeight(height + heightDelta);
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
        dragOrigin.current = { pointerId: pointerEvent.pointerId, clientY: pointerEvent.clientY, height };
        document.documentElement.classList.add(railSelectionSuppressionClass);
        capturePointer(pointerEvent.currentTarget, pointerEvent.pointerId);
      }}
      onPointerMove={(pointerEvent) => {
        const currentDrag = dragOrigin.current;
        if (currentDrag === null || currentDrag.pointerId !== pointerEvent.pointerId) {
          return;
        }
        setHeight(
          composerHeightFromDrag(currentDrag.height, currentDrag.clientY, pointerEvent.clientY, maximum),
        );
      }}
      onPointerUp={(pointerEvent) => {
        endDrag(pointerEvent.pointerId, pointerEvent.currentTarget);
      }}
    />
  );
}

function capturePointer(handleElement: HTMLButtonElement, pointerId: number): void {
  try {
    handleElement.setPointerCapture(pointerId);
  } catch {
    // An inactive pointer cannot be captured; the move events still arrive.
  }
}
