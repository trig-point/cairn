import type { EarlierStart, Worked } from "../start-earlier-work.ts";
import { BulkMoveStore } from "../bulk-moves.ts";
import { createHash, randomUUID } from "node:crypto";
import { configureDurability, readLaneAttemptPage, syncDirectory } from "@cairn/connector";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { agentSpawnedSchema, isAgentPermissionMode, isResumeSessionId, isValidAgentName, normalizeRepositoryKey, supportedAgentKindFor, type AgentForgetMessage, type AgentRole, type AgentSpawnedMessage, type AgentSpawnReleaseResultMessage, type AgentSpawnStuckListedMessage, type AgentStateMessage, isDirectStartKind, } from "@cairn/contract";
import { geminiModelMismatchLine, isGatewayKeyNodeId, isLaneTicketKey, isManagedLaneRow, SPAWN_RELAY_TIMEOUT_MS } from "@cairn/contract/fleet";
import type { AgentStartActionResult, InventoryPosition, ManagedRoute, OpenSwitch, ManagedStartForeground, ManagedStartSettlement, StartAttemptActionResult, StartResultReceipt, WorkspaceCreateActionResult } from "@cairn/contract/fleet";
import type { FreeLanes } from "@cairn/contract/tracked-work-page";
import { provesManagedDeparture } from "../feed/managed-occupancy.ts";
import type { readFleetOccupancy } from "../feed/lane-counts.ts";
import type { AgentLaunchRecord } from "../feed/launch-records.ts";
import type { AttributedAgentStateMessage } from "../feed/types.ts";
import { Launches, LaunchSlotOccupied, type LaunchKey, type LaunchOccupant, type LaunchTarget } from "./launches.ts";
import { SeenAgents, type ClosedLaneCandidate } from "../seen-agents.ts";
import { isBusy, STORE_BUSY_TIMEOUT_MS } from "../tracked-work-store.ts";
import { settlementProvesAgentGone } from "./start-refusal-codes.ts";

export type ReservationPolicy = Readonly<{
  ceilings: Readonly<Record<string, number>>;
  loadAllowsStart?: ((nodeId: string) => boolean | undefined) | undefined;
}> & (Readonly<{ mode?: "configured" }> | Readonly<{
  mode: "measured";
  measuredLimit(nodeId: string): number | undefined;
}>);

const UNKNOWN_LANES: FreeLanes = { kind: "unknown" };
type OccupancyNodes = ReturnType<typeof readFleetOccupancy>["nodes"];
const MACHINE_AT_CAPACITY = "Machine at lane capacity";
type Room = Readonly<{ kind: "spare"; lanes: number }> | Readonly<{ kind: "load" }> | Readonly<{ kind: "unavailable"; refusal: string }>;

type Request = Readonly<{ requestId: string; nodeId: string; name: string; kind: string }>;
type AdmissionCaller = Readonly<{ admissionOwner?: string; admissionPayload?: unknown; ticket?: string; source?: Readonly<{ ticket?: string | undefined }>; oneShot?: boolean; isCurrent?: () => boolean; onboarding?: OnboardingClaim | undefined }>;
type StartIdentity = Readonly<{ cairnAgentId?: string; resumeSessionId?: string }>;
type StartEvidence = StartIdentity & Readonly<{ predecessor?: string; receipt?: StartResultReceipt; acknowledged?: true }>;
export type SpawnReplyFields = Pick<AgentSpawnedMessage, "name" | "harness" | "model" | "effort" | "role" | "parentAgentId" | "parentRef" | "permissionMode" | "ownCopyLine">;
export type UnconfirmedStart = Readonly<{
  name: string;
  role?: AgentRole;
  parentAgentId: string | null;
  parentRef?: NonNullable<AgentStateMessage["parentRef"]>;
  cairnAgentId?: string;
}>;
type LiveEvidence = Pick<AgentStateMessage, "occurrenceId" | "sessionId" | "cairnAgentId"> & { confirmed?: true; answerOutstanding?: true };
type Observation = Readonly<{
  position: InventoryPosition;
  agents: readonly AgentStateMessage[];
  panes: ReadonlySet<string>;
  deferred: ReadonlySet<string> | undefined;
  /** The open permission switches as last said, and when the list was applied. */
  switches?: readonly OpenSwitch[] | undefined;
  observedAt?: string;
  sessionWorkspaces?: ReadonlyMap<string, string>;
  foregrounds?: ReadonlyMap<string, ManagedStartForeground & { terminalId: string; workspaceId: string }>;
  readyRows?: ReadonlyMap<string, ManagedStartForeground & { terminalId: string; workspaceId: string; sessionId: string | null }>;
}>;
/** The repository a start onboards, and the newest pull request on the map's branch when it was asked for. */
export type OnboardingClaim = Readonly<{ repository: string; newestPullRequest: number | null }>;
type Row = {
  request: Request;
  /** The lane's ticket, null when the start named none; absent on a row saved before tickets were. */
  ticket?: string | null;
  /**
   * The ticket the start named, a web start's too, null for none; absent on a row saved before. Kept only for a later
   * resume: no start check or digest reads it.
   */
  namedTicket?: string | null;
  onboarding?: OnboardingClaim;
  /** The onboarding lane got its brief; absent means that nothing proved it. */
  briefed?: true;
  placement?: { startId: string; route: ManagedRoute };
  // Count attempts recorded for tickets or one-shot lanes if a capacity policy is later enabled.
  ticketOnly?: true;
  managementLaunch?: true;
  principal: string;
  digest: string;
  id: string;
  phase: "held" | "create" | "start" | "live" | "done";
  binding?: WorkspaceCreateActionResult;
  start?: StartEvidence;
  position?: InventoryPosition;
  live?: LiveEvidence;
  launchOccurrence?: string | null;
  workingDirectory?: string;
  /** Close the lane once its DONE report reaches its parent. */
  oneShot?: true;
  endedAt?: string;
  reply?: AgentSpawnedMessage;
  replyFields?: SpawnReplyFields;
  refusal?: string;
  failure?: StartFailure;
  /** What the start handler said went wrong while the row was not done. */
  cause?: string;
  /** The bound pane was proved gone before the start was confirmed. */
  paneGone?: { at: string };
  /** The started agent was proved exited before a sighting was recorded. */
  exited?: { at: string };
  fenced?: true;
  operatorRelease?: { by: string; at: string; legacyCleanup?: true };
  createdAt?: string;
  liveAt?: string;
  /** The open permission switch that holds the lane, and the conversation it may go on with. */
  switch?: Readonly<{ id: string; sessionId: string }>;
};

/** A start that is neither confirmed nor ended. An unconfirmed one has no reason yet while its answer may still come. */
type OpenTicketStart = Readonly<{ name: string; since: string | undefined }>
  & (Readonly<{ state: "sending"; machine: string | undefined }> | Readonly<{ state: "unconfirmed"; machine: string; reason: string | undefined }>);
/** `ticketNotRecorded` counts open starts saved without a ticket field: any of them could be this ticket's. */
export type OpenTicketStarts = Readonly<{ starts: readonly OpenTicketStart[]; ticketNotRecorded: number }>;

export type RecoveredAttempt = Readonly<{
  outcome: StartAttemptActionResult;
  isCurrent?: () => boolean;
  launch?: LaunchKey;
  startRevokedAndPaneEmpty?: true;
  paneGone?: true;
}>;

export class ReservationRefused extends Error {}
export class StartIdUsed extends ReservationRefused {}
export class StartAlreadyPending extends ReservationRefused {
  public constructor() { super("Start already pending"); }
}
/** A repeat of a start that may have been dispatched: the repeat was not sent, the first one is unconfirmed. */
export class StartDispatched extends ReservationRefused {}
export class OnboardingAlreadyStarted extends ReservationRefused {
  public constructor() { super("Onboarding already started"); }
}

function isOnboardingClaim(value: unknown): value is OnboardingClaim {
  if (typeof value !== "object" || value === null) return false;
  const { repository, newestPullRequest } = value as Partial<Record<keyof OnboardingClaim, unknown>>;
  return typeof repository === "string" && normalizeRepositoryKey(repository) === repository
    && (newestPullRequest === null || typeof newestPullRequest === "number" && Number.isSafeInteger(newestPullRequest) && newestPullRequest > 0);
}

/** Only such an attempt proves a start, knows its conversation and lends its ticket; asking to resume one proves nothing. */
const answeredOrSeen = (row: Pick<Row, "reply" | "live">) =>
  row.reply !== undefined || (row.live?.confirmed === true && row.live.answerOutstanding !== true);

/** True when the row holds proof that no agent got to work: never sent, or closed on proof that nothing was launched. */
function neverWorked(row: Pick<Row, "phase" | "reply" | "live" | "start" | "operatorRelease" | "fenced" | "exited" | "paneGone">): boolean {
  if (row.reply !== undefined || row.live !== undefined) return false;
  if (row.exited !== undefined || row.paneGone !== undefined) return false;
  return row.start === undefined || (row.phase === "done" && row.operatorRelease === undefined && row.fenced !== true);
}

function settlementOutcomeFields(row: Pick<Row, "placement">, failure: StartFailure | undefined): Partial<Pick<Row, "exited" | "paneGone" | "failure">> {
  if (failure === undefined) return {};
  if (failure.kind === "pane-gone") return { paneGone: { at: new Date().toISOString() } };
  return {
    ...(failure.kind === "exited" ? { exited: { at: new Date().toISOString() } } : {}),
    ...(row.placement === undefined ? {} : { failure }),
  };
}

export type AttemptProof = "started" | "failed" | "not-sent";
/** "no-write" proves the agent start never reached the pane. */
const proofOfFailure = ({ kind }: { kind: string }): AttemptProof => kind === "no-write" ? "not-sent" : "failed";

type StartFailure = { kind: "no-write" | "exited" | "pane-gone"; reason: string; dispatch?: string };
export const PANE_GONE_REASON = "Terminal closed before the start was confirmed";
export const UNCONFIRMED_REASON = `Start unconfirmed after ${SPAWN_RELAY_TIMEOUT_MS / 60_000} minutes`;
/** How long the list keeps a start that a gone pane settled, so a restart does not hide it. */
const SETTLED_LISTED_MS = 24 * 60 * 60 * 1000;
export const START_RELEASED_REASON = "Reservation released by operator";

function knownFailure(row: Pick<Row, "failure">): StartFailure | undefined {
  return row.failure?.kind === "no-write" || row.failure?.kind === "exited" ? row.failure : undefined;
}

type ReplayRecord = Pick<Row, "phase" | "start" | "live" | "launchOccurrence" | "reply" | "failure" | "refusal" | "operatorRelease" | "fenced" | "paneGone">;
export type LiveFleetInventory = Pick<Observation, "agents" | "panes"> | "stale" | undefined;
type ReplayFleet = { kind: "unavailable" | "stale" | "absent" | "departed" | "pane-present" }
  | { kind: "present"; occurrence?: AgentStateMessage };
type ReplayProof = { kind: "ready" | "foreground" | "receipt" | "observation" | "conflict" | "release" | "fence" } | { kind: "terminal"; failure: StartFailure; receipt?: StartResultReceipt };
type ReplayDecision = { kind: "replay"; reply: AgentSpawnedMessage; occurrence?: AgentStateMessage } | { kind: "replay"; failure: StartFailure }
  | ({ kind: "recover" } & Recovery) | { kind: "unknown" } | { kind: "released"; cause: "legacy" | "proof" | "fence" };

type Recovery = { occurrence: AgentStateMessage; save: boolean };

export function decideStartReplay(row: ReplayRecord, fleet: ReplayFleet, proof?: ReplayProof,
  { active = false, allowRelease = false }: { active?: boolean; allowRelease?: boolean } = {}): ReplayDecision {
  if (row.reply !== undefined) return replaySaved(row, row.reply, fleet, proof, active);
  if (allowRelease && !active && row.operatorRelease?.legacyCleanup === true) return { kind: "released", cause: "legacy" };
  const receipt = proof?.kind === "terminal" ? proof.receipt : undefined;
  if (row.operatorRelease !== undefined || row.fenced === true || proof?.kind === "conflict" || sessionEvidence(row.start, receipt) === false) return { kind: "unknown" };
  if (proof?.kind === "release") return { kind: "released", cause: "proof" };
  if (proof?.kind === "fence") return { kind: "released", cause: "fence" };
  const failure = knownFailure(row);
  if (failure !== undefined) return { kind: "replay", failure };
  return decideUnsettled(row, fleet, proof, active, allowRelease);
}

function decideUnsettled(row: ReplayRecord, fleet: ReplayFleet, proof: ReplayProof | undefined,
  active: boolean, allowRelease: boolean): ReplayDecision {
  const failure = proof?.kind === "terminal" ? proof.failure : undefined;
  if (failure?.kind === "no-write") return { kind: "replay", failure };
  if (failure?.kind === "exited" || failure?.kind === "pane-gone") {
    return exitContradicted(row, fleet, proof?.kind === "terminal" ? proof.receipt : undefined) ? { kind: "unknown" } : { kind: "replay", failure };
  }
  if (active) return { kind: "unknown" };
  if (allowRelease && proof === undefined && legacySettled(row) && (fleet.kind === "absent" || fleet.kind === "departed")) {
    return { kind: "released", cause: "legacy" };
  }
  return decideRecovery(row, fleet, proof);
}

function decideRecovery(row: ReplayRecord, fleet: ReplayFleet, proof: ReplayProof | undefined): ReplayDecision {
  const kind = proof?.kind;
  if (kind !== "ready" && kind !== "receipt" && kind !== "observation") return { kind: "unknown" };
  if (kind !== "ready" && (row.start?.acknowledged !== true || row.launchOccurrence === null)) return { kind: "unknown" };
  const occurrence = fleet.kind === "present" ? fleet.occurrence : undefined;
  return matchesReplayOccurrence(row, occurrence, kind === "ready" ? "ready" : "receipt")
    ? { kind: "recover", occurrence, save: row.start?.acknowledged === true && occurrence.sessionId !== null } : { kind: "unknown" };
}

function exitContradicted(row: ReplayRecord, fleet: ReplayFleet, receipt: StartResultReceipt | undefined): boolean {
  if (row.phase === "live" || fleet.kind === "stale") return true;
  const occurrence = fleet.kind === "present" ? fleet.occurrence : undefined;
  const pinned = pinnedOccurrence(row);
  if (pinned !== undefined) return occurrence?.occurrenceId === pinned;
  const expected = sessionEvidence(row.start, receipt);
  return occurrence !== undefined && (expected === undefined || occurrence.sessionId === null || occurrence.sessionId === expected);
}

