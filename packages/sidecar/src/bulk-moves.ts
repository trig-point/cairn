import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BulkMoveHoldResult, UplinkRefusalCode } from "@cairn/contract/fleet";
import { Deadline } from "@cairn/herdr-client";
import { performance } from "node:perf_hooks";
import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import { RestartJournal, type RestartEffect, type RestartPhase } from "./restart/journal.ts";

type SourceHold = "held" | "clear" | "unknown";

type InitialRequest = Readonly<{
  principal: string;
  requestId: string;
  sourceNodeId: string;
  destinations: readonly string[];
  assignments: Readonly<Record<string, string>>;
}>;

type Move = Readonly<{ operationId: string; sourceNodeId: string }>;
type BeginResult = (Move & { kind: "accepted" | "source-busy" })
  | Readonly<{ kind: "request-conflict" | "source-unavailable" | "restart-unsettled" }>;

type CheckResult = BulkMoveHoldResult["inventory"]
  | Readonly<{ kind: "unknown"; reason: "source-unavailable" | "stale-check" }>;

type MoveReceipt = Readonly<{
  participant: string;
  laneId: string;
  attemptId: string;
  action: string;
  receiptId: string;
  evidenceDigest: string;
}>;

export class BulkMoveStore {
  private readonly database: DatabaseSync;
  public readonly restarts: RestartJournal;

