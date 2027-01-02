import type { AgentSpawnedMessage, AgentStateMessage, FleetJoinResultMessage, ServerMessage, UpdateNoticeMessage } from "@cairn/contract";
import { JOIN_ANSWER_CAPABILITY } from "@cairn/contract";

import type { AgentRow, DepartedAgent, FleetPicture, FleetSnapshot, MachineFeed, FleetJoinRequestsState } from "./model.js";
import {
  hasDepartedLaunch,
  pendingAgentFromSpawn,
  quietSecondsFromReference,
  reduceFleetMessage,
  joinRequestsForConnection,
  reduceJoinRequests,
  type FleetFeedMessage,
} from "./liveMapper.ts";
import { retainUnreachableAgents } from "./pendingRows.ts";
import type { FleetTransport, FleetTransportState } from "./model.js";
import type { FleetSource } from "./source.js";

import { inputInferenceAvailable, withoutScreenInference } from "./inputReading.ts";

/** Cap for "Updating" when past update duration is unknown, so a stuck notice falls back to lost connection. */
const UNKNOWN_UPDATE_NOTICE_MAX_MS = 10 * 60 * 1_000;
const TRANSPORT_NOTICE_DELAY_MS = 5_000;

export interface LiveFleetSourceOptions {
  initialSnapshot?: FleetSnapshot;
  now?: () => string;
  monotonicNow?: () => number;
  onProtocolError?: (error: Error) => void;
  /**
   * Set by a page that negotiates its protocol: until setNegotiatedVersion confirms a connection, no
   * row is trusted as a screen inference. Fixture and story sources leave it off.
   */
  requireInputInference?: boolean;
  /** Runs once after the delay and returns its cancel. */
  after?: (milliseconds: number, run: () => void) => () => void;
}

export class LiveFleetSource implements FleetSource {
  private currentSnapshot: FleetSnapshot;
  private readonly now: () => string;
  private readonly monotonicNow: () => number;
  private readonly onProtocolError: (error: Error) => void;
  private localSignInRevision = 0;
  private readonly listeners = new Set<(snapshot: FleetSnapshot) => void>();
  private readonly pendingReplayAgents = new Map<string, Map<string, BufferedReplayAgent>>();
  /** Per machine, the launches its feed has delivered since the page resubscribed or the feed dropped. */
  private readonly carriedLaunches = new Map<string, Set<string>>();
  private readonly requireInputInference: boolean;
  private negotiatedVersion: number | undefined;
  private hostNodeId: string | undefined;
  private readonly after: (milliseconds: number, run: () => void) => () => void;
  private cancelLate: (() => void) | undefined;
  private cancelTransportNotice: (() => void) | undefined;
  private noticeDeadline: number | undefined;
  private recoveryDeadline: number | undefined;
  private dropSequence = 0;
  private nextDropSequence = 0;
  private readonly displayDeadlines = new Map<number, number>();
  private readonly heldPicture = new Map<string, { agents: AgentRow[]; feed: MachineFeed }>();
  private readonly lastReadings = new Map<string, { occurrenceId: string; at: string }>();
  private readonly browserReplay = new Set<string>();
  private joinRequests: FleetJoinRequestsState = joinRequestsForConnection(undefined, []);
  private joinAnswerAvailable = false;
  private readonly joinAnswers = new Map<string, {
    requestId: string;
    sending: boolean;
    status?: FleetJoinResultMessage["status"];
    text?: string;
  }>();

  public constructor(options: LiveFleetSourceOptions = {}) {
    this.after = options.after ?? ((milliseconds, run) => {
      const timer = setTimeout(run, milliseconds);
      return () => clearTimeout(timer);
    });
    this.currentSnapshot = options.initialSnapshot === undefined
      ? {
          agents: [],
          feeds: [],
          departures: [],
          transport: { state: "connecting", since: null, reason: null },
        }
      : cloneSnapshot(options.initialSnapshot);
    this.now = options.now ?? (() => new Date().toISOString());
    this.monotonicNow = options.monotonicNow ?? defaultMonotonicNow;
    this.onProtocolError = options.onProtocolError ?? ((error: Error): void => {
      console.error("Fleet feed message rejected", error);
    });
    this.requireInputInference = options.requireInputInference ?? false;
  }

