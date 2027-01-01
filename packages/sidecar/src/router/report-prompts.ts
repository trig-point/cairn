import { createHash, randomUUID } from "node:crypto";
import type { AgentParentLink, ErrorMessage, LeaseReleaseMessage, PromptSender, ReportStatusGetMessage, ReportStatusMessage, ServerMessage, SessionPromptMessage, TurnCompletionIdentity } from "@cairn/contract";
import { REPORT_QUEUED_CAPABILITY, resolveFleetParentRef } from "@cairn/contract";
import { laneSenderSuffix, readCompletionReport } from "@cairn/contract/fleet";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { MachineAuthorityRegistry } from "../connector-uplink/machine-authority.ts";
import type { FeedConsumer } from "../feed/index.ts";
import { OCCUPIED_LINE_RETRY_MS, sessionDeliveryRefusal, type SessionInputHandler } from "../input/index.ts";
import type { LeaseRegistry } from "../lease/index.ts";
import type { RouterDiagnostics, RouterHandlerContext } from "./router.ts";

/** How long an accepted report may wait for the pane's lease, its empty input line or the machine's link; the target's turn is never waited on. */
export const REPORT_HOLD_MS = 30 * 60_000;
const REPORT_STATUS_RETENTION_MS = 10 * 60_000;
const MAX_PENDING_REPORTS = 32;
const MAX_PENDING_REPORT_BYTES = 256 * 1024;
const MAX_REPORT_STATUSES = 1024;
/** A sidecar-written notice carries this sender, and its writes never count as a lane's report. */
export const NOTICE_SENDER = "cairn-automated-notice";

export type NoticeTarget = Readonly<{ nodeId: string; sessionId: string; occurrenceId: string }>;
/** The lane a report's text names on its sending machine. */
export type ReportSender = Readonly<{ nodeId: string; sessionId: string | undefined; occurrenceId: string }>;
export type QueuedReport = Readonly<{
  attemptId: string;
  sendId: string;
  senderNodeId: string;
  /** Undefined when the sending name does not resolve to a lane. */
  sender: ReportSender | undefined;
  target: Readonly<{ nodeId: string; sessionId: string; occurrenceId: string | undefined }>;
  completionHeadline: string | undefined;
}>;
export type ReportOutcome = "written" | "possibly-written" | "not-written";
/** Lane reports only; a notice never reaches these callbacks. */
export type ReportAttemptListener = Readonly<{
  queued: (report: QueuedReport) => void;
  written?: (attemptId: string, occurrenceId: string) => void;
  /** `closing` is true when the attempt ended because the sidecar is closing. */
  settled: (attemptId: string, outcome: ReportOutcome, closing: boolean) => void;
}>;
/** What the watchers of lane reports subscribe to, for every way a report can travel. */
export class ReportAttemptSource {
  private readonly listeners = new Set<ReportAttemptListener>();
  private readonly onError: (error: unknown) => void;

  public constructor(onError: (error: unknown) => void) { this.onError = onError; }

