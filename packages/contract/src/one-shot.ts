export const ONE_SHOT_NEEDS_PARENT = "One-shot needs a parent";

/** Why a start can never be closed after its report, in the words the command, the host and the web form share. */
export function oneShotRefusal({ kind, managed = false, hasParent }: Readonly<{ kind: string | undefined; managed?: boolean | undefined; hasParent: boolean }>): string | undefined {
  if (kind === "muse") return "Muse lanes cannot be one-shot";
  if (managed) return "Managed lanes cannot be one-shot";
  return hasParent ? undefined : ONE_SHOT_NEEDS_PARENT;
}
