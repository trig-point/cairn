import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  extractPromptSenderLine, extractPromptSenderLines, fleetParentRefFromWire, fleetParentRefKey,
  isAgentRole, realAgentName, resolveFleetParentRef, resolveRelativeAgentSender, stableAgentRef,
  type AgentParentLink, type AgentRole, type AgentRolesSnapshotMessage, type FleetGroupableAgent,
  type FleetResolvableAgent, type PromptSender, type PromptSenderRef, type PromptSenderVia,
  type TranscriptPageMessage,
} from "@cairn/contract";
import { isLiveOperator } from "./access/index.ts";
import type { AttributedAgentStateMessage } from "./feed/types.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { RoleEvidence, RoleLookupIdentity } from "./start-placement.ts";

export type AgentRoleRef = AgentParentLink["ref"];
export type AgentRoleEntry = AgentRolesSnapshotMessage["entries"][number];
export type TranscriptPageItem = TranscriptPageMessage["items"][number];
export type SenderIdentityStoreOptions = Readonly<{
  path: string; readDesignatedDirector?: (() => DirectorDesignation | null) | undefined;
  nowMs?: (() => number) | undefined; mintDeliveryId?: (() => string) | undefined;
  onDiagnostic?: ((message: string, error?: unknown) => void) | undefined;
}>;
export type ResolvePromptSenderInput = Readonly<{
  isOperator: boolean; via?: PromptSenderVia | undefined; laneNodeId?: string | undefined;
  senderRef?: PromptSenderRef | undefined; targetNodeId: string; targetSessionId: string;
  targetOccurrenceId?: string | undefined;
}>;

const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const DELIVERY_ID_BYTES = 8;
const refKeyOf = (ref: AgentRoleRef): string => fleetParentRefKey(fleetParentRefFromWire(ref));

function toGroupable({ nodeId, message }: AttributedAgentStateMessage): FleetGroupableAgent {
  return {
    nodeId, agentId: message.agentId, name: message.name, agentKind: message.agentKind,
    sessionId: message.sessionId, cairnAgentId: message.cairnAgentId, cairnAgentIdStatus: message.cairnAgentIdStatus,
    ...(message.role === undefined ? {} : { role: message.role }),
    ...(message.parentRef === undefined ? {} : { parentRef: fleetParentRefFromWire(message.parentRef) }),
  };
}

function resolveSenderOnNode(roster: readonly AttributedAgentStateMessage[], nodeId: string, ref: PromptSenderRef) {
  const entries = roster.filter(entry => entry.nodeId === nodeId);
  if (ref.kind === "pane") {
    const matches = entries.filter(entry => entry.message.paneId === ref.value);
    return matches.length === 1 && matches[0] !== undefined ? { entry: matches[0], groupable: toGroupable(matches[0]) } : undefined;
  }
  const pairs = entries.map(entry => ({ entry, groupable: toGroupable(entry) }));
  const matched = resolveFleetParentRef(pairs.map(item => item.groupable), { kind: ref.kind, node: nodeId, id: ref.value });
  return matched === undefined ? undefined : pairs.find(item => item.groupable === matched);
}

function openDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA journal_mode = WAL;"
      + "CREATE TABLE IF NOT EXISTS agent_roles (ref_key TEXT PRIMARY KEY, ref_json TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('director', 'orchestrator', 'lane')), updated_at TEXT NOT NULL);"
      + "CREATE TABLE IF NOT EXISTS prompt_deliveries (delivery_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_id TEXT NOT NULL, sender_json TEXT NOT NULL, recorded_at INTEGER NOT NULL);"
      + "CREATE INDEX IF NOT EXISTS prompt_deliveries_recorded_at ON prompt_deliveries (recorded_at);",
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Sidecar SQLite store for operator-set `agent_roles` and delivery-time `prompt_deliveries`. */
export class SenderIdentityStore {
  readonly #path: string;
  readonly #readDesignatedDirector: (() => DirectorDesignation | null) | undefined;
  readonly #nowMs: () => number;
  readonly #mintId: () => string;
  readonly #onDiagnostic: ((message: string, error?: unknown) => void) | undefined;
  #db: DatabaseSync | undefined;
  #closed = false;
  #loggedFailure = false;

