import { randomUUID } from "node:crypto";
import { fleetParentRefFromWire, fleetParentRefKey, supportedAgentKindFor, type HostInboxBox } from "@cairn/contract";

import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { DirectorInboxWaiting, HostInboxAddress, HostInboxOwner, hostInboxStorage } from "./director-inbox.ts";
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
const BOX_GATHER_MS = { lanes: 15_000, orchestrators: WAKE_INTERVAL_MS } satisfies Record<HostInboxBox, number>;
const ORCHESTRATOR_WAKE_TEXT = "Inbox waiting. Run the shell command cairn agent inbox read.";
const RETRY_MS = 60_000;
// An interactive Codex can take a bare command for one of its tools, find none and give up; "shell command" prevents that.
export const WAKE_TEXT = "Automated notice: director inbox entries wait. If they are not shown here, run this shell command: cairn director read";
const NOT_READ = "prompt written, not read";

type Target = NonNullable<ReturnType<typeof directorNoticeTarget>>;

type OrchestratorWakeOptions = Readonly<{
  inbox: Pick<ReturnType<typeof hostInboxStorage>, "openEntriesForWake" | "setWakeProblem">;
  recipients: () => readonly (HostInboxOwner & Readonly<{ target: () => Target | undefined }>)[];
  onChange: (listener: () => void) => () => void;
  requireIdleComposerFor: (nodeId: string) => boolean;
}>;

