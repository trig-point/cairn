import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { fleetParentRefFromWire, isGroupLeader, resolveFleetParentRef } from "@cairn/contract";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import { agentKey, type AuthoritativeList, type FeedConsumer, type ListedLane, type ListedTurn } from "../feed/index.ts";
import type { HostInboxNoticeKey, NoticeTarget, QueuedReport, ReportOutcome, ReportPrompts } from "./report-prompts.ts";

type Options = Readonly<{
  feed: Pick<FeedConsumer, "onAuthoritativeList" | "onGeminiRead" | "onRosterComplete" | "getRoster" | "absenceProvenFor" | "subscribe" | "locateOccurrence" | "occurrenceAfterReconnect">;
  reports: Pick<ReportPrompts, "onReportAttempts" | "submitNotice">;
  messageSources?: readonly Pick<ReportPrompts, "onReportAttempts">[] | undefined;
  /** Whether a message this lane sent still waits to be delivered. */
  messageWaiting?: ((nodeId: string, lane: ListedLane) => boolean) | undefined;
  readApiErrorTurn?: ((nodeId: string, occurrenceId: string) => "pending" | "stopped" | "fine") | undefined;
  now?: (() => Date) | undefined;
  timer?: FenceReadinessTimer | undefined;
  restNotice?: ((node: string, occurrence: string) => void) | undefined;
  restShellExpired?: ((node: string, occurrence: string, at: number) => void) | undefined;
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
const API_ERROR_WAIT_LISTS = 2;

const easternDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric" });
const easternTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const easternDate = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });

/** "10:32 PM ET", with the date when it is not today in Eastern time. */
export function easternStamp(at: Date, now: Date): string {
  const time = `${easternTime.format(at)} ET`;
  return easternDay.format(at) === easternDay.format(now) ? time : `${easternDate.format(at)}, ${time}`;
}

const key = (...parts: readonly (string | undefined)[]): string => JSON.stringify(parts);
const targetKey = ({ nodeId, sessionId }: Readonly<{ nodeId: string; sessionId: string }>): string => key(nodeId, sessionId);

type Report = { state: "pending" | ReportOutcome; readonly target: string; readonly completionSendId: string | undefined; readonly queued: number; readonly repeats: boolean };
/** A report surely not written is as if never sent, unless it carried a completion whose send ID the parent can use.
 * A message's try is repeated, so it never counts. */
const dropped = ({ state, completionSendId, repeats }: Report): boolean => state === "not-written" && (repeats || completionSendId === undefined);
/** When a report with no resolved sender was last queued to each target, by target key. */
type Marks = Map<string, Date>;
/** A lane's last finished turn. */
type Finish = {
  readonly at: Date;
  readonly number: number;
  readonly terminalId: string;
  readonly notice: HostInboxNoticeKey | undefined;
  occurrenceId: string;
  /** The finished row's own lane: every row of the session overwrites the state's lane. */
  readonly name: string;
  readonly reports: readonly Report[];
  readonly marks: Marks;
  readonly recovered: boolean;
  shell: "running" | "ended" | "expired";
  gemini: boolean;
  geminiReason: "unread" | "turn-running" | "background-running";
  undecided: number;
  apiLists: number | undefined;
  /** Held back because a message of the lane waits; each list asks again. */
  held?: boolean;
  /** Nothing more is sent for this finish. */
  done: boolean;
  cancelParentWait: (() => void) | undefined;
  cancelShellWait: (() => void) | undefined;
};
/** One stretch of `blocked`; a receipt changes only the block that sent its notice. */
type Block = { since: number; told: string | undefined; sentAt: number; refused: boolean };
type LaneState = {
  readonly key: string;
  readonly nodeId: string;
  readonly agent: string;
  lane: ListedLane | undefined;
  open: Report[];
  /** Unattributed reports queued during the open turn. */
  marks: Marks;
  lastReport: { id: string; at: Date; before: Date | undefined } | undefined;
  finish: Finish | undefined;
  /** The event number at which the last message to the lane was written or possibly written. */
  messaged: number;
  /** By parent target key: the highest number of what was written to it, a report's when queued or a notice's finish. */
  readonly told: Map<string, number>;
  /** A notice is queued and not yet settled. */
  telling: boolean;
  blocked: Block | undefined;
};
type Parent = { kind: "none" } | { kind: "wait" } | { kind: "found"; target: NoticeTarget };

