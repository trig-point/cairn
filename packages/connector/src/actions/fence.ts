/**
 * The connector half of the remote execution fence: what this machine will refuse to write.
 *
 * The sidecar raises a fence on every authority transition and sends it down the control leg. This
 * module acknowledges the highest value it has received once the executor's outstanding set reports
 * nothing below that value and no written entry from an older sidecar incarnation. It advances
 * `highestAcknowledgedFence` before the acknowledgment goes out, so the sidecar cannot resolve a
 * fence until this side starts enforcing it.
 * Unissued entries below a raise are refused; written entries keep the raise waiting until they
 * settle. The executor reports no transcript read to either, because a read writes nothing.
 *
 * `admit` is the pre-write check, consulted immediately before the daemon socket write. Its three
 * refusals are the whole enforcement: an older fence, a daemon incarnation that is not the one
 * running now, and a control link that is no longer the current one.
 *
 * The value in `connector.hello.ack` is recorded as `announcedFence`. An incarnation-bearing ack
 * also rebases the local fence namespace, but does not acknowledge fences or authorize writes
 * until a real fence frame arrives on the current link.
 *
 * Residual, accepted for V1: a predecessor process suspended past the lock's stale
 * period may resume and write under an obsolete fence. The single-writer lock cannot see a stopped
 * process, so a replacement's empty outstanding set proves nothing about it. This module does not
 * close that window and must not be read as closing it.
 */
import type { DaemonAdmissionVerdict } from "@cairn/herdr-client";
import type { ConnectorFenceAckFrame, ConnectorFenceFrame } from "@cairn/contract/fleet";

/** A control link as the fence sees it: an opaque token compared by identity, never by value. */
export type FenceLink = object;

export type FenceAdmissionKind =
  | "ok"
  | "stale-fence"
  | "stale-daemon-generation"
  | "stale-leg";

export type FenceRefusalKind = Exclude<FenceAdmissionKind, "ok">;

export type FenceAdmissionVerdict = DaemonAdmissionVerdict & Readonly<{
  kind: FenceAdmissionKind;
  sidecarIncarnation?: string;
}>;

/**
 * The executor's outstanding set, narrowed to what draining needs. "Unissued" means an entry whose
 * daemon write has not gone out yet, which is the only kind that can still be refused.
 */
export type FenceOutstandingSet = Readonly<{
  /** Whether any outstanding entry was authorized under a fence below the given value. */
  hasEntryBelow(fence: number): boolean;
  /** Whether a written entry belongs to a sidecar incarnation older than the current one. */
  hasEntryFromPreviousIncarnation(incarnation: string): boolean;
  /** Whether nothing is outstanding at all, which is what a generation change waits for. */
  isEmpty(): boolean;
  /** Refuses unissued entries below the fence and reports how many were dropped. */
  refuseUnissued(fence: number, kind: FenceRefusalKind): number;
}>;

export type ConnectorFenceOptions = Readonly<{
  outstanding: FenceOutstandingSet;
  /** The link a frame would go out on now, which is what makes a captured link stale or current. */
  currentLink(): FenceLink | undefined;
  /** Sends one acknowledgement on the current link, reporting whether the transport took it. */
  sendAck(frame: ConnectorFenceAckFrame): boolean;
  /** This link incarnation's own identifier, echoed on the acknowledgement for diagnosis only. */
  legId(): string;
  onDiagnostic?: (message: string, error?: unknown) => void;
}>;

export class ConnectorFence {
  private readonly outstanding: FenceOutstandingSet;
  private readonly currentLink: ConnectorFenceOptions["currentLink"];
  private readonly sendAck: ConnectorFenceOptions["sendAck"];
  private readonly legId: ConnectorFenceOptions["legId"];
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private highestAcknowledged: number | undefined;
  private announced: number | undefined;
  private sidecarIncarnation: string | undefined;
  private helloAckSeenOnCurrentLink = false;
  private currentLinkRaiseReceived = false;
  private pendingRaise: number | undefined;
  private daemonGeneration: number | undefined;
  private acknowledgedGeneration: number | undefined;
  private acknowledgingRaise = false;

  public constructor(options: ConnectorFenceOptions) {
    this.outstanding = options.outstanding;
    this.currentLink = options.currentLink;
    this.sendAck = options.sendAck;
    this.legId = options.legId;
    this.onDiagnostic = options.onDiagnostic ?? ((): undefined => undefined);
  }

  public get highestAcknowledgedFence(): number | undefined {
    return this.highestAcknowledged;
  }

  public get announcedFence(): number | undefined {
    return this.announced;
  }

  public get pendingRaiseFence(): number | undefined {
    return this.pendingRaise;
  }

  public get readyFence(): number | undefined {
    if (!this.currentLinkRaiseReceived || this.pendingRaise !== undefined || this.acknowledgedGeneration === undefined
      || this.acknowledgedGeneration !== this.daemonGeneration) return undefined;
    return this.highestAcknowledged;
  }

  /** Records one hello acknowledgment per link and rebases only for a new sidecar incarnation. */
  public helloAckReceived(fence: number, incarnation?: string): void {
    if (this.helloAckSeenOnCurrentLink) {
      return;
    }
    this.helloAckSeenOnCurrentLink = true;
    this.announced = fence;
    if (incarnation === undefined || incarnation === this.sidecarIncarnation) {
      return;
    }
    const previousIncarnation = this.sidecarIncarnation;
    const previousFence = this.highestAcknowledged;
    this.sidecarIncarnation = incarnation;
    this.highestAcknowledged = fence;
    this.onDiagnostic(
      `sidecar incarnation changed from ${previousIncarnation ?? "<absent>"} at fence ${previousFence ?? "<absent>"} to ${incarnation} at fence ${fence}; rebasing highest acknowledged fence`,
    );
  }

