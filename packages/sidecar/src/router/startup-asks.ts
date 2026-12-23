import { readComposer } from "@cairn/connector";
import { fleetParentRefFromWire, isSetupCheckAgentName, isStartingAgentStuck, resolveFleetParentRef, startingStuckThresholdSeconds } from "@cairn/contract";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { FeedConsumer } from "../feed/consumer.ts";
import type { AgentFeedMessage, AttributedAgentStateMessage } from "../feed/types.ts";
import type { StartupAsk, StartupAskPost } from "../operator-asks.ts";
import { startupClassifiers } from "../spawn-relay.ts";

const RETRY_MS = 30_000;
const SCREEN_LINES = 80;

const NOT_READY = "Not ready after 2 minutes";

// The ask names the screen and never quotes it: a screen can hold a key.
const SCREEN_WORDS: Readonly<Record<string, string>> = {
  "hooks-review": "Hooks need review",
  "custom-api-key": "Asking about an API key",
  "folder-trust": "Asking to trust its folder",
  "agent-command-not-found": "Agent command not found",
  "codex-sign-in": "Asking to sign in",
  "claude-theme-selection": "Asking for a theme",
  "claude-login": "Asking to sign in",
  "claude-onboarding": "On its first-run screen",
  "claude-welcome": "On its welcome screen",
  "shell-prompt": "At a shell prompt",
};

type State = AttributedAgentStateMessage["message"];

type Row = { nodeId: string; message: State; cancel: (() => void) | undefined; due: boolean; raising: boolean };

type Options = Readonly<{
  feed: Pick<FeedConsumer, "subscribe" | "onRosterComplete" | "getRoster" | "absenceProvenFor">;
  asks: Readonly<{
    openStartupAsks: () => readonly StartupAsk[];
    /** A refusal comes back as words. */
    postStartupAsk: (post: StartupAskPost) => string | undefined;
    withdrawStartupAsk: (id: string) => void;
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

/** A start Cairn made, setup checks aside, whose row the card would call stuck once it is old enough. */
const slowStart = (message: State): boolean => message.state === "starting" && typeof message.cairnAgentId === "string"
  && !isSetupCheckAgentName(message.agentName ?? message.name)
  && isStartingAgentStuck({ liveness: "starting", inputReady: message.inputReady, hasWorked: message.hasWorked,
    startingSeconds: startingStuckThresholdSeconds });

const ready = (message: State): boolean => message.inputReady === true
  || (message.sessionId != null && (message.state === "running" || message.state === "waiting"));

/**
 * One operator ask for each agent that stays stuck while starting, and its withdrawal once the agent
 * is ready or gone. Only the 120-second clocks live here; open asks are matched by their stored row.
 */
export class StartupAsks {
  private readonly rows = new Map<string, Row>();
  private readonly timer: FenceReadinessTimer;
  private readonly subscriptions: readonly (() => void)[];
  private closed = false;

  public constructor(private readonly options: Options) {
    this.timer = options.timer ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay).unref();
      return () => clearTimeout(timer);
    });
    this.endWhere(ask => !options.inFleet(ask.nodeId));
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
    if (message.type === "agent.feed.status") return;
    if (message.type === "agent.gone") {
      this.endWhere(ask => ask.nodeId === nodeId && ask.occurrenceId === message.occurrenceId);
      return;
    }
    this.endWhere(ask => ask.nodeId === nodeId && ask.agentId === message.agentId && ask.occurrenceId !== message.occurrenceId);
    if (ready(message)) {
      this.endWhere(ask => ask.nodeId === nodeId && ask.occurrenceId === message.occurrenceId);
      return;
    }
    const rowKey = key(nodeId, message.occurrenceId);
    const known = this.rows.get(rowKey);
    if (known !== undefined) {
      known.message = message;
      if (known.due) void this.raise(rowKey, known);
      return;
    }
    if (!slowStart(message) || this.askFor(nodeId, message) !== undefined) return;
    const row: Row = { nodeId, message, cancel: undefined, due: false, raising: false };
    this.rows.set(rowKey, row);
    this.arm(rowKey, row, startingStuckThresholdSeconds * 1_000);
  }

  private arm(rowKey: string, row: Row, delay: number): void {
    row.due = false;
    row.cancel = this.timer(() => { void this.raise(rowKey, row); }, delay);
  }

  private askFor(nodeId: string, { agentId, occurrenceId }: State): StartupAsk | undefined {
    return this.options.asks.openStartupAsks()
      .find(ask => ask.nodeId === nodeId && ask.agentId === agentId && ask.occurrenceId === occurrenceId);
  }

  private listed(row: Row): boolean {
    return this.options.feed.getRoster().some(entry => entry.nodeId === row.nodeId
      && entry.message.occurrenceId === row.message.occurrenceId);
  }

  private async raise(rowKey: string, row: Row): Promise<void> {
    row.due = true;
    if (row.raising) return;
    // Unlisted means the feed is down or the agent left; the next word about it decides.
    if (!this.listed(row) || !slowStart(row.message)) return;
    row.raising = true;
    const screen = await this.screenWords(row);
    row.raising = false;
    if (this.closed || this.rows.get(rowKey) !== row || !this.listed(row) || !slowStart(row.message)) return;
    // At an empty prompt the agent is ready, whatever older words are above it. Its next state starts a new clock.
    const refusal = screen === undefined ? undefined : this.post(row, screen);
    if (refusal === undefined) {
      row.cancel?.();
      this.rows.delete(rowKey);
      return;
    }
    this.options.onError(new Error(`Start-up ask not posted: ${refusal}`));
    this.arm(rowKey, row, RETRY_MS);
  }

  private async screenWords(row: Row): Promise<string | undefined> {
    try {
      const text = await this.options.readScreen(row.nodeId, row.message.paneId, SCREEN_LINES);
      if (readComposer(text) === "ready") return undefined;
      const code = startupClassifiers.find(classifier => classifier.matches(text))?.code;
      return (code === undefined ? undefined : SCREEN_WORDS[code]) ?? NOT_READY;
    } catch (error: unknown) {
      this.options.onError(new Error("Start-up screen not read", { cause: error }));
      return "Screen not read";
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
      startup: { nodeId, agentId: message.agentId, occurrenceId: message.occurrenceId },
    });
  }

  private rosterComplete(nodeId: string): void {
    if (!this.options.feed.absenceProvenFor(nodeId)) return;
    const present = new Set(this.options.feed.getRoster({ completedOnly: true })
      .filter(entry => entry.nodeId === nodeId).map(entry => entry.message.occurrenceId));
    this.endWhere(ask => ask.nodeId === nodeId && !present.has(ask.occurrenceId));
  }

  /** Drops the waiting clocks and withdraws the open asks that match. */
  private endWhere(matches: (ask: Readonly<{ nodeId: string; agentId: string; occurrenceId: string }>) => boolean): void {
    for (const [rowKey, row] of this.rows) {
      if (!matches({ nodeId: row.nodeId, agentId: row.message.agentId, occurrenceId: row.message.occurrenceId })) continue;
      row.cancel?.();
      this.rows.delete(rowKey);
    }
    for (const ask of this.options.asks.openStartupAsks()) if (matches(ask)) this.options.asks.withdrawStartupAsk(ask.id);
  }
}
