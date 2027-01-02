import { randomUUID } from "node:crypto";
import { fleetParentRefFromWire, fleetParentRefKey, supportedAgentKindFor, URGENT_PROMPT_KINDS, type AgentMessageResultMessage, type HostInboxBox, type HostInboxEntry, type PromptSender, type UrgentPromptMark } from "@cairn/contract";

import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { DirectorInboxWaiting, HostInboxAddress, HostInboxOwner, hostInboxStorage } from "./director-inbox.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { harnessSuccessors } from "./harness-successors.ts";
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

type Roster = ReturnType<FeedConsumer["getRoster"]>;

type OrchestratorWakeOptions = Readonly<{
  inbox: Pick<ReturnType<typeof hostInboxStorage>, "openEntriesForWake" | "setWakeProblem" | "urgentAttempt">;
  recipients: (roster?: Roster) => readonly (HostInboxOwner & Readonly<{ target: (roster?: Roster) => Target | undefined }>)[];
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
  director: (roster?: Roster) => Target | undefined;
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
  predecessors?: ReturnType<typeof harnessSuccessors>["predecessors"];
}>;

type Recipient = HostInboxOwner & Readonly<{ target: (roster?: Roster) => Target | undefined }> & (
  Readonly<{ kind: "director" }> | (Readonly<{ kind: "orchestrator" }> & Pick<OrchestratorWakeOptions, "inbox" | "requireIdleComposerFor">)
);
type UrgentMessage = Pick<Extract<HostInboxEntry, { kind: "message" }>, "id" | "senderName" | "senderMachine" | "senderRole" | "senderRelation" | "question" | "urgentAttempt">
  & Readonly<{ urgent: UrgentPromptMark; box?: HostInboxBox }>;
const isUrgentKind = (kind: string | undefined): kind is UrgentPromptMark["kind"] =>
  kind !== undefined && (URGENT_PROMPT_KINDS as readonly string[]).includes(kind);
const urgentLabel = (kind: UrgentPromptMark["kind"]): string => kind === "live-fault" ? "live fault" : "operator waiting";
type UrgentPrompt = NonNullable<AgentMessageResultMessage["urgentPrompt"]>;
type Entry = HostInboxAddress & Readonly<{ key: string; due: number; readAt?: string | undefined; urgent?: UrgentMessage | undefined }>;
type Schedule = { due: number; readAt?: string | undefined; retryAt: number };
type Outcome = Readonly<{ kind: "skipped" }> | Readonly<{ kind: "written"; readsAtWrite: number; covered: readonly Entry[]; prompt: "typed" | "unconfirmed" }>
  | Readonly<{ kind: "refused"; reason: string }>;
type State = {
  recipient: Recipient; active: boolean; reads: number; blockedOn?: string | undefined; sending: boolean;
  cancel: () => void; schedules: Map<string, Schedule>;
  promptedAt: number; unread: number; marked: boolean; urgentRetryAt: number; retryAt: number; problem?: string | undefined;
};

const ownerKey = (ref: HostInboxOwner["ref"]) => fleetParentRefKey(fleetParentRefFromWire(ref));