const nameOf = (lane: ListedLane | undefined): string => lane?.agentName ?? lane?.name ?? "unknown";

/**
 * Tells an orchestrator when its lane finishes a turn that sent it no report. Turns come from the
 * feed's authoritative lists; reports count from the moment they are queued. A sidecar restart
 * mid-turn loses the queued-report mark, so that turn may get a notice despite its report.
 *
 * The parent is owed a notice until a report or a notice is written to it after the last message the lane received.
 * One function, `decide`, reads the lane's last finish again after each event that can change the answer.
 * A message is one delivered through the sidecar's report queue, so text from Cairn Web or typed into the pane does not count.
 *
 * It also tells the parent when its lane waits at a prompt. A sidecar restart can repeat that notice.
 * A prompt that replaces another one while the machine's view was lost sends no second notice.
 *
 * Everything here is runtime-only. The feed's turn checkpoint finds a turn that finished while the
 * sidecar was down, and its notice is timestamped when the first list after the restart showed it and does
 * not claim that no report arrived. A finish already detected and still held at stop (up to
 * `SHELL_HOLD_MS` for a background shell, `PARENT_WAIT_MS` for the parent's roster, `REPORT_HOLD_MS`
 * in the report queue for the parent's machine) is lost and is not detected again.
 *
 * State is keyed by (nodeId, agentKey), per session, so two terminals on one share it, while
 * `TurnCompletions` keeps a record per terminal. Both are pruned in the same `publishTurns` call,
 * only when that list proves absence. A report with no resolved sender marks
 * the open turn of each lane already known on the sender's machine; the mark survives later complete
 * lists and is cited once by the notice to its target when the turn it was queued in finishes.
 *
 * Timer handles are runtime-only, and rows for a machine removed from the fleet stay until restart.
 */
