import { randomUUID } from "node:crypto";
import { readComposer } from "@cairn/connector";
import { fleetParentRefFromWire, isSetupCheckAgentName, isStartingAgentStuck, resolveFleetParentRef, startingStuckThresholdSeconds } from "@cairn/contract";
import { stripAnsi } from "../answer/index.ts";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { FeedConsumer } from "../feed/consumer.ts";
import type { AgentFeedMessage, AttributedAgentStateMessage } from "../feed/types.ts";
import type { DismissedStartupAsk, StartupAsk, StartupAskPost } from "../operator-asks.ts";
import { STARTUP_SCREEN_LINES, startupClassifiers, type LostBrief } from "../spawn-relay.ts";
import { LaneFinishedNotices } from "./lane-finished-notices.ts";
import type { ReportPrompts } from "./report-prompts.ts";

const RETRY_MS = 30_000;
/** How often an open or dismissed card's screen is read again, so an answer typed in the terminal closes it. */
const WATCH_MS = 5_000;
const SCREEN_READS = 5;
const EARLY_REPORTS_KEPT = 256;

const BRIEF_WORDS: Readonly<Record<LostBrief, string>> = {
  "started-not-delivered": "Brief not delivered",
  "delivery-unconfirmed": "Brief delivery unconfirmed",
};

/** The question words a stored body was worded from, without the sentence about the brief. */
const questionWords = (body: string): string => {
  for (const words of Object.values(BRIEF_WORDS)) {
    const suffix = `. ${words}`;
    if (body.endsWith(suffix)) return body.slice(0, -suffix.length);
  }
  return body;
};

/** A starting screen is read this early to tell whether it is still changing when the ask is due. */
const EARLY_READ_SECONDS = 90;
/** The longest a moving start-up screen holds its ask back. */
const MOVING_LIMIT_SECONDS = 300;

const notReady = (seconds: number): string => `Not ready after ${seconds / 60} minutes`;

