import { randomUUID } from "node:crypto";
import { fleetParentRefFromWire, fleetParentRefKey } from "@cairn/contract";

import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { DirectorInboxEntry, DirectorInboxWaiting } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import type { operatorAskDisposition } from "./operator-asks.ts";
import type { directorNoticeTarget } from "./operator-ask-delivery.ts";

/** New entries wait this long after the first of them, so a burst costs the director one prompt. */
export const GATHER_MS = 60_000;
/** An entry that was read and is still open is due again after this long. */
export const REMIND_MS = 60 * 60_000;
export const WAKE_INTERVAL_MS = 15 * 60_000;
const RETRY_MS = 60_000;
export const WAKE_TEXT = "Automated notice: director inbox entries wait. If they are not shown here, run: cairn director read";
const NOT_READ = "prompt written, not read";

type Target = NonNullable<ReturnType<typeof directorNoticeTarget>>;

export type DirectorInboxWakeOptions = Readonly<{
  inbox: DirectorInboxWaiting;
  feed: Pick<FeedConsumer, "getRoster" | "locateOccurrence" | "rosterGenerationFor" | "subscribe" | "onRosterComplete">;
  asks: Pick<ReturnType<typeof operatorAskDisposition>, "readDirectorDesignation" | "onDirectorChange">;
  /** The designated director's live pane, or undefined when there is none. */
  director: () => Target | undefined;
  authority: Pick<MachineAuthorityRegistry, "holderOf" | "controlReadiness" | "onFenceAcknowledged">;
  isConnected: (nodeId: string) => boolean;
  holdsOperatorView: (ownerId: string) => boolean;
  leases: Pick<LeaseRegistry, "claim" | "release">;
  input: Pick<SessionInputHandler, "handleClientMessage" | "occupiedLine">;
  /** One limit for a whole try, its wait behind other input included. */
  sendLimitMs: number;
  diagnostics: (error: unknown) => void;
  now?: () => number;
  timer?: FenceReadinessTimer | undefined;
}>;

type Director = Target & Readonly<{ key: string; claude: boolean }>;
/** `skipped` covers a wake that is no longer needed and a host that stops; neither is a problem. */
type Outcome = Readonly<{ kind: "written" | "skipped" }> | Readonly<{ kind: "refused"; reason: string }>;

/** When the earliest of these entries asks for a prompt. */
function dueAt(entries: readonly DirectorInboxEntry[]): number {
  return Math.min(...entries.map(entry => entry.readAt === undefined
    ? Date.parse(entry.postedAt) + GATHER_MS : Date.parse(entry.readAt) + REMIND_MS));
}

