export const ORCHESTRATOR_NOT_SET = "Started, but the Orchestrator role was not saved";

/** Why a start can never be an orchestrator, in the words the command, the host and the web form share. */
export function orchestratorStartRefusal({ kind, resumed, oneShot }: Readonly<{ kind: string | undefined; resumed: boolean; oneShot: boolean }>): string | undefined {
  if (resumed) return "a resume cannot start an orchestrator";
  if (oneShot) return "a one-shot lane cannot be an orchestrator";
  return kind === "muse" ? "Muse cannot be an orchestrator" : undefined;
}