export class LaneFinishedNotices {
  private readonly options: Options;
  private readonly now: () => Date;
  private readonly timer: FenceReadinessTimer;
  private readonly lanes = new Map<string, LaneState>();
  /** Lane reports that are queued and not yet settled, by attempt ID. */
  private readonly attempts = new Map<string, { lane: string; report: Report }>();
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
      options.feed.onGeminiRead((nodeId, terminalId, occurrenceId, outcome) => {
        for (const state of this.lanes.values()) {
          const finish = state.finish;
          if (state.nodeId === nodeId && finish?.terminalId === terminalId && finish.gemini && finish.shell === "running" && !finish.done
            && (finish.occurrenceId === occurrenceId || options.feed.occurrenceAfterReconnect(nodeId, finish.occurrenceId) === occurrenceId)) {
            finish.occurrenceId = occurrenceId;
            this.observeGemini(state, finish, outcome, false);
          }
        }
      }),
      options.feed.onRosterComplete(nodeId => this.rosterCompleted(nodeId)),
      options.feed.subscribe(({ nodeId, message }) => {
        if (message.type !== "agent.feed.status" && message.type !== "agent.gone") this.statusShown(nodeId, message.occurrenceId);
      }),
      ...[options.reports, ...options.messageSources ?? []].map(source => source.onReportAttempts({
        queued: report => this.queued(report, source !== options.reports), settled: (id, outcome, closing) => this.settled(id, outcome, closing) })),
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
      const moved = key(JSON.stringify(state.lane?.parentRef)) !== key(JSON.stringify(turn.lane.parentRef));
      state.lane = turn.lane;
      const finish = state.finish;
      // Another terminal on the session says nothing about this one's background shell.
      if (finish?.shell === "running" && finish.terminalId === turn.terminalId && !finish.done && !turn.completed) this.observeHold(state, finish, turn);
      if (turn.completed && turn.lane.role === "lane") this.completed(state, turn, at);
      else if (finish?.apiLists !== undefined && !finish.done && finish.terminalId === turn.terminalId) {
        finish.apiLists += 1;
        this.decide(state);
      } else if (moved || finish?.held === true) this.decide(state);
      this.observeBlock(state, turn, at.getTime());
    }
    // A partial successor list omits agents that are still running; only a list that proves absence prunes.
    if (complete) for (const state of [...this.lanes.values()]) if (state.nodeId === nodeId && !listed.has(state.agent)) this.drop(state);
  }

  private statusShown(nodeId: string, occurrenceId: string): void {
    const located = this.options.feed.locateOccurrence(nodeId, occurrenceId);
    const status = located?.agentStatus;
    const state = this.lanes.get(key(nodeId, agentKey({ sessionId: located?.sessionId, occurrenceId })));
    const finish = state?.finish;
    if (finish?.gemini && finish.shell === "running" && !finish.done && finish.terminalId === located?.agentId && (status === "working" || status === "blocked")) this.end(finish);
    if (status !== "working" && status !== "idle" && status !== "done") return;
    if (state !== undefined) state.blocked = undefined;
  }

  private observeBlock(state: LaneState, { status, lane }: ListedTurn, at: number): void {
    if (status === "working" || status === "idle" || status === "done") state.blocked = undefined;
    if (status !== "blocked" || lane.sessionId == null) return;
    const block = state.blocked ??= { since: at, told: undefined, sentAt: at, refused: false };
    if (at - block.since < PROMPT_WAIT_MS) return;
    const parent = LaneFinishedNotices.parentOf(this.options.feed, lane);
    if (parent.kind !== "found") return;
    const told = targetKey(parent.target);
    if (block.told === told && !(block.refused && at - block.sentAt >= PROMPT_RETRY_MS)) return;
    // Recorded first: a refusal can settle inside the call.
    Object.assign(block, { told, sentAt: at, refused: false });
    this.options.reports.submitNotice(parent.target,
      `Automated notice: lane ${nameOf(state.lane)} on ${state.nodeId} was waiting at a prompt at ${easternStamp(new Date(block.since), this.now())}. The person answers permission questions in ${PRODUCT_NAME}; tell them which agent waits.`,
      { written: () => { if (state.blocked === block) this.options.restNotice?.(state.nodeId, lane.occurrenceId); },
        settled: outcome => { if (outcome === "not-written" && block.told === told) block.refused = true; } });
  }

  private completed(state: LaneState, listed: ListedTurn, at: Date): void {
    if (state.finish !== undefined) this.end(state.finish);
    const { cairnAgentId, cairnAgentIdStatus, completionIdentity } = listed;
    const notice: HostInboxNoticeKey | undefined = cairnAgentIdStatus === "bound" && cairnAgentId && completionIdentity
      ? { subjectLaneRef: { kind: "cairn", node: state.nodeId, value: cairnAgentId }, noticeKind: "turn-finished", completionIdentity } : undefined;
    state.finish = { at, notice, number: ++this.events, terminalId: listed.terminalId, occurrenceId: listed.lane.occurrenceId, name: nameOf(listed.lane), reports: state.open, marks: state.marks, recovered: listed.recovered,
      shell: listed.sessionStatus === "shell" || listed.geminiScreen !== undefined ? "running" : "ended",
      gemini: listed.geminiScreen !== undefined, geminiReason: "unread", undecided: 0, apiLists: 0, done: false,
      cancelParentWait: undefined, cancelShellWait: undefined };
    state.open = [];
    state.marks = new Map();
    this.decide(state);
  }

  /** The only place a finished notice is decided. The order of the checks is the model. */
  private decide(state: LaneState): void {
    const finish = state.finish;
    if (this.closed || this.lanes.get(state.key) !== state || finish === undefined || finish.done) return;
    if (state.messaged > finish.number) return;
    if (finish.apiLists !== undefined && state.lane !== undefined) {
      const reading = this.options.readApiErrorTurn?.(state.nodeId, state.lane.occurrenceId);
      if (reading === "pending" && finish.apiLists < API_ERROR_WAIT_LISTS) return;
      finish.apiLists = undefined;
      if (reading === "stopped") { this.end(finish); return; }
    }
    const parent = LaneFinishedNotices.parentOf(this.options.feed, state.lane);
    if (parent.kind === "wait") {
      finish.cancelParentWait ??= this.timer(() => this.end(finish), PARENT_WAIT_MS);
      return;
    }
    finish.cancelParentWait?.();
    finish.cancelParentWait = undefined;
    if (parent.kind === "none") { this.end(finish); return; }
    const to = targetKey(parent.target);
    for (const other of state.told.keys()) if (other !== to) state.told.delete(other);
    if (state.telling || [...this.attempts.values()].some(({ lane, report }) => lane === state.key && report.target === to)) return;
    // Settled for good: a parent that changes later is not told of this finish.
    if (state.messaged <= (state.told.get(to) ?? -1)) { this.end(finish); return; }
    if (finish.shell === "running") {
      finish.cancelShellWait ??= this.timer(() => {
        finish.shell = "expired";
        this.options.restShellExpired?.(state.nodeId, finish.occurrenceId, this.now().getTime());
        this.decide(state);
      }, SHELL_HOLD_MS);
      return;
    }
    finish.held = state.lane !== undefined && this.options.messageWaiting?.(state.nodeId, state.lane) === true;
    if (finish.held) return;
    this.end(finish);
    state.telling = true;
    this.options.reports.submitNotice(parent.target, this.finishedText(state, parent.target, finish), {
      written: () => { if (state.finish === finish) this.options.restNotice?.(state.nodeId, finish.occurrenceId); },
      settled: outcome => {
        state.telling = false;
        if (outcome === "written") this.raise(state, to, finish.number);
        this.decide(state);
      },
    }, finish.notice);
  }

  private end(finish: Finish): void {
    finish.done = true;
    finish.cancelParentWait?.();
    finish.cancelShellWait?.();
  }

  shellExpired(node: string, lane: ListedLane): boolean {
    const finish = this.lanes.get(key(node, agentKey(lane)))?.finish;
    return finish?.occurrenceId === lane.occurrenceId && finish.shell === "expired";
  }

  private raise(state: LaneState, to: string, number: number): void {
    state.told.set(to, Math.max(number, state.told.get(to) ?? -1));
  }

  private observeShell(state: LaneState, finish: Finish, { status, sessionStatus }: ListedTurn): void {
    if (status === "working" || status === "blocked") { this.end(finish); return; }
    if (sessionStatus === "shell") return;
    if ((sessionStatus === "busy" || sessionStatus === "unread") && ++finish.undecided < UNDECIDED_LISTS) return;
    finish.cancelShellWait?.();
    finish.shell = "ended";
    this.decide(state);
  }

  private observeHold(state: LaneState, finish: Finish, turn: ListedTurn): void {
    if (!finish.gemini) { this.observeShell(state, finish, turn); return; }
    if (turn.status === "working" || turn.status === "blocked") this.end(finish);
    else this.observeGemini(state, finish, turn.geminiScreen ?? "not-read", true);
  }

  private observeGemini(state: LaneState, finish: Finish, outcome: NonNullable<ListedTurn["geminiScreen"]>, listed: boolean): void {
    if (outcome !== "empty-prompt") finish.geminiReason = outcome === "turn-running" || outcome === "background-running" ? outcome : "unread";
    if (outcome === "turn-running" || outcome === "background-running") { finish.undecided = 0; return; }
    if (outcome !== "empty-prompt" && (!listed || (outcome !== "read-failed" && outcome !== "unrecognized") || ++finish.undecided < UNDECIDED_LISTS)) return;
    finish.cancelShellWait?.();
    finish.shell = "ended";
    this.decide(state);
  }

  private rosterCompleted(nodeId: string): void {
    for (const state of [...this.lanes.values()]) if (state.lane?.parentRef?.node === nodeId) this.decide(state);
  }

  private queued({ attemptId, sendId, completionHeadline, senderNodeId, sender, target }: QueuedReport, repeats: boolean): void {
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
    const report: Report = { state: "pending", target: targetKey(target), completionSendId: completionHeadline === undefined ? undefined : sendId, queued, repeats };
    state.open.push(report);
    this.attempts.set(attemptId, { lane: state.key, report });
    state.lastReport = { id: attemptId, at, before: state.lastReport?.at };
  }

  private settled(attemptId: string, outcome: ReportOutcome, closing: boolean): void {
    if (!closing) this.delivered(attemptId, outcome);
    const entry = this.attempts.get(attemptId);
    this.attempts.delete(attemptId);
    const state = entry === undefined ? undefined : this.lanes.get(entry.lane);
    if (entry === undefined || state === undefined || closing) return;
    const { report } = entry;
    report.state = outcome;
    if (outcome === "written") this.raise(state, report.target, report.queued);
    if (dropped(report) && state.lastReport?.id === attemptId) {
      state.lastReport = state.lastReport.before === undefined ? undefined : { id: "", at: state.lastReport.before, before: undefined };
    }
    this.decide(state);
  }

  /** A message surely not written reopens nothing; an uncertain one counts as written. */
  private delivered(attemptId: string, outcome: ReportOutcome): void {
    const lane = this.messages.get(attemptId);
    this.messages.delete(attemptId);
    const state = lane === undefined ? undefined : this.lanes.get(lane);
    if (state !== undefined && outcome !== "not-written") state.messaged = ++this.events;
  }

  private finishedText(state: LaneState, parent: NoticeTarget, finish: Finish): string {
    const now = this.now();
    const report = state.lastReport;
    const unconfirmed = finish.reports.filter(sent => sent.target === targetKey(parent) && sent.state !== "written" && !dropped(sent));
    const sendId = unconfirmed.findLast(sent => sent.completionSendId !== undefined)?.completionSendId;
    // The checkpoint does not know when a recovered turn finished, only when a list first showed it.
    const head = finish.recovered
      ? `Automated notice: lane ${finish.name} on ${state.nodeId} finished a turn while the sidecar restarted, seen at ${easternStamp(finish.at, now)}.`
        + (report === undefined ? "" : ` Its last report arrived at ${easternStamp(report.at, now)}.`)
      : report === undefined
      ? `Automated notice: lane ${finish.name} on ${state.nodeId} finished its turn at ${easternStamp(finish.at, now)} and no report from it has arrived.`
      : `Automated notice: lane ${finish.name} on ${state.nodeId} finished another turn at ${easternStamp(finish.at, now)}; its last report arrived at ${easternStamp(report.at, now)}.`;
    const unattributed = finish.marks.get(targetKey(parent));
    return [head,
      unattributed === undefined ? undefined : `An unattributed report from ${state.nodeId} arrived at ${easternStamp(unattributed, now)}.`,
      sendId !== undefined ? `Its report's delivery is unconfirmed (send ${sendId}).` : unconfirmed.length > 0 ? "Its report's delivery is unconfirmed." : undefined,
      finish.shell !== "expired" ? undefined : !finish.gemini ? "A background shell may still be running."
        : finish.geminiReason === "background-running" ? "A background task may still be running."
        : finish.geminiReason === "turn-running" ? "Its turn may still be running."
        : "Its screen could not be read before the hold expired.",
    ].filter(part => part !== undefined).join(" ");
  }

  public static parentOf(feed: Pick<FeedConsumer, "getRoster" | "absenceProvenFor">, lane: ListedLane | undefined): Parent {
    if (lane?.role !== "lane" || lane.parentRef === undefined) return { kind: "none" };
    const reference = fleetParentRefFromWire(lane.parentRef);
    const roster = feed.getRoster({ completedOnly: true }).map(({ nodeId, message }) => ({ ...message, nodeId }));
    const parent = resolveFleetParentRef(roster, reference);
    // A parent missing from a list that does not prove absence may still be running.
    if (parent === undefined) return feed.absenceProvenFor(reference.node) ? { kind: "none" } : { kind: "wait" };
    return isGroupLeader(parent.role) && parent.sessionId != null
      ? { kind: "found", target: { nodeId: parent.nodeId, sessionId: parent.sessionId, occurrenceId: parent.occurrenceId } }
      : { kind: "none" };
  }

  private laneFor(nodeId: string, lane: Readonly<{ sessionId: string | null | undefined; occurrenceId: string }>): LaneState {
    const agent = agentKey(lane);
    const stateKey = key(nodeId, agent);
    let state = this.lanes.get(stateKey);
    if (state === undefined) {
      state = { key: stateKey, nodeId, agent, lane: undefined, open: [], marks: new Map(), lastReport: undefined, finish: undefined, blocked: undefined,
        messaged: 0, told: new Map(), telling: false };
      this.lanes.set(stateKey, state);
    }
    return state;
  }

  private drop(state: LaneState): void {
    if (state.finish !== undefined) this.end(state.finish);
    this.lanes.delete(state.key);
    // A report settling after the lane is relisted under the same session must not answer the old finish.
    for (const [id, entry] of this.attempts) if (entry.lane === state.key) this.attempts.delete(id);
  }
}