function replaySaved(row: ReplayRecord, reply: AgentSpawnedMessage, fleet: ReplayFleet, proof: ReplayProof | undefined,
  active: boolean): ReplayDecision {
  const occurrence = fleet.kind === "present" ? fleet.occurrence : undefined;
  const promote = !active && proof?.kind === "ready" && reply.sessionId === null
    && matchesReplayOccurrence(row, occurrence, "ready");
  return { kind: "replay", reply, ...(promote ? { occurrence } : {}) };
}

function legacySettled(row: ReplayRecord): boolean {
  return row.phase === "done" && row.reply === undefined && row.operatorRelease === undefined
    && row.refusal === undefined && row.fenced !== true && row.paneGone === undefined && knownFailure(row) === undefined;
}

function pinnedOccurrence(row: ReplayRecord): string | undefined {
  return row.launchOccurrence ?? row.reply?.occurrenceId ?? (row.launchOccurrence === null ? undefined : row.live?.occurrenceId);
}

function matchesReplayOccurrence(row: ReplayRecord, occurrence: AgentStateMessage | undefined,
  proof: "ready" | "receipt"): occurrence is AgentStateMessage {
  if (occurrence === undefined || occurrence.occurrenceId === row.start?.predecessor) return false;
  const recorded = pinnedOccurrence(row);
  if (recorded !== undefined && occurrence.occurrenceId !== recorded) return false;
  const expected = sessionEvidence(row.start);
  if (expected === false) return false;
  if (expected !== undefined && occurrence.sessionId !== null) return occurrence.sessionId === expected;
  return proof === "ready" || occurrence.sessionId !== null && recorded === occurrence.occurrenceId;
}

export type LaneReservation = Readonly<{
  id: string;
  /** The ID the start came under, which stays when it is tried again. */
  startId: string;
  dispatched(): boolean;
  beforeCreate(replyFields?: SpawnReplyFields, workingDirectory?: string, oneShot?: boolean,
    launch?: { target: LaunchTarget; record: AgentLaunchRecord }): void;
  createNotSent(): void;
  bind(pane: WorkspaceCreateActionResult): void;
  beforeStart(options: StartIdentity): void;
  delivered(result: AgentStartActionResult): void;
  canClose(): boolean;
  closed(proof?: RecoveredAttempt): void;
  failure(): StartFailure | undefined;
  /** The name this start holds, which may be a numbered form of the one asked for. */
  name(): string;
  finish(reply?: AgentSpawnedMessage, refusal?: string, dispatch?: string): "released" | undefined;
}>;

type Claim = { reserve: (nodeId?: string, route?: ManagedRoute, numberTakenName?: boolean) => LaneReservation; finish: LaneReservation["finish"] };
export type ReadStartAttempt = (nodeId: string, id: string, revoke: boolean) => Promise<RecoveredAttempt | undefined>;
type BrowserReplay = { owner: string; isCurrent?: () => boolean };
type ReleaseCheck = Readonly<{
  paneId: string | undefined; generation: number | undefined; proofGeneration?: number | undefined; operatorConfirmed: boolean; pane: "live" | "unknown" | "missing";
}>;
type Replay = { replay: (read?: ReadStartAttempt, browser?: BrowserReplay) => Promise<{
  nodeId: string; reply?: AgentSpawnedMessage; refusal?: string; dispatch?: string; failure?: StartFailure; released?: true; reason?: string; ended?: true;
}> };
function rowKey(requestId: string, managed: boolean): string { return `${managed ? "managed" : "legacy"}:${requestId}`; }
/** A placed row is filed under its start ID, which is not the ID it is stored under. */
function keyOf(row: Row): string { return rowKey(row.placement?.startId ?? row.request.requestId, row.placement !== undefined); }

const MAX_ATTEMPTS = 100_000;

function retryBusyOnce<Result>(operation: () => Result): Result {
  try { return operation(); }
  catch (error) {
    if (!isBusy(error)) throw error;
    return operation();
  }
}

export class LaneReservations {
  public readonly bulkMoves: BulkMoveStore;
  public readonly launches: Launches;
  #launchGeneration: ((nodeId: string) => number | undefined) | undefined;
  readonly #rows = new Map<string, Row>();
  readonly #active = new Map<string, Pick<Row, "principal" | "digest" | "ticket"> & { name: string; machine: string | undefined; since: string }>();
  readonly #abandonedHolds = new Set<string>();
  readonly #pendingLaunchFinishes = new Map<string, LaunchKey>();
  #liveFleet: ((nodeId: string) => LiveFleetInventory) | undefined;
  readonly #charged = new Map<string, Set<string>>();
  readonly #endedBySession = new Map<string, Set<string>>();
  readonly #endedSessionKeyByRow = new Map<string, string>();
  readonly #pendingRecovery = new Set<string>();
  readonly #observations = new Map<string, Observation>();
  readonly #foregroundCredits = new Map<string, { observation: Observation; occurrenceId: string; isCurrent: () => boolean }>();
  #refreshRecovery: (() => void) | undefined;
  private readonly database: DatabaseSync;
  private policy: ReservationPolicy | undefined;
  private readonly occupancy: () => ReturnType<typeof readFleetOccupancy>;
  #recovering = false;
  #recoveryRequested = false;
  #closed = false;
  #writeFailed = false;
  #launchFailed = false;
  #policyUnavailable = false;