  public fenceReceived(link: FenceLink, frame: ConnectorFenceFrame): void {
    if (link !== this.currentLink()) {
      this.onDiagnostic(`fence ${frame.fence} arrived on a link that is no longer current`);
      return;
    }
    if (frame.fence < (this.highestAcknowledged ?? 0)) {
      this.onDiagnostic(`fence ${frame.fence} is below the highest already acknowledged`);
      return;
    }
    this.currentLinkRaiseReceived = true;
    this.pendingRaise = Math.max(this.pendingRaise ?? frame.fence, frame.fence);
    this.tryAcknowledge();
  }

  /**
   * A control link that went or was replaced clears the raise: the successor leg will send its own,
   * and acknowledging an old one on a new link would tell the sidecar something it never asked.
   */
  public controlLinkChanged(): void {
    this.pendingRaise = undefined;
    this.acknowledgedGeneration = undefined;
    this.helloAckSeenOnCurrentLink = false;
    this.currentLinkRaiseReceived = false;
  }

  /**
   * A new daemon incarnation invalidates every write not yet issued, because each was authorized
   * against the generation that has just gone. Once the set is empty the sidecar is told the new
   * value, so it learns this incarnation without waiting for an authority transition.
   */
  public daemonGenerationChanged(generation: number | undefined): void {
    if (this.daemonGeneration === generation) {
      return;
    }
    this.daemonGeneration = generation;
    const refused = this.outstanding.refuseUnissued(
      Number.POSITIVE_INFINITY,
      "stale-daemon-generation",
    );
    if (refused > 0) {
      this.onDiagnostic(`${refused} unissued daemon writes refused on a generation change`);
    }
    this.reAcknowledgeOnNewGeneration();
    this.tryAcknowledge();
  }

  /** Called when the executor settles an entry, because draining is what unblocks a raise. */
  public outstandingChanged(): void {
    this.reAcknowledgeOnNewGeneration();
    this.tryAcknowledge();
  }

  /**
   * The pre-write check. Consulted immediately before the daemon socket write, so a fence that rose
   * while the request sat in the outstanding set still stops it.
   */
  public admit(
    request: Readonly<{ fence: number; daemonGeneration: number }>,
    capturedLink: FenceLink,
  ): FenceAdmissionVerdict {
    const highest = this.highestAcknowledged;
    if (highest === undefined || request.fence < highest) {
      return { kind: "stale-fence" };
    }
    if (capturedLink !== this.currentLink()) {
      return { kind: "stale-leg" };
    }
    if (!this.currentLinkRaiseReceived) {
      return { kind: "stale-fence" };
    }
    if (this.daemonGeneration === undefined || request.daemonGeneration !== this.daemonGeneration) {
      return { kind: "stale-daemon-generation" };
    }
    return this.sidecarIncarnation === undefined
      ? { kind: "ok" }
      : { kind: "ok", sidecarIncarnation: this.sidecarIncarnation };
  }

  /**
   * Advance first, send second. The reverse order lets the sidecar resolve mutations below a fence
   * this side would still admit, which is the one ordering the whole mechanism rests on.
   */
  private tryAcknowledge(): void {
    if (this.acknowledgingRaise) {
      return;
    }
    this.acknowledgingRaise = true;
    try {
      const pending = this.pendingRaise;
      if (pending === undefined || this.daemonGeneration === undefined) {
        return;
      }
      this.outstanding.refuseUnissued(pending, "stale-fence");
      if (this.outstanding.hasEntryBelow(pending)
        || (this.sidecarIncarnation !== undefined
          && this.outstanding.hasEntryFromPreviousIncarnation(this.sidecarIncarnation))) {
        return;
      }
      const link = this.currentLink();
      if (link === undefined) {
        return;
      }
      this.highestAcknowledged = pending;
      const taken = this.send(pending, this.daemonGeneration);
      if (taken) {
        this.pendingRaise = undefined;
      }
    } finally {
      this.acknowledgingRaise = false;
    }
  }

  /**
   * A generation change with nothing pending still owes the sidecar an acknowledgement, because the
   * generation it stamps requests with came from the acknowledgement before this one.
   */
  private reAcknowledgeOnNewGeneration(): void {
    const highest = this.highestAcknowledged;
    const generation = this.daemonGeneration;
    if (highest === undefined || generation === undefined || this.pendingRaise !== undefined) {
      return;
    }
    if (!this.outstanding.isEmpty() || this.currentLink() === undefined) {
      return;
    }
    if (this.acknowledgedGeneration === generation) {
      return;
    }
    this.send(highest, generation);
  }

  private send(fence: number, daemonGeneration: number): boolean {
    const taken = this.sendAck({
      type: "connector.fence.ack",
      fence,
      legId: this.legId(),
      daemonGeneration,
    });
    if (!taken) {
      this.onDiagnostic(`the control link refused the acknowledgement of fence ${fence}`);
      return false;
    }
    this.acknowledgedGeneration = daemonGeneration;
    return true;
  }
}
