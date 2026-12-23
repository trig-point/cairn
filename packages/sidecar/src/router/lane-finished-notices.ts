import { fleetParentRefFromWire, isGroupLeader, resolveFleetParentRef } from "@cairn/contract";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import { agentKey, type AuthoritativeList, type FeedConsumer, type ListedLane, type ListedTurn } from "../feed/index.ts";
import type { NoticeTarget, QueuedReport, ReportOutcome, ReportPrompts } from "./report-prompts.ts";

type Options = Readonly<{
  feed: Pick<FeedConsumer, "onAuthoritativeList" | "onRosterComplete" | "getRoster" | "absenceProvenFor" | "subscribe" | "locateOccurrence">;
  reports: Pick<ReportPrompts, "onReportAttempts" | "submitNotice">;
  now?: (() => Date) | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

/** The longest a notice waits for a Claude background shell to end. */
export const SHELL_HOLD_MS = 10 * 60_000;
/** The longest a notice waits for the parent's machine to report a complete roster. */
export const PARENT_WAIT_MS = 5 * 60_000;
/** How long a lane stays blocked before its parent hears of it: a prompt that is answered at once pages nobody. */
const PROMPT_WAIT_MS = 3_000;
/** The wait before a prompt notice that was surely not written is sent again. */
const PROMPT_RETRY_MS = 30_000;
/** Lists showing busy or unread before a shell hold gives up waiting for a clear answer. */
const UNDECIDED_LISTS = 3;

const easternDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric" });
const easternTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const easternDate = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });

/** "10:32 PM ET", with the date when it is not today in Eastern time. */
function easternStamp(at: Date, now: Date): string {
  const time = `${easternTime.format(at)} ET`;
  return easternDay.format(at) === easternDay.format(now) ? time : `${easternDate.format(at)}, ${time}`;
}

/** Read, never stored. */
const owed = ({ messaged, told }: Readonly<{ messaged: number; told: number }>): boolean => messaged > told;

const key = (...parts: readonly (string | undefined)[]): string => JSON.stringify(parts);
const targetKey = ({ nodeId, sessionId }: Readonly<{ nodeId: string; sessionId: string }>): string => key(nodeId, sessionId);

type AttemptState = "pending" | "written" | "possibly-written" | "not-written";
type Attempts = Map<string, { state: AttemptState; target: string; completionSendId: string | undefined; queued: number }>;
/** When a report with no resolved sender was last queued to each target, by target key. */
type Marks = Map<string, Date>;
/** A finished turn keeps the reports queued during it, so a report that later fails can still be answered. */
type Turn = { at: Date; finished: number; attempts: Attempts; marks: Marks; noticed: boolean; recovered: boolean };
/** A notice not yet sent: waiting for the parent's machine to list its roster, or for a background shell to end. */
type Hold = {
  turn: Turn;
  waiting: "parent" | "shell" | undefined;
  /** The lane's parent reference when the turn finished; a changed one drops the notice. */
  parentRef: string;
  /** The parent occurrence resolved before a shell wait; a different one at release drops the notice. */
  parentOccurrence: string | undefined;
  shell: boolean;
  shellExpired: boolean;
  undecided: number;
  cancel: () => void;
};
/** One stretch of `blocked`; a receipt changes only the block that sent its notice. */
type Block = { since: number; told: string | undefined; sentAt: number; refused: boolean };
type LaneState = {
  readonly key: string;
  readonly nodeId: string;
  readonly agent: string;
  lane: ListedLane | undefined;
  open: Attempts;
  /** Unattributed reports queued during the open turn. */
  marks: Marks;
  lastReport: { id: string; at: Date; before: Date | undefined } | undefined;
  hold: Hold | undefined;
  /** The event number at which the last message to the lane was written. */
  messaged: number;
  /** The highest number of what reached the parent: a report's when it was queued, a notice's finish. */
  told: number;
  lastFinish: Turn | undefined;
  /** A notice is queued and not yet settled. */
  telling: boolean;
  blocked: Block | undefined;
};
type Parent = { kind: "none" } | { kind: "wait" } | { kind: "found"; target: NoticeTarget };