/** Types one fixed line at an idle director while its inbox holds something. */
export function directorInboxWake(options: DirectorInboxWakeOptions): Readonly<{ close: () => void }> {
  const now = options.now ?? Date.now;
  const timer = options.timer ?? ((callback: () => void, delayMs: number) => {
    const handle = setTimeout(callback, delayMs).unref();
    return () => clearTimeout(handle);
  });
  // Memory only: a host restart can bring one prompt early.
  let last: { key: string; promptedAt: number; unread: number; marked: boolean; retryAt: number; problem?: string | undefined } | undefined;
  let reads = 0;
  // The director's machine while a due prompt cannot be typed: the only time a feed frame matters.
  let blockedOn: string | undefined;
  let closed = false;
  let sending = false;
  let pending = false;
  let cancel: () => void = () => undefined;
  const stopping = new AbortController();

  const designated = () => {
    const ref = options.asks.readDirectorDesignation()?.ref;
    return ref === undefined ? undefined : { ref, key: fleetParentRefKey(fleetParentRefFromWire(ref)) };
  };

  /** The director, when a line typed at it now would be read: live, idle and asking nothing. */
  function idleDirector(): Director | undefined {
    const named = designated();
    const target = options.director();
    if (named === undefined || target === undefined) return undefined;
    const { nodeId, occurrenceId } = target;
    if (!options.isConnected(nodeId) || options.feed.rosterGenerationFor(nodeId) === undefined
      || options.authority.controlReadiness(nodeId).acknowledgedFence === undefined) return undefined;
    const row = options.feed.getRoster({ completedOnly: true })
      .find(frame => frame.nodeId === nodeId && frame.message.occurrenceId === occurrenceId)?.message;
    const status = options.feed.locateOccurrence(nodeId, occurrenceId)?.agentStatus;
    if (row === undefined || row.state === "question" || (status !== "idle" && status !== "done")) return undefined;
    return { ...target, key: named.key, claude: row.agentKind === "claude" };
  }

  function waiting(): Readonly<{ key: string; entries: readonly DirectorInboxEntry[] }> | undefined {
    const named = designated();
    if (named === undefined) return undefined;
    if (last?.key !== named.key) last = { key: named.key, promptedAt: -Infinity, unread: 0, marked: false, retryAt: -Infinity };
    const entries = options.inbox.openEntries(named.ref);
    return entries.length === 0 ? undefined : { key: named.key, entries };
  }

  function sendAt(entries: readonly DirectorInboxEntry[]): number {
    const { promptedAt, unread, retryAt } = last!;
    // A prompt that was never read is repeated once, then only as often as a reminder.
    return Math.max(dueAt(entries), promptedAt + (unread >= 2 ? REMIND_MS : WAKE_INTERVAL_MS), retryAt);
  }

  function setProblem(entries: readonly DirectorInboxEntry[], problem: string | undefined): void {
    try { options.inbox.setWakeProblem(entries.map(entry => entry.id), problem); }
    catch (error: unknown) { options.diagnostics(new Error("Director wake problem not saved", { cause: error })); }
    if (problem !== undefined && problem !== last!.problem) options.diagnostics(new Error(`Director not woken: ${problem}`));
    last!.problem = problem;
  }

  function look(): void {
    if (closed || sending) return;
    cancel();
    blockedOn = undefined;
    const found = waiting();
    if (found === undefined) return;
    const at = now();
    const notReadAt = last!.unread > 0 && !last!.marked ? last!.promptedAt + WAKE_INTERVAL_MS : Infinity;
    if (at >= notReadAt) {
      last!.marked = true;
      setProblem(found.entries, NOT_READ);
    }
    const due = sendAt(found.entries);
    if (at >= due) {
      if (idleDirector() !== undefined) {
        void send();
        return;
      }
      blockedOn = designated()?.ref.node;
    }
    const next = Math.min(...[due, notReadAt].filter(time => time > at));
    if (Number.isFinite(next)) cancel = timer(request, next - at);
  }

  // Deferred, so a burst of frames is one look and no lease or store listener is re-entered.
  function request(): void {
    if (pending || closed) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      try { look(); }
      catch (error: unknown) { options.diagnostics(new Error("Director wake failed", { cause: error })); }
    });
  }

  async function type(): Promise<Outcome> {
    const director = idleDirector();
    if (director === undefined) return { kind: "skipped" };
    const { nodeId, sessionId, occurrenceId, key } = director;
    const limit = new AbortController();
    const expired = new Promise<"expired">(resolve => { limit.signal.addEventListener("abort", () => resolve("expired"), { once: true }); });
    const stopLimit = timer(() => limit.abort(), options.sendLimitMs);
    const stop = () => limit.abort();
    stopping.signal.addEventListener("abort", stop, { once: true });
    const late = (): Outcome => closed ? { kind: "skipped" } : { kind: "refused", reason: "timed out before the prompt was typed" };
    // Kept apart from the answer, whose text for a failed check speaks of a sign-in.
    let unneeded = false;
    const stillWanted = () => {
      const found = waiting();
      const idle = idleDirector();
      const wanted = !closed && found !== undefined && found.key === key && idle?.occurrenceId === occurrenceId && now() >= sendAt(found.entries);
      if (!wanted) unneeded = true;
      return wanted && !limit.signal.aborted;
    };
    try {
      const occupied = await Promise.race([options.input.occupiedLine({ nodeId, sessionId, occurrenceId }), expired]);
      if (limit.signal.aborted) return late();
      if (occupied !== undefined) return { kind: "refused", reason: occupied };
      if (!stillWanted()) return { kind: "skipped" };
      const requestId = randomUUID();
      const ownerId = `director.wake.${requestId}`;
      const sessionKey = { nodeId, sessionId };
      const holder = options.authority.holderOf(nodeId, sessionId);
      const operatorView = holder !== undefined && options.holdsOperatorView(holder.ownerId);
      // One operator, one lease: a web view must not hold back the operator's own agents.
      const lease = holder !== undefined && !operatorView ? undefined
        : options.leases.claim(sessionKey, ownerId, requestId, { takeover: operatorView });
      if (lease?.type !== "lease.granted") return { kind: "refused", reason: "another sender is typing to this agent" };
      let sent = false;
      let notTyped = false;
      let delivered = false;
      try {
        const answer = await Promise.race([options.input.handleClientMessage(
          { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch: lease.epoch, prompt: WAKE_TEXT },
          ownerId, () => { delivered = true; }, () => { delivered = true; }, limit.signal, "automation", undefined,
          () => { sent = true; }, () => { notTyped = true; },
          { receiptOnly: true, observeWireSend: true, sender: { kind: "automation" }, current: stillWanted, canDispatch: stillWanted,
            ...(director.claude ? { idleEmpty: { claudeSessionId: sessionId } } : {}) },
        ), expired]);
        if (delivered || (answer !== "expired" && answer.type !== "error") || (sent && !notTyped)) return { kind: "written" };
        if (unneeded) return { kind: "skipped" };
        return answer === "expired" || answer.type !== "error" || closed ? late() : { kind: "refused", reason: answer.message };
      } finally {
        options.leases.release(sessionKey, ownerId, lease.epoch, requestId);
      }
    } finally {
      stopLimit();
      stopping.signal.removeEventListener("abort", stop);
    }
  }

  async function send(): Promise<void> {
    sending = true;
    const readsBefore = reads;
    const state = last!;
    let outcome: Outcome;
    try { outcome = await type(); }
    catch (error: unknown) {
      options.diagnostics(new Error("Director wake failed", { cause: error }));
      outcome = { kind: "refused", reason: "the host failed while sending" };
    }
    sending = false;
    if (closed) return;
    try {
      const entries = waiting()?.entries ?? [];
      if (outcome.kind === "written") {
        state.promptedAt = now();
        state.unread = reads === readsBefore ? state.unread + 1 : 0;
        state.marked = false;
        state.retryAt = -Infinity;
        setProblem(entries, undefined);
      } else if (outcome.kind === "refused") {
        state.retryAt = now() + RETRY_MS;
        setProblem(entries, outcome.reason);
      }
    } catch (error: unknown) {
      options.diagnostics(new Error("Director wake failed", { cause: error }));
    }
    request();
  }

  const onNode = (nodeId: string) => { if (nodeId === blockedOn) request(); };
  const stops = [
    options.inbox.onChange(change => {
      if (change === "read") {
        reads += 1;
        if (last !== undefined) { last.unread = 0; last.marked = false; }
      }
      request();
    }),
    options.asks.onDirectorChange(request),
    options.feed.subscribe(({ nodeId }) => { onNode(nodeId); }),
    options.feed.onRosterComplete(onNode),
    options.authority.onFenceAcknowledged(onNode),
  ];
  request();

  return {
    close: () => {
      closed = true;
      cancel();
      stopping.abort();
      for (const stop of stops) stop();
    },
  };
}
