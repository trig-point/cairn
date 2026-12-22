import type { TerminalClient } from "../../shared/fleet/terminals.ts";

export type TerminalDraft = Readonly<{ nodeId: string; workingDirectory: string; label: string }>;

/**
 * One ID per attempt: the sidecar answers a known ID with the terminal it already has, so a retry
 * after a lost reply opens no second one. Changed fields or a confirmed open start a new attempt.
 */
export function createTerminalAttempt(client: Pick<TerminalClient, "open" | "subscribe" | "view">, newId: () => string = () => crypto.randomUUID()) {
  let attempt: Readonly<{ id: string; fields: string; label: string }> | undefined;
  return {
    /** A lost or pending reply leaves the attempt open; the list showing its ID open ends it. */
    watch(onOpened: (label: string) => void): () => void {
      return client.subscribe(() => {
        const current = attempt;
        if (current === undefined || !client.view()?.terminals.some((row) => row.id === current.id && row.state === "open")) return;
        attempt = undefined;
        onOpened(current.label);
      });
    },
    async open({ nodeId, workingDirectory, label }: TerminalDraft): Promise<string | null> {
      const request = { nodeId, workingDirectory: workingDirectory.trim(), ...(label.trim() === "" ? {} : { label: label.trim() }) };
      const fields = JSON.stringify(request);
      if (attempt?.fields !== fields) attempt = { id: newId(), fields, label: label.trim() };
      const current = attempt;
      const problem = await client.open({ id: current.id, ...request });
      // The list may have ended this attempt already, which outranks a reply that was lost.
      if (attempt !== current) return null;
      if (problem === null) attempt = undefined;
      return problem;
    },
  };
}
