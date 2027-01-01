import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { randomUUID } from "node:crypto";

import { type AgentCompactRequestMessage, type AgentCompactResultMessage, type AgentStateMessage,
  type ErrorMessage, type PromptSender } from "@cairn/contract";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { handoffConfirmationLine, type AgentCompactProof, type UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";

import { isLiveOperator } from "./access/index.ts";
import { NOTHING_TYPED } from "./agent-command.ts";
import type { AuthorityCaller, MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import type { RouterDispositionTable } from "./router/router.ts";
import { operatorRequired } from "./router/feed-lease.ts";
import type { SenderIdentityStore } from "./sender-identity.ts";

const PROOF_POLL_MILLISECONDS = 2_000;
const HANDOFF_LIMIT_MILLISECONDS = 15 * 60_000;
const COMPACTION_LIMIT_MILLISECONDS = 10 * 60_000;
const COMPACTION_QUIET_MILLISECONDS = 60_000;
const QUIET_WAIT_MILLISECONDS = 10_000;
export const ENDED_SHOWN_MILLISECONDS = 10 * 60_000;
const PROOF_DEADLINE_MILLISECONDS = 30_000;
const CALLER_PANE = "agent.compact";
const SHARED_SESSION = "Session is open in two panes";

const handoffQuestion = (pressId: string): string => "Before compacting: bring your handoff up to date. Use your handoff skill if you "
  + "have one, else save one with create_handoff. Rewrite it if it is older than your last compaction or context alert, or if you received "
  + "any message or answer since you wrote it. If you have neither, say so and leave the last line out. When it is up to date, end your "
  + `reply with this line and nothing after it: ${handoffConfirmationLine(pressId)}`;

type Press = NonNullable<AgentStateMessage["compactPress"]>;
type EndReason = NonNullable<Press["reason"]>;

const ENDINGS: Readonly<Record<EndReason, "done" | "refused" | "not-confirmed" | "sent">> = {
  compacted: "done",
  "already-compacted": "refused",
  "not-confirmed": "refused",
  "out-of-date": "refused",
  "send-refused": "refused",
  "agent-changed": "refused",
  cancelled: "refused",
  "host-restarted": "refused",
  "compaction-unconfirmed": "not-confirmed",
  "compact-sent": "sent",
};

export type CompactPressOptions = Readonly<{
  feed: Pick<FeedConsumer, "getRoster" | "rosterTargets" | "restateCompactPress">;
  identities: Pick<SenderIdentityStore, "beginCompactPress" | "markCompactSending" | "endCompactPress" | "settleCompactPresses">;
  leases: Pick<LeaseRegistry, "claim" | "release">;
  holderOf: MachineAuthorityRegistry["holderOf"];
  holdsOperatorView: (ownerId: string) => boolean;
  input: Pick<SessionInputHandler, "handleClientMessage">;
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnected: (nodeId: string) => boolean;
  diagnostics: (error: unknown) => void;
  clock?: RetryClock;
  deadlineClock?: MonotonicClock;
}>;

type CompactTarget = Readonly<{ nodeId: string; sessionId: string }>;

type Run = {
  readonly pressId: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly terminalId: string;
  readonly sender: PromptSender;
  readonly abort: AbortController;
  view: Press;
  /** /compact left the host, so a cancel comes too late. */
  sent: boolean;
  proofFailureReported?: true;
};

type Sent = Readonly<{ mark: number | undefined; refused: string | undefined; unknown?: true }>;

const keyOf = ({ nodeId, sessionId }: CompactTarget): string => JSON.stringify([nodeId, sessionId]);

export class CompactPresses {
  readonly #options: CompactPressOptions;
  readonly #clock: RetryClock;
  /** The newest press of each conversation: running, or ended a short while ago. */
  readonly #presses = new Map<string, Run | { readonly view: Press }>();
  readonly #closing = new AbortController();

  public constructor(options: CompactPressOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemRetryClock;
  }

  public view(nodeId: string, sessionId: string): Press | undefined {
    return this.#presses.get(keyOf({ nodeId, sessionId }))?.view;
  }

  /** Called once this host alone answers: a press a stopped host left open ends without resuming. */
  public settleAfterRestart(): void {
    try {
      for (const press of this.#options.identities.settleCompactPresses()) {
        this.#showEnded(press, { view: { step: "ended", reason: press.sent ? "compaction-unconfirmed" : "host-restarted" } });
      }
    } catch (error: unknown) {
      this.#options.diagnostics(new Error("Open Compact presses could not be ended", { cause: error }));
    }
  }

  public close(): void {
    this.#closing.abort();
  }

  /** Starts a press, or says why none started. `anyway` sends /compact without asking for the handoff. */
  public start(pressId: string, target: CompactTarget, sender: PromptSender, anyway = false): string | undefined {
    const existing = this.#presses.get(keyOf(target));
    if (existing !== undefined && existing.view.step !== "ended") return "Compact already running";
    const found = this.#find(target);
    if (found === SHARED_SESSION) return found;
    if (found === undefined) return "Agent session changed";
    const { entry, terminalId, occurrenceId } = found;
    if (entry.message.agentKind !== "claude") return "Not supported";
    if (!this.#options.isConnected(target.nodeId)) return "Machine not connected";
    if (!this.#options.capabilitiesFor(target.nodeId).includes("agent.compact.proof")) return `Update ${PRODUCT_NAME} on that machine`;
    const refusal = busyReason(entry.message);
    if (refusal !== undefined) return refusal;
    const run: Run = { pressId, ...target, terminalId, sender, abort: new AbortController(), sent: false,
      view: { step: anyway ? "compacting" : "handoff" } };
    try {
      if (!this.#options.identities.beginCompactPress({ pressId, ...target, occurrenceId,
        caller: { nodeId: target.nodeId, paneId: CALLER_PANE, sender } })) return "Compact already running";
    } catch (error: unknown) {
      this.#options.diagnostics(error);
      return "Could not record Compact";
    }
    this.#show(target, run);
    void this.#run(run, anyway).catch((error: unknown) => {
      this.#options.diagnostics(error);
      this.#end(run, run.sent ? "compaction-unconfirmed" : "not-confirmed");
    });
    return undefined;
  }

  /** Ends a press before /compact is sent; after that it is too late. */
  public cancel(target: CompactTarget): string | undefined {
    const run = this.#presses.get(keyOf(target));
    if (run === undefined || !("pressId" in run) || run.view.step === "ended") return "No Compact is running";
    if (run.sent) return "Already sent";
    this.#end(run, "cancelled");
    return undefined;
  }

  async #run(run: Run, anyway: boolean): Promise<void> {
    let confirmed: Readonly<{ pressId: string; from: number }> | undefined;
    if (!anyway) {
      const asked = await this.#send(run, handoffQuestion(run.pressId), { handoffAsk: true });
      if (this.#ended(run)) return;
      if (asked.refused !== undefined || asked.mark === undefined) return this.#end(run, asked.unknown ? "not-confirmed" : "send-refused", asked.refused);
      confirmed = { pressId: run.pressId, from: asked.mark };
      if (!await this.#awaitConfirmation(run, confirmed)) return;
    }
    if (this.#ended(run)) return;
    this.#show(run, run, { step: "compacting" });
    const sent = await this.#send(run, "/compact", { sessionCommand: true, compact: confirmed === undefined ? {} : { confirmed } });
    if (this.#ended(run)) return;
    await this.#finishSend(run, sent, anyway);
  }

  async #finishSend(run: Run, sent: Sent, anyway: boolean): Promise<void> {
    if (sent.unknown && sent.mark !== undefined) return this.#awaitCompaction(run, sent.mark);
    if (sent.refused !== undefined) return this.#end(run, run.sent ? "compaction-unconfirmed" : "send-refused", sent.refused);
    if (sent.mark === undefined) return this.#end(run, anyway ? "compact-sent" : "compaction-unconfirmed");
    await this.#awaitCompaction(run, sent.mark);
  }

  /** True once the line stands; every other way out ends the press. */
  async #awaitConfirmation(run: Run, { pressId, from }: Readonly<{ pressId: string; from: number }>): Promise<boolean> {
    const until = this.#clock.now() + HANDOFF_LIMIT_MILLISECONDS;
    let quietSince: number | undefined;
    let gone = 0;
    let state: AgentCompactProof["state"] | undefined;
    while (await this.#pause(run)) {
      if (this.#handoffExpired(run, until, state)) break;
      const found = this.#agent(run);
      // Twice in a row, since a machine that just reconnected may not have listed the agent yet.
      gone = found === "changed" ? gone + 1 : 0;
      if (gone >= 2) { this.#end(run, "agent-changed"); break; }
      if (found === "changed" || found === "away") { quietSince = undefined; continue; }
      state = await this.#proof(run, from, pressId);
      if (this.#ended(run)) break;
      if (this.#handoffExpired(run, until, state)) break;
      if (isConfirmedAndIdle(state, found, () => this.#agent(run))) return true;
      const refusal = confirmationRefusal(state);
      if (refusal !== undefined) { this.#end(run, refusal); break; }
      // A turn that just ended can go on (a Stop hook), so only an agent that stays idle ends the press.
      quietSince = this.#confirmationQuietSince(state, found, quietSince);
      if (this.#quietExpired(quietSince)) { this.#end(run, "not-confirmed"); break; }
    }
    return false;
  }

  #handoffExpired(run: Run, until: number, state: AgentCompactProof["state"] | undefined): boolean {
    if (this.#clock.now() < until) return false;
    this.#end(run, "not-confirmed", confirmationTimeoutDetail(state));
    return true;
  }

  #confirmationQuietSince(state: AgentCompactProof["state"] | undefined, agent: AgentStateMessage, since?: number): number | undefined {
    return (state === "no-line" || state === "pending") && isIdle(agent) ? since ?? this.#clock.now() : undefined;
  }

  #quietExpired(since: number | undefined, limit = QUIET_WAIT_MILLISECONDS): boolean {
    return since !== undefined && this.#clock.now() - since >= limit;
  }

  async #awaitCompaction(run: Run, from: number): Promise<void> {
    const until = this.#clock.now() + COMPACTION_LIMIT_MILLISECONDS;
    let quietSince: number | undefined;
    while (await this.#pause(run)) {
      const found = this.#agent(run);
      const state = found === "away" || found === "changed" ? undefined : await this.#proof(run, from);
      if (state === "compacted") return this.#end(run, "compacted");
      const asking = typeof found === "object" && isAsking(found);
      if (asking || this.#clock.now() >= until) return this.#end(run, "compaction-unconfirmed");
      quietSince = state === "pending" && typeof found === "object" && isIdle(found) ? quietSince ?? this.#clock.now() : undefined;
      if (this.#quietExpired(quietSince, COMPACTION_QUIET_MILLISECONDS)) return this.#end(run, "compaction-unconfirmed");
    }
  }

  /** One write under an input lease claimed inside the agent's send order, so a queued prompt goes first. */
  async #send(run: Run, prompt: string,
    guard: Readonly<{ handoffAsk?: true; sessionCommand?: true; compact?: Readonly<{ confirmed?: Readonly<{ pressId: string; from: number }> }> }>,
  ): Promise<Sent> {
    const compacting = guard.compact !== undefined;
    const found = this.#find(run);
    if (found === SHARED_SESSION) return { mark: undefined, refused: found };
    if (found === undefined || found.terminalId !== run.terminalId) return { mark: undefined, refused: "Agent session changed" };
    const refusal = busyReason(found.entry.message);
    if (refusal !== undefined) return { mark: undefined, refused: refusal };
    const { nodeId, sessionId } = run;
    const key = { nodeId, sessionId };
    const ownerId = `agent.compact.${run.pressId}`;
    const requestId = `${run.pressId}:${compacting ? "compact" : "ask"}`;
    let epoch: number | undefined;
    let mark: number | undefined;
    const claim = (): Readonly<{ epoch: number }> | ErrorMessage => {
      if (this.#ended(run)) return { type: "error", requestId, code: "validation-failed", message: "Compact ended" };
      const holder = this.#options.holderOf(nodeId, sessionId);
      const operatorView = holder !== undefined && this.#options.holdsOperatorView(holder.ownerId);
      // One operator, one lease: a web view must not hold back the operator's own press.
      const lease = holder === undefined || operatorView
        ? this.#options.leases.claim(key, ownerId, requestId, { takeover: operatorView }) : undefined;
      if (lease?.type !== "lease.granted") return { type: "error", requestId, code: "stale-owner", message: "Another sender is typing to this agent" };
      epoch = lease.epoch;
      return { epoch: lease.epoch };
    };
    try {
      const answer = await this.#options.input.handleClientMessage(
        { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId: found.occurrenceId, epoch: 0, prompt },
        ownerId, undefined, undefined, run.abort.signal, "operator", claim, () => { if (compacting) run.sent = true; }, undefined,
        { receiptOnly: true, observeWireSend: true, sender: compacting ? run.sender : { kind: "automation" }, current: () => !this.#closing.signal.aborted,
          // The pane can change while the write waits its turn.
          canDispatch: () => {
            const agent = this.#agent(run);
            return !this.#ended(run) && typeof agent === "object" && isIdle(agent);
          }, expectedTerminalId: run.terminalId,
          ...(compacting ? { beforeDispatch: () => this.#markSending(run.pressId) } : {}),
          idleEmpty: { claudeSessionId: sessionId, onMark: (transcriptMark: number) => { mark = transcriptMark; }, ...guard } });
      if (answer.type !== "error") return { mark, refused: undefined };
      // These are answered only when nothing was typed, so the press is not "sent".
      if (NOTHING_TYPED.has(answer.code) || answer.code === "validation-failed") run.sent = false;
      return { mark, refused: answer.message, ...(answer.code === "delivery-unconfirmed" ? { unknown: true } : {}) };
    } finally {
      if (epoch !== undefined) this.#options.leases.release(key, ownerId, epoch, requestId);
    }
  }

  #markSending(pressId: string): void {
    try {
      this.#options.identities.markCompactSending(pressId);
    } catch (error: unknown) {
      this.#options.diagnostics(error);
      throw Object.assign(new Error("Could not record Compact", { cause: error }), { nothingTyped: true });
    }
  }

  async #proof(run: Run, from: number, pressId?: string): Promise<AgentCompactProof["state"] | undefined> {
    const { nodeId, sessionId } = run;
    // A read holds no lease, so the caller carries no owner and never raises the fence.
    const caller: AuthorityCaller = { sessionKey: { nodeId, sessionId: CALLER_PANE }, ownerId: CALLER_PANE, epoch: 0 };
    try {
      const outcome = this.#options.authority.dispatch(nodeId, caller, "agent.compact.proof",
        { claudeSessionId: sessionId, from, ...(pressId === undefined ? {} : { pressId }) },
        { deadline: Deadline.after(PROOF_DEADLINE_MILLISECONDS, this.#options.deadlineClock ?? monotonicNowMs), mutation: false });
      if (outcome.kind === "refused") return this.#proofFailed(run, outcome);
      const { settlement } = await outcome.settled;
      return settlement.outcome === "ok" ? settlement.result.state : this.#proofFailed(run, settlement);
    } catch (error: unknown) {
      return this.#proofFailed(run, error);
    }
  }

  #proofFailed(run: Run, cause: unknown): undefined {
    if (!run.proofFailureReported) {
      run.proofFailureReported = true;
      this.#options.diagnostics(new Error("Could not read Compact proof", { cause }));
    }
    return undefined;
  }

  /** The press's agent as the feed lists it now: the same conversation in the same terminal. */
  #agent(run: Run): AgentStateMessage | "away" | "changed" {
    if (!this.#options.isConnected(run.nodeId)) return "away";
    const found = this.#find(run);
    return typeof found !== "object" || found.terminalId !== run.terminalId ? "changed" : found.entry.message;
  }

  /** By session, not occurrence: a reconnect gives the same agent a new occurrence. */
  #find({ nodeId, sessionId }: CompactTarget) {
    const [entry, other] = this.#options.feed.getRoster({ completedOnly: true })
      .filter((candidate) => candidate.nodeId === nodeId && candidate.message.sessionId === sessionId);
    if (other !== undefined) return SHARED_SESSION;
    const terminalId = entry === undefined ? undefined : this.#options.feed.rosterTargets(nodeId)
      ?.find((listed) => listed.occurrenceId === entry.message.occurrenceId)?.terminalId;
    return entry?.message.occurrenceId === undefined || terminalId === undefined ? undefined : { entry, terminalId, occurrenceId: entry.message.occurrenceId };
  }

  async #pause(run: Run): Promise<boolean> {
    await this.#clock.wait(PROOF_POLL_MILLISECONDS, AbortSignal.any([run.abort.signal, this.#closing.signal]));
    return !this.#ended(run);
  }

  #ended(run: Run): boolean {
    return this.#closing.signal.aborted || run.view.step === "ended";
  }

  #show(target: CompactTarget, press: Run | { readonly view: Press }, view?: Press): void {
    if (view !== undefined && "pressId" in press) press.view = view;
    this.#presses.set(keyOf(target), press);
    this.#options.feed.restateCompactPress(target.nodeId, target.sessionId);
  }

  #end(run: Run, reason: EndReason, detail?: string): void {
    if (this.#ended(run)) return;
    try {
      this.#options.identities.endCompactPress(run.pressId, ENDINGS[reason], reason);
    } catch (error: unknown) {
      this.#options.diagnostics(error);
    }
    run.view = { step: "ended", reason, ...(detail === undefined ? {} : { detail }) };
    run.abort.abort();
    this.#showEnded(run, run);
  }

  #showEnded({ nodeId, sessionId }: CompactTarget, press: { readonly view: Press }): void {
    const target = { nodeId, sessionId };
    const key = keyOf(target);
    this.#show(target, press);
    void this.#clock.wait(ENDED_SHOWN_MILLISECONDS, this.#closing.signal).then(() => {
      if (this.#closing.signal.aborted || this.#presses.get(key) !== press) return;
      this.#presses.delete(key);
      this.#options.feed.restateCompactPress(nodeId, sessionId);
    }).catch(this.#options.diagnostics);
  }
}

function confirmationTimeoutDetail(state: AgentCompactProof["state"] | undefined): string | undefined {
  if (state === undefined || state === "unreadable") return "Conversation unreadable";
  return state === "confirmed" ? "Agent stayed busy" : undefined;
}

function confirmationRefusal(state: AgentCompactProof["state"] | undefined): EndReason | undefined {
  if (state === "outdated" || state === "queued") return "out-of-date";
  return state === "compacted" ? "already-compacted" : undefined;
}

function isConfirmedAndIdle(state: AgentCompactProof["state"] | undefined, before: AgentStateMessage, readAgent: () => AgentStateMessage | "away" | "changed"): boolean {
  if (state !== "confirmed" || !isIdle(before)) return false;
  const agent = readAgent();
  return typeof agent === "object" && isIdle(agent);
}

const isAsking = (agent: AgentStateMessage): boolean => agent.questionId !== null && agent.questionId !== undefined;
const isIdle = (agent: AgentStateMessage): boolean => agent.state === "waiting" && !isAsking(agent) && agent.background !== true;

/** Why nothing may be typed for a press now, in the page's words. */
function busyReason(agent: AgentStateMessage): string | undefined {
  if (isAsking(agent)) return "A menu, approval, or question is open";
  if (agent.background === true) return "Background work is running";
  return agent.state === "waiting" ? undefined : "Agent is busy";
}

export function agentCompactDisposition(presses: CompactPresses): RouterDispositionTable["agent.compact.request"] {
  return { kind: "handler", handle({ requestId, nodeId, sessionId, step }: AgentCompactRequestMessage, context) {
    // Compacting is the operator's own act; an agent's command is a separate, later way in.
    if (!(context.inputOrigin === "operator" && isLiveOperator(context))) {
      context.send(operatorRequired(requestId));
      return;
    }
    const target = { nodeId, sessionId };
    const reason = step === "cancel" ? presses.cancel(target)
      : presses.start(randomUUID(), target, { kind: "operator", via: "web" }, step === "anyway");
    context.send({ type: "agent.compact.result", requestId, outcome: reason === undefined ? "accepted" : "refused",
      ...(reason === undefined ? {} : { reason }) } satisfies AgentCompactResultMessage);
  } };
}