  private constructor(
    database: DatabaseSync,
    policy: ReservationPolicy | undefined,
    occupancy: () => ReturnType<typeof readFleetOccupancy>, afterOpen: (start: () => void) => void,
  ) {
    this.database = database;
    this.policy = policy;
    this.occupancy = occupancy;
    configureDurability(database, process.platform);
    this.bulkMoves = new BulkMoveStore(database);
    this.launches = new Launches(database);
    database.exec("CREATE TABLE IF NOT EXISTS lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
    const records = database.prepare("SELECT request_id, state FROM lane_attempts ORDER BY rowid ASC").all();
    for (const record of records) {
      const row = JSON.parse(String(record.state)) as Row;
      if (record.request_id !== row.request.requestId || !["held", "create", "start", "live", "done"].includes(row.phase)
        || typeof row.id !== "string" || typeof row.digest !== "string" || typeof row.principal !== "string"
        || (row.ticketOnly !== undefined && (row.ticketOnly !== true || row.placement !== undefined))
        || (row.placement !== undefined && (!isResumeSessionId(row.placement?.startId) || row.request.requestId !== row.id))
        || (row.onboarding !== undefined && !isOnboardingClaim(row.onboarding))
        || (row.ticket !== undefined && row.ticket !== null && !isLaneTicketKey(row.ticket))) {
        throw new Error("Invalid lane attempt record");
      }
      if (row.reply !== undefined) agentSpawnedSchema.parse(row.reply);
      if (row.phase === "live" && row.live?.confirmed !== true && row.reply === undefined
        && (row.placement === undefined || row.replyFields === undefined)) {
        this.index({ ...row, phase: "start" });
      } else if (row.phase !== "held") this.index(row);
    }
    // Only the fleet-state lock holder can revoke holds left before any dispatch intent.
    afterOpen(() => { database.prepare("DELETE FROM lane_attempts WHERE json_extract(state, '$.phase') = 'held'").run(); });
  }

  public static open(path: string, policy: ReservationPolicy | undefined, occupancy: () => ReturnType<typeof readFleetOccupancy>,
    afterOpen: (start: () => void) => void = start => start()): LaneReservations {
    const database = new DatabaseSync(path);
    try {
      database.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS}`);
      const reservations = new LaneReservations(database, policy, occupancy, afterOpen);
      syncDirectory(dirname(path), process.platform);
      return reservations;
    }
    catch (error) { database.close(); throw error; }
  }

  public updatePolicy(policy: ReservationPolicy): void {
    this.policy = policy;
    this.#policyUnavailable = false;
  }

  /** When the attempt's lane went live, or was reserved before that. */
  public startedAt(id: string): string | undefined {
    for (const row of this.#rows.values()) if (row.id === id) return row.liveAt ?? row.createdAt;
    return undefined;
  }

  /** The roster's record shares this store's file, so one file answers what has ended. */
  public openSeenAgents(onError: (error: Error) => void, now?: () => number): SeenAgents {
    return new SeenAgents(this.database, onError, now);
  }

  public readSavedAttempts(after: number, onSeenError?: (error: Error) => void) {
    return readLaneAttemptPage(this.database, after, onSeenError);
  }

  public invalidatePolicy(): void {
    if (this.policy !== undefined) this.#policyUnavailable = true;
  }

  public get hasCapacityPolicy(): boolean { return this.policy !== undefined; }

  public requirePlacementPolicy(mode: "explicit" | "automatic"): void {
    if (mode === "automatic" && !this.hasCapacityPolicy) throw new ReservationRefused("Automatic placement is off");
  }

  public refreshRecoveryOnInventory(recover: () => void): void { this.#refreshRecovery = recover; }

  public useLiveFleet(read: (nodeId: string) => LiveFleetInventory): void {
    this.#liveFleet = read;
  }

  public useLaunchGeneration(read: (nodeId: string) => number | undefined): void { this.#launchGeneration = read; }
  public currentLaunchGeneration(nodeId: string): number | undefined { return this.#launchGeneration?.(nodeId); }

  public withLaunchStore<Result>(required: boolean, operation: (launches: Launches) => Result, options?: { refuseBusy: true }): Result | undefined {
    try {
      this.requireStorage();
      if (!this.#launchFailed) return operation(this.launches);
    } catch (error) {
      if (required && error instanceof LaunchSlotOccupied) throw new ReservationRefused(error.message);
      if (error instanceof ReservationRefused) {
        if (required) throw error;
        return undefined;
      }
      const busy = isBusy(error);
      if (!busy) this.#launchFailed = true;
      if (required || (busy && options?.refuseBusy === true)) {
        throw new ReservationRefused(busy ? "Launch storage busy" : "Launch storage unavailable", { cause: error });
      }
    }
    if (required) throw new ReservationRefused("Launch storage unavailable");
    return undefined;
  }

  public beginLaunch(target: LaunchTarget, record: AgentLaunchRecord, replacement?: Readonly<{ id: string; source: LaunchOccupant }>): LaunchKey | undefined {
    this.finishPendingLaunch(target);
    return this.withLaunchStore(target.management || replacement !== undefined, launches =>
      retryBusyOnce(() => launches.transaction(() => {
        const id = replacement?.id ?? randomUUID();
        if (replacement !== undefined && launches.read(id) !== undefined) throw new StartAlreadyPending();
        return launches.insert(id, target, record, replacement?.source);
      })));
  }

  public describeLaunch(nodeId: string, paneId: string, record: AgentLaunchRecord): void {
    this.withLaunchStore(false, launches => launches.describe(nodeId, paneId, record));
  }

  public forgetLaunchModel(nodeId: string, paneId: string): void {
    this.withLaunchStore(false, launches => launches.forgetModel(nodeId, paneId));
  }

  public requireLaunchSlot(target: LaunchTarget): void {
    this.finishPendingLaunch(target);
    this.withLaunchStore(target.management, launches => launches.requireSlot(target));
  }

  public finishLaunch(launch: LaunchKey, management: boolean): void {
    this.withLaunchStore(false, launches => {
      try { retryBusyOnce(() => launches.finish(launch)); }
      catch (error) {
        if (management && isBusy(error)) this.#pendingLaunchFinishes.set(launch.id, launch);
        throw error;
      }
    });
  }

  private finishPendingLaunch(target: LaunchTarget): void {
    if (!target.management) return;
    for (const pending of this.#pendingLaunchFinishes.values()) {
      if (pending.nodeId !== target.nodeId) continue;
      this.withLaunchStore(true, launches => retryBusyOnce(() => launches.finish(pending)));
      this.#pendingLaunchFinishes.delete(pending.id);
    }
  }

  public readManaged(request: Omit<Request, "nodeId">, requester: AdmissionCaller): Replay | undefined {
    const key = rowKey(request.requestId, true);
    const existing = this.#rows.get(key);
    if (existing !== undefined) {
      this.checkIdentity(existing, requester, request);
      if (existing.phase !== "held") return { replay: async (read, browser) => await this.replay(key, existing, read, browser) };
    }
    this.checkActive(key, requester, request);
    this.requireStorage();
    if (requester.admissionOwner === undefined) throw new ReservationRefused("Start identity unavailable");
    return undefined;
  }

  private checkActive(key: string, requester: AdmissionCaller, request: Omit<Request, "nodeId">): void {
    const active = this.#active.get(key);
    if (active === undefined) return;
    this.checkIdentity(active, requester, request);
    throw new StartAlreadyPending();
  }

  private checkIdentity(existing: Pick<Row, "principal" | "digest">, requester: AdmissionCaller, request: Omit<Request, "nodeId">): void {
    if (requester.admissionOwner === undefined) throw new ReservationRefused("Start identity unavailable");
    if (existing.principal !== hash(requester.admissionOwner)
      || existing.digest !== admissionDigest(requester, request)) throw new StartIdUsed("Start ID already used");
  }

  private checkUnmanagedStartWithoutPolicy(nodeId: string | undefined): void {
    if (nodeId === undefined) throw new ReservationRefused("Lane placement disabled");
    const blocking = this.unrepresentedAttemptIds(nodeId, this.credits(nodeId), true);
    if (blocking.length > 0) throw new ReservationRefused(`Previous starts are unresolved: ${blocking.join(", ")}`);
  }

  public claim(request: Request, requester: AdmissionCaller): Claim | { reply: AgentSpawnedMessage } | undefined;
  public claim(request: Omit<Request, "nodeId">, requester: AdmissionCaller, managed: true): Claim | Replay;
  public claim(request: Omit<Request, "nodeId"> & { nodeId?: string }, requester: AdmissionCaller, managed = false): Claim | Replay | { reply: AgentSpawnedMessage } | undefined {
    const { requestId, name, kind } = request;
    const key = rowKey(requestId, managed);
    const existing = this.#rows.get(key);
    if (managed && (existing === undefined || existing.phase === "held")) this.checkActive(key, requester, request);
    if (!managed || existing === undefined) this.requireStorage();
    if (!managed && this.policy === undefined && existing === undefined) {
      this.checkUnmanagedStartWithoutPolicy(request.nodeId);
      // A direct start gets its name and is read back through its reservation; one needs a caller identity.
      if (requester.ticket === undefined && requester.oneShot !== true && (!isDirectStartKind(kind) || requester.admissionOwner === undefined)) return undefined;
    }
    if (existing !== undefined) {
      this.checkIdentity(existing, requester, request);
      if (managed && existing.phase !== "held") return { replay: async (read, browser) => await this.replay(key, existing, read, browser) };
      if (existing.reply !== undefined) return { reply: existing.reply };
      throw this.repeatRefusal(existing);
    }
    if (requester.admissionOwner === undefined) throw new ReservationRefused("Start identity unavailable");
    if (this.#active.has(key)) throw new ReservationRefused("Start already pending");
    const principal = hash(requester.admissionOwner);
    const digest = admissionDigest(requester, request);
    const ticket = requester.ticket ?? null;
    this.#active.set(key, { principal, digest, ticket, name, machine: request.nodeId, since: new Date().toISOString() });
    let failure: StartFailure | undefined;
    let finished = false;
    let row: Row | undefined;
    const selectedNode = (): string => {
      if (row === undefined) throw new ReservationRefused("Reservation unavailable");
      return row.request.nodeId;
    };
    let launchRequired = false;
    let launchKey: LaunchKey | undefined;
    const transition = (update: Partial<Row>, saveLaunch?: () => void): void => {
      if (row === undefined) throw new ReservationRefused("Reservation unavailable");
      const current = this.#rows.get(key);
      if (current?.id !== row.id || current.operatorRelease !== undefined) throw new ReservationRefused("Reservation changed");
      this.store({ ...current, ...update }, saveLaunch, launchRequired);
    };
    const updateLaunch = (operation: (launch: NonNullable<ReturnType<Launches["read"]>>) => void) => {
      const launch = this.readLaunch(reservation.id, launchRequired);
      return launch === undefined ? undefined : () => { operation(launch); };
    };
    const observeLatest = (): void => {
      const nodeId = selectedNode();
      const observation = this.#observations.get(nodeId);
      if (observation !== undefined) this.observe(nodeId, observation);
    };
    const recordRefusal = (phase: Row["phase"] | undefined, refusal: string, dispatch: string | undefined): void => {
      if (phase === "create" || phase === "start") transition({ cause: refusal });
      else if (phase === "done") {
        transition({ refusal, ...(managed && failure !== undefined
          ? { failure: { ...failure, reason: refusal, ...(dispatch === undefined ? {} : { dispatch }) } } : {}) });
      }
    };
    const reservation: LaneReservation = {
      id: randomUUID(),
      startId: requestId,
      dispatched: () => { const phase = this.#rows.get(key)?.phase; return phase !== undefined && phase !== "held"; },
      beforeCreate: (replyFields, workingDirectory, oneShot, launch) => {
        launchRequired = launch?.target.management === true;
        if (this.#rows.get(key)?.phase !== "held") throw new ReservationRefused("Create already attempted");
        this.checkCapacity(selectedNode(), 0);
        if (launch !== undefined) this.finishPendingLaunch(launch.target);
        transition({
          phase: "create",
          ...(launchRequired ? { managementLaunch: true } : {}),
          ...(replyFields === undefined ? {} : { replyFields }),
          ...(workingDirectory === undefined || workingDirectory.trim().length === 0 ? {} : { workingDirectory }),
          ...(oneShot === true ? { oneShot } : {}),
        }, launch === undefined ? undefined : () => { this.launches.insert(reservation.id, launch.target, launch.record); });
        if (launch !== undefined) launchKey = { id: reservation.id, ...launch.target };
      },
      createNotSent: () => transition({ phase: "held" }, updateLaunch(launch => { this.launches.end(launch, null); })),
      bind: (binding) => transition({ binding }, updateLaunch(launch => {
        if (!this.launches.bind(launch, binding.paneId, binding.terminalId)) throw new ReservationRefused("Launch changed");
      })),
      beforeStart: (options) => {
        this.checkCapacity(selectedNode(), 0);
        const current = this.#rows.get(key);
        const binding = current?.binding;
        if (current?.phase !== "create" || binding === undefined) throw new ReservationRefused("Start pane unavailable");
        const observation = this.#observations.get(selectedNode());
        const predecessor = observation?.agents.find((agent) => agent.paneId === binding.paneId)?.occurrenceId;
        transition({
          phase: "start",
          ...(observation === undefined ? {} : { position: observation.position }),
          start: {
            ...(predecessor === undefined ? {} : { predecessor }),
            ...(options.cairnAgentId === undefined ? {} : { cairnAgentId: options.cairnAgentId }),
            ...(options.resumeSessionId === undefined ? {} : { resumeSessionId: options.resumeSessionId }),
          },
        }, updateLaunch(launch => {
          if (launch.generation !== this.#launchGeneration?.(launch.nodeId)
            || !this.launches.arm(launch, binding.paneId, options.cairnAgentId, predecessor)) throw new ReservationRefused("Launch changed");
        }));
      },
      delivered: (result) => {
        const start = this.#rows.get(key)?.start;
        if (start !== undefined) {
          transition({ start: { ...start, receipt: { result }, acknowledged: true } });
          observeLatest();
        }
      },
      canClose: () => this.#rows.get(key)?.phase === "create",
      closed: proof => {
        const current = this.#rows.get(key);
        if (current?.phase === "create") {
          failure = { kind: "no-write", reason: "Start stopped before launch" };
          transition({ phase: "done", ...(managed ? { failure } : {}) });
          this.#onProof?.(current.id, proofOfFailure(failure));
        }
        if (current?.phase === "start" && proof?.isCurrent?.() === true) {
          this.reconcile(current, proof, undefined, undefined, verified => { failure = verified; });
        }
      },
      failure: () => failure,
      name: () => row?.request.name ?? name,
      finish: (reply, refusal, dispatch) => {
        if (finished) return;
        finished = true;
        try {
          const current = this.#rows.get(key);
          if (current?.operatorRelease !== undefined) return current.reply === undefined ? "released" : undefined;
          if (current?.phase === "held" && current.id === row?.id) {
            this.#charged.get(current.request.nodeId)?.delete(key);
            this.#rows.delete(key);
            const storageId = current.request.requestId;
            this.#abandonedHolds.add(storageId);
            this.deleteAbandonedHold(storageId);
          } else if (reply !== undefined && current?.reply === undefined) {
            transition({ reply });
            observeLatest();
          } else if (refusal !== undefined && current?.reply === undefined) {
            recordRefusal(current?.phase, refusal, dispatch);
          }
        } finally {
          this.#active.delete(key);
          if (launchKey !== undefined) this.finishLaunch(launchKey, launchRequired);
          if (this.#pendingRecovery.has(key)) {
            if (this.#recovering) this.#recoveryRequested = true;
            else this.#refreshRecovery?.();
          }
        }
        return undefined;
      },
    };
    return {
      reserve: (nodeId = request.nodeId, route, numberTakenName) => {
        if (finished || nodeId === undefined || managed !== (route !== undefined) || !this.#active.has(key) || requester.isCurrent?.() === false) throw new ReservationRefused("Reservation changed");
        if (row !== undefined) {
          if (this.#rows.get(key)?.phase !== "held") throw new ReservationRefused("Reservation changed");
          return reservation;
        }
        const { onboarding } = requester;
        if (onboarding !== undefined) this.requireUnclaimed(onboarding);
        this.checkCapacity(nodeId, 1);
        if (this.#rows.size >= MAX_ATTEMPTS) throw new ReservationRefused("Start history is full");
        for (const abandoned of this.#abandonedHolds) this.deleteAbandonedHold(abandoned);
        const storageId = managed ? reservation.id : requestId;
        if (this.useStorage(() => this.database.prepare("SELECT 1 FROM lane_attempts WHERE request_id = ?").get(storageId)) !== undefined) {
          throw new StartIdUsed("Start ID already used");
        }
        // No await between this choice and the store, so two starts cannot both take one name.
        const claimedName = numberTakenName === true ? this.freeName(nodeId, name, key) : name;
        row = { request: { requestId: storageId, nodeId, name: claimedName, kind }, ticket, principal, digest, id: reservation.id,
          phase: "held", createdAt: new Date().toISOString(),
          ...(!managed && this.policy === undefined ? { ticketOnly: true } : {}),
          ...(route === undefined ? {} : { placement: { startId: requestId, route } }),
          ...(onboarding === undefined ? {} : { onboarding }),
          namedTicket: requester.ticket ?? requester.source?.ticket ?? null };
        this.store(row);
        return reservation;
      },
      finish: reservation.finish,
    };
  }

  /** The name, else its first of nine numbered forms that no agent on the machine and no open start holds. Refuses when all are held. */
  private freeName(nodeId: string, name: string, own: string): string {
    const live = this.#liveFleet?.(nodeId);
    const inventory = typeof live === "object" ? live : this.#observations.get(nodeId);
    const taken = new Set([
      ...(inventory?.agents ?? []).map((agent) => agent.agentName),
      ...[...this.#charged.get(nodeId) ?? []].filter((key) => key !== own).map((key) => this.#rows.get(key)!.request.name),
    ]);
    for (let number = 1; number <= 10; number += 1) {
      const suffix = number === 1 ? "" : `-${number}`;
      let stem = name;
      while (stem.length > 1 && !isValidAgentName(`${stem}${suffix}`)) stem = stem.slice(0, -1);
      if (!taken.has(`${stem}${suffix}`)) return `${stem}${suffix}`;
    }
    throw new ReservationRefused(`${name} to ${name}-10 are all taken`);
  }

  private repeatRefusal(existing: Row): ReservationRefused {
    const gone = paneGoneText(existing);
    if (gone !== undefined) return new StartDispatched(gone);
    const reason = this.unconfirmedReason(existing);
    if (reason !== undefined) return new StartDispatched(reason);
    return new ReservationRefused(existing.phase === "done" ? "Start already completed" : "Start already pending");
  }

  // A claim ends when its attempt is done or the operator frees it; a newer pull request number is another claim.
  // A lane the host has seen is done once its pane is gone. An unseen start waits for release or proof it is over.
  // A new session in the pane or a stamped close time does not end a claim.
  private requireUnclaimed(claim: OnboardingClaim): void {
    // Saving a claim that cannot be read back would stop the store from opening.
    if (!isOnboardingClaim(claim)) throw new ReservationRefused("Invalid onboarding claim");
    if (this.onboardingAttempt(claim) !== undefined) throw new OnboardingAlreadyStarted();
  }

  /** The unfinished start that holds this claim. */
  public onboardingAttempt(claim: OnboardingClaim) {
    for (const { request, binding, phase, onboarding, briefed } of this.#rows.values()) {
      if (phase !== "done" && onboarding?.repository === claim.repository && onboarding.newestPullRequest === claim.newestPullRequest) {
        return { nodeId: request.nodeId, pane: binding, briefed: briefed === true };
      }
    }
    return undefined;
  }

  /** Saves that this start's lane got its brief. False when only this host run will know it. */
  public confirmOnboardingBrief(startId: string): boolean {
    const row = this.#rows.get(rowKey(startId, true));
    if (row?.onboarding === undefined || row.phase === "done") return true;
    const briefed: Row = { ...row, briefed: true };
    try { this.store(briefed); }
    catch (error) {
      if (!(error instanceof ReservationRefused)) throw error;
      this.index(briefed);
      return false;
    }
    return true;
  }

  private async replay(key: string, row: Row, read?: ReadStartAttempt, browser?: BrowserReplay) {
    const { nodeId } = row.request;
    let verified: StartFailure | undefined;
    let recovered: AgentSpawnedMessage | undefined;
    let releaseProof: ReplayProof | undefined;
    const onRecovered = (reply: AgentSpawnedMessage) => { recovered = reply; };
    try {
      if (read !== undefined && this.canReadReplay(key, row, browser)) {
        const observation = this.#observations.get(nodeId);
        const proof = await read(nodeId, row.id, false);
        if (!this.#closed && (browser !== undefined || !this.#writeFailed)
          && this.#rows.get(key) === row && proof?.isCurrent?.() === true) {
          const terminal = this.settlementProof(row, proof);
          releaseProof = terminal;
          this.reconcile(row, proof, observation, onRecovered, failure => { verified = failure; }, terminal);
        } else releaseProof = this.runningProofStillApplies(key, row, proof);
      }
      if (this.releaseReplay(key, this.#rows.get(key) ?? row, browser, releaseProof)) return { nodeId, released: true as const };
    } catch (error) {
      if (browser === undefined || !(error instanceof ReservationRefused)) throw error;
    }
    const latest = this.#rows.get(key) ?? row;
    return replayFacts(latest, browser !== undefined, recovered, verified,
      browser !== undefined && recovered !== undefined ? undefined : this.unconfirmedReason(latest));
  }

  // Why an unseen start reads as failed. Nothing is stored for time, so a late reply or live evidence wins.
  private unconfirmedReason(row: Row): string | undefined {
    if (!awaitsConfirmation(row)) return undefined;
    const known = row.cause ?? row.refusal;
    const key = keyOf(row);
    if (this.#active.has(key) || this.credits(row.request.nodeId).has(row.id)) return undefined;
    if (known !== undefined) return known;
    return row.createdAt === undefined || Date.now() >= Date.parse(row.createdAt) + SPAWN_RELAY_TIMEOUT_MS ? UNCONFIRMED_REASON : undefined;
  }

  private runningProofStillApplies(key: string, previous: Row, proof: RecoveredAttempt | undefined): ReplayProof | undefined {
    if (this.#closed || proof?.isCurrent?.() !== true || proof.outcome.kind !== "bound") return undefined;
    const current = this.#rows.get(key);
    if (current?.id !== previous.id || !sameBinding(previous.binding, proof.outcome.pane)
      || !sameBinding(current.binding, proof.outcome.pane)) return undefined;
    return positiveStartProof(current, proof.outcome);
  }

  private canReadReplay(key: string, row: Row, browser: BrowserReplay | undefined): boolean {
    return row.reply === undefined && !this.#active.has(key) && !this.#writeFailed
      && (row.phase !== "done" || browser !== undefined && legacySettled(row));
  }

  private releaseReplay(key: string, row: Row, browser: BrowserReplay | undefined, proof: ReplayProof | undefined): boolean {
    if (browser === undefined || browser.isCurrent?.() === false) return false;
    if (row.managementLaunch === true || this.readLaunch(row.id, false, { refuseBusy: true })?.management === 1) return false;
    const decision = decideStartReplay(row, this.#liveFleet === undefined ? { kind: "unavailable" } : this.replayFleet(row), proof,
      { active: this.#active.has(key), allowRelease: true });
    if (decision.kind !== "released" || decision.cause !== "legacy") return false;
    if (row.operatorRelease === undefined) this.recordRelease(row, browser.owner, true);
    return true;
  }

  private replayFleet(row: Row): ReplayFleet {
    const inventory = this.#liveFleet === undefined
      ? this.#observations.get(row.request.nodeId) : this.#liveFleet(row.request.nodeId);
    if (inventory === undefined) return { kind: "unavailable" };
    if (inventory === "stale") return { kind: "stale" };
    const { agents, panes } = inventory;
    const binding = row.binding;
    const pinned = pinnedOccurrence(row);
    const recorded = agents.find(agent => agent.occurrenceId === pinned
      || binding !== undefined && agent.paneId === binding.paneId && agent.agentId === binding.terminalId
        && agent.agentKind === row.request.kind && agent.occurrenceId !== row.start?.predecessor
        && !this.occurrenceClaimed(row, agent) && pinned === undefined);
    if (recorded !== undefined) return { kind: "present", occurrence: recorded };
    const present = agents.some(agent => binding !== undefined
      ? agent.paneId === binding.paneId || agent.agentId === binding.terminalId
      : agent.agentName === row.request.name && agent.agentKind === row.request.kind);
    if (present) return { kind: "present" };
    if (binding !== undefined && panes.has(binding.paneId)) return { kind: "pane-present" };
    return { kind: pinned === undefined ? "absent" : "departed" };
  }

  public charge(nodeId: string): number | null {
    return this.chargeIn(this.occupancy().nodes, nodeId);
  }

  private chargeIn(nodes: OccupancyNodes, nodeId: string): number | null {
    const reading = nodes[nodeId];
    if (reading?.slotOccupancy == null) return null;
    return reading.slotOccupancy + this.unrepresentedAttemptIds(nodeId, new Set(reading.launchCredits.map(({ requestId }) => requestId))).length;
  }

  public bestNode(nodes: readonly string[]): string | undefined {
    const occupancy = this.occupancy().nodes;
    let selected: string | undefined;
    let best = 0;
    for (const nodeId of [...nodes].sort()) {
      const room = this.roomIn(occupancy, nodeId);
      if (room.kind === "spare" && room.lanes > best) { best = room.lanes; selected = nodeId; }
    }
    return selected;
  }

  /**
   * Lane admission headroom for planning, summed over the policy's admitted machines: those with a ceiling entry in
   * configured mode, every one in measured mode. With none admitted the count is unknown. A machine without a control
   * connection, at load, or over its limit adds 0; any connected machine whose headroom cannot be read makes the whole
   * count unknown. Each start still goes through placement.
   */
  public freeLanes(fleet: Readonly<{ admitted: readonly string[]; connected: ReadonlySet<string> }> | undefined): FreeLanes {
    const policy = this.policy;
    if (policy === undefined || this.#policyUnavailable || this.#writeFailed || this.#closed || fleet === undefined) return UNKNOWN_LANES;
    const admitted = new Set(fleet.admitted);
    const counted = policy.mode === "measured" ? [...admitted] : Object.keys(policy.ceilings).filter((nodeId) => admitted.has(nodeId));
    if (counted.length === 0) return UNKNOWN_LANES;
    const occupancy = this.occupancy().nodes;
    let count = 0;
    for (const nodeId of counted) {
      if (!fleet.connected.has(nodeId)) continue;
      const room = this.roomIn(occupancy, nodeId);
      if (room.kind === "unavailable") return UNKNOWN_LANES;
      if (room.kind === "spare") count += Math.max(0, room.lanes);
    }
    return Number.isSafeInteger(count) ? { kind: "known", count } : UNKNOWN_LANES;
  }

  public checkCapacity(nodeId: string, extra: number): void {
    if (this.policy === undefined) {
      this.requireStorage();
      return;
    }
    if (this.headroom(nodeId) < extra) throw new ReservationRefused(MACHINE_AT_CAPACITY);
  }

  public capacityRefusal(nodeId: string): string {
    const room = this.roomIn(this.occupancy().nodes, nodeId);
    return room.kind === "spare" ? MACHINE_AT_CAPACITY : this.roomRefusal(room);
  }

  private roomRefusal(room: Exclude<Room, { kind: "spare" }>): string {
    return room.kind === "load" ? "Machine load too high" : room.refusal;
  }

  private headroom(nodeId: string): number {
    const room = this.roomIn(this.occupancy().nodes, nodeId);
    if (room.kind === "spare") return room.lanes;
    throw new ReservationRefused(this.roomRefusal(room));
  }

  /** Signed headroom, so admission keeps refusing a machine already over its limit. Takes the caller's occupancy read and writes nothing. */
  private roomIn(occupancy: OccupancyNodes, nodeId: string): Room {
    if (this.#writeFailed || this.#closed) return { kind: "unavailable", refusal: "Lane reservation storage unavailable" };
    const policy = this.policy;
    if (this.#policyUnavailable || policy === undefined) return { kind: "unavailable", refusal: "Lane capacity unavailable" };
    const limit = effectiveLimit(policy, nodeId);
    const loadAllows = policy.loadAllowsStart?.(nodeId);
    const charged = this.chargeIn(occupancy, nodeId);
    if (limit === undefined || charged === null || typeof loadAllows !== "boolean") return { kind: "unavailable", refusal: "Lane capacity unavailable" };
    return loadAllows ? { kind: "spare", lanes: limit - charged } : { kind: "load" };
  }

  private unrepresentedAttemptIds(nodeId: string, visible: ReadonlySet<string> | ReadonlyMap<string, string>, ignoreTicketOnly = false): string[] {
    const attemptIds: string[] = [];
    for (const requestId of this.#charged.get(nodeId) ?? []) {
      const row = this.#rows.get(requestId)!;
      if (!(ignoreTicketOnly && row.ticketOnly === true) && !visible.has(row.id)) attemptIds.push(row.id);
    }
    return attemptIds;
  }

  #onProof: ((attemptId: string, outcome: AttemptProof) => void) | undefined;

  /** Hears when an attempt is confirmed or proved ended, whenever that proof comes. */
  public onAttemptProof(listener: (attemptId: string, outcome: AttemptProof) => void): void {
    this.#onProof = listener;
  }

  /** What the saved rows prove, for a proof that was heard but never written. */
  public attemptProofs(): ReadonlyMap<string, AttemptProof> {
    const proofs = new Map<string, AttemptProof>();
    for (const row of this.#rows.values()) {
      if (answeredOrSeen(row)) proofs.set(row.id, "started");
      else if (row.failure !== undefined) proofs.set(row.id, proofOfFailure(row.failure));
      else if (row.paneGone !== undefined && row.phase === "done") proofs.set(row.id, "failed");
    }
    return proofs;
  }

  /**
   * The newest ticket of an attempt that knows this conversation. Else "silent" when such an attempt saved no word on
   * its ticket, null when they named none, undefined when no attempt knows it.
   */
  public newestTicketOfSession(sessionId: string, beforeMs: number): string | null | undefined {
    this.requireStorage();
    let newest: { ticket: string; at: number } | undefined;
    let silent = false;
    let none = false;
    for (const row of this.#rows.values()) {
      const at = Date.parse(row.createdAt ?? "");
      if (!answeredOrSeen(row) || at >= beforeMs
        || ![row.start?.resumeSessionId, row.live?.sessionId, row.reply?.sessionId].includes(sessionId)) continue;
      const ticket = row.namedTicket ?? row.ticket;
      // Only a fresh start without a ticket proves there is none; a resume without one says nothing.
      if (typeof ticket !== "string" && row.start?.resumeSessionId !== undefined) continue;
      if (typeof ticket !== "string") {
        if (row.namedTicket === null) none = true;
        else silent = true;
      } else if (newest === undefined || at > newest.at) newest = { ticket, at: Number.isNaN(at) ? 0 : at };
    }
    return newest?.ticket ?? (silent ? "silent" : none ? null : undefined);
  }

  /** When an attempt's agent was up; the first line that fits decides. */
  #attemptWorked(row: Row, beforeMs: number): Worked {
    if (row.liveAt !== undefined) return Date.parse(row.liveAt) < beforeMs ? "yes" : "no";
    if (row.exited !== undefined && Date.parse(row.exited.at) < beforeMs) return "yes";
    if (row.exited === undefined && row.paneGone === undefined) {
      if (neverWorked(row) || this.#active.has(keyOf(row))) return "no";
    }
    return Date.parse(row.createdAt ?? "") >= beforeMs ? "no" : "unread";
  }

  #sessionRowWorked(row: Row, keys: readonly string[], beforeMs: number): Worked | "skip" {
    const ticket = row.namedTicket ?? row.ticket;
    if (typeof ticket === "string" && keys.includes(ticket)) {
      const worked = this.#attemptWorked(row, beforeMs);
      if (worked === "yes" || worked === "unread") return worked;
    }
    if (!answeredOrSeen(row)) return "skip";
    if (Date.parse(row.createdAt ?? "") >= beforeMs) return "skip";
    // Only a fresh start without a ticket proves there is none; a resume without one says nothing.
    if (typeof ticket !== "string" && row.start?.resumeSessionId !== undefined) return "skip";
    return typeof ticket !== "string" && row.namedTicket !== null ? "unread" : "no";
  }

  /** Whether an earlier attempt for this conversation worked on these tickets. Undefined when no other attempt knows it. */
  public sessionWorkedOn(sessionId: string, { keys, beforeMs, attemptId }: EarlierStart): Worked | undefined {
    this.requireStorage();
    let known = false;
    let unread = false;
    for (const row of this.#rows.values()) {
      if (row.id === attemptId || ![row.start?.resumeSessionId, row.live?.sessionId, row.reply?.sessionId].includes(sessionId)) continue;
      const answer = this.#sessionRowWorked(row, keys, beforeMs);
      if (answer === "skip") continue;
      if (answer === "yes") return "yes";
      known = true;
      unread ||= answer === "unread";
    }
    if (unread) return "unread";
    return known ? "no" : undefined;
  }

  /** Whether an attempt got an agent working on these tickets before a start. One still active here isn't up yet. */
  public workedOn({ keys, beforeMs, attemptId }: EarlierStart): Worked {
    this.requireStorage();
    let unread = false;
    for (const row of this.#rows.values()) {
      const ticket = row.namedTicket ?? row.ticket;
      if (row.id === attemptId || typeof ticket !== "string" || !keys.includes(ticket)) continue;
      const answer = this.#attemptWorked(row, beforeMs);
      if (answer === "yes") return "yes";
      unread ||= answer === "unread";
    }
    return unread ? "unread" : "no";
  }

  private store(row: Row, saveLaunch?: () => void, required = false): void {
    const before = this.#rows.get(keyOf(row));
    const confirmed = before?.id === row.id && !answeredOrSeen(before) && answeredOrSeen(row);
    const save = () => this.database.prepare("INSERT INTO lane_attempts VALUES (?, ?) ON CONFLICT(request_id) DO UPDATE SET state = excluded.state")
      .run(row.request.requestId, JSON.stringify(row));
    if (saveLaunch === undefined || this.withLaunchStore(required, launches => retryBusyOnce(() => launches.transaction(() => {
      saveLaunch(); save(); return true;
    })), { refuseBusy: true }) !== true) this.useStorage(save);
    this.index(row);
    if (confirmed) this.#onProof?.(row.id, "started");
  }

  private requireStorage(): void {
    if (this.#writeFailed || this.#closed) throw new ReservationRefused("Lane reservation storage unavailable");
  }

  private deleteAbandonedHold(storageId: string): void {
    this.useStorage(() => this.database.prepare("DELETE FROM lane_attempts WHERE request_id = ?").run(storageId));
    this.#abandonedHolds.delete(storageId);
  }

  private useStorage<Result>(operation: () => Result): Result {
    this.requireStorage();
    try { return retryBusyOnce(operation); }
    catch (error) {
      if (isBusy(error)) throw new ReservationRefused("Lane reservation storage busy", { cause: error });
      this.#writeFailed = true;
      throw new ReservationRefused("Lane reservation storage unavailable", { cause: error });
    }
  }

  // A slot is every phase but done, and time frees none. An unseen start (create, start) needs evidence about it: no write, exit, revoke with an empty pane, its pane proved gone, a matching fence, Release or Forget; the roster lists only agents.
  // A live lane ends on a newer roster with its pane empty of agents (shell open or not) or holding only other known sessions (never for an onboarding claim), unless deferred.
  // Slots are also taken or freed by load, reserve, finish, closed, reconcileSettlement, settleAutoClose, reopenResumedRows, Release, Forget and the launches table.
  private index(row: Row): void {
    const { nodeId } = row.request;
    const requestId = keyOf(row);
    this.#rows.set(requestId, row);
    if (row.phase !== "start") this.#foregroundCredits.delete(row.id);
    const charged = this.#charged.get(nodeId) ?? new Set<string>();
    if (row.phase === "done") charged.delete(requestId);
    else charged.add(requestId);
    if (charged.size === 0) this.#charged.delete(nodeId);
    else this.#charged.set(nodeId, charged);
    if (row.phase === "create" || row.phase === "start" || (row.phase === "live" && row.reply === undefined)) this.#pendingRecovery.add(requestId);
    else this.#pendingRecovery.delete(requestId);
    this.syncEndedIndex(requestId, row);
  }

  private syncEndedIndex(requestId: string, row: Row): void {
    const previousKey = this.#endedSessionKeyByRow.get(requestId);
    const nextKey = endedSessionKey(row);
    if (previousKey === nextKey) return;
    if (previousKey !== undefined) {
      const bucket = this.#endedBySession.get(previousKey);
      bucket?.delete(requestId);
      if (bucket?.size === 0) this.#endedBySession.delete(previousKey);
      this.#endedSessionKeyByRow.delete(requestId);
    }
    if (nextKey !== undefined) {
      const bucket = this.#endedBySession.get(nextKey) ?? new Set<string>();
      bucket.add(requestId);
      this.#endedBySession.set(nextKey, bucket);
      this.#endedSessionKeyByRow.set(requestId, nextKey);
    }
  }

  public credits(nodeId: string): ReadonlyMap<string, string> {
    const credits = new Map<string, string>();
    if (this.#writeFailed) return credits;
    const observation = this.#observations.get(nodeId);
    if (observation === undefined) return credits;
    for (const requestId of this.#charged.get(nodeId) ?? []) {
      const row = this.#rows.get(requestId)!;
      const foreground = this.#foregroundCredits.get(row.id);
      if (row.phase === "start" && foreground?.observation === observation && foreground.isCurrent()) {
        credits.set(row.id, foreground.occurrenceId);
      }
      if (row.phase === "live" && row.live !== undefined && row.position?.sessionId === observation.position.sessionId
        && observation.agents.some((agent) => matchesLive(agent, row, observation.position))) {
        credits.set(row.id, row.live.occurrenceId);
      }
    }
    return credits;
  }

  public observe(nodeId: string, observation: Observation): void {
    if (this.#writeFailed) return;
    const generation = this.#launchGeneration?.(nodeId);
    if (generation !== undefined) {
      this.withLaunchStore(false, launches => { for (const agent of observation.agents) launches.observe(nodeId, generation, agent); });
    }
    const changed = this.#observations.get(nodeId) !== observation;
    this.#observations.set(nodeId, observation);
    for (const requestId of this.#charged.get(nodeId) ?? []) {
      let row = this.#rows.get(requestId)!;
      const { binding, phase } = row;
      if (binding === undefined || phase === "held") continue;
      const held = row.switch;
      row = this.followSwitch(row, observation);
      const matches = laneAgents(row, observation, row.switch?.sessionId ?? held?.sessionId);
      const live = matches.length === 1 ? matches[0] : undefined;
      const relisted = live === undefined ? this.relistedSessionless(row, observation) : undefined;
      if (relisted !== undefined) {
        this.store(relisted);
      } else if (live !== undefined) {
        this.recordLive(row, row, live, observation.position,
          launchMatches(live, row, observation) && this.decideOccurrence(row, row, live, "observation")?.save === true,
          undefined, row.launchOccurrence === null || row.placement !== undefined && this.#active.has(requestId));
      } else {
        this.settleUnlisted(row, observation, held);
      }
    }
    this.reopenResumedRows(nodeId, observation);
    if (changed && this.#pendingRecovery.size > 0) {
      if (this.#recovering) this.#recoveryRequested = true;
      else this.#refreshRecovery?.();
    }
  }

  /** A lane its switch held ends with its pane: the name and the place are free, also with no row to depart. */
  public paneClosed(nodeId: string, paneId: string, endedAt: string): void {
    if (this.#closed || this.#writeFailed) return;
    for (const requestId of this.#charged.get(nodeId) ?? []) {
      const row = this.#rows.get(requestId)!;
      if (row.switch === undefined || row.binding?.paneId !== paneId) continue;
      // The switch stays on the row: its conversation may be listed again, in another pane.
      this.store({ ...row, phase: "done", endedAt: row.endedAt ?? endedAt });
    }
  }

  /**
   * Saves which switch holds the lane and where that switch now has it: terminal and pane move, its ID
   * does not. A switch without a home pane ends the lane. A machine that cannot tell changes nothing.
   */
  private followSwitch(row: Row, { switches, agents, observedAt }: Observation): Row {
    const { binding } = row;
    if (row.phase !== "live" || binding === undefined || switches === undefined) return row;
    const session = row.switch?.sessionId ?? rowSessionOf(row);
    const open = switches.find((saved) => saved.id === row.switch?.id)
      ?? switches.find((saved) => saved.terminal_id === binding.terminalId && saved.session_id.toLowerCase() === session);
    let next: Row = { ...row };
    if (open === undefined) delete next.switch;
    else {
      const sessionId = open.session_id.toLowerCase();
      next.switch = { id: open.id, sessionId };
      next.binding = { ...binding, paneId: open.pane_id, terminalId: open.terminal_id };
      if (open.reason === "no-home-pane" && !agents.some((agent) => agent.away !== true && agent.sessionId?.toLowerCase() === sessionId)) {
        next = { ...next, phase: "done", endedAt: row.endedAt ?? observedAt ?? new Date().toISOString() };
      }
    }
    if (isDeepStrictEqual(next, row)) return row;
    this.store(next);
    return next;
  }

  /** Ends a lane whose agent no list carries, when its switch ended or the list proves it left. */
  private settleUnlisted(row: Row, observation: Observation, held: Row["switch"]): void {
    if (held !== undefined && row.switch === undefined) {
      // The switch ended without its conversation: the agent left, whether or not a list showed it go.
      this.store({ ...row, phase: "done", endedAt: row.endedAt ?? observation.observedAt ?? new Date().toISOString(), switch: held });
    } else if (this.departed(row, observation)) {
      this.store({ ...row, phase: "done" });
    }
  }

  private departed(row: Row, { agents, panes, deferred, position }: Observation): boolean {
    const { binding } = row;
    return row.phase === "live" && binding !== undefined
      && deferred?.has(binding.terminalId) !== true && row.switch === undefined
      // A claim outlives a new session in its pane: with no earlier session to compare, only an absent pane ends it.
      && provesManagedDeparture(agents, binding.paneId,
        row.onboarding === undefined ? row.live?.sessionId ?? row.start?.resumeSessionId : undefined,
        panes.has(binding.paneId))
      && row.position !== undefined && newerThan(position, row.position);
  }

  // A replaced control connection relists a sessionless lane under a new occurrence; counting follows it, the replay pin does not.
  private relistedSessionless(row: Row, { agents, position, deferred }: Observation): Row | undefined {
    const { binding, live, request } = row;
    if (row.phase !== "live" || binding === undefined || live === undefined || live.sessionId !== null || deferred?.has(binding.terminalId) === true || row.position === undefined || row.position.sessionId !== position.sessionId
      || !newerThan(position, row.position) || agents.some(agent => agent.occurrenceId === live.occurrenceId)) return undefined;
    const successors = agents.filter(agent => agent.paneId === binding.paneId && agent.agentId === binding.terminalId
      && agent.agentKind === request.kind && agent.agentName === request.name && agent.sessionId === null
      && agent.cairnAgentIdStatus !== "bound" && !this.occurrenceClaimed(row, agent));
    const [successor, another] = successors;
    if (successor === undefined || another !== undefined) return undefined;
    return { ...row, position, launchOccurrence: row.launchOccurrence === undefined ? live.occurrenceId : row.launchOccurrence,
      live: { ...live, occurrenceId: successor.occurrenceId } };
  }

  private reopenResumedRows(nodeId: string, observation: Observation): void {
    for (const agent of observation.agents) {
      const session = agent.sessionId?.trim().toLowerCase();
      // A kept row of an away agent is no sign that it came back.
      if (agent.away === true || session === undefined || session.length === 0) continue;
      const keys = this.#endedBySession.get(`${nodeId}\0${session}`);
      if (keys === undefined) continue;
      let matched: Row | undefined;
      for (const key of keys) {
        const row = this.#rows.get(key);
        // A lane its switch closed comes back wherever that conversation does.
        if (row?.binding !== undefined && (row.switch?.sessionId === session
          || row.binding.paneId === agent.paneId && row.binding.terminalId === agent.agentId)
          && !this.occurrenceClaimed(row, agent)) matched = row;
      }
      if (matched?.binding !== undefined) {
        const here = { ...matched, binding: { ...matched.binding, paneId: agent.paneId, terminalId: agent.agentId } };
        this.recordLive(matched, here, agent, observation.position, false, undefined, matched.launchOccurrence === null);
      }
    }
  }

  private recordLive(row: Row, updated: Row, live: AgentStateMessage, position: InventoryPosition,
    proved: boolean, onRecovered?: (reply: AgentSpawnedMessage) => void, activeObservation = false): void {
    const reply = row.reply ?? (proved ? recoveredReply(updated, live) : undefined);
    const binding = updated.binding;
    const rebound = binding !== undefined && binding.paneId === live.paneId && binding.terminalId !== live.agentId;
    // While the start's own answer is outstanding the answer decides; only a listing after it counts for the record.
    const answerOutstanding = this.#active.has(keyOf(row)) && !answeredOrSeen(row);
    if (row.phase === "live" && (answerOutstanding || row.live?.answerOutstanding !== true) && row.live?.occurrenceId === live.occurrenceId && row.live.sessionId === live.sessionId
      && row.live.cairnAgentId === live.cairnAgentId && row.position?.sessionId === position.sessionId
      && reply === row.reply && row === updated && row.endedAt === undefined && !rebound) return;
    if (reply !== undefined) onRecovered?.(reply);
    const launchOccurrence = pinnedOccurrence(row) ?? (activeObservation ? null : live.occurrenceId);
    // A Herdr restart gives the same pane and agent session a new terminal; follow it so terminal-keyed checks still match.
    const next: Row = { ...updated, phase: "live", position, launchOccurrence, liveAt: updated.liveAt ?? new Date().toISOString(),
      ...(rebound ? { binding: { ...binding, terminalId: live.agentId } } : {}), ...(reply === undefined ? {} : { reply }), live: {
      occurrenceId: live.occurrenceId, sessionId: live.sessionId, confirmed: true, ...(answerOutstanding ? { answerOutstanding } : {}),
      ...(live.cairnAgentId === undefined ? {} : { cairnAgentId: live.cairnAgentId }),
    } };
    delete next.endedAt;
    delete next.paneGone;
    const launch = this.readLaunch(row.id);
    const identity = live.cairnAgentIdStatus === "bound" ? live.cairnAgentId : reply?.cairnAgentId;
    this.store(next, launch?.generation !== this.#launchGeneration?.(row.request.nodeId) || launch === undefined
      ? undefined : () => this.launches.live(launch, live.paneId, live.agentId, identity ?? null));
  }

  private decideOccurrence(row: Row, updated: Row, live: AgentStateMessage | undefined,
    kind: "ready" | "receipt" | "observation"): Recovery | undefined {
    const key = keyOf(row);
    if (this.#rows.get(key) !== row || live === undefined
      || !this.isCurrentOccurrence(row, live) || this.occurrenceClaimed(row, live)) return undefined;
    const decision = decideStartReplay(updated, { kind: "present", occurrence: live }, { kind }, { active: this.#active.has(key) });
    if (decision.kind === "recover") return decision;
    if (decision.kind === "replay" && "reply" in decision && decision.occurrence !== undefined) {
      return { occurrence: decision.occurrence, save: false };
    }
    return undefined;
  }

  private isCurrentOccurrence(row: Row, live: AgentStateMessage): boolean {
    if (this.#liveFleet === undefined) return true;
    const inventory = this.#liveFleet(row.request.nodeId);
    return inventory !== undefined && inventory !== "stale" && inventory.agents.some(agent =>
      agent.occurrenceId === live.occurrenceId && agent.paneId === live.paneId && agent.agentId === live.agentId
      && agent.agentKind === live.agentKind && agent.sessionId === live.sessionId
      && agent.cairnAgentId === live.cairnAgentId && agent.cairnAgentIdStatus === live.cairnAgentIdStatus);
  }

  private occurrenceClaimed(row: Row, live: AgentStateMessage): boolean {
    return [...this.#charged.get(row.request.nodeId) ?? []].some(key => {
      const other = this.#rows.get(key)!;
      return other.id !== row.id && other.phase === "live" && other.live?.occurrenceId === live.occurrenceId;
    });
  }

  public endInventory(nodeId: string): void { this.#observations.delete(nodeId); }

  /** Whether the start this lane was bound to is one-shot. */
  public isOneShot(nodeId: string, lane: AgentStateMessage): boolean {
    const session = lane.sessionId?.toLowerCase();
    // A lane is told apart by what its start was bound to: a name can be reused or changed.
    return [...this.#charged.get(nodeId) ?? []].map(id => this.#rows.get(id)!).some(row => row.oneShot === true
      && (occurrenceOf(row) === lane.occurrenceId || sameLanePane(row, lane) || session !== undefined && rowSessionOf(row) === session));
  }

  public autoCloseAttempt(nodeId: string, lane: AgentStateMessage) {
    const charged = [...this.#charged.get(nodeId) ?? []].map(id => this.#rows.get(id)!);
    const session = lane.sessionId?.toLowerCase();
    if (!this.isOneShot(nodeId, lane)) return { kind: "not-one-shot" } as const;
    if (this.#closed || this.#writeFailed || session === undefined) return { kind: "missing-saved-row" } as const;
    const matches = charged.filter(row =>
      row.phase === "live" && row.endedAt === undefined
      && row.request.kind === lane.agentKind && rowSessionOf(row) === session
      && occurrenceOf(row) === lane.occurrenceId && sameLanePane(row, lane));
    const row = matches.length === 1 ? matches[0] : undefined;
    if (row === undefined) return { kind: "missing-saved-row" } as const;
    if (row.oneShot !== true) return { kind: "not-one-shot" } as const;
    if (!resumableLaneKind(row.request.kind)) return { kind: "unsupported-kind" } as const;
    const command = savedReopenCommand(row);
    if (command === undefined) return { kind: "not-reopenable" } as const;
    const permissionMode = row.reply?.permissionMode ?? row.replyFields?.permissionMode ?? "default";
    if (!isAgentPermissionMode(permissionMode)) return { kind: "invalid-saved-row" } as const;
    return { kind: "reopenable", key: keyOf(row), command, permissionMode } as const;
  }

  public closedLaneCommand({ nodeId, sessionId, occurrenceId }: Readonly<{ nodeId: string; sessionId: string; occurrenceId?: string | undefined }>): string | undefined {
    if (this.#closed || this.#writeFailed) return undefined;
    const matches = [...this.#rows.values()].filter(row => row.request.nodeId === nodeId && row.phase === "done" && row.endedAt !== undefined
      && rowSessionOf(row) === sessionId.toLowerCase()
      && (occurrenceId === undefined || row.live?.occurrenceId === occurrenceId || row.reply?.occurrenceId === occurrenceId));
    const match = matches.at(-1);
    return match === undefined ? undefined : savedReopenCommand(match);
  }

  public settleAutoClose(key: string, nodeId: string, occurrenceId: string): boolean {
    const row = this.#rows.get(key);
    if (this.#closed || this.#writeFailed || row?.request.nodeId !== nodeId
      || (row.phase !== "live" && row.phase !== "done")
      || (row.live?.occurrenceId ?? row.reply?.occurrenceId) !== occurrenceId) return false;
    return this.storeDeparture(row, row.endedAt ?? new Date().toISOString(), "done").ok;
  }

  /** Stamps close time on the matching attempt without ever failing the close or poisoning starts. */
  public recordClose(
    nodeId: string,
    departure: Readonly<{ agentId: string; paneId: string; occurrenceId: string; sessionId?: string | null }>,
    endedAt: string,
  ): Readonly<{ ok: true; updated: boolean }> | Readonly<{ ok: false; error: unknown }> {
    if (this.#closed || this.#writeFailed) {
      return { ok: false, error: new Error("Lane reservation storage unavailable") };
    }
    const match = this.findClosingRow(nodeId, departure);
    if (match === undefined) return { ok: true, updated: false };
    return this.storeDeparture(match, endedAt, match.phase);
  }

  private storeDeparture(row: Row, endedAt: string, phase: Row["phase"]): Readonly<{ ok: true; updated: true }> | Readonly<{ ok: false; error: unknown }> {
    try {
      retryBusyOnce(() => this.database.prepare("INSERT INTO lane_attempts VALUES (?, ?) ON CONFLICT(request_id) DO UPDATE SET state = excluded.state")
        .run(row.request.requestId, JSON.stringify({ ...row, phase, endedAt })));
    } catch (error: unknown) {
      return { ok: false, error };
    }
    // Update in place so an in-flight replay or recover keeps its reference match to the stored row.
    row.endedAt = endedAt;
    if (row.phase === phase) this.syncEndedIndex(keyOf(row), row);
    else { row.phase = phase; this.index(row); }
    return { ok: true, updated: true };
  }

  private findClosingRow(
    nodeId: string,
    departure: Readonly<{ agentId: string; paneId: string; occurrenceId: string; sessionId?: string | null }>,
  ): Row | undefined {
    const normalizedSession = departure.sessionId?.trim().toLowerCase();
    if (normalizedSession === undefined || normalizedSession.length === 0) return undefined;
    let best: { row: Row; score: number } | undefined;
    for (const row of this.#rows.values()) {
      if (row.request.nodeId !== nodeId || row.endedAt !== undefined
        || (row.phase !== "live" && row.phase !== "done")
        || row.failure !== undefined || row.refusal !== undefined) continue;
      const score = matchCloseScore(row, departure, normalizedSession);
      if (score > 0 && (best === undefined || score >= best.score)) best = { row, score };
    }
    return best?.row;
  }

  /** Read-only snapshot of attempts for listing recently closed lanes (never throws when closed). */
  public closedLaneCandidates(): readonly ClosedLaneCandidate[] {
    if (this.#closed) return [];
    const candidates: ClosedLaneCandidate[] = [];
    let order = 0;
    for (const row of this.#rows.values()) {
      order += 1;
      if (row.failure !== undefined || row.refusal !== undefined || row.operatorRelease !== undefined || row.fenced === true) continue;
      if (row.phase === "done" && row.endedAt === undefined && row.live === undefined && row.reply === undefined) continue;
      const sessionId = row.live?.sessionId ?? row.reply?.sessionId ?? row.start?.receipt?.result.sessionId ?? row.start?.resumeSessionId;
      candidates.push({
        name: row.request.name, machine: row.request.nodeId, kind: row.request.kind, phase: row.phase, order,
        workingDirectory: row.workingDirectory, endedAt: row.endedAt, sessionId,
        startedAt: row.liveAt ?? row.createdAt, occurrenceId: pinnedOccurrence(row),
        model: row.reply?.model ?? row.replyFields?.model, effort: row.reply?.effort ?? row.replyFields?.effort,
      });
    }
    return candidates;
  }

  public listStuckStarts(nodeId: string): AgentSpawnStuckListedMessage["starts"] {
    this.requireStorage();
    const visible = this.credits(nodeId);
    const reservations = [...this.#charged.get(nodeId) ?? []].flatMap((key) => {
      const row = this.#rows.get(key)!;
      if (visible.has(row.id) || !this.canReleaseRow(key, row)) return [];
      return [this.listedStart(row)];
    });
    for (const row of this.#rows.values()) {
      if (row.request.nodeId === nodeId && row.paneGone !== undefined && Date.now() - Date.parse(row.paneGone.at) < SETTLED_LISTED_MS) {
        reservations.push({ ...this.listedStart(row), settled: true });
      }
    }
    const listed = new Set(reservations.map(row => row.startAttemptId));
    return [...reservations, ...(this.withLaunchStore(false, launches => launches.held(nodeId)) ?? []).flatMap(launch => {
      const releasable = this.releasableLaunch(launch);
      // An ended launch that cannot be released yet still occupies the slot.
      if (listed.has(launch.id) || (!releasable && launch.phase !== "ended")) return [];
      return [{ startAttemptId: launch.id, name: launch.name,
        ...(launch.paneId === null ? {} : { paneId: launch.paneId }), ...(releasable ? {} : { held: true }) }];
    })];
  }

  /** The starts for this ticket that may still become a lane, on every machine. */
  public openStartsForTicket(ticket: string): OpenTicketStarts {
    this.requireStorage();
    const starts: OpenTicketStart[] = [];
    let ticketNotRecorded = 0;
    // A claimed start has no row until its machine is chosen and checked.
    for (const [key, claimed] of this.#active) {
      if (claimed.ticket === ticket && !this.#rows.has(key)) {
        starts.push({ name: claimed.name, machine: claimed.machine, since: claimed.since, state: "sending" });
      }
    }
    for (const key of [...this.#charged.values()].flatMap(keys => [...keys])) {
      const row = this.#rows.get(key)!;
      if (row.phase !== "held" && !awaitsConfirmation(row)) continue;
      if (row.ticket === undefined) ticketNotRecorded += 1;
      if (row.ticket !== ticket) continue;
      const start = { name: row.request.name, machine: row.request.nodeId, since: row.createdAt };
      starts.push(this.#active.has(key) ? { ...start, state: "sending" }
        : { ...start, state: "unconfirmed", reason: this.unconfirmedReason(row) });
    }
    return { starts, ticketNotRecorded };
  }

  /** The machine of each open start that named no ticket, as a resume never does; null while no machine is chosen. */
  public openStartsWithoutTicket(): readonly (string | null)[] {
    this.requireStorage();
    const claimed = [...this.#active].filter(([key, { ticket }]) => ticket === null && !this.#rows.has(key)).map(([, { machine }]) => machine ?? null);
    const saved = [...this.#charged.values()].flatMap(keys => [...keys]).map(key => this.#rows.get(key)!)
      .filter(row => row.ticket === null && (row.phase === "held" || awaitsConfirmation(row)));
    return [...claimed, ...saved.map(row => row.request.nodeId)];
  }

  private listedStart(row: Row): AgentSpawnStuckListedMessage["starts"][number] {
    const reason = paneGoneText(row) ?? this.unconfirmedReason(row);
    return { startAttemptId: row.id, name: row.request.name,
      ...(row.binding === undefined ? {} : { paneId: row.binding.paneId }),
      ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }), ...(row.liveAt === undefined ? {} : { liveAt: row.liveAt }),
      ...(reason === undefined ? {} : { reason }) };
  }

  private canReleaseRow(key: string, row: Row): row is Row & { phase: "create" | "start" | "live" } {
    return !this.#active.has(key) && (row.phase === "create" || row.phase === "start"
      || (row.phase === "live" && (this.observedUncredited(row))));
  }

  // No inventory, or a deferred terminal, says nothing about the lane, so only a current observation can call it stuck.
  private observedUncredited(row: Row): boolean {
    const observation = this.#observations.get(row.request.nodeId);
    return observation !== undefined && row.binding !== undefined && row.switch === undefined
      && observation.deferred?.has(row.binding.terminalId) !== true
      && !this.credits(row.request.nodeId).has(row.id);
  }

  private releasableStart(nodeId: string, attemptId: string) {
    this.requireStorage();
    for (const key of this.#charged.get(nodeId) ?? []) {
      const row = this.#rows.get(key)!;
      if (row.id === attemptId && this.canReleaseRow(key, row)) {
        return { row, phase: row.phase };
      }
    }
    return undefined;
  }

  /** A settled start holds nothing, so there is nothing to release. */
  public startEnded(nodeId: string, attemptId: string): boolean {
    return [...this.#rows.values()].some(row => row.id === attemptId && row.request.nodeId === nodeId && paneGoneText(row) !== undefined);
  }

  public previewStartRelease(nodeId: string, attemptId: string): AgentSpawnReleaseResultMessage["reservation"] {
    const target = this.releasableStart(nodeId, attemptId);
    if (target === undefined) {
      const launch = this.launchForRelease(nodeId, attemptId);
      if (launch === undefined || !this.releasableLaunch(launch)) return undefined;
      return { name: launch.name, kind: launch.kind, phase: launch.paneId === null ? "create" : "start",
        ...(launch.paneId === null ? {} : { paneId: launch.paneId }) };
    }
    const { row, phase } = target;
    return { name: row.request.name, kind: row.request.kind, phase,
      ...(row.binding === undefined ? {} : { paneId: row.binding.paneId }) };
  }

  private readLaunch(id: string, required = false, options?: { refuseBusy: true }) {
    return this.withLaunchStore(required, launches => retryBusyOnce(() => launches.read(id)), options);
  }

  public launchForRelease(nodeId: string, attemptId: string) {
    const launch = this.readLaunch(attemptId, false, { refuseBusy: true });
    return launch?.nodeId === nodeId ? launch : undefined;
  }

  private retiredLaunch(launch: NonNullable<ReturnType<Launches["read"]>>): boolean {
    const current = this.#launchGeneration?.(launch.nodeId);
    return launch.phase === "ended" && current !== undefined && current !== launch.generation;
  }

  private releasableLaunch(launch: NonNullable<ReturnType<Launches["read"]>>): boolean {
    return launch.held === 1 && (launch.phase === "uncertain" || this.retiredLaunch(launch));
  }

  public releaseStart(nodeId: string, attemptId: string, operator: string, check?: ReleaseCheck): boolean {
    const target = this.releasableStart(nodeId, attemptId);
    const launch = this.launchForRelease(nodeId, attemptId);
    const retired = launch !== undefined && this.retiredLaunch(launch);
    const waiting = launch !== undefined && (JSON.parse(launch.record) as AgentLaunchRecord).waitingStart !== undefined;
    if ((target?.row.managementLaunch === true && launch === undefined) || (launch !== undefined && check === undefined)) return false;
    const paneId = target?.row.binding?.paneId ?? launch?.paneId ?? undefined;
    const fleet = this.#liveFleet?.(nodeId) ?? this.#observations.get(nodeId);
    if (check?.pane === "live" || ((!retired || waiting) && paneId !== undefined && fleet !== undefined && fleet !== "stale"
      && fleet.agents.some(agent => agent.paneId === paneId))) return false;
    if (check !== undefined && (check.paneId !== paneId || check.generation !== launch?.generation)) return false;
    if (launch?.management === 1 && check?.operatorConfirmed !== true) return false;
    const endLaunch = launch === undefined ? undefined : () => {
      const proofGeneration = check?.proofGeneration ?? check?.generation;
      const provenGone = launch.terminalId !== null && check?.pane === "missing" && proofGeneration !== undefined
        && proofGeneration === this.#launchGeneration?.(nodeId);
      const clearSlot = waiting ? provenGone : retired || launch.armed === 0 || (check?.pane === "missing" && launch.generation === this.#launchGeneration?.(nodeId));
      if (!this.launches.end(launch, paneId ?? null, clearSlot)) throw new ReservationRefused("Launch changed");
    };
    if (target !== undefined) this.recordRelease(target.row, operator, undefined, endLaunch, launch?.management === 1);
    else if (endLaunch !== undefined && launch !== undefined && this.releasableLaunch(launch)) this.withLaunchStore(true, endLaunch);
    else return false;
    return true;
  }

  /** The operator's way out when a machine never comes back: the attempts stay as they are, without their claim. */
  public releaseOnboardingClaim(repository: string): number {
    this.requireStorage();
    let freed = 0;
    for (const row of this.#rows.values()) {
      if (row.phase === "done" || row.onboarding?.repository !== repository) continue;
      const { onboarding, ...unclaimed } = row;
      void onboarding;
      this.store(unclaimed);
      freed += 1;
    }
    return freed;
  }

  public unconfirmedStart(row: AttributedAgentStateMessage): UnconfirmedStart | undefined {
    this.requireStorage();
    const { nodeId, message } = row;
    const open = [...this.#charged.get(nodeId) ?? []]
      .map(key => this.#rows.get(key)!)
      .filter(record => matchesBoundPane(record, message));
    if (open.length !== 1) return undefined;
    const record = open[0]!;
    if ((record.phase !== "start" && record.phase !== "live")
      || record.operatorRelease !== undefined || record.fenced === true
      || record.paneGone !== undefined || record.exited !== undefined
      || knownFailure(record) !== undefined || record.failure !== undefined
      || record.start?.resumeSessionId !== undefined
      || message.sessionId !== null || recordHasConversation(record)
      || message.agentKind !== record.request.kind
      || record.start?.predecessor === message.occurrenceId) return undefined;
    const listedName = message.agentName ?? message.restoredName;
    if (listedName !== undefined && listedName !== record.request.name) return undefined;
    if (record.phase === "start") {
      const pinned = pinnedOccurrence(record);
      if (pinned !== undefined && pinned !== message.occurrenceId) return undefined;
      if (listedName === undefined && pinned !== message.occurrenceId
        && !this.hasCurrentForeground(nodeId, record.id, message.occurrenceId)) return undefined;
    } else if (record.live?.occurrenceId !== message.occurrenceId) return undefined;
    const ungrouped = record.reply?.groupingStatus === "ungrouped"
      || record.start?.receipt?.result.groupingStatus === "ungrouped";
    const parentRef = ungrouped ? undefined : record.reply?.parentRef ?? record.replyFields?.parentRef;
    const parentAgentId = ungrouped ? null : record.reply?.parentAgentId ?? record.replyFields?.parentAgentId ?? null;
    const role = record.reply?.role ?? record.replyFields?.role;
    const cairnAgentId = record.reply?.cairnAgentId ?? record.start?.cairnAgentId ?? undefined;
    return {
      name: record.request.name,
      parentAgentId,
      ...(role === undefined ? {} : { role }),
      ...(parentRef === undefined ? {} : { parentRef }),
      ...(cairnAgentId === undefined ? {} : { cairnAgentId }),
    };
  }

  private hasCurrentForeground(nodeId: string, id: string, occurrenceId: string): boolean {
    const observation = this.#observations.get(nodeId);
    const foreground = this.#foregroundCredits.get(id);
    return observation !== undefined && foreground?.observation === observation
      && foreground.isCurrent() && foreground.occurrenceId === occurrenceId;
  }

  public prepareForget({ nodeId, paneId, agentId, occurrenceId }: AgentForgetMessage, operator: string): (() => void) | undefined {
    const matches = (row: Row): boolean => {
      const occurrence = pinnedOccurrence(row);
      return row.operatorRelease === undefined && matchesBoundPane(row, { paneId, agentId })
        && row.managementLaunch !== true && this.readLaunch(row.id, false, { refuseBusy: true })?.management !== 1
        && row.start?.predecessor !== occurrenceId && (occurrence === undefined || occurrence === occurrenceId)
        && (row.phase === "create" || row.phase === "start"
          || (row.phase === "live" && row.live?.occurrenceId === occurrenceId && row.live.sessionId === null));
    };
    const candidates = [...this.#charged.get(nodeId) ?? []].filter(key => matches(this.#rows.get(key)!));
    const key = candidates.length === 1 ? candidates[0] : undefined;
    if (key === undefined) return undefined;
    const id = this.#rows.get(key)!.id;
    // A pane can be reused while Forget waits for the connector.
    return () => {
      const current = this.#rows.get(key);
      if (current?.id === id && matches(current)) this.recordRelease(current, operator);
    };
  }

  private recordRelease(row: Row, operator: string, legacyCleanup?: true, endLaunch?: () => void, required = false): void {
    this.store({ ...row, phase: "done", operatorRelease: { by: operator, at: new Date().toISOString(), ...(legacyCleanup === true ? { legacyCleanup } : {}) },
      refusal: row.refusal ?? row.failure?.reason ?? START_RELEASED_REASON }, endLaunch, required);
  }

  public async recover(read: (row: Readonly<Row>) => Promise<RecoveredAttempt | undefined>): Promise<void> {
    if (this.#recovering || this.#closed || this.#writeFailed) return;
    this.#recovering = true;
    try {
      const pending = [...this.#pendingRecovery].slice(0, 16);
      for (const requestId of pending) {
        if (!this.#pendingRecovery.delete(requestId)) continue;
        this.#pendingRecovery.add(requestId);
        if (this.#active.has(requestId)) continue;
        const row = this.#rows.get(requestId)!;
        const observation = this.#observations.get(row.request.nodeId);
        const proof = await read(row);
        if (this.#closed) return;
        if (this.#rows.get(requestId) !== row || proof?.isCurrent?.() === false || proof === undefined) continue;
        this.reconcile(row, proof, observation);
      }
    } finally {
      this.#recovering = false;
      if (this.#recoveryRequested) {
        this.#recoveryRequested = false;
        this.#refreshRecovery?.();
      }
    }
  }

  private terminalSettlementProof(
    row: Row,
    proof: RecoveredAttempt,
    outcome: Extract<StartAttemptActionResult, { kind: "bound" }>,
    settlement: ManagedStartSettlement | undefined,
  ): ReplayProof | undefined {
    if (settlement?.kind === "model-mismatch") {
      if (settlementProvesAgentGone(settlement, row.id)) {
        return outcome.start !== "consumed" ? { kind: "conflict" }
          : { kind: "terminal", failure: { kind: "exited", reason: geminiModelMismatchLine(settlement.requestedModel, settlement.actualModel, true) },
            ...(outcome.receipt === undefined ? {} : { receipt: outcome.receipt }) };
      }
      if (proof.paneGone === true && row.phase === "start" && outcome.start === "consumed" && sameBinding(row.binding, outcome.pane)) {
        return { kind: "terminal", failure: { kind: "pane-gone", reason: PANE_GONE_REASON } };
      }
      // Still running: never fall through to positiveStartProof, and hold the reservation until gone.
      return { kind: "conflict" };
    }
    if (outcome.settlement?.kind === "ready" && outcome.settlement.process === "exited") {
      return settlement === undefined || outcome.start !== "consumed" ? { kind: "conflict" }
        : { kind: "terminal", failure: { kind: "exited", reason: "Agent exited after starting" },
          ...(outcome.receipt === undefined ? {} : { receipt: outcome.receipt }) };
    }
    return undefined;
  }

  private settlementProof(row: Row, proof: RecoveredAttempt): ReplayProof | undefined {
    const { outcome } = proof;
    if (proof.isCurrent?.() !== true) return unversionedRelease(row, proof);
    if (receiptConflict(row, outcome)) return { kind: "conflict" };
    const refusal = reportedRefusal(outcome);
    if (outcome.kind === "revoked" && row.binding === undefined) {
      return { kind: "terminal", failure: { kind: "no-write", reason: refusal ?? "Start revoked before launch" } };
    }
    if (outcome.kind !== "bound" || row.binding !== undefined && !sameBinding(row.binding, outcome.pane)) return undefined;
    const settlement = ownSettlement(row, outcome);
    const terminal = this.terminalSettlementProof(row, proof, outcome, settlement);
    if (terminal !== undefined) return terminal;
    if (settlement?.kind === "no-write" || outcome.start === "revoked" && proof.startRevokedAndPaneEmpty === true) {
      return { kind: "terminal", failure: { kind: "no-write", reason: refusal ?? "Start stopped before launch" } };
    }
    if (settlement?.kind === "fenced" && outcome.start === "consumed") return { kind: "fence" };
    if (proof.paneGone === true && row.phase === "start" && outcome.start === "consumed"
      && (outcome.settlement === undefined || (settlement?.kind === "ready" && settlement.process === "running"))
      && sameBinding(row.binding, outcome.pane)) {
      return { kind: "terminal", failure: { kind: "pane-gone", reason: PANE_GONE_REASON } };
    }
    return positiveStartProof(row, outcome);
  }

  private reconcile(row: Row, proof: RecoveredAttempt, observed?: Observation,
    onRecovered?: (reply: AgentSpawnedMessage) => void, onFailure?: (failure: StartFailure) => void,
    terminal = this.settlementProof(row, proof)): void {
    const { outcome, isCurrent } = proof;
    if (isCurrent?.() === false || row.operatorRelease !== undefined) return;
    const launch = this.readLaunch(row.id);
    if (row.managementLaunch === true && launch === undefined) return;
    if (launch !== undefined && (proof.launch?.id !== launch.id || proof.launch.nodeId !== launch.nodeId
      || proof.launch.generation !== launch.generation || launch.generation !== this.#launchGeneration?.(launch.nodeId))) return;
    if (terminal !== undefined && terminal.kind !== "ready" && terminal.kind !== "foreground") {
      this.reconcileSettlement(row, outcome, terminal, onFailure);
      return;
    }
    if (outcome.kind !== "bound" || row.phase === "done") return;
    const binding = row.binding ?? outcome.pane;
    if (!sameBinding(binding, outcome.pane)) return;
    this.#foregroundCredits.delete(row.id);
    const refusal = reportedRefusal(outcome);
    if (row.start === undefined || outcome.receipt === undefined) {
      if (row.binding === undefined || refusal !== undefined && refusal !== row.refusal) {
        this.store({ ...row, binding, ...(refusal === undefined ? {} : { refusal }) });
      }
      return;
    }
    const updated = withReceipt(row, binding, outcome.receipt);
    if (updated === undefined) return;
    const settlement = isCurrent?.() === true ? ownSettlement(row, outcome) : undefined;
    this.reconcileOccurrence(row, updated, binding, observed, settlement, outcome.foreground, isCurrent, onRecovered);
  }

  private recordUnendedMismatchCause(row: Row, outcome: StartAttemptActionResult): void {
    if (outcome.kind !== "bound") return;
    const settlement = ownSettlement(row, outcome);
    if (settlement?.kind !== "model-mismatch" || settlementProvesAgentGone(settlement, row.id)) return;
    const line = geminiModelMismatchLine(settlement.requestedModel, settlement.actualModel, false, outcome.pane.paneId);
    if (row.cause !== line || row.binding === undefined) {
      this.store({ ...row, binding: row.binding ?? outcome.pane, cause: line });
    }
  }

  private reconcileSettlement(row: Row, outcome: StartAttemptActionResult, proof: ReplayProof,
    onFailure?: (failure: StartFailure) => void): void {
    const decision = decideStartReplay(row, this.replayFleet(row), proof);
    const failure = decision.kind === "replay" && "failure" in decision ? decision.failure : undefined;
    if (failure === undefined && decision.kind !== "released") {
      this.recordUnendedMismatchCause(row, outcome);
      return;
    }
    if (failure !== undefined) onFailure?.(failure);
    const refusal = reportedRefusal(outcome);
    const launch = this.readLaunch(row.id);
    const endLaunch = launch !== undefined && launch.generation === this.#launchGeneration?.(row.request.nodeId)
      && (outcome.kind === "bound" ? launch.paneId === outcome.pane.paneId : launch.paneId === null)
      ? () => { this.launches.end(launch, launch.paneId, true); } : undefined;
    this.#foregroundCredits.delete(row.id);
    this.store({ ...row, phase: "done",
      ...(decision.kind === "released" && decision.cause === "fence" ? { fenced: true } : {}),
      ...(outcome.kind === "bound" ? { binding: row.binding ?? outcome.pane } : {}),
      ...(refusal === undefined ? {} : { refusal }),
      ...settlementOutcomeFields(row, failure) }, endLaunch);
    // Said here and not read back from the row: only a managed attempt saves its failure.
    this.proveFailure(row.id, failure);
  }

  private proveFailure(attemptId: string, failure: StartFailure | undefined): void {
    if (failure !== undefined) this.#onProof?.(attemptId, proofOfFailure(failure));
  }

  private reconcileOccurrence(row: Row, updated: Row, binding: WorkspaceCreateActionResult,
    observed: Observation | undefined, settlement: ManagedStartSettlement | undefined,
    foreground: ManagedStartForeground | undefined, isCurrent: RecoveredAttempt["isCurrent"],
    onRecovered?: (reply: AgentSpawnedMessage) => void): void {
    if (observed !== undefined && isCurrent?.() === true) {
      const live = this.recoveryOccurrence(row, updated, binding, observed, settlement);
      if (live !== undefined) {
        this.recordLive(row, updated, live.occurrence, observed.position, live.save, onRecovered);
        return;
      }
      if (foreground !== undefined && this.#observations.get(row.request.nodeId) === observed) {
        const occurrenceId = foregroundOccurrence(row, binding, observed, foreground);
        if (occurrenceId !== undefined) this.#foregroundCredits.set(row.id, { observation: observed, occurrenceId, isCurrent });
      }
    }
    if (updated !== row) this.store(updated);
  }

  private recoveryOccurrence(row: Row, updated: Row, binding: WorkspaceCreateActionResult,
    observed: Observation, settlement: ManagedStartSettlement | undefined): Recovery | undefined {
    if (this.#observations.get(row.request.nodeId) !== observed || updated.start?.receipt === undefined) return undefined;
    const ready = settlement?.kind === "ready" && settlement.process === "running"
      ? this.readyOccurrence(updated, binding, observed, settlement) : undefined;
    if (ready !== undefined) {
      const live = this.decideOccurrence(row, updated, ready, "ready");
      return live === undefined ? undefined : { ...live, occurrence: { ...live.occurrence, inputReady: true } };
    }
    if (settlement?.kind === "ready" || settlement?.kind === "model-mismatch" || updated.start.acknowledged !== true) return undefined;
    const matches = observed.agents.filter(agent => launchMatches(agent, updated, observed));
    return this.decideOccurrence(row, updated, matches.length === 1 ? matches[0] : undefined, "receipt");
  }

  private readyOccurrence(row: Row, binding: WorkspaceCreateActionResult, observation: Observation,
    proof: Extract<ManagedStartSettlement, { process: "running" }>): AgentStateMessage | undefined {
    const raw = observation.readyRows?.get(binding.paneId);
    if (raw === undefined || !rowMatchesReadySettlement(raw, binding, proof, row.request, false)) return undefined;
    const matches = observation.agents.filter(agent => agent.paneId === binding.paneId && agent.agentId === binding.terminalId
      && agent.agentKind === row.request.kind && agent.sessionId === raw.sessionId);
    return matches.length === 1 ? matches[0] : undefined;
  }

  public close(): void { this.#closed = true; this.database.close(); }
}

/**
 * Whether a feed row is the one a connector's ready settlement proves: the bound pane's terminal and workspace, the
 * requested kind, exactly the settlement's sequence and its name. A pinned Claude profile never qualifies this way.
 * With `nameRequired`, the settlement must carry the requested name; otherwise an unnamed row is allowed too.
 */
export function rowMatchesReadySettlement(
  raw: Readonly<{ kind: string; name: string | null; sequence: number | undefined; terminalId: string; workspaceId: string }>,
  binding: Readonly<{ terminalId: string; workspaceId: string; claudeProfilePinned?: boolean | undefined }>,
  proof: Readonly<{ sequence: number; name: string | null }>,
  request: Readonly<{ kind: string; name: string }>,
  nameRequired: boolean,
): boolean {
  if (binding.claudeProfilePinned === true || raw.terminalId !== binding.terminalId || raw.workspaceId !== binding.workspaceId
    || raw.kind !== request.kind || raw.sequence === undefined || !Number.isFinite(raw.sequence) || raw.sequence !== proof.sequence
    || raw.name !== proof.name) return false;
  return nameRequired ? proof.name === request.name : raw.name === null || raw.name === request.name;
}

function awaitsConfirmation(row: Pick<Row, "reply" | "phase">): boolean {
  return row.reply === undefined && (row.phase === "create" || row.phase === "start");
}

// A settled start can never succeed, so its repeat reads as any other settled one.
function paneGoneText(row: Pick<Row, "reply" | "paneGone" | "cause" | "refusal">): string | undefined {
  return row.reply === undefined && row.paneGone !== undefined ? row.cause ?? row.refusal ?? PANE_GONE_REASON : undefined;
}

function replayFacts(row: Row, browser: boolean, recovered?: AgentSpawnedMessage, verified?: StartFailure, reason?: string) {
  const { nodeId } = row.request;
  const reply = row.reply ?? (browser ? recovered : undefined);
  const failure = browser && reply === undefined ? knownFailure(row) ?? verified : undefined;
  // The CLI reads a refusal as settled and offers a new lane name, so an unconfirmed start carries only its reason.
  const refusal = reason !== undefined ? undefined
    : paneGoneText(row) ?? row.refusal ?? row.failure?.reason ?? (row.phase === "done" && reply === undefined ? "Start no longer pending" : undefined);
  const dispatch = row.failure?.reason === refusal ? row.failure?.dispatch : undefined;
  const ended = paneGoneText(row) !== undefined || row.failure?.kind === "exited"
    || (!browser && reply === undefined && row.failure?.kind === "no-write");
  return { nodeId, ...(reply === undefined ? {} : { reply }),
    ...(refusal === undefined ? {} : { refusal }), ...(dispatch === undefined ? {} : { dispatch }),
    ...(failure === undefined ? {} : { failure }), ...(reason === undefined ? {} : { reason }),
    ...(ended ? { ended: true as const } : {}) };
}

function positiveStartProof(row: Row, outcome: Extract<StartAttemptActionResult, { kind: "bound" }>): ReplayProof | undefined {
  const settlement = ownSettlement(row, outcome);
  if (settlement?.kind === "ready" && settlement.process === "running") return { kind: "ready" };
  const foreground = outcome.foreground;
  if (outcome.start === "consumed" && sameBinding(row.binding, outcome.pane) && foreground?.kind === row.request.kind
    && (foreground.name === null || foreground.name === row.request.name)) return { kind: "foreground" };
  return undefined;
}

function sameBinding(binding: WorkspaceCreateActionResult | undefined, pane: WorkspaceCreateActionResult): boolean {
  return binding?.terminalId === pane.terminalId && binding.paneId === pane.paneId && binding.workspaceId === pane.workspaceId;
}

function ownSettlement(row: Row, outcome: Extract<StartAttemptActionResult, { kind: "bound" }>): ManagedStartSettlement | undefined {
  return outcome.settlement?.attemptId === row.id ? outcome.settlement : undefined;
}

function unversionedRelease(row: Row, proof: RecoveredAttempt): ReplayProof | undefined {
  const { outcome } = proof;
  if (proof.isCurrent?.() === false) return undefined;
  if (outcome.kind === "revoked" && row.binding === undefined) return { kind: "release" };
  if (outcome.kind === "bound" && outcome.start === "revoked" && proof.startRevokedAndPaneEmpty === true
    && (row.binding === undefined || sameBinding(row.binding, outcome.pane))) return { kind: "release" };
  return undefined;
}

function reportedRefusal(outcome: StartAttemptActionResult): string | undefined {
  return "refusal" in outcome && outcome.refusal !== undefined ? `Start refused (${outcome.refusal})` : undefined;
}

function foregroundOccurrence(row: Row, binding: WorkspaceCreateActionResult, observation: Observation, proof: ManagedStartForeground) {
  if (row.phase !== "start") return undefined;
  const raw = observation.foregrounds?.get(binding.paneId);
  if (raw?.workspaceId !== binding.workspaceId || raw.terminalId !== binding.terminalId
    || raw.kind !== row.request.kind || raw.kind !== proof.kind || raw.name !== proof.name
    || (raw.name !== null && raw.name !== row.request.name) || raw.sequence !== proof.sequence) return undefined;
  return observation.agents.find(agent => agent.paneId === binding.paneId && agent.agentId === binding.terminalId
    && agent.sessionId === null && agent.occurrenceId !== row.start?.predecessor)?.occurrenceId;
}

function usableLimit(limit: number | undefined): limit is number {
  return limit !== undefined && Number.isSafeInteger(limit) && limit >= 0;
}

function effectiveLimit(policy: ReservationPolicy, nodeId: string): number | undefined {
  const hasCeiling = Object.hasOwn(policy.ceilings, nodeId);
  const ceiling = hasCeiling ? policy.ceilings[nodeId] : undefined;
  if (hasCeiling && !usableLimit(ceiling)) return undefined;
  if (policy.mode === undefined || policy.mode === "configured") return ceiling;
  if (policy.mode !== "measured") return undefined;
  const measured = policy.measuredLimit(nodeId);
  return usableLimit(measured) ? Math.min(measured, ceiling ?? measured) : undefined;
}

// Without a claim the digest is the one saved attempts already carry.
function admissionDigest({ admissionPayload, onboarding }: AdmissionCaller, request: Omit<Request, "nodeId">): string {
  const payload = admissionPayload ?? request;
  return hash(JSON.stringify(onboarding === undefined ? payload : [payload, onboarding.repository, onboarding.newestPullRequest]));
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function newerThan(position: InventoryPosition, earlier: InventoryPosition): boolean {
  return position.sessionId !== earlier.sessionId || position.sequence > earlier.sequence;
}

function rowSessionOf(row: Row): string | undefined {
  const session = row.live?.sessionId ?? row.reply?.sessionId ?? row.start?.receipt?.result.sessionId ?? row.start?.resumeSessionId;
  const trimmed = typeof session === "string" ? session.trim().toLowerCase() : undefined;
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function occurrenceOf(row: Row): string | undefined {
  return row.live?.occurrenceId ?? row.reply?.occurrenceId;
}

function matchesBoundPane(row: Row, target: Readonly<{ paneId: string; agentId: string }>): boolean {
  return row.binding?.paneId === target.paneId && row.binding.terminalId === target.agentId;
}

function recordHasConversation(record: Row): boolean {
  return record.live?.sessionId != null
    || record.reply?.sessionId != null
    || record.start?.resumeSessionId !== undefined
    || record.start?.receipt?.result.sessionId != null
    || record.switch !== undefined;
}

function sameLanePane(row: Row, lane: AgentStateMessage): boolean {
  return row.binding?.paneId === lane.paneId && row.binding.terminalId === lane.agentId
    || row.reply?.paneId === lane.paneId && row.reply.agentId === lane.agentId;
}

function savedReopenCommand(row: Row): string | undefined {
  const { name, nodeId, kind } = row.request;
  if (isManagedLaneRow(row) || row.failure !== undefined || row.refusal !== undefined
    || row.operatorRelease !== undefined || row.fenced === true
    || !resumableLaneKind(kind)
    || !isValidAgentName(name) || !isGatewayKeyNodeId(nodeId) || !isResumeSessionId(rowSessionOf(row))
    || typeof row.workingDirectory !== "string" || row.workingDirectory.trim().length === 0) return undefined;
  return `cairn lane reopen ${name} --machine ${nodeId} --brief <file>`;
}

function resumableLaneKind(kind: string): boolean {
  const supported = supportedAgentKindFor(kind);
  return supported === "claude" || supported === "codex" || supported === "gemini";
}

function endedSessionKey(row: Row): string | undefined {
  if (row.phase !== "done" || row.endedAt === undefined || row.binding === undefined
    || row.failure !== undefined || row.refusal !== undefined || row.operatorRelease !== undefined || row.fenced === true) {
    return undefined;
  }
  const session = rowSessionOf(row);
  return session === undefined ? undefined : `${row.request.nodeId}\0${session}`;
}

function matchCloseScore(
  row: Row,
  departure: Readonly<{ agentId: string; paneId: string; occurrenceId: string; sessionId?: string | null }>,
  normalizedSession: string,
): number {
  if (rowSessionOf(row) !== normalizedSession) return 0;
  const occurrenceMatch = row.live?.occurrenceId === departure.occurrenceId
    || row.reply?.occurrenceId === departure.occurrenceId
    || row.launchOccurrence === departure.occurrenceId;
  const bindingMatch = (row.binding?.paneId === departure.paneId && row.binding.terminalId === departure.agentId)
    || (row.reply?.paneId === departure.paneId && row.reply.agentId === departure.agentId);
  return 1 + (row.phase === "live" ? 8 : 0) + (occurrenceMatch ? 4 : 0) + (bindingMatch ? 2 : 0);
}

/** The listed agents that are this lane's; a switch allows only the conversation it was saved for. */
function laneAgents(row: Row, observation: Observation, conversation: string | undefined): AgentStateMessage[] {
  const { phase, start } = row;
  return observation.agents.filter((agent) => (phase === "live" && matchesLive(agent, row, observation.position)
      && (conversation === undefined || agent.sessionId?.toLowerCase() === conversation))
    || (phase === "start" && start !== undefined && launchMatches(agent, row, observation)));
}

function matchesLive(agent: AgentStateMessage, row: Row, position: InventoryPosition): boolean {
  const { binding, live } = row;
  const sessionId = live?.sessionId ?? row.start?.resumeSessionId;
  const cairnAgentId = live?.cairnAgentId ?? row.reply?.cairnAgentId ?? row.start?.cairnAgentId;
  if (binding === undefined || live === undefined || agent.paneId !== binding.paneId) return false;
  if (sessionId != null && sessionId === agent.sessionId) return true;
  return agent.agentId === binding.terminalId && ((row.position?.sessionId === position.sessionId && agent.occurrenceId === live.occurrenceId)
      || (cairnAgentId != null && cairnAgentId === agent.cairnAgentId && agent.cairnAgentIdStatus === "bound"));
}

function withReceipt(row: Row, binding: WorkspaceCreateActionResult, receipt: StartResultReceipt): Row | undefined {
  if (row.start === undefined) return row;
  const existing = row.start.receipt;
  if (sessionEvidence(row.start, receipt) === false) return undefined;
  const acknowledged = row.start.acknowledged === true ? existing?.result : undefined;
  const sessionId = receipt.result.sessionId ?? existing?.result.sessionId ?? null;
  const expectedSessionId = receipt.expectedSessionId ?? existing?.expectedSessionId ?? (acknowledged === undefined ? undefined : sessionId ?? undefined);
  const current = { ...receipt, result: acknowledged ?? { ...receipt.result, sessionId },
    ...(expectedSessionId === undefined ? {} : { expectedSessionId }) };
  const authoritative = row.start.acknowledged === true || receipt.result.sessionId != null;
  return row.binding !== undefined && isDeepStrictEqual(existing, current) && authoritative === (row.start.acknowledged === true)
    ? row : { ...row, binding, start: { ...row.start, receipt: current, ...(authoritative ? { acknowledged: true } : {}) } };
}

function receiptConflict(row: Row, outcome: StartAttemptActionResult): boolean {
  return outcome.kind === "bound" && (row.binding === undefined || sameBinding(row.binding, outcome.pane))
    && sessionEvidence(row.start, outcome.receipt) === false;
}

function sessionEvidence(start: StartEvidence | undefined, receipt?: StartResultReceipt): string | false | undefined {
  const sources = [start?.resumeSessionId, start?.receipt?.expectedSessionId, start?.receipt?.result.sessionId,
    receipt?.expectedSessionId, receipt?.result.sessionId];
  const session = sources.find(source => source != null) ?? undefined;
  return sources.some(source => source != null && source !== session) ? false : session;
}

function launchMatches(agent: AgentStateMessage, row: Row, { sessionWorkspaces }: Observation): boolean {
  const { start, binding, reply, request } = row;
  if (start === undefined || binding === undefined || agent.paneId !== binding.paneId
    || agent.agentId !== binding.terminalId || agent.agentName !== request.name || agent.agentKind !== request.kind
    || agent.occurrenceId === start.predecessor || knownFailure(row) !== undefined) return false;
  if (row.placement !== undefined && row.replyFields !== undefined) {
    if (start.receipt === undefined || start.receipt.result.agentId !== binding.terminalId || start.receipt.result.paneId !== binding.paneId
      || agent.sessionId === null || sessionWorkspaces?.get(binding.paneId) !== binding.workspaceId
      || (binding.claudeProfilePinned === true && start.receipt.result.verifiedClaudeResume !== true)) return false;
    return matchesReplayOccurrence(row, agent, "receipt");
  }
  return (start.cairnAgentId !== undefined && start.cairnAgentId === agent.cairnAgentId && agent.cairnAgentIdStatus === "bound")
    || (start.resumeSessionId !== undefined && start.resumeSessionId === agent.sessionId)
    || reply?.occurrenceId === agent.occurrenceId;
}

function recoveredReply(row: Row, live: AgentStateMessage): AgentSpawnedMessage | undefined {
  const { start, request, replyFields } = row;
  const result = start?.receipt?.result;
  if (result === undefined || result.agentId !== live.agentId || result.paneId !== live.paneId
    || replyFields === undefined || live.sessionId === null) return undefined;
  const cairnAgentId = result.identity === "kept" ? result.cairnAgentId : start?.cairnAgentId;
  const identity = result.identity === "kept" ? "recorded" : result.identity;
  const { parentRef, ...fields } = replyFields;
  const ungrouped = result.groupingStatus === "ungrouped";
  const startedState = live.state === "blocked" ? "blocked" : live.state === "running" ? "working"
    : live.inputReady === true ? "interactive_ready" : undefined;
  return agentSpawnedSchema.safeParse({
    ...fields, type: "agent.spawned", requestId: request.requestId, nodeId: request.nodeId,
    agentId: result.agentId, paneId: result.paneId, occurrenceId: live.occurrenceId, sessionId: live.sessionId, startedState,
    role: live.role ?? fields.role, agentKind: live.agentKind, parentAgentId: ungrouped ? null : fields.parentAgentId,
    ...(ungrouped ? {} : { parentRef }),
    ...(result.groupingStatus === "standalone" ? {} : { groupingStatus: result.groupingStatus }),
    groupingReason: result.groupingReason, trustSeeded: result.trustSeeded, route: result.route,
    ...(result.model === undefined ? {} : { model: result.model }),
    ...(result.effort === undefined ? {} : { effort: result.effort }),
    ...(result.modelUnchecked === true ? { modelUnchecked: true } : {}),
    ...(cairnAgentId === undefined || identity === undefined ? {} : { cairnAgentId, cairnAgentIdStatus: identity }),
    cairnAgentIdReason: result.identityReason,
  }).data;
}

/** Opens the store once, which brings its tables to this build's shape. */
export function upgradeLaneAttempts(path: string): void {
  const reservations = LaneReservations.open(path, undefined, () => { throw new Error("No fleet to read"); });
  try { reservations.openSeenAgents((error) => { throw error; }); }
  finally { reservations.close(); }
}
