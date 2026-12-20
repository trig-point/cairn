import type { AgentRow, DepartedAgent } from "./model.ts";

/**
 * Which agent the page shows. A session alone can name two rows: a launch that came back on a new
 * terminal keeps its session, and so can two launches that resumed one conversation. So a row picked
 * in the rail also names its machine and launch, and only a link that knows no more (a needs-you
 * item, an older bookmark) names the session alone (CAI-2161).
 */
export interface AgentSelection {
  readonly sessionId: string;
  readonly machine?: string;
  readonly occurrenceId?: string;
  /** Names the terminal only for a row the feed gave no launch id. */
  readonly agentId?: string;
  /** A link whose row identity could not be read and must not fall back to a looser match. */
  readonly unreadable?: true;
}

export interface AgentRouteSearch {
  readonly view?: string;
  readonly node?: string;
  readonly occurrence?: string;
  readonly agent?: string;
  readonly unreadable?: true;
  /** The absolute path of a local file open over the chat, and the heading it names. */
  readonly file?: string;
  readonly fileFragment?: string;
}

/** The local file a chat route has open; it rides along when the route follows the agent to a new session. */
export type OpenFileSearch = Pick<AgentRouteSearch, "file" | "fileFragment">;

export function selectionForRow(
  row: Pick<AgentRow, "machine" | "id" | "occurrenceId"> & { readonly sessionId: string },
): AgentSelection {
  return row.occurrenceId === undefined
    ? { sessionId: row.sessionId, machine: row.machine, agentId: row.id }
    : { sessionId: row.sessionId, machine: row.machine, occurrenceId: row.occurrenceId };
}

export function rowMatchesSelection(
  row: Pick<AgentRow, "machine" | "id" | "occurrenceId" | "sessionId">,
  selection: AgentSelection,
): boolean {
  if (selection.unreadable === true || row.sessionId !== selection.sessionId) {
    return false;
  }
  if (selection.machine !== undefined && row.machine !== selection.machine) {
    return false;
  }
  if (selection.occurrenceId !== undefined) {
    return row.occurrenceId === selection.occurrenceId;
  }
  return selection.agentId === undefined || row.id === selection.agentId;
}

export function departureMatchesSelection(
  departure: Pick<DepartedAgent, "machine" | "agentId" | "occurrenceId" | "sessionId">,
  selection: AgentSelection,
): boolean {
  return rowMatchesSelection(
    {
      machine: departure.machine,
      id: departure.agentId,
      occurrenceId: departure.occurrenceId,
      sessionId: departure.sessionId,
    },
    selection,
  );
}

export function agentRouteSearch(selection: AgentSelection, view?: string, openFile: OpenFileSearch = {}): AgentRouteSearch {
  return {
    ...(view === undefined ? {} : { view }),
    ...(selection.machine === undefined ? {} : { node: selection.machine }),
    ...(selection.occurrenceId === undefined ? {} : { occurrence: selection.occurrenceId }),
    ...(selection.agentId === undefined ? {} : { agent: selection.agentId }),
    ...(openFile.file === undefined ? {} : { file: openFile.file }),
    ...(openFile.file === undefined || openFile.fileFragment === undefined ? {} : { fileFragment: openFile.fileFragment }),
  };
}

export function selectionFromRoute(sessionId: string, search: AgentRouteSearch): AgentSelection {
  if (search.unreadable === true) {
    return { sessionId, unreadable: true };
  }
  return {
    sessionId,
    ...(search.node === undefined ? {} : { machine: search.node }),
    ...(search.occurrence === undefined ? {} : { occurrenceId: search.occurrence }),
    ...(search.occurrence !== undefined || search.agent === undefined ? {} : { agentId: search.agent }),
  };
}

const rowKeys: readonly string[] = ["node", "occurrence", "agent"];

/**
 * An absent row key keeps the session-only reading older links rely on. A present key that
 * is not text marks the link unreadable, so it selects nothing rather than a looser match.
 */
export function validateAgentRouteSearch(search: Record<string, unknown>): AgentRouteSearch {
  const view = nonEmptyString(search.view);
  const node = nonEmptyString(search.node);
  const occurrence = nonEmptyString(search.occurrence);
  const agent = nonEmptyString(search.agent);
  const file = nonEmptyString(search.file);
  const fileFragment = file === undefined ? undefined : nonEmptyString(search.fileFragment);
  const unreadable = rowKeys.some((key) => key in search && nonEmptyString(search[key]) === undefined);
  return {
    ...(view === undefined ? {} : { view }),
    ...(node === undefined ? {} : { node }),
    ...(occurrence === undefined ? {} : { occurrence }),
    ...(agent === undefined ? {} : { agent }),
    ...(unreadable ? { unreadable: true as const } : {}),
    ...(file === undefined ? {} : { file }),
    ...(fileFragment === undefined ? {} : { fileFragment }),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
