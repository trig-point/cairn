import { fleetParentRefFromWire, resolveFleetParentRef } from "@cairn/contract";
import type { FenceReadinessTimer } from "../connector-uplink/fence-readiness.ts";
import type { AuthoritativeList, DaemonAgentStatus, FeedConsumer } from "../feed/index.ts";
import type { SessionInputHandler } from "../input/index.ts";
import { KillCapabilityAbsent, type KillCloseOutcome, type KillDaemonPort } from "../kill/index.ts";
import type { LeaseRegistry } from "../lease/index.ts";
import type { LaneReservations } from "../spawn/reservations.ts";
import type { NoticeTarget, QueuedReport, ReportPrompts } from "./report-prompts.ts";
import type { RouterDiagnostics } from "./router.ts";

const CLOSE_DELAY_MS = 30_000;
/** Skips the parent is not told about: the lane is working or gone, or there is no parent to tell. */
const QUIET_SKIPS = new Set(["not-one-shot", "not-parent", "awaiting-follow-up", "lane-changed", "parent-departed", "parent-blocked", "shutdown", "not-typed"]);
const WHY_OPEN: ReadonlyMap<string, string> = new Map(Object.entries({
  "unsupported-kind": "this kind cannot be closed",
  "not-reopenable": "it could not be reopened",
  "missing-saved-row": "no saved record",
  "invalid-saved-row": "its saved record is unreadable",
  "report-unconfirmed": "its report was not confirmed",
  "live-child": "it has lanes of its own",
  "lane-in-use": "someone is using it",
  "departure-unconfirmed": "the close was not confirmed",
}));
type Options = Readonly<{
  feed: Pick<FeedConsumer, "getRoster" | "laneCountInventory" | "locateOccurrence" | "lookupKillTarget" | "onAuthoritativeList" | "registerPendingKill" | "subscribe">;
  reports: Pick<ReportPrompts, "onReportAttempts" | "submitNotice">;
  /** Messages between agents, whose try that typed nothing is repeated later. */
  messageSources?: readonly Pick<ReportPrompts, "onReportAttempts">[] | undefined;
  reservations: Pick<LaneReservations, "autoCloseAttempt" | "settleAutoClose"> | undefined;
  leases: Pick<LeaseRegistry, "claim" | "release" | "authorizeSessionMutation">;
  input: Pick<SessionInputHandler, "runInAgentOrder">;
  port: KillDaemonPort;
  diagnostics: RouterDiagnostics;
  departureDeadlineMs: number;
  timer?: FenceReadinessTimer | undefined;
  restClosed?: ((node: string, occurrence: string) => void) | undefined;
}>;

type Lane = {
  nodeId: string;
  turn: "running" | "ended" | "awaiting-follow-up";
  stopped?: "later-turn" | "unsupported-kind" | undefined;
  candidate?: Candidate | undefined;
  /** Why it stays open, kept until the turn ends because the lane can still send its report. */
  unconfirmed?: Candidate | undefined;
  told?: true;
};
type Candidate = {
  report: QueuedReport;
  sender: NoticeTarget;
  name: string;
  parent: NoticeTarget;
  headline: string;
  /** Why it stays open, told only once the try of a message has typed it. */
  refused?: string | undefined;
  state: CloseState;
};

type CloseState =
  | { kind: "awaiting-report" | "awaiting-turn" }
  | { kind: "scheduled"; cancelDelay: () => void }
  | { kind: "awaiting-send"; releaseLease: () => void; stopWatching?: () => void }
  | { kind: "awaiting-reply"; releaseLease: () => void; stopWatching: () => void }
  | { kind: "awaiting-departure"; stopWatching: () => void }
  | { kind: "departure-confirmed"; releaseLease: () => void }
  | { kind: "ready-to-reopen" };

export class LaneAutoClose {
  private readonly lanes = new Map<string, Lane>();
  private readonly pending = new Map<string, Lane>();
  private readonly listeners: readonly (() => void)[];
  private readonly timer: FenceReadinessTimer;
  private readonly options: Options;
  private closed = false;