  public constructor(options: SenderIdentityStoreOptions) {
    this.#path = options.path;
    this.#readDesignatedDirector = options.readDesignatedDirector;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#mintId = options.mintDeliveryId ?? (() => randomBytes(DELIVERY_ID_BYTES).toString("hex"));
    this.#onDiagnostic = options.onDiagnostic;
  }

  #logStoreFailure(operation: string, error: unknown): void {
    if (this.#loggedFailure) return;
    this.#loggedFailure = true;
    this.#onDiagnostic?.(`Sender identity store failed to ${operation}`, error);
  }

  public get isClosed(): boolean { return this.#closed; }
  public mintDeliveryId(): string { return this.#mintId(); }

  public close(): void {
    this.#closed = true;
    this.#db?.close();
    this.#db = undefined;
  }

  #store(): DatabaseSync {
    if (this.#closed) throw new Error("Sender identity store is closed");
    this.#db ??= openDatabase(this.#path);
    return this.#db;
  }

  public listRoles(): AgentRoleEntry[] {
    return this.#store()
      .prepare("SELECT ref_json, role, updated_at FROM agent_roles ORDER BY updated_at ASC, ref_key ASC")
      .all()
      .flatMap(row => isAgentRole(row.role) && typeof row.ref_json === "string" && typeof row.updated_at === "string"
        ? [{ ref: JSON.parse(row.ref_json) as AgentRoleRef, role: row.role, updatedAt: row.updated_at }]
        : []);
  }

  public roleForRef(ref: AgentRoleRef, { explicitOnly = false } = {}): AgentRole | undefined {
    const key = refKeyOf(ref);
    const row = this.#store().prepare("SELECT role FROM agent_roles WHERE ref_key = ?").get(key);
    if (row !== undefined && isAgentRole(row.role)) return row.role;
    if (explicitOnly) return undefined;
    const designated = this.#readDesignatedDirector?.();
    return designated !== null && designated !== undefined && refKeyOf(designated.ref) === key ? "director" : undefined;
  }

  public effectiveRoleForAgent(agent: FleetResolvableAgent): AgentRole {
    const ref = stableAgentRef(agent);
    return ref === undefined ? "lane" : this.roleForRef(ref) ?? "lane";
  }

  public setRole(ref: AgentRoleRef, role: AgentRole): AgentRoleEntry {
    const updatedAt = new Date(this.#nowMs()).toISOString();
    this.#store().prepare(
      "INSERT INTO agent_roles (ref_key, ref_json, role, updated_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(ref_key) DO UPDATE SET ref_json = excluded.ref_json, role = excluded.role, updated_at = excluded.updated_at",
    ).run(refKeyOf(ref), JSON.stringify(ref), role, updatedAt);
    return { ref, role, updatedAt };
  }

  public clearRole(ref: AgentRoleRef): boolean {
    return Number(this.#store().prepare("DELETE FROM agent_roles WHERE ref_key = ?").run(refKeyOf(ref)).changes) > 0;
  }

  public primaryDirectorKey(): string | undefined {
    const designated = this.#readDesignatedDirector?.();
    if (designated !== null && designated !== undefined) return refKeyOf(designated.ref);
    const directors = this.#store().prepare("SELECT ref_key FROM agent_roles WHERE role = 'director' LIMIT 2").all();
    return directors.length === 1 && typeof directors[0]?.ref_key === "string" ? directors[0].ref_key : undefined;
  }

  public resolvePaneIdentity(nodeId: string, paneId: string, roster: readonly AttributedAgentStateMessage[]):
    { ref: AgentRoleRef; matches(ref: AgentRoleRef): boolean } | undefined {
    const pane = resolveSenderOnNode(roster, nodeId, { kind: "pane", value: paneId });
    if (pane === undefined) return undefined;
    const ref = stableAgentRef(pane.groupable);
    if (ref === undefined) return undefined;
    const matches = (candidate: AgentRoleRef) => candidate.node === nodeId
      && resolveSenderOnNode(roster, nodeId, candidate)?.entry === pane.entry;
    return matches(ref) ? { ref, matches } : undefined;
  }

  public alternateRef(ref: AgentRoleRef, roster: readonly AttributedAgentStateMessage[]): AgentRoleRef | undefined {
    const resolved = resolveSenderOnNode(roster, ref.node, ref);
    if (resolved === undefined) return undefined;
    const { agentKind, sessionId } = resolved.groupable;
    const alternate = ref.kind === "cairn" ? stableAgentRef({ nodeId: ref.node, agentKind, sessionId })
      : stableAgentRef(resolved.groupable);
    return alternate !== undefined && alternate.kind !== ref.kind
      && resolveSenderOnNode(roster, ref.node, alternate)?.entry === resolved.entry ? alternate : undefined;
  }

  public resolvePromptSender(input: ResolvePromptSenderInput, roster: readonly AttributedAgentStateMessage[]): PromptSender | undefined {
    if (input.isOperator) return { kind: "operator", via: input.via ?? "web" };
    if (input.laneNodeId === undefined || input.senderRef === undefined) return undefined;
    const resolved = resolveSenderOnNode(roster, input.laneNodeId, input.senderRef);
    if (resolved === undefined) return undefined;
    try {
      const { agentName, name, paneId } = resolved.entry.message;
      const displayName = realAgentName(agentName === undefined ? { name, paneId } : { agentName, name, paneId }) ?? name;
      const targets = roster.filter(entry => entry.nodeId === input.targetNodeId
        && (input.targetOccurrenceId !== undefined ? entry.message.occurrenceId === input.targetOccurrenceId : entry.message.sessionId === input.targetSessionId));
      const sender = resolveRelativeAgentSender({
        sender: resolved.groupable,
        senderRole: this.effectiveRoleForAgent(resolved.groupable),
        target: targets.length === 1 && targets[0] !== undefined ? toGroupable(targets[0]) : undefined,
        roster: roster.map(toGroupable),
        roleOf: agent => this.effectiveRoleForAgent(agent),
        primaryDirectorKey: this.primaryDirectorKey(),
        senderDisplayName: displayName,
      });
      this.#loggedFailure = false;
      return sender;
    } catch (error: unknown) {
      this.#logStoreFailure("resolve prompt sender", error);
      return undefined;
    }
  }

  public recordDelivery(record: Readonly<{ deliveryId: string; nodeId: string; sessionId: string; sender: PromptSender }>): boolean {
    if (this.#closed) return false;
    try {
      const db = this.#store();
      const recordedAt = this.#nowMs();
      db.prepare("INSERT OR REPLACE INTO prompt_deliveries (delivery_id, node_id, session_id, sender_json, recorded_at) VALUES (?, ?, ?, ?, ?)")
        .run(record.deliveryId, record.nodeId, record.sessionId, JSON.stringify(record.sender), recordedAt);
      db.prepare("DELETE FROM prompt_deliveries WHERE recorded_at < ?").run(recordedAt - DELIVERY_RETENTION_MS);
      this.#loggedFailure = false;
      return true;
    } catch (error: unknown) {
      this.#logStoreFailure("record prompt delivery", error);
      return false;
    }
  }

  public deleteDelivery(deliveryId: string): void {
    if (this.#closed) return;
    try {
      this.#store().prepare("DELETE FROM prompt_deliveries WHERE delivery_id = ?").run(deliveryId);
    } catch (error: unknown) {
      this.#logStoreFailure("delete prompt delivery", error);
    }
  }

  public annotateTranscriptItems(nodeId: string, sessionId: string, items: readonly TranscriptPageItem[]): TranscriptPageItem[] {
    if (this.#closed) return [...items];
    try {
      const lookup = this.#store().prepare("SELECT sender_json, recorded_at FROM prompt_deliveries WHERE delivery_id = ? AND node_id = ? AND session_id = ?");
      const annotated = items.map((item) => {
        if (item.kind !== "you") return item;
        const leading = extractPromptSenderLine(item.text);
        if (leading === undefined) return item;
        const leadingRow = lookup.get(leading.deliveryId, nodeId, sessionId);
        const senderJson = leadingRow?.sender_json;
        if (typeof senderJson !== "string") return item;
        const merged = extractPromptSenderLines(item.text);
        let previousAt = Number(leadingRow?.recorded_at);
        // Later lines are stripped only as same-sender sends recorded in text order; any other may be a typed or pasted stamp, so it stays as text.
        const laterVerified = merged !== undefined && merged.deliveryIds.slice(1).every((deliveryId) => {
          const row = lookup.get(deliveryId, nodeId, sessionId);
          const recordedAt = Number(row?.recorded_at);
          if (row?.sender_json !== senderJson || !(recordedAt >= previousAt)) return false;
          previousAt = recordedAt;
          return true;
        });
        const extracted = laterVerified ? merged : leading;
        const sender = JSON.parse(senderJson) as PromptSender;
        let clip = item.clip;
        if (item.clip.clipped && item.clip.shownBytes !== undefined && item.clip.totalBytes !== undefined) {
          const shownBytes = Buffer.byteLength(extracted.strippedText, "utf8");
          clip = { clipped: true, shownBytes, totalBytes: Math.max(Math.max(1, shownBytes), item.clip.totalBytes - extracted.strippedBytes) };
        }
        return { ...item, text: extracted.strippedText, clip, sender };
      });
      this.#loggedFailure = false;
      return annotated;
    } catch (error: unknown) {
      this.#logStoreFailure("annotate transcript items", error);
      return [...items];
    }
  }
}

/** A bound agent's role is saved under its Cairn ref, so a lookup without a bound Cairn ID cannot rule one out. */
export function storedRoleLookup(store: SenderIdentityStore, diagnostics: (message: string) => void) {
  return (nodeId: string, kind: string, sessionId: string, identity: RoleLookupIdentity): RoleEvidence => {
    const boundCairnAgentId = identity.status === "bound" && typeof identity.cairnAgentId === "string" ? identity.cairnAgentId : undefined;
    try {
      const role = (boundCairnAgentId === undefined ? undefined : store.roleForRef({ kind: "cairn", node: nodeId, value: boundCairnAgentId }))
        ?? store.roleForRef({ kind: "session", node: nodeId, value: JSON.stringify([kind, sessionId]) });
      if (role !== undefined) return { kind: "found", role };
      if (identity.status === "store-unreadable") return { kind: "no-role-identity-store-unreadable" };
      return { kind: boundCairnAgentId === undefined ? "no-role-under-session-ref-only" : "no-role-under-cairn-or-session-ref" };
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : "store error";
      diagnostics(`Sender identity store failed to read the role for ${kind} session ${sessionId}: ${detail}`);
      return { kind: "store-unreadable" };
    }
  };
}

/** Handles operator-only `agent.roles.request` reads and writes (cairn-single-user). */
export function createAgentRolesDisposition(store: SenderIdentityStore) {
  const subscribers = new Set<RouterHandlerContext>();
  const disposition: RouterDispositionTable["agent.roles.request"] = {
    kind: "handler",
    handle({ requestId, operation }, context) {
      if (store.isClosed || !isLiveOperator(context)) {
        context.send({ type: "error", requestId, code: "unauthorized", message: "Agent roles unavailable" });
        return;
      }
      let entries: AgentRoleEntry[];
      try {
        if (operation.action === "set") store.setRole(operation.ref, operation.role);
        else if (operation.action === "clear") store.clearRole(operation.ref);
        entries = store.listRoles();
      } catch {
        context.send({ type: "error", requestId, code: "internal", message: "Agent roles unavailable" });
        return;
      }
      subscribers.add(context);
      const snapshot: AgentRolesSnapshotMessage = { type: "agent.roles.snapshot", entries };
      context.send({ ...snapshot, requestId });
      if (operation.action !== "list") {
        for (const subscriber of subscribers) {
          if (subscriber !== context && isLiveOperator(subscriber)) subscriber.send(snapshot);
        }
      }
    },
  };
  return { disposition, disconnect: (context: RouterHandlerContext) => subscribers.delete(context) };
}
