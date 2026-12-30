import { randomUUID } from "node:crypto";
import { fleetParentRefFromWire, fleetParentRefKey } from "@cairn/contract";

import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { DirectorInboxEntry, DirectorInboxWaiting } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import type { directorNoticeTarget } from "./operator-ask-delivery.ts";

/** New entries wait this long after the first of them, so a burst costs the director one prompt. */
export const GATHER_MS = 60_000;
/** An entry that was read and is still open is due again after this long. */
export const REMIND_MS = 60 * 60_000;
export const WAKE_INTERVAL_MS = 15 * 60_000;
const RETRY_MS = 60_000;
// An interactive Codex can take a bare command for one of its tools, find none and give up; "shell command" prevents that.
export const WAKE_TEXT = "Automated notice: director inbox entries wait. If they are not shown here, run this shell command: cairn director read";
const NOT_READ = "prompt written, not read";

type Target = NonNullable<ReturnType<typeof directorNoticeTarget>>;

export type DirectorInboxWakeOptions = Readonly<{
  inbox: DirectorInboxWaiting;
  feed: Pick<FeedConsumer, "getRoster" | "locateOccurrence" | "rosterGenerationFor" | "subscribe" | "onRosterComplete">;
  asks: Readonly<{
    readDirectorDesignation: () => DirectorDesignation | null;
    onDirectorChange: (listener: () => void) => () => void;
  }>;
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
type Outcome = Readonly<{ kind: "skipped" }> | Readonly<{ kind: "written"; readsAtWrite: number }> | Readonly<{ kind: "refused"; reason: string }>;
type State = { promptedAt: number; unread: number; marked: boolean; retryAt: number; problem?: string | undefined };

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
  const states = new Map<string, State>();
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

  function stateOf(key: string): State {
    const state = states.get(key) ?? { promptedAt: -Infinity, unread: 0, marked: false, retryAt: -Infinity };
    states.set(key, state);
    return state;
  }

  function waiting(): Readonly<{ key: string; state: State; entries: readonly DirectorInboxEntry[] }> | undefined {
    const named = designated();
    if (named === undefined) return undefined;
    const state = stateOf(named.key);
    const entries = options.inbox.openEntries(named.ref);
    if (entries.length > 0) return { key: named.key, state, entries };
    // A later entry starts over, not on the hourly rhythm of the ones that are gone.
    state.unread = 0;
    state.marked = false;
    return undefined;
  }

  function sendAt(entries: readonly DirectorInboxEntry[], { promptedAt, unread, retryAt }: State): number {
    // A prompt that was never read is repeated once, then only as often as a reminder.
    return Math.max(dueAt(entries), promptedAt + (unread >= 2 ? REMIND_MS : WAKE_INTERVAL_MS), retryAt);
  }

  function setProblem(entries: readonly DirectorInboxEntry[], problem: string | undefined, state: State): void {
    try { options.inbox.setWakeProblem(entries.map(entry => entry.id), problem); }
    catch (error: unknown) { options.diagnostics(new Error("Director wake problem not saved", { cause: error })); }
    if (problem !== undefined && problem !== state.problem) options.diagnostics(new Error(`Director not woken: ${problem}`));
    state.problem = problem;
  }

  function look(): void {
    if (closed || sending) return;
    cancel();
    blockedOn = undefined;
    const found = waiting();
    if (found === undefined) return;
    const at = now();
    const { key, state, entries } = found;
    const notReadAt = state.unread > 0 && !state.marked ? state.promptedAt + WAKE_INTERVAL_MS : Infinity;
    if (at >= notReadAt) {
      state.marked = true;
      setProblem(entries, NOT_READ, state);
    }
    const due = sendAt(entries, state);
    if (at >= due) {
      if (idleDirector() !== undefined) {
        void send(key, state);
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
      catch (error: unknown) {
        options.diagnostics(new Error("Director wake failed", { cause: error }));
        cancel = timer(request, RETRY_MS);
      }
    });
  }

  async function type(key: string): Promise<Outcome> {
    const director = idleDirector();
    if (director?.key !== key) return { kind: "skipped" };
    const { nodeId, sessionId, occurrenceId } = director;
    const limit = new AbortController();
    const expired = new Promise<"expired">(resolve => { limit.signal.addEventListener("abort", () => resolve("expired"), { once: true }); });
    const stopLimit = timer(() => limit.abort(), options.sendLimitMs);
    const stop = () => limit.abort();
    stopping.signal.addEventListener("abort", stop, { once: true });
    const late = (): Outcome => closed ? { kind: "skipped" } : { kind: "refused", reason: "timed out before the prompt was typed" };
    // Kept apart from the answer, whose text for a failed check speaks of a sign-in.
    let unneeded = false;
    const stillWanted = () => {
      if (closed) return false;
      const found = waiting();
      const idle = idleDirector();
      const wanted = found !== undefined && found.key === key && idle?.occurrenceId === occurrenceId && now() >= sendAt(found.entries, found.state);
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
      // A read before the text went out answers nothing.
      let readsAtWrite = reads;
      try {
        const answer = await Promise.race([options.input.handleClientMessage(
          { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch: lease.epoch, prompt: WAKE_TEXT },
          ownerId, () => { delivered = true; }, () => { delivered = true; }, limit.signal, "automation", undefined,
          () => { sent = true; readsAtWrite = reads; }, () => { notTyped = true; },
          { receiptOnly: true, observeWireSend: true, sender: { kind: "automation" }, current: stillWanted, canDispatch: stillWanted,
            ...(director.claude ? { idleEmpty: { claudeSessionId: sessionId } } : {}) },
        ), expired]);
        if (delivered || (answer !== "expired" && answer.type !== "error") || (sent && !notTyped)) return { kind: "written", readsAtWrite };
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

  async function send(key: string, state: State): Promise<void> {
    sending = true;
    const readsBefore = reads;
    let outcome: Outcome;
    try { outcome = await type(key); }
    catch (error: unknown) {
      options.diagnostics(new Error("Director wake failed", { cause: error }));
      outcome = { kind: "refused", reason: "the host failed while sending" };
    }
    sending = false;
    if (closed) return;
    try {
      const found = waiting();
      // The designation can move during a try, and its result belongs to the director it was made for.
      const entries = found?.key === key ? found.entries : [];
      if (outcome.kind === "written") {
        state.promptedAt = now();
        state.unread = reads === outcome.readsAtWrite ? state.unread + 1 : 0;
        state.marked = false;
        state.retryAt = -Infinity;
        setProblem(entries, undefined, state);
      } else if (outcome.kind === "refused") {
        state.retryAt = now() + RETRY_MS;
        if (reads === readsBefore) setProblem(entries, outcome.reason, state);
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
        const key = designated()?.key;
        if (key !== undefined) Object.assign(stateOf(key), { unread: 0, marked: false, problem: undefined });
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
