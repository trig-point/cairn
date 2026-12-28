import { randomUUID } from "node:crypto";
import type { PromptSender } from "@cairn/contract";
import { readCompletionReport } from "@cairn/contract/fleet";

import { NOTHING_TYPED } from "./agent-command.ts";
import { AgentMessageStore, type AgentMessageState, type NewAgentMessage, type SavedAgentMessage } from "./agent-message-store.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { OCCUPIED_LINE_RETRY_MS, type SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import type { QueuedReport, ReportAttemptListener, ReportOutcome } from "./router/report-prompts.ts";

export const MESSAGE_LIFE_MS = 24 * 60 * 60_000;
export const MESSAGE_ABSENT_MS = 10 * 60_000;
/** A message older than this says when it was sent. */
export const MESSAGE_DATED_MS = 10 * 60_000;
/** Longer than anybody repeats an ID. */
export const MESSAGE_KEPT_MS = 30 * 24 * 60 * 60_000;
const NOT_CONFIRMED = "it may or may not have been typed";
const NOT_PROVEN = "this delivery way is not proven";

/** Where a message goes, or came from, as its row keeps it. */
export type MessageAgent = Readonly<{
  node: string;
  agentKind: string;
  sessionId: string;
  cairnAgentId?: string;
  name?: string;
  role?: PromptSender["kind"];
  /** Set on a sender that directs or reports to the target, as the host proved it. */
  relation?: PromptSender["relation"];
  /** Set for --parent: the message follows the agent into a new conversation. */
  byParent?: boolean;
}>;

export type AgentMessageOutcome = Readonly<{ state: Exclude<AgentMessageState, "held"> | "pending" | "refused" | "differs"; reason?: string }>;

type Options = Readonly<{
  store: AgentMessageStore;
  feed: Pick<FeedConsumer, "getRoster" | "rosterTargets" | "absenceProvenFor" | "onRosterComplete" | "subscribe">;
  leases: Pick<LeaseRegistry, "claim" | "release" | "onLeaseEvent">;
  holderOf: MachineAuthorityRegistry["holderOf"];
  holdsOperatorView: (ownerId: string) => boolean;
  input: Pick<SessionInputHandler, "handleClientMessage" | "occupiedLine">;
  diagnostics: (error: unknown) => void;
  now?: () => number;
  timer?: (callback: () => void, delayMs: number) => () => void;
}>;

type Found = Readonly<{ nodeId: string; sessionId: string; occurrenceId: string; terminalId: string; working: boolean; agentKind: string }>;
/** `wait` says nothing; `absent` is a proven absence; `gone` ends the message. */
type Lookup = Found | "wait" | "absent" | Readonly<{ gone: string }>;

const agentOf = (record: Readonly<Record<string, unknown>>): MessageAgent => record as unknown as MessageAgent;

/** A file this program can't read leaves messages off; the host still starts. */
export function openAgentMessages(path: string, options: Omit<Options, "store">): Readonly<{ delivery: AgentMessageDelivery; close(): void }> | undefined {
  try {
    const store = new AgentMessageStore(path);
    const delivery = new AgentMessageDelivery({ ...options, store });
    delivery.start();
    return { delivery, close: () => { delivery.close(); store.close(); } };
  } catch (error: unknown) {
    options.diagnostics(error);
    return undefined;
  }
}

export class AgentMessageDelivery {
  readonly #options: Options;
  readonly #now: () => number;
  readonly #listeners = new Set<ReportAttemptListener>();
  readonly #absentSince = new Map<string, number>();
  /** Messages whose machine has no queued delivery for their agent: typed only while it rests. */
  readonly #idleOnly = new Set<string>();
  readonly #announced = new Set<string>();
  /** The try running for each target, so one slow agent holds up only its own messages. */
  readonly #tries = new Map<string, Promise<void>>();
  readonly #unsubscribe: readonly (() => void)[];
  readonly #closing = new AbortController();
  #cancelTick: () => void = () => undefined;
  #cancelPurge: () => void = () => undefined;

