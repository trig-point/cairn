import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { fleetParentRefFromWire, fleetParentRefKey, stableAgentRef, type AgentSpawnedMessage, type FleetResolvableAgent, type ServerMessage } from "@cairn/contract";
import type { FeedConsumer } from "./feed/index.ts";
import type { AttributedAgentStateMessage } from "./feed/types.ts";
import { checkNamedDirector, matchNamedDirector, DIRECTOR_REFUSALS } from "./named-director.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { toGroupable, type AgentRoleRef, type RoleChangeEvent, type RoleSetter, type SenderIdentityStore } from "./sender-identity.ts";
import type { DirectorStarts } from "./spawn-relay.ts";

const OPERATOR_SET = "the operator set this role";

type Answer = Readonly<{ outcome: "done" | "refused"; reason?: string }>;
const refused = (reason: string): Answer => ({ outcome: "refused", reason });

type Options = Readonly<{
  feed: Pick<FeedConsumer, "getRoster">;
  identities: Pick<SenderIdentityStore, "resolvePaneIdentity" | "setDirectorRole" | "setDirectorRoleWithPrevious" | "clearDirectorRole" | "recordDirectorStart">;
  asks: Readonly<{ readDirectorDesignation(): DirectorDesignation | null }>;
  /** Shows the open pages a role that was written here. */
  published: () => void;
  onRoleChanged?: ((event: RoleChangeEvent) => void) | undefined;
  onError: (error: Error) => void;
}>;

/** Every ref a role can be stored under, the one read now first: an agent may get its Cairn ID after a role. */
export function agentRefs(agent: FleetResolvableAgent): AgentRoleRef[] {
  const refs = [stableAgentRef(agent), stableAgentRef({ ...agent, cairnAgentIdStatus: undefined })];
  return refs.filter((ref, index): ref is AgentRoleRef => ref !== undefined && (index === 0 || ref.kind !== refs[0]?.kind));
}

const keyOf = (ref: AgentRoleRef) => fleetParentRefKey(fleetParentRefFromWire(ref));

function publish({ published, onError }: Options): void {
  try { published(); }
  catch (error: unknown) { onError(new Error("A director's role was saved but open pages were not told", { cause: error })); }
}

function notifyRoleChanged({ onRoleChanged, onError }: Options, event: RoleChangeEvent): void {
  try { onRoleChanged?.(event); }
  catch (error: unknown) { onError(new Error("A director's role was saved but the role guide notice failed", { cause: error })); }
}

export function directorStarts(options: Options): DirectorStarts {
  return {
    check(nodeId, paneId) {
      try {
        const found = matchNamedDirector(nodeId, paneId, options);
        return "refused" in found ? { refused: DIRECTOR_REFUSALS[found.refused] } : found;
      } catch (error: unknown) {
        options.onError(new Error("The director could not be read for a start", { cause: error }));
        return { refused: "the director could not be read" };
      }
    },
    record({ nodeId, occurrenceId, cairnAgentId, cairnAgentIdStatus }, director, orchestrator) {
      const notSet = orchestrator ? "not-set" : undefined;
      // The relay's answer can carry a terminal ID where the Cairn ID is missing, so only a recorded one is kept.
      if (cairnAgentIdStatus !== "recorded" || cairnAgentId === undefined) {
        if (orchestrator) options.onError(new Error(`The new orchestrator on ${nodeId} has no recorded ${PRODUCT_NAME} ID, so its role is not set`));
        return notSet;
      }
      try {
        options.identities.recordDirectorStart(nodeId, cairnAgentId, director);
        if (!orchestrator) return undefined;
        const listed = options.feed.getRoster({ completedOnly: true })
          .find(entry => entry.nodeId === nodeId && entry.message.occurrenceId === occurrenceId);
        const own: AgentRoleRef = { kind: "cairn", node: nodeId, value: cairnAgentId };
        const others = listed === undefined ? [] : agentRefs(toGroupable(listed)).filter(ref => keyOf(ref) !== keyOf(own));
        if (!options.identities.setDirectorRole([own, ...others], director)) return "not-set";
      } catch (error: unknown) {
        options.onError(new Error("The director's start was not recorded", { cause: error }));
        return notSet;
      }
      publish(options);
      return "set";
    },
  };
}

