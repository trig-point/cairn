import { randomUUID } from "node:crypto";
import { MESSAGE_KEPT_MS, supportedAgentKindFor, type AgentMessageResultMessage } from "@cairn/contract";
import type { fleetParentRefToWire, PromptSender, ServerMessage } from "@cairn/contract";
import { readCompletionReport } from "@cairn/contract/fleet";

import { mayBeAgent, sameAgent } from "./agent-chain.ts";
import { NOTHING_TYPED } from "./agent-command.ts";
import { AgentMessageStore, type AgentMessageState, type NewAgentMessage, type SavedAgentMessage } from "./agent-message-store.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { OCCUPIED_LINE_RETRY_MS, type SessionInputHandler } from "./input/index.ts";
import { DELIVERY_NOT_PROVEN_TEXT, DELIVERY_SETTING_CHANGED_TEXT } from "./input/prompt-attachment-refusal.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import type { QueuedReport, ReportAttemptListener, ReportOutcome, ReportPrompts } from "./router/report-prompts.ts";

export const MESSAGE_LIFE_MS = 24 * 60 * 60_000;
export const MESSAGE_ABSENT_MS = 10 * 60_000;
/** A message older than this says when it was sent. */
const MESSAGE_DATED_MS = 10 * 60_000;
export { MESSAGE_KEPT_MS };
const NOT_CONFIRMED = "it may or may not have been typed";

type WireRef = ReturnType<typeof fleetParentRefToWire>;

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
  inbox?: true;
  /** The sender's parent when it sent, kept for when the sender is no longer listed. */
  parentRef?: WireRef;
}>;

/** `wait` says the fleet can't be read now; `refused` ends the message. */
export type MayWrite = "yes" | "wait" | Readonly<{ refused: string }>;

export type AgentMessageOutcome = Readonly<{ state: Exclude<AgentMessageState, "held" | "trying"> | "pending" | "refused"; reason?: string }>
  | Readonly<{ state: "differs" }>;

export type HeldRoute = "direct" | "wait" | "unreadable" | "posted" | { refused: string } | (() => "posted" | "wait" | { refused: string });

type Options = Readonly<{
  store: AgentMessageStore;
  feed: Pick<FeedConsumer, "getRoster" | "rosterTargets" | "absenceProvenFor" | "onRosterComplete" | "subscribe">;
  leases: Pick<LeaseRegistry, "claim" | "release" | "onLeaseEvent">;
  holderOf: MachineAuthorityRegistry["holderOf"];
  holdsOperatorView: (ownerId: string) => boolean;
  /** Every machine of the fleet, the host's own among them, connected or not. */
  machines: () => readonly string[];
  input: Pick<SessionInputHandler, "handleClientMessage" | "occupiedLine">;
  /** Asked again before typing: the fleet may have changed since the message was saved. */
  mayWrite?: (message: SavedAgentMessage, target?: Readonly<{ nodeId: string; occurrenceId: string }>) => MayWrite;
  routeHeld?: (message: SavedAgentMessage) => HeldRoute;
  diagnostics: (error: unknown) => void;
  now?: () => number;
  timer?: (callback: () => void, delayMs: number) => () => void;
}>;

type Found = Readonly<{ nodeId: string; sessionId: string; occurrenceId: string; terminalId: string; working: boolean; question: boolean; agentKind: string }>;
/** `wait` says nothing; `absent` is a proven absence; `gone` ends the message. */
type Lookup = Found | "wait" | "absent" | Readonly<{ gone: string }>;

const agentOf = (record: Readonly<Record<string, unknown>>): MessageAgent => record as unknown as MessageAgent;

/** One key for each agent, so every line for it waits in one row. */
export const agentMessageTargetKey = ({ cairnAgentId, node, sessionId }: MessageAgent): string => cairnAgentId ?? `${node}:${sessionId}`;