  public constructor(options: Options) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#unsubscribe = [options.leases.onLeaseEvent(() => { this.wake(); }), options.feed.onRosterComplete(() => { this.wake(); }),
      options.feed.subscribe(() => { this.wake(); })];
  }

  /** Once at the host's start: what was cut off is never typed again. */
  public start(): void {
    this.#endUntold();
    this.#purge();
    this.wake();
  }

  /** Whether a message this lane sent is still to be typed, so its parent has yet to hear from it. */
  public waitingFrom(nodeId: string, sessionId: string): boolean {
    return this.#options.store.open().some(message => {
      const sender = agentOf(message.sender);
      return !message.notice && sender.node === nodeId && sender.sessionId === sessionId;
    });
  }

  public onReportAttempts(listener: ReportAttemptListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Saves a message and tries it now; `pending` means the host has it and delivers it. */
  public async submit(message: NewAgentMessage): Promise<AgentMessageOutcome> {
    const { store } = this.#options;
    const accepted = store.accept(message);
    if (accepted.kind === "differs") return { state: "differs" };
    if (accepted.kind === "full") return { state: "refused", reason: accepted.reason };
    if (accepted.kind === "saved") {
      return { state: accepted.state === "held" ? "pending" : accepted.state, ...(accepted.reason === undefined ? {} : { reason: accepted.reason }) };
    }
    // Behind a try that is already running, this one only waits its turn.
    const busy = this.#tries.has(message.targetKey);
    this.#pass();
    if (!busy) await this.#tries.get(message.targetKey);
    const answer = store.answered(message);
    // A try that has not ended yet is one the sender hears of later.
    const running = this.#tries.has(message.targetKey) && answer?.kind === "saved" && answer.state === "unconfirmed";
    if (answer?.kind !== "saved") return { state: "unconfirmed", reason: NOT_CONFIRMED };
    if (answer.state === "held" || running) {
      store.toldPending(message.id);
      return { state: "pending" };
    }
    store.told(message.id);
    return { state: answer.state, ...(answer.reason === undefined ? {} : { reason: answer.reason }) };
  }

  public wake(): void {
    if (this.#closing.signal.aborted) return;
    // Lease listeners cannot change the registry while it emits.
    queueMicrotask(() => { this.#pass(); });
  }

  /** Stops without waiting: a try that is running stays "unconfirmed" for the next start. */
  public close(): void {
    if (this.#closing.signal.aborted) return;
    this.#closing.abort();
    for (const stop of this.#unsubscribe) stop();
    this.#cancelTick();
    this.#cancelPurge();
    this.#listeners.clear();
  }

  #timer(callback: () => void, delayMs: number): () => void {
    if (this.#options.timer !== undefined) return this.#options.timer(callback, delayMs);
    const timer = setTimeout(callback, delayMs).unref();
    return () => { clearTimeout(timer); };
  }

  #purge(): void {
    if (this.#closing.signal.aborted) return;
    this.#options.store.purge(this.#now() - MESSAGE_KEPT_MS);
    this.#cancelPurge = this.#timer(() => { this.#purge(); }, 24 * 60 * 60_000);
  }

  #endUntold(): void {
    for (const message of this.#options.store.untold()) {
      this.#options.store.move(message.id, "unproven", { reason: NOT_CONFIRMED, ...this.#notice(message, "not confirmed", NOT_CONFIRMED, true) });
      this.#options.store.told(message.id);
    }
  }

  #pass(): void {
    if (this.#closing.signal.aborted) return;
    try {
      // Only the oldest message of a target may be typed, so two keep their order.
      const busy = new Set<string>(this.#tries.keys());
      const open = this.#options.store.open();
      for (const message of open) {
        if (message.state !== "held") {
          busy.add(message.targetKey);
          continue;
        }
        const found = this.#find(message);
        if (this.#expire(message, found) || busy.has(message.targetKey)) continue;
        busy.add(message.targetKey);
        if (typeof found === "object" && !("gone" in found)) this.#start(message, found);
      }
      this.#cancelTick();
      if (open.length > 0) this.#cancelTick = this.#timer(() => { this.#pass(); }, OCCUPIED_LINE_RETRY_MS);
    } catch (error: unknown) {
      this.#options.diagnostics(error);
    }
  }

  #start(message: SavedAgentMessage, found: Found): void {
    let moved = false;
    const run = this.#try(message, found).then((ended) => { moved = ended; }).catch(this.#options.diagnostics).finally(() => {
      this.#tries.delete(message.targetKey);
      // The next message of this target can go now. A try that only looked waits for the tick.
      if (moved) this.wake();
    });
    this.#tries.set(message.targetKey, run);
  }

  #find(message: SavedAgentMessage): Lookup {
    const target = agentOf(message.target);
    const { feed } = this.#options;
    const roster = feed.getRoster({ completedOnly: true });
    const matches = roster.filter(({ nodeId, message: agent }) => target.cairnAgentId === undefined
      ? nodeId === target.node && agent.agentKind === target.agentKind && agent.sessionId === target.sessionId
      : agent.cairnAgentId === target.cairnAgentId && agent.cairnAgentIdStatus === "bound");
    const [match, another] = matches;
    if (match === undefined) return feed.absenceProvenFor(target.node) ? "absent" : "wait";
    const { nodeId, message: agent } = match;
    if (another !== undefined || agent.sessionId === null) return "wait";
    if (agent.sessionId !== target.sessionId && target.byParent !== true) return { gone: "its conversation was cleared" };
    const terminalId = feed.rosterTargets(nodeId)?.find(listed => listed.occurrenceId === agent.occurrenceId)?.terminalId;
    return terminalId === undefined ? "wait" : { nodeId, sessionId: agent.sessionId, occurrenceId: agent.occurrenceId, terminalId,
      working: agent.state === "running", agentKind: agent.agentKind ?? target.agentKind };
  }

  /** Whether the message was given up here. */
  #expire(message: SavedAgentMessage, found: Lookup): boolean {
    const now = this.#now();
    let reason: string | undefined = typeof found === "object" && "gone" in found ? found.gone : undefined;
    if (found === "absent") {
      const since = this.#absentSince.get(message.id) ?? now;
      this.#absentSince.set(message.id, since);
      if (now - since >= MESSAGE_ABSENT_MS) reason = "the agent is gone";
    } else {
      this.#absentSince.delete(message.id);
    }
    if (reason === undefined && now - message.createdAt >= MESSAGE_LIFE_MS) reason = "it was not delivered within 24 hours";
    if (reason === undefined) return false;
    if (this.#options.store.move(message.id, "abandon", { reason, ...this.#notice(message, "not delivered", reason, message.toldPending) })) {
      this.#settle(message, "not-written");
    }
    return true;
  }

  /** The one line a sender gets about a message it can't hear of any other way. A notice has none of its own. */
  #notice(message: SavedAgentMessage, what: string, reason: string, owed: boolean): Readonly<{ notice?: NewAgentMessage }> {
    if (!owed || message.notice) return {};
    const sender = agentOf(message.sender);
    return { notice: {
      id: `${message.id}:notice`, senderKey: "host", written: "notice", question: false, targetKey: `${sender.node}:${sender.sessionId}`,
      text: `Message ${message.id.slice(0, 8)} to ${agentOf(message.target).name ?? "an agent"} was ${what}: ${reason}.`,
      sender: { node: sender.node, role: "automation" }, target: { ...sender, byParent: false },
    } };
  }

  /** True when the message ended, so the next one of its target can go. */
  async #try(message: SavedAgentMessage, found: Found): Promise<boolean> {
    const { store, input, leases } = this.#options;
    const { nodeId, sessionId, occurrenceId } = found;
    const idleOnly = this.#idleOnly.has(message.id) || !["claude", "codex", "gemini"].includes(found.agentKind);
    if (idleOnly && found.working) return false;
    const holder = this.#options.holderOf(nodeId, sessionId);
    const operatorView = holder !== undefined && this.#options.holdsOperatorView(holder.ownerId);
    if (holder !== undefined && !operatorView) return false;
    // Reading takes no lease, so waiting never takes the agent from anybody.
    if (await input.occupiedLine({ nodeId, sessionId, occurrenceId }, { whileWorking: true }) !== undefined) return false;
    const requestId = randomUUID();
    const ownerId = `agent.message.${requestId}`;
    const key = { nodeId, sessionId };
    const lease = leases.claim(key, ownerId, requestId, { takeover: operatorView });
    if (lease.type !== "lease.granted") return false;
    // The delivery way that checks the line also covers a resting agent.
    const way = idleOnly
      ? found.agentKind === "claude" ? { idleEmpty: { claudeSessionId: sessionId }, submissionProof: true as const } : {}
      : undefined;
    try {
      if (this.#closing.signal.aborted || !store.move(message.id, "attempt")) return false;
      this.#announce(message);
      const sender = agentOf(message.sender);
      let nothingTyped = false;
      const late = (name: "proven" | "disproven") => {
        if (this.#closing.signal.aborted || !store.move(message.id, name)) return;
        this.#settle(message, name === "proven" ? "written" : "not-written", occurrenceId);
      };
      const answer = await input.handleClientMessage(
        { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch: lease.epoch, prompt: this.#dated(message),
          expectsReply: message.question, ...(way === undefined ? { delivery: "queue" as const } : {}) },
        ownerId, () => { late("proven"); }, undefined, this.#closing.signal, "automation", undefined, undefined,
        () => { nothingTyped = true; },
        { receiptOnly: true, expectedTerminalId: found.terminalId, senderLine: { answerNeeded: message.question },
          sender: { kind: sender.role ?? "lane", ...(sender.name === undefined ? {} : { name: sender.name }), machine: sender.node,
            ...(sender.relation === undefined ? {} : { relation: sender.relation }) },
          ...way },
      );
      if (this.#closing.signal.aborted) return false;
      if (answer.type !== "error") {
        store.move(message.id, "proven");
        this.#settle(message, "written", occurrenceId);
      } else if (nothingTyped || NOTHING_TYPED.has(answer.code)) {
        // A connector without queued delivery for this agent refuses before typing; it is typed at rest instead.
        if (!idleOnly && answer.message.includes(NOT_PROVEN)) this.#idleOnly.add(message.id);
        store.move(message.id, "untyped");
        return false;
      } else if (store.move(message.id, "unproven", { reason: NOT_CONFIRMED, ...this.#notice(message, "not confirmed", NOT_CONFIRMED, message.toldPending) })) {
        this.#settle(message, "possibly-written", occurrenceId);
      }
      return true;
    } finally {
      leases.release(key, ownerId, lease.epoch, requestId);
    }
  }

  #dated(message: SavedAgentMessage): string {
    const text = message.text ?? "";
    return this.#now() - message.createdAt < MESSAGE_DATED_MS ? text : `Sent ${new Date(message.createdAt).toISOString()}.\n${text}`;
  }

  /** Once for a message, however many tries it takes. The sender is the stored one, never a name in the text. */
  #announce(message: SavedAgentMessage): void {
    if (message.notice || this.#announced.has(message.id)) return;
    this.#announced.add(message.id);
    const report = this.#report(message);
    this.#tell(listener => { listener.queued(report); });
  }

  #report(message: SavedAgentMessage): QueuedReport {
    const sender = agentOf(message.sender);
    const target = agentOf(message.target);
    const listed = this.#options.feed.getRoster({ completedOnly: true })
      .find(({ nodeId, message: agent }) => nodeId === sender.node && agent.sessionId === sender.sessionId);
    const text = message.text ?? "";
    // As a report's: the first line after DONE, so a lane's parent reads what was done.
    const headline = readCompletionReport(text) === undefined ? undefined
      : text.split("\n").slice(1).map(line => line.trim()).find(Boolean)?.slice(0, 120) || "DONE";
    return { attemptId: message.id, sendId: message.id.slice(0, 8), senderNodeId: sender.node,
      sender: sender.role !== "lane" || listed === undefined ? undefined
        : { nodeId: sender.node, sessionId: sender.sessionId, occurrenceId: listed.message.occurrenceId },
      target: { nodeId: target.node, sessionId: target.sessionId, occurrenceId: undefined }, completionHeadline: headline };
  }

  #settle(message: SavedAgentMessage, outcome: ReportOutcome, occurrenceId?: string): void {
    this.#absentSince.delete(message.id);
    this.#idleOnly.delete(message.id);
    if (!this.#announced.delete(message.id)) return;
    if (outcome === "written") this.#tell(listener => { listener.written?.(message.id, occurrenceId!); });
    this.#tell(listener => { listener.settled(message.id, outcome, false); });
  }

  #tell(call: (listener: ReportAttemptListener) => void): void {
    for (const listener of this.#listeners) {
      try { call(listener); } catch (error) { this.#options.diagnostics(error); }
    }
  }
}
