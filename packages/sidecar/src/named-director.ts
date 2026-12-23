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
export type DirectorCheck = NamedDirector | Readonly<{ refused: DirectorRefusal }>;

/**
 * Enough for a visible, recorded change that the operator can undo in one step. Removal, roles, answers to asks or
 * permission prompts, permission modes, merges, credentials, spending, and writes to git or Linear need more.
 */
export function checkNamedDirector(context: RouterHandlerContext, paneId: string, { feed, identities, asks }: Ports): DirectorCheck {
  if (context.laneNodeId === undefined || !isCurrentLane(context)) return { refused: "not-signed-in-as-lane" };
  const caller = identities.resolvePaneIdentity(context.laneNodeId, paneId, feed.getRoster({ completedOnly: true }));
  if (caller === undefined) return { refused: "pane-not-found" };
  const designation = asks.readDirectorDesignation();
  if (designation === null) return { refused: "no-director-named" };
  return caller.matches(designation.ref) ? { ref: designation.ref, name: designation.label } : { refused: "not-the-director" };
}