export type DirectorInboxWakeOptions = Readonly<{
  inbox: DirectorInboxWaiting;
  orchestrators?: OrchestratorWakeOptions;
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

type Recipient = HostInboxOwner & Readonly<{ target: () => Target | undefined }> & (
  Readonly<{ kind: "director" }> | (Readonly<{ kind: "orchestrator" }> & Pick<OrchestratorWakeOptions, "inbox" | "requireIdleComposerFor">)
);
type Entry = HostInboxAddress & Readonly<{ key: string; due: number; readAt?: string | undefined }>;
type Schedule = { due: number; readAt?: string | undefined; retryAt: number };
type Outcome = Readonly<{ kind: "skipped" }> | Readonly<{ kind: "written"; readsAtWrite: number; covered: readonly Entry[] }>
  | Readonly<{ kind: "refused"; reason: string }>;
type State = {
  recipient: Recipient; active: boolean; reads: number; blockedOn?: string | undefined; sending: boolean;
  cancel: () => void; storeFault: boolean; schedules: Map<string, Schedule>;
  promptedAt: number; unread: number; marked: boolean; retryAt: number; problem?: string | undefined;
};

const ownerKey = (ref: HostInboxOwner["ref"]) => fleetParentRefKey(fleetParentRefFromWire(ref));

/** Evaluates each recipient independently. Orchestrators opt in through the host's routing layer. */
export function directorInboxWake(options: DirectorInboxWakeOptions): Readonly<{ close: () => void }> {
  const now = options.now ?? Date.now;
  const timer = options.timer ?? ((callback: () => void, delayMs: number) => {
    const handle = setTimeout(callback, delayMs).unref();
    return () => clearTimeout(handle);
  });
  // Memory only: a host restart can bring one prompt early.
  const states = new Map<string, State>();
  const orchestrators = options.orchestrators;
  let closed = false;
  let pending = false;
  let cancelDiscovery = () => {};
  const stopping = new AbortController();

  function idleTarget(state: State) {
    const target = state.active ? state.recipient.target() : undefined;
    if (target === undefined) return undefined;
    const { nodeId, occurrenceId } = target;
    if (!options.isConnected(nodeId) || options.feed.rosterGenerationFor(nodeId) === undefined
      || options.authority.controlReadiness(nodeId).acknowledgedFence === undefined) return undefined;
    const row = options.feed.getRoster({ completedOnly: true })
      .find(frame => frame.nodeId === nodeId && frame.message.occurrenceId === occurrenceId)?.message;
    const status = options.feed.locateOccurrence(nodeId, occurrenceId)?.agentStatus;
    if (row === undefined || row.state === "question" || (status !== "idle" && status !== "done")) return undefined;
    return { ...target, agentKind: row.agentKind, terminalId: row.agentId };
  }

  function stateOf(recipient: Recipient): State {
    const key = ownerKey(recipient.ref);
    const existing = states.get(key);
    if (existing !== undefined && existing.recipient.kind !== recipient.kind) existing.cancel();
    const state = (existing?.recipient.kind === recipient.kind ? existing : undefined) ?? {
      recipient, active: true, reads: 0, sending: false, cancel: () => undefined, storeFault: false,
      schedules: new Map<string, Schedule>(), promptedAt: -Infinity, unread: 0, marked: false, retryAt: -Infinity,
    };
    Object.assign(state, { recipient, active: true });
    states.set(key, state);
    return state;
  }

  function waiting(state: State): readonly Entry[] | undefined {
    if (!state.active) return [];
    const recipient = state.recipient;
    let entries: readonly Entry[];
    try {
      if (recipient.kind === "director") {
        entries = options.inbox.openEntries(recipient.ref).map(({ id, postedAt, readAt }) => ({
          store: "director", id, key: id, due: readAt === undefined ? Date.parse(postedAt) + GATHER_MS : Date.parse(readAt) + REMIND_MS,
        }));
      } else {
        entries = recipient.inbox.openEntriesForWake(recipient).map(({ store, entry }) => {
          const box = "box" in entry ? entry.box : "orchestrators";
          const key = "kind" in entry && entry.kind === "notice"
            ? JSON.stringify([ownerKey(entry.subjectLaneRef), entry.noticeKind, entry.postedAt]) : `${store}:${entry.id}`;
          const readAt = entry.readAt ?? undefined;
          return { store, id: entry.id, key, readAt,
            due: readAt === undefined ? Date.parse(entry.postedAt) + BOX_GATHER_MS[box] : Date.parse(readAt) + REMIND_MS };
        });
      }
    } catch (error: unknown) {
      if (!state.storeFault) options.diagnostics(new Error(`Could not read ${recipient.kind} inbox for wake`, { cause: error }));
      state.storeFault = true;
      return undefined;
    }
    state.storeFault = false;
    if (recipient.kind === "orchestrator") updateSchedules(entries, state);
    if (entries.length === 0) clearUnread(state);
    return entries;
  }

  function updateSchedules(entries: readonly Entry[], state: State): void {
    const schedules = new Map<string, Schedule>();
    for (const entry of entries) {
      const previous = state.schedules.get(entry.key);
      // An open notice retains its wait when SQLite replaces its row with a new unread version.
      const read = entry.readAt !== undefined && entry.readAt !== previous?.readAt;
      if (read && previous !== undefined) {
        state.reads += 1;
        if (Number.isFinite(previous.retryAt)) clearUnread(state);
      }
      schedules.set(entry.key, previous !== undefined && !read ? previous
        : { due: entry.due, readAt: entry.readAt, retryAt: -Infinity });
    }
    state.schedules = schedules;
    if (state.unread > 0 && ![...schedules.values()].some(schedule => Number.isFinite(schedule.retryAt))) clearUnread(state);
  }

  function clearUnread(state: State): void {
    Object.assign(state, { unread: 0, marked: false, problem: undefined });
  }

  function entryDue(entry: Entry, state: State): number {
    const schedule = state.schedules.get(entry.key);
    return schedule === undefined ? entry.due : Math.max(schedule.due, schedule.retryAt);
  }

  function sendAt(entries: readonly Entry[], state: State): number {
    const { promptedAt, unread, retryAt } = state;
    // The director's existing throttle also gathers reminders from successive read pages.
    const floor = unread === 0 && state.recipient.kind === "orchestrator" ? -Infinity : promptedAt + (unread >= 2 ? REMIND_MS : WAKE_INTERVAL_MS);
    return Math.max(Math.min(...entries.map(entry => entryDue(entry, state))), floor, retryAt);
  }

  function setProblem(entries: readonly Entry[], problem: string | undefined, state: State): void {
    const { recipient } = state;
    try {
      if (recipient.kind === "director") options.inbox.setWakeProblem(entries.map(entry => entry.id), problem);
      else if (entries.length > 0) {
        const saved = recipient.inbox.setWakeProblem(recipient, entries, problem ?? null);
        if (saved.kind === "error") throw new Error(saved.detail);
      }
    } catch (error: unknown) { options.diagnostics(new Error("Inbox wake problem not saved", { cause: error })); }
    if (problem !== undefined && problem !== state.problem) options.diagnostics(new Error(`Inbox recipient not woken: ${problem}`));
    state.problem = problem;
  }

  function look(state: State): void {
    if (closed || !state.active || state.sending) return;
    state.cancel();
    state.blockedOn = undefined;
    try { evaluate(state); }
    catch (error: unknown) {
      options.diagnostics(new Error("Inbox wake failed", { cause: error }));
      state.cancel = timer(() => look(state), RETRY_MS);
    }
  }

  function evaluate(state: State): void {
    const entries = waiting(state);
    if (entries === undefined) {
      state.cancel = timer(() => look(state), RETRY_MS);
      return;
    }
    if (entries.length === 0) return;
    const at = now();
    const notReadAt = state.unread > 0 && !state.marked ? state.promptedAt + WAKE_INTERVAL_MS : Infinity;
    if (at >= notReadAt) {
      state.marked = true;
      setProblem(entries.filter(entry => state.recipient.kind === "director"
        || Number.isFinite(state.schedules.get(entry.key)?.retryAt)), NOT_READ, state);
    }
    const due = sendAt(entries, state);
    if (at >= due) {
      if (idleTarget(state) !== undefined) {
        void send(state);
        return;
      }
      state.blockedOn = state.recipient.target()?.nodeId ?? state.recipient.ref.node;
    }
    const next = Math.min(...[due, notReadAt].filter(time => time > at));
    if (Number.isFinite(next)) state.cancel = timer(() => look(state), next - at);
  }

  function request(): void {
    if (pending || closed) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (closed) return;
      cancelDiscovery();
      let ref: HostInboxOwner["ref"] | undefined;
      let owners: ReturnType<OrchestratorWakeOptions["recipients"]> | undefined;
      try {
        ref = options.asks.readDirectorDesignation()?.ref;
        owners = orchestrators?.recipients();
      } catch (error: unknown) {
        options.diagnostics(new Error("Could not find inbox wake recipients", { cause: error }));
        cancelDiscovery = timer(request, RETRY_MS);
        return;
      }
      for (const state of states.values()) state.active = false;
      if (ref !== undefined) stateOf({ kind: "director", ref, target: options.director });
      if (orchestrators !== undefined) for (const owner of owners ?? []) {
        if (ref === undefined || ownerKey(ref) !== ownerKey(owner.ref)) stateOf({
          ...owner, kind: "orchestrator", inbox: orchestrators.inbox, requireIdleComposerFor: orchestrators.requireIdleComposerFor,
        });
      }
      for (const [key, state] of states) {
        if (state.active) look(state);
        else {
          state.cancel();
          if (state.recipient.kind === "orchestrator") states.delete(key);
        }
      }
    });
  }

  async function type(state: State): Promise<Outcome> {
    const target = idleTarget(state);
    if (target === undefined) return { kind: "skipped" };
    const { nodeId, sessionId, occurrenceId } = target;
    const { recipient } = state;
    const strict = recipient.kind === "orchestrator";
    const refusal = () => recipient.kind !== "orchestrator" ? undefined
      : !recipient.requireIdleComposerFor(nodeId) ? "Connector cannot check the idle composer"
      : supportedAgentKindFor(idleTarget(state)?.agentKind) === undefined ? "Agent does not support the idle composer check"
      : undefined;
    const unsupported = refusal();
    if (unsupported !== undefined) return { kind: "refused", reason: unsupported };
    const limit = new AbortController();
    const expired = new Promise<"expired">(resolve => { limit.signal.addEventListener("abort", () => resolve("expired"), { once: true }); });
    const stopLimit = timer(() => limit.abort(), options.sendLimitMs);
    const stop = () => limit.abort();
    stopping.signal.addEventListener("abort", stop, { once: true });
    const late = (): Outcome => closed ? { kind: "skipped" } : { kind: "refused", reason: "timed out before the prompt was typed" };
    // Kept apart from the answer, whose text for a failed check speaks of a sign-in.
    let unneeded = false;
    let covered: readonly Entry[] = [];
    const stillWanted = () => {
      if (closed) return false;
      const entries = waiting(state);
      const idle = idleTarget(state);
      const wanted = entries !== undefined && idle?.occurrenceId === occurrenceId && idle.nodeId === nodeId
        && now() >= sendAt(entries, state);
      if (wanted) covered = entries.filter(entry => entryDue(entry, state) <= now());
      if (!wanted) unneeded = true;
      return wanted && !limit.signal.aborted;
    };
    try {
      const occupied = await Promise.race([options.input.occupiedLine({ nodeId, sessionId, occurrenceId }, strict ? { atRest: true, strict: true } : undefined), expired]);
      if (limit.signal.aborted) return late();
      if (occupied !== undefined) return { kind: "refused", reason: occupied };
      if (!stillWanted()) return { kind: "skipped" };
      const changed = refusal();
      if (changed !== undefined) return { kind: "refused", reason: changed };
      const requestId = randomUUID();
      const ownerId = `${state.recipient.kind}.wake.${requestId}`;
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
      let readsAtWrite = state.reads;
      try {
        const answer = await Promise.race([options.input.handleClientMessage(
          { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch: lease.epoch, prompt: strict ? ORCHESTRATOR_WAKE_TEXT : WAKE_TEXT },
          ownerId, () => { delivered = true; }, () => { delivered = true; }, limit.signal, "automation", undefined,
          () => { sent = true; readsAtWrite = state.reads; }, () => { notTyped = true; },
          { receiptOnly: true, observeWireSend: true, sender: { kind: "automation" }, current: stillWanted, canDispatch: stillWanted,
            ...(strict ? { requireIdleComposer: true, expectedTerminalId: target.terminalId } : target.agentKind === "claude" ? { idleEmpty: { claudeSessionId: sessionId } } : {}) },
        ), expired]);
        if (delivered || (answer !== "expired" && answer.type !== "error") || (sent && !notTyped)) return { kind: "written", readsAtWrite, covered };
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

  async function send(state: State): Promise<void> {
    state.sending = true;
    const readsBefore = state.reads;
    let outcome: Outcome;
    try { outcome = await type(state); }
    catch (error: unknown) {
      options.diagnostics(new Error("Inbox wake failed", { cause: error }));
      outcome = { kind: "refused", reason: "the host failed while sending" };
    }
    state.sending = false;
    if (closed) return;
    if (outcome.kind === "written") {
      state.promptedAt = now();
      state.unread = state.reads === outcome.readsAtWrite ? state.unread + 1 : 0;
      state.marked = false;
      state.retryAt = -Infinity;
      for (const entry of outcome.covered) {
        const schedule = state.schedules.get(entry.key);
        if (schedule !== undefined) schedule.retryAt = state.promptedAt + (state.unread >= 2 ? REMIND_MS : WAKE_INTERVAL_MS);
      }
    } else if (outcome.kind === "refused") {
      state.retryAt = now() + RETRY_MS;
    }
    if (!state.active) return;
    const entries = waiting(state);
    if (entries !== undefined && outcome.kind === "written") setProblem(entries, undefined, state);
    else if (entries !== undefined && outcome.kind === "refused" && state.reads === readsBefore) setProblem(entries, outcome.reason, state);
    look(state);
  }

  const onNode = (nodeId: string) => {
    for (const state of states.values()) {
      if (nodeId === state.blockedOn) queueMicrotask(() => {
        if (nodeId === state.blockedOn) look(state);
      });
    }
  };
  const stops = [
    options.inbox.onChange(change => {
      if (change === "read") {
        const ref = options.asks.readDirectorDesignation()?.ref;
        const state = ref === undefined ? undefined : states.get(ownerKey(ref));
        if (state !== undefined) {
          state.reads += 1;
          clearUnread(state);
        }
      }
      request();
    }),
    options.asks.onDirectorChange(request),
    options.feed.subscribe(({ nodeId }) => { onNode(nodeId); }),
    options.feed.onRosterComplete(onNode),
    options.authority.onFenceAcknowledged(onNode),
    ...(orchestrators === undefined ? [] : [orchestrators.onChange(request)]),
  ];
  request();

  return {
    close: () => {
      closed = true;
      cancelDiscovery();
      for (const state of states.values()) state.cancel();
      stopping.abort();
      for (const stop of stops) stop();
    },
  };
}