  /** The version the hello settled, or undefined while disconnected; republishes when it changes. */
  public setNegotiatedVersion(version: number | undefined, capabilities: readonly string[] = [], publication: "publish" | "defer" = "publish"): boolean {
    const trustedBefore = inputInferenceAvailable(this.negotiatedVersion);
    this.negotiatedVersion = version;
    this.joinAnswerAvailable = version !== undefined
      && capabilities.includes(JOIN_ANSWER_CAPABILITY);
    for (const [joinRequestId, answer] of this.joinAnswers) {
      if (answer.sending || (answer.text === undefined && answer.status !== "approved")) this.joinAnswers.delete(joinRequestId);
    }
    const nextJoins = joinRequestsForConnection(version, capabilities);
    const joinsChanged = nextJoins.state !== this.joinRequests.state || this.joinRequests.requests.length > 0;
    this.joinRequests = nextJoins;
    const changed = joinsChanged || (trustedBefore !== inputInferenceAvailable(version) && this.currentSnapshot.agents.length > 0);
    if (changed && publication === "publish") {
      this.publish();
    }
    return changed;
  }

  public snapshot(): FleetSnapshot {
    const nowMs = this.monotonicNow();
    let agentsChanged = false;
    const agents = this.currentSnapshot.agents.map((agent) => {
      const runReference = agent.activeRun?.reference;
      if (agent.quietAgeReference === undefined && agent.startingAgeReference === undefined && runReference === undefined) {
        return { ...agent };
      }
      const quietSeconds = agent.quietAgeReference === undefined
        ? agent.quietSeconds
        : quietSecondsFromReference(agent.quietAgeReference, nowMs);
      const startingSeconds = agent.startingAgeReference === undefined
        ? agent.startingSeconds
        : quietSecondsFromReference(agent.startingAgeReference, nowMs);
      const runSeconds = runReference === undefined ? agent.activeRun?.elapsedSeconds : quietSecondsFromReference(runReference, nowMs);
      if (quietSeconds === agent.quietSeconds && startingSeconds === agent.startingSeconds
        && runSeconds === agent.activeRun?.elapsedSeconds) {
        return agent;
      }
      agentsChanged = true;
      return {
        ...agent,
        quietSeconds,
        ...(startingSeconds === undefined ? {} : { startingSeconds }),
        ...(agent.activeRun === undefined || runSeconds === undefined ? {} : { activeRun: { ...agent.activeRun, elapsedSeconds: runSeconds } }),
      };
    });
    if (agentsChanged) {
      this.currentSnapshot = { ...this.currentSnapshot, agents };
    }
    const inferenceTrusted = !this.requireInputInference || inputInferenceAvailable(this.negotiatedVersion);
    const publishedAgents = agents.map((agent) => {
      const carried = this.carriedLaunches.get(agent.machine);
      const row = carried !== undefined ? { ...agent, rosterPending: true as const }
        : agentsChanged ? { ...agent } : agent;
      const unseen = this.browserReplay.has(agent.machine) && !carried?.has(launchKey(agent.id, agent.occurrenceId));
      const held = this.heldPicture.get(agent.machine)?.agents.some((item) => item.id === agent.id && item.occurrenceId === agent.occurrenceId) === true;
      return inferenceTrusted && !held && !unseen ? row : withoutScreenInference(row);
    });
    const snapshot: FleetSnapshot = {
      ...this.currentSnapshot,
      ...(this.localSignInRevision === 0 ? {} : { localSignInRevision: this.localSignInRevision }),
      agents: publishedAgents,
      feeds: this.currentSnapshot.feeds.map((machineFeed) => {
        const feed = { ...machineFeed };
        if (this.browserReplay.has(feed.machine)) feed.rosterPending = true;
        if (feed.machine === this.hostNodeId) feed.isHost = true;
        else delete feed.isHost;
        return feed;
      }),
      departures: this.currentSnapshot.departures.map((departure) => ({ ...departure })),
      transport: { ...this.currentSnapshot.transport, ...(this.dropSequence === 0 ? {} : { displayGrace: { drop: this.dropSequence, active: [...this.displayDeadlines.keys()] } }) },
      joinRequests: { ...this.joinRequests, requests: this.joinRequests.requests.map((request) => ({ ...request })) },
      joinAnswers: {
        sending: [...this.joinAnswers].filter(([, answer]) => answer.sending).map(([joinRequestId]) => joinRequestId),
        notices: [...this.joinAnswers].flatMap(([joinRequestId, answer]) => answer.text === undefined ? [] : [{ joinRequestId, text: answer.text }]),
      },
    };
    return this.heldPicture.size === 0 ? snapshot : { ...snapshot, display: this.displayPicture(snapshot) };
  }

