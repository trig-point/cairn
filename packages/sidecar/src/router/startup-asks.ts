import { randomUUID } from "node:crypto";
import { readComposer } from "@cairn/connector";
import { fleetParentRefFromWire, isSetupCheckAgentName, isStartingAgentStuck, resolveFleetParentRef, startingStuckThresholdSeconds } from "@cairn/contract";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { FeedConsumer } from "../feed/consumer.ts";
import type { AgentFeedMessage, AttributedAgentStateMessage } from "../feed/types.ts";
import type { StartupAsk, StartupAskPost } from "../operator-asks.ts";
import { STARTUP_SCREEN_LINES, startupClassifiers, type LostBrief } from "../spawn-relay.ts";
import { LaneFinishedNotices } from "./lane-finished-notices.ts";
import type { ReportPrompts } from "./report-prompts.ts";

const RETRY_MS = 30_000;
const SCREEN_READS = 5;
const BRIEFS_KEPT = 256;

const BRIEF_WORDS: Readonly<Record<LostBrief, string>> = {
  "started-not-delivered": "Brief not delivered",
  "delivery-unconfirmed": "Brief delivery unconfirmed",
};

/** A starting screen is read this early to tell whether it still moves when the ask is due. */
const EARLY_READ_SECONDS = 90;
/** The longest a moving start-up screen holds its ask back. */
const MOVING_LIMIT_SECONDS = 300;

const notReady = (seconds: number): string => `Not ready after ${seconds / 60} minutes`;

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

type Row = { nodeId: string; message: State; cancel: (() => void) | undefined; due: boolean; raising: boolean;
  /** For a row that needs a matched screen: no further read. */ settled: boolean;
  failedReads: number; retry: boolean;
  /** The screen's letters at the early read, until the ask's time first comes. */
  early?: Promise<string | undefined> | undefined; extended: boolean };
/** `untold` holds the screen words of an ask posted by this process whose text says nothing of the brief. */
type OpenAsk = StartupAsk & Readonly<{ untold?: string | undefined }>;
type Screen = Readonly<{ kind: "known"; words: string } | { kind: "unknown"; letters: string } | { kind: "ready" | "unread" }>;

