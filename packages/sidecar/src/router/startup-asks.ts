import { readComposer } from "@cairn/connector";
import { fleetParentRefFromWire, isSetupCheckAgentName, isStartingAgentStuck, resolveFleetParentRef, startingStuckThresholdSeconds } from "@cairn/contract";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { FeedConsumer } from "../feed/consumer.ts";
import type { AgentFeedMessage, AttributedAgentStateMessage } from "../feed/types.ts";
import type { StartupAsk, StartupAskPost } from "../operator-asks.ts";
import { startupClassifiers } from "../spawn-relay.ts";

const RETRY_MS = 30_000;
const SCREEN_LINES = 80;
const SCREEN_READS = 5;

const NOT_READY = "Not ready after 2 minutes";

// The ask names the screen and never quotes it: a screen can hold a key.
const SCREEN_WORDS: ReadonlyMap<string, string> = new Map([
  ["hooks-review", "Hooks need review"],
  ["custom-api-key", "Asking about an API key"],
  ["folder-trust", "Asking to trust its folder"],
  ["agent-command-not-found", "Agent command not found"],
  ["codex-sign-in", "Asking to sign in"],
  ["claude-theme-selection", "Asking for a theme"],
  ["claude-login", "Asking to sign in"],
  ["claude-onboarding", "On its first-run screen"],
  ["claude-welcome", "On its welcome screen"],
  ["shell-prompt", "At a shell prompt"],
]);

type State = AttributedAgentStateMessage["message"];

type Row = { nodeId: string; message: State; cancel: (() => void) | undefined; due: boolean; raising: boolean; lost: boolean;
  /** For a row that needs a matched screen: no further read. */ settled: boolean;
  failedReads: number; retry: boolean };
type Screen = Readonly<{ kind: "known"; words: string } | { kind: "unknown" | "ready" | "unread" }>;

type Options = Readonly<{
  feed: Pick<FeedConsumer, "subscribe" | "onRosterComplete" | "getRoster" | "absenceProvenFor">;
  asks: Readonly<{
    openStartupAsks: () => readonly StartupAsk[];
    /** A refusal comes back as words. */
    postStartupAsk: (post: StartupAskPost) => string | undefined;
    withdrawStartupAsk: (id: string) => void;
    moveStartupAsk: (id: string, occurrenceId: string) => void;
  }>;
  readScreen: (nodeId: string, paneId: string, lines: number) => Promise<string>;
  owner: (nodeId: string) => string | undefined;
  crew: (nodeId: string) => string | undefined;
  directorNode: () => string | undefined;
  inFleet: (nodeId: string) => boolean;
  timer?: FenceReadinessTimer | undefined;
  onError: (error: Error) => void;
}>;

const key = (nodeId: string, occurrenceId: string): string => `${nodeId}\0${occurrenceId}`;

/** A start Cairn made, setup checks aside. */
const cairnStart = (message: State): boolean => typeof message.cairnAgentId === "string"
  && !isSetupCheckAgentName(message.agentName ?? message.name);

/** A row the card and the rail would call stuck once it is old enough. */
const slowStart = (message: State): boolean => message.state === "starting" && cairnStart(message)
  && isStartingAgentStuck({ liveness: "starting", inputReady: message.inputReady, hasWorked: message.hasWorked,
    startingSeconds: startingStuckThresholdSeconds });

// Some start-up screens read as a question or unknown, with a session, so the screen has to say which it is.
const needsMatchedScreen = (message: State): boolean => message.state === "question" || message.state === "unknown";
const askingAtStart = (message: State): boolean => needsMatchedScreen(message) && cairnStart(message)
  && message.inputReady !== true && message.hasWorked !== true;

const launchKey = (nodeId: string, { agentId, cairnAgentId }: State): string => `${nodeId}\0${agentId}\0${cairnAgentId ?? ""}`;

const ready = (message: State): boolean => message.inputReady === true
  || (message.sessionId != null && (message.state === "running" || message.state === "waiting"));

/** Only a host with a fleet uplink watches for stuck starts. */
export const startupAsksFor = (fleet: boolean, options: Options): StartupAsks | undefined =>
  fleet ? new StartupAsks(options) : undefined;

/**
 * One operator ask for each agent that stays stuck while starting or at a start-up screen, and its
 * withdrawal once the agent is ready or gone. Only the 120-second clocks live here; open asks are matched by their stored row.
 */
export class StartupAsks {
  private readonly rows = new Map<string, Row>();
  private readonly timer: FenceReadinessTimer;
  private readonly subscriptions: readonly (() => void)[];
  private closed = false;
  /** Starts seen working or waiting: a later screen of theirs is never a start-up screen. */
  private readonly worked = new Set<string>();
  /** Asks from before a restart or a feed gap, not yet matched to a row again. */
  private readonly unmatched: Set<string>;