/** `director.role.request`: the named director gives a running agent the role Orchestrator, or takes its own back. */
export function directorRoleDisposition(options: Options): RouterDispositionTable["director.role.request"] {
  function write(context: RouterHandlerContext, paneId: string, action: "set" | "clear", nodeId: string, occurrenceId: string): Answer {
    const director = checkNamedDirector(context, paneId, options);
    if ("refused" in director) return refused(DIRECTOR_REFUSALS[director.refused]);
    const roster = options.feed.getRoster({ completedOnly: true });
    const target = roster.find(entry => entry.nodeId === nodeId && entry.message.occurrenceId === occurrenceId);
    if (target === undefined) return refused("no such agent");
    const [first, ...rest] = agentRefs(toGroupable(target));
    if (first === undefined) return refused("the agent has no session yet");
    const refs = [first, ...rest] as const;
    const caller = roster.find(entry => entry.nodeId === context.laneNodeId && entry.message.paneId === paneId);
    const own = new Set([director.ref, ...(caller === undefined ? [] : agentRefs(toGroupable(caller)))].map(keyOf));
    if (refs.some(ref => own.has(keyOf(ref)))) return refused("the director cannot set its own role");
    // Until the ID is confirmed, a role the operator stored under it cannot be found.
    const { cairnAgentIdStatus } = target.message;
    if (action === "set" && (cairnAgentIdStatus === "unproven" || cairnAgentIdStatus === "store-unreadable")) {
      return refused("the agent's ID is not confirmed yet, try again");
    }
    if (action === "set") {
      const saved = options.identities.setDirectorRoleWithPrevious(refs, director);
      if (!saved.written) return refused(OPERATOR_SET);
      publish(options);
      notifyRoleChanged(options, { refs, previousRole: saved.previousRole, effectiveRole: "orchestrator", explicitChoice: true, agent: target });
      return { outcome: "done" };
    }
    const cleared = options.identities.clearDirectorRole(refs);
    if (cleared === "operator-set") return refused(OPERATOR_SET);
    if (cleared === "none") return { outcome: "done", reason: "no role to take back" };
    publish(options);
    notifyRoleChanged(options, { refs, previousRole: undefined, effectiveRole: undefined, explicitChoice: false, agent: target });
    return { outcome: "done" };
  }
  return { kind: "handler", handle({ requestId, paneId, operation }, context) {
    let answer: Answer;
    try {
      answer = write(context, paneId, operation.action, operation.nodeId, operation.occurrenceId);
    } catch (error: unknown) {
      options.onError(new Error("A director's role change failed", { cause: error }));
      answer = refused("the role could not be saved");
    }
    context.send({ type: "director.role.result", requestId, ...answer });
  } };
}

type StartRoleOptions = Readonly<{
  feed: Pick<FeedConsumer, "getRoster">;
  identities: Pick<SenderIdentityStore, "setRole" | "roleForRef">;
  published: () => void;
  onError: (error: Error) => void;
}>;

type StartedFacts = Pick<AgentSpawnedMessage, "nodeId" | "occurrenceId" | "cairnAgentId" | "cairnAgentIdStatus">;