export function directorInboxWake(options: DirectorInboxWakeOptions): Readonly<{ close: () => void; tryUrgent: (ref: HostInboxOwner["ref"], id: string) => Promise<UrgentPrompt> }> {
  const now = options.now ?? Date.now;
  const timer = options.timer ?? ((callback: () => void, delayMs: number) => {
    const handle = setTimeout(callback, delayMs).unref();
    return () => clearTimeout(handle);
  });
  const states = new Map<string, State>();
  const orchestrators = options.orchestrators;
  let storeFault = false;
  let closed = false;
  let pending = false;
  let cancelDiscovery: (() => void) | undefined;
  const stopping = new AbortController();

  function idleTarget(state: State, rosterForPass?: () => Roster) {
    const roster = rosterForPass === undefined ? undefined : rosterForPass();
    const target = state.active ? state.recipient.target(roster) : undefined;
    if (target === undefined) return undefined;
    const { nodeId, occurrenceId } = target;
    if (!options.isConnected(nodeId) || options.feed.rosterGenerationFor(nodeId) === undefined
      || options.authority.controlReadiness(nodeId).acknowledgedFence === undefined) return undefined;
    const list = roster ?? options.feed.getRoster({ completedOnly: true });
    const row = list.find(frame => frame.nodeId === nodeId && frame.message.occurrenceId === occurrenceId)?.message;
    const status = options.feed.locateOccurrence(nodeId, occurrenceId)?.agentStatus;
    if (row === undefined || row.state === "question" || (status !== "idle" && status !== "done")) return undefined;
    return { ...target, agentKind: row.agentKind, terminalId: row.agentId };
  }

  function stateOf(recipient: Recipient): State {
    const key = ownerKey(recipient.ref);
    const existing = states.get(key);
    if (existing !== undefined && existing.recipient.kind !== recipient.kind) existing.cancel();
    const predecessors = [...options.predecessors?.(recipient.ref) ?? [],
      ...recipient.provenAlias === undefined ? [] : options.predecessors?.(recipient.provenAlias) ?? []];
    let state = existing?.recipient.kind === recipient.kind ? existing : undefined;
    if (state === undefined && recipient.kind === "orchestrator" && recipient.provenAlias !== undefined) {
      const aliasKey = ownerKey(recipient.provenAlias);
      const aliased = aliasKey === key ? undefined : states.get(aliasKey);
      if (aliased?.recipient.kind === "orchestrator") {
        states.delete(aliasKey);
        state = aliased;
      }
    }
    if (predecessors.length > 0) state = inheritWakeHistory(recipient, state, predecessors);
    state ??= {
      recipient, active: true, reads: 0, sending: false, cancel: () => {}, schedules: new Map<string, Schedule>(),
      promptedAt: -Infinity, unread: 0, marked: false, urgentRetryAt: -Infinity, retryAt: -Infinity,
    };
    Object.assign(state, { recipient, active: true });
    states.set(key, state);
    return state;
  }

  function inheritWakeHistory(recipient: Recipient, state: State | undefined, predecessors: readonly HostInboxOwner["ref"][]): State | undefined {
    const refs = recipient.provenAlias === undefined ? predecessors : [recipient.provenAlias, ...predecessors];
    for (const ref of refs) {
      const predecessorKey = ownerKey(ref);
      const previous = states.get(predecessorKey);
      if (predecessorKey === ownerKey(recipient.ref) || previous?.recipient.kind !== recipient.kind) continue;
      previous.cancel();
      states.delete(predecessorKey);
      if (state === undefined) state = previous;
      else {
        previous.active = false;
        state.promptedAt = Math.max(state.promptedAt, previous.promptedAt);
        state.unread = Math.max(state.unread, previous.unread);
        for (const [entry, schedule] of previous.schedules) {
          if (schedule.retryAt > (state.schedules.get(entry)?.retryAt ?? -Infinity) || !state.schedules.has(entry)) state.schedules.set(entry, schedule);
        }
      }
    }
    return state;
  }

  function waiting(state: State): readonly Entry[] | undefined {
    if (!state.active) return [];
    const recipient = state.recipient;
    let entries: readonly Entry[];
    try {
      if (recipient.kind === "director") {
        const open = options.inbox.openEntries(recipient.ref);
        const urgentMeta = open.some(entry => entry.urgent !== undefined) ? options.inbox.openDirectorUrgent?.(recipient.ref) : undefined;
        entries = open.map(entry => {
          const { id, postedAt, readAt, body, sender } = entry;
          const meta = urgentMeta?.get(id);
          const urgent: UrgentMessage | undefined = entry.urgent === undefined ? undefined : {
            id, urgent: entry.urgent, urgentAttempt: meta?.urgentAttempt,
            senderName: body.kind === "message" ? body.from.name : sender.value,
            senderMachine: body.kind === "message" ? body.from.machine : sender.node,
            senderRole: meta?.senderRole, senderRelation: meta?.senderRelation, question: meta?.question === true,
          };
          return { store: "director", id, key: id, readAt, urgent,
            due: readAt === undefined ? Date.parse(postedAt) + GATHER_MS : Date.parse(readAt) + REMIND_MS };
        });
      } else entries = recipient.inbox.openEntriesForWake(recipient).map(({ store, entry, key }) => {
        const box = "box" in entry ? entry.box : "orchestrators";
        const readAt = entry.readAt ?? undefined;
        const urgent: UrgentMessage | undefined = store === "orchestrator" && entry.kind === "message" && isUrgentKind(entry.urgent?.kind)
          ? { ...entry, urgent: { kind: entry.urgent.kind, reason: entry.urgent.reason } } : undefined;
        return { store, id: entry.id, key, readAt, urgent,
          due: readAt === undefined ? Date.parse(entry.postedAt) + BOX_GATHER_MS[box] : Date.parse(readAt) + REMIND_MS };
      });
    } catch (error: unknown) {
      if (!storeFault) options.diagnostics(new Error(`Could not read ${recipient.kind} inbox for wake`, { cause: error }));
      storeFault = true;
      return undefined;
    }
    storeFault = false;
    if (recipient.kind === "orchestrator") updateSchedules(entries, state);
    if (entries.length === 0) {
      clearUnread(state);
      if (recipient.kind === "orchestrator") state.retryAt = state.urgentRetryAt = -Infinity;
    }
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
        state.retryAt = -Infinity;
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
    const attempt = entry.readAt === undefined ? entry.urgent?.urgentAttempt : undefined;
    return Math.max(schedule?.due ?? entry.due, schedule?.retryAt ?? -Infinity, attempt ? Date.parse(attempt.at) + WAKE_INTERVAL_MS : -Infinity);
  }

  const needsUrgent = (entry: Entry) => entry.urgent !== undefined && entry.readAt === undefined && entry.urgent.urgentAttempt === undefined;

  function sendAt(entries: readonly Entry[], state: State): number {
    const { promptedAt, unread, retryAt } = state;
    // The director's existing throttle also gathers reminders from successive read pages.
    const floor = unread === 0 && state.recipient.kind === "orchestrator" ? -Infinity : promptedAt + (unread >= 2 ? REMIND_MS : WAKE_INTERVAL_MS);
    return Math.max(Math.min(...entries.filter(entry => !needsUrgent(entry)).map(entry => entryDue(entry, state))), floor, retryAt);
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

  function look(state: State, rosterForPass?: () => Roster): void {
    if (closed || !state.active || state.sending) return;
    state.cancel();
    state.blockedOn = undefined;
    try { evaluate(state, rosterForPass); }
    catch (error: unknown) {
      options.diagnostics(new Error("Inbox wake failed", { cause: error }));
      state.cancel = timer(() => look(state), RETRY_MS);
    }
  }

  function evaluate(state: State, rosterForPass?: () => Roster): void {
    const entries = waiting(state);
    if (entries === undefined) state.cancel = timer(() => look(state), RETRY_MS);
    if (!entries?.length) return;
    const at = now();
    const notReadAt = state.unread > 0 && !state.marked ? state.promptedAt + WAKE_INTERVAL_MS : Infinity;
    if (at >= notReadAt) {
      state.marked = true;
      setProblem(entries.filter(entry => state.recipient.kind === "director"
        || Number.isFinite(state.schedules.get(entry.key)?.retryAt)), NOT_READ, state);
    }
    const urgent = entries.find(needsUrgent)?.urgent;
    const due = Math.min(sendAt(entries, state), urgent === undefined ? Infinity : state.urgentRetryAt);
    if (at >= due) {
      const target = idleTarget(state, rosterForPass);
      if (target !== undefined) {
        void send(state, at >= state.urgentRetryAt ? urgent : undefined, target);
        return;
      }
      state.blockedOn = state.recipient.target(rosterForPass?.())?.nodeId ?? state.recipient.ref.node;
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
      cancelDiscovery?.();
      cancelDiscovery = undefined;
      for (const state of states.values()) state.active = false;
      let passRoster: Roster | undefined;
      const rosterForPass = () => passRoster ??= options.feed.getRoster({ completedOnly: true });
      try {
        const ref = options.asks.readDirectorDesignation()?.ref;
        if (ref !== undefined) stateOf({ kind: "director", ref, target: options.director });
        if (orchestrators !== undefined) for (const owner of orchestrators.recipients(rosterForPass())) {
          if (ref === undefined || ownerKey(ref) !== ownerKey(owner.ref)) stateOf({ ...orchestrators, ...owner, kind: "orchestrator" });
        }
      } catch (error: unknown) {
        options.diagnostics(new Error("Could not find inbox wake recipients", { cause: error }));
        cancelDiscovery = timer(request, RETRY_MS);
      }
      for (const [key, state] of states) {
        if (state.active) { look(state, rosterForPass); continue; }
        state.cancel();
        if (cancelDiscovery === undefined && state.recipient.kind === "orchestrator" && state.schedules.size === 0) states.delete(key);
      }
    });
  }

  async function tryUrgent(ref: HostInboxOwner["ref"], id: string): Promise<UrgentPrompt> {
    if (closed) return "pending";
    const key = ownerKey(ref);
    let passRoster: Roster | undefined;
    const rosterForPass = () => passRoster ??= options.feed.getRoster({ completedOnly: true });
    const directorRef = options.asks.readDirectorDesignation()?.ref;
    const recipient: Recipient | undefined = directorRef !== undefined && ownerKey(directorRef) === key
      ? { kind: "director", ref: directorRef, target: options.director }
      : orchestrators === undefined ? undefined : (() => {
        const owner = orchestrators.recipients(rosterForPass()).find(candidate => ownerKey(candidate.ref) === key
          || (candidate.provenAlias !== undefined && ownerKey(candidate.provenAlias) === key));
        return owner === undefined ? undefined : { ...orchestrators, ...owner, kind: "orchestrator" as const };
      })();
    if (recipient === undefined) return "pending";
    const state = stateOf(recipient);
    if (state.sending || now() < state.urgentRetryAt) return "pending";
    const target = idleTarget(state, rosterForPass);
    if (target === undefined) return "pending";
    const urgent = waiting(state)?.find(entry => entry.id === id && needsUrgent(entry))?.urgent;
    return urgent === undefined ? "pending" : await send(state, urgent, target);
  }

  function promptFor(strict: boolean, urgent?: UrgentMessage) {
    const sender: PromptSender = urgent ? { kind: urgent.senderRole ?? (urgent.box === "lanes" ? "lane" : urgent.box === undefined && urgent.senderName === "cairn-report" ? "automation" : "orchestrator"),
      name: urgent.senderName, machine: urgent.senderMachine, relation: urgent.senderRelation } : { kind: "automation" };
    const readCmd = urgent?.box === undefined ? "cairn director read" : `cairn agent inbox read --box ${urgent.box}`;
    const ackCmd = urgent?.box === undefined ? `cairn director ack ${urgent?.id ?? ""}` : `cairn agent inbox ack ${urgent.id}`;
    const prompt = urgent
      ? `Urgent ${urgentLabel(urgent.urgent.kind)} from ${urgent.senderName} on ${urgent.senderMachine}: ${urgent.urgent.reason}\nRead entry ${urgent.id} with ${readCmd}.\nAcknowledge with ${ackCmd}`
      : strict ? ORCHESTRATOR_WAKE_TEXT : WAKE_TEXT;
    return { prompt, sender, question: urgent?.question, flags: urgent && { senderLine: { answerNeeded: urgent.question } } };
  }

  function dueForWrite(state: State, target: Target, urgent: UrgentMessage | undefined, claimed: boolean): readonly Entry[] {
    const entries = waiting(state);
    const idle = idleTarget(state);
    if (entries === undefined || idle?.occurrenceId !== target.occurrenceId || idle.nodeId !== target.nodeId
      || idle.sessionId !== target.sessionId) return [];
    if (urgent !== undefined) {
      return now() < state.urgentRetryAt ? [] : entries.filter(entry => entry.id === urgent.id && entry.readAt === undefined && (claimed || needsUrgent(entry)));
    }
    return now() < sendAt(entries, state) ? []
      : entries.filter(entry => !needsUrgent(entry) && entryDue(entry, state) <= now());
  }

  function claimWake(sessionKey: { nodeId: string; sessionId: string }, ownerId: string, requestId: string) {
    const { nodeId, sessionId } = sessionKey;
    const holder = options.authority.holderOf(nodeId, sessionId);
    const operatorView = holder !== undefined && options.holdsOperatorView(holder.ownerId);
    // One operator, one lease: a web view must not hold back the operator's own agents.
    return holder !== undefined && !operatorView ? undefined
      : options.leases.claim(sessionKey, ownerId, requestId, { takeover: operatorView });
  }

  const attemptMarker = (recipient: Recipient, urgent: UrgentMessage | undefined, requestId: string) =>
    (action: "attempt" | "typed" | "pending") => {
      const saved = urgent && (recipient.kind === "orchestrator"
        ? recipient.inbox.urgentAttempt(urgent.id, action, requestId)
        : options.inbox.urgentAttempt?.(urgent.id, action, requestId));
      return saved && saved.kind === "updated" && saved.changed;
    };

  async function type(state: State, urgent: UrgentMessage | undefined, initialTarget?: ReturnType<typeof idleTarget>): Promise<Outcome> {
    const target = initialTarget ?? idleTarget(state);
    if (target === undefined) return { kind: "skipped" };
    const { nodeId, sessionId, occurrenceId } = target;
    const { recipient } = state;
    const strict = recipient.kind === "orchestrator";
    const refusal = (currentTarget = idleTarget(state)) => recipient.kind !== "orchestrator" ? undefined
      : !recipient.requireIdleComposerFor(nodeId) ? "Connector cannot check the idle composer"
      : supportedAgentKindFor(currentTarget?.agentKind) === undefined ? "Agent does not support the idle composer check"
      : undefined;
    const unsupported = refusal(target);
    if (unsupported !== undefined) return { kind: "refused", reason: unsupported };
    const limit = new AbortController();
    const expired = new Promise<"expired">(resolve => { limit.signal.addEventListener("abort", () => resolve("expired"), { once: true }); });
    const stopLimit = timer(() => limit.abort(), options.sendLimitMs);
    const stop = () => limit.abort();
    stopping.signal.addEventListener("abort", stop, { once: true });
    const late = (): Outcome => closed ? { kind: "skipped" } : { kind: "refused", reason: "timed out before the prompt was typed" };
    let unneeded = false;
    let claimed = false;
    let covered: readonly Entry[] = [];
    const stillWanted = () => {
      if (closed || limit.signal.aborted) return false;
      const due = dueForWrite(state, target, urgent, claimed);
      if (due.length === 0) unneeded = true;
      else covered = due;
      return due.length > 0;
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
      const lease = claimWake(sessionKey, ownerId, requestId);
      if (lease?.type !== "lease.granted") return { kind: "refused", reason: "another sender is typing to this agent" };
      let sent = false;
      let notTyped = false;
      let delivered = false;
      const mark = attemptMarker(recipient, urgent, requestId);
      const confirm = () => { delivered = true; if (claimed) mark("typed"); };
      const refuse = () => { notTyped = true; if (claimed && mark("pending")) request(); };
      const clearIfUnsent = () => { if (!delivered && !sent) refuse(); };
      // A read before the text went out answers nothing.
      let readsAtWrite = state.reads;
      try {
        if (urgent !== undefined && !mark("attempt")) return { kind: "refused", reason: "Could not save urgent prompt attempt" };
        claimed = urgent !== undefined;
        const { prompt, sender, flags, question } = promptFor(strict, urgent);
        const answer = await Promise.race([options.input.handleClientMessage(
          { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch: lease.epoch, prompt,
            expectsReply: question },
          ownerId, confirm, confirm, limit.signal, "automation", undefined,
          () => { sent = true; readsAtWrite = state.reads; }, refuse,
          { receiptOnly: true, observeWireSend: true, sender,
            ...flags, current: stillWanted, canDispatch: stillWanted,
            ...(strict ? { requireIdleComposer: true, expectedTerminalId: target.terminalId } : target.agentKind === "claude" ? { idleEmpty: { claudeSessionId: sessionId } } : {}) },
        ), expired]);
        if (delivered || (answer !== "expired" && answer.type !== "error")) {
          confirm();
          return { kind: "written", readsAtWrite, covered, prompt: "typed" };
        }
        if (sent && !notTyped) return { kind: "written", readsAtWrite, covered, prompt: "unconfirmed" };
        if (unneeded) return { kind: "skipped" };
        return answer === "expired" || answer.type !== "error" || closed ? late() : { kind: "refused", reason: answer.message };
      } finally {
        options.leases.release(sessionKey, ownerId, lease.epoch, requestId);
        clearIfUnsent();
      }
    } finally {
      stopLimit();
      stopping.signal.removeEventListener("abort", stop);
    }
  }

  function noteWritten(state: State, outcome: Extract<Outcome, { kind: "written" }>): void {
    state.promptedAt = now();
    state.unread = state.reads === outcome.readsAtWrite ? state.unread + 1 : 0;
    state.marked = false;
    state.retryAt = -Infinity;
    for (const entry of outcome.covered) {
      const schedule = state.schedules.get(entry.key);
      if (schedule !== undefined) schedule.retryAt = state.promptedAt + (state.unread >= 2 ? REMIND_MS : WAKE_INTERVAL_MS);
    }
  }

  async function send(state: State, urgent: UrgentMessage | undefined, initialTarget?: ReturnType<typeof idleTarget>): Promise<UrgentPrompt> {
    state.sending = true;
    const readsBefore = state.reads;
    let outcome: Outcome;
    try { outcome = await type(state, urgent, initialTarget); }
    catch (error: unknown) {
      options.diagnostics(new Error("Inbox wake failed", { cause: error }));
      outcome = { kind: "refused", reason: "the host failed while sending" };
    }
    state.sending = false;
    const prompt = outcome.kind === "written" ? outcome.prompt : "pending";
    if (closed) return prompt;
    if (outcome.kind === "written" && urgent === undefined) noteWritten(state, outcome);
    else if (outcome.kind === "refused") state[urgent === undefined ? "retryAt" : "urgentRetryAt"] = now() + RETRY_MS;
    if (!state.active) return prompt;
    const entries = waiting(state);
    const affected = urgent === undefined ? entries : entries?.filter(entry => entry.id === urgent.id);
    if (affected !== undefined && outcome.kind === "written") setProblem(affected, undefined, state);
    else if (affected !== undefined && outcome.kind === "refused" && state.reads === readsBefore) setProblem(affected, outcome.reason, state);
    look(state);
    return prompt;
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
    options.feed.onRosterComplete(nodeId => {
      onNode(nodeId);
      if (orchestrators !== undefined) request();
    }),
    options.authority.onFenceAcknowledged(onNode),
    ...(orchestrators === undefined ? [] : [orchestrators.onChange(request)]),
  ];
  request();

  return {
    tryUrgent,
    close: () => {
      closed = true;
      cancelDiscovery?.();
      for (const state of states.values()) state.cancel();
      stopping.abort();
      for (const stop of stops) stop();
    },
  };
}