// The ask names the screen and never quotes it: a screen can hold a key.
const SCREEN_WORDS: ReadonlyMap<string, string> = new Map([
  ["claude-auto-default", "Asking about auto mode"],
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

const questionFrom = (words: string, folder: string | undefined): Question =>
  ({ words, folder, known: [...SCREEN_WORDS.values()].includes(words) });

type State = AttributedAgentStateMessage["message"];

type Row = { nodeId: string; message: State; cancel: (() => void) | undefined; due: boolean; raising: boolean; restarted: boolean;
  /** For a row that needs a matched screen: no further read. */ settled: boolean;
  failedReads: number; retry: boolean;
  /** The screen's letters at the early read, until the ask's time first comes. */
  early?: Promise<string | undefined> | undefined; extended: boolean;
  /** The longest wait is over. */
  overdue: boolean; stopClocks: () => void };
/** `screen` and `said` are what an ask posted by this process was worded from. */
type OpenAsk = StartupAsk & Readonly<{ screen?: string | undefined; said?: LostBrief | undefined; paneId?: string | undefined }>;
/** One start in one terminal, under each occurrence ID it has had. */
type Start = { readonly nodeId: string; readonly ids: Set<string>; row: State; brief: LostBrief | undefined;
  worked: boolean; noticed: boolean; /** A screen read for the notice is under way, or too recent. */ checking: boolean };
type Screen = Readonly<{ kind: "known"; words: string } | { kind: "unknown"; letters: string } | { kind: "ready" } | { kind: "unread" }>;

/** The question a card stands for. `known` is false for words that name no recognised question. */
type Question = Readonly<{ words: string; folder: string | undefined; known: boolean }>;
/** Screen watching for one terminal, kept after a card closes or is dismissed while the agent is not ready. */
type Watch = { nodeId: string; agentId: string; askId: string | undefined; paneId: string | undefined; message: State | undefined;
  question: Question | undefined; gone: number; dismissed: boolean; busy: boolean; cancel: (() => void) | undefined };

type Options = Readonly<{
  feed: Pick<FeedConsumer, "subscribe" | "onRosterComplete" | "getRoster" | "absenceProvenFor" | "agentsOn" | "locateOccurrence">;
  asks: Readonly<{
    openStartupAsks: () => readonly StartupAsk[];
    /** A refusal comes back as words. */
    postStartupAsk: (post: StartupAskPost) => string | undefined;
    withdrawStartupAsk: (id: string) => void;
    moveStartupAsk: (id: string, occurrenceId: string) => void;
    rewordStartupAsk: (id: string, body: string) => void;
    /** Start-up asks the operator dismissed, newest first: a dismissal survives a restart. */
    dismissedStartupAsks: () => readonly DismissedStartupAsk[];
    /** Takes the operator-dismissal mark off one ask, because its question is over. */
    clearDismissedStartupAsk: (id: string) => void;
  }>;
  reports: Pick<ReportPrompts, "submitNotice">;
  readScreen: (nodeId: string, paneId: string, lines: number) => Promise<string>;
  owner: (nodeId: string) => string | undefined;
  crew: (nodeId: string) => string | undefined;
  directorNode: () => string | undefined;
  /** True where the fleet registry could not be read, so an unknown answer withdraws nothing. */
  inFleet: (nodeId: string) => boolean;
  timer?: FenceReadinessTimer | undefined;
  onError: (error: Error) => void;
}>;

/** An agent's feed ID is its terminal's ID, so this names one terminal. */
const key = (nodeId: string, id: string): string => `${nodeId}\0${id}`;

/** A start Cairn made, setup checks aside. A start with no session yet has an unproven ID, never a bound one. */
const cairnStart = (message: State): boolean => (message.cairnAgentIdStatus === "bound" || message.cairnAgentIdStatus === "unproven")
  && !isSetupCheckAgentName(message.agentName ?? message.name);

/** A row the card and the rail would call stuck once it is old enough. */
const slowStart = (message: State): boolean => message.state === "starting" && cairnStart(message)
  && isStartingAgentStuck({ liveness: "starting", inputReady: message.inputReady, hasWorked: message.hasWorked,
    startingSeconds: startingStuckThresholdSeconds });

// Some start-up screens read as a question or unknown, with a session, so the screen has to say which it is.
const needsMatchedScreen = (message: State): boolean => message.state === "question" || message.state === "unknown";
const askingAtStart = (message: State): boolean => needsMatchedScreen(message) && cairnStart(message)
  && message.inputReady !== true && message.hasWorked !== true;

const ready = (message: State): boolean => message.inputReady === true || message.hasWorked === true
  || (message.sessionId != null && (message.state === "running" || message.state === "waiting"));

function startupScreenWords(text: string): string | undefined {
  const code = startupClassifiers.find(classifier => classifier.matches(text))?.code;
  return code === undefined ? undefined : SCREEN_WORDS.get(code);
}

export function isKnownStartupScreen(text: string): boolean {
  return readComposer(text) !== "ready" && startupScreenWords(text) !== undefined;
}

// A reconnect gives a start a new occurrence ID. Until a start has a session, which can first appear after
// the reconnect, only its pane, kind and name can tie the two.
const sameStart = (previous: State, next: State): boolean => previous.occurrenceId === next.occurrenceId
  || (previous.sessionId != null ? previous.sessionId === next.sessionId : previous.paneId === next.paneId
    && previous.agentKind === next.agentKind && (previous.agentName ?? previous.name) === (next.agentName ?? next.name));

/** Only a host with a fleet uplink watches for stuck starts. */
export const startupAsksFor = (fleet: boolean, options: Options): StartupAsks | undefined =>
  fleet ? new StartupAsks(options) : undefined;

/**
 * One operator ask for each terminal whose agent stays stuck while starting or at a start-up screen. It is withdrawn
 * once that agent is ready, a complete list no longer has it, its machine left, or its screen shows the question was
 * answered. Only the start-up clocks live here.
 */
export class StartupAsks {
  private readonly rows = new Map<string, Row>();
  /** The open asks by terminal. Only this class changes them, so a feed message reads no store. */
  private readonly open = new Map<string, OpenAsk>();
  /** Screen watches by terminal, for open and for dismissed cards. */
  private readonly watches = new Map<string, Watch>();
  /** By terminal, in memory only: after a sidecar restart a brief's fate is unknown. */
  private readonly starts = new Map<string, Start>();
  /** Reports on occurrences the feed has not published yet, by machine and occurrence. */
  private readonly early = new Map<string, LostBrief | undefined>();
  private readonly timer: FenceReadinessTimer;
  private readonly subscriptions: readonly (() => void)[];
  private closed = false;
  /** Asks whose end is proven and whose withdrawal the store has not recorded, by ask ID. */
  private readonly withdrawing = new Set<string>();
  /**
   * Ends proven before the open asks could be read; `listed` is, per machine, the agents every complete list held.
   * Undefined once the asks are read: until then a post could be a terminal's second ask.
   */
  private unread: { ended: Set<string>; listed: Map<string, ReadonlySet<string>>; left: Set<string> } | undefined =
    { ended: new Set(), listed: new Map(), left: new Set() };
  /** Occurrences seen working or waiting: a later screen of theirs is never a start-up screen. */
  private readonly worked = new Set<string>();

  private readonly options: Options;

  public constructor(options: Options) {
    this.options = options;
    this.timer = options.timer ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay).unref();
      return () => clearTimeout(timer);
    });
    this.load();
    this.subscriptions = [
      options.feed.onRosterComplete(nodeId => this.rosterComplete(nodeId)),
      options.feed.subscribe(message => this.received(message), { screenOnly: true }),
    ];
  }

  public close(): void {
    this.closed = true;
    for (const unsubscribe of this.subscriptions) unsubscribe();
    for (const terminal of [...this.watches.keys()]) this.stopWatch(terminal);
    for (const terminal of [...this.rows.keys()]) this.drop(terminal);
  }

  /** The relay's word on how a start's brief ended; undefined says it arrived. */
  public briefLost(nodeId: string, occurrenceId: string, brief: LostBrief | undefined): void {
    for (const [terminal, start] of this.starts) {
      if (start.nodeId !== nodeId || !start.ids.has(occurrenceId)) continue;
      // The relay reports each start once, so an earlier notice was another start's.
      Object.assign(start, { brief, noticed: false });
      const ask = this.open.get(terminal);
      if (ask !== undefined) this.tell(ask);
      return;
    }
    this.early.set(key(nodeId, occurrenceId), brief);
    // A start the feed never publishes has nothing to drop its entry.
    if (this.early.size > EARLY_REPORTS_KEPT) this.early.delete(this.early.keys().next().value!);
  }

  public removeMachine(nodeId: string): void {
    this.unread?.left.add(nodeId);
    this.endWhere(node => node === nodeId);
  }

  // The sidecar starts even when its ask database cannot be opened.
  private load(): void {
    let asks: readonly StartupAsk[];
    try {
      asks = this.options.asks.openStartupAsks();
    } catch (error: unknown) {
      const cause = error instanceof Error ? error.message : String(error);
      this.options.onError(new Error(`Start-up asks not loaded: ${cause}`, { cause: error }));
      return;
    }
    const proven = this.unread!;
    this.unread = undefined;
    for (const ask of asks) {
      const terminal = key(ask.nodeId, ask.agentId);
      if (proven.ended.has(terminal) || proven.left.has(ask.nodeId) || proven.listed.get(ask.nodeId)?.has(ask.agentId) === false
        || !this.options.inFleet(ask.nodeId)) {
        this.withdraw(ask.id);
        continue;
      }
      // A withdrawal lost with an earlier process can leave the terminal with two asks.
      const twin = this.open.get(terminal);
      if (twin !== undefined) this.withdraw(twin.id);
      this.open.set(terminal, ask);
      // The stored body and folder say which question this card stands for, before any new reading.
      this.startWatch(terminal, ask.nodeId, ask.agentId, ask.id, undefined, undefined,
        questionFrom(questionWords(ask.body), ask.folder), false);
      // A clock started before the asks were read would post a second ask for this terminal.
      this.drop(terminal);
    }
    this.seedDismissed();
  }

  // A dismissal survives a restart: the store says which question the operator waved away, per terminal.
  private seedDismissed(): void {
    let dismissed: readonly DismissedStartupAsk[];
    try {
      dismissed = this.options.asks.dismissedStartupAsks();
    } catch (error: unknown) {
      const cause = error instanceof Error ? error.message : String(error);
      this.options.onError(new Error(`Dismissed start-up asks not loaded: ${cause}`, { cause: error }));
      return;
    }
    for (const ask of dismissed) {
      const terminal = key(ask.nodeId, ask.agentId);
      if (this.open.has(terminal) || this.watches.has(terminal)) continue;
      this.startWatch(terminal, ask.nodeId, ask.agentId, ask.id, undefined, undefined,
        questionFrom(questionWords(ask.body), ask.folder), true);
    }
  }

  // A departure, a feed gap or a new dial says nothing certain about the agent: the next complete list decides.
  private received({ nodeId, message }: AgentFeedMessage): void {
    if (message.type !== "agent.state") return;
    const { agentId, occurrenceId } = message;
    const terminal = key(nodeId, agentId);
    if (message.state === "running" || message.state === "waiting") this.worked.add(key(nodeId, occurrenceId));
    this.track(terminal, nodeId, message);
    const watching = this.watches.get(terminal);
    if (watching !== undefined) Object.assign(watching, { paneId: message.paneId, message });
    if (ready(message)) {
      this.end(terminal);
      return;
    }
    let row = this.rows.get(terminal);
    if (row !== undefined && row.message.occurrenceId !== occurrenceId) {
      this.drop(terminal);
      row = undefined;
    }
    const ask = this.open.get(terminal);
    if (ask !== undefined) {
      this.drop(terminal);
      if (ask.occurrenceId !== occurrenceId) this.move(ask, occurrenceId);
      this.tell(this.open.get(terminal)!);
      this.startWatch(terminal, nodeId, message.agentId, this.open.get(terminal)?.id, message.paneId, message, undefined, false);
      return;
    }
    if (row !== undefined) {
      row.message = message;
      if (row.due) void this.raise(row);
      return;
    }
    if (!this.stuck(nodeId, message)) return;
    this.arm(this.newRow(nodeId, message), startingStuckThresholdSeconds * 1_000);
  }

  /** A row and its two-minute clock for one stuck start, armed by the caller. */
  private newRow(nodeId: string, message: State): Row {
    const row: Row = { nodeId, message, cancel: undefined, due: false, raising: false, restarted: false, settled: false, failedReads: 0, retry: false,
      extended: false, overdue: false, stopClocks: () => undefined };
    this.rows.set(key(nodeId, message.agentId), row);
    if (!needsMatchedScreen(message)) row.stopClocks = this.startClocks(row);
    return row;
  }

  // Both count from the start of the wait, and the early read is armed before the ask's clock so that it is under way then.
  private startClocks(row: Row): () => void {
    const early = this.timer(() => {
      if (this.listed(row) && this.stuck(row.nodeId, row.message)) row.early = this.earlyLetters(row);
    }, EARLY_READ_SECONDS * 1_000);
    const limit = this.timer(() => {
      row.overdue = true;
      if (row.extended) void this.raise(row);
    }, MOVING_LIMIT_SECONDS * 1_000);
    return () => { early(); limit(); };
  }

  private track(terminal: string, nodeId: string, message: State): void {
    let start = this.starts.get(terminal);
    if (start === undefined || !sameStart(start.row, message)) {
      start = { nodeId, ids: new Set(), row: message, brief: undefined, worked: false, noticed: false, checking: false };
      this.starts.set(terminal, start);
    }
    start.ids.add(message.occurrenceId);
    start.row = message;
    const reported = key(nodeId, message.occurrenceId);
    if (this.early.has(reported)) Object.assign(start, { brief: this.early.get(reported), noticed: false });
    this.early.delete(reported);
    // Herdr calls a finished turn done; a prompt answered in an unfocused pane goes to idle.
    start.worked ||= message.state === "running" || message.hasWorked === true
      || this.options.feed.locateOccurrence(nodeId, message.occurrenceId)?.agentStatus === "done";
  }

  private arm(row: Row, delay: number): void {
    row.due = false;
    row.cancel = this.timer(() => { void this.raise(row); }, delay);
  }

  /** An ordinary question the watcher never saw working settles without a card; a restarted clock does not. */
  private questionSettled(row: Row, screen: Screen): boolean {
    return needsMatchedScreen(row.message) && screen.kind !== "known" && !(row.restarted && screen.kind === "unknown");
  }

  private async earlyLetters(row: Row): Promise<string | undefined> {
    const screen = await this.readStartupScreen(row.nodeId, row.message.paneId);
    return screen.kind === "unknown" ? screen.letters : undefined;
  }

  private stuck(nodeId: string, message: State): boolean {
    return slowStart(message) || askingAtStart(message) && !this.worked.has(key(nodeId, message.occurrenceId));
  }

  private listed(row: Row): boolean {
    return this.options.feed.getRoster().some(entry => entry.nodeId === row.nodeId
      && entry.message.occurrenceId === row.message.occurrenceId);
  }

  private async raise(row: Row): Promise<void> {
    const terminal = key(row.nodeId, row.message.agentId);
    row.due = true;
    if (row.raising) return;
    // Unlisted means the feed is down or the agent left; the next word about it decides.
    if (!this.listed(row) || !this.stuck(row.nodeId, row.message) || this.dismissed(terminal)) return;
    if (needsMatchedScreen(row.message) && row.settled) return;
    if (this.unread !== undefined) {
      this.arm(row, RETRY_MS);
      return;
    }
    row.raising = true;
    const screen = await this.readStartupScreen(row.nodeId, row.message.paneId);
    const early = await row.early;
    row.raising = false;
    if (this.closed || this.rows.get(terminal) !== row || !this.listed(row) || !this.stuck(row.nodeId, row.message)) return;
    if (this.questionSettled(row, screen)) {
      this.leaveQuestion(row, screen.kind === "unread");
      return;
    }
    if (this.holdsBack(row, screen, early)) return;
    // At an empty prompt the agent is ready, whatever older words are above it. Its next state starts a new clock.
    const refusal = screen.kind === "ready" ? undefined : this.post(row.nodeId, row.message,
      screen.kind === "known" ? screen.words : screen.kind === "unread" ? "Screen not read" : notReady(row.extended ? MOVING_LIMIT_SECONDS : startingStuckThresholdSeconds), screen.kind === "known");
    if (refusal === undefined) {
      this.drop(terminal);
      return;
    }
    this.options.onError(new Error(`Start-up ask not posted: ${refusal}`));
    this.arm(row, RETRY_MS);
  }

  /** The one extension. Only letters count, so a spinner, a clock or a percentage is no change. */
  private holdsBack(row: Row, screen: Screen, early: string | undefined): boolean {
    row.early = undefined;
    if (row.extended || row.overdue || early === undefined || screen.kind !== "unknown" || screen.letters === early) return false;
    row.extended = true;
    // The limit's clock raises it; until then a changed row must not.
    row.due = false;
    return true;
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

  private async readStartupScreen(nodeId: string, paneId: string): Promise<Screen> {
    try {
      const text = await this.options.readScreen(nodeId, paneId, STARTUP_SCREEN_LINES);
      if (readComposer(text) === "ready") return { kind: "ready" };
      const words = startupScreenWords(text);
      return words === undefined ? { kind: "unknown", letters: stripAnsi(text).replace(/[^\p{L}]/gu, "") } : { kind: "known", words };
    } catch (error: unknown) {
      const cause = error instanceof Error ? error.message : String(error);
      this.options.onError(new Error(`Start-up screen not read on ${nodeId}: ${cause}`, { cause: error }));
      return { kind: "unread" };
    }
  }

  private post(nodeId: string, message: State, screen: string, known: boolean): string | undefined {
    // Never two cards for one terminal: a watch posting and the clock raising race to the same question.
    if (this.open.has(key(nodeId, message.agentId))) return undefined;
    try {
      const parent = message.parentRef === undefined ? undefined : resolveFleetParentRef(
        this.options.feed.getRoster({ completedOnly: true }).map(entry => ({ ...entry.message, nodeId: entry.nodeId })),
        fleetParentRefFromWire(message.parentRef));
      const ownerNode = parent?.nodeId ?? this.options.directorNode() ?? nodeId;
      const named = `${message.agentName ?? message.name} on ${nodeId}`;
      const ask = { id: randomUUID(), nodeId, agentId: message.agentId, occurrenceId: message.occurrenceId };
      const brief = this.starts.get(key(nodeId, message.agentId))?.brief;
      const body = brief === undefined ? screen : `${screen}. ${BRIEF_WORDS[brief]}`;
      const refusal = this.options.asks.postStartupAsk({
        id: ask.id,
        machine: nodeId,
        owner: this.options.owner(ownerNode),
        crew: parent === undefined ? undefined : this.options.crew(parent.nodeId),
        title: `${named} needs you`,
        body,
        folder: message.cwd,
        startup: { nodeId, agentId: ask.agentId, occurrenceId: ask.occurrenceId },
      });
      if (refusal === undefined) {
        const terminal = key(nodeId, ask.agentId);
        this.open.set(terminal, { ...ask, body, folder: message.cwd, screen, said: brief, paneId: message.paneId });
        const watch = this.startWatch(terminal, nodeId, message.agentId, ask.id, message.paneId, message,
          { words: screen, folder: message.cwd, known }, false);
        watch.question = { words: screen, folder: message.cwd, known };
        this.drop(terminal);
      }
      return refusal;
    } catch (error: unknown) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private rosterComplete(nodeId: string): void {
    if (this.unread !== undefined) this.load();
    for (const id of this.withdrawing) this.withdraw(id);
    for (const row of this.rows.values()) {
      if (row.nodeId !== nodeId || !row.retry) continue;
      row.retry = false;
      void this.raise(row);
    }
    this.settle(nodeId);
    if (this.options.feed.absenceProvenFor(nodeId)) this.endAbsent(nodeId);
    this.remindAll();
  }

  private endAbsent(nodeId: string): void {
    // A listed agent can have no roster row, so the feed's records say whether it is there.
    const listed = this.options.feed.agentsOn(nodeId);
    if (this.unread !== undefined) {
      const earlier = this.unread.listed.get(nodeId);
      this.unread.listed.set(nodeId, new Set([...listed.keys()].filter(agentId => earlier?.has(agentId) !== false)));
    }
    this.endWhere((node, agentId) => node === nodeId && !listed.has(agentId));
  }

  // Any machine's list can be the one that lets a parent be judged.
  private remindAll(): void {
    for (const [terminal, start] of this.starts) {
      if (this.options.inFleet(start.nodeId)) void this.remind(terminal, start);
      else this.starts.delete(terminal);
    }
  }

  // An unchanged state is not published again, so each list retries a move that a failed write left behind.
  private settle(nodeId: string): void {
    let listed: ReturnType<FeedConsumer["agentsOn"]> | undefined;
    for (const ask of this.open.values()) {
      // A machine that left sends no list of its own.
      if (!this.options.inFleet(ask.nodeId)) {
        this.end(key(ask.nodeId, ask.agentId));
      } else if (ask.nodeId === nodeId) {
        const message = (listed ??= this.options.feed.agentsOn(nodeId)).get(ask.agentId);
        if (message !== undefined) this.received({ nodeId, message });
      }
    }
  }

  private endWhere(matches: (nodeId: string, agentId: string) => boolean): void {
    for (const [terminal, start] of this.starts) if (matches(start.nodeId, start.row.agentId)) this.starts.delete(terminal);
    for (const [terminal, row] of this.rows) if (matches(row.nodeId, row.message.agentId)) this.drop(terminal);
    for (const [terminal, ask] of this.open) if (matches(ask.nodeId, ask.agentId)) this.end(terminal);
    // A seeded dismissal with no open card ends with its start too.
    for (const [terminal, watch] of this.watches) if (matches(watch.nodeId, watch.agentId)) this.stopWatch(terminal, true);
  }

  private drop(terminal: string): void {
    const row = this.rows.get(terminal);
    row?.cancel?.();
    row?.stopClocks();
    this.rows.delete(terminal);
  }

  /** For a proven end: whatever starts in this terminal next is a new start. */
  private end(terminal: string): void {
    this.stopWatch(terminal, true);
    this.drop(terminal);
    this.unread?.ended.add(terminal);
    const ask = this.open.get(terminal);
    if (ask === undefined) return;
    this.open.delete(terminal);
    this.withdraw(ask.id);
  }

  /** A store that fails leaves the ask here, for every later complete list of any machine. */
  private withdraw(id: string): void {
    if (this.stored("withdrawn", () => this.options.asks.withdrawStartupAsk(id))) this.withdrawing.delete(id);
    else this.withdrawing.add(id);
  }

  private move(ask: OpenAsk, occurrenceId: string): void {
    if (this.stored("moved", () => this.options.asks.moveStartupAsk(ask.id, occurrenceId))) {
      this.open.set(key(ask.nodeId, ask.agentId), { ...ask, occurrenceId });
    }
  }

  /** Keeps an ask's words about the brief in step with the start now in its terminal. */
  private tell(ask: OpenAsk): void {
    const start = this.starts.get(key(ask.nodeId, ask.agentId));
    if (ask.screen === undefined || start === undefined || !start.ids.has(ask.occurrenceId) || start.brief === ask.said) return;
    const { brief } = start;
    const body = brief === undefined ? ask.screen : `${ask.screen}. ${BRIEF_WORDS[brief]}`;
    if (this.stored("reworded", () => this.options.asks.rewordStartupAsk(ask.id, body))) {
      this.open.set(key(ask.nodeId, ask.agentId), { ...ask, said: brief });
    }
  }

  /** A dismissed card is raised again by its watch only when the screen shows something new. */
  private dismissed(terminal: string): boolean {
    return this.watches.get(terminal)?.dismissed === true;
  }

  private startWatch(terminal: string, nodeId: string, agentId: string, askId: string | undefined,
    paneId: string | undefined, message: State | undefined, question: Question | undefined, dismissed = false): Watch {
    const existing = this.watches.get(terminal);
    if (existing !== undefined) {
      if (paneId !== undefined) existing.paneId = paneId;
      if (message !== undefined) existing.message = message;
      if (askId !== undefined) existing.askId = askId;
      if (existing.cancel !== undefined) return existing;
    } else {
      const watch: Watch = { nodeId, agentId, askId, paneId, message, question, gone: 0, dismissed, busy: false, cancel: undefined };
      this.watches.set(terminal, watch);
      this.armWatch(terminal);
      return watch;
    }
    this.armWatch(terminal);
    return existing;
  }

  private armWatch(terminal: string): void {
    const watch = this.watches.get(terminal);
    if (watch === undefined || this.closed) return;
    watch.cancel = this.timer(() => { watch.cancel = undefined; void this.tickWatch(terminal, watch); }, WATCH_MS);
  }

  /** The one place a dismissal mark is taken off: a proven end of the question, never a plain close(). */
  private forgetDismissed(watch: Watch, askId: string | undefined = watch.askId): void {
    if (askId !== undefined) this.stored("unmarked", () => this.options.asks.clearDismissedStartupAsk(askId));
  }

  private stopWatch(terminal: string, forget = false): void {
    const watch = this.watches.get(terminal);
    if (watch === undefined) return;
    if (forget) this.forgetDismissed(watch);
    watch.cancel?.();
    this.watches.delete(terminal);
  }

  /** A dismissal in the store leaves the open map first; the agent and its screen are untouched either way. */
  private reconcileDismissal(terminal: string, watch: Watch, ask: OpenAsk | undefined): boolean {
    let stored: readonly StartupAsk[];
    try {
      stored = this.options.asks.openStartupAsks();
    } catch (error: unknown) {
      const cause = error instanceof Error ? error.message : String(error);
      this.options.onError(new Error(`Start-up asks not read: ${cause}`, { cause: error }));
      return true;
    }
    if (ask !== undefined && ask.screen !== undefined && watch.question === undefined) {
      watch.question = questionFrom(ask.screen, watch.message?.cwd);
    }
    if (ask === undefined || stored.some(entry => entry.id === ask.id)) return false;
    this.open.delete(terminal);
    watch.dismissed = true;
    return true;
  }

  private tickWatch(terminal: string, watch: Watch): void | Promise<void> {
    if (this.closed || this.watches.get(terminal) !== watch) return;
    this.armWatch(terminal);
    if (watch.busy) return;
    const ask = this.open.get(terminal);
    if (!watch.dismissed && this.reconcileDismissal(terminal, watch, ask)) return;
    if (this.feedProof(terminal, watch)) return;
    if (watch.paneId === undefined) return;
    watch.busy = true;
    return this.readStartupScreen(watch.nodeId, watch.paneId).then(screen => {
      watch.busy = false;
      if (this.closed || this.watches.get(terminal) !== watch) return;
      this.watchReading(terminal, watch, screen);
    });
  }

  /** Proof from the row that only reads the screen: Herdr's own ready flag alone proves nothing here. */
  private feedProof(terminal: string, watch: Watch): boolean {
    const knownMessage = watch.message;
    const current = knownMessage === undefined ? undefined : this.options.feed.getRoster({ screenOnly: true })
      .find(entry => entry.nodeId === watch.nodeId && entry.message.agentId === watch.agentId)?.message;
    if (current === undefined || (current.state !== "running" && current.state !== "waiting")) return false;
    if (watch.dismissed) this.stopWatch(terminal, true);
    else this.end(terminal);
    return true;
  }

  /**
   * The one reader of watch state. Ready proves the question over. A known question is matched against the
   * question the card stands for. An unrecognised screen counts toward that question being gone; a failed
   * read counts toward nothing and resets nothing.
   */
  private watchReading(terminal: string, watch: Watch, screen: Screen): void {
    if (screen.kind === "unread") return;
    if (screen.kind === "ready") {
      if (watch.dismissed) this.stopWatch(terminal, true);
      else this.end(terminal);
      return;
    }
    if (screen.kind === "unknown") {
      // Two in a row without the known question end it; an unworded start stays unknown while still starting.
      if (watch.question?.known) {
        watch.gone += 1;
        if (watch.gone >= 2) this.questionGone(terminal, watch);
      }
      return;
    }
    watch.gone = 0;
    const current: Question = { words: screen.words, folder: watch.message?.cwd, known: true };
    if (watch.dismissed) {
      this.watchKnownDismissed(terminal, watch, current);
      return;
    }
    const ask = this.open.get(terminal);
    if (ask !== undefined) {
      watch.question = current;
      if (ask.screen === undefined) this.open.set(terminal, { ...ask, screen: screen.words });
      else if (screen.words !== ask.screen) this.rewordTo(terminal, ask, screen.words);
      return;
    }
    // No card stands for a question while this watch lives: a known question posts at once.
    if (watch.message !== undefined) {
      const refusal = this.post(watch.nodeId, watch.message, screen.words, true);
      if (refusal !== undefined) this.options.onError(new Error(`Start-up ask not posted: ${refusal}`));
    }
  }

  private watchKnownDismissed(terminal: string, watch: Watch, current: Question): void {
    const stoodFor = watch.question;
    // An unworded dismissal ("Screen not read") adopts the question as it becomes readable: the same question.
    if (stoodFor === undefined || !stoodFor.known) {
      watch.question = current;
      return;
    }
    if (current.words === stoodFor.words && current.folder === stoodFor.folder) return;
    if (watch.message === undefined) return;
    const previousAskId = watch.askId;
    const refusal = this.post(watch.nodeId, watch.message, current.words, true);
    if (refusal !== undefined) {
      this.options.onError(new Error(`Start-up ask not posted: ${refusal}`));
      return;
    }
    // The new question replaces the dismissed one, so its mark goes away with it.
    this.forgetDismissed(watch, previousAskId);
    watch.dismissed = false;
    watch.question = current;
    watch.askId = this.open.get(terminal)?.id;
  }

  /**
   * Two readings showed the question gone. The card (or the dismissal) ends, but watching does not: the
   * agent is not ready, so its two-minute clock starts again and a known question posts at once.
   */
  private questionGone(terminal: string, watch: Watch): void {
    if (watch.dismissed) this.forgetDismissed(watch);
    else {
      const ask = this.open.get(terminal);
      if (ask !== undefined) {
        this.open.delete(terminal);
        this.withdraw(ask.id);
      }
    }
    watch.askId = undefined;
    watch.question = undefined;
    watch.dismissed = false;
    watch.gone = 0;
    const row = this.rows.get(terminal);
    if (row !== undefined) {
      row.restarted = true;
      row.settled = false;
      row.failedReads = 0;
      this.arm(row, startingStuckThresholdSeconds * 1_000);
    } else if (watch.message !== undefined && this.stuck(watch.nodeId, watch.message)) {
      const restarted = this.newRow(watch.nodeId, watch.message);
      restarted.restarted = true;
      this.arm(restarted, startingStuckThresholdSeconds * 1_000);
    }
  }

  /** A new known question replaced the old one on the same screen, so the card says the new one. */
  private rewordTo(terminal: string, ask: OpenAsk, words: string): void {
    const start = this.starts.get(terminal);
    const brief = start !== undefined && start.ids.has(ask.occurrenceId) ? start.brief : undefined;
    const body = brief === undefined ? words : `${words}. ${BRIEF_WORDS[brief]}`;
    if (this.stored("reworded", () => this.options.asks.rewordStartupAsk(ask.id, body))) {
      this.open.set(terminal, { ...ask, screen: words, said: brief });
    }
  }

  /**
   * Who to tell, from what is true now. No parent settles nothing, because a restarting parent reads as none for seconds.
   */
  private owedTo(terminal: string, start: Start) {
    if (this.closed || this.starts.get(terminal) !== start) return;
    const row = this.options.feed.agentsOn(start.nodeId).get(start.row.agentId);
    // Idle and done publish as the same row, so a turn that ended between two readings shows only here.
    if (row !== undefined) start.worked ||= this.options.feed.locateOccurrence(start.nodeId, row.occurrenceId)?.agentStatus === "done";
    if (start.brief !== "started-not-delivered" || start.worked || start.noticed || row === undefined || !ready(row)) return;
    const parent = LaneFinishedNotices.parentOf(this.options.feed, row);
    return parent.kind === "found" ? { row, target: parent.target } : undefined;
  }

  private async remind(terminal: string, start: Start): Promise<void> {
    const owed = this.owedTo(terminal, start);
    if (owed === undefined || start.checking) return;
    // A ready reading can sit under a start-up dialog, except Codex's, which the feed takes from the screen.
    if (owed.row.agentKind !== "codex" || owed.row.inputReady !== true) {
      start.checking = true;
      const pause = new Promise<void>(resolve => { this.timer(resolve, RETRY_MS); });
      const screen = await this.readStartupScreen(start.nodeId, owed.row.paneId);
      void pause.then(() => { start.checking = false; });
      if (screen.kind === "known" || screen.kind === "unread") return;
    }
    const still = this.owedTo(terminal, start);
    if (still === undefined) return;
    start.noticed = true;
    this.options.reports.submitNotice(still.target,
      `Automated notice: lane ${still.row.agentName ?? still.row.name} on ${start.nodeId} is ready and still needs its brief.`);
  }

  private stored(change: string, write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error: unknown) {
      const cause = error instanceof Error ? error.message : String(error);
      this.options.onError(new Error(`Start-up ask not ${change}: ${cause}`, { cause: error }));
      return false;
    }
  }
}
