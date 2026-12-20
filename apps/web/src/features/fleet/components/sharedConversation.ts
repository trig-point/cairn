import type { AgentRow } from "../types.js";

export function sharedConversationRowKey(row: Pick<AgentRow, "machine" | "id">): string {
  return `${row.machine}\u0000${row.id}`;
}

/**
 * A label for every row whose session is shared by another live row on the same machine, as after
 * `claude --resume` in a second pane: two processes writing to one conversation.
 */
export function sharedConversationLabels(
  rows: readonly Pick<AgentRow, "machine" | "id" | "name" | "sessionId" | "isParentStub">[],
): ReadonlyMap<string, string> {
  const rowsBySession = new Map<string, typeof rows[number][]>();
  for (const row of rows) {
    if (row.sessionId === null || row.isParentStub === true) {
      continue;
    }
    const sessionKey = `${row.machine}\u0000${row.sessionId}`;
    rowsBySession.set(sessionKey, [...(rowsBySession.get(sessionKey) ?? []), row]);
  }
  const labels = new Map<string, string>();
  for (const sharers of rowsBySession.values()) {
    if (sharers.length < 2) {
      continue;
    }
    for (const row of sharers) {
      const otherNames = sharers.filter((other) => other !== row).map((other) => other.name);
      labels.set(sharedConversationRowKey(row), `same conversation as ${otherNames.join(", ")}`);
    }
  }
  return labels;
}