type Options = Readonly<{
  feed: Pick<FeedConsumer, "subscribe" | "onRosterComplete" | "getRoster" | "absenceProvenFor" | "agentsOn">;
  asks: Readonly<{
    openStartupAsks: () => readonly StartupAsk[];
    /** A refusal comes back as words. */
    postStartupAsk: (post: StartupAskPost) => string | undefined;
    withdrawStartupAsk: (id: string) => void;
    moveStartupAsk: (id: string, occurrenceId: string) => void;
    rewordStartupAsk: (id: string, body: string) => void;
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

/** Only a host with a fleet uplink watches for stuck starts. */
export const startupAsksFor = (fleet: boolean, options: Options): StartupAsks | undefined =>
  fleet ? new StartupAsks(options) : undefined;

/**
 * One operator ask for each terminal whose agent stays stuck while starting or at a start-up screen. It is withdrawn
 * once that agent is ready, a complete list no longer has it, or its machine left. Only the start-up clocks live here.
 */
export class StartupAsks {
  private readonly rows = new Map<string, Row>();
  /** The open asks by terminal. Only this class changes them, so a feed message reads no store. */
  private readonly open = new Map<string, OpenAsk>();
  /** By machine and occurrence, in memory only: after a sidecar restart a brief's fate is unknown. */
  private readonly briefs = new Map<string, LostBrief>();
  private readonly timer: FenceReadinessTimer;
  private readonly subscriptions: readonly (() => void)[];
  private closed = false;
  /** Asks whose end is proven and whose withdrawal the store has not recorded, by ask ID. */
  private readonly withdrawing = new Set<string>();
  /**
   * What was proven before the open asks could be read, which says nothing yet about which asks it ends.
   * `listed` holds, for each machine, the agents no complete list has lacked. Undefined once the asks are read:
   * until then a post could be a terminal's second ask.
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
      options.feed.subscribe(message => this.received(message)),
    ];
  }

  public close(): void {
    this.closed = true;
    for (const unsubscribe of this.subscriptions) unsubscribe();
    for (const row of this.rows.values()) row.cancel?.();
    this.rows.clear();
  }

  /** The relay's word that a start's brief did not arrive for certain, before or after its ask. */
  public briefLost(nodeId: string, occurrenceId: string, brief: LostBrief): void {
    this.briefs.set(key(nodeId, occurrenceId), brief);
    // A start that never gets a clock or an ask has nothing that would drop its entry.
    if (this.briefs.size > BRIEFS_KEPT) this.briefs.delete(this.briefs.keys().next().value!);
    for (const ask of this.open.values()) if (ask.nodeId === nodeId && ask.occurrenceId === occurrenceId) this.tell(ask);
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
      // A withdrawal lost with an earlier process can leave the terminal two asks.
      const twin = this.open.get(terminal);
      if (twin !== undefined) this.withdraw(twin.id);
      this.open.set(terminal, ask);
      // A clock started while unread would post a second ask for this terminal.
      this.drop(terminal);
    }
  }

  // A departure, a feed gap or a new dial says nothing certain about the agent: the next complete list decides.
  private received({ nodeId, message }: AgentFeedMessage): void {
    if (message.type !== "agent.state") return;
    const { agentId, occurrenceId } = message;
    const terminal = key(nodeId, agentId);
    if (message.state === "running" || message.state === "waiting") this.worked.add(key(nodeId, occurrenceId));
    if (ready(message)) {
      const ask = this.open.get(terminal);
      const unbriefed = ask !== undefined && this.briefs.get(key(nodeId, ask.occurrenceId)) === "started-not-delivered";
      this.end(terminal);
      this.briefs.delete(key(nodeId, occurrenceId));
      // An agent that already runs a turn got its work from somebody.
      if (unbriefed && message.state !== "running" && message.hasWorked !== true) this.remind(nodeId, message);
      return;
    }
    let row = this.rows.get(terminal);
    if (row !== undefined && row.message.occurrenceId !== occurrenceId) {
      this.carryBrief(nodeId, row.message.occurrenceId, occurrenceId);
      this.drop(terminal);
      row = undefined;
    }
    const ask = this.open.get(terminal);
    if (ask !== undefined) {
      this.drop(terminal);
      if (ask.occurrenceId !== occurrenceId) this.move(ask, occurrenceId);
      this.tell(this.open.get(terminal)!);
      return;
    }
    if (row !== undefined) {
      row.message = message;
      if (row.due) void this.raise(row);
      return;
    }
    if (!this.stuck(nodeId, message)) return;
    row = { nodeId, message, cancel: undefined, due: false, raising: false, settled: false, failedReads: 0, retry: false, extended: false };
    this.rows.set(terminal, row);
    // Armed before the ask's clock, so the early read is under way when that one runs.
    const early = needsMatchedScreen(message) ? undefined : this.timer(() => {
      if (this.listed(row) && this.stuck(row.nodeId, row.message)) row.early = this.earlyLetters(row);
    }, EARLY_READ_SECONDS * 1_000);
    this.arm(row, startingStuckThresholdSeconds * 1_000);
    const due = row.cancel;
    row.cancel = () => { early?.(); due?.(); };
  }

  private arm(row: Row, delay: number): void {
    row.due = false;
    row.cancel = this.timer(() => { void this.raise(row); }, delay);
  }

  // A failure is not reported: it only means no extension, and the read at the ask's time reports its own.
  private async earlyLetters(row: Row): Promise<string | undefined> {
    const screen = await this.readStartupScreen(row, () => undefined);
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
    if (!this.listed(row) || !this.stuck(row.nodeId, row.message)) return;
    if (needsMatchedScreen(row.message) && row.settled) return;
    if (this.unread !== undefined) {
      this.arm(row, RETRY_MS);
      return;
    }
    row.raising = true;
    const screen = await this.readStartupScreen(row, this.options.onError);
    const early = await row.early;
    row.raising = false;
    if (this.closed || this.rows.get(terminal) !== row || !this.listed(row) || !this.stuck(row.nodeId, row.message)) return;
    const asking = needsMatchedScreen(row.message);
    if (asking && screen.kind !== "known") {
      this.leaveQuestion(row, screen.kind === "unread");
      return;
    }
    if (this.holdsBack(row, screen, early)) return;
    // At an empty prompt the agent is ready, whatever older words are above it. Its next state starts a new clock.
    const refusal = screen.kind === "ready" ? undefined : this.post(row,
      screen.kind === "known" ? screen.words : screen.kind === "unread" ? "Screen not read" : notReady(row.extended ? MOVING_LIMIT_SECONDS : startingStuckThresholdSeconds));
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
    if (row.extended || early === undefined || screen.kind !== "unknown" || screen.letters === early) return false;
    row.extended = true;
    this.arm(row, (MOVING_LIMIT_SECONDS - startingStuckThresholdSeconds) * 1_000);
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

  private async readStartupScreen(row: Row, report: (error: Error) => void): Promise<Screen> {
    try {
      const text = await this.options.readScreen(row.nodeId, row.message.paneId, STARTUP_SCREEN_LINES);
      if (readComposer(text) === "ready") return { kind: "ready" };
      const code = startupClassifiers.find(classifier => classifier.matches(text))?.code;
      const words = code === undefined ? undefined : SCREEN_WORDS.get(code);
      return words === undefined ? { kind: "unknown", letters: text.replace(/[^\p{L}]/gu, "") } : { kind: "known", words };
    } catch (error: unknown) {
      const cause = error instanceof Error ? error.message : String(error);
      report(new Error(`Start-up screen not read on ${row.nodeId}: ${cause}`, { cause: error }));
      return { kind: "unread" };
    }
  }

  private post(row: Row, screen: string): string | undefined {
    try {
      const { nodeId, message } = row;
      const parent = message.parentRef === undefined ? undefined : resolveFleetParentRef(
        this.options.feed.getRoster({ completedOnly: true }).map(entry => ({ ...entry.message, nodeId: entry.nodeId })),
        fleetParentRefFromWire(message.parentRef));
      const ownerNode = parent?.nodeId ?? this.options.directorNode() ?? nodeId;
      const named = `${message.agentName ?? message.name} on ${nodeId}`;
      const ask = { id: randomUUID(), nodeId, agentId: message.agentId, occurrenceId: message.occurrenceId };
      const brief = this.briefs.get(key(nodeId, message.occurrenceId));
      const refusal = this.options.asks.postStartupAsk({
        id: ask.id,
        machine: nodeId,
        owner: this.options.owner(ownerNode),
        crew: parent === undefined ? undefined : this.options.crew(parent.nodeId),
        title: `${named} needs you`,
        body: brief === undefined ? screen : `${screen}. ${BRIEF_WORDS[brief]}`,
        startup: { nodeId, agentId: ask.agentId, occurrenceId: ask.occurrenceId },
      });
      if (refusal === undefined) this.open.set(key(nodeId, ask.agentId), { ...ask, untold: brief === undefined ? screen : undefined });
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
    if (!this.options.feed.absenceProvenFor(nodeId)) return;
    // A listed agent can have no roster row, so the feed's records say whether it is there.
    const listed = this.options.feed.agentsOn(nodeId);
    if (this.unread !== undefined) {
      const earlier = this.unread.listed.get(nodeId);
      this.unread.listed.set(nodeId, new Set([...listed.keys()].filter(agentId => earlier?.has(agentId) !== false)));
    }
    this.endWhere((node, agentId) => node === nodeId && !listed.has(agentId));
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
    for (const [terminal, row] of this.rows) if (matches(row.nodeId, row.message.agentId)) this.drop(terminal);
    for (const [terminal, ask] of this.open) if (matches(ask.nodeId, ask.agentId)) this.end(terminal);
  }

  private drop(terminal: string): void {
    this.rows.get(terminal)?.cancel?.();
    this.rows.delete(terminal);
  }

  /** For a proven end: whatever starts in this terminal next is a new start. */
  private end(terminal: string): void {
    const row = this.rows.get(terminal);
    const open = this.open.get(terminal);
    if (row !== undefined) this.briefs.delete(key(row.nodeId, row.message.occurrenceId));
    if (open !== undefined) this.briefs.delete(key(open.nodeId, open.occurrenceId));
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
      this.carryBrief(ask.nodeId, ask.occurrenceId, occurrenceId);
      this.open.set(key(ask.nodeId, ask.agentId), { ...ask, occurrenceId });
    }
  }

  private carryBrief(nodeId: string, from: string, to: string): void {
    const brief = this.briefs.get(key(nodeId, from));
    if (brief === undefined) return;
    this.briefs.delete(key(nodeId, from));
    this.briefs.set(key(nodeId, to), brief);
  }

  /** Adds the brief's words to an ask posted before the relay ended. */
  private tell(ask: OpenAsk): void {
    const brief = this.briefs.get(key(ask.nodeId, ask.occurrenceId));
    if (brief === undefined || ask.untold === undefined) return;
    if (this.stored("reworded", () => this.options.asks.rewordStartupAsk(ask.id, `${ask.untold}. ${BRIEF_WORDS[brief]}`))) {
      this.open.set(key(ask.nodeId, ask.agentId), { ...ask, untold: undefined });
    }
  }

  private remind(nodeId: string, message: State): void {
    const parent = LaneFinishedNotices.parentOf(this.options.feed, message);
    if (parent.kind !== "found") return;
    this.options.reports.submitNotice(parent.target,
      `Automated notice: lane ${message.agentName ?? message.name} on ${nodeId} is ready and still needs its brief.`);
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
