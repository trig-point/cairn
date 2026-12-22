import type { TerminalClient } from "../../shared/fleet/terminals.ts";

export type TerminalDraft = Readonly<{ nodeId: string; workingDirectory: string; label: string }>;

/**
 * One ID per attempt: the sidecar answers a known ID with the terminal it already has, so a retry
 * after a lost reply opens no second one. Changed fields or a confirmed open start a new attempt.
 */
export function createTerminalAttempt(client: Pick<TerminalClient, "open">, newId: () => string = () => crypto.randomUUID()) {
  let attempt: Readonly<{ id: string; fields: string }> | undefined;
  return {
    async open({ nodeId, workingDirectory, label }: TerminalDraft): Promise<string | null> {
      const request = { nodeId, workingDirectory: workingDirectory.trim(), ...(label.trim() === "" ? {} : { label: label.trim() }) };
      const fields = JSON.stringify(request);
      if (attempt?.fields !== fields) attempt = { id: newId(), fields };
      const current = attempt;
      const problem = await client.open({ id: current.id, ...request });
      if (problem === null && attempt === current) attempt = undefined;
      return problem;
    },
  };
}
