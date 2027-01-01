import { readFileSync } from "node:fs";
import type { SupportedAgentKind } from "@cairn/contract";
import { QuestionIdentityTracker } from "../src/answer/index.ts";
import {
  FeedConsumer,
  type AgentFeedMessage,
  type DaemonAgentStatus,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedConsumerOptions,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type QuestionObserver,
  type QuestionPaneReader,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "../src/feed/index.ts";

const FIXTURE_DIRECTORY = new URL("./fixtures/answer/", import.meta.url);

export function readAnswerFixture(fileName: string): string {
  return readFileSync(new URL(fileName, FIXTURE_DIRECTORY), "utf8");
}

export const CLAUDE_APPROVAL_SCREEN = readAnswerFixture("claude-approval-visible.txt");
export const CLAUDE_QUESTION_SCREEN = readAnswerFixture("claude-question-visible.txt");
export const CLAUDE_QUESTION_NARROW_SCREEN = readAnswerFixture(
  "claude-question-narrow-visible.txt",
);
const PROMPT_FIXTURE_DIRECTORY = new URL("./fixtures/prompt/", import.meta.url);

export function readPromptFixture(fileName: string): string {
  return readFileSync(new URL(fileName, PROMPT_FIXTURE_DIRECTORY), "utf8");
}

export const CODEX_PROSE_QUESTION_SCREEN = readPromptFixture("codex-mac-prose-question-0159-ansi.txt");

export const CLAUDE_EMPTY_PROMPT_SCREEN = readPromptFixture("claude-mac-idle.txt");
export const CODEX_EMPTY_PROMPT_SCREEN = readPromptFixture("codex-mac-postturn-idle-ansi.txt");
export const CODEX_APPROVAL_SCREEN = readPromptFixture("codex-mac-approval-ansi.txt");

export const PLAIN_SHELL_SCREEN = [
  "operator@machine cairn % ls",
  "packages",
  "README.md",
  "operator@machine cairn %",
].join("\n");

type ScheduledTimer = Readonly<{ callback: () => void; dueAt: number }>;

/**
 * A clock the reads can be stepped against. Every step drains microtasks, because a read settles
 * on a promise, and a test that only advanced time would assert against a frame not yet published.
 */
export class FakeClock {
  private readonly timers = new Map<number, ScheduledTimer>();
  private nextHandleId = 1;
  private currentTimeMs = 0;

  public get activeTimerCount(): number {
    return this.timers.size;
  }

  public now(): string {
    return new Date(this.currentTimeMs).toISOString();
  }

  public schedule(callback: () => void, delayMs: number): number {
    const handleId = this.nextHandleId;
    this.nextHandleId += 1;
    this.timers.set(handleId, { callback, dueAt: this.currentTimeMs + delayMs });
    return handleId;
  }

  public cancel(handleId: number): void {
    this.timers.delete(handleId);
  }

  public async flush(): Promise<void> {
    for (let drainIndex = 0; drainIndex < 8; drainIndex += 1) {
      await Promise.resolve();
    }
  }

  public async advance(milliseconds: number): Promise<void> {
    const targetTimeMs = this.currentTimeMs + milliseconds;
    for (;;) {
      const earliest = this.findEarliestTimer();
      if (earliest === undefined || earliest.timer.dueAt > targetTimeMs) {
        break;
      }
      // Time moves to each timer in turn, so a callback that arms the next one still fires
      // inside this advance rather than being left behind a clock that already jumped.
      this.currentTimeMs = Math.max(this.currentTimeMs, earliest.timer.dueAt);
      this.timers.delete(earliest.handleId);
      earliest.timer.callback();
      await this.flush();
    }
    this.currentTimeMs = targetTimeMs;
    await this.flush();
  }

  private findEarliestTimer(): { handleId: number; timer: ScheduledTimer } | undefined {
    let earliest: { handleId: number; timer: ScheduledTimer } | undefined;
    for (const [handleId, timer] of this.timers) {
      if (earliest === undefined || timer.dueAt < earliest.timer.dueAt) {
        earliest = { handleId, timer };
      }
    }
    return earliest;
  }
}

export async function withFakeClock<TResult>(
  run: (clock: FakeClock) => Promise<TResult>,
): Promise<TResult> {
  const clock = new FakeClock();
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((callback: Parameters<typeof setTimeout>[0], delayMs?: number) => {
    if (typeof callback !== "function") {
      throw new Error("Fake clock requires a callback");
    }
    return clock.schedule(() => {
      callback();
    }, delayMs ?? 0) as unknown as ReturnType<typeof setTimeout>;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((handle: number) => {
    clock.cancel(handle);
  }) as typeof globalThis.clearTimeout;
  try {
    return await run(clock);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

export class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  private eventListener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.eventListener = listener;
    this.lifecycle = lifecycle;
    return () => {
      this.eventListener = undefined;
      this.lifecycle = undefined;
    };
  }

  public open(generation?: number): void {
    this.requireLifecycle().open(generation);
  }

  public inventorySession(sessionId: string): void {
    this.requireLifecycle().inventorySession?.(sessionId);
  }

  public close(reason: string): void {
    this.requireLifecycle().closed(reason);
  }

  public emit(event: RawFeedEvent): void {
    const listener = this.eventListener;
    if (listener === undefined) {
      throw new Error(`${this.nodeId} has no feed listener`);
    }
    listener(event);
  }

  private requireLifecycle(): FeedSourceLifecycle {
    if (this.lifecycle === undefined) {
      throw new Error(`${this.nodeId} has no feed lifecycle`);
    }
    return this.lifecycle;
  }
}

export type PaneReadRequest = Readonly<{ nodeId: string; paneId: string; lines: number }>;

type PendingRead = {
  readonly request: PaneReadRequest;
  readonly mark: number;
  readonly settle: (paneText: string) => void;
  readonly fail: () => void;
};

/**
 * Serves scripted pane screens. Manual mode holds every read so a test can move the feed under an
 * in-flight result, which is the only way to exercise the fence.
 */
export class ScriptedPaneReader implements QuestionPaneReader {
  public readonly requests: PaneReadRequest[] = [];
  public readonly screens = new Map<string, string>();
  public readonly unreadablePanes = new Set<string>();
  public manual = false;
  public maxConcurrentReadsPerPane = 0;
  /** Stamps each held read with the caller's own liveness mark, so a test can tell stale from live. */
  public issueMark: (paneId: string) => number = () => 0;
  private readonly pending: PendingRead[] = [];
  private readonly inFlightByPane = new Map<string, number>();

  public get pendingCount(): number {
    return this.pending.length;
  }

  public requestCountFor(paneId: string): number {
    return this.requests.filter((request) => request.paneId === paneId).length;
  }

  public async readPane(
    nodeId: string,
    paneId: string,
    lines: number,
  ): Promise<string> {
    const request: PaneReadRequest = { nodeId, paneId, lines };
    this.requests.push(request);
    const inFlight = (this.inFlightByPane.get(paneId) ?? 0) + 1;
    this.inFlightByPane.set(paneId, inFlight);
    this.maxConcurrentReadsPerPane = Math.max(this.maxConcurrentReadsPerPane, inFlight);
    const release = (): void => {
      this.inFlightByPane.set(paneId, (this.inFlightByPane.get(paneId) ?? 1) - 1);
    };
    if (this.unreadablePanes.has(paneId) && !this.manual) {
      release();
      throw new Error(`pane ${paneId} is unreadable`);
    }
    if (!this.manual) {
      release();
      return this.screens.get(paneId) ?? PLAIN_SHELL_SCREEN;
    }
    const mark = this.issueMark(paneId);
    return await new Promise<string>((resolve, reject) => {
      this.pending.push({
        request,
        mark,
        settle: (paneText: string) => {
          release();
          resolve(paneText);
        },
        fail: () => {
          release();
          reject(new Error(`pane ${paneId} is unreadable`));
        },
      });
    });
  }

  public peekOldest(): Readonly<{ paneId: string; mark: number }> | undefined {
    const pending = this.pending[0];
    return pending === undefined
      ? undefined
      : { paneId: pending.request.paneId, mark: pending.mark };
  }

  /** Settles the oldest held read with the pane's current scripted screen. */
  public settleOldest(paneText?: string): PaneReadRequest {
    const pending = this.pending.shift();
    if (pending === undefined) {
      throw new Error("no held pane read to settle");
    }
    pending.settle(paneText ?? this.screens.get(pending.request.paneId) ?? PLAIN_SHELL_SCREEN);
    return pending.request;
  }

  public failOldest(): PaneReadRequest {
    const pending = this.pending.shift();
    if (pending === undefined) {
      throw new Error("no held pane read to fail");
    }
    pending.fail();
    return pending.request;
  }
}

export type ObserverCall = Readonly<{
  kind: "observe" | "lose-continuity";
  paneId: string;
  paneText: string;
  status: DaemonAgentStatus;
  agentKind: SupportedAgentKind | undefined;
}>;

/** Records every tracker call so a test can prove a fenced read touched nothing. */
export class RecordingQuestionObserver implements QuestionObserver {
  public readonly calls: ObserverCall[] = [];
  public readonly tracker: QuestionIdentityTracker;

  public constructor(tracker = new QuestionIdentityTracker()) {
    this.tracker = tracker;
  }

  public get mutationCount(): number {
    return this.calls.length;
  }

  public observePane(
    nodeId: string,
    paneId: string,
    paneText: string,
    status: DaemonAgentStatus,
    agentKind?: SupportedAgentKind,
  ): string | undefined {
    this.calls.push({ kind: "observe", paneId, paneText, status, agentKind });
    return this.tracker.observePane(nodeId, paneId, paneText, status, agentKind);
  }

  public loseContinuity(nodeId: string, paneId: string): void {
    this.calls.push({
      kind: "lose-continuity",
      paneId,
      paneText: "",
      status: "unknown",
      agentKind: undefined,
    });
    this.tracker.loseContinuity(nodeId, paneId);
  }

  public observation(
    nodeId: string,
    paneId: string,
  ): Readonly<{ questionId: string | undefined; acceptsFreeText?: boolean }> | undefined {
    return this.tracker.observation(nodeId, paneId);
  }
}

export function rawAgent(
  suffix: string,
  overrides: Partial<RawAgentSnapshot> = {},
): RawAgentSnapshot {
  return {
    terminal_id: `terminal-${suffix}`,
    agent_status: "working",
    agent: "claude",
    name: `agent-${suffix}`,
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: `session-${suffix}`,
    },
    pane_id: `pane-${suffix}`,
    workspace_id: `workspace-${suffix}`,
    ...overrides,
  };
}

export function agentList(agents: readonly RawAgentSnapshot[]): RawFeedEvent {
  return { event: "agent.list", agents };
}

export function paneClosed(paneId: string, workspaceId = "workspace-a"): RawFeedEvent {
  return { event: "pane.closed", data: { pane_id: paneId, workspace_id: workspaceId } };
}

export type QuestionHarness = Readonly<{
  source: ScriptedFeedSource;
  consumer: FeedConsumer;
  reader: ScriptedPaneReader;
  observer: RecordingQuestionObserver;
  messages: AgentFeedMessage[];
  stateFrames: () => readonly AgentFeedMessage[];
  close: () => void;
}>;

export function createQuestionHarness(
  options: Readonly<{
    nodeId?: string;
    now?: () => string;
    paneReadLines?: number;
    observer?: RecordingQuestionObserver;
    reader?: ScriptedPaneReader;
    extraSources?: readonly ScriptedFeedSource[];
    readsClaudeSessionStatusFor?: FeedConsumerOptions["readsClaudeSessionStatusFor"];
    isKnownStartupScreen?: FeedConsumerOptions["isKnownStartupScreen"];
    onDiagnostic?: FeedConsumerOptions["onDiagnostic"];
  }> = {},
): QuestionHarness {
  const source = new ScriptedFeedSource(options.nodeId ?? "machine-a");
  const reader = options.reader ?? new ScriptedPaneReader();
  const observer = options.observer ?? new RecordingQuestionObserver();
  const messages: AgentFeedMessage[] = [];
  const consumer = new FeedConsumer([source, ...(options.extraSources ?? [])], {
    heartbeatSilenceMs: 60_000,
    ...(options.readsClaudeSessionStatusFor === undefined ? {} : { readsClaudeSessionStatusFor: options.readsClaudeSessionStatusFor }),
    ...(options.isKnownStartupScreen === undefined ? {} : { isKnownStartupScreen: options.isKnownStartupScreen }),
    ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
    ...(options.now === undefined ? {} : { now: options.now }),
    question: {
      observer,
      reader,
      paneReadLines: options.paneReadLines ?? 80,
    },
  });
  const unsubscribe = consumer.subscribe((message) => {
    messages.push(message);
  });
  return {
    source,
    consumer,
    reader,
    observer,
    messages,
    stateFrames: () => messages.filter((message) => message.message.type === "agent.state"),
    close: () => {
      unsubscribe();
      consumer.close();
    },
  };
}

export function lastAgentState(
  messages: readonly AgentFeedMessage[],
  agentId: string,
): { state: string; questionId: string | null; unknownReason?: string; questionAcceptsText?: boolean } | undefined {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]?.message;
    if (message?.type === "agent.state" && message.agentId === agentId) {
      return {
        state: message.state,
        questionId: message.questionId,
        ...(message.unknownReason === undefined ? {} : { unknownReason: message.unknownReason }),
        ...(message.questionAcceptsText === undefined
          ? {}
          : { questionAcceptsText: message.questionAcceptsText }),
      };
    }
  }
  return undefined;
}
