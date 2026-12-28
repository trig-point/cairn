import type { PaneResizeMessage as AnyPaneResize, ServerMessage } from "@cairn/contract";
import type { LeaseRegistry } from "../lease/index.ts";
import type { PaneSizeReconciler } from "./reconciler.ts";
import { leaseHolder, resolvePaneSizeTarget, viewerMayResize, type PaneSizeFeed } from "./target.ts";
import type { PinnedSizes } from "./pinned.ts";

/** An agent pane's resize; a plain terminal's is the terminal view's. */
type PaneResizeMessage = Extract<AnyPaneResize, { nodeId: string }>;

export { PinnedSizes, directorPaneSizeDisposition } from "./pinned.ts";
export { PaneSizeReconciler, type PaneSizeReconcilerOptions } from "./reconciler.ts";
export type { PaneSizeFeed } from "./target.ts";

export type ResizeHandlerOptions = Readonly<{
  leases: LeaseRegistry;
  feed: PaneSizeFeed;
  /** What the machine's current leg offered at its hello, unfiltered by the fence. */
  offeredCapabilitiesFor: (nodeId: string) => readonly string[];
  reconciler: PaneSizeReconciler;
  /** Replaces a viewer's size for a pane that keeps one. */
  sizeFor?: PinnedSizes["sizeFor"];
}>;

/**
 * Ingress only: resolves the target, runs the size verdict, and records the setter's size as the
 * occurrence's desired size. The reconciler answers with `pane.resized` when the feed already
 * matches or when a connector resize settles successfully.
 */
export class PaneResizeHandler {
  readonly #leases: LeaseRegistry;
  readonly #feed: PaneSizeFeed;
  readonly #offeredCapabilitiesFor: ResizeHandlerOptions["offeredCapabilitiesFor"];
  readonly #reconciler: PaneSizeReconciler;
  readonly #sizeFor: ResizeHandlerOptions["sizeFor"];

  public constructor(options: ResizeHandlerOptions) {
    this.#leases = options.leases;
    this.#feed = options.feed;
    this.#offeredCapabilitiesFor = options.offeredCapabilitiesFor;
    this.#reconciler = options.reconciler;
    this.#sizeFor = options.sizeFor;
  }

  public handle(
    message: PaneResizeMessage,
    ownerId: string,
    reply: (message: ServerMessage) => void,
    current?: () => boolean,
  ): ServerMessage | undefined {
    if (!this.#offeredCapabilitiesFor(message.nodeId).includes("pane.resize")) {
      return this.#reconciler.refuse(
        message,
        "not-implemented",
        `Node ${message.nodeId} does not offer pane.resize`,
      );
    }
    const target = resolvePaneSizeTarget(this.#feed, message);
    if (target === undefined) {
      return this.#reconciler.refuse(
        message,
        "target-not-found",
        `Pane ${message.paneId} on node ${message.nodeId} is not the pane this resize names`,
      );
    }
    const verdict = viewerMayResize(this.#leases, target, ownerId, message.epoch);
    if (verdict !== "allowed") {
      return this.#reconciler.refuse(
        message,
        verdict,
        `Owner ${ownerId} does not hold the lease for pane ${message.paneId} on node ${message.nodeId}`,
      );
    }
    // A holder's resize is lease activity, as its input is, so it keeps the lease from expiring.
    for (const key of target.leaseKeys) {
      if (leaseHolder(this.#leases, key)?.ownerId === ownerId) {
        this.#leases.touch(key, ownerId, message.epoch);
      }
    }
    const geometry = this.#sizeFor?.(message.nodeId, message.paneId, message.geometry) ?? message.geometry;
    this.#reconciler.desire(target, { message: { ...message, geometry }, ownerId, reply, current });
    return undefined;
  }
}