  public onReportAttempts(listener: ReportAttemptListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public announce(call: (listener: ReportAttemptListener) => void): void {
    for (const listener of this.listeners) {
      try { call(listener); } catch (error) { this.onError(error); }
    }
  }

  public clear(): void { this.listeners.clear(); }
}

/** The line a parent is shown for a finished lane, from the line of the report that says it. */
export function completionHeadline(line: string | undefined): string {
  return line?.trim().replace(/ \[send [a-f0-9]{8}\]$/u, "").slice(0, 120) || "DONE";
}

export type NoticeReceipts = Readonly<{
  written: () => void;
  settled: (outcome: ReportOutcome) => void;
  respectDraft?: boolean;
  beforeDispatch?: (inboxId?: string) => void;
  /** Checked right before the text is typed; false ends the notice as not-written. */
  wanted?: () => boolean;
}>;

export type HostInboxNoticeKey = Readonly<{ subjectLaneRef: AgentParentLink["ref"]; noticeKind: string; completionIdentity: TurnCompletionIdentity }>;
export type NoticeDelivery = "direct" | "orchestrators" | HostInboxNoticeKey | Readonly<{ id: string }>;
type InboxRecipient = Readonly<{ kind: "director" | "orchestrator"; ref: AgentParentLink["ref"] }>;
export type ReportInbox = Readonly<{
  destination: (target: QueuedReport["target"]) => InboxRecipient | "direct" | undefined;
  notice: (target: NoticeTarget, text: string, receipts?: NoticeReceipts, delivery?: NoticeDelivery) => boolean | undefined;
  report: (owner: InboxRecipient | "direct" | undefined, report: Omit<QueuedReport, "attemptId" | "completionHeadline"> & { id: string; text: string },
    attempts?: ReportAttemptSource, queuedId?: string) => "direct" | "wait" | "stored" | { error: string } | false | undefined;
}>;
type ReportRecord = {
  readonly id: string;
  readonly scope: string;
  readonly lookupKey: string;
  readonly sendId: string;
  status: Exclude<ReportStatusMessage["status"], "unknown">;
  held?: boolean;
  expiresAt: number;
};

type Wait =
  | { kind: "ready" }
  | { kind: "inbox-retry"; cancel: () => void }
  | { kind: "occupied-line"; cancel: () => void; refusal: ErrorMessage }
  | { kind: "input-confirmation"; cancel: () => void; refusal: ErrorMessage; check: () => void };
function clearWait(attempt: ReportAttempt): void {
  if (attempt.wait.kind !== "ready") attempt.wait.cancel();
  attempt.wait = { kind: "ready" };
}
type ReportAttempt = {
  message: SessionPromptMessage;
  draftCheck?: "pending" | "empty";
  readonly context: RouterHandlerContext;
  readonly sender: ReportSender | undefined;
  readonly notice: NoticeReceipts | undefined;
  delivery: NoticeDelivery | undefined;
  announced?: boolean;
  announce: (occurrenceId: string | undefined) => void;
  readonly record: ReportRecord;
  readonly bytes: number;
  readonly deadline: number;
  readonly signal: AbortController;
  readonly cancelTimer: () => void;
  epoch?: number | undefined;
  /** Every epoch its sender was told of. Each can still cancel it, also between two tries. */
  readonly epochs: Set<number>;
  wait: Wait;
  started?: boolean;
  withdrawn?: boolean;
  finished?: boolean;
  writtenAt?: number;
  awaitingInputConfirmation?: true;
};

type Options = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "controlReadiness" | "holderOf" | "onFenceAcknowledged" | "onControlAdmitted">;
  feed: Pick<FeedConsumer, "getRoster" | "locateSession" | "locateOccurrence" | "occurrenceAfterReconnect" | "inputUnconfirmedForAgent" | "rosterGenerationFor" | "onRosterComplete" | "subscribe">;
  leases: Pick<LeaseRegistry, "claim" | "release" | "onLeaseEvent">;
  input: Pick<SessionInputHandler, "handleClientMessage" | "occupiedLine">;
  diagnostics: RouterDiagnostics;
  inbox?: () => ReportInbox;
  /** True when the lease owner is an operator's web view; a report takes that lease over. */
  holdsOperatorView?: ((ownerId: string) => boolean) | undefined;
  resolveSender?: ((message: SessionPromptMessage, context: RouterHandlerContext) => PromptSender | undefined) | undefined;
  closedLaneCommand?: ((message: SessionPromptMessage) => string | undefined) | undefined;
  now?: (() => number) | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

function targetKey({ nodeId, sessionId }: Pick<SessionPromptMessage, "nodeId" | "sessionId">): string {
  return JSON.stringify([nodeId, sessionId]);
}

type LogFields = Readonly<{ sendId: string; requestId: string; message: SessionPromptMessage; lane: string | undefined }>;

type ReportLane = RouterHandlerContext & Readonly<{ laneNodeId: string; laneAskOwner: string }>;

/** Not revoked, credential current and socket open: the only state in which a frame can be sent back to the sender. */
function currentLane(context: RouterHandlerContext): context is ReportLane {
  return context.laneNodeId !== undefined && context.laneAskOwner !== undefined && context.revoked?.aborted === false
    && context.laneCredentialCurrent?.() === true && context.socketOpen?.() !== false;
}

function recordScope(context: ReportLane, target: string): string {
  return createHash("sha256").update(JSON.stringify([context.laneNodeId, context.laneAskOwner, target])).digest("hex");
}

/** The lane name a report's text claims as its sender; cairn-report uses its own name when it has no pane name. */
function claimedSender(text: string): string | undefined {
  const name = /^(\S+) to \S+: /u.exec(text)?.[1];
  return name === "cairn-report" ? undefined : name;
}

function refusal(requestId: string, code: ErrorMessage["code"], message: string): ErrorMessage {
  return { type: "error", requestId, code, message };
}

function replyTo(response: ServerMessage, requestId: string): ServerMessage {
  return "requestId" in response ? { ...response, requestId } : response;
}

export class ReportPrompts {
  private readonly queues = new Map<string, Set<ReportAttempt>>();
  private readonly records = new Map<string, ReportRecord>();
  private readonly latestBySendId = new Map<string, ReportRecord>();
  private readonly options: Options;
  private readonly unsubscribe: readonly (() => void)[];
  private readonly attempts: ReportAttemptSource;
  private readonly now: () => number;
  private readonly timer: FenceReadinessTimer;
  private count = 0;
  private bytes = 0;
  private wakePending = false;
  private closed = false;
  private idleWaiters: Array<() => void> = [];

