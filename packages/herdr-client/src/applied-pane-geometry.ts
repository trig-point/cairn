export type PaneGrid = Readonly<{
  columns: number;
  rows: number;
}>;

/**
 * The width this connector last applied to each pane. herdr reports a pane's rows but never its
 * columns, and its layout rect is not the pty's size on a machine with no herdr window attached, so
 * the resize this process applied is the only width it can vouch for.
 *
 * A change to unrelated rows drops the width permanently. During confirmation, the requested rows
 * can appear in a listing before the pending resize settles.
 */
export type AppliedPaneGeometryOptions = Readonly<{
  /**
   * One line per transition that loses a width, discards a settle, or first reads a width back;
   * never one per listing, so a steady pane writes nothing.
   */
  onDiagnostic?: (message: string) => void;
}>;

/** The outcome kind of a tracked resize that never reached the pane, so it proves nothing. */
export const NOT_ADMITTED = "not-admitted";

type DropReason = "rows-changed" | "forget" | "absent-from-list" | "resize-not-applied";
type RetireReason = "superseded" | "forget" | "absent-from-list" | "cleared";

export class AppliedPaneGeometry {
  private readonly geometryByPaneId = new Map<string, PaneGrid>();
  /** The in-flight resize per pane; a forget or clear removes it so a late reply records nothing. */
  private readonly pendingByPaneId = new Map<string, {
    token: symbol;
    rows: number;
    observedRows: number | undefined;
  }>();
  /** Why each still-unsettled resize stopped being current; its settle reads and removes the entry. */
  private readonly retireReasonByToken = new Map<symbol, RetireReason>();
  /** Panes whose current record a listing has already read back, so "listed" is logged once. */
  private readonly listedPaneIds = new Set<string>();
  private readonly onDiagnostic: (message: string) => void;

  public constructor(options: AppliedPaneGeometryOptions = {}) {
    const sink = options.onDiagnostic;
    // A sink that throws must not change what the record returns or what a resize resolves to.
    this.onDiagnostic = (message) => {
      try {
        sink?.(message);
      } catch {
        return;
      }
    };
  }

  /**
   * Resolves to the resize's own outcome. Only an applied resize records its width. A resize that
   * never reached the pane keeps the previous width unless a listing already saw other rows.
   */
  public async track<TOutcome extends Readonly<{ kind: string; confirmedRows?: number }>>(
    paneId: string,
    requested: PaneGrid,
    resize: Promise<TOutcome>,
  ): Promise<TOutcome> {
    const token = Symbol(paneId);
    const observedRows = this.pendingByPaneId.get(paneId)?.observedRows;
    this.retirePending(paneId, "superseded");
    this.pendingByPaneId.set(paneId, { token, rows: requested.rows, observedRows });
    let outcome: TOutcome;
    try {
      outcome = await resize;
    } catch (error: unknown) {
      this.settle(paneId, token, requested, undefined);
      throw error;
    }
    if (outcome.kind === NOT_ADMITTED) {
      this.settleUnwritten(paneId, token);
      return outcome;
    }
    this.settle(
      paneId,
      token,
      requested,
      outcome.kind === "applied"
        ? { columns: requested.columns, rows: outcome.confirmedRows ?? requested.rows }
        : undefined,
    );
    return outcome;
  }

  /** For a pane that closed or exited: its id may come back as a different pane. */
  public forget(paneId: string): void {
    this.forgetAs(paneId, "forget");
  }

  /** Drops every pane missing from a full listing of the machine's agents. */
  public retainOnly(paneIds: ReadonlySet<string>): void {
    for (const paneId of [...this.geometryByPaneId.keys(), ...this.pendingByPaneId.keys()]) {
      if (!paneIds.has(paneId)) {
        this.forgetAs(paneId, "absent-from-list");
      }
    }
  }

  /** For a new connection to herdr, across which a pane id may name a different pane. */
  public clear(): void {
    const recorded = this.geometryByPaneId.size;
    const pending = this.pendingByPaneId.size;
    this.geometryByPaneId.clear();
    for (const paneId of this.pendingByPaneId.keys()) {
      this.retirePending(paneId, "cleared");
    }
    this.listedPaneIds.clear();
    if (recorded > 0 || pending > 0) {
      this.onDiagnostic(`pane width cleared panes=${recorded} pending=${pending}`);
    }
  }

  private settle(paneId: string, token: symbol, requested: PaneGrid, applied: PaneGrid | undefined): void {
    if (this.pendingByPaneId.get(paneId)?.token !== token) {
      // Every retirement stores a reason; the neutral fallback guards a future path that forgets to store one.
      const reason = this.retireReasonByToken.get(token) ?? "no-longer-pending";
      this.retireReasonByToken.delete(token);
      this.onDiagnostic(`pane width not recorded pane=${paneId} requested=${grid(requested)} reason=${reason}`);
      return;
    }
    this.pendingByPaneId.delete(paneId);
    if (applied === undefined) {
      this.dropRecorded(paneId, "resize-not-applied");
    } else {
      this.geometryByPaneId.set(paneId, { columns: applied.columns, rows: applied.rows });
      this.listedPaneIds.delete(paneId);
    }
  }

  private settleUnwritten(paneId: string, token: symbol): void {
    const pending = this.pendingByPaneId.get(paneId);
    if (pending?.token === token) {
      this.pendingByPaneId.delete(paneId);
      if (pending.observedRows !== undefined) {
        this.dropRecorded(paneId, "rows-changed", ` listedRows=${pending.observedRows}`);
      }
    }
    this.retireReasonByToken.delete(token);
  }

  /** Also cancels an in-flight resize, since the pane is gone. */
  private forgetAs(paneId: string, reason: "forget" | "absent-from-list"): void {
    this.retirePending(paneId, reason);
    this.dropRecorded(paneId, reason);
  }

  private retirePending(paneId: string, reason: RetireReason): void {
    const pending = this.pendingByPaneId.get(paneId);
    if (pending !== undefined) {
      this.pendingByPaneId.delete(paneId);
      this.retireReasonByToken.set(pending.token, reason);
    }
  }

  /** Leaves an in-flight resize alone: its settle still records the width it applied. */
  private dropRecorded(paneId: string, reason: DropReason, detail = ""): void {
    const recorded = this.geometryByPaneId.get(paneId);
    this.geometryByPaneId.delete(paneId);
    this.listedPaneIds.delete(paneId);
    if (recorded !== undefined) {
      this.onDiagnostic(`pane width dropped pane=${paneId} width=${grid(recorded)} reason=${reason}${detail}`);
    }
  }

  public columnsFor(paneId: string, viewportRows: number): number | undefined {
    const applied = this.geometryByPaneId.get(paneId);
    if (applied === undefined) {
      return undefined;
    }
    if (applied.rows !== viewportRows) {
      const pending = this.pendingByPaneId.get(paneId);
      if (pending?.rows === viewportRows) {
        pending.observedRows = viewportRows;
      } else {
        this.dropRecorded(paneId, "rows-changed", ` listedRows=${viewportRows}`);
      }
      return undefined;
    }
    if (!this.listedPaneIds.has(paneId)) {
      this.listedPaneIds.add(paneId);
      this.onDiagnostic(`pane width listed pane=${paneId} width=${grid(applied)}`);
    }
    return applied.columns;
  }
}

function grid(paneGrid: PaneGrid): string {
  return `${paneGrid.columns}x${paneGrid.rows}`;
}