  public constructor(database: DatabaseSync) {
    this.database = database;
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS bulk_move_operations (
        id TEXT PRIMARY KEY NOT NULL, principal TEXT NOT NULL, request_id TEXT NOT NULL,
        source TEXT NOT NULL, intent TEXT NOT NULL, digest TEXT NOT NULL, UNIQUE(principal, request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bulk_move_sources (
        source TEXT PRIMARY KEY NOT NULL, operation_id TEXT NOT NULL UNIQUE REFERENCES bulk_move_operations(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bulk_move_evidence (
        operation_id TEXT NOT NULL REFERENCES bulk_move_operations(id),
        evidence_key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(operation_id, evidence_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bulk_move_restarts (
        node_id TEXT NOT NULL, restart_id TEXT NOT NULL, PRIMARY KEY(node_id, restart_id)
      ) STRICT;
    `);
    this.restarts = new RestartJournal(database);
  }

  public begin(request: InitialRequest, connectorClear: () => boolean): BeginResult {
    const { principal, requestId, sourceNodeId } = request;
    const intent = JSON.stringify([sourceNodeId, [...new Set(request.destinations)].sort(),
      Object.entries(request.assignments).sort(([first], [second]) => first < second ? -1 : Number(first > second))]);
    const digest = createHash("sha256").update(intent).digest("hex");
    const database = this.database;
    database.exec("BEGIN IMMEDIATE");
    try {
      if (this.restartPending(sourceNodeId)) return { kind: "restart-unsettled" };
      const prior = database.prepare("SELECT id, digest FROM bulk_move_operations WHERE principal = ? AND request_id = ?")
        .get(principal, requestId);
      if (prior !== undefined) return prior.digest === digest
        ? { kind: "accepted", operationId: String(prior.id), sourceNodeId } : { kind: "request-conflict" };
      const incumbent = this.active(sourceNodeId);
      if (incumbent !== undefined) return { kind: "source-busy", operationId: incumbent, sourceNodeId };
      if (!connectorClear()) return { kind: "source-unavailable" };
      const operationId = randomUUID();
      database.prepare("INSERT INTO bulk_move_operations VALUES (?, ?, ?, ?, ?, ?)").run(operationId, principal, requestId, sourceNodeId, intent, digest);
      database.prepare("INSERT INTO bulk_move_sources VALUES (?, ?)").run(sourceNodeId, operationId);
      database.exec("COMMIT");
      return { kind: "accepted", operationId, sourceNodeId };
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
    }
  }

  public active(sourceNodeId: string): string | undefined {
    const row = this.database.prepare("SELECT operation_id FROM bulk_move_sources WHERE source = ?").get(sourceNodeId);
    return row === undefined ? undefined : String(row.operation_id);
  }

  public source(operationId: string): string | undefined {
    const row = this.database.prepare("SELECT source FROM bulk_move_sources WHERE operation_id = ?").get(operationId);
    return row === undefined ? undefined : String(row.source);
  }

  public restartPending(nodeId: string): boolean {
    return this.restarts.pending(nodeId);
  }

  public recordAttempt(operationId: string, laneId: string, attemptId: string, destination: string): void {
    this.recordEvidence(operationId, ["attempt", laneId, attemptId], destination);
  }

  public recordReceipt(operationId: string, receipt: MoveReceipt): void {
    const { participant, laneId, attemptId, action, receiptId, evidenceDigest } = receipt;
    this.recordEvidence(operationId, ["receipt", participant, laneId, attemptId, action], [receiptId, evidenceDigest]);
  }

  public hasHoldReceipt(operationId: string, sourceNodeId: string): boolean {
    return this.database.prepare("SELECT 1 FROM bulk_move_evidence WHERE operation_id = ? AND evidence_key = ?")
      .get(operationId, JSON.stringify(["hold", sourceNodeId])) !== undefined;
  }

  public evidence(operationId: string) {
    return this.database.prepare("SELECT evidence_key, value FROM bulk_move_evidence WHERE operation_id = ? ORDER BY evidence_key").all(operationId)
      .map(({ evidence_key, value }) => ({ key: JSON.parse(String(evidence_key)) as string[], value: JSON.parse(String(value)) as unknown }));
  }

  public recordHold(operationId: string, source: string): void {
    this.recordEvidence(operationId, ["hold", source], operationId);
  }

  public recordInventory(operationId: string, source: string, checkId: string, generation: number, fence: number,
    reason: BulkMoveHoldResult["inventory"]["reason"]): void {
    this.recordEvidence(operationId, ["inventory", source, checkId], [generation, fence, reason]);
  }

  private recordEvidence(operationId: string, key: readonly string[], value: string | readonly (number | string)[]): void {
    const evidenceKey = JSON.stringify(key);
    const encoded = JSON.stringify(value);
    const inserted = this.database.prepare("INSERT OR IGNORE INTO bulk_move_evidence VALUES (?, ?, ?)").run(operationId, evidenceKey, encoded);
    if (inserted.changes === 0 && this.database.prepare(
      "SELECT value FROM bulk_move_evidence WHERE operation_id = ? AND evidence_key = ?",
    ).get(operationId, evidenceKey)?.value !== encoded) throw new Error("Conflicting move evidence");
  }
}

export function managedStartRefusal(nodeId: string, store: BulkMoveStore | undefined, connectorHold: string | null | undefined,
  action?: string, paneId?: string, effect?: RestartEffect): UplinkRefusalCode | undefined {
  if (typeof connectorHold === "string") return "source-held";
  try {
    if (store?.active(nodeId) !== undefined) return "source-held";
    if (store?.restartPending(nodeId) === true && !store.restarts.permits(nodeId, action ?? "", paneId, effect)) return "source-held";
    return undefined;
  } catch { return "internal"; }
}

export class BulkMoves {
  public readonly store: BulkMoveStore;
  private readonly authority: MachineAuthorityRegistry;
  private readonly connectorHold: (nodeId: string) => string | null | undefined;
  private readonly deadlineMs: number;

  public constructor(
    store: BulkMoveStore,
    authority: MachineAuthorityRegistry,
    connectorHold: (nodeId: string) => string | null | undefined,
    deadlineMs: number,
  ) {
    this.store = store;
    this.authority = authority;
    this.connectorHold = connectorHold;
    this.deadlineMs = deadlineMs;
  }

  public static forFleet(store: BulkMoveStore | undefined, authority: MachineAuthorityRegistry,
    connectorHold: (nodeId: string) => string | null | undefined, deadlineMs: number): BulkMoves | undefined {
    return store === undefined ? undefined : new BulkMoves(store, authority, connectorHold, deadlineMs);
  }

  public restartAdmission(leases: Pick<LeaseRegistry, "releasedOnDeparture">) {
    return { admitRestart: (nodeId: string, target: { paneId: string; terminalId: string; sessionId: string }, caller: AuthorityCaller) => {
      const { leg, acknowledgedFence } = this.authority.controlReadiness(nodeId);
      const { remoteGeneration } = this.authority.inspect(nodeId);
      if (leg === undefined || acknowledgedFence === undefined || remoteGeneration === undefined) return undefined;
      const canWrite = () => this.store.active(nodeId) === undefined && typeof this.connectorHold(nodeId) !== "string"
        && this.authority.controlReadiness(nodeId).leg === leg && this.authority.inspect(nodeId).remoteGeneration === remoteGeneration;
      const allows = (phase: RestartPhase, dispatching = false) => {
        if (dispatching && this.connectorHold(nodeId) !== null) return false;
        const holder = this.authority.holderOf(nodeId, target.sessionId);
        return (holder?.ownerId === caller.ownerId && holder.epoch === caller.epoch)
          || (phase === "relaunch" && holder === undefined && leases.releasedOnDeparture(caller.sessionKey, caller.epoch));
      };
      return this.connectorHold(nodeId) === null && canWrite() && allows("wrap-up")
        ? this.store.restarts.start(nodeId, target, canWrite, { caller, allows }) : undefined;
    } };
  }

  public holdForPlacement(nodeId: string): SourceHold {
    try {
      const connector = this.connectorHold(nodeId);
      if (typeof connector === "string" || this.store.active(nodeId) !== undefined) return "held";
      return connector === null && !this.store.restartPending(nodeId) ? "clear" : "unknown";
    } catch {
      return "unknown";
    }
  }

  public async begin(request: InitialRequest): Promise<BeginResult> {
    const result = this.store.begin(request, () => this.connectorHold(request.sourceNodeId) === null);
    if (result.kind === "accepted" && !this.store.hasHoldReceipt(result.operationId, result.sourceNodeId)) {
      await this.checkInventory(result.operationId, true);
      if (this.store.restartPending(request.sourceNodeId)) return { kind: "restart-unsettled" };
    }
    return result;
  }

  public async checkInventory(operationId: string, initial = false): Promise<CheckResult> {
    const source = this.store.source(operationId);
    if (source === undefined || this.store.restartPending(source) || this.connectorHold(source) === undefined) {
      return { kind: "unknown", reason: "source-unavailable" };
    }
    const { leg, acknowledgedFence } = this.authority.controlReadiness(source);
    const { remoteGeneration } = this.authority.inspect(source);
    if (leg === undefined || acknowledgedFence === undefined || remoteGeneration === undefined) {
      return { kind: "unknown", reason: "source-unavailable" };
    }
    const checkId = randomUUID();
    const outcome = this.authority.dispatch(source, {
      sessionKey: { nodeId: source, sessionId: operationId }, ownerId: operationId, epoch: 0,
    }, "bulk-move.hold", { operationId }, { deadline: Deadline.after(this.deadlineMs, () => performance.now()), mutation: true });
    if (outcome.kind === "refused") return { kind: "unknown", reason: "source-unavailable" };
    const { settlement } = await outcome.settled;
    if (settlement.outcome !== "ok") return { kind: "unknown", reason: "source-unavailable" };
    if (settlement.result.operationId !== operationId || this.store.restartPending(source) || this.store.active(source) !== operationId
      || !this.authority.ownsMutation(source, leg, acknowledgedFence, remoteGeneration)) {
      return { kind: "unknown", reason: "stale-check" };
    }
    const inventory = settlement.result.inventory;
    this.store.recordHold(operationId, source);
    if (!initial) {
      this.store.recordInventory(operationId, source, checkId, remoteGeneration, acknowledgedFence, inventory.reason);
    }
    return inventory;
  }
}