/**
 * Tells an orchestrator when its lane finishes a turn that sent it no report. Turns come from the
 * feed's authoritative lists; reports count from the moment they are queued. A sidecar restart
 * mid-turn loses the queued-report mark, so that turn may get a notice despite its report.
 *
 * The parent is owed a notice until something about the lane is delivered to it after the last message the lane
 * received. A message is one sent through Cairn, not text typed into the pane, so a restart may repeat a notice.
 *
 * It also tells the parent when its lane waits at a prompt. A sidecar restart can repeat that notice.
 * A prompt that replaces another one while the machine's view was lost sends no second notice.
 *
 * Everything here is runtime-only. The feed's turn checkpoint finds a turn that finished while the
 * sidecar was down, and its notice is timestamped when the first list after the restart showed it and does
 * not claim that no report arrived. A finish already detected and still held at stop (up to
 * `SHELL_HOLD_MS` for a background shell, `PARENT_WAIT_MS` for the parent's roster) is lost and is
 * not detected again.
 *
 * State is keyed by (nodeId, agentKey), like `TurnCompletions`, and both are pruned in the same
 * `publishTurns` call, only when that list proves absence. A report with no resolved sender marks
 * the open turn of each lane already known on the sender's machine; the mark survives later complete
 * lists and is cited once by the notice to its target when the turn it was queued in finishes.
 *
 * Timer handles are runtime-only. `Hold`'s time limit and `shellExpired` are
 * timer-derived, and rows for a machine removed from the fleet stay until restart.
 */
export class LaneFinishedNotices {
  private readonly options: Options;
  private readonly now: () => Date;
  private readonly timer: FenceReadinessTimer;
  private readonly lanes = new Map<string, LaneState>();
  private readonly attempts = new Map<string, { lane: string; turn: Turn | undefined }>();
  /** Messages to a lane that are queued and not yet settled, by attempt ID. */
  private readonly messages = new Map<string, string>();
  private events = 0;
  private readonly unsubscribe: readonly (() => void)[];
  private closed = false;