/** The role the operator chose for one start: written by the start alone, and reported from what the store holds. */
export function operatorStartRole({ feed, identities, published, onError }: StartRoleOptions) {
  let failed = false;
  // The conversation is used only where the Cairn ID is not recorded: a row under both outlives the operator's next change.
  const refOf = ({ nodeId, occurrenceId, cairnAgentId, cairnAgentIdStatus }: StartedFacts): AgentRoleRef | undefined => {
    if (cairnAgentIdStatus === "recorded" && cairnAgentId !== undefined) return { kind: "cairn", node: nodeId, value: cairnAgentId };
    const listed = feed.getRoster({ completedOnly: true })
      .find(entry => entry.nodeId === nodeId && entry.message.occurrenceId === occurrenceId);
    return listed === undefined ? undefined : stableAgentRef({ ...toGroupable(listed), cairnAgentIdStatus: undefined });
  };
  const saved = (ref: AgentRoleRef) => identities.roleForRef(ref, { explicitOnly: true }) !== undefined;
  const notSaved = "The role chosen for a new agent was not saved";
  const write = (ref: AgentRoleRef) => {
    if (saved(ref)) return;
    identities.setRole(ref, "orchestrator");
    try { published(); }
    catch (error: unknown) { onError(new Error("A new agent's role was saved but open pages were not told", { cause: error })); }
  };
  const missing = (facts: StartedFacts): boolean => {
    try {
      const ref = refOf(facts);
      return ref === undefined || !saved(ref);
    } catch (error: unknown) {
      onError(new Error("The role chosen for a new agent could not be read", { cause: error }));
      return true;
    }
  };
  return {
    minted: (nodeId: string, cairnAgentId: string): void => {
      try { write({ kind: "cairn", node: nodeId, value: cairnAgentId }); }
      catch (error: unknown) {
        failed = true;
        onError(new Error(notSaved, { cause: error }));
      }
    },
    started: (spawned: AgentSpawnedMessage): void => {
      try {
        const ref = refOf(spawned);
        if (ref !== undefined) write(ref);
        else onError(new Error(`The new orchestrator on ${spawned.nodeId} has no recorded ${PRODUCT_NAME} ID and no conversation, so its role is not set`));
      } catch (error: unknown) {
        failed = true;
        onError(new Error(notSaved, { cause: error }));
      }
    },
    answered: (reply: ServerMessage): ServerMessage => {
      // A pending reply names no agent, so only this request's own failed write can speak for it.
      if (reply.type === "agent.spawn.pending") return failed ? { ...reply, orchestratorRole: "not-set" } : reply;
      if (reply.type === "agent.spawned") return reply.orchestratorRole === "not-set" || !missing(reply) ? reply : { ...reply, orchestratorRole: "not-set" };
      if (reply.type !== "agent.spawn.placement" || reply.result === undefined) return reply;
      return reply.orchestratorRole === "not-set" || !missing(reply.result) ? reply : { ...reply, orchestratorRole: "not-set" };
    },
  };
}

export type BoardOrchestratorRoleOutcome = Readonly<{ roleMissing?: true }>;

/** Saves Orchestrator for a uniquely named running agent with no stored role; otherwise returns roleMissing. */
export function createBoardOrchestratorRoleHandler(options: Readonly<{
  identities: Pick<SenderIdentityStore, "effectiveStoredRole" | "setOrchestratorRoleIfUnset">;
  published: () => void;
  onRoleChanged?: ((event: RoleChangeEvent) => void) | undefined;
  diagnostics: (message: string) => void;
}>) {
  const notify = (event: RoleChangeEvent): void => {
    try { options.onRoleChanged?.(event); }
    catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      options.diagnostics(`Board orchestrator role guide notice failed: ${detail}`);
    }
  };
  return (agent: AttributedAgentStateMessage, changed: boolean, director?: RoleSetter): BoardOrchestratorRoleOutcome => {
    try {
      const { cairnAgentIdStatus } = agent.message;
      if (cairnAgentIdStatus === "unproven" || cairnAgentIdStatus === "store-unreadable") {
        if (changed) {
          options.diagnostics(`Board orchestrator role for ${agent.message.name} on ${agent.nodeId} not saved: agent ID is not confirmed yet.`);
        }
        return { roleMissing: true };
      }
      const [first, ...rest] = agentRefs(toGroupable(agent));
      if (first === undefined) {
        if (changed) {
          options.diagnostics(`Board orchestrator role for ${agent.message.name} on ${agent.nodeId} not saved: agent has no session yet.`);
        }
        return { roleMissing: true };
      }
      const refs = [first, ...rest] as const;
      const saved = options.identities.setOrchestratorRoleIfUnset(refs, director);
      if (saved.outcome === "existing") {
        if (saved.role === "orchestrator") {
          notify({ refs, previousRole: "orchestrator", effectiveRole: "orchestrator", explicitChoice: true, agent });
          return {};
        }
        return { roleMissing: true };
      }
      try { options.published(); }
      catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        options.diagnostics(`Board orchestrator role was saved but open pages were not told: ${detail}`);
      }
      notify({ refs, previousRole: undefined, effectiveRole: "orchestrator", explicitChoice: false, agent });
      return {};
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      options.diagnostics(`Board orchestrator role update failed: ${detail}`);
      return { roleMissing: true };
    }
  };
}
