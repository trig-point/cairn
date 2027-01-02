import { randomUUID } from "node:crypto";
import { fleetParentRefFromWire, normalizeRepositoryKey, resolveFleetParentRef, stableAgentRef, type AgentStateMessage } from "@cairn/contract";
import { hasEmptyPromptRecognizer } from "./answer/index.ts";
import type { FeedConsumer } from "./feed/index.ts";
import type { harnessSuccessors } from "./harness-successors.ts";
import type { SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import type { AskDelivery, AskTarget, DeliveryResult, DirectorDesignation } from "./operator-asks.ts";

type AskFeed = Pick<FeedConsumer, "getRoster" | "locateSession" | "subscribe" | "rosterGenerationFor">;

const agentName = (agent: AgentStateMessage) => agent.agentName ?? agent.restoredName;
const boundAgentId = (agent: AgentStateMessage) => agent.cairnAgentIdStatus === "bound" ? agent.cairnAgentId ?? undefined : undefined;

/** The feed's own spelling, kept only when it names an owner/repo a link can be built from. */
const checkedRepository = (githubRepo: string | undefined) =>
  githubRepo !== undefined && normalizeRepositoryKey(githubRepo) === githubRepo.toLowerCase() ? githubRepo : undefined;

/** How an ask's pane string names an agent: by its name or its pane ID. */
export const namesAgent = (agent: AgentStateMessage, pane: string): boolean =>
  agent.name === pane || agentName(agent) === pane || agent.paneId === pane;

function activeTarget(feed: AskFeed, nodeId: string, target: AskTarget, occurrenceId?: string) {
  const completedOnly = occurrenceId !== undefined && feed.rosterGenerationFor(nodeId) !== undefined;
  const agents = feed.getRoster({ completedOnly }).filter(agent => agent.nodeId === nodeId).map(agent => agent.message);
  const matches = agents.filter(agent => agent.sessionId === target.sessionId
    && (target.cairnAgentId === undefined || boundAgentId(agent) === target.cairnAgentId)
    && (target.agentId === undefined ? agent.paneId === target.paneId : agent.agentId === target.agentId));
  const agent = matches.length === 1 ? matches[0] : undefined;
  if (agent?.sessionId == null) return undefined;
  const location = feed.locateSession(nodeId, agent.sessionId);
  if (location?.paneId !== agent.paneId || (occurrenceId !== undefined && location.occurrenceId !== occurrenceId)) return undefined;
  return { ...agent, sessionId: agent.sessionId, occurrenceId: location.occurrenceId };
}

type ActiveTarget = NonNullable<ReturnType<typeof activeTarget>>;

function bindTarget(feed: AskFeed, nodeId: string, agent: AgentStateMessage): AskTarget | undefined {
  if (agent.sessionId == null) return undefined;
  const location = feed.locateSession(nodeId, agent.sessionId);
  if (location?.paneId !== agent.paneId) return undefined;
  return { paneId: agent.paneId, sessionId: agent.sessionId, occurrenceId: location.occurrenceId,
    name: agentName(agent), agentId: agent.agentId, cairnAgentId: boundAgentId(agent), agentKind: agent.agentKind };
}

function imageRetryTarget(feed: AskFeed, machine: string, recipient: AskTarget, director: boolean):
  { target: AskTarget } | { refusal: DeliveryResult } {
  if (feed.rosterGenerationFor(machine) === undefined) return { refusal: unavailableTarget(feed, machine, director) };
  if (recipient.cairnAgentId === undefined || activeTarget(feed, machine, recipient, recipient.occurrenceId) !== undefined) return { target: recipient };
  const matches = feed.getRoster({ completedOnly: true }).filter(({ nodeId, message }) => nodeId === machine && boundAgentId(message) === recipient.cairnAgentId);
  const match = matches.length === 1 ? matches[0]?.message : undefined;
  if (match === undefined) return { target: recipient };
  if (match.sessionId !== recipient.sessionId) return { refusal: { delivery: "not-delivered",
    deliveryReason: director ? "Director conversation changed" : "Asking conversation changed", retryableDelivery: false } };
  return { target: bindTarget(feed, machine, match) ?? recipient };
}

type DirectorCandidate = ReturnType<AskDelivery["directorCandidates"]>[number];

const directorRoster = (feed: AskFeed) => feed.getRoster({ completedOnly: true }).map(({ nodeId, message }) => ({ ...message, nodeId }));

function directorCandidate(feed: AskFeed, roster: ReturnType<typeof directorRoster>, agent: ReturnType<typeof directorRoster>[number]):
  DirectorCandidate | undefined {
  if (!hasEmptyPromptRecognizer(agent.agentKind)) return undefined;
  const ref = stableAgentRef(agent);
  if (ref === undefined || resolveFleetParentRef(roster, fleetParentRefFromWire(ref)) !== agent) return undefined;
  const occurrenceId = bindTarget(feed, agent.nodeId, agent)?.occurrenceId;
  if (occurrenceId === undefined || occurrenceId !== agent.occurrenceId) return undefined;
  return { ref, occurrenceId, paneId: agent.paneId, name: agentName(agent) ?? null };
}

function directorStatus(feed: AskFeed, designation: DirectorDesignation | null,
  roster?: ReturnType<AskFeed["getRoster"]>): {
  state: ReturnType<AskDelivery["directorState"]>; target?: AskTarget; reason?: string;
} {
  if (designation === null) return { state: "Not set", reason: "No director set" };
  const { ref } = designation;
  if (feed.rosterGenerationFor(ref.node) === undefined) return { state: "Machine unavailable", reason: "Director machine unavailable" };
  const agents = roster === undefined ? directorRoster(feed) : roster.map(({ nodeId, message }) => ({ ...message, nodeId }));
  const agent = resolveFleetParentRef(agents, fleetParentRefFromWire(ref));
  if (agent === undefined) return { state: "Gone", reason: "Director is gone" };
  const target = bindTarget(feed, ref.node, agent);
  return target === undefined ? { state: "Pane unavailable", reason: "Director pane unavailable" } : { state: "Live", target };
}

function missingPostingReason(feed: AskFeed, machine: string, target: AskTarget | undefined, ambiguous: boolean) {
  if (target === undefined) return "No posting agent";
  if (target.cairnAgentId === undefined) return "No posting agent identity";
  if (ambiguous) return "Posting agent is ambiguous";
  return unavailableTarget(feed, machine, false).deliveryReason;
}

function planAnswer(feed: AskFeed, ask: Parameters<AskDelivery["plan"]>[0], designation: DirectorDesignation | null,
  copyToDirector: boolean): ReturnType<AskDelivery["plan"]> {
  const { machine, target, updatedAt } = ask;
  const original = target === undefined ? undefined : activeTarget(feed, machine, target);
  const stableId = target?.cairnAgentId;
  const matches = original !== undefined || stableId === undefined ? [] : feed.getRoster().filter(({ nodeId, message }) =>
    nodeId === machine && boundAgentId(message) === stableId);
  const posting = original ?? (matches.length === 1 ? matches[0]?.message : undefined);
  const destination = posting === undefined ? undefined : bindTarget(feed, machine, posting);
  const director = copyToDirector ? directorStatus(feed, designation) : undefined;
  const directorMachine = designation?.ref.node;
  const directorTarget = director?.target;
  const sameRecipient = directorTarget !== undefined && destination !== undefined && directorMachine === machine
    && (directorTarget.sessionId === destination.sessionId
      || (destination.cairnAgentId !== undefined && directorTarget.cairnAgentId === destination.cairnAgentId));
  return {
    target: destination ?? target,
    ...(destination === undefined ? {
      delivery: "not-delivered",
      deliveryReason: missingPostingReason(feed, machine, target, matches.length > 1),
      retryableDelivery: target !== undefined,
    } : { delivery: "sending", deliveryPane: destination.paneId, deliveryAgent: destination.name }),
    directorDelivery: director === undefined || sameRecipient ? undefined : directorTarget === undefined ? {
      updatedAt, delivery: "not-delivered", retryableDelivery: false,
      deliveryReason: director.reason,
    } : {
      updatedAt, machine: directorMachine, target: directorTarget, delivery: "sending",
      deliveryPane: directorTarget.paneId, deliveryAgent: directorTarget.name,
    },
  };
}

function unavailableTarget(feed: AskFeed, nodeId: string, director: boolean, occurrenceId?: string, signal?: AbortSignal): DeliveryResult {
  if (signal?.aborted === true) return { delivery: "not-delivered" };
  const machineUnavailable = feed.rosterGenerationFor(nodeId) === undefined;
  const gone = !machineUnavailable && occurrenceId !== undefined
    && !feed.getRoster({ completedOnly: true }).some(({ nodeId: node, message }) => node === nodeId && message.occurrenceId === occurrenceId);
  return {
    delivery: "not-delivered",
    ...(gone ? { retryableDelivery: false } : {}),
    deliveryReason: director ? (machineUnavailable ? "Director machine unavailable" : "Director is gone")
      : (machineUnavailable ? "Posting machine unavailable" : "Posting agent is gone"),
  };
}

function settleGone(result: DeliveryResult, unavailable: () => DeliveryResult): DeliveryResult {
  if (result.delivery !== "not-delivered") return result;
  const missing = unavailable();
  return missing.retryableDelivery === false ? { ...result, ...missing } : result;
}

export function askAnswerDelivery(
  feed: AskFeed,
  leases: Pick<LeaseRegistry, "claim" | "release">,
  input: Pick<SessionInputHandler, "handleClientMessage">,
  currentOwner: (nodeId: string) => string | undefined,
  onError: AskDelivery["onError"],
  directedCrews: () => readonly string[],
  switches?: Pick<ReturnType<typeof harnessSuccessors>, "successor" | "pending">,
): AskDelivery {
  const copiesCrew = (crew: string) => directedCrews().includes(crew);
  const refOf = (nodeId: string, target: AskTarget | undefined) => target === undefined ? undefined
    : stableAgentRef({ ...target, nodeId, cairnAgentIdStatus: "bound" });
  const lookup = (node: string, target: AskTarget) => refOf(node, target) ?? { kind: "legacy-session" as const, node, value: target.sessionId };
  const follows = (node: string, target: AskTarget | undefined) => target === undefined ? undefined : switches?.successor(lookup(node, target));
  const identity = (node: string, target: AskTarget | undefined) => {
    const ref = follows(node, target)?.ref ?? refOf(node, target);
    return ref === undefined ? undefined : JSON.stringify([ref.node, ref.kind, ref.value]);
  };
  const sameAfterSwitch = (node: string, target: AskTarget | undefined, otherNode: string, other: AskTarget | undefined) =>
    (follows(node, target) !== undefined || follows(otherNode, other) !== undefined) && identity(node, target) === identity(otherNode, other);
  async function attempt(
    ask: Parameters<AskDelivery["send"]>[0], target: ActiveTarget, lifetime: AbortSignal, current: () => boolean,
    saveRetryState: Parameters<AskDelivery["send"]>[3], onLateDelivery: (result: DeliveryResult) => void,
  ) {
    const { recipientMachine: nodeId } = ask;
    const { paneId, sessionId, occurrenceId } = target;
    const destination = { deliveryPane: paneId, deliveryAgent: agentName(target) ?? ask.recipientTarget.name };
    const key = { nodeId, sessionId };
    const requestId = randomUUID();
    const ownerId = randomUUID();
    let epoch: number | undefined;
    let mayHaveTyped = false;
    let finished = false;
    const releaseLease = () => {
      if (epoch !== undefined) leases.release(key, ownerId, epoch, requestId);
      epoch = undefined;
    };
    const targetPresent = () => current() && activeTarget(feed, nodeId, ask.recipientTarget, occurrenceId) !== undefined;
    lifetime.addEventListener("abort", releaseLease, { once: true });
    try {
      const answerLabel = `answer to "${ask.title}" (ask ${ask.id})`;
      const heading = ask.director
        ? `Director copy of operator ${answerLabel} for crew "${ask.crew}" on ${ask.machine}`
        : `Operator ${answerLabel}:`;
      const pending = input.handleClientMessage({
        type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch: 1,
        prompt: [heading, ask.answer, ask.decisionOutcome === undefined ? undefined : `Host: ${ask.decisionOutcome}`].filter((part) => part !== undefined).join("\n\n"),
        ...(ask.attachments === undefined ? {} : { attachments: ask.attachments }),
      }, ownerId, () => onLateDelivery({ ...destination, delivery: "delivered" }), undefined, lifetime, "operator", () => {
        if (targetPresent()) {
          // The chat tab takes the lease back on its next send.
          const claim = leases.claim(key, ownerId, requestId, { takeover: true });
          if (claim.type === "lease.granted") {
            epoch = claim.epoch;
            return { epoch };
          }
        }
        return { type: "error", requestId, code: "no-lease", message: "Posting pane unavailable" };
      }, undefined, () => {
        if ((lifetime.aborted || (finished && ask.attachments !== undefined)) && mayHaveTyped) {
          onLateDelivery({ ...destination, delivery: "not-delivered", deliveryReason: "Prompt refused before typing" });
        }
        mayHaveTyped = false;
      }, {
        current,
        receiptOnly: true,
        expectedTerminalId: target.agentId,
        canDispatch: targetPresent,
        sender: { kind: "operator", via: "ask" },
        beforeDispatch: () => {
          // A crash after dispatch must leave the write unconfirmed.
          const destinationKey = identity(nodeId, ask.recipientTarget) ?? JSON.stringify([nodeId, sessionId]);
          if (!saveRetryState("unconfirmed", destinationKey)) throw new Error("Ask delivery attempt changed or destination already used");
          mayHaveTyped = true;
        },
      });
      const result = await pending;
      finished = true;
      // The machine typed nothing: the answer stays saved for Retry delivery.
      if (result.type === "error" && result.inputLine !== undefined) {
        return { ...destination, delivery: "not-delivered", deliveryReason: "Input line has text",
          deliveryInputLine: { ...result.inputLine, sessionId, occurrenceId } } as const;
      }
      if (result.type === "prompt.delivered" || (ask.attachments === undefined && result.type === "prompt.accepted")) {
        return { ...destination, delivery: "delivered" } as const;
      }
      if (ask.attachments !== undefined) {
        if (mayHaveTyped) return { ...destination, delivery: "unconfirmed", deliveryReason: "Image submission unconfirmed" } as const;
        const reason = result.type === "error" && (result.code === "operator-session-required" || result.message === "This machine can't take images yet.")
          ? result.message : "Prompt refused before typing";
        return { ...destination, delivery: "not-delivered", deliveryReason: reason } as const;
      }
      return mayHaveTyped ? { ...destination, delivery: "unconfirmed" } as const
        : { ...destination, delivery: "not-delivered", deliveryReason: "Prompt refused" } as const;
    } finally {
      lifetime.removeEventListener("abort", releaseLease);
      releaseLease();
    }
  }

  return {
    onError,
    copiesCrew,
    plan(ask, designation) {
      const director = designation === null ? undefined : switches?.successor(designation.ref);
      const plan = planAnswer(feed, ask, director === undefined || designation === null ? designation : { ...designation, ref: director.ref }, copiesCrew(ask.crew));
      const copy = plan.directorDelivery;
      const sameRecipient = copy?.machine !== undefined && sameAfterSwitch(ask.machine, ask.target, copy.machine, copy.target);
      if (copy !== undefined && copy.target === undefined && designation !== null && switches?.pending(designation.ref) === true) {
        plan.directorDelivery = { ...copy, retryableDelivery: true, pendingDesignation: designation };
      }
      return { ...plan, ...(follows(ask.machine, ask.target) === undefined ? {} : { target: ask.target, delivery: "sending",
        deliveryReason: undefined, retryableDelivery: undefined }), ...(sameRecipient ? { directorDelivery: undefined } : {}) };
    },
    directorState: designation => directorStatus(feed, designation).state,
    directorCandidates() {
      const roster = directorRoster(feed);
      return roster.flatMap(agent => directorCandidate(feed, roster, agent) ?? []);
    },
    selectDirector(ref, occurrenceId) {
      const roster = directorRoster(feed);
      const agent = resolveFleetParentRef(roster, fleetParentRefFromWire(ref));
      const candidate = agent === undefined ? undefined : directorCandidate(feed, roster, agent);
      return candidate?.occurrenceId === occurrenceId ? { ref: candidate.ref, label: candidate.name } : undefined;
    },
    resolve(nodeId, pane) {
      const matches = feed.getRoster().filter(({ nodeId: node, message }) => node === nodeId && namesAgent(message, pane));
      const target = matches.length === 1 ? matches[0]?.message : undefined;
      if (target === undefined) return undefined;
      if (target.sessionId == null) return "starting";
      const bound = bindTarget(feed, nodeId, target);
      return bound && { target: bound, githubRepo: checkedRepository(target.githubRepo) };
    },
    async send(ask, lifetime, manualRetry, saveRetryState, onLateDelivery, rebind) {
      const { recipientMachine, recipientTarget: recipient, director } = ask;
      const followed = follows(recipientMachine, recipient);
      const machine = followed?.ref.node ?? recipientMachine;
      let effective = recipient;
      if (followed !== undefined) {
        const agent = resolveFleetParentRef(directorRoster(feed), fleetParentRefFromWire(followed.ref));
        const resolved = agent === undefined ? undefined : bindTarget(feed, machine, agent);
        if (resolved === undefined) return unavailableTarget(feed, machine, director, undefined, lifetime);
        effective = resolved;
      }
      const unavailable = () => unavailableTarget(feed, machine, director,
        switches?.pending(lookup(recipientMachine, recipient)) === true ? undefined : effective.occurrenceId, lifetime);
      // A queued answer is authorized for the launch recorded when it was planned.
      const imageRetry = manualRetry && ask.attachments !== undefined;
      if (followed === undefined && imageRetry) {
        const retry = imageRetryTarget(feed, machine, recipient, director);
        if ("refusal" in retry) return lifetime.aborted ? { delivery: "not-delivered" } : retry.refusal;
        effective = retry.target;
      }
      const original = effective.occurrenceId === undefined ? undefined : activeTarget(feed, machine, effective, effective.occurrenceId);
      if (original === undefined) return unavailable();
      if (!hasEmptyPromptRecognizer(original.agentKind)) {
        return { delivery: "not-delivered", deliveryReason: `Answer delivery is not supported for ${original.agentKind ?? "this agent"}` };
      }
      const recipientKey = identity(recipientMachine, recipient);
      const sameAsPosting = () => director && sameAfterSwitch(recipientMachine, recipient, ask.machine, ask.target);
      if (sameAsPosting()) return { delivery: "not-delivered", deliveryReason: "Same recipient as posting agent", retryableDelivery: false };
      const current = () => !lifetime.aborted && identity(recipientMachine, recipient) === recipientKey && !sameAsPosting()
        && activeTarget(feed, machine, effective, original.occurrenceId)?.paneId === original.paneId && rebind(currentOwner(ask.machine));
      if (!current() || !saveRetryState("sending")) return settleGone({ delivery: "not-delivered" }, unavailable);
      // Typed at once, busy or idle: the agent holds a mid-turn message and reads it when its turn ends.
      const result = await attempt({ ...ask, recipientMachine: machine, recipientTarget: effective }, original, lifetime, current, saveRetryState, onLateDelivery);
      if (result.delivery === "not-delivered" && !lifetime.aborted && identity(recipientMachine, recipient) !== recipientKey
        && saveRetryState("not-delivered")) return this.send(ask, lifetime, manualRetry, saveRetryState, onLateDelivery, rebind);
      return settleGone(result, unavailable);
    },
  };
}

/** The designated director's pane as a notice target, or undefined unless `directorStatus` finds it live. */
export function directorNoticeTarget(feed: AskFeed, designation: DirectorDesignation | null,
  roster?: ReturnType<AskFeed["getRoster"]>): Readonly<{ nodeId: string; sessionId: string; occurrenceId: string }> | undefined {
  const { target } = directorStatus(feed, designation, roster);
  return designation === null || target?.occurrenceId === undefined ? undefined
    : { nodeId: designation.ref.node, sessionId: target.sessionId, occurrenceId: target.occurrenceId };
}
