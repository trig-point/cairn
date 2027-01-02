import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import {
  AGENT_COMMAND_NOT_LISTED, fleetParentRefFromWire, fleetParentRefKey,
  isAgentRole, parsePromptSenderHeaders, realAgentName, resolveFleetParentRef, resolveRelativeAgentSender, stableAgentRef,
  type AgentParentLink, type AgentSpawnedMessage, type AgentRole, type AgentRolesSnapshotMessage, type FleetGroupableAgent,
  type FleetResolvableAgent, type PromptSender, type PromptSenderHeader, type PromptSenderRef, type PromptSenderVia,
  type SentId, type SentImage, sentImageId, type ToolsReconnectNotice, type TranscriptPageMessage, type TranscriptReadMessage,
} from "@cairn/contract";
import { roleGuide, roleGuideLine } from "@cairn/contract/guides";
import { NUMBERS_WINDOW_DAYS, type DirectorWait } from "@cairn/contract/tracked-work-page";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { toolsReconnectedItemId } from "@cairn/connector";
import { holdsKey } from "@cairn/corpus-core/secret-shapes";
import { isLiveOperator } from "./access/index.ts";
import { occurrenceLeaseKey } from "./lease/index.ts";
import type { AttributedAgentStateMessage } from "./feed/types.ts";
import type { harnessSuccessors } from "./harness-successors.ts";
import type { DirectorChange, DirectorDesignation } from "./operator-asks.ts";
import type { ReportPrompts } from "./router/report-prompts.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { medianOf } from "./tracked-work-review-tokens.ts";
import type { DeliveryClaim, DeliveryRecord, KeptDelivery, SentImageRow } from "./sent-images.ts";
import { boundCairnAgentId, type IdentityRead, type StartRole, type StoredRoleRead } from "./start-placement.ts";
import type { UncheckedTranscriptItem } from "./transcript/index.ts";

/** One text for the index and the age delete, because SQLite uses a partial index only for its own condition. */
const CAN_EXPIRE = "json_extract(sender_json, '$.kind') <> 'operator'";
export type AgentRoleRef = AgentParentLink["ref"];
/** The operator's words under one message ID, or why the host has none. */
export type KeptWords = Readonly<{ sender: PromptSender; recordedAt: number }> & (
  | Readonly<{ text: string; source: "sent" | "filled" }>
  | Readonly<{ missing: "key" | "unconfirmed-sender" | "before-version" | "answer" | "not-operator-message" }>);
export type AgentRoleEntry = AgentRolesSnapshotMessage["entries"][number];
export type TranscriptPageItem = TranscriptPageMessage["items"][number];
export type TranscriptPageDirection = TranscriptReadMessage["direction"];
type YouItem = Extract<TranscriptPageItem, { kind: "you" }>;
type VerifiedHeader = Readonly<{ header: PromptSenderHeader; senderJson: string; images: readonly SentImage[] }>;
export type SenderIdentityStoreOptions = Readonly<{
  path: string; readDesignatedDirector?: (() => DirectorDesignation | null) | undefined;
  nowMs?: (() => number) | undefined; mintDeliveryId?: (() => string) | undefined;
  onDiagnostic?: ((message: string, error?: unknown) => void) | undefined;
  clock?: Pick<RetryClock, "wait"> | undefined;
  successors?: ReturnType<typeof harnessSuccessors>;
}>;
export type ResolvePromptSenderInput = Readonly<{
  isOperator: boolean; via?: PromptSenderVia | undefined; laneNodeId?: string | undefined;
  senderRef?: PromptSenderRef | undefined; targetNodeId: string; targetSessionId: string;
  targetOccurrenceId?: string | undefined;
}>;

const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const DELIVERY_ID_BYTES = 8;
const DIRECTOR_WAIT_WINDOW_MS = NUMBERS_WINDOW_DAYS * 24 * 60 * 60 * 1_000;
const DIRECTOR_WAIT_DETAIL = "Questions a sender marked as needing an answer. An answer is the director's next message to the same asker, "
  + `which may be about something else. Answers typed outside ${PRODUCT_NAME}, slash commands and director inbox posts are not seen. `
  + `An open question leaves the count after ${DELIVERY_RETENTION_MS / (24 * 60 * 60 * 1_000)} days.`;
/** A delivery between the director and another agent. `askerRef` is that agent's Cairn ID, null when it has none. */
type DirectorPeer = Readonly<{ toDirector: boolean; askerRef: string | null }>;
/** An agent that hears of a reconnect later than this has long since seen its effect. */
const NOTICE_AGE_MS = 60 * 60 * 1_000;
/** How long a chat page waits for a running command to save which entry it made. */
const COMMAND_SENDER_WAIT_MS = 2_000;
/** The agent that ran a start, and the fleet around it, as they were when the start was admitted. */
type StartedBy = Readonly<{ agent: FleetGroupableAgent; name: string; role: AgentRole; roster: readonly FleetGroupableAgent[] }>;
const refKeyOf = (ref: AgentRoleRef): string => fleetParentRefKey(fleetParentRefFromWire(ref));
/** Only a Cairn ID outlives a restart or a clear, and it names no machine, so it outlives a move too. */
const lastingKeyOf = (agent: FleetGroupableAgent): string | null => {
  const ref = stableAgentRef(agent);
  return ref?.kind === "cairn" ? ref.value : null;
};
const directorWaitOf = (peer: DirectorPeer | undefined, expectsReply: boolean | undefined): string | null => {
  if (peer === undefined) return null;
  if (!peer.toDirector) return "from-director";
  if (expectsReply === undefined) return "unsaid";
  return expectsReply ? "asked" : "no-answer";
};

/** Rows in delivery order: what is still open by asker, the waits that ended since `since`, and the messages of that time it cannot judge. */
function pairQuestions(rows: readonly Readonly<Record<string, unknown>>[], since: number): Readonly<{ open: ReadonlyMap<string, number[]>; waits: number[]; notJudged: number }> {
  const open = new Map<string, number[]>();
  const waits: number[] = [];
  let notJudged = 0;
  for (const row of rows) {
    const asker = typeof row.asker_ref === "string" ? row.asker_ref : undefined;
    const at = Number(row.recorded_at);
    if (row.director_wait === "asked" && asker !== undefined) {
      open.set(asker, [...open.get(asker) ?? [], at]);
    } else if (row.director_wait === "asked" || row.director_wait === "unsaid") {
      if (at >= since) notJudged += 1;
    } else if (row.director_wait === "from-director" && asker !== undefined) {
      if (at >= since) waits.push(...(open.get(asker) ?? []).map(askedAt => Math.max(0, at - askedAt)));
      open.delete(asker);
    }
  }
  return { open, waits, notJudged };
}

export function toGroupable({ nodeId, message }: AttributedAgentStateMessage): FleetGroupableAgent {
  return {
    nodeId, agentId: message.agentId, name: message.name, agentKind: message.agentKind,
    sessionId: message.sessionId, cairnAgentId: message.cairnAgentId, cairnAgentIdStatus: message.cairnAgentIdStatus,
    ...(message.role === undefined ? {} : { role: message.role }),
    ...(message.parentRef === undefined ? {} : { parentRef: fleetParentRefFromWire(message.parentRef) }),
  };
}

export function resolveSenderOnNode(roster: readonly AttributedAgentStateMessage[], nodeId: string, ref: PromptSenderRef) {
  const entries = roster.filter(entry => entry.nodeId === nodeId);
  if (ref.kind === "pane") {
    const matches = entries.filter(entry => entry.message.paneId === ref.value);
    return matches.length === 1 && matches[0] !== undefined ? { entry: matches[0], groupable: toGroupable(matches[0]) } : undefined;
  }
  const pairs = entries.map(entry => ({ entry, groupable: toGroupable(entry) }));
  const matched = resolveFleetParentRef(pairs.map(item => item.groupable), { kind: ref.kind, node: nodeId, id: ref.value });
  return matched === undefined ? undefined : pairs.find(item => item.groupable === matched);
}

export function displayNameOf({ agentName, name, paneId }: AttributedAgentStateMessage["message"]): string {
  return realAgentName(agentName === undefined ? { name, paneId } : { agentName, name, paneId }) ?? name;
}

const SETTLE_COMPACT_PRESSES = "UPDATE agent_commands SET press_open = 0, "
  + "outcome = CASE press_step WHEN 'compacting' THEN 'not-confirmed' ELSE 'refused' END, "
  + "reason = CASE press_step WHEN 'compacting' THEN 'compaction-unconfirmed' ELSE 'host-restarted' END WHERE press_open = 1";

