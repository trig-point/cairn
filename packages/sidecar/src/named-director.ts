import type { FeedConsumer } from "./feed/index.ts";
import { isCurrentLane, type DirectorDesignation } from "./operator-asks.ts";
import type { RouterHandlerContext } from "./router/router.ts";
import type { SenderIdentityStore } from "./sender-identity.ts";

type Ports = Readonly<{
  feed: Pick<FeedConsumer, "getRoster">;
  identities: Pick<SenderIdentityStore, "resolvePaneIdentity">;
  asks: Readonly<{ readDirectorDesignation(): DirectorDesignation | null }>;
}>;
/** `name` is the one saved when the operator named the director. */
export type NamedDirector = Readonly<{ ref: DirectorDesignation["ref"]; name: string | null }>;
export type DirectorRefusal = "not-signed-in-as-lane" | "pane-not-found" | "no-director-named" | "not-the-director";

/** Said to an agent that asked for something only the named director may do. */
export const DIRECTOR_REFUSALS: Readonly<Record<DirectorRefusal, string>> = {
  "not-signed-in-as-lane": "only an agent can do this",
  "pane-not-found": "your pane does not hold exactly one agent",
  "no-director-named": "no director is named on the Operator asks page",
  "not-the-director": "only the director named on the Operator asks page can do this",
};
export type DirectorCheck = NamedDirector | Readonly<{ refused: DirectorRefusal }>;

/** Whether the pane holds the director the operator named. The caller has proven which machine asks. */
export function matchNamedDirector(nodeId: string, paneId: string, { feed, identities, asks }: Ports): DirectorCheck {
  const caller = identities.resolvePaneIdentity(nodeId, paneId, feed.getRoster({ completedOnly: true }));
  if (caller === undefined) return { refused: "pane-not-found" };
  const designation = asks.readDirectorDesignation();
  if (designation === null) return { refused: "no-director-named" };
  return caller.matches(designation.ref) ? { ref: designation.ref, name: designation.label } : { refused: "not-the-director" };
}

/**
 * Enough for a visible, recorded change that the operator can undo in one step. Its one role write stays inside that:
 * only Orchestrator, never its own, and the operator's choice wins. Removal, other roles, answers to asks or permission
 * prompts, permission modes, merges, credentials, spending, and writes to git or Linear need more.
 */
export function checkNamedDirector(context: RouterHandlerContext, paneId: string, ports: Ports): DirectorCheck {
  if (context.laneNodeId === undefined || !isCurrentLane(context)) return { refused: "not-signed-in-as-lane" };
  return matchNamedDirector(context.laneNodeId, paneId, ports);
}
