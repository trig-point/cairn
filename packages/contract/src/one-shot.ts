import { isGroupLeader, roleForAgentName } from "./agent-role.ts";

export const ONE_SHOT_NEEDS_PARENT = "One-shot needs a parent";

/** Why a start can never be closed after its report, in the words the command, the host and the web form share. */
export function oneShotRefusal({ kind, name, managed = false, hasParent }: Readonly<{ kind: string | undefined; name: string; managed?: boolean | undefined; hasParent: boolean }>): string | undefined {
  if (kind === "muse") return "Muse lanes cannot be one-shot";
  if (managed) return "Managed lanes cannot be one-shot";
  // Auto-close leaves a group leader open, and the name alone can make one.
  if (isGroupLeader(roleForAgentName(name))) return "Orchestrators cannot be one-shot";
  return hasParent ? undefined : ONE_SHOT_NEEDS_PARENT;
}