  public constructor(options: Options) {
    this.options = options;
    this.attempts = new ReportAttemptSource(options.diagnostics);
    this.now = options.now ?? (() => performance.now());
    this.timer = options.timer ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay).unref();
      return () => clearTimeout(timer);
    });
    this.unsubscribe = [options.leases.onLeaseEvent(() => this.wake()), options.feed.onRosterComplete(nodeId => {
      this.followQueuedReports(nodeId);
      this.wake();
    }), options.feed.subscribe(() => this.wake(), { screenOnly: true }),
      options.authority.onFenceAcknowledged(() => this.wake()), options.authority.onControlAdmitted(() => this.wake())];
  }

  public submit(message: SessionPromptMessage, context: RouterHandlerContext, receivedAt = this.now()): void {
    this.enqueue(message, context, receivedAt, undefined);
  }

  /** Returns whether the attempt was queued; a refusal has already been sent to the caller. */
  private enqueue(message: SessionPromptMessage, context: RouterHandlerContext, receivedAt: number, receipts: NoticeReceipts | undefined, delivery: NoticeDelivery | undefined = message.attachments?.length ? "direct" : undefined): boolean {
    const key = targetKey(message);
    const notice = context.laneNodeId === NOTICE_SENDER;
    const turnedAway = (response: ErrorMessage, sendId?: string): void => {
      context.send(response);
      if (receipts?.respectDraft === true || (sendId === undefined && !notice)) return;
      const outcome = notice ? "notice not sent" : "report failed";
      this.log(`${outcome}: ${response.code} ${response.message}`,
        { sendId: sendId ?? message.requestId, requestId: message.requestId, message, lane: context.laneNodeId });
    };
    if (this.closed || !currentLane(context)) {
      turnedAway(refusal(message.requestId, "unauthorized", "Report access denied"));
      return false;
    }
    const suffix = laneSenderSuffix(context.laneNodeId);
    const text = message.prompt.endsWith(suffix) ? message.prompt.slice(0, -suffix.length) : message.prompt;
    const invalid = sessionDeliveryRefusal(message, text);
    if (invalid !== undefined) { turnedAway(invalid); return false; }
    const now = this.now();
    const id = randomUUID();
    const sendId = /\[send ([a-f0-9]{8})\]$/u.exec(text)?.[1] ?? id;
    if (receipts?.respectDraft !== true) this.log("report arrived", { sendId, requestId: message.requestId, message, lane: context.laneNodeId });
    const scope = recordScope(context, key);
    const lookupKey = `${scope}:${sendId}`;
    this.expireRecords(now);
    const existing = this.latestBySendId.get(lookupKey);
    if (existing !== undefined && (existing.status !== "not-sent" || existing.expiresAt === Infinity)) {
      turnedAway(refusal(message.requestId, "delivery-unconfirmed", "Report already recorded"), sendId);
      return false;
    }
    const deadline = receivedAt + REPORT_HOLD_MS;
    if (deadline <= now) { turnedAway(refusal(message.requestId, "no-lease", "Report wait expired"), sendId); return false; }
    // Not every sender repeats a refused notice, so a notice waits for the link; a lane can retry its own report.
    if (!notice && this.options.authority.controlReadiness(message.nodeId).leg === undefined) {
      turnedAway(refusal(message.requestId, "machine-not-connected", "Report target is offline"), sendId);
      return false;
    }
    const targetOccurrence = this.occurrenceFor(message);
    if (this.options.feed.rosterGenerationFor(message.nodeId) !== undefined && targetOccurrence === undefined) {
      turnedAway(this.targetChanged(message, notice), sendId);
      return false;
    }
    const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
    if (this.count >= MAX_PENDING_REPORTS || this.bytes + bytes > MAX_PENDING_REPORT_BYTES
      || this.records.size >= MAX_REPORT_STATUSES) {
      turnedAway(refusal(message.requestId, "input-overloaded", "Report queue full"), sendId);
      return false;
    }
    const record: ReportRecord = { id, scope, lookupKey, status: "queued", expiresAt: Infinity, sendId };
    const attempt: ReportAttempt = {
      message, context, record, bytes, deadline, delivery, wait: { kind: "ready" }, signal: new AbortController(), epochs: new Set(),
      sender: notice ? undefined : this.senderOf(context.laneNodeId, text), notice: receipts,
      announce: occurrenceId => announce(occurrenceId),
      cancelTimer: this.timer(() => this.expireAttempt(key, attempt), Math.ceil(deadline - now)),
    };
    const queue = this.queues.get(key) ?? new Set<ReportAttempt>();
    this.queues.set(key, queue.add(attempt));
    this.records.set(id, record);
    this.latestBySendId.set(lookupKey, record);
    this.count += 1;
    this.bytes += bytes;
    this.tellQueued(attempt);
    const announce = (occurrenceId: string | undefined) => {
      if (notice || attempt.announced) return;
      attempt.announced = true;
      const { sender } = attempt;
      const headline = sender !== undefined && readCompletionReport(message.prompt) !== undefined
        ? completionHeadline(text.split("\n").slice(1).find(line => line.trim()))
        : undefined;
      this.attempts.announce(listener => listener.queued({ attemptId: id, sendId, senderNodeId: context.laneNodeId, sender,
        target: { nodeId: message.nodeId, sessionId: message.sessionId, occurrenceId }, completionHeadline: headline }));
    };
    if (delivery === "direct" || !this.options.inbox) announce(targetOccurrence);
    this.wake();
    return true;
  }
  private routeInbox(key: string, attempt: ReportAttempt, target: QueuedReport["target"] | undefined): boolean {
    const { message, context, record, notice, delivery } = attempt, inbox = this.options.inbox?.();
    if (!inbox || !target || delivery === "direct") return false;
    if (context.laneNodeId === NOTICE_SENDER) {
      const { occurrenceId } = target, result = occurrenceId ? inbox.notice({ ...target, occurrenceId }, message.prompt, notice, delivery) : undefined;
      if (result === false) return false;
      if (result === true) this.finish(key, attempt, undefined, false);
      else this.defer(attempt);
      return true;
    }
    const owner = inbox.destination(target), senderNodeId = context.laneNodeId!, suffix = laneSenderSuffix(senderNodeId);
    const text = message.prompt.endsWith(suffix) ? message.prompt.slice(0, -suffix.length) : message.prompt;
    const result = inbox.report(owner, { id: record.lookupKey, text, sendId: record.sendId, senderNodeId, target,
      sender: attempt.sender ?? this.senderOf(senderNodeId, text) }, this.attempts, attempt.announced ? record.id : undefined);
    if (result === "wait") { this.defer(attempt); return true; }
    if (result === "direct") { if (typeof owner === "object") attempt.delivery = "direct"; return false; }
    const { requestId, sessionId, epoch } = message;
    if (typeof result === "object") this.complete(key, attempt, refusal(requestId, "operator-session-required", result.error));
    else {
      record.status = "written"; attempt.writtenAt = this.now(); this.logAttempt("report delivered", attempt);
      this.complete(key, attempt, { type: "prompt.delivered", requestId, sessionId, epoch });
    }
    return true;
  }

  /** Sends a sidecar-written notice through the receipt-only report path. */
  public submitNotice(target: NoticeTarget, text: string, receipts?: NoticeReceipts, delivery?: NoticeDelivery): void {
    const { nodeId, sessionId, occurrenceId } = target;
    const context: RouterHandlerContext = {
      ownerId: NOTICE_SENDER, laneNodeId: NOTICE_SENDER, laneAskOwner: NOTICE_SENDER, revoked: new AbortController().signal,
      socketOpen: () => !this.closed, laneCredentialCurrent: () => true, nodeIdDefault: nodeId, version: 1, peerCapabilities: [],
      send: () => undefined, sendWithCompletion: () => Promise.resolve(), terminate: () => undefined,
    };
    const queued = this.enqueue({ type: "session.prompt", requestId: randomUUID(), nodeId, sessionId, occurrenceId, epoch: 0, prompt: text },
      context, this.now(), receipts, delivery);
    if (!queued) receipts?.settled("not-written");
  }

  /** Calls back when a lane report is queued and again when it ends, written or not. */
  public onReportAttempts(listener: ReportAttemptListener): () => void {
    return this.attempts.onReportAttempts(listener);
  }

  public status(message: ReportStatusGetMessage, context: RouterHandlerContext): void {
    if (!currentLane(context)) { context.send(refusal(message.requestId, "unauthorized", "Report access denied")); return; }
    this.expireRecords(this.now());
    const scope = recordScope(context, targetKey(message));
    const attempt = this.records.get(message.reportId);
    const record = this.latestBySendId.get(`${scope}:${message.reportId}`) ?? (attempt?.scope === scope ? attempt : undefined);
    context.send({ type: "report.status", requestId: message.requestId, status: record?.status ?? "unknown",
      ...(record === undefined ? {} : { attemptId: record.id, ...(record.held === true ? { held: true } : {}) }) });
  }

  private tellQueued({ message, context, record, deadline }: ReportAttempt): void {
    if (!context.peerCapabilities.includes(REPORT_QUEUED_CAPABILITY)) return;
    context.send({ type: "report.status", requestId: message.requestId, attemptId: record.id, status: "queued",
      holdMs: Math.ceil(deadline - this.now()), ...(record.held === true ? { held: true } : {}) });
  }

  public release(message: LeaseReleaseMessage, context: RouterHandlerContext): boolean {
    if (!("sessionId" in message)) return false;
    const key = targetKey(message);
    const attempt = [...this.queues.get(key) ?? []].find(item => item.context === context && item.epochs.has(message.epoch));
    if (!attempt) return false;
    const terminal = this.finalReply(attempt, refusal(attempt.message.requestId, "no-lease", "Report canceled"));
    const released = this.finish(key, attempt, "canceled by its sender");
    if (currentLane(context)) {
      if (released !== undefined) context.send({ ...released, nodeId: message.nodeId, requestId: message.requestId });
      context.send(terminal);
    }
    return true;
  }

  public disconnect(context: RouterHandlerContext): void {
    for (const [key, queue] of this.queues) {
      for (const attempt of queue) if (attempt.context === context) this.finish(key, attempt, "sender disconnected");
    }
  }

  /** Whether a report this connection sent is still queued or being written. */
  public pendingFrom(context: RouterHandlerContext): boolean {
    for (const queue of this.queues.values()) for (const attempt of queue) if (attempt.context === context) return true;
    return false;
  }

  /** Resolves once no report is queued or being written; the shutdown drain bounds the wait. */
  public whenIdle(): Promise<void> {
    if (this.count === 0) return Promise.resolve();
    return new Promise((resolve) => { this.idleWaiters.push(resolve); });
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.unsubscribe) stop();
    for (const [key, queue] of this.queues) for (const attempt of queue) {
      this.complete(key, attempt, refusal(attempt.message.requestId, "no-lease", "Report not sent: the host is stopping"));
    }
    this.records.clear();
    this.latestBySendId.clear();
    this.attempts.clear();
  }

  /** One line per event, so a lost report is one grep on its send id or either lane's name. */
  private log(event: string, { sendId, requestId, message, lane }: LogFields): void {
    const occurrenceId = this.occurrenceFor(message);
    const pane = occurrenceId === undefined ? undefined : this.options.feed.locateOccurrence(message.nodeId, occurrenceId)?.paneId;
    const targetLane = occurrenceId === undefined ? undefined : this.options.feed.getRoster({ completedOnly: true })
      .find(frame => frame.nodeId === message.nodeId && frame.message.occurrenceId === occurrenceId)?.message.name;
    this.options.diagnostics(`${event}: send ${sendId} request ${requestId} lane ${lane ?? "unknown"} `
      + `target ${message.nodeId} session ${message.sessionId} pane ${pane ?? "unknown"} `
      + `from ${claimedSender(message.prompt) ?? "unknown"} to ${targetLane ?? "unknown"}`);
  }

  private logAttempt(event: string, attempt: ReportAttempt): void {
    this.log(event, { sendId: attempt.record.sendId, requestId: attempt.record.id, message: attempt.message, lane: attempt.context.laneNodeId });
  }

  private expireRecords(now: number): void {
    for (const [id, record] of this.records) {
      if (record.expiresAt > now) continue;
      this.records.delete(id);
      if (this.latestBySendId.get(record.lookupKey) === record) this.latestBySendId.delete(record.lookupKey);
    }
  }

  private wake(): void {
    if (this.closed || this.wakePending || this.count === 0) return;
    this.wakePending = true;
    // Lease listeners cannot mutate the registry while it emits an event.
    queueMicrotask(() => {
      this.wakePending = false;
      for (const [key, queue] of this.queues) {
        const attempts = [...queue];
        const active = attempts.find(({ epoch }) => epoch !== undefined);
        const firstReport = attempts.find(({ context }) => context.laneNodeId !== NOTICE_SENDER);
        for (const attempt of active ? [active] : attempts) {
          if (attempt.wait.kind === "input-confirmation" && this.inputConfirmed(attempt.message)) attempt.wait.check();
          if (attempt.wait.kind === "ready" && (attempt === active || attempt === firstReport || attempt.context.laneNodeId === NOTICE_SENDER)) this.advance(key, attempt);
          if (attempt.epoch !== undefined || (attempt.awaitingInputConfirmation && !attempt.finished)) break;
        }
      }
    });
  }

  private inputConfirmed(message: SessionPromptMessage): boolean {
    const occurrenceId = this.occurrenceFor(message);
    const target = occurrenceId === undefined ? undefined : this.options.feed.locateOccurrence(message.nodeId, occurrenceId);
    return target !== undefined && !this.options.feed.inputUnconfirmedForAgent(message.nodeId, target.agentId);
  }

  private followQueuedReports(nodeId: string): void {
    for (const queue of this.queues.values()) {
      for (const attempt of queue) {
        const { message } = attempt;
        if (message.nodeId !== nodeId || message.occurrenceId === undefined) continue;
        const occurrenceId = this.options.feed.occurrenceAfterReconnect(nodeId, message.occurrenceId);
        if (occurrenceId !== undefined && this.options.feed.locateOccurrence(nodeId, occurrenceId)?.sessionId === message.sessionId) {
          attempt.message = { ...message, occurrenceId };
        }
      }
    }
  }

  private advance(key: string, attempt: ReportAttempt): void {
    if (attempt.started || attempt.finished) return;
    if (!currentLane(attempt.context)) { this.finish(key, attempt, "sender gone or credential revoked"); return; }
    if (this.now() >= attempt.deadline) { this.expireAttempt(key, attempt); return; }
    const { nodeId, sessionId, requestId } = attempt.message;
    const targetKnown = this.options.authority.controlReadiness(nodeId).acknowledgedFence !== undefined
      && this.options.feed.rosterGenerationFor(nodeId) !== undefined;
    const occurrenceId = this.occurrenceFor(attempt.message);
    const target = { nodeId, sessionId, occurrenceId };
    if (this.routeInbox(key, attempt, targetKnown && occurrenceId === undefined ? undefined : target)) return;
    attempt.announce(occurrenceId);
    const holder = this.options.authority.holderOf(nodeId, sessionId);
    if (attempt.epoch !== undefined && (holder?.ownerId !== attempt.record.id || holder.epoch !== attempt.epoch)) {
      this.complete(key, attempt, refusal(requestId, "stale-owner", "Report lease lost"));
      return;
    }
    const operatorView = holder !== undefined && attempt.epoch === undefined && this.options.holdsOperatorView?.(holder.ownerId) === true;
    if (holder !== undefined && attempt.epoch === undefined && !operatorView) return;
    if (!targetKnown) return;
    if (occurrenceId === undefined) {
      this.complete(key, attempt, this.targetChanged(attempt.message, attempt.context.laneNodeId === NOTICE_SENDER));
      return;
    }
    if (attempt.epoch === undefined) {
      this.claimForReport(key, attempt, operatorView);
      return;
    }
    this.deliver(key, attempt, attempt.epoch, occurrenceId);
  }

  private claimForReport(key: string, attempt: ReportAttempt, operatorView: boolean): void {
    if (!this.noticeReadyToClaim(key, attempt)) return;
    const { nodeId, sessionId, requestId } = attempt.message;
    // One operator, one lease: a web view must not hold back the operator's own agents.
    const lease = this.options.leases.claim({ nodeId, sessionId }, attempt.record.id, attempt.record.id, { takeover: operatorView });
    if (lease.type !== "lease.granted") return;
    attempt.epoch = lease.epoch;
    attempt.epochs.add(lease.epoch);
    if (currentLane(attempt.context)) attempt.context.send({ ...lease, nodeId, requestId });
  }

  private noticeReadyToClaim(key: string, attempt: ReportAttempt): boolean {
    const { requestId } = attempt.message;
    if (attempt.notice?.wanted?.() === false) {
      attempt.withdrawn = true;
      this.complete(key, attempt, refusal(requestId, "not-found", "Notice no longer wanted"));
      return false;
    }
    if (attempt.notice?.respectDraft !== true || attempt.draftCheck === "empty") return true;
    if (attempt.draftCheck === "pending") return false;
    attempt.draftCheck = "pending";
    const checked = (occupied: boolean) => {
      if (attempt.finished) return;
      if (occupied) this.complete(key, attempt, refusal(requestId, "operator-session-required", "Input line is occupied"));
      else { attempt.draftCheck = "empty"; this.wake(); }
    };
    void this.options.input.occupiedLine(attempt.message, { strict: true }).then(reason => checked(reason !== undefined), (error: unknown) => {
      this.options.diagnostics(error instanceof Error ? error.name : "Notice screen read failed");
      checked(true);
    });
    return false;
  }

  private occurrenceFor({ nodeId, sessionId, occurrenceId }: SessionPromptMessage): string | undefined {
    if (occurrenceId === undefined) return this.options.feed.locateSession(nodeId, sessionId)?.occurrenceId;
    return this.options.feed.locateOccurrence(nodeId, occurrenceId)?.sessionId === sessionId ? occurrenceId : undefined;
  }

  private targetChanged(message: SessionPromptMessage, notice: boolean): ErrorMessage {
    return (!notice ? this.closedTarget(message) : undefined) ?? refusal(message.requestId, "not-found", "Report target changed");
  }

  public closedTarget(message: SessionPromptMessage): ErrorMessage | undefined {
    if (this.options.feed.rosterGenerationFor(message.nodeId) === undefined
      || this.options.feed.locateSession(message.nodeId, message.sessionId) !== undefined) return undefined;
    const command = this.options.closedLaneCommand?.(message);
    return command === undefined ? undefined : refusal(message.requestId, "not-found", `Lane closed. Run ${command}`);
  }

  private deliver(key: string, attempt: ReportAttempt, epoch: number, occurrenceId: string): void {
    attempt.started = true;
    delete attempt.awaitingInputConfirmation;
    const message = { ...attempt.message, requestId: attempt.record.id, epoch, occurrenceId };
    const wanted = () => {
      if (attempt.record.status !== "queued" || attempt.notice?.wanted?.() !== false) return true;
      attempt.withdrawn = true;
      return false;
    };
    const current = () => !attempt.finished && currentLane(attempt.context) && this.now() < attempt.deadline && wanted();
    const reply = (response: ServerMessage) => {
      if (currentLane(attempt.context)) attempt.context.send(replyTo(response, attempt.message.requestId));
    };
    const written = () => {
      attempt.record.status = "written";
      if (attempt.writtenAt === undefined) {
        attempt.writtenAt = this.now();
        if (attempt.notice?.respectDraft !== true) this.logAttempt("report delivered", attempt);
        attempt.notice?.written();
        if (!attempt.finished && attempt.context.laneNodeId !== NOTICE_SENDER) {
          this.attempts.announce(listener => listener.written?.(attempt.record.id, occurrenceId));
        }
      }
    };
    let sender: PromptSender | undefined;
    if (attempt.context.laneNodeId === NOTICE_SENDER) {
      sender = { kind: "automation" as const };
    } else if (this.options.resolveSender !== undefined) {
      try {
        sender = this.options.resolveSender(message, attempt.context);
      } catch (error: unknown) {
        this.options.diagnostics(error);
      }
    }
    // An agent of unknown kind has no screen that would ever read as empty, so its report is refused at once.
    const canHold = attempt.context.laneNodeId !== NOTICE_SENDER
      && this.options.feed.locateOccurrence(message.nodeId, occurrenceId)?.agentKind !== undefined;
    let retry: "route" | "line" | undefined;
    const canDispatch = () => {
      if (attempt.delivery === "direct" || !this.options.inbox || this.options.inbox().destination(message) === "direct") return true;
      retry = "route";
      return false;
    };
    let lateReply: ServerMessage | undefined;
    void this.options.input.handleClientMessage(message, attempt.record.id,
      (late) => {
        written();
        if (attempt.finished) reply(late);
        else lateReply = late;
      },
      (delivered) => { written(); if (!attempt.finished) reply(delivered); },
      attempt.signal.signal, "automation", undefined,
      () => { attempt.record.status = "possibly-written"; },
      () => { attempt.record.status = "not-sent"; },
      { current, canDispatch, observeWireSend: true, receiptOnly: true,
        notice: attempt.context.laneNodeId === NOTICE_SENDER && attempt.notice?.respectDraft !== true,
        respectDraft: attempt.notice?.respectDraft,
        ...(attempt.notice?.beforeDispatch === undefined ? {} : { beforeDispatch: attempt.notice.beforeDispatch }),
        onLineOccupied: () => { if (canHold) retry = "line"; }, onInputUnconfirmed: () => {
          attempt.awaitingInputConfirmation = true;
          retry = "line";
        },
        ...(sender === undefined ? {} : { sender }) },
    ).then((response) => {
      if (retry && this.retryUnwritten(attempt, response, retry)) return;
      this.complete(key, attempt, response);
      if (lateReply !== undefined) reply(lateReply);
    }, (error: unknown) => {
      this.options.diagnostics(error);
      this.complete(key, attempt, refusal(attempt.message.requestId, "internal", "Report could not be processed"));
    }).catch(this.options.diagnostics);
  }

  private retryUnwritten(attempt: ReportAttempt, response: ServerMessage, retry: "route" | "line"): boolean {
    if (attempt.finished || attempt.writtenAt !== undefined || attempt.record.status === "possibly-written" || response.type !== "error") return false;
    const { epoch, record } = attempt;
    attempt.epoch = undefined;
    attempt.started = false;
    record.status = "queued";
    if (retry === "line" && record.held !== true) {
      record.held = true;
      this.logAttempt(`report held: ${response.message}`, attempt);
      this.tellQueued(attempt);
    }
    if (retry === "line") this.defer(attempt, response, attempt.awaitingInputConfirmation === true);
    const { nodeId, sessionId } = attempt.message;
    if (epoch !== undefined) this.options.leases.release({ nodeId, sessionId }, record.id, epoch, record.id);
    this.wake();
    return true;
  }

  private defer(attempt: ReportAttempt, refusal?: ErrorMessage, checkWhenConfirmed = false): void {
    let checking = false;
    const check = () => {
      if (checking || attempt.finished) return;
      checking = true;
      cancel();
      const { message, wait } = attempt, occurrenceId = this.occurrenceFor(message);
      const owner = attempt.delivery !== "direct" && this.options.inbox?.().destination({ ...message, occurrenceId });
      const ready = () => { clearWait(attempt); this.wake(); };
      if (!refusal || typeof owner === "object" || (!occurrenceId && this.options.feed.rosterGenerationFor(message.nodeId) !== undefined)) return ready();
      const checked = (occupied: boolean) => { if (attempt.wait === wait) { if (occupied) this.defer(attempt, refusal); else ready(); } };
      void this.options.input.occupiedLine(message).then(reason => checked(reason !== undefined), (error: unknown) => {
        this.options.diagnostics(error); checked(true);
      });
    };
    const cancel = this.timer(check, OCCUPIED_LINE_RETRY_MS);
    attempt.wait = refusal === undefined ? { kind: "inbox-retry", cancel }
      : checkWhenConfirmed ? { kind: "input-confirmation", cancel, refusal, check } : { kind: "occupied-line", cancel, refusal };
    const { epoch, message, record } = attempt; attempt.epoch = undefined;
    if (epoch !== undefined) this.options.leases.release(message, record.id, epoch, record.id);
    this.wake();
  }

  private senderOf(nodeId: string, text: string): ReportSender | undefined {
    // cairn-report uses this prefix even when the REPORT line names a different work item.
    const name = claimedSender(text);
    if (name === undefined) return undefined;
    const roster = this.options.feed.getRoster({ completedOnly: true }).map(frame => ({ ...frame.message, nodeId: frame.nodeId }));
    const sender = resolveFleetParentRef(roster, { kind: "name", node: nodeId, name });
    return sender?.role === "lane" ? { nodeId: sender.nodeId, sessionId: sender.sessionId ?? undefined, occurrenceId: sender.occurrenceId } : undefined;
  }

  private expireAttempt(key: string, attempt: ReportAttempt): void {
    const ready = this.options.authority.controlReadiness(attempt.message.nodeId).acknowledgedFence !== undefined;
    const wait = attempt.wait;
    this.complete(key, attempt, ready && (wait.kind === "occupied-line" || wait.kind === "input-confirmation") ? wait.refusal
      : refusal(attempt.message.requestId, ready ? "no-lease" : "machine-not-connected", "Report wait expired"));
  }

  private complete(key: string, attempt: ReportAttempt, response: ServerMessage): void {
    if (attempt.finished) return;
    const reply = this.finalReply(attempt, response);
    const failedFor = attempt.withdrawn ? "no longer wanted" : response.type === "error" ? `${response.code} ${response.message}` : undefined;
    this.finish(key, attempt, failedFor);
    if (currentLane(attempt.context)) attempt.context.send(reply);
  }

  private finalReply(attempt: ReportAttempt, response: ServerMessage): ServerMessage {
    const { requestId, sessionId } = attempt.message;
    if (response.type !== "error") return replyTo(response, requestId);
    if (attempt.record.status === "possibly-written") return refusal(requestId, "delivery-unconfirmed", "Report may have been written");
    const { epoch, writtenAt } = attempt;
    if (epoch === undefined || writtenAt === undefined) return replyTo(response, requestId);
    return { type: "prompt.pending", requestId, sessionId, epoch,
      waitedMs: Math.max(0, Math.round(this.now() - writtenAt)), deliveryNote: "Report start unconfirmed" };
  }

  private finish(key: string, attempt: ReportAttempt, failedFor?: string, settleNotice = true) {
    if (attempt.finished) return undefined;
    attempt.finished = true;
    if (failedFor !== undefined && attempt.writtenAt === undefined && attempt.notice?.respectDraft !== true) {
      const outcome = attempt.context.laneNodeId === NOTICE_SENDER && attempt.record.status !== "possibly-written"
        ? "notice not sent" : "report failed";
      this.logAttempt(`${outcome}: ${failedFor}`, attempt);
    }
    if (attempt.record.status === "queued") attempt.record.status = "not-sent";
    attempt.record.held = false;
    attempt.record.expiresAt = this.now() + REPORT_STATUS_RETENTION_MS;
    const queue = this.queues.get(key)!;
    queue.delete(attempt);
    if (queue.size === 0) this.queues.delete(key);
    this.count -= 1;
    this.bytes -= attempt.bytes;
    attempt.signal.abort();
    attempt.cancelTimer();
    clearWait(attempt);
    const outcome: ReportOutcome = attempt.writtenAt !== undefined ? "written"
      : attempt.record.status === "possibly-written" ? "possibly-written" : "not-written";
    if (settleNotice) attempt.notice?.settled(outcome);
    if (attempt.announced) this.attempts.announce(listener => listener.settled(attempt.record.id, outcome, this.closed));
    // After the listeners, which can queue a follow-up notice that the drain must also wait for.
    if (this.count === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
    this.wake();
    const { nodeId, sessionId } = attempt.message;
    return attempt.epoch === undefined ? undefined
      : this.options.leases.release({ nodeId, sessionId }, attempt.record.id, attempt.epoch, attempt.record.id);
  }
}