type CompactPressRecord = Readonly<{
  pressId: string; nodeId: string; sessionId: string; occurrenceId: string; caller: AgentCommandRecord["caller"];
}>;

export function openSenderIdentityDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA journal_mode = WAL;"
      + "CREATE TABLE IF NOT EXISTS agent_roles (ref_key TEXT PRIMARY KEY, ref_json TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('director', 'orchestrator', 'lane')), updated_at TEXT NOT NULL);"
      + "CREATE TABLE IF NOT EXISTS start_roles (node_id TEXT NOT NULL, cairn_agent_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('lane', 'orchestrator')), PRIMARY KEY (node_id, cairn_agent_id));"
      + "CREATE TABLE IF NOT EXISTS director_starts (node_id TEXT NOT NULL, cairn_agent_id TEXT NOT NULL, director_json TEXT NOT NULL, started_at TEXT NOT NULL, PRIMARY KEY (node_id, cairn_agent_id));"
      + "CREATE TABLE IF NOT EXISTS prompt_deliveries (delivery_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_id TEXT NOT NULL, sender_json TEXT NOT NULL, recorded_at INTEGER NOT NULL);"
      + "CREATE INDEX IF NOT EXISTS prompt_deliveries_recorded_at ON prompt_deliveries (recorded_at);"
      + `CREATE INDEX IF NOT EXISTS prompt_deliveries_expiring ON prompt_deliveries (recorded_at) WHERE ${CAN_EXPIRE};`
      + "CREATE TABLE IF NOT EXISTS agent_commands (request_id TEXT PRIMARY KEY, sender_json TEXT NOT NULL, command TEXT NOT NULL, node_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, entry_id TEXT, recorded_at INTEGER NOT NULL);"
      + "CREATE TABLE IF NOT EXISTS agent_command_notices (request_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_id TEXT NOT NULL, delivery_id TEXT);"
      + "CREATE TABLE IF NOT EXISTS sent_images (delivery_id TEXT NOT NULL, number INTEGER NOT NULL, type TEXT NOT NULL, size_bytes INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('kept', 'gone', 'not-kept')), PRIMARY KEY (delivery_id, number));",
    );
    // A store from an earlier release holds rows, so the columns are added to it.
    const columns = new Set(db.prepare("PRAGMA table_info(prompt_deliveries)").all().map(column => column.name));
    for (const column of ["asker_ref", "director_wait", "operator_text", "text_source", "text_missing"]) {
      if (!columns.has(column)) db.exec(`ALTER TABLE prompt_deliveries ADD COLUMN ${column} TEXT`);
    }
    if (!db.prepare("PRAGMA table_info(agent_roles)").all().some(column => column.name === "set_by")) {
      db.exec("ALTER TABLE agent_roles ADD COLUMN set_by TEXT");
    }
    const commandColumns = new Set(db.prepare("PRAGMA table_info(agent_commands)").all().map(column => column.name));
    for (const column of ["session_id TEXT", "press_step TEXT", "press_open INTEGER"]) {
      if (!commandColumns.has(column.split(" ")[0])) db.exec(`ALTER TABLE agent_commands ADD COLUMN ${column}`);
    }
    // One open Compact press for a conversation, whichever process or page asks.
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS agent_commands_open_press ON agent_commands (node_id, session_id) WHERE press_open = 1");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const isFromWebPage = (sender: PromptSender): boolean => sender.kind === "operator" && sender.via === "web";

export { holdsKey };

/** The three text columns of a new row. A web page row that arrives without words was not confirmed as the operator's. */
function textColumns({ sender, operatorText }: DeliveryRecord): [text: string | null, source: "sent" | null, missing: string | null] {
  if (!isFromWebPage(sender)) return [null, null, null];
  if (operatorText === undefined) return [null, null, "unconfirmed-sender"];
  if (holdsKey(operatorText)) return [null, null, "key"];
  return [operatorText, "sent", null];
}

