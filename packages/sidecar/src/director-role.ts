import { fleetParentRefFromWire, fleetParentRefKey, stableAgentRef, type FleetResolvableAgent, type ServerMessage } from "@cairn/contract";
import type { FeedConsumer } from "./feed/index.ts";
import { checkNamedDirector, matchNamedDirector, DIRECTOR_REFUSALS } from "./named-director.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { toGroupable, type AgentRoleRef, type SenderIdentityStore } from "./sender-identity.ts";
import type { DirectorStarts } from "./spawn-relay.ts";

const OPERATOR_SET = "the operator set this role";

type Answer = Readonly<{ outcome: "done" | "refused"; reason?: string }>;
const refused = (reason: string): Answer => ({ outcome: "refused", reason });

type Options = Readonly<{
  feed: Pick<FeedConsumer, "getRoster">;
  identities: Pick<SenderIdentityStore, "resolvePaneIdentity" | "setDirectorRole" | "clearDirectorRole" | "recordDirectorStart">;
  asks: Readonly<{ readDirectorDesignation(): DirectorDesignation | null }>;
  /** Shows the open pages a role that was written here. */
  published: () => void;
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
        if (orchestrator) options.onError(new Error(`The new orchestrator on ${nodeId} has no recorded Cairn ID, so its role is not set`));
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
      if (!options.identities.setDirectorRole(refs, director)) return refused(OPERATOR_SET);
    } else {
      const cleared = options.identities.clearDirectorRole(refs);
      if (cleared === "operator-set") return refused(OPERATOR_SET);
      if (cleared === "none") return { outcome: "done", reason: "no role to take back" };
    }
    publish(options);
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
  identities: Pick<SenderIdentityStore, "setRole">;
  published: () => void;
  onError: (error: Error) => void;
}>;

/** The role the operator chose for one start, as their own write. */
export function operatorStartRole({ feed, identities, published, onError }: StartRoleOptions) {
  let failed = false;
  const store = (refs: readonly AgentRoleRef[]) => {
    try {
      for (const ref of refs) identities.setRole(ref, "orchestrator");
      published();
    } catch (error: unknown) {
      failed = true;
      onError(new Error("The role chosen for a new agent was not saved", { cause: error }));
    }
  };
  return {
    minted: (nodeId: string, cairnAgentId: string): void => {
      store([{ kind: "cairn", node: nodeId, value: cairnAgentId }]);
    },
    /** An agent listed without a recorded Cairn ID is looked up under its other ref too. */
    answered: (reply: ServerMessage): ServerMessage => {
      if (reply.type !== "agent.spawned" && reply.type !== "agent.spawn.pending") return reply;
      if (reply.type === "agent.spawned") {
        const listed = feed.getRoster({ completedOnly: true })
          .find(entry => entry.nodeId === reply.nodeId && entry.message.occurrenceId === reply.occurrenceId);
        if (listed !== undefined) store(agentRefs(toGroupable(listed)));
      }
      return failed ? { ...reply, orchestratorRole: "not-set" } : reply;
    },
  };
}
