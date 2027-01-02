import type { RawFeedEvent } from "@cairn/contract/fleet";
import type { ListedPane } from "@cairn/herdr-client";
import type { AgentTestRecordedIds } from "./journal.ts";

function hasIds(ids: AgentTestRecordedIds): boolean {
  return ids.paneIds.size > 0 || ids.terminalIds.size > 0 || ids.workspaceIds.size > 0;
}

/** Matches only by recorded pane, terminal, or workspace IDs, never by workspace label prefix. */
export function isAgentTestPane(
  ids: AgentTestRecordedIds,
  target: Readonly<{ paneId?: string | undefined; terminalId?: string | undefined; workspaceId?: string | undefined }>,
): boolean {
  return (target.paneId !== undefined && ids.paneIds.has(target.paneId))
    || (target.terminalId !== undefined && ids.terminalIds.has(target.terminalId))
    || (target.workspaceId !== undefined && ids.workspaceIds.has(target.workspaceId));
}

/** Strips recorded agent-test panes from lists and drops their single-pane events before any feed reader sees them. */
export function filterAgentTestFeedEvent(event: RawFeedEvent, ids: AgentTestRecordedIds): RawFeedEvent | undefined {
  if (!hasIds(ids)) return event;
  if (event.event === "agent.list") {
    const agents = event.agents.filter((agent) =>
      !isAgentTestPane(ids, { paneId: agent.pane_id, terminalId: agent.terminal_id, workspaceId: agent.workspace_id }));
    const switches = event.open_switches?.filter((entry) =>
      !isAgentTestPane(ids, { paneId: entry.pane_id, terminalId: entry.terminal_id }));
    return { ...event, agents, ...(switches === undefined ? {} : { open_switches: switches }) };
  }
  if (event.event !== "subscription.started") {
    return isAgentTestPane(ids, { paneId: event.data.pane_id, workspaceId: event.data.workspace_id }) ? undefined : event;
  }
  return event;
}

export function filterAgentTestPanes(panes: readonly ListedPane[] | undefined, ids: AgentTestRecordedIds): readonly ListedPane[] | undefined {
  if (panes === undefined || !hasIds(ids)) return panes;
  return panes.filter((pane) => !isAgentTestPane(ids, { paneId: pane.paneId, terminalId: pane.terminalId, workspaceId: pane.workspaceId }));
}