function inTransaction(db: DatabaseSync, write: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    write();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** One item per verified send when their senders differ, else one item without its verified lines. */
function attributedPieces(item: YouItem, verified: readonly VerifiedHeader[]): YouItem[] {
  const split = new Set(verified.map(entry => entry.senderJson)).size > 1;
  const pieces = (split ? verified : verified.slice(0, 1)).map<YouItem>(({ header, senderJson, images: ownImages }, index) => {
    const nextStart = split ? verified[index + 1]?.header.start : undefined;
    let body = item.text.slice(header.end, nextStart);
    if (nextStart !== undefined) body = body.replace(/\r?\n$/u, "");
    else if (!split) {
      // Removed from the end so earlier offsets stay true.
      for (const later of verified.slice(1).toReversed()) {
        body = body.slice(0, later.header.start - header.end) + later.header.imagePrefix + body.slice(later.header.end - header.end);
      }
    }
    const { imagePrefix } = header;
    const text = body.length > 0 || (!split && imagePrefix.endsWith("\n")) ? `${imagePrefix}${body}` : imagePrefix.trimEnd();
    const itemId = index === 0 ? item.itemId : `${item.itemId}#${header.deliveryId}`;
    const images = split ? ownImages : verified.flatMap(entry => entry.images);
    return { ...item, itemId, text, clip: { clipped: false }, sender: JSON.parse(senderJson) as PromptSender,
      ...(images.length === 0 ? {} : { images: [...images] }) };
  });
  const last = pieces.at(-1);
  const { clipped, shownBytes, totalBytes } = item.clip;
  if (last === undefined) return pieces;
  const shown = Buffer.byteLength(last.text, "utf8");
  last.clip = clipped && shownBytes !== undefined && totalBytes !== undefined
    ? { clipped, shownBytes: shown, totalBytes: Math.max(1, shown + totalBytes - shownBytes) }
    : item.clip;
  return pieces;
}

/** Each piece names the sends whose markers appear in it; the last one also takes those past the shown text. */
function namingSends(pieces: readonly YouItem[], verified: readonly VerifiedHeader[], sends: readonly SentId[]): YouItem[] {
  return pieces.map((piece, index) => {
    const start = index === 0 ? 0 : verified[index]?.header.start ?? 0;
    const end = index === pieces.length - 1 ? Infinity : verified[index + 1]?.header.start ?? Infinity;
    const own = sends.filter(({ offset }) => offset >= start && offset < end);
    return own.length === 0 ? piece : { ...piece, sends: own.map(({ id }) => id) };
  });
}

/** The director that wrote a role or started an agent. */
export type RoleSetter = Readonly<{ name: string | null; ref: AgentRoleRef }>;

/** A director's mark counts only with the write it was made with; every other row is the operator's. */
function directorMark(setBy: unknown, updatedAt: unknown): RoleSetter | undefined {
  if (typeof setBy !== "string") return undefined;
  const { name, ref, at } = JSON.parse(setBy) as RoleSetter & { at: string };
  return at === updatedAt ? { name, ref } : undefined;
}

export type AgentCommandOutcome = Readonly<{ outcome: "done" | "refused" | "not-confirmed"; reason?: string }>;
/** `caller` is the machine and pane the host resolved, never a name from the message text. */
export type AgentCommandRecord = Readonly<{
  requestId: string; caller: Readonly<{ nodeId: string; paneId: string; sender: PromptSender }>;
  command: string; nodeId: string; occurrenceId: string;
}>;

/** Sidecar SQLite store for operator-set `agent_roles` and delivery-time `prompt_deliveries`. */
export class SenderIdentityStore {
  /** Length of an ID made here, as a sender line shows it. */
  public readonly deliveryIdLength = DELIVERY_ID_BYTES * 2;
  readonly #path: string;
  readonly #readDesignatedDirector: (() => DirectorDesignation | null) | undefined;
  readonly #successors: SenderIdentityStoreOptions["successors"];
  readonly #nowMs: () => number;
  readonly #mintId: () => string;
  readonly #onDiagnostic: ((message: string, error?: unknown) => void) | undefined;
  readonly #clock: Pick<RetryClock, "wait">;
  /** The commands running now, by the session they type into. */
  readonly #running = new Map<string, Set<Promise<void>>>();
  /** Kept from resolving a sender, which sees the roster, until its delivery is recorded. */
  readonly #directorPeers = new WeakMap<PromptSender, DirectorPeer>();
  #db: DatabaseSync | undefined;
  #closed = false;
  #loggedFailure = false;

  public constructor(options: SenderIdentityStoreOptions) {
    this.#path = options.path;
    this.#readDesignatedDirector = options.readDesignatedDirector;
    this.#successors = options.successors;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#mintId = options.mintDeliveryId ?? (() => randomBytes(DELIVERY_ID_BYTES).toString("hex"));
    this.#onDiagnostic = options.onDiagnostic;
    this.#clock = options.clock ?? systemRetryClock;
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
    this.#db ??= openSenderIdentityDatabase(this.#path);
    return this.#db;
  }

  public listRoles(): AgentRoleEntry[] {
    return this.#store()
      .prepare("SELECT ref_json, role, updated_at, set_by FROM agent_roles ORDER BY updated_at ASC, ref_key ASC")
      .all()
      .flatMap(row => {
        if (!isAgentRole(row.role) || typeof row.ref_json !== "string" || typeof row.updated_at !== "string") return [];
        const setByDirector = directorMark(row.set_by, row.updated_at);
        return [{ ref: JSON.parse(row.ref_json) as AgentRoleRef, role: row.role, updatedAt: row.updated_at,
          ...(setByDirector === undefined ? {} : { setByDirector }) }];
      });
  }

  public roleForRef(ref: AgentRoleRef, { explicitOnly = false } = {}): AgentRole | undefined {
    return explicitOnly ? this.#explicitRole([ref]) : this.roleForRefs([ref]);
  }

  public recordStartRole(nodeId: string, cairnAgentId: string, role: StartRole): void {
    this.#store().prepare("INSERT INTO start_roles (node_id, cairn_agent_id, role) VALUES (?, ?, ?)").run(nodeId, cairnAgentId, role);
  }

  public roleForRefs(refs: readonly AgentRoleRef[], designation?: DirectorDesignation | null): AgentRole | undefined {
    if (refs.length === 0) return undefined;
    if (this.isDesignatedDirector(refs, designation)) return "director";
    const stored = this.#explicitRole(refs);
    if (stored !== undefined) return stored;
    for (const ref of refs) {
      if (ref.kind !== "cairn") continue;
      const row = this.#store().prepare("SELECT role FROM start_roles WHERE node_id = ? AND cairn_agent_id = ?").get(ref.node, ref.value);
      if (row === undefined) continue;
      if (row.role === "lane" || row.role === "orchestrator") return row.role;
      throw new Error("The stored start role is invalid");
    }
    return undefined;
  }

  #explicitRole(refs: readonly AgentRoleRef[]): AgentRole | undefined {
    const lookup = this.#store().prepare("SELECT role, set_by FROM agent_roles WHERE ref_key = ?");
    let directorChoice: AgentRole | undefined;
    for (const ref of refs) {
      const row = lookup.get(refKeyOf(ref));
      if (row === undefined) continue;
      if (!isAgentRole(row.role)) throw new Error("The stored agent role is invalid");
      if (row.set_by === null) return row.role;
      directorChoice ??= row.role;
    }
    return directorChoice;
  }

  /** Every role on a machine that is stored under a Cairn ID, the board's director included. */
  public cairnRoles(nodeId: string, kind: string, sessionId: string): Readonly<Record<string, AgentRole>> {
    const designated = this.#readDesignatedDirector?.();
    const conversation = refKeyOf({ kind: "session", node: nodeId, value: JSON.stringify([kind, sessionId]) });
    if (designated != null && refKeyOf(designated.ref) === conversation) return {};
    const stored = this.listRoles();
    // The operator's choice for this conversation outranks a director's role under a Cairn ID.
    const operatorChose = stored.some(row => !("setByDirector" in row) && refKeyOf(row.ref) === conversation);
    const roles = stored.filter(row => row.ref.kind === "cairn" && row.ref.node === nodeId
      && !(operatorChose && "setByDirector" in row)).map(({ ref, role }) => [ref.value, role] as const);
    if (designated?.ref.kind === "cairn" && designated.ref.node === nodeId) roles.push([designated.ref.value, "director"]);
    return Object.fromEntries(roles);
  }

  public effectiveRoleForAgent(agent: FleetResolvableAgent): AgentRole {
    return this.#roleOfEither(agent);
  }

  public effectiveStoredRole(refs: readonly AgentRoleRef[]): AgentRole | undefined {
    return this.isDesignatedDirector(refs) ? "director" : this.#explicitRole(refs);
  }

  public storedRoleForStop(refs: readonly AgentRoleRef[]): AgentRole | undefined {
    const lookup = this.#store().prepare("SELECT role FROM agent_roles WHERE ref_key = ?");
    for (const ref of refs) {
      const row = lookup.get(refKeyOf(ref));
      if (row === undefined) continue;
      if (!isAgentRole(row.role)) throw new Error("The stored agent role is invalid");
      return row.role;
    }
    return undefined;
  }

  public isDesignatedDirector(refs: readonly AgentRoleRef[], designated = this.#readDesignatedDirector?.()): boolean {
    if (designated === null || designated === undefined) return false;
    const designatedKey = refKeyOf(designated.ref);
    return refs.some(ref => refKeyOf(ref) === designatedKey);
  }

  /** The operator's write. A director's role under the agent's other ref goes with it. */
  public setRole(ref: AgentRoleRef, role: AgentRole, otherRef?: AgentRoleRef): AgentRoleEntry {
    return this.setRoleWithPrevious(ref, role, otherRef).entry;
  }

  /** Saves the operator's role and reads the previous and resulting fleet roles in the same transaction. */
  public setRoleWithPrevious(ref: AgentRoleRef, role: AgentRole, otherRef?: AgentRoleRef): Readonly<{
    entry: AgentRoleEntry;
    refs: readonly [AgentRoleRef, ...AgentRoleRef[]];
    previousRole: AgentRole | undefined;
    effectiveRole: AgentRole | undefined;
    wasDesignatedDirector: boolean;
  }> {
    const updatedAt = new Date(this.#nowMs()).toISOString();
    const refs = fleetOrderRefs(ref, otherRef);
    const db = this.#store();
    let previousRole: AgentRole | undefined;
    let effectiveRole: AgentRole | undefined;
    let wasDesignatedDirector = false;
    inTransaction(db, () => {
      previousRole = this.effectiveStoredRole(refs);
      wasDesignatedDirector = this.isDesignatedDirector(refs);
      this.#upsertRole(ref, role, updatedAt, null);
      if (otherRef !== undefined) this.#dropDirectorRole(otherRef);
      effectiveRole = this.effectiveStoredRole(refs);
    });
    return { entry: { ref, role, updatedAt }, refs, previousRole, effectiveRole, wasDesignatedDirector };
  }

  public clearRole(ref: AgentRoleRef, otherRef?: AgentRoleRef): boolean {
    const db = this.#store();
    let cleared = false;
    inTransaction(db, () => {
      cleared = Number(db.prepare("DELETE FROM agent_roles WHERE ref_key = ?").run(refKeyOf(ref)).changes) > 0;
      if (otherRef !== undefined) this.#dropDirectorRole(otherRef);
    });
    return cleared;
  }

  #upsertRole(ref: AgentRoleRef, role: AgentRole, updatedAt: string, setBy: string | null): void {
    this.#store().prepare(
      "INSERT INTO agent_roles (ref_key, ref_json, role, updated_at, set_by) VALUES (?, ?, ?, ?, ?) "
      + "ON CONFLICT(ref_key) DO UPDATE SET ref_json = excluded.ref_json, role = excluded.role, updated_at = excluded.updated_at, set_by = excluded.set_by",
    ).run(refKeyOf(ref), JSON.stringify(ref), role, updatedAt, setBy);
  }

  /** Who wrote the row under a ref: the director, the operator, or nobody. */
  #roleWriter(ref: AgentRoleRef): "director" | "operator" | undefined {
    const row = this.#store().prepare("SELECT updated_at, set_by FROM agent_roles WHERE ref_key = ?").get(refKeyOf(ref));
    if (row === undefined) return undefined;
    return directorMark(row.set_by, row.updated_at) === undefined ? "operator" : "director";
  }

  #dropDirectorRole(ref: AgentRoleRef): void {
    if (this.#roleWriter(ref) === "director") this.#store().prepare("DELETE FROM agent_roles WHERE ref_key = ?").run(refKeyOf(ref));
  }

  /**
   * Gives an agent the role Orchestrator for the director. `refs` are every ref of the agent, the current one first.
   * False, and nothing written, when the operator set a role under any of them.
   */
  public setDirectorRole(refs: readonly [AgentRoleRef, ...AgentRoleRef[]], director: RoleSetter): boolean {
    return this.setDirectorRoleWithPrevious(refs, director).written;
  }

  /** Like `setDirectorRole`, also returning the fleet role read inside the same transaction before writing. */
  public setDirectorRoleWithPrevious(refs: readonly [AgentRoleRef, ...AgentRoleRef[]], director: RoleSetter): Readonly<{
    written: boolean;
    previousRole: AgentRole | undefined;
  }> {
    const db = this.#store();
    let written = false;
    let previousRole: AgentRole | undefined;
    inTransaction(db, () => {
      if (refs.some(ref => this.#roleWriter(ref) === "operator")) return;
      previousRole = this.effectiveStoredRole(refs);
      const updatedAt = new Date(this.#nowMs()).toISOString();
      for (const ref of refs.slice(1)) this.#dropDirectorRole(ref);
      this.#upsertRole(refs[0], "orchestrator", updatedAt, JSON.stringify({ ...director, at: updatedAt }));
      written = true;
    });
    return { written, previousRole };
  }

  /** Saves Orchestrator only when no role is stored under any of `refs`, reading the old role in the same transaction. */
  public setOrchestratorRoleIfUnset(
    refs: readonly [AgentRoleRef, ...AgentRoleRef[]],
    director?: RoleSetter,
  ): Readonly<{ outcome: "saved"; previousRole: undefined } | { outcome: "existing"; role: AgentRole }> {
    const db = this.#store();
    let result: Readonly<{ outcome: "saved"; previousRole: undefined } | { outcome: "existing"; role: AgentRole }> = {
      outcome: "saved",
      previousRole: undefined,
    };
    inTransaction(db, () => {
      const existing = this.effectiveStoredRole(refs);
      if (existing !== undefined) {
        result = { outcome: "existing", role: existing };
        return;
      }
      const updatedAt = new Date(this.#nowMs()).toISOString();
      const setBy = director === undefined ? null : JSON.stringify({ ...director, at: updatedAt });
      this.#upsertRole(refs[0], "orchestrator", updatedAt, setBy);
    });
    return result;
  }

  /** Removes only the director's rows, and says what it found when there was none. */
  public clearDirectorRole(refs: readonly AgentRoleRef[]): "cleared" | "none" | "operator-set" {
    const db = this.#store();
    let found: "cleared" | "none" | "operator-set" = "none";
    inTransaction(db, () => {
      const writers = refs.map(ref => this.#roleWriter(ref));
      if (writers.includes("director")) found = "cleared";
      else if (writers.includes("operator")) found = "operator-set";
      for (const ref of refs) this.#dropDirectorRole(ref);
    });
    return found;
  }

  /** Records that the director started an agent, under the Cairn ID the start recorded. */
  public recordDirectorStart(nodeId: string, cairnAgentId: string, director: RoleSetter): void {
    this.#store().prepare("INSERT INTO director_starts (node_id, cairn_agent_id, director_json, started_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT DO NOTHING").run(nodeId, cairnAgentId, JSON.stringify(director), new Date(this.#nowMs()).toISOString());
  }

  public startedByDirector(nodeId: string, cairnAgentId: string, director?: AgentRoleRef): boolean {
    const ref: AgentRoleRef = { kind: "cairn", node: nodeId, value: cairnAgentId };
    if (this.#successors?.successor(ref) !== undefined) return false;
    const sources = [ref, ...this.#successors?.predecessors(ref) ?? []];
    const read = this.#store().prepare("SELECT director_json FROM director_starts WHERE node_id = ? AND cairn_agent_id = ?");
    return sources.some(source => {
      if (source.kind !== "cairn") return false;
      const row = read.get(source.node, source.value);
      if (row === undefined || director === undefined) return row !== undefined;
      const saved = (JSON.parse(String(row.director_json)) as RoleSetter).ref;
      return refKeyOf(this.#successors?.successor(saved)?.ref ?? saved) === refKeyOf(director);
    });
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
      const targets = roster.filter(entry => entry.nodeId === input.targetNodeId
        && (input.targetOccurrenceId !== undefined ? entry.message.occurrenceId === input.targetOccurrenceId : entry.message.sessionId === input.targetSessionId));
      const sender = resolveRelativeAgentSender({
        sender: resolved.groupable,
        senderRole: this.effectiveRoleForAgent(resolved.groupable),
        target: targets.length === 1 && targets[0] !== undefined ? toGroupable(targets[0]) : undefined,
        roster: roster.map(toGroupable),
        roleOf: agent => this.effectiveRoleForAgent(agent),
        primaryDirectorKey: this.primaryDirectorKey(),
        senderDisplayName: displayNameOf(resolved.entry.message),
      });
      // A reconnect changes the occurrence and not the session, so an old occurrence still finds its agent here.
      const [target, another] = targets.length > 0 ? targets
        : roster.filter(entry => entry.nodeId === input.targetNodeId && entry.message.sessionId === input.targetSessionId);
      const peer = target !== undefined && another === undefined ? this.#directorPeer(resolved.groupable, toGroupable(target)) : undefined;
      if (peer !== undefined) this.#directorPeers.set(sender, peer);
      this.#loggedFailure = false;
      return sender;
    } catch (error: unknown) {
      this.#logStoreFailure("resolve prompt sender", error);
      return undefined;
    }
  }

  /** A role can be stored under the session from before the agent had its Cairn ID. */
  #roleOfEither(agent: FleetGroupableAgent): AgentRole {
    const refs = [stableAgentRef(agent), stableAgentRef({ ...agent, cairnAgentIdStatus: undefined })];
    return this.roleForRefs(refs.filter(ref => ref !== undefined)) ?? "lane";
  }

  /** Only the director the board names, never another agent that holds the role. */
  #directorPeer(sender: FleetGroupableAgent, target: FleetGroupableAgent): DirectorPeer | undefined {
    const designated = this.#readDesignatedDirector?.();
    if (designated === null || designated === undefined) return undefined;
    const named = refKeyOf(designated.ref);
    const isNamed = (agent: FleetGroupableAgent) => [stableAgentRef(agent), stableAgentRef({ ...agent, cairnAgentIdStatus: undefined })]
      .some(ref => ref !== undefined && refKeyOf(ref) === named);
    const toDirector = isNamed(target);
    if (toDirector === isNamed(sender)) return undefined;
    return { toDirector, askerRef: lastingKeyOf(toDirector ? sender : target) };
  }

  /** Waits that ended in the last seven days, and every question still open. */
  public directorWait(): DirectorWait {
    try {
      // Opened first, so a store that cannot be read says so whether or not a director is named.
      const store = this.#store();
      if ((this.#readDesignatedDirector?.() ?? null) === null) return { state: "no-director" };
      const now = this.#nowMs();
      const since = now - DIRECTOR_WAIT_WINDOW_MS;
      // The clean-up can keep a question longer than its answer, so both are read only up to the retention time.
      const rows = store.prepare("SELECT asker_ref, director_wait, recorded_at FROM prompt_deliveries WHERE director_wait IS NOT NULL AND recorded_at >= ? ORDER BY rowid")
        .all(now - DELIVERY_RETENTION_MS);
      const { open, waits, notJudged } = pairQuestions(rows, since);
      const openSince = [...open.values()].flat();
      // Null says that no message was marked yet, which zeros alone do not.
      const marked = rows.find(row => row.director_wait === "asked" || row.director_wait === "no-answer");
      return { state: "read", markedSince: marked === undefined ? null : new Date(Number(marked.recorded_at)).toISOString(), answered: waits.length,
        medianMs: waits.length === 0 ? null : medianOf(waits),
        longestMs: waits.length === 0 ? null : waits.reduce((longest, wait) => Math.max(longest, wait)), open: openSince.length,
        oldestOpenMs: openSince.length === 0 ? null : Math.max(0, now - openSince.reduce((oldest, at) => Math.min(oldest, at))),
        notJudged, detail: DIRECTOR_WAIT_DETAIL };
    } catch (error: unknown) {
      this.#logStoreFailure("read how long questions waited", error);
      return { state: "not-read" };
    }
  }

  /** The verified name of the one agent in a pane, or none. */
  public agentNameInPane(nodeId: string, paneId: string | undefined, roster: readonly AttributedAgentStateMessage[]): string | undefined {
    const found = paneId === undefined ? undefined : resolveSenderOnNode(roster, nodeId, { kind: "pane", value: paneId });
    return found === undefined ? undefined : displayNameOf(found.entry.message);
  }

  /** Names the single agent now in a pane, for the brief of a lane it starts, or says why it cannot. */
  public agentInPane(nodeId: string, paneId: string, roster: readonly AttributedAgentStateMessage[]): ((spawned: AgentSpawnedMessage) => PromptSender) | string {
    const found = resolveSenderOnNode(roster, nodeId, { kind: "pane", value: paneId });
    if (found === undefined) return "the pane does not hold exactly one agent";
    const agent = found.groupable;
    try {
      const role = this.#roleOfEither(agent);
      const startedBy = { agent, name: displayNameOf(found.entry.message), role, roster: roster.map(toGroupable) };
      return spawned => this.#briefSender(startedBy, spawned);
    } catch (error: unknown) {
      return `the role store failed: ${error instanceof Error ? error.message : "store error"}`;
    }
  }

  /** The sender of a started lane's brief; its relation is kept only when the start says who the lane's parent is. */
  #briefSender({ agent, name, role, roster }: StartedBy, spawned: AgentSpawnedMessage): PromptSender {
    const parentRef = spawned.parentRef === undefined ? undefined : fleetParentRefFromWire(spawned.parentRef);
    const parentKnown = parentRef === undefined ? spawned.groupingStatus !== "ungrouped"
      : spawned.groupingStatus === "grouped" && resolveFleetParentRef(roster, parentRef) !== undefined;
    const alone = { kind: role, name, machine: agent.nodeId };
    if (!parentKnown) return alone;
    try {
      return resolveRelativeAgentSender({
        sender: agent, senderRole: role, senderDisplayName: name, roster,
        target: { nodeId: spawned.nodeId, agentId: spawned.agentId, name: spawned.name, ...(parentRef === undefined ? {} : { parentRef }) },
        roleOf: candidate => this.effectiveRoleForAgent(candidate), primaryDirectorKey: this.primaryDirectorKey(),
      });
    } catch (error: unknown) {
      this.#logStoreFailure("read the relation of a brief's sender", error);
      return alone;
    }
  }

  /** Moves what was typed into a start to the start's first session; nothing is left to move a second time. */
  public bindStart(nodeId: string, occurrenceId: string, sessionId: string): void {
    if (this.#closed) return;
    try {
      this.#store().prepare("UPDATE prompt_deliveries SET session_id = ? WHERE node_id = ? AND session_id = ?")
        .run(sessionId, nodeId, occurrenceLeaseKey(nodeId, occurrenceId).sessionId);
    } catch (error: unknown) {
      this.#logStoreFailure("bind a brief to its session", error);
    }
  }

  /**
   * The answer a send ID already has, matched only on what a repeating caller names: its own request, command,
   * machine and pane, not the sender's name. Another occurrence of the target never reads as done or refused.
   */
  public readAgentCommand({ requestId, command, nodeId, occurrenceId, caller }: AgentCommandRecord):
  AgentCommandOutcome | "taken" | undefined {
    const row = this.#store().prepare("SELECT sender_json, command, node_id, occurrence_id, outcome, reason FROM agent_commands WHERE request_id = ?").get(requestId);
    if (row === undefined) return undefined;
    const first = JSON.parse(String(row.sender_json)) as AgentCommandRecord["caller"];
    if (first.nodeId !== caller.nodeId || row.command !== command || row.node_id !== nodeId) return "taken";
    if (first.paneId !== caller.paneId) return { outcome: "not-confirmed", reason: "this send ID was sent from another pane" };
    if (occurrenceId !== AGENT_COMMAND_NOT_LISTED && row.occurrence_id !== occurrenceId) {
      return { outcome: "not-confirmed", reason: "this send ID was sent to another agent, or before this one restarted" };
    }
    const outcome = row.outcome as AgentCommandOutcome["outcome"];
    if (typeof row.reason === "string") return { outcome, reason: row.reason };
    return outcome === "not-confirmed" ? { outcome, reason: "no answer was recorded for this send" } : { outcome };
  }

  /**
   * Saves a command before anything is typed, as not confirmed. An ID already saved answers as
   * `readAgentCommand` does. Throws when it cannot write.
   */
  public beginAgentCommand(record: AgentCommandRecord): "new" | "taken" | AgentCommandOutcome {
    const db = this.#store();
    const recordedAt = this.#nowMs();
    db.prepare("DELETE FROM agent_commands WHERE recorded_at < ?").run(recordedAt - DELIVERY_RETENTION_MS);
    db.exec("DELETE FROM agent_command_notices WHERE request_id NOT IN (SELECT request_id FROM agent_commands)");
    const { requestId, caller, command, nodeId, occurrenceId } = record;
    const inserted = db.prepare("INSERT INTO agent_commands (request_id, sender_json, command, node_id, occurrence_id, outcome, recorded_at) "
      + "VALUES (?, ?, ?, ?, ?, 'not-confirmed', ?) ON CONFLICT (request_id) DO NOTHING")
      .run(requestId, JSON.stringify(caller), command, nodeId, occurrenceId, recordedAt);
    return Number(inserted.changes) > 0 ? "new" : this.readAgentCommand(record) ?? "taken";
  }

  /** A command that may have run is also noted for the next sender line into `told`. */
  public finishAgentCommand(requestId: string, { outcome, reason }: AgentCommandOutcome, entryId?: string,
    told?: Readonly<{ nodeId: string; sessionId: string }>): void {
    const db = this.#store();
    inTransaction(db, () => {
      db.prepare("UPDATE agent_commands SET outcome = ?, reason = ?, entry_id = ? WHERE request_id = ?")
        .run(outcome, reason ?? null, entryId ?? null, requestId);
      if (told === undefined || outcome === "refused") return;
      db.prepare("INSERT INTO agent_command_notices (request_id, node_id, session_id) VALUES (?, ?, ?) ON CONFLICT (request_id) DO NOTHING")
        .run(requestId, told.nodeId, told.sessionId);
    });
  }

  /** Replaces an interrupted press. The runner checks whether it still owns an open press. */
  public beginCompactPress({ pressId, nodeId, sessionId, occurrenceId, caller }: CompactPressRecord): boolean {
    const db = this.#store();
    let inserted = 0;
    inTransaction(db, () => {
      db.prepare(SETTLE_COMPACT_PRESSES + " AND node_id = ? AND session_id = ?").run(nodeId, sessionId);
      inserted = Number(db.prepare("INSERT INTO agent_commands (request_id, sender_json, command, node_id, occurrence_id, outcome, "
        + "recorded_at, session_id, press_step, press_open) VALUES (?, ?, 'compact', ?, ?, 'not-confirmed', ?, ?, 'handoff', 1) ON CONFLICT DO NOTHING")
        .run(`compact:${pressId}`, JSON.stringify(caller), nodeId, occurrenceId, this.#nowMs(), sessionId).changes);
    });
    return inserted > 0;
  }

  /** Saved before /compact is typed, so a restart never reads a sent one as nothing compacted. */
  public markCompactSending(pressId: string): void {
    this.#store().prepare("UPDATE agent_commands SET press_step = 'compacting' WHERE request_id = ?").run(`compact:${pressId}`);
  }

  public endCompactPress(pressId: string, outcome: AgentCommandOutcome["outcome"] | "sent", reason: string): void {
    this.#store().prepare("UPDATE agent_commands SET outcome = ?, reason = ?, press_open = 0 WHERE request_id = ?")
      .run(outcome, reason, `compact:${pressId}`);
  }

  /** Ends every press a stopped host left open and answers which conversations had one. */
  public settleCompactPresses(): readonly Readonly<{ nodeId: string; sessionId: string; sent: boolean }>[] {
    const db = this.#store();
    const open = db.prepare("SELECT node_id, session_id, press_step FROM agent_commands WHERE press_open = 1").all()
      .map(row => ({ nodeId: String(row.node_id), sessionId: String(row.session_id), sent: row.press_step === "compacting" }));
    db.exec(SETTLE_COMPACT_PRESSES);
    return open;
  }

  /** Marks a command as running in a session until the returned function is called. */
  public trackAgentCommand(nodeId: string, sessionId: string): () => void {
    const key = `${nodeId}\u0000${sessionId}`;
    const running = this.#running.get(key) ?? new Set<Promise<void>>();
    this.#running.set(key, running);
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    running.add(settled);
    return () => {
      running.delete(settled);
      if (running.size === 0) this.#running.delete(key);
      settle();
    };
  }

  /** undefined unless the page holds a reconnect that a command still running here may turn out to have made. */
  public awaitCommandSenders(nodeId: string, sessionId: string, items: readonly UncheckedTranscriptItem[]): Promise<void> | undefined {
    const running = this.#running.get(`${nodeId}\u0000${sessionId}`);
    if (running === undefined) return undefined;
    const named = this.#commandSenders(nodeId);
    if (!items.some(item => item.kind === "divider" && item.reason === "tools-reconnected" && !named.has(item.itemId))) return undefined;
    const timer = new AbortController();
    return Promise.race([Promise.all(running), this.#clock.wait(COMMAND_SENDER_WAIT_MS, timer.signal)])
      .then(() => undefined).finally(() => { timer.abort(); });
  }

  /** Who sent each recorded command on a machine, by the item its entry is shown as. */
  #commandSenders(nodeId: string): Map<string, PromptSender> {
    try {
      return new Map(this.#store().prepare("SELECT sender_json, entry_id FROM agent_commands WHERE node_id = ? AND entry_id IS NOT NULL").all(nodeId)
        .map(row => [toolsReconnectedItemId(String(row.entry_id)), (JSON.parse(String(row.sender_json)) as AgentCommandRecord["caller"]).sender]));
    } catch (error: unknown) {
      this.#logStoreFailure("read who sent a command", error);
      return new Map();
    }
  }

  public toolsNotice(deliveryId: string): ToolsReconnectNotice | undefined {
    try {
      const row = this.#store().prepare("SELECT sender_json, outcome FROM agent_command_notices JOIN agent_commands USING (request_id) "
        + "WHERE delivery_id = ? AND recorded_at >= ? ORDER BY agent_commands.rowid DESC LIMIT 1").get(deliveryId, this.#nowMs() - NOTICE_AGE_MS);
      if (row === undefined) return undefined;
      const { sender } = JSON.parse(String(row.sender_json)) as AgentCommandRecord["caller"];
      return { by: sender.name ?? sender.kind, confirmed: row.outcome === "done" };
    } catch (error: unknown) {
      this.#logStoreFailure("read a command notice", error);
      return undefined;
    }
  }

  /** Claims the ID before anything is saved or typed under it; one already taken stays with its first delivery. */
  public recordDelivery(record: DeliveryRecord): DeliveryClaim {
    if (this.#closed) return "failed";
    try {
      const db = this.#store();
      const recordedAt = this.#nowMs();
      let claimed = false;
      const peer = this.#directorPeers.get(record.sender);
      inTransaction(db, () => {
        claimed = Number(db.prepare("INSERT INTO prompt_deliveries (delivery_id, node_id, session_id, sender_json, recorded_at, asker_ref, director_wait, operator_text, text_source, text_missing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (delivery_id) DO NOTHING")
          .run(record.deliveryId, record.nodeId, record.sessionId, JSON.stringify(record.sender), recordedAt,
            peer?.askerRef ?? null, directorWaitOf(peer, record.expectsReply), ...textColumns(record)).changes) > 0;
        // Claimed with the delivery, so it is told once: a crash before typing loses it and never repeats it.
        if (claimed) {
          db.prepare("UPDATE agent_command_notices SET delivery_id = ? WHERE delivery_id IS NULL AND node_id = ? AND session_id = ?")
            .run(record.deliveryId, record.nodeId, record.sessionId);
        }
        // The operator's rows stay for good. Others stay too up to the last image in their session: an agent can
        // merge both prompts into one turn, which is named from its first line on.
        db.prepare("WITH newest AS MATERIALIZED (SELECT node_id, session_id, MAX(prompt_deliveries.rowid) AS last FROM sent_images JOIN prompt_deliveries USING (delivery_id) WHERE state <> 'not-kept' GROUP BY node_id, session_id) "
          + `DELETE FROM prompt_deliveries WHERE recorded_at < ? AND ${CAN_EXPIRE} `
          + "AND rowid > COALESCE((SELECT last FROM newest WHERE newest.node_id = prompt_deliveries.node_id AND newest.session_id = prompt_deliveries.session_id), 0)")
          .run(recordedAt - DELIVERY_RETENTION_MS);
      });
      this.#loggedFailure = false;
      return claimed ? "recorded" : "taken";
    } catch (error: unknown) {
      this.#logStoreFailure("record prompt delivery", error);
      return "failed";
    }
  }

  /** Undefined means no row has that ID. A store that cannot be read throws. */
  public keptWords(deliveryId: string): KeptWords | undefined {
    if (this.#closed) throw new Error("Sender identity store is closed");
    const row = this.#store().prepare("SELECT sender_json, recorded_at, operator_text, text_source, text_missing FROM prompt_deliveries WHERE delivery_id = ?")
      .get(deliveryId);
    if (row === undefined) return undefined;
    const sender = JSON.parse(String(row.sender_json)) as PromptSender;
    const kept = { sender, recordedAt: Number(row.recorded_at) };
    if (typeof row.operator_text === "string") return { ...kept, text: row.operator_text, source: row.text_source as "sent" | "filled" };
    // An answer's words are stored with its question, not here.
    if (sender.kind === "operator" && sender.via === "ask") return { ...kept, missing: "answer" };
    if (!isFromWebPage(sender)) return { ...kept, missing: "not-operator-message" };
    return { ...kept, missing: (row.text_missing ?? "before-version") as "key" | "unconfirmed-sender" | "before-version" };
  }

  public recordImages(deliveryId: string, images: readonly SentImageRow[]): boolean {
    if (this.#closed) return false;
    try {
      const db = this.#store();
      inTransaction(db, () => {
        const addImage = db.prepare("INSERT INTO sent_images (delivery_id, number, type, size_bytes, state) VALUES (?, ?, ?, ?, ?)");
        for (const image of images) addImage.run(deliveryId, image.number, image.type, image.sizeBytes, image.state);
      });
      return true;
    } catch (error: unknown) {
      this.#logStoreFailure("record sent images", error);
      return false;
    }
  }

  public deleteDelivery(deliveryId: string): void {
    if (this.#closed) return;
    try {
      const db = this.#store();
      inTransaction(db, () => {
        db.prepare("DELETE FROM sent_images WHERE delivery_id = ?").run(deliveryId);
        db.prepare("DELETE FROM prompt_deliveries WHERE delivery_id = ?").run(deliveryId);
        db.prepare("UPDATE agent_command_notices SET delivery_id = NULL WHERE delivery_id = ?").run(deliveryId);
      });
    } catch (error: unknown) {
      this.#logStoreFailure("delete prompt delivery", error);
    }
  }

  /** Deliveries with kept images, the oldest first. */
  public keptDeliveries(): KeptDelivery[] {
    return this.#store().prepare("SELECT delivery_id, SUM(size_bytes) AS size_bytes FROM sent_images JOIN prompt_deliveries USING (delivery_id) "
      + "WHERE state = 'kept' GROUP BY delivery_id ORDER BY MIN(prompt_deliveries.rowid)").all()
      .map(row => ({ deliveryId: String(row.delivery_id), sizeBytes: Number(row.size_bytes) }));
  }

  public markImagesGone(deliveryId: string): void {
    this.#store().prepare("UPDATE sent_images SET state = 'gone' WHERE delivery_id = ? AND state = 'kept'").run(deliveryId);
  }

  #imagesOf(deliveryId: string): SentImage[] {
    return this.#store().prepare("SELECT number, type, size_bytes, state FROM sent_images WHERE delivery_id = ? ORDER BY number").all(deliveryId)
      .map(row => ({ id: sentImageId(deliveryId, Number(row.number)), type: row.type as SentImage["type"], sizeBytes: Number(row.size_bytes), state: row.state as SentImage["state"] }));
  }

  /** `operator` is true only for a live operator; any other reader's page never names sent images or sends. */
  public annotateTranscriptItems(
    nodeId: string, sessionId: string, items: readonly UncheckedTranscriptItem[], direction: TranscriptPageDirection, operator = false,
  ): TranscriptPageItem[] {
    if (this.#closed) return [...items];
    try {
      // rowid is insertion order, which clocks cannot reorder; strictly later also refuses a repeated ID.
      const lookup = this.#store().prepare("SELECT sender_json, rowid AS inserted FROM prompt_deliveries WHERE delivery_id = ? AND node_id = ? AND session_id = ?");
      const commandSenders = items.some(item => item.kind === "divider" && item.reason === "tools-reconnected")
        ? this.#commandSenders(nodeId) : undefined;
      const annotated = items.flatMap<TranscriptPageItem>((item) => {
        if (item.kind === "divider") {
          const sender = commandSenders?.get(item.itemId);
          return [sender === undefined ? item : { ...item, sender }];
        }
        if (item.kind !== "you") return [item];
        const sends = (operator ? item.sentIds ?? [] : []).filter(({ id }) => {
          const senderJson = lookup.get(id, nodeId, sessionId)?.sender_json;
          const sender = typeof senderJson === "string" ? JSON.parse(senderJson) as PromptSender : undefined;
          return sender?.kind === "operator" && sender.via === "web";
        });
        const parsed = parsePromptSenderHeaders(item.text);
        const verified: VerifiedHeader[] = [];
        let lastInserted = 0;
        for (const header of parsed === undefined ? [] : [parsed.leading, ...parsed.later]) {
          // A line cut by the clip may have more text after it, so it needs its visible line break.
          const cut = item.clip.clipped && header.end === item.text.length && !item.text.endsWith("\n");
          const row = cut ? undefined : lookup.get(header.deliveryId, nodeId, sessionId);
          if (typeof row?.sender_json === "string" && Number(row.inserted) > lastInserted) {
            verified.push({ header, senderJson: row.sender_json, images: operator ? this.#imagesOf(header.deliveryId) : [] });
            lastInserted = Number(row.inserted);
          }
          if (verified.length === 0) break;
        }
        const pieces = namingSends(verified.length === 0 ? [item] : attributedPieces(item, verified), verified, sends);
        return direction === "before" ? pieces.reverse() : pieces;
      });
      this.#loggedFailure = false;
      return annotated;
    } catch (error: unknown) {
      this.#logStoreFailure("annotate transcript items", error);
      return [...items];
    }
  }
}

/** Reads explicit role and designation for a relaunch under both known refs. */
export function storedRoleLookup(store: SenderIdentityStore, diagnostics: (message: string) => void) {
  return (nodeId: string, kind: string, sessionId: string, identity: IdentityRead): StoredRoleRead => {
    const cairnAgentId = boundCairnAgentId(identity);
    try {
      const sessionRef = { kind: "session", node: nodeId, value: JSON.stringify([kind, sessionId]) } as const;
      if (cairnAgentId === undefined) return { sessionRef: store.effectiveStoredRole([sessionRef]) ?? null };
      const role = store.effectiveStoredRole([{ kind: "cairn", node: nodeId, value: cairnAgentId }, sessionRef]);
      return { cairnRef: role ?? null, sessionRef: null };
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : "store error";
      diagnostics(`Sender identity store failed to read the role for ${kind} session ${sessionId}: ${detail}`);
      return "unreadable";
    }
  };
}

/** A resume knows only its conversation; the machine's connector finds the Cairn ID and picks from these. */
export function resumeRolesLookup(store: SenderIdentityStore, diagnostics: (message: string) => void) {
  return (nodeId: string, kind: string, sessionId: string): Readonly<Record<string, AgentRole>> | undefined => {
    try {
      return store.cairnRoles(nodeId, kind, sessionId);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : "store error";
      diagnostics(`Sender identity store failed to read the roles for a resume on ${nodeId}: ${detail}`);
      return undefined;
    }
  };
}

/** Orders refs as the fleet reads them: Cairn ID first, then session. */
function fleetOrderRefs(ref: AgentRoleRef, otherRef?: AgentRoleRef): readonly [AgentRoleRef, ...AgentRoleRef[]] {
  if (otherRef === undefined) return [ref];
  return otherRef.kind === "cairn" && ref.kind !== "cairn" ? [otherRef, ref] : [ref, otherRef];
}

export type RoleChangeEvent = Readonly<{
  refs: readonly [AgentRoleRef, ...AgentRoleRef[]];
  previousRole: AgentRole | undefined;
  effectiveRole: AgentRole | undefined;
  explicitChoice: boolean;
  wasDesignatedDirector?: boolean | undefined;
  agent?: AttributedAgentStateMessage | undefined;
}>;

export type RoleGuideNotifier = Readonly<{
  onRoleChanged(event: RoleChangeEvent): void;
  onDirectorChanged(change: DirectorChange): void;
  recordBriefGuideDelivered(nodeId: string, occurrenceId: string, role: AgentRole): void;
}>;

const MAX_UNDELIVERED_NOTICES = 1_024;

function addCappedKey(entries: Set<string>, key: string): void {
  entries.delete(key);
  entries.add(key);
  while (entries.size > MAX_UNDELIVERED_NOTICES) {
    const oldest = entries.values().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function setCappedEntry<Value>(entries: Map<string, Value>, key: string, value: Value): void {
  entries.delete(key);
  entries.set(key, value);
  while (entries.size > MAX_UNDELIVERED_NOTICES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function undeliveredKey(ref: AgentRoleRef, role: AgentRole): string {
  return JSON.stringify([refKeyOf(ref), role]);
}

function briefGuideKey(nodeId: string, occurrenceId: string, role: AgentRole): string {
  return JSON.stringify([nodeId, occurrenceId, role]);
}

function resolveRunningAgent(
  roster: readonly AttributedAgentStateMessage[],
  refs: readonly AgentRoleRef[],
): AttributedAgentStateMessage | undefined {
  for (const ref of refs) {
    const resolved = resolveSenderOnNode(roster, ref.node, ref);
    if (resolved !== undefined) return resolved.entry;
  }
  return undefined;
}

function explicitSavedRole(
  identities: Pick<SenderIdentityStore, "roleForRef">,
  refs: readonly AgentRoleRef[],
): AgentRole | undefined {
  for (const ref of refs) {
    const role = identities.roleForRef(ref, { explicitOnly: true });
    if (role !== undefined) return role;
  }
  return undefined;
}

function resolveLiveRefs(
  identities: Pick<SenderIdentityStore, "alternateRef">,
  roster: readonly AttributedAgentStateMessage[],
  refs: readonly [AgentRoleRef, ...AgentRoleRef[]],
): readonly [AgentRoleRef, ...AgentRoleRef[]] {
  const alternate = identities.alternateRef(refs[0], roster);
  if (alternate === undefined || refs.some(ref => refKeyOf(ref) === refKeyOf(alternate))) return refs;
  return fleetOrderRefs(refs[0], alternate);
}

/**
 * Sends one role-guide notice when a saved role or director naming moves to a guided role,
 * avoids queueing a duplicate while one waits, and retries on an explicit pick after failure.
 */
export function createRoleGuideNotifier(options: Readonly<{
  identities: Pick<SenderIdentityStore, "effectiveStoredRole" | "alternateRef" | "roleForRef" | "isDesignatedDirector">;
  roster: () => readonly AttributedAgentStateMessage[];
  reports: Pick<ReportPrompts, "submitNotice">;
  diagnostics: (message: string) => void;
}>): RoleGuideNotifier {
  const undelivered = new Set<string>();
  const pending = new Set<string>();
  const briefGuides = new Set<string>();
  const lastWrittenRole = new Map<string, AgentRole>();
  const markUndelivered = (keys: readonly string[]): void => {
    for (const key of keys) addCappedKey(undelivered, key);
  };
  const clearUndelivered = (keys: readonly string[]): void => {
    for (const key of keys) undelivered.delete(key);
  };
  const recordWrittenRole = (refs: readonly [AgentRoleRef, ...AgentRoleRef[]], role: AgentRole): void => {
    for (const ref of resolveLiveRefs(options.identities, options.roster(), refs)) {
      setCappedEntry(lastWrittenRole, refKeyOf(ref), role);
    }
  };
  const roleStillMatches = (refs: readonly [AgentRoleRef, ...AgentRoleRef[]], targetRole: AgentRole): boolean => {
    const liveRefs = resolveLiveRefs(options.identities, options.roster(), refs);
    // A director line stays valid whenever the agent is either named director or has role Director saved.
    if (targetRole === "director") {
      return options.identities.isDesignatedDirector(liveRefs) || options.identities.effectiveStoredRole(liveRefs) === "director";
    }
    return options.identities.effectiveStoredRole(liveRefs) === targetRole;
  };
  const queueNotice = (
    resolved: AttributedAgentStateMessage,
    sessionId: string,
    targetRole: AgentRole,
    refs: readonly [AgentRoleRef, ...AgentRoleRef[]],
    keys: readonly string[],
    occurrenceKey: string,
  ): void => {
    const { agentName, name, paneId } = resolved.message;
    const resolvedName = realAgentName(agentName === undefined ? { name, paneId } : { agentName, name, paneId });
    const text = roleGuideLine(targetRole, { name: resolvedName, nodeId: resolved.nodeId });
    if (text === undefined) return;
    const agentLabel = resolvedName ?? paneId;
    const stillHasRole = (): boolean => {
      try {
        return roleStillMatches(refs, targetRole);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        options.diagnostics(`Role guide notice could not re-read role for ${agentLabel} on ${resolved.nodeId}: ${detail}`);
        return true;
      }
    };
    if (targetRole === "director" && !stillHasRole()) {
      clearUndelivered(keys);
      options.diagnostics(`Role guide notice for ${targetRole} (${agentLabel} on ${resolved.nodeId}) not sent: director role or naming moved on.`);
      return;
    }
    pending.add(occurrenceKey);
    let delivered = false;
    // A role guide goes to the pane whose role changed.
    options.reports.submitNotice(
      { nodeId: resolved.nodeId, sessionId, occurrenceId: resolved.message.occurrenceId },
      text,
      {
        wanted: stillHasRole,
        written: () => {
          delivered = true;
          pending.delete(occurrenceKey);
          clearUndelivered(keys);
          recordWrittenRole(refs, targetRole);
        },
        settled: (outcome) => {
          pending.delete(occurrenceKey);
          if (outcome === "written" || delivered) {
            clearUndelivered(keys);
            recordWrittenRole(refs, targetRole);
            return;
          }
          if (!stillHasRole()) {
            clearUndelivered(keys);
            if (targetRole === "director") {
              options.diagnostics(`Role guide notice for ${targetRole} (${agentLabel} on ${resolved.nodeId}) not sent: director role or naming moved on.`);
            }
            return;
          }
          // A retired occurrence's late failure must not arm a retry while a replacement occurrence already waits.
          const live = resolveRunningAgent(options.roster(), refs);
          if (live !== undefined && live.message.occurrenceId !== resolved.message.occurrenceId
            && pending.has(briefGuideKey(live.nodeId, live.message.occurrenceId, targetRole))) {
            return;
          }
          markUndelivered(keys);
          const detail = outcome === "possibly-written" ? "delivery could not be confirmed" : "notice was not written";
          options.diagnostics(`Role guide notice for ${targetRole} (${agentLabel} on ${resolved.nodeId}) did not arrive: ${detail}.`);
        },
      },
      "direct",
    );
  };
  const onRoleChanged: RoleGuideNotifier["onRoleChanged"] = (event) => {
    let retryKeys: readonly string[] | undefined;
    let activePendingKey: string | undefined;
    try {
      const guide = roleGuide(event.effectiveRole);
      if (guide === undefined || event.effectiveRole === undefined) return;
      const targetRole = event.effectiveRole;
      const keys = event.refs.map(ref => undeliveredKey(ref, targetRole));
      const lastRole = event.refs.map(ref => lastWrittenRole.get(refKeyOf(ref))).find(role => role !== undefined);
      // Suppress a duplicate Director line for an already-named director unless Orchestrator was the last guide written.
      const alreadyDesignatedDirector = targetRole === "director" && event.wasDesignatedDirector === true && lastRole !== "orchestrator";
      const changed = !alreadyDesignatedDirector && event.previousRole !== targetRole;
      const retryAfterFailure = event.explicitChoice && keys.some(key => undelivered.has(key));
      if (!changed && !retryAfterFailure) return;
      retryKeys = keys;
      const resolved = event.agent ?? resolveRunningAgent(options.roster(), event.refs);
      if (resolved === undefined) {
        clearUndelivered(keys);
        markUndelivered(keys);
        options.diagnostics(`Role guide notice for ${targetRole} on ${event.refs[0].node} not sent: agent is not running.`);
        return;
      }
      const occurrenceKey = briefGuideKey(resolved.nodeId, resolved.message.occurrenceId, targetRole);
      if (pending.has(occurrenceKey)) return;
      clearUndelivered(keys);
      // Silent only when this host saw a brief with this role's guide line arrive at this running agent.
      if (!retryAfterFailure && event.previousRole === undefined && briefGuides.has(occurrenceKey)) return;
      if (resolved.message.sessionId === null) {
        markUndelivered(keys);
        options.diagnostics(`Role guide notice for ${targetRole} on ${resolved.nodeId} not sent: agent has no session yet.`);
        return;
      }
      activePendingKey = occurrenceKey;
      queueNotice(resolved, resolved.message.sessionId, targetRole, event.refs, keys, occurrenceKey);
    } catch (error: unknown) {
      if (activePendingKey !== undefined) pending.delete(activePendingKey);
      if (retryKeys !== undefined) markUndelivered(retryKeys);
      const detail = error instanceof Error ? error.message : String(error);
      options.diagnostics(`Role guide notice failed: ${detail}`);
    }
  };
  return {
    recordBriefGuideDelivered(nodeId, occurrenceId, role) {
      addCappedKey(briefGuides, briefGuideKey(nodeId, occurrenceId, role));
    },
    onRoleChanged,
    onDirectorChanged({ previous, current }) {
      try {
        const otherRef = options.identities.alternateRef(current.ref, options.roster());
        const refs = fleetOrderRefs(current.ref, otherRef);
        const previousKey = previous === null ? undefined : refKeyOf(previous.ref);
        const wasNamedDirector = previousKey !== undefined && refs.some(ref => refKeyOf(ref) === previousKey);
        // Never use effectiveStoredRole here: the new designation is already written and would hide the transition.
        const savedRole = explicitSavedRole(options.identities, refs);
        const previousRole: AgentRole | undefined = wasNamedDirector || savedRole === "director" ? "director" : savedRole;
        onRoleChanged({ refs, previousRole, effectiveRole: "director", explicitChoice: true });
      } catch (error: unknown) {
        markUndelivered([undeliveredKey(current.ref, "director")]);
        const detail = error instanceof Error ? error.message : String(error);
        options.diagnostics(`Role guide notice failed: ${detail}`);
      }
    },
  };
}

/** Handles operator-only `agent.roles.request` reads and writes (cairn-single-user). */
export function createAgentRolesDisposition(store: SenderIdentityStore,
  roster: () => readonly AttributedAgentStateMessage[] = () => [],
  onRoleChanged?: (event: RoleChangeEvent) => void) {
  const subscribers = new Set<RouterHandlerContext>();
  const publish = (snapshot: AgentRolesSnapshotMessage, except?: RouterHandlerContext): void => {
    for (const subscriber of subscribers) {
      if (subscriber !== except && isLiveOperator(subscriber)) subscriber.send(snapshot);
    }
  };
  const disposition: RouterDispositionTable["agent.roles.request"] = {
    kind: "handler",
    handle({ requestId, operation }, context) {
      if (store.isClosed || !isLiveOperator(context)) {
        context.send({ type: "error", requestId, code: "unauthorized", message: "Agent roles unavailable" });
        return;
      }
      let entries: AgentRoleEntry[];
      let roleChange: RoleChangeEvent | undefined;
      try {
        if (operation.action === "set") {
          const otherRef = store.alternateRef(operation.ref, roster());
          const saved = store.setRoleWithPrevious(operation.ref, operation.role, otherRef);
          roleChange = {
            refs: saved.refs,
            previousRole: saved.previousRole,
            effectiveRole: saved.effectiveRole,
            explicitChoice: true,
            wasDesignatedDirector: saved.wasDesignatedDirector,
          };
        } else if (operation.action === "clear") {
          const otherRef = store.alternateRef(operation.ref, roster());
          store.clearRole(operation.ref, otherRef);
          roleChange = { refs: fleetOrderRefs(operation.ref, otherRef), previousRole: undefined, effectiveRole: undefined, explicitChoice: false };
        }
        entries = store.listRoles();
      } catch {
        context.send({ type: "error", requestId, code: "internal", message: "Agent roles unavailable" });
        return;
      }
      subscribers.add(context);
      const snapshot: AgentRolesSnapshotMessage = { type: "agent.roles.snapshot", entries };
      context.send({ ...snapshot, requestId });
      if (operation.action !== "list") publish(snapshot, context);
      if (roleChange !== undefined) onRoleChanged?.(roleChange);
    },
  };
  /** Tells open pages of a role written outside their own requests. */
  const published = (): void => publish({ type: "agent.roles.snapshot", entries: store.listRoles() });
  return { disposition, published, disconnect: (context: RouterHandlerContext) => subscribers.delete(context) };
}