/** A file this program can't read leaves messages off; the host still starts. */
export function openAgentMessages(path: string, options: Omit<Options, "store"> & { afterOpen?: (start: () => void) => void }):
  Readonly<{ store: AgentMessageStore; delivery: AgentMessageDelivery; close(): void }> | undefined {
  let store: AgentMessageStore | undefined;
  let delivery: AgentMessageDelivery | undefined;
  const close = () => { delivery?.close(); store?.close(); };
  try {
    store = new AgentMessageStore(path);
    delivery = new AgentMessageDelivery({ ...options, store });
    const opened = delivery;
    if (options.afterOpen === undefined) opened.start();
    else options.afterOpen(() => opened.start());
    return { store, delivery, close };
  } catch (error: unknown) {
    options.diagnostics(error);
    close();
    return undefined;
  }
}

/** What lane closing and the no-report notice hear of messages; only the inbox's when messages are off. */
export function laneMessages(opened: ReturnType<typeof openAgentMessages>, inbox: Pick<ReportPrompts, "onReportAttempts">) {
  return {
    messageSources: [inbox, ...(opened === undefined ? [] : [opened.delivery])],
    messageWaiting: (nodeId: string, lane: Readonly<{ sessionId: string | null }>): boolean =>
      lane.sessionId !== null && opened?.delivery.waitingFrom(nodeId, lane.sessionId) === true,
  };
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
  /** When each target's screen was last looked at, and where it was then. */
  readonly #looked = new Map<string, Readonly<{ where: string; until: number }>>();
  #woken = false;
  readonly #unsubscribe: readonly (() => void)[];
  readonly #closing = new AbortController();
  #started = false;
  #cancelTick: () => void = () => undefined;
  #cancelPurge: () => void = () => undefined;

  public constructor(options: Options) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#unsubscribe = [options.leases.onLeaseEvent(() => { this.wake(); }), options.feed.onRosterComplete(() => { this.wake(); }),
      options.feed.subscribe(() => { this.wake(); })];
  }

  public async urgentPrompt(message: NewAgentMessage, text: string, unread: () => boolean): Promise<NonNullable<AgentMessageResultMessage["urgentPrompt"]>> {
    const { input, leases } = this.#options;
    const found = this.#find(message);
    if (typeof found !== "object" || "gone" in found || found.working || found.question || supportedAgentKindFor(found.agentKind) === undefined) return "pending";
    const { nodeId, sessionId, occurrenceId, terminalId } = found;
    const key = { nodeId, sessionId };
    const canDispatch = () => {
      if (this.#closing.signal.aborted || !unread()) return false;
      const current = this.#find(message);
      return typeof current === "object" && !("gone" in current) && !current.working && !current.question && current.nodeId === nodeId
        && current.sessionId === sessionId && current.occurrenceId === occurrenceId && current.terminalId === terminalId
        && current.agentKind === found.agentKind;
    };
    if (this.#access(nodeId, sessionId) === undefined || !canDispatch()
      || await input.occupiedLine({ ...key, occurrenceId }, { atRest: true, strict: true }) !== undefined || !canDispatch()) return "pending";
    const access = this.#access(nodeId, sessionId);
    if (access === undefined) return "pending";
    const requestId = randomUUID();
    const ownerId = `agent.message.${requestId}`;
    const lease = leases.claim(key, ownerId, requestId, access);
    if (lease.type !== "lease.granted") return "pending";
    const sender = agentOf(message.sender);
    let sent = false;
    let refused = false;
    try {
      const answer = await input.handleClientMessage(
        { type: "session.prompt", requestId, ...key, occurrenceId, epoch: lease.epoch, prompt: text, expectsReply: message.question },
        ownerId, undefined, undefined, this.#closing.signal, "automation", undefined,
        () => { sent = true; }, () => { refused = true; },
        { receiptOnly: true, observeWireSend: true, canDispatch, requireIdleComposer: true, expectedTerminalId: terminalId,
          senderLine: { answerNeeded: message.question },
          sender: { kind: sender.role ?? "lane", machine: sender.node, ...(sender.name === undefined ? {} : { name: sender.name }),
            ...(sender.relation === undefined ? {} : { relation: sender.relation }) } },
      );
      if (answer.type === "prompt.delivered") return "typed";
      return !sent || refused || (answer.type === "error" && NOTHING_TYPED.has(answer.code)) ? "pending" : "unconfirmed";
    } finally {
      leases.release(key, ownerId, lease.epoch, requestId);
    }
  }

  /** Once at the host's start: what was cut off is never typed again. */
  public start(): void {
    this.#started = true;
    this.#options.store.answersLost();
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
    if (accepted.kind === "held") {
      // Behind a try that is already running, this one only waits its turn.
      const busy = this.#tries.has(message.targetKey);
      this.#pass();
      if (!busy) await this.#tries.get(message.targetKey);
    }
    const heard = store.hear(message);
    if (heard === undefined) return { state: "unconfirmed", reason: NOT_CONFIRMED };
    if (heard.kind === "differs") return { state: "differs" };
    return { state: heard.state, ...(heard.reason === undefined ? {} : { reason: heard.reason }) };
  }

  public wake(): void {
    if (!this.#started || this.#closing.signal.aborted || this.#woken) return;
    this.#woken = true;
    // Lease listeners cannot change the registry while it emits.
    queueMicrotask(() => {
      this.#woken = false;
      this.#pass();
    });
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
    try {
      this.#options.store.purge(this.#now() - MESSAGE_KEPT_MS);
    } catch (error: unknown) {
      // Run from a timer, where a throw would end the host.
      this.#options.diagnostics(error);
    }
    this.#cancelPurge = this.#timer(() => { this.#purge(); }, 24 * 60 * 60_000);
  }

  #endUntold(): void {
    for (const message of this.#options.store.untold()) {
      this.#unproven(message);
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
          // Still `trying` with no try here: the write that should have ended it failed.
          if (!this.#tries.has(message.targetKey)) this.#unproven(message);
          busy.add(message.targetKey);
          continue;
        }
        try { this.#considerHeld(message, busy); } catch (error) { this.#options.diagnostics(error); }
      }
      this.#cancelTick();
      if (open.length === 0) return;
      // Timed from the last look, so a busy fleet's wakes never push the next one away.
      const now = this.#now();
      const due = [...this.#looked.values()].map(({ until }) => until - now).filter(delay => delay > 0);
      this.#cancelTick = this.#timer(() => { this.#pass(); }, Math.min(OCCUPIED_LINE_RETRY_MS, ...due));
    } catch (error: unknown) {
      this.#options.diagnostics(error);
    }
  }

  #considerHeld(message: SavedAgentMessage, busy: Set<string>): void {
    const route = this.#route(message);
    if (route === "unreadable") { busy.add(message.targetKey); return; }
    const found = this.#find(message);
    const pane = typeof found === "object" && !("gone" in found) ? found : undefined;
    if (route === "posted") return this.#posted(message, pane);
    const may = this.#stillAllowed(message, pane);
    if (typeof may === "object" || this.#expire(message, found) || busy.has(message.targetKey)) return;
    busy.add(message.targetKey);
    if (may !== "yes") return;
    if (route === "direct" && pane !== undefined) return this.#start(message, pane);
    const result = typeof route === "function" ? this.#options.store.pinInbox(message.id) ? route() : "wait" : route;
    if (result === "posted") this.#posted(message, pane);
    if (typeof result === "object") this.#abandon(message, result.refused);
  }

  #route(message: SavedAgentMessage): HeldRoute { return this.#options.routeHeld?.(message) ?? "direct"; }

  #posted(message: SavedAgentMessage, pane?: Found): void {
    if (!this.#options.store.move(message.id, "posted")) return;
    const target = agentOf(message.target);
    this.#announce(message, pane ?? { nodeId: target.node, sessionId: target.sessionId, occurrenceId: undefined });
    this.#settle(message, "written", pane?.occurrenceId);
  }

  #start(message: SavedAgentMessage, found: Found): void {
    let moved = false;
    const run = this.#try(message, found).then((ended) => { moved = ended; }).catch((error: unknown) => {
      moved = true;
      this.#options.diagnostics(error);
    }).finally(() => {
      this.#tries.delete(message.targetKey);
      // The next message of this target can go now. A try that only looked waits for the tick.
      if (moved) this.wake();
    });
    this.#tries.set(message.targetKey, run);
  }

  #find(message: Pick<NewAgentMessage, "target">): Lookup {
    const target = agentOf(message.target);
    const { feed } = this.#options;
    const roster = feed.getRoster({ completedOnly: true });
    const matches = roster.filter(({ nodeId, message: agent }) => sameAgent(target, { ...agent, nodeId }));
    const [match, another] = matches;
    if (match === undefined) {
      if (target.cairnAgentId === undefined) return feed.absenceProvenFor(target.node) ? "absent" : "wait";
      const unsure = roster.some(({ nodeId, message: agent }) => mayBeAgent(target, { ...agent, nodeId }));
      return !unsure && this.#options.machines().every(node => feed.absenceProvenFor(node)) ? "absent" : "wait";
    }
    const { nodeId, message: agent } = match;
    if (another !== undefined || agent.sessionId === null) return "wait";
    if (agent.sessionId !== target.sessionId && target.byParent !== true) return { gone: "its conversation was cleared" };
    const terminalId = feed.rosterTargets(nodeId)?.find(listed => listed.occurrenceId === agent.occurrenceId)?.terminalId;
    const agentKind = agent.agentKind ?? target.agentKind;
    const working = agent.state === "running" && !(agentKind === "gemini" && agent.background === true);
    return terminalId === undefined ? "wait" : { nodeId, sessionId: agent.sessionId, occurrenceId: agent.occurrenceId, terminalId, working, question: agent.state === "question", agentKind };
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
    this.#abandon(message, reason);
    return true;
  }

  #unproven(message: SavedAgentMessage, occurrenceId?: string): void {
    if (this.#options.store.move(message.id, "unproven", { reason: NOT_CONFIRMED, ...this.#notice(message, "not confirmed", NOT_CONFIRMED) })) {
      this.#settle(message, "possibly-written", occurrenceId);
    }
  }

  /** The one line about a message whose sender can't hear of it any other way; the store saves it if one is owed. */
  #notice(message: SavedAgentMessage, what: string, reason: string): Readonly<{ notice?: NewAgentMessage }> {
    if (message.notice) return {};
    const sender = agentOf(message.sender);
    return { notice: {
      id: `${message.id}:notice`, senderKey: "host", written: "notice", question: false, targetKey: agentMessageTargetKey(sender),
      text: `Message ${message.id.slice(0, 8)} to ${agentOf(message.target).name ?? "an agent"} was ${what}: ${reason}.`,
      sender: { node: sender.node, role: "automation" }, target: { ...sender, byParent: false },
    } };
  }

  /** How the lease may be claimed; undefined while somebody else holds it. An operator's web view gives way. */
  #access(nodeId: string, sessionId: string): Readonly<{ takeover: boolean }> | undefined {
    const holder = this.#options.holderOf(nodeId, sessionId);
    if (holder === undefined) return { takeover: false };
    return this.#options.holdsOperatorView(holder.ownerId) ? { takeover: true } : undefined;
  }

  /** Whether the agent's screen is worth reading now, noting when it was. */
  #dueForRead(message: SavedAgentMessage, { nodeId, sessionId, occurrenceId, working }: Found, idleOnly: boolean): boolean {
    if ((idleOnly && working) || this.#access(nodeId, sessionId) === undefined) return false;
    const where = `${nodeId}:${occurrenceId}:${sessionId}`;
    const looked = this.#looked.get(message.targetKey);
    if (looked !== undefined && looked.where === where && this.#now() < looked.until) return false;
    this.#looked.set(message.targetKey, { where, until: this.#now() + OCCUPIED_LINE_RETRY_MS });
    return true;
  }

  /** What held before the read may not now. From here to the claim nothing is awaited. */
  #readyAfterRead(message: SavedAgentMessage, found: Found, idleOnly: boolean): Readonly<{ takeover: boolean }> | undefined {
    const still = this.#find(message);
    if (typeof still !== "object" || "gone" in still || still.nodeId !== found.nodeId || still.occurrenceId !== found.occurrenceId
      || still.sessionId !== found.sessionId || still.terminalId !== found.terminalId || (idleOnly && still.working)) return undefined;
    return this.#access(found.nodeId, found.sessionId);
  }

  /** Records what the try's answer says. True when the message ended. */
  #conclude(message: SavedAgentMessage, { occurrenceId }: Found, idleOnly: boolean, answer: ServerMessage, nothingTyped: boolean): boolean {
    const { store } = this.#options;
    if (answer.type !== "error") {
      store.move(message.id, "proven");
      this.#settle(message, "written", occurrenceId);
    } else if (nothingTyped || NOTHING_TYPED.has(answer.code)) {
      // A machine that can't queue for this agent refuses before typing; it is typed at rest instead.
      if (!idleOnly && [DELIVERY_NOT_PROVEN_TEXT, DELIVERY_SETTING_CHANGED_TEXT].some(text => answer.message.includes(text))) this.#idleOnly.add(message.id);
      store.move(message.id, "untyped");
      return false;
    } else {
      this.#unproven(message, occurrenceId);
    }
    this.#looked.delete(message.targetKey);
    return true;
  }

  /** True when the message ended, so the next one of its target can go. */
  async #try(message: SavedAgentMessage, found: Found): Promise<boolean> {
    const { store, input, leases } = this.#options;
    const { nodeId, sessionId, occurrenceId } = found;
    const idleOnly = this.#idleOnly.has(message.id) || !["claude", "codex", "gemini"].includes(found.agentKind);
    if (!this.#dueForRead(message, found, idleOnly)) return false;
    // Reading takes no lease, so waiting never takes the agent from anybody.
    if (await input.occupiedLine({ nodeId, sessionId, occurrenceId }, { whileWorking: true, atRest: idleOnly }) !== undefined) return false;
    const access = this.#readyAfterRead(message, found, idleOnly);
    if (access === undefined) return false;
    const may = this.#stillAllowed(message, found);
    if (may !== "yes") return typeof may === "object";
    if (this.#route(message) !== "direct") return false;
    const requestId = randomUUID();
    const ownerId = `agent.message.${requestId}`;
    const key = { nodeId, sessionId };
    const lease = leases.claim(key, ownerId, requestId, access);
    if (lease.type !== "lease.granted") return false;
    // The delivery way that checks the line also covers a resting agent.
    const way = idleOnly
      ? found.agentKind === "claude" ? { idleEmpty: { claudeSessionId: sessionId }, submissionProof: true as const } : {}
      : undefined;
    try {
      if (this.#closing.signal.aborted || !store.move(message.id, "attempt")) return false;
      this.#announce(message, found);
      const sender = agentOf(message.sender);
      let nothingTyped = false;
      const late = () => {
        if (this.#closing.signal.aborted || !store.move(message.id, "proven")) return;
        // Told "not confirmed" already, so listeners hear it again, or a lane that sent its DONE stays open.
        this.#announce(message, found);
        this.#settle(message, "written", occurrenceId);
      };
      // Asked at the write: a turn may have begun since the claim.
      const rests = () => {
        const now = this.#find(message);
        return typeof now === "object" && !("gone" in now) && now.occurrenceId === occurrenceId && !now.working;
      };
      const answer = await input.handleClientMessage(
        { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch: lease.epoch, prompt: this.#dated(message),
          expectsReply: message.question, ...(way === undefined ? { delivery: "queue" as const } : {}) },
        ownerId, late, undefined, this.#closing.signal, "automation", undefined, undefined,
        () => { nothingTyped = true; },
        { receiptOnly: true, expectedTerminalId: found.terminalId, senderLine: { answerNeeded: message.question },
          sender: { kind: sender.role ?? "lane", ...(sender.name === undefined ? {} : { name: sender.name }), ...(message.notice ? {} : { machine: sender.node }),
            ...(sender.relation === undefined ? {} : { relation: sender.relation }) },
          canDispatch: () => (!idleOnly || rests()) && this.#route(message) === "direct"
            && (message.notice || (this.#options.mayWrite?.(message, found) ?? "yes") === "yes"),
          atRest: idleOnly && found.agentKind === "gemini", ...way },
      );
      if (this.#closing.signal.aborted) return false;
      return this.#conclude(message, found, idleOnly, answer, nothingTyped);
    } finally {
      leases.release(key, ownerId, lease.epoch, requestId);
    }
  }

  /** Whether the message may be typed now; a "no" gives it up with a word to its sender. */
  #stillAllowed(message: SavedAgentMessage, found?: Found): MayWrite {
    const answer = message.notice ? "yes" : this.#options.mayWrite?.(message, found) ?? "yes";
    if (typeof answer === "object") this.#abandon(message, answer.refused);
    return answer;
  }

  #abandon(message: SavedAgentMessage, reason: string): void {
    if (this.#options.store.move(message.id, "abandon", { reason, ...this.#notice(message, "not delivered", reason) })) this.#settle(message, "not-written");
  }

  #dated(message: SavedAgentMessage): string {
    const text = message.text ?? "";
    return this.#now() - message.createdAt < MESSAGE_DATED_MS ? text : `Sent ${new Date(message.createdAt).toISOString()}.\n${text}`;
  }

  /** Once for a message, however many tries it takes. The sender is the stored one, never a name in the text. */
  #announce(message: SavedAgentMessage, found: QueuedReport["target"]): void {
    if (message.notice || this.#announced.has(message.id)) return;
    this.#announced.add(message.id);
    const report = this.#report(message, found);
    this.#tell(listener => { listener.queued(report); });
  }

  #report(message: SavedAgentMessage, { nodeId, sessionId, occurrenceId }: QueuedReport["target"]): QueuedReport {
    const sender = agentOf(message.sender);
    const listed = this.#options.feed.getRoster({ completedOnly: true })
      .find(({ nodeId, message: agent }) => nodeId === sender.node && agent.sessionId === sender.sessionId);
    const text = message.text ?? "";
    // As a report's: the first line after DONE, so a lane's parent reads what was done.
    const headline = readCompletionReport(text) === undefined ? undefined
      : text.split("\n").slice(1).map(line => line.trim()).find(Boolean)?.slice(0, 120) || "DONE";
    return { attemptId: message.id, sendId: message.id.slice(0, 8), senderNodeId: sender.node,
      sender: sender.role !== "lane" || listed === undefined ? undefined
        : { nodeId: sender.node, sessionId: sender.sessionId, occurrenceId: listed.message.occurrenceId },
      target: { nodeId, sessionId, occurrenceId }, completionHeadline: headline };
  }

  #settle(message: SavedAgentMessage, outcome: ReportOutcome, occurrenceId?: string): void {
    this.#absentSince.delete(message.id);
    this.#idleOnly.delete(message.id);
    if (!this.#options.store.open().some(other => other.targetKey === message.targetKey)) this.#looked.delete(message.targetKey);
    if (!this.#announced.delete(message.id)) return;
    if (outcome === "written" && occurrenceId !== undefined) this.#tell(listener => { listener.written?.(message.id, occurrenceId); });
    this.#tell(listener => { listener.settled(message.id, outcome, false); });
  }

  #tell(call: (listener: ReportAttemptListener) => void): void {
    for (const listener of this.#listeners) {
      try { call(listener); } catch (error) { this.#options.diagnostics(error); }
    }
  }
}
