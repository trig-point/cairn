import { normalizeRepositoryKey } from "@cairn/contract";
import type { CrewChange, CrewHolders, DirectorCrewStore } from "./directed-crews.ts";
import { agentRefs } from "./director-role.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { checkNamedDirector, type DirectorRefusal } from "./named-director.ts";
import type { DirectorDesignation } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { toGroupable, type SenderIdentityStore } from "./sender-identity.ts";

const REFUSALS: Readonly<Record<DirectorRefusal, string>> = {
  "not-signed-in-as-lane": "only an agent can do this",
  "pane-not-found": "your pane does not hold exactly one agent",
  "no-director-named": "no director is named on the Operator asks page",
  "not-the-director": "only the director named on the Operator asks page can do this",
};
const TICK = "the operator can still tick the crew";

type Options = Readonly<{
  feed: Pick<FeedConsumer, "getRoster">;
  identities: Pick<SenderIdentityStore, "resolvePaneIdentity" | "roleForRef" | "startedByDirector">;
  asks: Readonly<{ readDirectorDesignation(): DirectorDesignation | null; directorCrews(): DirectorCrewStore | undefined }>;
  /** The crew of a machine in the fleet registry, if it has one. */
  crewFor: (nodeId: string) => string | undefined;
  onError: (error: Error) => void;
}>;

const refused = (reason: string): CrewChange => ({ outcome: "refused", reason });

/** The live agents that hold a name, as the refs a role or a crew can be stored under. */
export function crewHolders(feed: Pick<FeedConsumer, "getRoster">): CrewHolders {
  return name => feed.getRoster({ completedOnly: true })
    .filter(({ message }) => (message.agentName ?? message.restoredName) === name)
    .map(entry => agentRefs(toGroupable(entry)));
}

/** `director.crew.request`: the named director adds a crew it started to the ones it directs, or takes its own add back. */
export function directorCrewDisposition(options: Options): RouterDispositionTable["director.crew.request"] {
  function add(store: DirectorCrewStore, name: string, by: string | null, directorNode: string): CrewChange {
    const [target, ...others] = options.feed.getRoster({ completedOnly: true })
      .filter(({ message }) => (message.agentName ?? message.restoredName) === name);
    if (target === undefined) return refused("no live agent has this name");
    if (others.length > 0) return refused("more than one live agent has this name");
    const crew = options.crewFor(target.nodeId);
    if (crew !== undefined && crew !== options.crewFor(directorNode)) return refused("the agent's machine belongs to another crew");
    const { cairnAgentId, cairnAgentIdStatus, githubRepo } = target.message;
    const repository = githubRepo === undefined ? undefined : normalizeRepositoryKey(githubRepo);
    if (repository === undefined) return refused(`the agent has no verified repository; ${TICK}`);
    if (!store.repositories().includes(repository)) return refused(`${repository} is not on the repository list; ${TICK}`);
    if (cairnAgentId == null || cairnAgentIdStatus === "unproven" || cairnAgentIdStatus === "store-unreadable") {
      return refused("the agent's ID is not confirmed yet, try again");
    }
    const refs = agentRefs(toGroupable(target));
    const role = refs.map(ref => options.identities.roleForRef(ref, { explicitOnly: true })).find(found => found !== undefined);
    if (role !== "orchestrator") return refused("the agent does not have the role Orchestrator");
    if (!options.identities.startedByDirector(target.nodeId, cairnAgentId)) return refused("the director did not start this agent");
    return store.add(name, by, refs);
  }

  function change(context: RouterHandlerContext, paneId: string, action: "add" | "remove", name: string): CrewChange {
    const director = checkNamedDirector(context, paneId, options);
    if ("refused" in director) return refused(REFUSALS[director.refused]);
    const store = options.asks.directorCrews();
    if (store === undefined) return refused("the crew list is unavailable");
    return action === "add" ? add(store, name, director.name, director.ref.node) : store.remove(name);
  }

  return { kind: "handler", handle({ requestId, paneId, operation }, context) {
    let answer: CrewChange;
    try {
      answer = change(context, paneId, operation.action, operation.crew);
    } catch (error: unknown) {
      options.onError(new Error("A director's crew change failed", { cause: error }));
      answer = refused("the crew list could not be saved");
    }
    context.send({ type: "director.crew.result", requestId, ...answer });
  } };
}