  private readonly options: Options;

  public constructor(options: Options) {
    this.options = options;
    this.timer = options.timer ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay).unref();
      return () => clearTimeout(timer);
    });
    this.endWhere(ask => !options.inFleet(ask.nodeId));
    this.unmatched = new Set(options.asks.openStartupAsks().map(ask => ask.id));
    this.subscriptions = [
      options.feed.onRosterComplete(nodeId => this.rosterComplete(nodeId)),
      options.feed.subscribe(message => this.received(message)),
    ];
  }

  public close(): void {
    this.closed = true;
    for (const unsubscribe of this.subscriptions) unsubscribe();
    for (const row of this.rows.values()) row.cancel?.();
    this.rows.clear();
  }

  public removeMachine(nodeId: string): void {
    this.endWhere(ask => ask.nodeId === nodeId);
  }

  private received({ nodeId, message }: AgentFeedMessage): void {
    // A feed gap says nothing about the agent, so it ends no ask.
    if (message.type === "agent.feed.status") {
      if (message.status !== "feed-available") this.lostSight(nodeId);
      return;
    }
    if (message.type === "agent.gone") {
      this.endWhere(ask => ask.nodeId === nodeId && ask.occurrenceId === message.occurrenceId);
      return;
    }
    if (message.state === "running" || message.state === "waiting" || message.hasWorked === true) {
      this.worked.add(launchKey(nodeId, message));
    }
    this.adopt(nodeId, message);
    const { agentId, occurrenceId, cairnAgentId } = message;
    this.endWhere(ask => ask.nodeId === nodeId && ask.agentId === agentId
      && (ask.occurrenceId !== occurrenceId || typeof cairnAgentId === "string" && ask.cairnAgentId !== cairnAgentId));
    if (ready(message)) {
      this.endWhere(ask => ask.nodeId === nodeId && ask.occurrenceId === message.occurrenceId);
      return;
    }
    const rowKey = key(nodeId, message.occurrenceId);
    const known = this.rows.get(rowKey);
    if (known !== undefined) {
      known.message = message;
      if (known.due) void this.raise(known);
      return;
    }
    if (!this.stuck(nodeId, message) || this.askFor(nodeId, message) !== undefined) return;
    const row: Row = { nodeId, message, cancel: undefined, due: false, raising: false, lost: false, settled: false, failedReads: 0, retry: false };
    this.rows.set(rowKey, row);
    this.arm(row, startingStuckThresholdSeconds * 1_000);
  }

  private lostSight(nodeId: string): void {
    for (const ask of this.options.asks.openStartupAsks()) if (ask.nodeId === nodeId) this.unmatched.add(ask.id);
    for (const row of this.rows.values()) if (row.nodeId === nodeId) row.lost = true;
  }

  // After a restart or a feed gap a sessionless agent has a new occurrence ID; its Cairn ID says it is the same start.
  private adopt(nodeId: string, { agentId, occurrenceId, cairnAgentId }: State): void {
    for (const ask of this.options.asks.openStartupAsks()) {
      if (!this.unmatched.has(ask.id) || ask.nodeId !== nodeId || ask.agentId !== agentId || ask.cairnAgentId !== cairnAgentId) continue;
      this.unmatched.delete(ask.id);
      if (ask.occurrenceId !== occurrenceId) this.options.asks.moveStartupAsk(ask.id, occurrenceId);
    }
    for (const [rowKey, row] of this.rows) {
      if (!row.lost || row.nodeId !== nodeId || row.message.agentId !== agentId || row.message.cairnAgentId !== cairnAgentId) continue;
      row.lost = false;
      this.rows.delete(rowKey);
      row.message = { ...row.message, occurrenceId };
      this.rows.set(key(nodeId, occurrenceId), row);
    }
  }

  private arm(row: Row, delay: number): void {
    row.due = false;
    row.cancel = this.timer(() => { void this.raise(row); }, delay);
  }

  private stuck(nodeId: string, message: State): boolean {
    return slowStart(message) || askingAtStart(message) && !this.worked.has(launchKey(nodeId, message));
  }

  private askFor(nodeId: string, { agentId, occurrenceId }: State): StartupAsk | undefined {
    return this.options.asks.openStartupAsks()
      .find(ask => ask.nodeId === nodeId && ask.agentId === agentId && ask.occurrenceId === occurrenceId);
  }

  private listed(row: Row): boolean {
    return this.options.feed.getRoster().some(entry => entry.nodeId === row.nodeId
      && entry.message.occurrenceId === row.message.occurrenceId);
  }

  private async raise(row: Row): Promise<void> {
    const rowKey = (): string => key(row.nodeId, row.message.occurrenceId);
    row.due = true;
    if (row.raising) return;
    // Unlisted means the feed is down or the agent left; the next word about it decides.
    if (!this.listed(row) || !this.stuck(row.nodeId, row.message)) return;
    if (needsMatchedScreen(row.message) && row.settled) return;
    row.raising = true;
    const screen = await this.readStartupScreen(row);
    row.raising = false;
    if (this.closed || this.rows.get(rowKey()) !== row || !this.listed(row) || !this.stuck(row.nodeId, row.message)) return;
    const asking = needsMatchedScreen(row.message);
    if (asking && screen.kind !== "known") {
      this.leaveQuestion(row, screen.kind === "unread");
      return;
    }
    // At an empty prompt the agent is ready, whatever older words are above it. Its next state starts a new clock.
    const refusal = screen.kind === "ready" ? undefined : this.post(row,
      screen.kind === "known" ? screen.words : screen.kind === "unread" ? "Screen not read" : NOT_READY);
    if (refusal === undefined) {
      row.cancel?.();
      this.rows.delete(rowKey());
      return;
    }
    this.options.onError(new Error(`Start-up ask not posted: ${refusal}`));
    this.arm(row, RETRY_MS);
  }

  /** Without a matched screen nothing is raised. A failed read is tried again with a later complete list. */
  private leaveQuestion(row: Row, unread: boolean): void {
    row.due = false;
    row.failedReads += 1;
    if (!unread || row.failedReads >= SCREEN_READS) {
      row.settled = true;
      return;
    }
    row.cancel = this.timer(() => { row.retry = true; }, RETRY_MS * 2 ** (row.failedReads - 1));
  }

  private async readStartupScreen(row: Row): Promise<Screen> {
    try {
      const text = await this.options.readScreen(row.nodeId, row.message.paneId, SCREEN_LINES);
      if (readComposer(text) === "ready") return { kind: "ready" };
      const code = startupClassifiers.find(classifier => classifier.matches(text))?.code;
      const words = code === undefined ? undefined : SCREEN_WORDS.get(code);
      return words === undefined ? { kind: "unknown" } : { kind: "known", words };
    } catch (error: unknown) {
      this.options.onError(new Error("Start-up screen not read", { cause: error }));
      return { kind: "unread" };
    }
  }

  private post(row: Row, screen: string): string | undefined {
    const { nodeId, message } = row;
    const parent = message.parentRef === undefined ? undefined : resolveFleetParentRef(
      this.options.feed.getRoster({ completedOnly: true }).map(entry => ({ ...entry.message, nodeId: entry.nodeId })),
      fleetParentRefFromWire(message.parentRef));
    const ownerNode = parent?.nodeId ?? this.options.directorNode() ?? nodeId;
    const named = `${message.agentName ?? message.name} on ${nodeId}`;
    return this.options.asks.postStartupAsk({
      machine: nodeId,
      owner: this.options.owner(ownerNode),
      crew: parent === undefined ? undefined : this.options.crew(parent.nodeId),
      title: `${named} needs you`,
      body: screen,
      // cairnStart has already required the Cairn ID.
      startup: { nodeId, agentId: message.agentId, occurrenceId: message.occurrenceId, cairnAgentId: message.cairnAgentId! },
    });
  }

  private rosterComplete(nodeId: string): void {
    for (const row of this.rows.values()) {
      if (row.nodeId !== nodeId || !row.retry) continue;
      row.retry = false;
      void this.raise(row);
    }
    if (!this.options.feed.absenceProvenFor(nodeId)) return;
    const present = new Set(this.options.feed.getRoster({ completedOnly: true })
      .filter(entry => entry.nodeId === nodeId).map(entry => entry.message.occurrenceId));
    this.endWhere(ask => ask.nodeId === nodeId && !present.has(ask.occurrenceId));
  }

  /** Drops the waiting clocks and withdraws the open asks that match. */
  private endWhere(matches: (ask: Readonly<{ nodeId: string; agentId: string; occurrenceId: string; cairnAgentId: string }>) => boolean): void {
    for (const [rowKey, row] of this.rows) {
      const { agentId, occurrenceId, cairnAgentId } = row.message;
      if (!matches({ nodeId: row.nodeId, agentId, occurrenceId, cairnAgentId: cairnAgentId! })) continue;
      row.cancel?.();
      this.rows.delete(rowKey);
    }
    for (const ask of this.options.asks.openStartupAsks()) if (matches(ask)) this.options.asks.withdrawStartupAsk(ask.id);
  }
}