  public subscribe(listener: (snapshot: FleetSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public acknowledgeHost(nodeId: string | undefined): boolean {
    if (this.hostNodeId === nodeId) return false;
    const changed = this.hostNodeId !== undefined;
    if (this.hostNodeId !== undefined) {
      this.heldPicture.clear();
      this.lastReadings.clear();
      this.dropSequence = 0;
      this.displayDeadlines.clear();
      this.recoveryDeadline = undefined;
      this.scheduleTransportNotice();
    }
    this.hostNodeId = nodeId;
    this.publish();
    return changed;
  }

  public reset(): void {
    this.cancelLate?.();
    this.cancelTransportNotice?.();
    this.cancelTransportNotice = undefined;
    this.noticeDeadline = undefined;
    this.recoveryDeadline = undefined;
    this.dropSequence = 0;
    this.displayDeadlines.clear();
    this.heldPicture.clear();
    this.lastReadings.clear();
    this.browserReplay.clear();
    this.hostNodeId = undefined;
    this.joinAnswers.clear();
    this.joinAnswerAvailable = false;
    this.joinRequests = joinRequestsForConnection(undefined, []);
    this.pendingReplayAgents.clear();
    this.carriedLaunches.clear();
    this.currentSnapshot = {
      agents: [],
      feeds: [],
      departures: [],
      transport: { state: "connecting", since: null, reason: null },
    };
    this.publish();
  }

  public beginJoinAnswer(joinRequestId: string, requestId: string): boolean {
    if (!this.joinAnswerAvailable || this.joinAnswers.has(joinRequestId)
      || !this.joinRequests.requests.some((request) => request.requestId === joinRequestId)) return false;
    this.joinAnswers.set(joinRequestId, { requestId, sending: true });
    this.publish();
    return true;
  }

  public failJoinAnswer(joinRequestId: string): void {
    const answer = this.joinAnswers.get(joinRequestId);
    if (answer === undefined) return;
    this.joinAnswers.set(joinRequestId, { ...answer, sending: false, status: "failed", text: "Could not admit: Host unavailable" });
    this.publish();
  }

  public dismissJoinNotice(joinRequestId: string): void {
    const answer = this.joinAnswers.get(joinRequestId);
    if (answer === undefined) return;
    // Approval tracking must survive dismissal until the host reports its final result.
    if (answer.status === "failed") {
      this.joinAnswers.delete(joinRequestId);
    } else {
      delete answer.text;
    }
    this.publish();
  }

  public registerPendingAgent(message: AgentSpawnedMessage): void {
    // The socket delivers agent.spawned before that occurrence's departure, so this
    // guard covers a reordering the transport is not required to prevent. It disqualifies
    // the reply for the launch that departed, not every later launch on that terminal: a
    // spawn acknowledgement is an out-of-band echo, not the feed's current truth.
    if (hasDepartedLaunch(this.currentSnapshot, message.nodeId, message.occurrenceId)) {
      return;
    }
    const currentFeed = this.currentSnapshot.feeds.find(
      (machineFeed) => machineFeed.machine === message.nodeId,
    );
    const pendingAgent = pendingAgentFromSpawn(message, currentFeed?.feed ?? "live");
    const existingAgentIndex = this.currentSnapshot.agents.findIndex(
      (agent) => agent.machine === message.nodeId && agent.id === message.agentId,
    );
    const existingAgent = existingAgentIndex === -1
      ? undefined
      : this.currentSnapshot.agents[existingAgentIndex];
    const nextAgents = existingAgentIndex === -1
      ? [...this.currentSnapshot.agents, pendingAgent]
      // The acknowledgement echoes an earlier moment, so a reading the feed already gave wins.
      : existingAgent?.occurrenceId === message.occurrenceId
        && existingAgent.sessionId === null
        && existingAgent.inputReady === undefined
        && pendingAgent.inputReady === true
        ? this.currentSnapshot.agents.map((agent, agentIndex) => (
            agentIndex === existingAgentIndex ? { ...agent, inputReady: true } : agent
          ))
        : [...this.currentSnapshot.agents];
    const agents = currentFeed?.feed === "unreachable"
      ? retainUnreachableAgents(nextAgents, currentFeed)
      : nextAgents;
    if (currentFeed === undefined) this.carriedLaunches.set(message.nodeId, new Set());
    const feeds = currentFeed === undefined
      ? [...this.currentSnapshot.feeds, { machine: message.nodeId, feed: "live" as const, since: null }]
      : [...this.currentSnapshot.feeds];
    this.currentSnapshot = {
      agents,
      feeds,
      departures: [...this.currentSnapshot.departures],
      transport: this.currentSnapshot.transport,
    };
    this.publish();
  }

  public beginTransportRecovery(): void {
    for (const machineFeed of this.currentSnapshot.feeds) {
      if (machineFeed.feed === "unreachable") {
        this.pendingReplayAgents.set(machineFeed.machine, new Map());
      }
      // A machine that read live when the socket dropped may have restarted meanwhile, so its rows
      // are checked against what the new subscription carries before its status (CAI-2161).
      this.carriedLaunches.set(machineFeed.machine, new Set());
    }
  }

  private setUpdate(update: FleetTransport["update"]): void {
    const transport = { ...this.currentSnapshot.transport };
    if (update === undefined) delete transport.update;
    else transport.update = update;
    this.currentSnapshot = { ...this.currentSnapshot, transport };
    this.publish();
  }

  private receiveUpdateNotice(message: UpdateNoticeMessage): void {
    this.cancelLate?.();
    this.cancelLate = undefined;
    if (message.state === "ended") {
      this.setUpdate(undefined);
      return;
    }
    const usual = message.usualSeconds === undefined ? {} : { usualSeconds: message.usualSeconds };
    this.setUpdate({ ...usual, late: false });
    this.cancelLate = message.usualSeconds === undefined
      ? this.after(UNKNOWN_UPDATE_NOTICE_MAX_MS, () => this.setUpdate(undefined))
      : this.after(message.usualSeconds * 1_500, () => this.setUpdate({ ...usual, late: true }));
  }

  public clearUpdateNotice(): void {
    this.cancelLate?.();
    this.cancelLate = undefined;
    if (this.currentSnapshot.transport.update !== undefined) this.setUpdate(undefined);
  }

  public setTransportState(state: FleetTransportState, reason?: string | null, options?: Readonly<{ clearUpdate?: boolean; picture?: FleetSnapshot | null }>): void {
    const currentTransport = this.currentSnapshot.transport;
    if (state === "live") {
      if (currentTransport.state === "live" && currentTransport.since === null && currentTransport.reason === null) return;
      this.recoveryDeadline = this.heldPicture.size === 0 ? undefined : this.monotonicNow() + TRANSPORT_NOTICE_DELAY_MS;
      // Coming back from a lost connection is the host answering again.
      const update = currentTransport.state === "live" ? currentTransport.update : undefined;
      if (update === undefined) { this.cancelLate?.(); this.cancelLate = undefined; }
      this.currentSnapshot = { ...this.currentSnapshot, transport: { state: "live", since: null, reason: null, ...(update === undefined ? {} : { update }), ...this.recoveryNotice(currentTransport) } };
      this.scheduleTransportNotice();
      this.publish();
      return;
    }
    const since = currentTransport.since ?? this.now();
    const nextReason = reason === undefined ? currentTransport.reason : reason;
    const dropUpdate = state === "unauthenticated" || options?.clearUpdate === true;
    if (dropUpdate) { this.cancelLate?.(); this.cancelLate = undefined; }
    const nextUpdate = dropUpdate ? undefined : currentTransport.update;
    if (currentTransport.state === state && currentTransport.since === since && currentTransport.reason === nextReason && currentTransport.update === nextUpdate) return;
    const noticeFields = this.updateDisplayForTransport(state, currentTransport, options?.picture);
    this.currentSnapshot = {
      ...this.currentSnapshot,
      // A lost browser connection cannot establish that its last machine sample is still current.
      feeds: this.currentSnapshot.feeds.map((machineFeed) => {
        const withdrawn = withdrawnConnectionReadings(machineFeed);
        return {
          ...withdrawn,
          ...(withdrawn.fleetSettings === undefined ? {} : { fleetSettings: { ...withdrawn.fleetSettings, freshness: "stale" } }),
          ...(withdrawn.harness === undefined ? {} : { harness: { ...withdrawn.harness, freshness: "stale" } }),
        };
      }),
      transport: { state, since, reason: nextReason, ...(nextUpdate === undefined ? {} : { update: nextUpdate }), ...noticeFields },
    };
    this.scheduleTransportNotice();
    this.publish();
  }

  private recoveryNotice(transport: FleetTransport): Partial<FleetTransport> {
    return this.heldPicture.size > 0 && transport.noticeDelay !== undefined ? { noticeDelay: transport.noticeDelay } : {};
  }

  private updateDisplayForTransport(state: FleetTransportState, currentTransport: FleetTransport, picture: FleetSnapshot | null | undefined): Partial<FleetTransport> {
    if (state === "unauthenticated") {
      this.cancelTransportNotice?.();
      this.cancelTransportNotice = undefined;
      this.noticeDeadline = undefined;
      this.recoveryDeadline = undefined;
      this.dropSequence = 0;
      this.displayDeadlines.clear();
      this.heldPicture.clear();
      this.browserReplay.clear();
      this.lastReadings.clear();
      return {};
    }
    if (currentTransport.state !== "live") return currentTransport.noticeDelay === undefined ? {} : { noticeDelay: currentTransport.noticeDelay };
    if (this.heldPicture.size === 0) this.noticeDeadline = this.monotonicNow() + TRANSPORT_NOTICE_DELAY_MS;
    this.recoveryDeadline = undefined;
    if (picture !== null) {
      this.dropSequence = ++this.nextDropSequence;
      this.displayDeadlines.set(this.dropSequence, this.monotonicNow() + TRANSPORT_NOTICE_DELAY_MS);
      this.recordDisplayPicture(picture ?? this.snapshot());
    }
    return { noticeDelay: this.noticeDeadline !== undefined && this.monotonicNow() >= this.noticeDeadline ? "finished" : "waiting" };
  }

  private displayPicture(snapshot: FleetSnapshot): FleetPicture {
    const held = this.heldPicture;
    return { kind: "display", heldMachines: [...held.keys()],
      agents: snapshot.agents.map((agent) => held.get(agent.machine)?.agents.find((row) => row.id === agent.id && row.occurrenceId === agent.occurrenceId) ?? agent),
      feeds: snapshot.feeds.map((feed) => held.get(feed.machine)?.feed ?? feed),
    };
  }

  private recordDisplayPicture(snapshot: FleetSnapshot): void {
    for (const feed of snapshot.feeds) {
      if (feed.feed !== "live") continue;
      const previous = this.heldPicture.get(feed.machine);
      this.browserReplay.add(feed.machine);
      this.heldPicture.set(feed.machine, {
        agents: snapshot.agents.filter((agent) => agent.machine === feed.machine).map((agent) => previous?.agents.find((row) => row.id === agent.id && row.occurrenceId === agent.occurrenceId) ?? this.agentAsLastRead(agent)),
        feed: previous?.feed ?? { ...feed,
          ...(feed.fleetSettings === undefined ? {} : { fleetSettings: { ...feed.fleetSettings, freshness: "stale" } }),
          ...(feed.harness === undefined ? {} : { harness: { ...feed.harness, freshness: "stale" } }) },
      });
    }
  }

  private agentAsLastRead(agent: AgentRow): AgentRow {
    const reading = this.lastReadings.get(`${agent.machine}\u0000${agent.id}`);
    return reading !== undefined && reading.occurrenceId === agent.occurrenceId ? { ...agent, asOf: reading.at } : agent;
  }

  private recordReading(message: FleetFeedMessage, previous: readonly AgentRow[], observedAt: string): void {
    if (message.nodeId === undefined || (message.type !== "agent.state" && message.type !== "agent.gone")) return;
    const key = `${message.nodeId}\u0000${message.agentId}`;
    if (message.type === "agent.gone") { if (this.lastReadings.get(key)?.occurrenceId === message.occurrenceId) this.lastReadings.delete(key); return; }
    const row = this.currentSnapshot.agents.find((agent) => agent.machine === message.nodeId && agent.id === message.agentId);
    const oldRow = previous.find((agent) => agent.machine === message.nodeId && agent.id === message.agentId);
    if (row !== undefined && row !== oldRow && row.occurrenceId === message.occurrenceId) this.lastReadings.set(key, { occurrenceId: message.occurrenceId, at: observedAt });
  }

  private scheduleTransportNotice(reached = this.monotonicNow()): void {
    this.cancelTransportNotice?.();
    const now = Math.max(this.monotonicNow(), reached);
    const deadlines = [...this.displayDeadlines.values()];
    if (this.currentSnapshot.transport.state !== "live" && this.noticeDeadline !== undefined && this.noticeDeadline > now) deadlines.push(this.noticeDeadline);
    if (this.recoveryDeadline !== undefined) deadlines.push(this.recoveryDeadline);
    if (deadlines.length === 0) { this.cancelTransportNotice = undefined; return; }
    const due = Math.min(...deadlines);
    this.cancelTransportNotice = this.after(Math.max(0, due - now), () => {
      const observed = Math.max(this.monotonicNow(), due);
      for (const [drop, deadline] of this.displayDeadlines) if (deadline <= observed) this.displayDeadlines.delete(drop);
      if (this.currentSnapshot.transport.state !== "live" && this.noticeDeadline !== undefined && this.noticeDeadline <= observed) {
        this.currentSnapshot = { ...this.currentSnapshot, transport: { ...this.currentSnapshot.transport, noticeDelay: "finished" } };
      }
      if (this.recoveryDeadline !== undefined && this.recoveryDeadline <= observed) {
        this.heldPicture.clear(); this.noticeDeadline = undefined; this.recoveryDeadline = undefined;
      }
      this.scheduleTransportNotice(observed);
      this.publish();
    });
  }

  private receiveJoinResult(message: FleetJoinResultMessage): void {
    const answer = this.joinAnswers.get(message.joinRequestId);
    if (!this.joinAnswerAvailable || answer === undefined || answer.status === "admitted"
      || (answer.status === "incomplete" && message.status !== "admitted")
      || (message.requestId !== undefined && message.requestId !== answer.requestId)
      || (message.requestId === undefined && (message.status === "approved" || message.status === "denied"))) return;
    const text = message.status === "admitted" ? "Admitted"
      : message.status === "approved" ? "Approved"
      : message.status === "denied" ? "Denied"
      : message.status === "incomplete" ? `Admission incomplete: ${message.reason ?? "Host setup unconfirmed"}`
      : message.refusal ?? `Could not admit: ${message.reason ?? "Admission unconfirmed"}`;
    this.joinAnswers.set(message.joinRequestId, { ...answer, sending: false, status: message.status, text });
    this.publish();
  }

  public receive(message: ServerMessage): void {
    if (message.type === "local-sign-ins-changed") {
      this.localSignInRevision += 1;
      this.publish();
      return;
    }
    if (message.type === "fleet.join.result") {
      this.receiveJoinResult(message);
      return;
    }
    if (message.type === "update.notice") {
      this.receiveUpdateNotice(message);
      return;
    }
    if (message.type === "fleet.join.requests") {
      const nextJoins = reduceJoinRequests(this.joinRequests, message);
      if (nextJoins !== this.joinRequests) {
        this.joinRequests = nextJoins;
        this.publish();
      }
      return;
    }
    if (!isFleetFeedMessage(message)) {
      return;
    }

    try {
      const observedAt = this.now();
      const receivedAtMs = this.monotonicNow();
      if (message.type === "agent.state") this.recordReplayAgent(message);
      if (this.bufferReplayAgent(message, observedAt, receivedAtMs)) {
        return;
      }
      const previousAgents = this.currentSnapshot.agents;
      this.currentSnapshot = reduceFleetMessage(
        this.currentSnapshot,
        message,
        observedAt,
        receivedAtMs,
      );
      this.recordReading(message, previousAgents, observedAt);
      this.releaseDisplay(message);
      switch (message.type) {
        case "agent.feed.status": {
          const nodeId = message.nodeId as string;
          switch (message.status) {
            case "feed-unavailable":
              this.beginFeedRecovery(nodeId);
              break;
            case "feed-available":
              this.applyPendingReplayAgents(nodeId);
              this.dropUncarriedAgents(nodeId);
              this.settleMissingSuccessors(nodeId);
              for (const key of this.lastReadings.keys()) if (!this.currentSnapshot.agents.some((agent) => `${agent.machine}\u0000${agent.id}` === key)) this.lastReadings.delete(key);
              break;
          }
          break;
        }
      }
      this.publish();
    } catch (error: unknown) {
      this.reportProtocolError(error);
    }
  }

  private releaseDisplay(message: FleetFeedMessage): void {
    const machine = message.nodeId;
    if (machine === undefined) return;
    if (message.type === "agent.feed.status") {
      this.heldPicture.delete(machine);
      this.browserReplay.delete(machine);
      return;
    }
    const picture = this.heldPicture.get(machine);
    if (picture !== undefined) picture.agents = picture.agents.filter((agent) => agent.id !== message.agentId || agent.occurrenceId !== message.occurrenceId);
  }

  private recordReplayAgent(message: AgentStateMessage): void {
    const machine = message.nodeId;
    if (machine === undefined) return;
    if (!this.carriedLaunches.has(machine) && (this.browserReplay.has(machine) || !this.currentSnapshot.feeds.some((feed) => feed.machine === machine))) {
      this.carriedLaunches.set(machine, new Set());
    }
    this.carriedLaunches.get(machine)?.add(launchKey(message.agentId, message.occurrenceId));
  }

  public markTransportUnavailable(holdPicture = true): void {
    const picture = this.snapshot();
    const clearedPicture = !holdPicture && (this.heldPicture.size > 0 || this.dropSequence !== 0);
    if (!holdPicture) {
      this.heldPicture.clear(); this.browserReplay.clear(); this.lastReadings.clear();
      this.dropSequence = 0; this.displayDeadlines.clear(); this.recoveryDeadline = undefined; this.noticeDeadline = undefined;
      this.scheduleTransportNotice();
    }
    this.pendingReplayAgents.clear();
    this.carriedLaunches.clear();
    const currentTransport = this.currentSnapshot.transport;
    const changed = this.setNegotiatedVersion(undefined, [], "defer");
    this.setTransportState("down", undefined, { picture: holdPicture ? picture : null });
    if ((changed || clearedPicture) && this.currentSnapshot.transport === currentTransport) this.publish();
  }

  public reportProtocolError(error: unknown): void {
    this.onProtocolError(asError(error));
  }

  private publish(): void {
    for (const listener of this.listeners) {
      listener(this.snapshot());
    }
  }

  private bufferReplayAgent(
    message: FleetFeedMessage,
    observedAt: string,
    receivedAtMs: number,
  ): boolean {
    if (message.type !== "agent.state") {
      return false;
    }
    const nodeId = message.nodeId as string;
    const pendingAgents = this.pendingReplayAgents.get(nodeId);
    if (pendingAgents === undefined) {
      return false;
    }
    // Keyed by agent id, which names one terminal for the daemon's lifetime, so a
    // starting frame and the session it hands over to share one buffered slot.
    const bufferedAgent = pendingAgents.get(message.agentId);
    if (
      message.sessionId === null
      && bufferedFrameCarriesSession(bufferedAgent?.message, message.occurrenceId)
    ) {
      return true;
    }
    if (!hasDepartedLaunch(this.currentSnapshot, nodeId, message.occurrenceId)) {
      pendingAgents.set(message.agentId, { message, observedAt, receivedAtMs });
    }
    return true;
  }

  private beginFeedRecovery(nodeId: string): void {
    if (!this.pendingReplayAgents.has(nodeId)) {
      this.pendingReplayAgents.set(nodeId, new Map());
    }
    if (!this.carriedLaunches.has(nodeId)) {
      this.carriedLaunches.set(nodeId, new Set());
    }
  }

  /**
   * The feed sends a machine's whole roster before its status, so a feed row it did not carry is
   * a launch that ended while the page could not see its feed. Rows the page spawned itself stay.
   */
  private dropUncarriedAgents(nodeId: string): void {
    const carried = this.carriedLaunches.get(nodeId);
    this.carriedLaunches.delete(nodeId);
    if (carried === undefined) {
      return;
    }
    this.currentSnapshot = {
      ...this.currentSnapshot,
      agents: this.currentSnapshot.agents.filter((agent) => (
        agent.machine !== nodeId
        || agent.liveness === "pending"
        || carried.has(launchKey(agent.id, agent.occurrenceId))
      )),
    };
  }

  /**
   * The machine's whole roster is in by its status, so a successor a replacement named that is
   * still not listed will not arrive: a feed reset remints every occurrence (CAI-2219). Decided
   * again at every settle, so a successor listed since the last one is no longer missing.
   */
  private settleMissingSuccessors(nodeId: string): void {
    // Keyed by identity alone, as the route resolver finds a link's target.
    const listed = new Set(this.currentSnapshot.agents
      .filter((agent) => agent.machine === nodeId)
      .map((agent) => launchKey(agent.id, agent.occurrenceId)));
    this.currentSnapshot = {
      ...this.currentSnapshot,
      departures: this.currentSnapshot.departures.map((departure) => (
        departure.machine !== nodeId || departure.replacedBy === undefined
          ? departure
          : withSuccessorMissing(
              departure,
              !listed.has(launchKey(departure.agentId, departure.replacedBy.occurrenceId)),
            )
      )),
    };
  }

  private applyPendingReplayAgents(nodeId: string): void {
    const pendingAgents = this.pendingReplayAgents.get(nodeId);
    this.pendingReplayAgents.delete(nodeId);
    if (pendingAgents === undefined) {
      return;
    }
    for (const pendingAgent of pendingAgents.values()) {
      const previousAgents = this.currentSnapshot.agents;
      this.currentSnapshot = reduceFleetMessage(
        this.currentSnapshot,
        pendingAgent.message,
        pendingAgent.observedAt,
        pendingAgent.receivedAtMs,
      );
      this.recordReading(pendingAgent.message, previousAgents, pendingAgent.observedAt);
    }
  }
}

function withSuccessorMissing(departure: DepartedAgent, missing: boolean): DepartedAgent {
  if (missing) {
    return departure.successorMissing === true ? departure : { ...departure, successorMissing: true };
  }
  if (departure.successorMissing === undefined) {
    return departure;
  }
  const listedAgain = { ...departure };
  delete listedAgain.successorMissing;
  return listedAgain;
}

function launchKey(agentId: string, occurrenceId: string | undefined): string {
  return `${agentId}\u0000${occurrenceId ?? ""}`;
}

// Only within one launch: a later launch's starting frame is the terminal's current
// truth and takes the slot from a buffered frame the launch it replaced had reached.
function bufferedFrameCarriesSession(
  message: FleetFeedMessage | undefined,
  occurrenceId: string,
): boolean {
  return message?.type === "agent.state"
    && message.sessionId !== null
    && message.occurrenceId === occurrenceId;
}

function isFleetFeedMessage(message: ServerMessage): message is FleetFeedMessage {
  return message.type === "agent.state"
    || message.type === "agent.gone"
    || message.type === "agent.feed.status";
}

interface BufferedReplayAgent {
  message: FleetFeedMessage;
  observedAt: string;
  receivedAtMs: number;
}

function defaultMonotonicNow(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

function cloneSnapshot(snapshot: FleetSnapshot): FleetSnapshot {
  return {
    agents: snapshot.agents.map((agent) => ({ ...agent })),
    feeds: snapshot.feeds.map((machineFeed) => ({ ...machineFeed })),
    departures: snapshot.departures.map((departure) => ({ ...departure })),
    transport: { ...snapshot.transport },
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Connection-owned offers and reader health need a fresh machine status after transport loss. */
function withdrawnConnectionReadings(machineFeed: MachineFeed): MachineFeed {
  const listsActions = machineFeed.actionCapabilities !== undefined && machineFeed.actionCapabilities.length > 0;
  if (!listsActions && machineFeed.reason === undefined && machineFeed.guardedStop === undefined && machineFeed.clearLine === undefined && machineFeed.museSwitch === undefined && machineFeed.promptAttachments === undefined && machineFeed.terminals === undefined && machineFeed.corpusHelper === undefined && machineFeed.corpusHost === undefined) {
    return machineFeed;
  }
  const withdrawn = { ...machineFeed };
  if (withdrawn.promptAttachments === true) withdrawn.promptAttachmentsAwaited = true;
  delete withdrawn.reason;
  delete withdrawn.promptAttachments;
  delete withdrawn.guardedStop;
  delete withdrawn.clearLine;
  delete withdrawn.museSwitch;
  delete withdrawn.terminals;
  delete withdrawn.corpusHelper;
  delete withdrawn.corpusHost;
  return listsActions ? { ...withdrawn, actionCapabilities: [] } : withdrawn;
}