  public constructor(options: Options) {
    this.options = options;
    this.timer = options.timer ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay).unref();
      return () => clearTimeout(timer);
    });
    this.listeners = [options.feed.onAuthoritativeList(list => this.listed(list)), options.feed.subscribe(({ nodeId, message }) => {
      if (message.type === "agent.feed.status") return;
      const key = laneKey(nodeId, message.occurrenceId);
      const lane = this.lanes.get(key);
      if (lane === undefined) return;
      if (message.type === "agent.gone") {
        if (closeWasSent(lane.candidate)) return;
        this.clear(lane, "cancel", "lane-departed");
        this.lanes.delete(key);
      } else if (lane.turn !== "running" && active(options.feed.locateOccurrence(nodeId, message.occurrenceId)?.agentStatus)) {
        this.laterTurn(lane);
      }
    }), this.follow(options.reports, false), ...(options.messageSources ?? []).map(source => this.follow(source, true))];
  }

  private follow(source: Pick<ReportPrompts, "onReportAttempts">, repeats: boolean): () => void {
    return source.onReportAttempts({ queued: report => this.queued(report, repeats), written: (id, occurrence) => this.written(id, occurrence),
      settled: (id, outcome) => {
        const lane = this.pending.get(id);
        this.pending.delete(id);
        if (lane === undefined) return;
        if (outcome === "written") {
          const refused = lane.candidate?.refused;
          if (refused !== undefined) this.clear(lane, "skip", refused);
          return;
        }
        this.clear(lane, "skip", repeats && outcome === "not-written" ? "not-typed" : "report-unconfirmed");
      } });
  }

  public inputWritten(nodeId: string, occurrenceId: string, startedAfterWrite = false): void {
    const lane = this.lanes.get(laneKey(nodeId, occurrenceId));
    if (lane === undefined || lane.stopped === "unsupported-kind" || closeWasSent(lane.candidate)) return;
    // A working event can arrive before the connector confirms the prompt write.
    if (!startedAfterWrite) lane.turn = "awaiting-follow-up";
    lane.stopped = undefined;
    this.clear(lane, "cancel", "later-turn");
  }

  public close(): void {
    this.closed = true;
    for (const unsubscribe of this.listeners) unsubscribe();
    for (const lane of this.lanes.values()) this.clear(lane, "cancel", "shutdown");
    this.lanes.clear();
  }

  private listed({ nodeId, turns, complete, away = new Set() }: AuthoritativeList): void {
    for (const { lane: row, status, completed, recovered } of turns) {
      if (row.role !== "lane") continue;
      const lane = this.forLane(nodeId, row.occurrenceId);
      if (active(status)) this.laterTurn(lane);
      if (!completed || recovered) continue;
      if (lane.turn === "ended") this.laterTurn(lane);
      lane.turn = "ended";
      this.arm(lane);
      if (lane.unconfirmed !== undefined) this.tellStaysOpen(lane, lane.unconfirmed, "report-unconfirmed");
    }
    if (!complete) return;
    const listed = new Set([...turns.map(({ lane }) => lane.occurrenceId), ...away].map((occurrenceId) => laneKey(nodeId, occurrenceId)));
    for (const [key, lane] of this.lanes) {
      if (lane.nodeId !== nodeId || listed.has(key) || closeWasSent(lane.candidate)) continue;
      this.clear(lane, "cancel", "lane-departed");
      this.lanes.delete(key);
    }
  }

  private forLane(nodeId: string, occurrenceId: string): Lane {
    const key = laneKey(nodeId, occurrenceId);
    let lane = this.lanes.get(key);
    if (lane === undefined) this.lanes.set(key, lane = { nodeId, turn: "running" });
    return lane;
  }

  private laterTurn(lane: Lane): void {
    if (lane.turn === "running") return;
    lane.turn = "running";
    if (lane.candidate === undefined || closeWasSent(lane.candidate)) return;
    lane.stopped = "later-turn";
    this.clear(lane, "cancel", "later-turn");
  }

  private queued(report: QueuedReport, repeats: boolean): void {
    const { sender, target, completionHeadline } = report;
    if (sender?.sessionId === undefined) return;
    const lane = this.forLane(sender.nodeId, sender.occurrenceId);
    if (lane.stopped !== undefined || closeWasSent(lane.candidate)) return;
    // Until the feed observes the follow-up turn, a report may still belong to the previous turn.
    if (lane.turn === "awaiting-follow-up") {
      if (completionHeadline !== undefined) this.log({ sender, report }, "skip", "awaiting-follow-up");
      return;
    }
    lane.unconfirmed = undefined;
    this.clear(lane, "cancel", "newer-report");
    if (completionHeadline === undefined || target.occurrenceId === undefined) return;
    const roster = this.roster();
    const source = roster.find(row => row.nodeId === sender.nodeId && row.occurrenceId === sender.occurrenceId);
    lane.candidate = { report, sender: { ...sender, sessionId: sender.sessionId }, name: source?.name ?? "",
      parent: { ...target, occurrenceId: target.occurrenceId }, headline: completionHeadline, state: { kind: "awaiting-report" } };
    const parent = source?.parentRef === undefined ? undefined : resolveFleetParentRef(roster, fleetParentRefFromWire(source.parentRef));
    if (source?.role !== "lane" || parent === undefined || parent.nodeId !== target.nodeId || parent.sessionId !== target.sessionId
      || parent.occurrenceId !== target.occurrenceId) return this.clear(lane, "skip", "not-parent");
    const saved = this.options.reservations?.autoCloseAttempt(sender.nodeId, source);
    if (saved?.kind !== "reopenable") {
      if (saved?.kind === "unsupported-kind") lane.stopped = "unsupported-kind";
      const reason = saved?.kind ?? "not-one-shot";
      if (!repeats) return this.clear(lane, "skip", reason);
      lane.candidate.refused = reason;
    }
    this.pending.set(report.attemptId, lane);
  }

  private written(id: string, occurrenceId: string): void {
    const lane = this.pending.get(id);
    const candidate = lane?.candidate;
    if (lane === undefined || candidate?.state.kind !== "awaiting-report" || candidate.refused !== undefined) return;
    if (occurrenceId !== candidate.parent.occurrenceId) return this.clear(lane, "skip", "parent-changed");
    candidate.state = { kind: "awaiting-turn" };
    this.arm(lane);
  }

  private arm(lane: Lane): void {
    const candidate = lane.candidate;
    if (candidate?.state.kind !== "awaiting-turn" || lane.turn !== "ended") return;
    this.log(candidate, "arm");
    const cancelDelay = this.timer(() => {
      const { nodeId, sessionId, occurrenceId } = candidate.sender;
      void this.options.input.runInAgentOrder(nodeId, sessionId, occurrenceId, () => this.dispatch(lane, candidate))
        .catch(() => { if (lane.candidate === candidate) this.clear(lane, "skip", "close-failed"); });
    }, CLOSE_DELAY_MS);
    candidate.state = { kind: "scheduled", cancelDelay };
  }

  private roster() {
    return this.options.feed.getRoster({ completedOnly: true }).map(({ nodeId, message }) => ({ ...message, nodeId }));
  }

  private check(candidate: Candidate) {
    const { sender, parent } = candidate;
    if (this.closed) return { kind: "shutdown" } as const;
    const roster = this.roster();
    const source = roster.find(row => row.nodeId === sender.nodeId && row.occurrenceId === sender.occurrenceId && row.sessionId === sender.sessionId);
    const raw = source === undefined ? undefined : this.options.feed.lookupKillTarget(sender.nodeId, source.agentId);
    if (source?.role !== "lane" || raw?.announced !== true || raw.occurrenceId !== sender.occurrenceId
      || (raw.agentStatus !== "idle" && raw.agentStatus !== "done") || source.state === "question") {
      return { kind: "lane-changed" } as const;
    }
    const currentParent = source.parentRef === undefined ? undefined : resolveFleetParentRef(roster, fleetParentRefFromWire(source.parentRef));
    if (currentParent?.nodeId !== parent.nodeId || currentParent.occurrenceId !== parent.occurrenceId || currentParent.sessionId !== parent.sessionId) {
      return { kind: "parent-departed" } as const;
    }
    const rawParent = this.options.feed.locateOccurrence(parent.nodeId, parent.occurrenceId);
    if (rawParent?.sessionId !== parent.sessionId) return { kind: "parent-departed" } as const;
    if (currentParent.state === "question" || rawParent.agentStatus === "blocked") {
      return { kind: "parent-blocked" } as const;
    }
    const inventory = this.options.feed.laneCountInventory().flatMap(machine => [...machine.agents, ...machine.retained ?? []]);
    if ([...roster, ...inventory].some(child => child.role === "lane" && child.parentRef !== undefined
      && resolveFleetParentRef([source], fleetParentRefFromWire(child.parentRef)) !== undefined)) return { kind: "live-child" } as const;
    const saved = this.options.reservations?.autoCloseAttempt(sender.nodeId, source);
    if (saved?.kind !== "reopenable") return { kind: saved?.kind ?? "not-one-shot" } as const;
    return { ...saved, source, raw };
  }

  private async dispatch(lane: Lane, candidate: Candidate): Promise<void> {
    if (lane.candidate !== candidate) return;
    const target = this.check(candidate);
    if (target.kind !== "reopenable") return this.clear(lane, "skip", target.kind);
    const { nodeId, sessionId } = candidate.sender;
    const ownerId = candidate.report.attemptId;
    const sessionKey = { nodeId, sessionId };
    const lease = this.options.leases.claim(sessionKey, ownerId, ownerId);
    if (lease.type !== "lease.granted") return this.clear(lane, "skip", "lane-in-use");
    const releaseLease = () => { this.options.leases.release(sessionKey, ownerId, lease.epoch, ownerId); };
    candidate.state = { kind: "awaiting-send", releaseLease };
    const reopen = () => {
      if (lane.candidate !== candidate) return;
      if (this.options.reservations?.settleAutoClose(target.key, nodeId, candidate.sender.occurrenceId) !== true) {
        return this.clear(lane, "skip", "reopen-record-unavailable");
      }
      this.clear(lane, "close");
      const { name } = target.source;
      this.options.reports.submitNotice(candidate.parent,
        `Automated notice: lane ${name} closed (${target.permissionMode}). ${candidate.headline}\nRun ${target.command}`);
    };
    try {
      const membership = this.options.feed.registerPendingKill(nodeId, { ...target.raw, agentId: target.source.agentId }, ownerId, {
        onSettled: outcome => {
          if (lane.candidate !== candidate) return;
          if (outcome.kind === "confirmed") this.departed(lane, candidate, reopen);
          else this.clear(lane, "skip", "departure-unconfirmed");
        },
        onCancelled: () => { if (lane.candidate === candidate) this.clear(lane, "cancel", "departure-unconfirmed"); },
      });
      if (membership === undefined) return this.clear(lane, "skip", "lane-changed");
      candidate.state = { kind: "awaiting-send", releaseLease, stopWatching: () => membership.remove() };
      const outcome = await this.options.port.closePane({
        nodeId, paneId: target.raw.paneId, expectedGeneration: target.raw.generation,
        caller: { sessionKey, ownerId, epoch: lease.epoch },
        admission: { admit: () => {
          const current = this.check(candidate);
          if (lane.candidate !== candidate || current.kind !== "reopenable" || current.raw.paneId !== target.raw.paneId
            || current.key !== target.key) {
            if (lane.candidate === candidate) this.clear(lane, "skip", current.kind === "reopenable" ? "lane-changed" : current.kind);
            return { kind: "not-found" };
          }
          return this.options.leases.authorizeSessionMutation(sessionKey, ownerId, lease.epoch).ok ? { kind: "ok" } : { kind: "no-lease" };
        } },
        onWriteAttempted: () => {
          if (lane.candidate !== candidate || candidate.state.kind !== "awaiting-send") return;
          membership.markWriteAttempted();
          const cancelDeadline = this.timer(() => {
            const kind = candidate.state.kind;
            if (lane.candidate === candidate && (kind === "awaiting-reply" || kind === "awaiting-departure")) {
              this.clear(lane, "skip", "departure-unconfirmed");
            }
          }, this.options.departureDeadlineMs);
          candidate.state = { kind: "awaiting-reply", releaseLease, stopWatching: () => {
            cancelDeadline();
            membership.remove();
          } };
        },
      });
      if (lane.candidate === candidate) this.replied(lane, candidate, outcome, reopen);
    } catch (error) {
      if (lane.candidate !== candidate) return;
      if (error instanceof KillCapabilityAbsent) lane.stopped = "unsupported-kind";
      this.clear(lane, "skip", error instanceof KillCapabilityAbsent ? "unsupported-kind" : "close-failed");
    }
  }

  private departed(lane: Lane, candidate: Candidate, reopen: () => void): void {
    const state = candidate.state;
    this.options.restClosed?.(candidate.sender.nodeId, candidate.sender.occurrenceId);
    if (state.kind === "awaiting-reply") {
      candidate.state = { kind: "departure-confirmed", releaseLease: state.releaseLease };
      state.stopWatching();
    } else if (state.kind === "awaiting-departure") {
      candidate.state = { kind: "ready-to-reopen" };
      state.stopWatching();
      // Let the feed finish recording the departure before making the lane reopenable.
      queueMicrotask(reopen);
    } else {
      this.clear(lane, "skip", "departure-unconfirmed");
    }
  }

  private replied(lane: Lane, candidate: Candidate, outcome: KillCloseOutcome, reopen: () => void): void {
    const state = candidate.state;
    if (outcome.kind === "accepted" || outcome.kind === "unknown") {
      if (state.kind === "departure-confirmed") return reopen();
      if (state.kind === "awaiting-reply") {
        candidate.state = { kind: "awaiting-departure", stopWatching: state.stopWatching };
        state.releaseLease();
        return;
      }
    }
    const reason = outcome.kind === "refused" ? outcome.daemonCode : outcome.kind;
    if (reason === "unsupported-kind") lane.stopped = "unsupported-kind";
    this.clear(lane, "skip", reason);
  }

  private clear(lane: Lane, event: "cancel" | "skip" | "close", reason?: string): void {
    const candidate = lane.candidate;
    if (candidate === undefined) return;
    lane.candidate = undefined;
    const state = candidate.state;
    if ("cancelDelay" in state) state.cancelDelay();
    if ("stopWatching" in state) state.stopWatching?.();
    if ("releaseLease" in state) state.releaseLease();
    if (state.kind === "departure-confirmed" || state.kind === "ready-to-reopen") {
      this.lanes.delete(laneKey(candidate.sender.nodeId, candidate.sender.occurrenceId));
    }
    this.pending.delete(candidate.report.attemptId);
    this.log(candidate, event, reason);
    if (event === "skip" && reason !== undefined && !QUIET_SKIPS.has(reason)) this.tellStaysOpen(lane, candidate, reason);
  }

  private tellStaysOpen(lane: Lane, candidate: Candidate, reason: string): void {
    lane.unconfirmed = reason === "report-unconfirmed" && lane.turn !== "ended" ? candidate : undefined;
    if (lane.unconfirmed !== undefined || lane.told) return;
    lane.told = true;
    const { name, parent } = candidate;
    const text = reason === "reopen-record-unavailable"
      ? `one-shot lane ${name} closed, but cannot be reopened`
      : `one-shot lane ${name} stays open: ${WHY_OPEN.get(reason) ?? "the close failed"}`;
    this.options.reports.submitNotice(parent, `Automated notice: ${text}.`);
  }

  private log({ sender, report }: { sender: NonNullable<QueuedReport["sender"]>; report: QueuedReport },
    action: "arm" | "cancel" | "skip" | "close", reason?: string): void {
    try { this.options.diagnostics(JSON.stringify({ event: "lane-auto-close", action, ...sender, sendId: report.sendId, reason })); }
    catch { /* A failed log sink cannot change the close decision. */ }
  }
}

function closeWasSent(candidate: Candidate | undefined): boolean {
  const kind = candidate?.state.kind;
  return kind === "awaiting-reply" || kind === "awaiting-departure" || kind === "departure-confirmed" || kind === "ready-to-reopen";
}

function laneKey(nodeId: string, occurrenceId: string): string {
  return JSON.stringify([nodeId, occurrenceId]);
}

function active(status: DaemonAgentStatus | undefined): boolean {
  return status === "working" || status === "blocked";
}
