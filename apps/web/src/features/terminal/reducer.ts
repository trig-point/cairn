import type {
  PaneOutputMessage,
  PaneSnapshotMessage,
} from "@cairn/contract";

import { decodeBase64 } from "./base64.ts";

/** Signed rows of wheel movement: upward is positive; downward cancels a pending gesture. */
export function wheelScrollRows(deltaY: number, deltaMode: number, rows: number, rowHeight?: number): number {
  if (deltaMode === 1) return -deltaY;
  if (deltaMode === 2) return -deltaY * rows;
  return rowHeight === undefined || rowHeight <= 0 ? 0 : -deltaY / rowHeight;
}

export function pageUpScrollRows(key: string, shiftKey: boolean, rows: number): number {
  return shiftKey && key === "PageUp" ? Math.max(1, rows - 1) : 0;
}

const DEFAULT_PANE_TRUNCATION_MARKER = "[pane history truncated]\n";

export type PaneTerminalFrame = PaneOutputMessage | PaneSnapshotMessage;

type PaneFrameGeometry = PaneOutputMessage["geometry"];

export type PaneFrameEpochReason = PaneOutputMessage["epochReason"];

interface PanePosition {
  readonly epoch: number;
  readonly sequence: number;
}

export interface PaneReducerState extends PanePosition {
  readonly paneId: string;
  readonly sawFullFrameThisEpoch: boolean;
}

type PaneFrameOutcome =
  | "applied"
  | "ignored"
  | "protocol-error"
  | "failed";

export interface PaneFrameReduction {
  readonly state: PaneReducerState;
  readonly bytes: Uint8Array;
  readonly outcome: PaneFrameOutcome;
  readonly reset: boolean;
  readonly geometry: PaneFrameGeometry | undefined;
  readonly epochReason: PaneFrameEpochReason | undefined;
}

type PaneFrameRefusal = Exclude<PaneFrameOutcome, "applied">;

function refuse(
  state: PaneReducerState,
  outcome: PaneFrameRefusal,
  epochReason: PaneFrameEpochReason | undefined,
): PaneFrameReduction {
  return {
    state,
    bytes: new Uint8Array(),
    outcome,
    reset: false,
    geometry: undefined,
    epochReason,
  };
}

// The client asked for a fresh baseline, so it can no longer build on its current epoch:
// a late diff that arrives in order would paint onto a broken chain.
function breakChain(
  state: PaneReducerState,
  epochReason: PaneFrameEpochReason | undefined,
): PaneFrameReduction {
  const nextState = state.sawFullFrameThisEpoch
    ? { ...state, sawFullFrameThisEpoch: false }
    : state;
  return refuse(nextState, "protocol-error", epochReason);
}

function snapshotBytes(frame: PaneSnapshotMessage): Uint8Array {
  const dataBytes = decodeBase64(frame.data);
  if (!frame.truncated) {
    return dataBytes;
  }

  const markerBytes = new TextEncoder().encode(
    frame.truncationMarker ?? DEFAULT_PANE_TRUNCATION_MARKER,
  );
  const combinedBytes = new Uint8Array(markerBytes.byteLength + dataBytes.byteLength);
  combinedBytes.set(markerBytes, 0);
  combinedBytes.set(dataBytes, markerBytes.byteLength);
  return combinedBytes;
}

function baselineBytes(frame: PaneTerminalFrame): Uint8Array {
  return frame.type === "pane.snapshot" ? snapshotBytes(frame) : decodeBase64(frame.data);
}

export function createPaneReducerState(paneId: string): PaneReducerState {
  return {
    epoch: 0,
    sequence: 0,
    paneId,
    sawFullFrameThisEpoch: false,
  };
}

export function reducePaneFrame(
  state: PaneReducerState,
  frame: PaneTerminalFrame,
): PaneFrameReduction {
  if (!("paneId" in frame) || state.paneId !== frame.paneId) {
    return refuse(state, "ignored", undefined);
  }

  // A frame the producer could not fit carries no screen, so there is nothing to reset to.
  if (frame.epochReason === "frame-too-large") {
    return refuse(state, "failed", frame.epochReason);
  }

  if (frame.full) {
    if (frame.epoch < state.epoch) {
      return refuse(state, "ignored", undefined);
    }
    return {
      state: {
        paneId: state.paneId,
        epoch: frame.epoch,
        sequence: frame.sequence,
        sawFullFrameThisEpoch: true,
      },
      bytes: baselineBytes(frame),
      outcome: "applied",
      reset: true,
      geometry: frame.geometry,
      epochReason: frame.epochReason,
    };
  }

  if (frame.epoch < state.epoch) {
    return refuse(state, "ignored", undefined);
  }

  // These four rules mirror the producer's ring admission at attach/index.ts:161-174; the
  // client refuses any frame the sidecar would refuse to send.
  if (frame.epoch !== state.epoch) {
    return breakChain(state, frame.epochReason);
  }
  if (frame.sequence <= state.sequence) {
    return refuse(state, "ignored", undefined);
  }
  if (!state.sawFullFrameThisEpoch || frame.sequence !== state.sequence + 1) {
    return breakChain(state, frame.epochReason);
  }

  return {
    state: { ...state, sequence: frame.sequence },
    bytes: decodeBase64(frame.data),
    outcome: "applied",
    reset: false,
    // A repaint has to land on its own grid; the page may have refitted while its report was held.
    geometry: frame.type === "pane.output" && frame.redraw === true ? frame.geometry : undefined,
    epochReason: undefined,
  };
}
