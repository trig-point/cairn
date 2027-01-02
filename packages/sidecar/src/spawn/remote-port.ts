import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { herdrAgentKindFor, herdrSessionSourceFor, isGrokAccount, supportedAgentKindFor, PAID_KEY_PREFIX, type LaunchRoute } from "@cairn/contract";
import { idleComposerReading } from "@cairn/connector";
import { EXPECTED_REPOSITORY_REFUSALS, SIGN_IN_START_REFUSALS, maxPaneReadLines, supportsWaitingStart,
  type HarnessSwitchSource, type TerminalPaneRef, type WaitingHarness, type WaitingStartAnswer } from "@cairn/contract/fleet";
import { occurrenceLeaseKey } from "../lease/index.ts";
import type { LaneCopyActionPayload, WorkspaceCreateActionResult } from "@cairn/contract/fleet";
import type { LaneCopyAnswer } from "./own-copy.ts";
import { startRefusalDisplay, LANE_COPY_REFUSALS, MUSE_UNCHECKED_REFUSALS, AGENT_SWITCH_REFUSALS, GATEWAYS_MOVING, ANY_TEAM_LANE_TICKET_PROTOCOL_VERSION, supportsExpectedRepository, codexVersionRefusalLine, geminiModelMismatchLine, GEMINI_GATEWAY_REFUSALS, MUSE_GATEWAY_REFUSALS, isMayBeOpenCause, isGeminiModelUnlistedCause, MCP_LIST_REFUSAL_CAUSES, sameManagedRoute, type ManagedRoute } from "@cairn/contract/fleet";
import { ReservationRefused, rowMatchesReadySettlement, type LaneReservations, type RecoveredAttempt } from "./reservations.ts";
import type { LaunchKey, LaunchOccupant, LaunchTarget } from "./launches.ts";
import { startupClassifiers } from "../spawn-relay.ts";
import type { AgentLaunchRecord } from "../feed/launch-records.ts";
import { AGENT_CLI_START_REFUSAL_CODES, GATEWAY_UNREACHABLE_FAILURE, GEMINI_MODEL_MISMATCH_FAILURE, GEMINI_REFUSED_FAILURE, GEMINI_UNCONFIRMED_FAILURE } from "./start-refusal-codes.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { Deadline } from "@cairn/herdr-client";
import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import { isProfileSpawnRefusal,
  type AgentStartActionResult, type UplinkActionName, type WorkspaceCreateActionPayload } from "@cairn/contract/fleet";
import { agentKindForSnapshot, usableSessionId } from "../feed/index.ts";
import { checkSpawnProfile, type ReadSpawnProfile } from "../connector-uplink/agent-profile.ts";
import type {
  FeedSubscription,
  RawAgentSnapshot,
  RawRecordObservation,
  RawRecordSource,
} from "../feed/index.ts";
import { isActionMutation } from "../connector-uplink/machine-authority.ts";
import type {
  AuthorityOutcome,
  AuthorityCaller,
  ControlReadiness,
  DispatchedSettlement,
  MachineAuthorityRegistry,
  PaneEvidence,
} from "../connector-uplink/machine-authority.ts";
import {
  withCurrentFenceReadiness,
  waitUntilBeforeDeadline,
  type FenceReadinessTimer,
} from "../connector-uplink/fence-readiness.ts";
import {
  canaryStartBudget,
  dispatchForFailure,
  NOT_DISPATCHED,
  SpawnAdapterFailure,
  SpawnCapabilityAbsent,
  SpawnProfileFailure,
  SpawnStartUnobserved,
  SpawnLaunchFenced,
  withDeadline,
  type CreatedPane,
  type DaemonSpawnPort,
  type PaneOccupancy,
  type PaneReadiness,
  type SpawnClock,
  type SpawnRequester,
  type SpawnTimer,
  type StartAgentOptions,
  type StartedAgent,
  type StartedAgentState,
  UPGRADE_NEEDED,
} from "./index.ts";

const REQUIRED_CAPABILITIES = [
  "workspace.create",
  "agent.start",
  "pane.readiness",
  "pane.occupancy",
  "pane.close",
] as const satisfies readonly UplinkActionName[];
const MAX_TRACKED_WORKSPACES = 256;
type GatewayStartName = "Gemini" | "Muse";

function gatewayStartName(kind: string): GatewayStartName {
  return kind === "muse" ? "Muse" : "Gemini";
}

/** How soon a start reads the connector's ready settlement again after a miss. */
export const READY_SETTLEMENT_RETRY_MS = 250;

type RemoteLifecycle = "created" | "starting" | "started" | "settled" | "orphaned";

type RemoteEntry = {
  readonly launch?: (LaunchKey & { management: boolean }) | undefined;
  readonly nodeId: string;
  readonly paneId: string;
  readonly terminalId: string;
  readonly workspaceId: string;
  readonly marker: string;
  readonly profileReceipt?: string;
  readonly feedGeneration: number;
  readonly evidence: PaneEvidence;
  readonly createRequestId: string;
  readonly createdDeadlineMs: number;
  readonly ownership: string;
  readonly caller: AuthorityCaller;
  readonly claudeProfilePinned: true | undefined;
  lifecycle: RemoteLifecycle;
};

/** One start's view while it waits: the reservation id is set only when the connector's ready settlement may be read. */
type StartWatch = Readonly<{
  nodeId: string;
  entry: RemoteEntry;
  options: StartAgentOptions;
  acknowledged: AgentStartActionResult | undefined;
  dispatch: string;
  forbidden: ReadonlySet<string>;
  deadline: Deadline;
  reservationId: string | undefined;
}>;
type ConfirmedStart = Readonly<{ agent: StartedAgent; identity: string | null }>;
type SettlementState = {
  open: boolean;
  retryAtMs: number;
  held?: RawRecordObservation | undefined;
  readFor?: RawRecordObservation | undefined;
  reading?: Promise<RecoveredAttempt | undefined> | undefined;
  /** The one pending candidate wait, kept across iterations because the candidate pump is single-shot. */
  waiting?: Promise<RawRecordObservation | undefined> | undefined;
};

export type RemoteSpawnDiagnostic = Readonly<{
  kind: "retained-orphan";
  nodeId: string;
  marker: string;
  paneId?: string;
  detail: string;
}> | Readonly<{
  /** A start confirmed by the connector's ready settlement rather than herdr's interactive_ready (CAI-4511). */
  kind: "start-ready-settlement";
  nodeId: string;
  paneId: string;
  occurrenceId: string;
  sequence: number;
}>;

/**
 * How long a created entry stays owned: the spawn's start limit plus the bounded occupancy read
 * and close that follow a readiness timeout. The handler settles every spawn within this bound, so
 * a timeout at the start limit can still read and close its own pane.
 */
export function remoteSpawnOwnershipLifetimeMs(
  spawn: Readonly<{ startTimeoutMilliseconds: number; daemonCallTimeoutMilliseconds: number }>,
): number {
  return spawn.startTimeoutMilliseconds + (2 * spawn.daemonCallTimeoutMilliseconds);
}

export type RemoteSpawnPortOptions = Readonly<{
  authority: MachineAuthorityRegistry;
  launchTracking?: { reservations: LaneReservations | undefined; target(nodeId: string): LaunchTarget | null | undefined };
  records: RawRecordSource;
  managedRouteFor?: (nodeId: string, kind: string) => ManagedRoute | undefined;
  /** What a new start does on a machine now, as it reports it. */
  geminiRouteFor?: (nodeId: string) => LaunchRoute | undefined;
  capabilitiesFor(nodeId: string): readonly UplinkActionName[];
  /** What the leg offered, unfiltered by a pending fence raise; capabilitiesFor stands in when absent. */
  offeredCapabilitiesFor?(nodeId: string): readonly string[];
  protocolFor?(nodeId: string): number | undefined;
  readSpawnProfile?: ReadSpawnProfile;
  feedGenerationFor(nodeId: string): number | undefined;
  callDeadlineMs: number;
  createdEntryLifetimeMs: number;
  clock?: SpawnClock;
  timer: SpawnTimer;
  fenceReadinessClock?: SpawnClock | undefined;
  fenceReadinessTimer?: FenceReadinessTimer | undefined;
  markerFactory?: () => string;
  onDiagnostic?: (diagnostic: RemoteSpawnDiagnostic) => void;
}>;

export class RemoteSpawnPort implements DaemonSpawnPort {
  readonly #authority: MachineAuthorityRegistry;
  readonly #launchTracking: RemoteSpawnPortOptions["launchTracking"];
  readonly #records: RawRecordSource;
  readonly #managedRouteFor: RemoteSpawnPortOptions["managedRouteFor"];
  readonly #geminiRouteFor: RemoteSpawnPortOptions["geminiRouteFor"];
  readonly #capabilitiesFor: RemoteSpawnPortOptions["capabilitiesFor"];
  readonly #offeredCapabilitiesFor: (nodeId: string) => readonly string[];
  readonly #protocolFor: RemoteSpawnPortOptions["protocolFor"];
  readonly #readSpawnProfile: RemoteSpawnPortOptions["readSpawnProfile"];
  readonly #feedGenerationFor: RemoteSpawnPortOptions["feedGenerationFor"];
  readonly #callDeadlineMs: number;
  readonly #createdEntryLifetimeMs: number;
  readonly #clock: SpawnClock;
  readonly #timer: SpawnTimer;
  readonly #fenceReadinessClock: SpawnClock;
  readonly #fenceReadinessTimer: FenceReadinessTimer;
  readonly #markerFactory: () => string;
  readonly #onDiagnostic: ((diagnostic: RemoteSpawnDiagnostic) => void) | undefined;
  readonly #entries = new Map<string, RemoteEntry>();
  #reservedCreates = 0;
  #createTail: Promise<void> = Promise.resolve();