  public constructor(options: Options) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.timer = options.timer ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay).unref();
      return () => clearTimeout(timer);
    });
    this.unsubscribe = [
      options.feed.onAuthoritativeList(list => this.listed(list)),
      options.feed.onRosterComplete(nodeId => this.rosterCompleted(nodeId)),
      options.feed.subscribe(({ nodeId, message }) => {
        if (message.type !== "agent.feed.status" && message.type !== "agent.gone") this.statusShown(nodeId, message.occurrenceId);
      }),
      options.reports.onReportAttempts({ queued: report => this.queued(report), settled: (id, outcome, closing) => this.settled(id, outcome, closing) }),
    ];
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.unsubscribe) stop();
    for (const state of this.lanes.values()) this.drop(state);
    this.attempts.clear();
    this.messages.clear();
  }

  private listed({ nodeId, receivedAt, turns, listed, complete }: AuthoritativeList): void {
    const parsed = new Date(receivedAt);
    const at = Number.isNaN(parsed.getTime()) ? this.now() : parsed;
    for (const turn of turns) {
      const state = this.laneFor(nodeId, turn.lane);
      state.lane = turn.lane;
      if (state.hold?.waiting === "shell" && !turn.completed) this.observeShell(state, state.hold, turn);
      if (turn.completed && turn.lane.role === "lane") this.completed(state, turn, at);
      this.observeBlock(state, turn, at.getTime());
    }
    // A partial successor list omits agents that are still running; only a list that proves absence prunes.
    if (complete) for (const state of [...this.lanes.values()]) if (state.nodeId === nodeId && !listed.has(state.agent)) this.drop(state);
  }

  private statusShown(nodeId: string, occurrenceId: string): void {
    const located = this.options.feed.locateOccurrence(nodeId, occurrenceId);
    const status = located?.agentStatus;
    if (status !== "working" && status !== "idle" && status !== "done") return;
    const state = this.lanes.get(key(nodeId, agentKey({ sessionId: located?.sessionId, occurrenceId })));
    if (state !== undefined) state.blocked = undefined;
  }

  private observeBlock(state: LaneState, { status, lane }: ListedTurn, at: number): void {
    if (status === "working" || status === "idle" || status === "done") state.blocked = undefined;
    if (status !== "blocked" || lane.sessionId == null) return;
    const block = state.blocked ??= { since: at, told: undefined, sentAt: at, refused: false };
    if (at - block.since < PROMPT_WAIT_MS) return;
    const parent = this.parentOf(lane);
    if (parent.kind !== "found") return;
    const told = targetKey(parent.target);
    if (block.told === told && !(block.refused && at - block.sentAt >= PROMPT_RETRY_MS)) return;
    // Recorded first: a refusal can settle inside the call.
    Object.assign(block, { told, sentAt: at, refused: false });
    this.options.reports.submitNotice(parent.target,
      `Automated notice: lane ${this.nameOf(state)} on ${state.nodeId} was waiting at a prompt at ${easternStamp(new Date(block.since), this.now())}. Read its screen.`,
      { written: () => undefined, settled: outcome => { if (outcome === "not-written" && block.told === told) block.refused = true; } });
  }

  private completed(state: LaneState, listed: ListedTurn, at: Date): void {
    this.cancelHold(state);
    const turn: Turn = { at, finished: ++this.events, attempts: state.open, marks: state.marks, noticed: false, recovered: listed.recovered };
    state.lastFinish = turn;
    for (const [id, attempt] of turn.attempts) if (attempt.state === "pending") this.attempts.set(id, { lane: state.key, turn });
    state.open = new Map();
    state.marks = new Map();
    this.release(state, this.newHold(state, turn, listed.sessionStatus === "shell"));
  }

  private newHold(state: LaneState, turn: Turn, shell: boolean): Hold {
    return { turn, waiting: undefined, parentRef: key(JSON.stringify(state.lane?.parentRef ?? null)), parentOccurrence: undefined,
      shell, shellExpired: false, undecided: 0, cancel: () => undefined };
  }

  /** Parent first, then the report mark, then the shell: a reported turn never waits on a shell. */
  private release(state: LaneState, hold: Hold): void {
    state.hold = undefined;
    if (key(JSON.stringify(state.lane?.parentRef ?? null)) !== hold.parentRef) return;
    const parent = this.parentOf(state.lane);
    if (parent.kind === "none") return;
    if (parent.kind === "wait") {
      this.hold(state, { ...hold, waiting: "parent" }, PARENT_WAIT_MS, () => undefined);
      return;
    }
    if (hold.parentOccurrence !== undefined && hold.parentOccurrence !== parent.target.occurrenceId) return;
    const toParent = [...hold.turn.attempts.values()].filter(attempt => attempt.target === targetKey(parent.target));
    for (const attempt of toParent) if (attempt.state === "written") state.told = Math.max(state.told, attempt.queued);
    // A pending report or notice is waited for: its settlement comes back here.
    if (toParent.some(attempt => attempt.state === "pending") || !owed(state)) return;
    if (hold.shell && !hold.shellExpired) {
      this.hold(state, { ...hold, waiting: "shell", parentOccurrence: parent.target.occurrenceId }, SHELL_HOLD_MS,
        held => this.release(state, { ...held, shellExpired: true }));
      return;
    }
    if (state.telling || hold.turn.noticed) return;
    hold.turn.noticed = true;
    const completionSendId = toParent.findLast(attempt => attempt.completionSendId !== undefined)?.completionSendId;
    const extra = [
      completionSendId !== undefined ? `Its report's delivery is unconfirmed (send ${completionSendId}).`
        : toParent.length > 0 ? "Its report's delivery is unconfirmed." : undefined,
      hold.shellExpired ? "A background shell may still be running." : undefined,
    ];
    this.tell(state, parent.target, hold.turn, this.finishedText(state, parent.target, hold.turn, extra));
  }

  private tell(state: LaneState, parent: NoticeTarget, turn: Turn, text: string): void {
    state.telling = true;
    this.options.reports.submitNotice(parent, text, {
      written: () => undefined,
      settled: outcome => {
        state.telling = false;
        // A refused notice leaves the debt to the next finish: a parent with an open question would refuse again.
        if (outcome === "not-written" || this.closed || this.lanes.get(state.key) !== state) return;
        state.told = Math.max(state.told, turn.finished);
        if (state.lastFinish !== undefined && state.lastFinish !== turn && state.hold === undefined) {
          this.release(state, this.newHold(state, state.lastFinish, false));
        }
      },
    });
  }

  private hold(state: LaneState, hold: Hold, limit: number, expired: (held: Hold) => void): void {
    const held: Hold = { ...hold, cancel: this.timer(() => { if (state.hold === held) { state.hold = undefined; expired(held); } }, limit) };
    state.hold = held;
  }

  private cancelHold(state: LaneState): void {
    state.hold?.cancel();
    state.hold = undefined;
  }

  private observeShell(state: LaneState, hold: Hold, { status, sessionStatus }: ListedTurn): void {
    if (status === "working" || status === "blocked") { this.cancelHold(state); return; }
    if (sessionStatus === "shell") return;
    if ((sessionStatus === "busy" || sessionStatus === "unread") && ++hold.undecided < UNDECIDED_LISTS) return;
    hold.cancel();
    this.release(state, { ...hold, shell: false });
  }

  private rosterCompleted(nodeId: string): void {
    for (const state of [...this.lanes.values()]) {
      const hold = state.hold;
      if (hold?.waiting !== "parent" || state.lane?.parentRef?.node !== nodeId) continue;
      // Still undecided: keep the hold and its timer, so repeated partial lists cannot extend the wait.
      if (this.parentOf(state.lane).kind === "wait") continue;
      hold.cancel();
      this.release(state, hold);
    }
  }

  private queued({ attemptId, sendId, completionHeadline, senderNodeId, sender, target }: QueuedReport): void {
    const at = this.now();
    const queued = ++this.events;
    for (const state of this.lanes.values()) {
      if (state.nodeId === target.nodeId && state.lane?.sessionId === target.sessionId) this.messages.set(attemptId, state.key);
    }
    if (sender === undefined) {
      for (const state of this.lanes.values()) if (state.nodeId === senderNodeId) state.marks.set(targetKey(target), at);
      return;
    }
    const state = this.laneFor(sender.nodeId, sender);
    state.open.set(attemptId, { state: "pending", target: targetKey(target), completionSendId: completionHeadline === undefined ? undefined : sendId, queued });
    this.attempts.set(attemptId, { lane: state.key, turn: undefined });
    state.lastReport = { id: attemptId, at, before: state.lastReport?.at };
  }

  private settled(attemptId: string, outcome: ReportOutcome, closing: boolean): void {
    if (!closing) this.delivered(attemptId, outcome);
    const entry = this.attempts.get(attemptId);
    this.attempts.delete(attemptId);
    const state = entry === undefined ? undefined : this.lanes.get(entry.lane);
    if (entry === undefined || state === undefined || closing) return;
    const attempts = entry.turn?.attempts ?? state.open;
    const attempt = attempts.get(attemptId);
    if (attempt === undefined) return;
    if (outcome === "not-written" && attempt.completionSendId === undefined) {
      attempts.delete(attemptId);
      if (state.lastReport?.id === attemptId) state.lastReport = state.lastReport.before === undefined ? undefined : { id: "", at: state.lastReport.before, before: undefined };
    } else attempt.state = outcome;
    const turn = entry.turn;
    const parent = this.parentOf(state.lane);
    if (outcome === "written" && parent.kind === "found" && attempt.target === targetKey(parent.target)) state.told = Math.max(state.told, attempt.queued);
    // A held finish reads the debt itself, and an older finish or one before a later message is not told of.
    if (turn === undefined || turn !== state.lastFinish || state.hold !== undefined || state.messaged > turn.finished) return;
    this.release(state, this.newHold(state, turn, false));
  }

  /** A message surely not written reopens nothing; an uncertain one counts as written. */
  private delivered(attemptId: string, outcome: ReportOutcome): void {
    const lane = this.messages.get(attemptId);
    this.messages.delete(attemptId);
    const state = lane === undefined ? undefined : this.lanes.get(lane);
    if (state !== undefined && outcome !== "not-written") state.messaged = ++this.events;
  }

  private finishedText(state: LaneState, parent: NoticeTarget, turn: Turn, extra: readonly (string | undefined)[]): string {
    const now = this.now();
    const report = state.lastReport;
    // The checkpoint does not know when a recovered turn finished, only when a list first showed it.
    const head = turn.recovered
      ? `Automated notice: lane ${this.nameOf(state)} on ${state.nodeId} finished a turn while the sidecar restarted, seen at ${easternStamp(turn.at, now)}.`
        + (report === undefined ? "" : ` Its last report arrived at ${easternStamp(report.at, now)}.`)
      : report === undefined
      ? `Automated notice: lane ${this.nameOf(state)} on ${state.nodeId} finished its turn at ${easternStamp(turn.at, now)} and no report from it has arrived.`
      : `Automated notice: lane ${this.nameOf(state)} on ${state.nodeId} finished another turn at ${easternStamp(turn.at, now)}; its last report arrived at ${easternStamp(report.at, now)}.`;
    const unattributed = turn.marks.get(targetKey(parent));
    return [head, unattributed !== undefined ? `An unattributed report from ${state.nodeId} arrived at ${easternStamp(unattributed, now)}.` : undefined, ...extra]
      .filter(part => part !== undefined).join(" ");
  }

  private nameOf({ lane }: LaneState): string {
    return lane?.agentName ?? lane?.name ?? "unknown";
  }

  private parentOf(lane: ListedLane | undefined): Parent {
    if (lane?.role !== "lane" || lane.parentRef === undefined) return { kind: "none" };
    const reference = fleetParentRefFromWire(lane.parentRef);
    const roster = this.options.feed.getRoster({ completedOnly: true }).map(({ nodeId, message }) => ({ ...message, nodeId }));
    const parent = resolveFleetParentRef(roster, reference);
    // A parent missing from a list that does not prove absence may still be running.
    if (parent === undefined) return this.options.feed.absenceProvenFor(reference.node) ? { kind: "none" } : { kind: "wait" };
    return isGroupLeader(parent.role) && parent.sessionId != null
      ? { kind: "found", target: { nodeId: parent.nodeId, sessionId: parent.sessionId, occurrenceId: parent.occurrenceId } }
      : { kind: "none" };
  }

  private laneFor(nodeId: string, lane: Readonly<{ sessionId: string | null | undefined; occurrenceId: string }>): LaneState {
    const agent = agentKey(lane);
    const stateKey = key(nodeId, agent);
    let state = this.lanes.get(stateKey);
    if (state === undefined) {
      state = { key: stateKey, nodeId, agent, lane: undefined, open: new Map(), marks: new Map(), lastReport: undefined, hold: undefined, blocked: undefined,
        messaged: 0, told: -1, lastFinish: undefined, telling: false };
      this.lanes.set(stateKey, state);
    }
    return state;
  }

  private drop(state: LaneState): void {
    this.cancelHold(state);
    this.lanes.delete(state.key);
    // A report settling after the lane is relisted under the same session must not answer the old finish.
    for (const [id, entry] of this.attempts) if (entry.lane === state.key) this.attempts.delete(id);
  }
}