  public constructor(options: RemoteSpawnPortOptions) {
    if (!Number.isFinite(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive finite number");
    }
    if (!Number.isFinite(options.createdEntryLifetimeMs) || options.createdEntryLifetimeMs <= 0) {
      throw new RangeError("createdEntryLifetimeMs must be a positive finite number");
    }
    this.#authority = options.authority;
    this.#launchTracking = options.launchTracking;
    this.#records = options.records;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#offeredCapabilitiesFor = options.offeredCapabilitiesFor ?? options.capabilitiesFor;
    this.#managedRouteFor = options.managedRouteFor;
    this.#geminiRouteFor = options.geminiRouteFor;
    this.#protocolFor = options.protocolFor;
    this.#readSpawnProfile = options.readSpawnProfile;
    this.#feedGenerationFor = options.feedGenerationFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#createdEntryLifetimeMs = options.createdEntryLifetimeMs;
    this.#clock = options.clock ?? (() => performance.now());
    this.#timer = options.timer;
    this.#fenceReadinessClock = options.fenceReadinessClock ?? this.#clock;
    this.#fenceReadinessTimer = options.fenceReadinessTimer ?? options.timer;
    this.#markerFactory = options.markerFactory
      ?? (() => `cairn-spawn ${randomBytes(16).toString("hex")}`);
    this.#onDiagnostic = options.onDiagnostic;
  }

  public async laneCopy(nodeId: string, payload: LaneCopyActionPayload, requester: SpawnRequester,
    budgetMs: number): Promise<LaneCopyAnswer> {
    // What the machine offered: a pending fence hides the action, and that start must wait for it.
    if (!this.#offeredCapabilitiesFor(nodeId).includes("lane.copy")) return "unoffered";
    const deadline = Deadline.after(Math.min(budgetMs, DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS), this.#clock);
    const outcome = await this.whenFenceReady(nodeId, deadline,
      () => this.#authority.dispatch(nodeId, spawnCaller(nodeId, requester), "lane.copy", payload, { deadline, mutation: true }));
    // Nothing was sent, so a make has changed nothing and a removal has left the copy where it is.
    if (outcome === undefined || outcome.kind === "refused") return { kind: "unsent", line: "The machine could not be asked for the lane's own copy." };
    const { settlement } = await outcome.settled;
    return settlement.outcome === "ok" ? settlement.result : { kind: "refused", line: unmadeCopyLine(settlement) };
  }

  public async createPane(
    nodeId: string,
    workingDirectory: string,
    requester: SpawnRequester,
  ): Promise<CreatedPane> {
    this.reserveTrackingSlot();
    const store = this.#launchTracking?.reservations;
    let launch: RemoteEntry["launch"];
    try {
      if (requester.recheckWorkspace !== undefined) await recheckSpawnWorkspace(requester.recheckWorkspace);
      return await this.withCreateTurn(async () => {
        type ReadyCreateOutcome =
          | Readonly<{ kind: "dispatched"; marker: string; caller: AuthorityCaller; feedGeneration: number; readiness: ControlReadiness;
            needsReceipt: boolean; outcome: AuthorityOutcome<"workspace.create"> }>
          | Readonly<{ kind: "retry-fence" }>
          | Readonly<{ kind: "timed-out" }>
          | Readonly<{ kind: "wait-rejected"; error: unknown }>;
        const readinessDeadline = Deadline.after(canaryStartBudget(requester, this.#callDeadlineMs), this.#fenceReadinessClock);
        let sent = false;
        const dispatchWhenReady = () => withCurrentFenceReadiness<ReadyCreateOutcome | Promise<ReadyCreateOutcome>>({
          authority: this.#authority,
          nodeId,
          deadline: readinessDeadline,
          timer: this.#fenceReadinessTimer,
          runReady: async () => {
            if (requester.isCurrent?.() === false) throw new SpawnAdapterFailure("Source disconnected", { dispatch: "not dispatched" });
            this.requireCapabilities(nodeId);
            const profile = requester.profile;
            if (readinessDeadline.expired()) return { kind: "timed-out" };
            const profileDeadline = Deadline.after(Math.min(readinessDeadline.remainingMs(), requester.profileReadTimeLeft?.() ?? Infinity), this.#fenceReadinessClock);
            if (this.#readSpawnProfile !== undefined) await requireSpawnProfile(requester, this.#readSpawnProfile, profileDeadline, this.#fenceReadinessTimer);
            if (readinessDeadline.expired()) return { kind: "timed-out" };
            if (requester.isCurrent?.() === false) throw new SpawnAdapterFailure("Source disconnected", { dispatch: "not dispatched" });
            const readiness = this.#authority.controlReadiness(nodeId);
            if (readiness.leg !== undefined && readiness.acknowledgedFence === undefined) return { kind: "retry-fence" };
            const version = this.#protocolFor?.(nodeId);
            const replacement = this.replacementLaunch(nodeId, requester, version);
            const resumeSessionId = requester.codexResumeSessionId;
            if (resumeSessionId !== undefined && (readiness.leg === undefined || version === undefined)) {
              throw new SpawnProfileFailure("profile-unsupported");
            }
            if (profile != null && version === undefined) {
              throw new SpawnProfileFailure("profile-unsupported");
            }
            laneTicketField(requester, nodeId, version ?? 0);
            expectedRepositoryField(requester, nodeId, version);
            const marker = this.#markerFactory();
            const caller = spawnCaller(nodeId, requester);
            const feedGeneration = this.#feedGenerationFor(nodeId);
            if (feedGeneration === undefined) {
              throw new SpawnAdapterFailure(`Remote feed generation is unavailable for ${nodeId}`, { dispatch: "not dispatched" });
            }
            const reservation = requester.reservation;
            if (reservation !== undefined && !this.#capabilitiesFor(nodeId).includes("agent.start.attempt")) {
              throw new SpawnCapabilityAbsent("agent.start.attempt");
            }
            const outcome = this.#authority.dispatch(
              nodeId,
              caller,
              "workspace.create",
              {
                workingDirectory, label: marker,
                ...claudeResumeCreatePayload(version, requester),
                ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
                ...(version !== undefined ? { profile: profile ?? null } : {}),
                ...(reservation === undefined ? {} : { attemptId: reservation.id }),
              },
              {
                deadline: Deadline.after(canaryStartBudget(requester, this.#callDeadlineMs), this.#clock), mutation: true, onSent: () => { sent = true; },
                beforeDispatch: () => {
                  requester.checkPlacement?.();
                  this.checkReplacement(requester);
                  this.requireManagedRoute(nodeId, requester);
                  const record = requester.launchRecord;
                  const target = this.#launchTracking?.target(nodeId);
                  if (target === null || (target?.management && (store === undefined || record === undefined))) {
                    throw new ReservationRefused("Launch storage unavailable");
                  }
                  reservation?.beforeCreate(requester.replyFields, workingDirectory, requester.oneShot,
                    target === undefined || record === undefined ? undefined : { target, record });
                  if (target !== undefined && record !== undefined && store !== undefined) {
                    const key = reservation === undefined ? store.beginLaunch(target, record, replacement) : { id: reservation.id, ...target };
                    if (key !== undefined) launch = this.trackLaunch(key, target, replacement);
                  }
                },
              },
            );
            if (outcome.kind === "refused") reservation?.createNotSent();
            return { kind: "dispatched" as const, marker, caller, feedGeneration, readiness, outcome,
              needsReceipt: profile != null };
          },
          onTimedOut: () => ({ kind: "timed-out" }),
          onWaitRejected: (error) => ({ kind: "wait-rejected", error }),
        });
        let readyOutcome = await dispatchWhenReady();
        while (readyOutcome.kind === "retry-fence") readyOutcome = await dispatchWhenReady();
        if (readyOutcome.kind !== "dispatched") {
          if (readyOutcome.kind === "timed-out") {
            throw new SpawnAdapterFailure("Remote workspace.create timed out waiting for fence readiness", { dispatch: "not dispatched" });
          }
          throw new SpawnAdapterFailure(`Remote workspace.create fence readiness failed: ${String(readyOutcome.error)}`, { dispatch: "not dispatched" });
        }
        const { marker, caller, feedGeneration, outcome } = readyOutcome;
        if (outcome.kind === "refused") {
          if (requester.checkPlacement !== undefined && outcome.reason === "source-held") throw new ReservationRefused("Source held for move");
          throw new SpawnAdapterFailure(`workspace.create refused: ${outcome.reason}`, {
            dispatch: "not dispatched", ...startOnlyCode(requester, outcome.reason),
          });
        }
        const result = await outcome.settled;
        const settlement = result.settlement;
        sent ||= reachedWire(settlement);
        const dispatch = dispatchDetail(settlement, sent);
        settleCreateRefusal(requester, settlement, result.provenance === "bound", sent);
        if (result.provenance === "bound" && settlement.outcome === "refused") {
          throwKnownCreateRefusal(settlement.reason, dispatch, requester);
        }
        throwCanaryCreateRefusal(requester, settlement, dispatch, readyOutcome.readiness, () => this.#authority.controlReadiness(nodeId));
        if (result.settlement.outcome !== "ok" || result.provenance !== "bound") {
          this.retainOrphan(nodeId, marker, undefined, creationFailure(result));
          throw new SpawnAdapterFailure(
            `Remote workspace.create for marker ${marker} is unresolved; no pane id is proven: ${settlementReason(settlement)}`,
            { dispatch, ...(requester.startOnly === undefined ? {} : failureCodeField(settlement)) },
          );
        }
        const created = result.settlement.result;
        persistAcknowledgement(() => {
          requester.reservation?.bind(created);
          const key = launch;
          if (key !== undefined && requester.reservation === undefined && !store?.withLaunchStore(key.management,
            launches => launches.bind(key, created.paneId, created.terminalId)) && key.management) throw new ReservationRefused("Launch changed");
        }, "workspace.create binding", dispatch);
        if (this.#feedGenerationFor(nodeId) !== feedGeneration) {
          this.retainOrphan(nodeId, marker, created.paneId, "feed generation moved during create");
          throw new SpawnAdapterFailure(
            `Remote workspace.create for marker ${marker} lost its feed generation; no pane id is proven`, { dispatch },
          );
        }
        if (readyOutcome.needsReceipt && created.profileReceipt === undefined) {
          this.retainOrphan(nodeId, marker, created.paneId, "profile receipt missing");
          throw new SpawnProfileFailure("profile-unverified", dispatch);
        }
        const evidence = this.#authority.evidenceForRequest(nodeId, result.settlement.requestId);
        if (evidence === undefined) {
          this.retainOrphan(nodeId, marker, created.paneId, "authority bound no create evidence");
          throw new SpawnAdapterFailure(
            `Remote workspace.create for marker ${marker} returned with unknown provenance; no pane id is proven`, { dispatch },
          );
        }
        const entry: RemoteEntry = {
          launch,
          nodeId,
          paneId: created.paneId,
          terminalId: created.terminalId,
          workspaceId: created.workspaceId,
          claudeProfilePinned: created.claudeProfilePinned,
          marker,
          ...(created.profileReceipt === undefined ? {} : { profileReceipt: created.profileReceipt }),
          feedGeneration,
          evidence,
          createRequestId: result.settlement.requestId,
          createdDeadlineMs: this.#clock() + this.#createdEntryLifetimeMs,
          ownership: randomUUID(),
          caller,
          lifecycle: "created",
        };
        this.setEntry(entry);
        return launch === undefined || requester.reservation !== undefined ? paneFrom(entry) : { ...paneFrom(entry),
          finishLaunch: () => this.trackStart(entry, true)?.finish() };
      });
    } catch (error) {
      const key = launch;
      if (key !== undefined && requester.reservation === undefined) store?.withLaunchStore(false, launches => {
        const saved = launches.read(key.id);
        if (saved !== undefined) launches.end(key, saved.paneId);
      });
      throw error;
    } finally {
      this.#reservedCreates -= 1;
    }
  }

  private replacementLaunch(nodeId: string, requester: SpawnRequester, version: number | undefined) {
    if (requester.waitingStart === undefined) return undefined;
    if (requester.requestId === undefined || this.#launchTracking?.reservations === undefined
      || this.#launchTracking.target(nodeId) == null || version === undefined || !supportsWaitingStart(version)) {
      throw new ReservationRefused("Waiting start unavailable");
    }
    return { id: requester.requestId, source: requester.waitingStart.source };
  }

  private checkReplacement(requester: SpawnRequester): void {
    if (requester.waitingStart !== undefined) requester.checkDecision?.();
  }

  private trackLaunch(key: LaunchKey, target: LaunchTarget, replacement: object | undefined): RemoteEntry["launch"] {
    return { ...key, management: target.management || replacement !== undefined };
  }

  public async isPaneReady(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
    onSent?: (requestId: string) => void,
    readyDeadline?: Deadline,
  ): Promise<PaneReadiness> {
    const entry = this.requireEntry(nodeId, pane, requester);
    const callDeadline = this.callDeadline();
    const probeDeadline = readyDeadline?.earliest(callDeadline) ?? callDeadline;
    let sentDispatch = NOT_DISPATCHED;
    const probe = await withDeadline(this.dispatch(
      entry, "pane.readiness", { paneId: entry.paneId }, probeDeadline, undefined, undefined,
      requestId => { sentDispatch = `request=${requestId}`; onSent?.(requestId); },
    ), probeDeadline.atMs, this.#clock, this.#timer);
    const deadlineResult = (dispatch: string): PaneReadiness =>
      ({ kind: readyDeadline?.expired() === true ? "expired" : "probe-timed-out", dispatch });
    if (probe.kind === "timed-out") return deadlineResult(sentDispatch);
    if (probe.kind === "rejected") {
      return { kind: "failed", error: probe.error, dispatch: dispatchForFailure(probe.error, sentDispatch) };
    }
    const result = probe.value;
    if (result.outcome === "ok") return { kind: result.result.ready ? "ready" : "waiting" };
    const cause = settlementReason(result);
    if (result.cause === "deadline" || result.cause === "budget-exhausted"
      || (result.outcome === "refused" && isRefusalCode(result.reason, "budget-expired"))) {
      return deadlineResult(result.dispatch);
    }
    if (staleFenceReply(result) || (result.outcome === "unknown" && result.cause === "reply")) return { kind: "waiting" };
    const error = new SpawnAdapterFailure(`pane.readiness ${result.outcome}: ${cause}`, {
      dispatch: result.dispatch, ...(requester.startOnly === undefined ? {} : failureCodeField(result)),
    });
    return { kind: "failed", error, dispatch: result.dispatch };
  }

  public async getPaneOccupancy(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
  ): Promise<PaneOccupancy> {
    const entry = this.requireEntry(nodeId, pane, requester);
    const result = await this.dispatch(
      entry,
      "pane.occupancy",
      { paneId: entry.paneId },
    ).catch((error: unknown) => {
      this.setTerminalLifecycle(entry);
      throw error;
    });
    if (result.outcome !== "ok") {
      this.setTerminalLifecycle(entry);
      return { status: "unknown", detail: `pane.occupancy ${result.outcome}: ${settlementReason(result)} (${result.dispatch})` };
    }
    // A pane nothing was started in stays closable, so a readiness timeout can still close it;
    // a created entry expires on its own, so this holds no tracking slot for long.
    const closable = result.result.status === "empty"
      || (result.result.agentRecord === "absent" && entry.lifecycle === "created");
    if (!closable) {
      this.setTerminalLifecycle(entry);
    }
    return result.result;
  }

  private requireManagedRoute(nodeId: string, { expectedRoute: expected, paidCodexKey }: SpawnRequester): void {
    // A paid route is not among those the machine reports, so its machine compares it.
    if (paidCodexKey !== undefined) {
      if (expected?.route.label === `${PAID_KEY_PREFIX}${paidCodexKey}`) return;
      const line = expected === undefined
        ? (isGrokAccount(paidCodexKey) ? "A Grok agent needs its launch route" : "A paid Codex agent needs its launch route")
        : "Launch route changed";
      throw new SpawnAdapterFailure(line, { agentPresent: false, dispatch: "not dispatched" });
    }
    if (expected !== undefined && !sameManagedRoute(this.#managedRouteFor?.(nodeId, expected.kind), expected.route)) {
      const line = expected.route.label === "Gemini gateway" ? GEMINI_GATEWAY_REFUSALS["route-changed"]
        : expected.route.label === "Muse gateway" ? MUSE_GATEWAY_REFUSALS["route-changed"] : "Launch route changed";
      throw new SpawnAdapterFailure(line, { agentPresent: false, dispatch: "not dispatched" });
    }
  }

  public async startAgent(
    nodeId: string,
    pane: CreatedPane,
    options: StartAgentOptions,
    requester: SpawnRequester,
  ): Promise<StartedAgent> {
    const entry = this.requireEntry(nodeId, pane, requester);
    this.requireManagedRoute(nodeId, requester);
    entry.lifecycle = "starting";
    const forbiddenOccurrences = new Set<string>();
    const candidates: RawRecordObservation[] = [];
    let subscribing = true;
    let deliverCandidate: ((observation: RawRecordObservation | undefined) => void) | undefined;
    const removeSubscription: FeedSubscription = this.#records.observeRawRecords(
      nodeId,
      (observation) => {
        if (subscribing) {
          forbiddenOccurrences.add(observation.occurrenceId);
          return;
        }
        const deliver = deliverCandidate;
        if (deliver === undefined) {
          candidates.push(observation);
          return;
        }
        deliverCandidate = undefined;
        deliver(observation);
      },
    );
    subscribing = false;
    const handlerDeadline = Deadline.at(options.deadlineMs, this.#clock);
    const needsSessionProof = startNeedsSessionProof(requester, options);
    const launch = this.trackStart(entry, requester.reservation === undefined);
    try {
      await recheckSpawnWorkspace(requester.recheckWorkspace);
      // Read before the send: a machine whose link drops can no longer say which route it was on.
      const onGateway = this.startsOnGateway(entry.nodeId, requester, options);
      const answer = { sent: false, onGateway, name: gatewayStartName(options.kind) };
      const result = await this.dispatch(
        entry,
        "agent.start",
        {
          ...agentStartPayload(entry, options, requester),
          ...laneTicketField(requester, nodeId, this.#protocolFor?.(nodeId) ?? 0),
          ...expectedRouteField(requester.expectedRoute?.route),
          ...(requester.paidCodexKey === undefined ? {} : { paidKey: requester.paidCodexKey }),
          ...expectedRepositoryField(requester, nodeId, this.#protocolFor?.(nodeId)),
          ...(requester.reservation === undefined ? {} : { attempt: { id: requester.reservation.id, terminalId: entry.terminalId } }),
        },
        // The far machine's agent.start runs the agent's own setup before the herdr call, so it gets
        // the spawn start budget, capped at the ceiling because the connector refuses a larger budget.
        handlerDeadline.earliest(Deadline.after(DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS, this.#clock)),
        requester,
        () => {
          requester.checkPlacement?.();
          this.requireManagedRoute(nodeId, requester);
          if (requester.waitingStart !== undefined) {
            const refusal = this.waitingVersionRefusal(nodeId, options.kind);
            if (refusal !== undefined) throw new SpawnAdapterFailure(refusal, { dispatch: NOT_DISPATCHED, agentPresent: false });
          }
          requester.checkDecision?.();
          requester.reservation?.beforeStart(options);
          launch?.arm(options.cairnAgentId);
        },
        (requestId) => { answer.sent = true; options.onSent?.(requestId); },
      ).catch((error: unknown) => this.droppedStart(error, answer, entry, requester));
      if (result.outcome === "unknown") {
        const fenced = await this.readFencedStart(entry, requester, handlerDeadline);
        if (fenced !== undefined) throw new SpawnLaunchFenced(fenced.proof, result.dispatch);
      }
      // A legacy resume can settle from the feed. A pinned resume needs the connector's verification.
      if (result.outcome !== "ok" && !this.settlesFromTheFeed(result.outcome, needsSessionProof || onGateway, entry, options)) {
        throw await this.failedStart(result, entry, requester, options, forbiddenOccurrences, onGateway);
      }
      const acknowledged = result.outcome === "ok" ? result.result : undefined;
      requirePinnedClaudeAcknowledgement(entry, options, acknowledged, result.dispatch);
      if (acknowledged !== undefined && (acknowledged.paneId !== entry.paneId || acknowledged.agentId !== entry.terminalId)) {
        throw new SpawnAdapterFailure(
          `agent.start acknowledged paneId=${acknowledged.paneId}, agentId=${acknowledged.agentId}; expected paneId=${entry.paneId}, agentId=${entry.terminalId}`,
          { dispatch: result.dispatch },
        );
      }
      if (acknowledged !== undefined) {
        launch?.keepIdentity(acknowledged);
        persistAcknowledgement(() => requester.reservation?.delivered(acknowledged), "agent.start receipt", result.dispatch);
      }
      options.onDelivered?.();
      const accept = (observation: RawRecordObservation): ConfirmedStart | undefined => {
        if (!this.bindingIsCurrent(entry)) throw new SpawnAdapterFailure("agent.start became unproven because the authority pair changed", { dispatch: result.dispatch });
        if (
          observation.generation !== entry.feedGeneration
          || this.#feedGenerationFor(nodeId) !== entry.feedGeneration
          || observation.record.terminal_id !== entry.terminalId
          || observation.record.pane_id !== entry.paneId
          || observation.record.name !== options.name
        ) {
          return undefined;
        }
        if (forbiddenOccurrences.has(observation.occurrenceId)) {
          throw new SpawnAdapterFailure(
            `agent.start predecessor identity retained occurrenceId=${observation.occurrenceId}`,
            { dispatch: result.dispatch },
          );
        }
        const verified = acknowledged?.verifiedClaudeResume === true;
        const sessionId = usableSessionId(observation.record);
        if (needsSessionProof && !sessionProvesStart(observation.record, entry.workspaceId, options, acknowledged)) return undefined;
        if (verified && (observation.record.agent !== "claude" || usableSessionId(observation.record) !== acknowledged.sessionId
          || acknowledged.sessionId !== options.resumeSessionId)) return undefined;
        const startedState = startedStateFor(observation.record, verified, requester.startOnly !== undefined);
        const agentKind = agentKindForSnapshot(observation.record);
        return startedState === undefined
          ? undefined
          : confirmedStart(observation.record, acknowledged, {
              agentId: observation.record.terminal_id,
              ...(agentKind === undefined ? {} : { agentKind }),
              ...(observation.record.role === undefined ? {} : { role: observation.record.role }),
              startedState,
              sessionId: sessionId ?? null,
              paneId: entry.paneId,
              occurrenceId: observation.occurrenceId,
              ...acknowledgedFields(acknowledged, options.cairnAgentId),
            });
      };
      const watch: StartWatch = { nodeId, entry, options, acknowledged, dispatch: result.dispatch, forbidden: forbiddenOccurrences, deadline: handlerDeadline,
        reservationId: this.readsReadySettlement(nodeId, entry, requester, acknowledged) ? requester.reservation?.id : undefined };
      const started = await this.awaitStarted(watch, accept, candidates, () => this.nextCandidate(deliverCandidateSetter, options.deadlineMs));
      if (started !== undefined) {
        launch?.live(started.identity);
        this.setStartLifecycle(entry, requester, "settled");
        return started.agent;
      }
      throw new SpawnStartUnobserved(
        `Agent ${options.name} was started in pane ${entry.paneId} but no qualifying feed record arrived before the spawn deadline`, result.dispatch,
      );
    } catch (cause: unknown) {
      const error = startDispatchFailure(cause);
      // A busy pane may be retried and an empty or fence-refused one closed, so the spawn keeps owning them.
      const stillOwned = error instanceof SpawnAdapterFailure
        && (error instanceof SpawnLaunchFenced || error.code === "agent_pane_busy" || error.code === "stale-fence" || error.agentPresent === false);
      this.setStartLifecycle(entry, requester, stillOwned ? "starting" : this.bindingIsCurrent(entry) ? "settled" : "orphaned");
      throw error;
    } finally {
      removeSubscription();
      // A start settled by the connector's ready settlement leaves a candidate wait open; ending it cancels its deadline timer.
      const release = deliverCandidate;
      deliverCandidate = undefined;
      release?.(undefined);
    }

    function deliverCandidateSetter(
      resolve: (observation: RawRecordObservation | undefined) => void,
    ): void {
      deliverCandidate = resolve;
    }
  }

  /**
   * Whether a lost answer may stand for a gateway start. The machine decides a new start by what its gateway serves, and a
   * resume keeps its conversation's own route, which no report of the machine says.
   */
  private startsOnGateway(nodeId: string, requester: SpawnRequester, options: StartAgentOptions): boolean {
    if (requester.expectedRoute?.route.label === "Gemini gateway" || options.kind === "muse") return true;
    if (options.kind !== "gemini") return false;
    if (options.resumeSessionId !== undefined) return true;
    const reported = this.#geminiRouteFor?.(nodeId);
    return reported?.route === "configured" && reported.label === "Gemini gateway";
  }

  private settlesFromTheFeed(outcome: string, mustBeAnswered: boolean, entry: RemoteEntry, options: StartAgentOptions): boolean {
    return outcome === "unknown" && !mustBeAnswered && options.resumeSessionId !== undefined && entry.claudeProfilePinned !== true;
  }

  /** A dropped link throws after the send, so its answer is as lost as a missing one. */
  private async droppedStart(error: unknown, answer: Readonly<{ sent: boolean; onGateway: boolean; name: GatewayStartName }>,
    entry: RemoteEntry, requester: SpawnRequester): Promise<never> {
    if (!answer.sent || !answer.onGateway || !(error instanceof SpawnAdapterFailure)) throw error;
    throw await this.lostGeminiStart(entry, requester, answer.name, error.dispatch, error);
  }

  private async failedStart(result: Parameters<typeof startFailure>[0], entry: RemoteEntry, requester: SpawnRequester,
    options: StartAgentOptions, forbidden: ReadonlySet<string>, onGateway: boolean): Promise<SpawnAdapterFailure> {
    if (result.outcome === "unknown" && onGateway) return await this.lostGeminiStart(entry, requester, gatewayStartName(options.kind), result.dispatch);
    return this.startRefusal(result, entry, requester, options.name, forbidden, options.kind === "gemini" || options.kind === "muse");
  }

  /** A lost answer is read back and never resent: revoking first means a late delivery types nothing. */
  private async lostGeminiStart(entry: RemoteEntry, requester: SpawnRequester, name: GatewayStartName, dispatch: string | undefined,
    cause?: Error): Promise<SpawnAdapterFailure> {
    const attemptId = requester.reservation?.id;
    // Its own time: the start's may be all gone by now.
    const proof = attemptId === undefined ? undefined
      : await this.recoverAttempt(entry.nodeId, attemptId, true, this.callDeadline())
        .catch((error: unknown) => {
          this.retainOrphan(entry.nodeId, entry.marker, entry.paneId,
            `Lost ${name} start could not be read: ${String(error)}${cause === undefined ? "" : ` (${cause.message})`}`);
          return undefined;
        });
    const outcome = proof?.outcome;
    if (proof?.isCurrent?.() === true && outcome?.kind === "bound" && outcome.settlement?.kind === "model-mismatch") {
      return geminiModelMismatchFailure(outcome.settlement, entry.paneId, dispatch);
    }
    const untyped = proof?.isCurrent?.() === true && (outcome?.kind === "revoked" || outcome?.kind === "bound"
      && (outcome.settlement?.kind === "no-write" || outcome.start === "revoked" && proof.startRevokedAndPaneEmpty === true));
    return untyped
      ? new SpawnAdapterFailure(`${name} start was not sent.`, { code: GEMINI_REFUSED_FAILURE, agentPresent: false, ...(dispatch === undefined ? {} : { dispatch }) })
      : new SpawnAdapterFailure(`${name} start is unconfirmed`, { code: GEMINI_UNCONFIRMED_FAILURE, ...(dispatch === undefined ? {} : { dispatch }) });
  }

  private startRefusal(result: Parameters<typeof startFailure>[0], entry: RemoteEntry, requester: SpawnRequester,
    name: string, forbidden: ReadonlySet<string>, gemini: boolean): SpawnAdapterFailure {
    if (requester.waitingStart !== undefined && result.cause === "reply" && result.outcome === "refused") {
      const cause = typeof result.reason === "object" && result.reason !== null && "cause" in result.reason ? result.reason.cause : undefined;
      const code = actionRefusalCode(result.reason);
      const refusal = code === "launch-precondition-failed" ? waitingLaunchRefusal(cause) : undefined;
      if (refusal !== undefined) return this.rememberWaitingRefusal(entry.launch, refusal);
      const reason = cause === AGENT_SWITCH_REFUSALS.trust || cause === AGENT_SWITCH_REFUSALS.codexTrust || cause === AGENT_SWITCH_REFUSALS.geminiTrust
        || cause === AGENT_SWITCH_REFUSALS.museTrust || cause === AGENT_SWITCH_REFUSALS.codexHooksReview ? cause : code;
      if (reason !== undefined && (reason !== code || SIGN_IN_START_REFUSALS.some(signIn => signIn === code))) {
        return new SpawnAdapterFailure(reason, { code: reason, agentPresent: false, dispatch: NOT_DISPATCHED });
      }
    }
    if (requester.startOnly === undefined) return startFailure(result, entry.claudeProfilePinned === true, entry.nodeId, gemini, entry.paneId);
    const observed = this.currentRecord(entry.nodeId, entry.terminalId);
    const occurrenceId = observed !== undefined && observed.generation === entry.feedGeneration
      && observed.record.pane_id === entry.paneId && observed.record.name === name
      && !forbidden.has(observed.occurrenceId) ? observed.occurrenceId : undefined;
    return new SpawnAdapterFailure(`agent.start ${result.outcome}`, { dispatch: result.dispatch, ...failureCodeField(result),
      ...(occurrenceId === undefined ? {} : { occurrenceId }) });
  }

  private rememberWaitingRefusal(launch: RemoteEntry["launch"], reason: string): SpawnAdapterFailure {
    if (launch !== undefined) {
      this.#launchTracking?.reservations?.withLaunchStore(false, launches => launches.recordWaitingRefusal(launch, reason));
    }
    return new SpawnAdapterFailure(reason, { code: reason, agentPresent: false, dispatch: NOT_DISPATCHED });
  }

  private setStartLifecycle(entry: RemoteEntry, requester: SpawnRequester, lifecycle: RemoteEntry["lifecycle"]): void {
    if (requester.startOnly === undefined) entry.lifecycle = lifecycle;
  }

  private trackStart(entry: RemoteEntry, unreserved: boolean) {
    const store = this.#launchTracking?.reservations;
    const launch = entry.launch;
    if (store === undefined || launch === undefined) return undefined;
    return {
      arm: (agentId: string | undefined) => {
        if (!unreserved) return;
        if (this.#launchTracking?.target(entry.nodeId)?.generation !== launch.generation) {
          if (launch.management) throw new ReservationRefused("Launch changed");
          return;
        }
        const armed = store.withLaunchStore(launch.management, launches => launches.arm(launch, entry.paneId, agentId));
        if (launch.management && !armed) throw new ReservationRefused("Launch changed");
      },
      keepIdentity: ({ identity, cairnAgentId }: AgentStartActionResult) => {
        if (identity === "kept" && cairnAgentId !== undefined) {
          store.withLaunchStore(false, launches => launches.keepIdentity(launch, entry.paneId, cairnAgentId));
        }
      },
      live: (identity: string | null) => store.withLaunchStore(false, launches => launches.live(launch, entry.paneId, entry.terminalId, identity)),
      finish: () => { if (unreserved) store.finishLaunch(launch, launch.management); },
    };
  }

  private async readFencedStart(
    entry: RemoteEntry,
    requester: SpawnRequester,
    deadline: Deadline,
  ): Promise<SpawnLaunchFenced | undefined> {
    const attemptId = requester.reservation?.id;
    if (attemptId === undefined || requester.onFencedLaunchClosed === undefined || deadline.expired()
      || this.#protocolFor?.(entry.nodeId) === undefined) return undefined;
    const proof = await this.recoverAttempt(entry.nodeId, attemptId, false, deadline.earliest(this.callDeadline()))
      .catch((error: unknown) => {
        this.retainOrphan(entry.nodeId, entry.marker, entry.paneId, `Launch fence could not be read: ${String(error)}`);
        return undefined;
      });
    if (proof?.outcome.kind !== "bound" || proof.outcome.settlement?.kind !== "fenced"
      || !this.bindingIsCurrent(entry)) return undefined;
    return new SpawnLaunchFenced(proof);
  }

  public async closePane(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
    requireEmpty = false,
    onSent?: (requestId: string) => void,
    closeDeadline?: Deadline,
  ): Promise<void> {
    const entry = this.requireEntry(nodeId, pane, requester);
    const callDeadline = this.callDeadline();
    const result = await this.dispatch(entry, "pane.close", {
      paneId: entry.paneId,
      ...(requester.waitingStart === undefined ? (requireEmpty ? { requireEmpty } : {})
        : { requireEmpty: true as const, expectedTerminalId: entry.terminalId }),
    }, closeDeadline?.earliest(callDeadline) ?? callDeadline, undefined, undefined, onSent).catch((error: unknown) => {
      // A failed close must leave the disposable entry eligible for eviction.
      if (requester.startOnly !== undefined) entry.lifecycle = "orphaned";
      throw error;
    });
    entry.lifecycle = result.outcome === "ok" ? "settled" : "orphaned";
    if (result.outcome !== "ok") {
      throw new SpawnAdapterFailure(`pane.close ${result.outcome}: ${settlementReason(result)}`, {
        dispatch: result.dispatch, ...(requester.startOnly === undefined ? {} : failureCodeField(result)),
      });
    }
    const launch = entry.launch;
    if (launch !== undefined && this.#launchTracking?.target(nodeId)?.generation === launch.generation) {
      this.#launchTracking.reservations?.withLaunchStore(false, launches => launches.end(launch, entry.paneId, true));
    }
  }

  /**
   * A revoke waits within the call deadline for a raised fence to be acknowledged before it is sent;
   * `waitForFenceAcknowledgement: false` keeps the old immediate miss for callers that must not stall.
   */
  public async recoverAttempt(nodeId: string, id: string, revoke = true, deadline?: Deadline,
    options: Readonly<{ waitForFenceAcknowledgement?: boolean }> = {}): Promise<RecoveredAttempt | undefined> {
    const payload = { attemptId: id, revoke };
    const mutation = isActionMutation("agent.start.attempt", payload);
    const callDeadline = deadline ?? this.callDeadline();
    const send = () => this.sendAttemptRead(nodeId, payload, mutation, callDeadline);
    const sent = !mutation || options.waitForFenceAcknowledgement === false ? send()
      : this.#offeredCapabilitiesFor(nodeId).includes("agent.start.attempt") ? await this.whenFenceReady(nodeId, callDeadline, send)
        : undefined;
    if (sent === undefined) return undefined;
    const { outcome, protocolKnown, caller, isCurrent, launch } = sent;
    const { settlement } = await outcome.settled;
    if (settlement.outcome !== "ok" || !isCurrent()) return undefined;
    const reply = settlement.result;
    let result = reply;
    if (reply.kind === "bound" && reply.launchProof !== undefined && (revoke || reply.launchProof.attemptId !== id)) {
      const ordinary = { ...reply };
      delete ordinary.launchProof;
      result = ordinary;
    }
    if (result.kind === "bound" && result.settlement !== undefined && !protocolKnown) {
      return undefined;
    }
    const recovered = { outcome: result, isCurrent, ...(launch === undefined ? {} : { launch }) };
    if (!revoke || result.kind !== "bound" || result.start !== "revoked" || result.settlement?.kind === "no-write") {
      return recovered;
    }
    const occupancy = this.#authority.dispatch(nodeId, caller, "pane.occupancy", { paneId: result.pane.paneId },
      { deadline: callDeadline, mutation: false });
    if (occupancy.kind === "refused") return recovered;
    const proof = (await occupancy.settled).settlement;
    if (!isCurrent()) return undefined;
    if (proof.outcome === "refused" && typeof proof.reason === "object" && proof.reason !== null
      && "code" in proof.reason && proof.reason.code === "not-found") return { ...recovered, startRevokedAndPaneEmpty: true };
    if (result.start === "revoked" && proof.outcome === "ok" && proof.result.status === "empty") {
      this.retainOrphan(nodeId, id, result.pane.paneId, "Reserved start was revoked");
      return { ...recovered, startRevokedAndPaneEmpty: true };
    }
    return recovered;
  }

  /** Only a gone pane that did not move counts: a moved pane takes a new ID while its agent runs on. */
  public async checkPaneGone(row: Readonly<{ phase: string; request: { nodeId: string }; binding?: WorkspaceCreateActionResult }>,
    proof: RecoveredAttempt): Promise<RecoveredAttempt> {
    const { binding: pane, request: { nodeId } } = row;
    const { outcome } = proof;
    if (row.phase !== "start" || pane === undefined || outcome.kind !== "bound" || outcome.start !== "consumed") return proof;
    const unendedMismatch = outcome.settlement?.kind === "model-mismatch" && !outcome.settlement.agentEnded;
    if (outcome.settlement !== undefined && !unendedMismatch) return proof;
    const read = this.#authority.dispatch(nodeId, spawnCaller(nodeId, { ownerId: "sidecar-recovery", requestId: pane.paneId }),
      "terminal.list", { panes: [{ paneId: pane.paneId, terminalId: pane.terminalId }] }, { deadline: this.callDeadline(), mutation: false });
    if (read.kind === "refused") return proof;
    const { settlement } = await read.settled;
    if (settlement.outcome !== "ok" || proof.isCurrent?.() !== true) return proof;
    const found = settlement.result.panes.find(entry => entry.paneId === pane.paneId);
    return found?.state === "gone" && found.movedTo === undefined ? { ...proof, paneGone: true } : proof;
  }

  // Every exit other than an acknowledged fence on the same leg is a miss, never a throw.
  private async whenFenceReady<TValue>(nodeId: string, deadline: Deadline, run: () => TValue | undefined): Promise<TValue | undefined> {
    const leg = this.#authority.controlReadiness(nodeId).leg;
    return await withCurrentFenceReadiness<TValue | undefined>({
      authority: this.#authority, nodeId, deadline, timer: this.#timer,
      runReady: () => this.#authority.controlReadiness(nodeId).leg === leg ? run() : undefined,
      onTimedOut: () => undefined,
      onWaitRejected: () => undefined,
    });
  }

  // Synchronous from the capability check to the dispatch, so the leg and generation both describe the send.
  private sendAttemptRead(nodeId: string, payload: Readonly<{ attemptId: string; revoke: boolean }>, mutation: boolean, deadline: Deadline) {
    const capabilities = mutation ? this.#capabilitiesFor(nodeId) : this.#offeredCapabilitiesFor(nodeId);
    if (!capabilities.includes("agent.start.attempt")) return undefined;
    const protocolKnown = this.#protocolFor?.(nodeId) !== undefined;
    if (!payload.revoke && !protocolKnown) return undefined;
    const leg = this.#authority.controlReadiness(nodeId).leg;
    const generation = this.#authority.inspect(nodeId).remoteGeneration;
    const target = this.#launchTracking?.target(nodeId);
    const caller = spawnCaller(nodeId, { ownerId: "sidecar-recovery", requestId: payload.attemptId });
    const outcome = this.#authority.dispatch(nodeId, caller, "agent.start.attempt", payload, { deadline, mutation });
    if (outcome.kind === "refused") return undefined;
    const isCurrent = () => this.#authority.controlReadiness(nodeId).leg === leg
      && this.#authority.inspect(nodeId).remoteGeneration === generation;
    const launch = target == null ? undefined : { id: payload.attemptId, nodeId, generation: target.generation };
    return { outcome, protocolKnown, caller, isCurrent, launch };
  }

  public trackedCount(): number {
    return this.entryCount() + this.#reservedCreates;
  }

  private async dispatch<TAction extends UplinkActionName>(
    entry: RemoteEntry,
    action: TAction,
    payload: Extract<Parameters<MachineAuthorityRegistry["dispatch"]>[3], object>,
    deadline: Deadline = this.callDeadline(),
    requester?: SpawnRequester,
    beforeSend?: () => void,
    onSent?: (requestId: string) => void,
  ) {
    const mutation = isActionMutation(action, payload);
    const closing = action === "pane.close";
    let sent = false;
    const runReady = () => {
      if (closing && deadline.expired()) throw new SpawnAdapterFailure("pane.close deadline expired", { dispatch: "not dispatched" });
      if (requester?.isCurrent?.() === false) throw new SpawnAdapterFailure("Source disconnected", { dispatch: "not dispatched" });
      if (mutation) this.requireCapabilities(entry.nodeId);
      else if (!this.#offeredCapabilitiesFor(entry.nodeId).includes(action)) throw new SpawnCapabilityAbsent(action);
      if (!this.bindingIsCurrent(entry)) {
        entry.lifecycle = "orphaned";
        throw new SpawnAdapterFailure(`ownership cannot be proven for pane ${entry.paneId}`, { dispatch: "not dispatched" });
      }
      sent = false;
      const holderKeys = closing ? this.paneLeaseKeys(entry) : undefined;
      return this.#authority.dispatch(entry.nodeId, entry.caller, action, payload as never, {
        deadline, mutation, ...(holderKeys === undefined ? {} : { holderKeys }), ...(beforeSend === undefined ? {} : { beforeDispatch: beforeSend }),
        onSent: (requestId) => { sent = true; onSent?.(requestId); },
      });
    };
    const outcome = mutation
      ? await withCurrentFenceReadiness({
        authority: this.#authority,
        nodeId: entry.nodeId,
        deadline: closing ? deadline : Deadline.after(
          requester === undefined ? this.#callDeadlineMs : canaryStartBudget(requester, this.#callDeadlineMs), this.#fenceReadinessClock),
        timer: closing ? this.#timer : this.#fenceReadinessTimer,
        runReady,
        onTimedOut: () => {
          throw new SpawnAdapterFailure(`${action} timed out waiting for fence readiness`, { dispatch: "not dispatched" });
        },
        onWaitRejected: (error) => {
          throw new SpawnAdapterFailure(`${action} fence readiness failed: ${String(error)}`, { dispatch: "not dispatched" });
        },
      })
      : runReady();
    let settlement = await this.settleDispatch(entry, action, outcome, () => sent, requester);
    if ((action === "pane.readiness" || action === "pane.occupancy") && staleFenceReply(settlement)) {
      const retry = await withCurrentFenceReadiness({
        authority: this.#authority, nodeId: entry.nodeId, deadline, timer: this.#fenceReadinessTimer,
        runReady: () => deadline.expired() ? undefined : runReady(),
        onTimedOut: () => undefined,
        onWaitRejected: () => undefined,
      });
      if (retry !== undefined) settlement = await this.settleDispatch(entry, action, retry, () => sent, requester);
    }
    return settlement;
  }

  private async settleDispatch<TAction extends UplinkActionName>(
    entry: RemoteEntry, action: TAction, outcome: AuthorityOutcome<TAction>, sent: () => boolean, requester?: SpawnRequester,
  ) {
    if (outcome.kind === "refused") {
      throw new SpawnAdapterFailure(`${action} refused: ${outcome.reason}`,
        { dispatch: "not dispatched", ...(requester === undefined ? {} : startOnlyCode(requester, outcome.reason)),
          ...(outcome.reason === "source-held" ? { agentPresent: false } : {}) });
    }
    const { settlement } = await outcome.settled;
    const dispatch = dispatchDetail(settlement, sent());
    if (action !== "pane.close" && !this.bindingIsCurrent(entry)) {
      entry.lifecycle = "orphaned";
      throw new SpawnAdapterFailure(`${action} became unproven because the authority binding changed`, { dispatch });
    }
    return { ...settlement, dispatch };
  }

  private requireCapabilities(nodeId: string): void {
    const missing = REQUIRED_CAPABILITIES.find(action => !this.#capabilitiesFor(nodeId).includes(action));
    if (missing !== undefined) throw new SpawnCapabilityAbsent(missing);
  }

  public missingSpawnCapability(nodeId: string): UplinkActionName | undefined {
    const published = this.#offeredCapabilitiesFor(nodeId);
    return REQUIRED_CAPABILITIES.find(action => !published.includes(action));
  }

  private requireEntry(
    nodeId: string,
    pane: CreatedPane,
    requester: SpawnRequester,
  ): RemoteEntry {
    this.retireInvalidEntries();
    const live = this.allEntries().filter((entry) =>
      entry.nodeId === nodeId
      && entry.paneId === pane.paneId
      && entry.lifecycle !== "settled"
      && entry.lifecycle !== "orphaned"
      && this.bindingIsCurrent(entry));
    if (live.length !== 1 || live[0]?.ownership !== pane.ownership) {
      throw new SpawnAdapterFailure(`ownership cannot be proven for pane ${pane.paneId}`, { dispatch: "not dispatched" });
    }
    const entry = live[0];
    if (entry.caller.ownerId !== requester.ownerId) {
      throw new SpawnAdapterFailure(`ownership token for pane ${pane.paneId} belongs to another spawn`, { dispatch: "not dispatched" });
    }
    return entry;
  }

  private bindingIsCurrent(entry: RemoteEntry): boolean {
    const paneEvidence = this.#authority.evidenceForPane(entry.nodeId, entry.paneId);
    return this.#authority.evidenceForRequest(entry.nodeId, entry.createRequestId) === entry.evidence
      && paneEvidence?.leg === entry.evidence.leg
      && paneEvidence.remoteGeneration === entry.evidence.remoteGeneration
      && paneEvidence.createRequestId === entry.createRequestId;
  }

  private reserveTrackingSlot(): void {
    this.evictSettled();
    if (this.entryCount() + this.#reservedCreates >= MAX_TRACKED_WORKSPACES) {
      throw new SpawnAdapterFailure(`Remote spawn ownership is full at ${MAX_TRACKED_WORKSPACES} entries`, { dispatch: "not dispatched" });
    }
    this.#reservedCreates += 1;
  }

  private evictSettled(): void {
    this.retireInvalidEntries();
    while (this.entryCount() + this.#reservedCreates >= MAX_TRACKED_WORKSPACES) {
      const settled = this.allEntries().find((entry) =>
        entry.lifecycle === "settled" || entry.lifecycle === "orphaned");
      if (settled === undefined) {
        return;
      }
      this.deleteEntry(settled);
    }
  }

  private retireInvalidEntries(): void {
    for (const entry of this.allEntries()) {
      if (
        entry.lifecycle !== "settled"
        && entry.lifecycle !== "orphaned"
        && (
          !this.bindingIsCurrent(entry)
          || (entry.lifecycle === "created" && this.#clock() >= entry.createdDeadlineMs)
        )
      ) {
        entry.lifecycle = this.bindingIsCurrent(entry) ? "settled" : "orphaned";
      }
    }
  }

  private allEntries(): RemoteEntry[] {
    return [...this.#entries.values()];
  }

  private entryCount(): number {
    return this.#entries.size;
  }

  private setEntry(entry: RemoteEntry): void {
    this.#entries.set(entryKey(entry), entry);
  }

  private deleteEntry(entry: RemoteEntry): void {
    this.#entries.delete(entryKey(entry));
  }

  private setTerminalLifecycle(entry: RemoteEntry): void {
    entry.lifecycle = this.bindingIsCurrent(entry) ? "settled" : "orphaned";
  }

  private async withCreateTurn<TValue>(operation: () => Promise<TValue>): Promise<TValue> {
    const turn = this.#createTail.then(operation);
    this.#createTail = turn.then(
      () => undefined,
      () => undefined,
    );
    return await turn;
  }

  private callDeadline(): Deadline {
    return Deadline.after(this.#callDeadlineMs, this.#clock);
  }

  /**
   * A marked launch (macOS, Linux) is never promoted to interactive_ready by herdr, so a managed start reads the
   * connector's ready settlement instead (CAI-4511). Pinned Claude stays on the verified resume rule.
   */
  private readsReadySettlement(nodeId: string, entry: RemoteEntry, requester: SpawnRequester, acknowledged: AgentStartActionResult | undefined): boolean {
    return requester.reservation !== undefined && acknowledged !== undefined && entry.claudeProfilePinned !== true
      && this.#protocolFor?.(nodeId) !== undefined && this.#offeredCapabilitiesFor(nodeId).includes("agent.start.attempt");
  }

  /** An idle or done record of this start's own pane, name and session, which only the settlement can confirm. */
  private settlementCandidate(watch: StartWatch, observation: RawRecordObservation): boolean {
    const { entry, options, record } = { ...watch, record: observation.record };
    return watch.reservationId !== undefined && observation.generation === entry.feedGeneration
      && this.#feedGenerationFor(watch.nodeId) === entry.feedGeneration && record.terminal_id === entry.terminalId
      && record.pane_id === entry.paneId && record.name === options.name && !watch.forbidden.has(observation.occurrenceId)
      && (record.agent_status === "idle" || record.agent_status === "done")
      && sessionProvesStart(record, entry.workspaceId, options, watch.acknowledged);
  }

  /**
   * The start the settlement proves, if it does: bound and consumed on this pane and attempt, ready with a running
   * process, and the feed's current row still the occurrence the read was for at exactly the settlement's sequence.
   * "stop" means the settlement can never prove it.
   */
  private settledByConnector(watch: StartWatch, read: RecoveredAttempt | undefined, readFor: RawRecordObservation,
    stillHeld: boolean): ConfirmedStart | "stop" | undefined {
    const { entry, options, nodeId } = watch;
    if (!this.bindingIsCurrent(entry) || (read !== undefined && read.isCurrent?.() !== true)) throw new SpawnAdapterFailure("agent.start became unproven because the authority pair changed", { dispatch: watch.dispatch });
    if (read === undefined) return undefined;
    const { outcome } = read;
    if (outcome.kind !== "bound" || outcome.pane.paneId !== entry.paneId
      || outcome.pane.terminalId !== entry.terminalId || outcome.pane.workspaceId !== entry.workspaceId
      || outcome.settlement === undefined || outcome.settlement.attemptId !== watch.reservationId) return undefined;
    const { settlement } = outcome;
    if (settlement.kind === "model-mismatch") throw geminiModelMismatchFailure(settlement, entry.paneId, watch.dispatch);
    // fenced, no-write and exited are final for this attempt, whatever its start state.
    if (settlement.kind !== "ready" || settlement.process !== "running") return "stop";
    // Only the occurrence the read was for can be confirmed; a replacement since then is a miss.
    if (outcome.start !== "consumed" || !stillHeld) return undefined;
    const current = this.currentFeedRecord(watch);
    if (current === undefined || current.occurrenceId !== readFor.occurrenceId || !this.settlementCandidate(watch, current)) return undefined;
    const { record } = current;
    const row = { kind: agentKindForSnapshot(record) ?? "", name: record.name ? record.name : null, sequence: record.state_change_seq,
      terminalId: record.terminal_id, workspaceId: record.workspace_id };
    if (!rowMatchesReadySettlement(row, entry, settlement, options, true)) return undefined;
    this.#onDiagnostic?.({ kind: "start-ready-settlement", nodeId, paneId: entry.paneId, occurrenceId: current.occurrenceId, sequence: settlement.sequence });
    const agentKind = agentKindForSnapshot(record);
    return confirmedStart(record, watch.acknowledged, { agentId: record.terminal_id,
      ...(agentKind === undefined ? {} : { agentKind }), startedState: "interactive_ready",
      ...(record.role === undefined ? {} : { role: record.role }),
      sessionId: usableSessionId(record) ?? null, paneId: entry.paneId, occurrenceId: current.occurrenceId,
      ...acknowledgedFields(watch.acknowledged, options.cairnAgentId),
      ...(outcome.receipt?.result.modelUnchecked === true ? { modelUnchecked: true as const } : {}) });
  }

  /** Starts a settlement read when one is due; a refused, failed or timed-out read resolves as a miss. */
  private startSettlementRead(watch: StartWatch, state: SettlementState): void {
    if (watch.reservationId === undefined || !state.open || state.held === undefined || state.reading !== undefined
      || this.#clock() < state.retryAtMs) return;
    // This read does not revoke, so it checks the offered capabilities and a raised fence never delays it.
    if (this.#protocolFor?.(watch.nodeId) === undefined) {
      state.open = false;
      return;
    }
    state.readFor = state.held;
    state.reading = this.recoverAttempt(watch.nodeId, watch.reservationId, false, watch.deadline.earliest(this.callDeadline()))
      .catch(() => undefined);
  }

  /**
   * Waits for the start's first qualifying feed record or, for a managed start, the connector's ready settlement.
   * The read runs beside the feed with at most one in flight, so a feed record still settles the start meanwhile.
   */
  private async awaitStarted(watch: StartWatch, accept: (observation: RawRecordObservation) => ConfirmedStart | undefined,
    candidates: RawRecordObservation[], next: () => Promise<RawRecordObservation | undefined>): Promise<ConfirmedStart | undefined> {
    const state: SettlementState = { open: watch.reservationId !== undefined, retryAtMs: 0 };
    while (!watch.deadline.expired()) {
      // The queue fills only behind a resolved wait, so the wait is consumed first to keep feed order.
      const queued = state.waiting === undefined ? candidates.shift() : undefined;
      const step = queued === undefined ? await this.nextWatchStep(watch, state, next) : { kind: "candidate" as const, value: queued };
      if (step.kind === "read") {
        const settled = this.afterSettlementRead(watch, state, step.value);
        if (settled !== undefined) return settled;
        continue;
      }
      if (step.kind === "retry") continue;
      if (step.value === undefined) return undefined;
      const accepted = accept(step.value);
      if (accepted !== undefined) return accepted;
      this.holdLatest(watch, state, step.value);
    }
    return undefined;
  }

  /** The latest record of this terminal decides what a read may confirm; anything else clears it. */
  private holdLatest(watch: StartWatch, state: SettlementState, observation: RawRecordObservation): void {
    if (observation.record.terminal_id === watch.entry.terminalId) {
      state.held = this.settlementCandidate(watch, observation) ? observation : undefined;
    }
  }

  private async nextWatchStep(watch: StartWatch, state: SettlementState, next: () => Promise<RawRecordObservation | undefined>) {
    state.waiting ??= next();
    this.startSettlementRead(watch, state);
    const retry = state.open && state.held !== undefined && state.reading === undefined ? state.retryAtMs : undefined;
    const step = await this.nextStartStep(state.waiting, state.reading, retry);
    if (step.kind === "candidate") state.waiting = undefined;
    return step;
  }

  private afterSettlementRead(watch: StartWatch, state: SettlementState, read: RecoveredAttempt | undefined): ConfirmedStart | undefined {
    state.reading = undefined;
    state.retryAtMs = this.#clock() + READY_SETTLEMENT_RETRY_MS;
    // The handler reports a start as timed out at its deadline, so a reply landing then confirms nothing.
    if (watch.deadline.expired()) return undefined;
    const settled = state.readFor === undefined ? undefined
      : this.settledByConnector(watch, read, state.readFor, state.held?.occurrenceId === state.readFor.occurrenceId);
    if (settled === "stop") state.open = false;
    // Raw observers see no removal, so a held row that has left the feed is dropped here rather than read again.
    if (settled === undefined && state.held !== undefined && this.currentFeedRecord(watch)?.occurrenceId !== state.held.occurrenceId) state.held = undefined;
    return settled === "stop" ? undefined : settled;
  }

  /** The feed's current row for this start's terminal, or nothing once the machine's feed generation moved on. */
  private currentFeedRecord(watch: StartWatch): RawRecordObservation | undefined {
    return this.#feedGenerationFor(watch.nodeId) === watch.entry.feedGeneration ? this.currentRecord(watch.nodeId, watch.entry.terminalId) : undefined;
  }

  /** The lease keys of the pane's agent: none when it has no agent, undefined when the feed cannot say. */
  private paneLeaseKeys(entry: RemoteEntry): readonly string[] | undefined {
    const generation = this.#feedGenerationFor(entry.nodeId);
    if (generation === undefined || generation !== entry.feedGeneration) return undefined;
    const observed = this.currentRecord(entry.nodeId, entry.terminalId);
    if (observed === undefined) return [];
    const sessionId = usableSessionId(observed.record);
    return [occurrenceLeaseKey(entry.nodeId, observed.occurrenceId).sessionId, ...(sessionId === undefined ? [] : [sessionId])];
  }

  /** The feed's retained record for a terminal now: subscribing replays the retained records synchronously. */
  private currentRecord(nodeId: string, terminalId: string): RawRecordObservation | undefined {
    const rows: RawRecordObservation[] = [];
    let replaying = true;
    const stop = this.#records.observeRawRecords(nodeId, (observation) => {
      if (replaying && observation.record.terminal_id === terminalId) rows.push(observation);
    });
    replaying = false;
    stop();
    return rows.length === 1 ? rows[0] : undefined;
  }

  public waitingSource(source: HarnessSwitchSource, kind: WaitingHarness): NonNullable<AgentLaunchRecord["waitingStart"]>
    | Extract<WaitingStartAnswer, { reason: string }> {
    const { nodeId, terminalId } = source;
    const versionRefusal = this.waitingVersionRefusal(nodeId, kind);
    if (versionRefusal !== undefined) return { kind: "refused", reason: versionRefusal };
    if (!this.#capabilitiesFor(nodeId).includes("pane.read")) return { kind: "refused", reason: "Waiting start unavailable" };
    const observed = this.currentRecord(nodeId, terminalId);
    const record = observed?.record;
    if (observed?.generation === undefined || observed.generation !== this.#feedGenerationFor(nodeId)
      || observed.occurrenceId !== source.occurrenceId || record?.pane_id !== source.paneId
      || record.cairn_agent_id_status !== "bound" || record.cairn_agent_id !== source.cairnAgentId
      || usableSessionId(record) === undefined) return { kind: "refused", reason: "Source agent changed" };
    if (agentKindForSnapshot(record) === kind) return { kind: "refused", reason: "Choose another harness" };
    const workingDirectory = record.foreground_cwd ?? record.cwd;
    if (!workingDirectory) return { kind: "refused", reason: AGENT_SWITCH_REFUSALS.folderUnavailable };
    const permissionMode = record.live_permission_mode;
    if (permissionMode === undefined) return { kind: "refused", reason: AGENT_SWITCH_REFUSALS.modeUnread };
    if (permissionMode !== "bypass" && (permissionMode !== "default" || agentKindForSnapshot(record) === "codex")) {
      return { kind: "refused", reason: "Source permission mode cannot be carried over" };
    }
    const repository = record.github_repo;
    if (repository === undefined) return { kind: "refused", reason: "Source GitHub access cannot be confirmed" };
    return { source, workingDirectory, permissionMode, repository };
  }

  private waitingVersionRefusal(nodeId: string, kind: string): string | undefined {
    const protocol = this.#protocolFor?.(nodeId);
    if (protocol === undefined) return "Waiting start unavailable";
    if (supportsWaitingStart(protocol, kind)) return undefined;
    return kind === "gemini" ? `Upgrade ${PRODUCT_NAME} to start a waiting Gemini agent` : "Waiting start unavailable";
  }

  public async inspectWaiting(nodeId: string, launch: LaunchOccupant & { name: string }, kind: WaitingHarness,
    request: NonNullable<AgentLaunchRecord["waitingStart"]>): Promise<WaitingStartAnswer> {
    const { paneId, terminalId } = launch;
    const before = this.currentRecord(nodeId, terminalId);
    const caller = spawnCaller(nodeId, { ownerId: "harness-switch", requestId: launch.cairnAgentId });
    if (before === undefined) return await this.checkWaitingPane(nodeId, launch, caller, request.refusal);
    if (before.record.pane_id !== paneId || before.record.name !== launch.name || agentKindForSnapshot(before.record) !== kind
      || (before.record.cairn_agent_id != null && before.record.cairn_agent_id !== launch.cairnAgentId)
      || before.generation !== this.#feedGenerationFor(nodeId)) return { kind: "wait", reason: "Waiting agent unconfirmed" };
    const control = this.#authority.controlReadiness(nodeId);
    const read = this.#authority.dispatch(nodeId, caller, "pane.read", {
      paneId, expectedTerminalId: terminalId, source: "visible", lines: maxPaneReadLines("visible"),
    }, { deadline: this.callDeadline(), mutation: false });
    const result = read.kind === "refused" ? undefined : await read.settled;
    const current = this.currentRecord(nodeId, terminalId);
    const after = this.#authority.controlReadiness(nodeId);
    if (result?.settlement.outcome !== "ok" || control.leg !== after.leg || control.daemonGeneration !== after.daemonGeneration
      || before.occurrenceId !== current?.occurrenceId) {
      return { kind: "wait", reason: "Composer unreadable" };
    }
    const screen = result.settlement.result.text;
    const startup = waitingStartupScreen(kind, screen);
    if (startup !== undefined) return startup;
    const record = current?.record;
    if (current?.generation === undefined || current.generation !== this.#feedGenerationFor(nodeId)
      || record?.pane_id !== paneId || record.cairn_agent_id_status !== "bound" || record.cairn_agent_id !== launch.cairnAgentId
      || agentKindForSnapshot(record) !== kind || record.role !== undefined || record.started_role !== undefined
      || (record.foreground_cwd ?? record.cwd) !== request.workingDirectory
      || (record.live_permission_mode ?? record.permission_mode ?? "default") !== request.permissionMode
      || (usableSessionId(record) !== undefined && record.agent_status !== "idle" && record.agent_status !== "done")
      || idleComposerReading(kind, screen) !== "ready") return { kind: "wait", reason: "Waiting agent unconfirmed" };
    return { kind: "waiting", agent: { paneId, terminalId, cairnAgentId: launch.cairnAgentId, nodeId, occurrenceId: current.occurrenceId },
      workingDirectory: request.workingDirectory, permissionMode: request.permissionMode };
  }

  private async checkWaitingPane(nodeId: string, launch: LaunchOccupant, caller: AuthorityCaller, refusal?: string): Promise<WaitingStartAnswer> {
    const generation = this.#launchTracking?.target(nodeId)?.generation;
    const state = await checkWaitingLaunchPane(this.#authority, nodeId, caller, launch, this.callDeadline(), this.#fenceReadinessTimer, "sweep");
    const target = this.#launchTracking?.target(nodeId);
    if (state === "missing" && target != null && target.generation === generation && this.currentRecord(nodeId, launch.terminalId) === undefined) {
      const ended = this.#launchTracking?.reservations?.withLaunchStore(true, launches => launches.endReplacement(target, launch));
      if (ended === true) return { kind: "refused", reason: refusal ?? "Replacement launch ended" };
    }
    return { kind: "wait", reason: "Waiting agent unconfirmed" };
  }

  /** Whichever comes first: the next feed record, the settlement read, or the time to read again. */
  private async nextStartStep(
    waiting: Promise<RawRecordObservation | undefined>,
    reading: Promise<RecoveredAttempt | undefined> | undefined,
    retryAtMs: number | undefined,
  ): Promise<{ kind: "candidate"; value: RawRecordObservation | undefined } | { kind: "read"; value: RecoveredAttempt | undefined } | { kind: "retry" }> {
    let cancel: (() => void) | undefined;
    const steps: Array<Promise<{ kind: "candidate"; value: RawRecordObservation | undefined } | { kind: "read"; value: RecoveredAttempt | undefined } | { kind: "retry" }>> = [
      waiting.then(value => ({ kind: "candidate" as const, value })),
    ];
    if (reading !== undefined) steps.push(reading.then(value => ({ kind: "read" as const, value })));
    if (retryAtMs !== undefined) {
      steps.push(new Promise(resolve => { cancel = this.#timer(() => resolve({ kind: "retry" }), Math.max(0, retryAtMs - this.#clock())); }));
    }
    try { return await Promise.race(steps); } finally { cancel?.(); }
  }

  private async nextCandidate(
    setResolver: (resolve: (observation: RawRecordObservation | undefined) => void) => void,
    deadlineMs: number,
  ): Promise<RawRecordObservation | undefined> {
    const nextCandidate = new Promise<RawRecordObservation | undefined>((resolve) => {
      setResolver(resolve);
    });
    const observed = await withDeadline(nextCandidate, deadlineMs, this.#clock, this.#timer);
    return observed.kind === "resolved" ? observed.value : undefined;
  }

  private retainOrphan(
    nodeId: string,
    marker: string,
    paneId: string | undefined,
    detail: string,
  ): void {
    this.#onDiagnostic?.({
      kind: "retained-orphan",
      nodeId,
      marker,
      ...(paneId === undefined ? {} : { paneId }),
      detail,
    });
  }
}

function waitingStartupScreen(kind: WaitingHarness, screen: string): WaitingStartAnswer | undefined {
  const visible = stripVTControlCharacters(screen).replace(/\s+/gu, " ");
  const reason = startupClassifiers.find(classifier => classifier.matches(visible))?.code;
  if (reason === "folder-trust") return { kind: "trust", reason };
  if (reason === "hooks-review") return { kind: "hooks-review", reason };
  if (reason === "claude-login" || reason === "codex-sign-in" || (kind === "muse" && /\b(?:sign in|log in) (?:to|with)\b/iu.test(visible))) {
    return { kind: "sign-in", reason: AGENT_SWITCH_REFUSALS.signIn };
  }
  return undefined;
}

function spawnCaller(nodeId: string, requester: SpawnRequester): AuthorityCaller {
  const requestId = requester.reservation?.id ?? requester.requestId ?? randomUUID();
  return {
    sessionKey: { nodeId, sessionId: `spawn:${requester.ownerId}:${requestId}` },
    ownerId: requester.ownerId,
    ...(requester.startOnly === undefined ? {} : { startOnly: true }),
    epoch: 0,
  };
}

function paneFrom(entry: RemoteEntry): CreatedPane {
  return {
    paneId: entry.paneId,
    terminalId: entry.terminalId,
    workspaceId: entry.workspaceId,
    ownership: entry.ownership,
  };
}

function claudeResumeCreatePayload(
  protocol: number | undefined, requester: SpawnRequester,
): Pick<WorkspaceCreateActionPayload, "claudeResume"> {
  return protocol !== undefined && requester.claudeResume !== undefined
    ? { claudeResume: requester.claudeResume } : {};
}

function requirePinnedClaudeAcknowledgement(
  entry: RemoteEntry, options: StartAgentOptions, acknowledged: AgentStartActionResult | undefined, dispatch: string,
): void {
  if (entry.claudeProfilePinned === true && (acknowledged?.verifiedClaudeResume !== true
    || acknowledged.sessionId !== options.resumeSessionId)) {
    throw new SpawnAdapterFailure("Pinned Claude resume acknowledgement is missing.", { dispatch });
  }
}

function entryKey(entry: RemoteEntry): string {
  return entry.createRequestId;
}

async function requireSpawnProfile(requester: SpawnRequester, read: ReadSpawnProfile, deadline: Deadline, timer: FenceReadinessTimer): Promise<void> {
  if (requester.profile === undefined) throw new SpawnProfileFailure("profile-missing");
  // An unmanaged mark that arrives with a profile is still checked against the head.
  if (requester.profileException === "unmanaged" ? requester.profile === null : requester.profileException !== undefined) return;
  if (deadline.expired()) throw new SpawnProfileFailure("profile-busy");
  const stop = new AbortController();
  const signal = requester.signal === undefined ? stop.signal : AbortSignal.any([requester.signal, stop.signal]);
  const outcome = await waitUntilBeforeDeadline(read(signal), deadline, timer, signal);
  stop.abort();
  if (outcome.kind === "rejected") throw outcome.error;
  if (outcome.kind === "timed-out") throw new SpawnProfileFailure("profile-busy");
  const refusal = checkSpawnProfile(requester.profile?.identity ?? null, outcome.value);
  if (refusal !== undefined) throw new SpawnProfileFailure(refusal);
}

function expectedRouteField(expectedRoute: ManagedRoute | undefined) {
  return expectedRoute === undefined ? {} : { expectedRoute };
}

function settleCreateRefusal(requester: SpawnRequester, settlement: DispatchedSettlement<"workspace.create">,
  bound: boolean, sent: boolean): void {
  if (!sent || (bound && settlement.outcome === "refused" && requester.expectedRoute === undefined)) {
    requester.reservation?.createNotSent();
  } else if (bound && settlement.outcome === "refused") requester.reservation?.closed();
}

function reachedWire(settlement: DispatchedSettlement<UplinkActionName>): boolean {
  return settlement.cause === "reply" || settlement.outcome === "unknown";
}

function persistAcknowledgement(write: () => void, description: string, dispatch: string): void {
  try {
    write();
  } catch (error: unknown) {
    throw new SpawnAdapterFailure(`Could not record ${description}: ${String(error)}`, { dispatch });
  }
}

function dispatchDetail(settlement: DispatchedSettlement<UplinkActionName>, sent: boolean): string {
  return sent || reachedWire(settlement) ? `request=${settlement.requestId}` : "not dispatched";
}

function actionRefusalCode(reason: unknown): string | undefined {
  return typeof reason === "object" && reason !== null && "code" in reason && typeof reason.code === "string"
    ? reason.code : undefined;
}

function throwCanaryCreateRefusal(requester: SpawnRequester, settlement: DispatchedSettlement<"workspace.create">, dispatch: string,
  before: ControlReadiness, readCurrent: () => ControlReadiness): void {
  if (requester.startOnly === undefined || settlement.cause !== "reply" || (settlement.outcome !== "refused" && settlement.outcome !== "unsupported")) return;
  const after = readCurrent();
  if (before.leg !== after.leg || before.daemonGeneration !== after.daemonGeneration) return;
  const code = actionRefusalCode(settlement.reason);
  if (code !== undefined && ["internal", "not-connected", "transport-failed", "unsupported-action", "stale-fence"].includes(code)) {
    throw new SpawnAdapterFailure(`workspace.create refused: ${code}`, { code, dispatch, agentPresent: false });
  }
}

function geminiGatewayCause(reason: unknown): string | undefined {
  const cause = typeof reason === "object" && reason !== null && "cause" in reason ? reason.cause : undefined;
  if (typeof cause === "string" && (isMayBeOpenCause(cause) || isGeminiModelUnlistedCause(cause))) return cause;
  const match = [...Object.values(GEMINI_GATEWAY_REFUSALS), ...Object.values(MUSE_GATEWAY_REFUSALS)]
    .find(candidate => candidate === cause || startRefusalDisplay(candidate) === cause);
  return match === undefined ? undefined : startRefusalDisplay(match);
}

function failureCodeField(settlement: Readonly<{ cause: string }> & object): { code: string } {
  return { code: ("reason" in settlement ? actionRefusalCode(settlement.reason) : undefined) ?? settlement.cause };
}

function isRefusalCode(reason: unknown, code: string): boolean {
  return reason === code || actionRefusalCode(reason) === code;
}

function staleFenceReply(settlement: DispatchedSettlement<UplinkActionName>): boolean {
  return settlement.outcome === "refused" && settlement.cause === "reply" && isRefusalCode(settlement.reason, "stale-fence");
}

function creationFailure(result: Readonly<{
  provenance: string;
  settlement: Readonly<{ outcome: string; cause: string }>;
}>): string {
  return `outcome=${result.settlement.outcome}, cause=${result.settlement.cause}, provenance=${result.provenance}`;
}

function confirmedStart(record: RawRecordObservation["record"], acknowledged: AgentStartActionResult | undefined,
  agent: StartedAgent): ConfirmedStart {
  const identity = acknowledged?.cairnAgentId ?? (record.cairn_agent_id_status === "bound" ? record.cairn_agent_id : undefined);
  return { agent, identity: identity ?? null };
}

/** What the connector's reply adds to a started agent; a resume whose reply was lost adds nothing. */
function acknowledgedFields(
  result: AgentStartActionResult | undefined,
  mintedId: string | undefined,
): Partial<StartedAgent> {
  if (result === undefined) {
    return {};
  }
  return {
    ...(result.groupingStatus === undefined ? {} : { groupingStatus: result.groupingStatus }),
    ...(result.groupingReason === undefined ? {} : { groupingReason: result.groupingReason }),
    ...(result.trustSeeded === undefined ? {} : { trustSeeded: result.trustSeeded }),
    ...(result.modelUnchecked === true ? { modelUnchecked: true as const } : {}),
    ...(result.route === undefined ? {} : { route: result.route }),
    ...(result.model === undefined ? {} : { model: result.model }),
    ...(result.effort === undefined ? {} : { effort: result.effort }),
    ...identityFields(result, mintedId),
  };
}

// A kept ID is the resumed conversation's own, recorded before; the browser reads it as recorded.
function identityFields(result: AgentStartActionResult, mintedId: string | undefined): Partial<StartedAgent> {
  if (result.identity === "kept") {
    return result.cairnAgentId === undefined ? {} : { cairnAgentId: result.cairnAgentId, cairnAgentIdStatus: "recorded" };
  }
  if (mintedId === undefined || result.identity === undefined) {
    return {};
  }
  return {
    cairnAgentId: mintedId,
    cairnAgentIdStatus: result.identity,
    ...(result.identityReason === undefined ? {} : { cairnAgentIdReason: result.identityReason }),
  };
}

function startOnlyCode(requester: SpawnRequester, code: string): { code?: string } {
  return requester.startOnly === undefined ? {} : { code };
}

function throwKnownCreateRefusal(reason: unknown, dispatch: string, requester: SpawnRequester): void {
  if (typeof reason !== "object" || reason === null || !("code" in reason)) return;
  if (reason.code === "source-held") {
    const line = "cause" in reason ? Object.values(LANE_COPY_REFUSALS).find(words => words === reason.cause) : undefined;
    throw new SpawnAdapterFailure(line ?? "Source held for move", { dispatch, ...startOnlyCode(requester, reason.code) });
  }
  if (isProfileSpawnRefusal(reason.code)) throw new SpawnProfileFailure(reason.code, dispatch);
  if (reason.code === "node-pin-unavailable") throw new SpawnAdapterFailure("Repository Node pin is unavailable", { dispatch, ...startOnlyCode(requester, reason.code) });
  if (reason.code === "node-version-unavailable" && "requiredNodeVersion" in reason && typeof reason.requiredNodeVersion === "string") {
    throw new SpawnAdapterFailure(`Node ${reason.requiredNodeVersion} is not installed`, { dispatch, ...startOnlyCode(requester, reason.code) });
  }
}

// A member below 59 would drop a key from another team.
function laneTicketField(requester: SpawnRequester, nodeId: string, version: number): { ticket?: string } {
  const { ticket } = requester;
  if (ticket === undefined) return {};
  if (ticket.startsWith("CAI-")) return version === 0 ? {} : { ticket };
  if (version < ANY_TEAM_LANE_TICKET_PROTOCOL_VERSION) {
    throw new SpawnAdapterFailure(`Upgrade ${PRODUCT_NAME} on ${nodeId} to start a lane for ${ticket}`, { dispatch: "not dispatched" });
  }
  return { ticket };
}

function waitingLaunchRefusal(cause: unknown): string | undefined {
  if (cause === AGENT_SWITCH_REFUSALS.folderUnavailable || cause === AGENT_SWITCH_REFUSALS.codexHomeMismatch
    || cause === AGENT_SWITCH_REFUSALS.codexHomeUnread) return cause;
  return Object.values(EXPECTED_REPOSITORY_REFUSALS).find(reason => reason === cause);
}

export async function checkWaitingLaunchPane(authority: MachineAuthorityRegistry, nodeId: string, caller: AuthorityCaller,
  pane: TerminalPaneRef, deadline: Deadline, timer: FenceReadinessTimer, purpose: "sweep" | "release"): Promise<"live" | "missing" | "unknown"> {
  const { leg, daemonGeneration } = authority.controlReadiness(nodeId);
  if (leg === undefined || daemonGeneration === undefined) return "unknown";
  const readTerminal = async () => {
    const { acknowledgedFence } = authority.controlReadiness(nodeId);
    if (acknowledgedFence === undefined || !authority.ownsMutation(nodeId, leg, acknowledgedFence, daemonGeneration)) return undefined;
    const read = authority.dispatch(nodeId, caller, "terminal.list", { panes: [{ paneId: pane.paneId, terminalId: pane.terminalId }] },
      { deadline, mutation: false });
    if (read.kind === "refused") return undefined;
    const { settlement } = await read.settled;
    if (settlement.outcome !== "ok" || !authority.ownsMutation(nodeId, leg, acknowledgedFence, daemonGeneration)) return undefined;
    return settlement.result.panes.find(row => row.paneId === pane.paneId);
  };
  const terminal = await readTerminal();
  if (terminal === undefined) return "unknown";
  if (terminal.movedTo === undefined && (terminal.state === "gone" || terminal.state === "replaced")) return "missing";
  if (purpose === "sweep") return "unknown";
  const currentPaneId = terminal.movedTo?.paneId ?? pane.paneId;

  // An empty shell can still have a start waiting at the daemon.
  authority.flushUnresolvedMutations(nodeId, "launch-recovery");
  const occupancy = await withCurrentFenceReadiness<PaneOccupancy["status"] | Promise<PaneOccupancy["status"]>>({
    authority, nodeId, deadline, timer, onTimedOut: () => "unknown", onWaitRejected: () => "unknown",
    runReady: async () => {
      const { acknowledgedFence } = authority.controlReadiness(nodeId);
      if (acknowledgedFence === undefined || !authority.ownsMutation(nodeId, leg, acknowledgedFence, daemonGeneration)) return "unknown";
      const read = authority.dispatch(nodeId, caller, "pane.occupancy", { paneId: currentPaneId }, { deadline, mutation: false });
      if (read.kind === "refused") return "unknown";
      const { settlement } = await read.settled;
      return settlement.outcome === "ok" && authority.ownsMutation(nodeId, leg, acknowledgedFence, daemonGeneration)
        ? settlement.result.status : "unknown";
    },
  });
  if (occupancy === "occupied") return "live";
  if (occupancy !== "empty") return "unknown";
  const after = await readTerminal();
  return after !== undefined && after.state !== "live" && after.movedTo === undefined ? "missing" : "unknown";
}

// A member below 61 would drop the field and start in whatever the folder holds.
function expectedRepositoryField(requester: SpawnRequester, nodeId: string, version: number | undefined): { expectedRepository?: string } {
  const { expectedRepository } = requester;
  if (expectedRepository === undefined) return {};
  // A dropped connection leaves no version, which says nothing about the machine's Cairn.
  if (version === undefined) throw new SpawnAdapterFailure(`${PRODUCT_NAME}'s version on ${nodeId} is not known`, { dispatch: "not dispatched" });
  if (!supportsExpectedRepository(version)) {
    throw new SpawnAdapterFailure(`Upgrade ${PRODUCT_NAME} on ${nodeId} to start a lane for ${expectedRepository}`, { code: UPGRADE_NEEDED, dispatch: "not dispatched" });
  }
  return { expectedRepository };
}

function agentStartPayload(entry: RemoteEntry, options: StartAgentOptions, requester: SpawnRequester) {
  return {
    paneId: entry.paneId,
    ...(requester.waitingStart === undefined ? {} : { waitingStart: { terminalId: entry.terminalId } }),
    ...(entry.profileReceipt === undefined ? {} : { profileHandoff: { marker: entry.marker, receipt: entry.profileReceipt } }),
    name: options.name,
    kind: options.kind,
    args: [...options.args],
    ...(options.workingDirectory === undefined
      ? {}
      : { workingDirectory: options.workingDirectory }),
    ...(options.parentName === undefined ? {} : { parentName: options.parentName }),
    ...(options.parentNode === undefined ? {} : { parentNode: options.parentNode }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.cairnAgentId === undefined ? {} : { cairnAgentId: options.cairnAgentId }),
    ...(options.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    ...(options.resumeSessionId === undefined ? {} : { resumeSessionId: options.resumeSessionId }),
    ...(options.relayed === undefined ? {} : { relayed: options.relayed }),
    ...(options.paidKey === undefined ? {} : { paidKey: options.paidKey }),
    ...(options.agentRole === undefined ? {} : { agentRole: options.agentRole }),
    ...(options.resumeRoles === undefined ? {} : { resumeRoles: options.resumeRoles }),
    ...(options.parentAgentId === undefined ? {} : { parentAgentId: options.parentAgentId }),
  };
}

/** Why a copy call got no result. A machine can refuse while its make runs, so none of these says nothing was made. */
function unmadeCopyLine(settlement: Readonly<{ cause: string; reason?: unknown }>): string {
  if (settlement.cause === "deadline" || actionRefusalCode(settlement.reason) === "budget-expired") {
    return "Making the lane's own copy took too long. Repeat the start.";
  }
  if (["leg-closed", "replaced", "revoked", "shutdown"].includes(settlement.cause)) return "No answer from the machine. Repeat the start.";
  return "The machine did not finish the lane's own copy. Repeat the start.";
}

function settlementReason(settlement: Readonly<{
  cause: string;
  reason?: unknown;
}>): string {
  if (settlement.reason === undefined) return settlement.cause;
  const reason = settlement.reason;
  const display = typeof reason === "object" && reason !== null && "cause" in reason && typeof reason.cause === "string"
    ? { ...reason, cause: startRefusalDisplay(reason.cause) } : reason;
  return `${settlement.cause}: ${JSON.stringify(display)}`;
}

// These refusals occur before the launch write. Pane cleanup still checks occupancy.
const PRE_START_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "source-held",
  "invalid-payload",
  "bypass-not-allowed",
  "bypass-unrecorded",
  "launch-precondition-failed",
  "gateway-unreachable",
  ...AGENT_CLI_START_REFUSAL_CODES,
  "session-live",
  "resume-model-unknown",
  "reader-unavailable",
]);
// Each needs its own short line, so the code travels with the failure.
const RESUME_REFUSAL_CODES: ReadonlySet<string> = new Set(["session-live", "resume-model-unknown"]);

async function recheckSpawnWorkspace(recheck: SpawnRequester["recheckWorkspace"]): Promise<void> {
  try {
    await recheck?.();
  } catch (error: unknown) {
    if (error instanceof ReservationRefused) throw error;
    throw new SpawnAdapterFailure(error instanceof Error ? error.message : String(error), { dispatch: "not dispatched" });
  }
}

function startDispatchFailure(cause: unknown): unknown {
  return cause instanceof ReservationRefused
    ? new SpawnAdapterFailure(cause.message, { agentPresent: false, dispatch: "not dispatched" }) : cause;
}

function mcpListStartFailure(reason: unknown, dispatch: string): SpawnAdapterFailure {
  const cause = typeof reason === "object" && reason !== null && "cause" in reason
    ? Object.values(MCP_LIST_REFUSAL_CAUSES).find(candidate => candidate === reason.cause) : undefined;
  return new SpawnAdapterFailure(cause ?? MCP_LIST_REFUSAL_CAUSES.unavailable,
    { code: "mcp-list-unavailable", agentPresent: false, dispatch });
}

function codexVersionStartFailure(reason: unknown, dispatch: string): SpawnAdapterFailure | undefined {
  if (typeof reason !== "object" || reason === null || !("code" in reason) || reason.code !== "codex-version-mismatch"
    || !("requiredVersion" in reason) || !("found" in reason) || typeof reason.requiredVersion !== "string" || typeof reason.found !== "string") {
    return undefined;
  }
  return new SpawnAdapterFailure(codexVersionRefusalLine(reason.requiredVersion, reason.found),
    { code: "codex-version-mismatch", agentPresent: false, dispatch });
}

function geminiModelMismatchFailure(
  detail: Readonly<{ requestedModel: string; actualModel: string; agentEnded: boolean }>,
  paneId: string | undefined,
  dispatch?: string,
): SpawnAdapterFailure {
  return new SpawnAdapterFailure(
    geminiModelMismatchLine(detail.requestedModel, detail.actualModel, detail.agentEnded, paneId),
    { code: GEMINI_MODEL_MISMATCH_FAILURE, agentPresent: !detail.agentEnded, ...(dispatch === undefined ? {} : { dispatch }) },
  );
}

function geminiModelMismatchStartFailure(reason: unknown, paneId: string | undefined, dispatch: string): SpawnAdapterFailure | undefined {
  if (typeof reason !== "object" || reason === null || !("code" in reason) || reason.code !== "gemini-model-mismatch"
    || !("requestedModel" in reason) || !("actualModel" in reason) || !("agentEnded" in reason)
    || typeof reason.requestedModel !== "string" || typeof reason.actualModel !== "string" || typeof reason.agentEnded !== "boolean") {
    return undefined;
  }
  return geminiModelMismatchFailure({
    requestedModel: reason.requestedModel,
    actualModel: reason.actualModel,
    agentEnded: reason.agentEnded,
  }, paneId, dispatch);
}

const START_FAILURE_CODES: ReadonlyMap<string, string> = new Map([
  ["busy", "agent_pane_busy"], ["name-taken", "agent_name_taken"], ["invalid-name", "invalid_agent_name"], ["stale-fence", "stale-fence"],
]);

function sessionNotFoundFailure(reason: unknown, machine: string, dispatch: string): SpawnAdapterFailure {
  const folder = typeof reason === "object" && reason !== null && "lastFolder" in reason ? reason.lastFolder : undefined;
  return new SpawnAdapterFailure(typeof folder === "string" ? `Conversation is recorded in ${folder} on ${machine}.`
    : `Conversation not found on ${machine}.`, { code: "session-not-found", agentPresent: false, dispatch });
}

// Its own line: the bare code would read as a hold for a move, an open conversation or an unreachable gateway.
function ownLineStartFailure(reason: unknown, dispatch: Parameters<typeof codexVersionStartFailure>[1]): SpawnAdapterFailure | undefined {
  if (typeof reason !== "object" || reason === null || !("cause" in reason)) return undefined;
  const line = [AGENT_SWITCH_REFUSALS.open, MUSE_UNCHECKED_REFUSALS.resume, GATEWAYS_MOVING, ...Object.values(LANE_COPY_REFUSALS)].find(words => words === reason.cause);
  return line === undefined ? undefined : new SpawnAdapterFailure(line, { agentPresent: false, dispatch });
}

function startFailure(settlement: Readonly<{
  outcome: string;
  cause: string;
  reason?: unknown;
  dispatch: string;
}>, pinnedClaude: boolean, machine: string, gemini = false, paneId?: string): SpawnAdapterFailure {
  const reason = settlement.reason;
  const refusalCode = actionRefusalCode(reason);
  // A never-opened agy has its own line, which names the machine.
  const gatewayCause = gemini && refusalCode !== "gemini-never-opened" ? geminiGatewayCause(reason) : undefined;
  // Its own line, since a gateway refusal otherwise reads only as unreachable.
  if (gatewayCause !== undefined) {
    return new SpawnAdapterFailure(gatewayCause, { code: GEMINI_REFUSED_FAILURE, agentPresent: false, dispatch: settlement.dispatch });
  }
  if (refusalCode === "mcp-list-unavailable") return mcpListStartFailure(reason, settlement.dispatch);
  const geminiMismatch = geminiModelMismatchStartFailure(reason, paneId, settlement.dispatch);
  if (geminiMismatch !== undefined) return geminiMismatch;
  const codexVersion = ownLineStartFailure(reason, settlement.dispatch) ?? codexVersionStartFailure(reason, settlement.dispatch);
  if (codexVersion !== undefined) return codexVersion;
  if (refusalCode === "session-not-found") return sessionNotFoundFailure(reason, machine, settlement.dispatch);
  if (refusalCode !== undefined && (PRE_START_REFUSAL_CODES.has(refusalCode)
    || (pinnedClaude && refusalCode === "profile-unverified"))) {
    return new SpawnAdapterFailure(
      `agent.start ${settlement.outcome}: ${settlementReason(settlement)}`,
      refusalCode === "gateway-unreachable"
        ? { code: GATEWAY_UNREACHABLE_FAILURE, agentPresent: false, dispatch: settlement.dispatch }
        : { agentPresent: false, dispatch: settlement.dispatch, ...(AGENT_CLI_START_REFUSAL_CODES.has(refusalCode) ? { code: refusalCode } : {}), ...(RESUME_REFUSAL_CODES.has(refusalCode) ? { code: refusalCode } : {}) },
    );
  }
  const code = refusalCode === undefined ? undefined : START_FAILURE_CODES.get(refusalCode);
  return new SpawnAdapterFailure(
    `agent.start ${settlement.outcome}: ${settlementReason(settlement)}`,
    { dispatch: settlement.dispatch, ...(code === undefined ? {} : { code }) },
  );
}

function startNeedsSessionProof(requester: SpawnRequester, options: StartAgentOptions): boolean {
  return requester.expectedRoute !== undefined || (requester.reservation !== undefined && options.resumeSessionId !== undefined);
}

function sessionProvesStart(record: RawAgentSnapshot, workspaceId: string, options: StartAgentOptions,
  acknowledged: AgentStartActionResult | undefined): boolean {
  const sessionId = usableSessionId(record);
  const supportedKind = supportedAgentKindFor(options.kind);
  if (supportedKind === undefined || record.workspace_id !== workspaceId || sessionId === undefined) return false;
  const expectedAgent = herdrAgentKindFor(supportedKind);
  if (record.agent !== expectedAgent || record.agent_session?.agent !== expectedAgent
    || record.agent_session.source !== herdrSessionSourceFor(supportedKind)) return false;
  const expected = options.resumeSessionId ?? acknowledged?.sessionId;
  return expected != null ? sessionId === expected
    : acknowledged?.identity === "recorded" && record.cairn_agent_id_status === "bound" && record.cairn_agent_id === options.cairnAgentId;
}

function startedStateFor(record: RawAgentSnapshot, verified: boolean, startOnly: boolean): StartedAgentState | undefined {
  const status = record.agent_status;
  if (verified && (status === "blocked" || status === "working")) return status;
  if (startOnly && status === "blocked") return "blocked";
  if (record.interactive_ready === true || verified) {
    return "interactive_ready";
  }
  if (record.agent_status === "blocked") {
    return "blocked";
  }
  if (startOnly || usableSessionId(record) === undefined) {
    return undefined;
  }
  if (record.agent_status === "working") {
    return "working";
  }
  return undefined;
}
