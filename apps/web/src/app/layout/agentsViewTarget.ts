import { pinnedOccurrenceView, type PinnedOccurrenceView } from "../../features/spawn/index.ts";
import type { FleetSnapshot, SessionAgentRow } from "../../shared/fleet/model.ts";
import { resolveAgentRoute } from "../../shared/fleet/replacement.ts";
import { agentRouteSearch, selectionForRow, type AgentSelection } from "../../shared/fleet/selection.ts";

export interface AgentsViewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The agent that Back and the Agents menu item return to: a session, or a launch with no session yet. */
export type AgentsViewTarget =
  | { readonly kind: "session"; readonly selection: AgentSelection }
  | {
    readonly kind: "starting";
    readonly machine: string;
    readonly agentId: string;
    readonly occurrenceId: string;
    readonly cairnAgentId?: string;
  };

/** `end` only when the fleet says the agent is gone; anything unsettled keeps the stored target. */
export type AgentsViewResolution =
  | { readonly kind: "keep"; readonly target: AgentsViewTarget }
  | { readonly kind: "follow"; readonly target: AgentsViewTarget }
  | { readonly kind: "end" };

const STORAGE_KEY = "cairn.agentsView";
const listeners = new Set<() => void>();

/** Per tab, so a reload keeps the agent and a new tab starts on home. */
function browserSessionStorage(): AgentsViewStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseTarget(parsed: unknown): AgentsViewTarget | null {
  if (parsed === null || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.kind === "starting") {
    const { machine, agentId, occurrenceId } = record;
    const cairnAgentId = optionalText(record.cairnAgentId);
    if (typeof machine !== "string" || typeof agentId !== "string" || typeof occurrenceId !== "string") {
      return null;
    }
    return { kind: "starting", machine, agentId, occurrenceId, ...(cairnAgentId === undefined ? {} : { cairnAgentId }) };
  }
  if (record.kind !== "session" || record.selection === null || typeof record.selection !== "object") {
    return null;
  }
  const selection = record.selection as Record<string, unknown>;
  if (typeof selection.sessionId !== "string") {
    return null;
  }
  const machine = optionalText(selection.machine);
  const occurrenceId = optionalText(selection.occurrenceId);
  const agentId = optionalText(selection.agentId);
  return {
    kind: "session",
    selection: {
      sessionId: selection.sessionId,
      ...(machine === undefined ? {} : { machine }),
      ...(occurrenceId === undefined ? {} : { occurrenceId }),
      ...(agentId === undefined ? {} : { agentId }),
    },
  };
}

export function readRememberedAgent(storage = browserSessionStorage()): AgentsViewTarget | null {
  try {
    return parseTarget(JSON.parse(storage?.getItem(STORAGE_KEY) ?? "null"));
  } catch {
    return null;
  }
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

/** Mounted links re-read on every write in this tab, not only on the next fleet event. */
export function subscribeRememberedAgent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function rememberAgent(target: AgentsViewTarget, storage = browserSessionStorage()): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(target));
  } catch {
    // Without storage, Back goes home.
  }
  notifyListeners();
}

export function forgetRememberedAgent(storage = browserSessionStorage()): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    // Without storage, nothing is remembered.
  }
  notifyListeners();
}

/** A machine's roster is settled only while both the socket and that machine's own feed are live. */
function rosterSettled(snapshot: FleetSnapshot, machine: string | undefined): boolean {
  return snapshot.transport.state === "live"
    && machine !== undefined
    && snapshot.feeds.some((feed) => feed.machine === machine && feed.feed === "live" && feed.rosterComplete !== false);
}

function notFound(target: AgentsViewTarget, snapshot: FleetSnapshot, machine: string | undefined): AgentsViewResolution {
  return rosterSettled(snapshot, machine) ? { kind: "end" } : { kind: "keep", target };
}

/** Resolves the stored target with the agent page's own resolvers, so Back lands where that page would. */
export function resolveAgentsViewTarget(
  target: AgentsViewTarget,
  snapshot: FleetSnapshot | undefined,
): AgentsViewResolution {
  if (snapshot === undefined) {
    return { kind: "keep", target };
  }
  if (target.kind === "session") {
    const route = resolveAgentRoute(snapshot, target.selection);
    switch (route.kind) {
      case "agent":
        return route.followed
          ? { kind: "follow", target: { kind: "session", selection: selectionForRow(route.agent) } }
          : { kind: "keep", target };
      case "changing":
        return { kind: "keep", target };
      case "departed":
        return { kind: "end" };
      case "not-found":
        return notFound(target, snapshot, target.selection.machine);
    }
  }
  const view = pinnedOccurrenceView(snapshot, target.machine, target.agentId, target.occurrenceId, target.cairnAgentId);
  switch (view.kind) {
    case "starting":
      return { kind: "keep", target };
    case "session":
      return {
        kind: "follow",
        target: {
          kind: "session",
          selection: { sessionId: view.sessionId, machine: target.machine, occurrenceId: view.occurrenceId ?? target.occurrenceId },
        },
      };
    case "departed":
      return { kind: "end" };
    case "waiting":
      return notFound(target, snapshot, target.machine);
  }
}

/** Stores what the resolver decided: a successor replaces the target, and an end clears it for good. */
export function settleRememberedAgent(
  snapshot: FleetSnapshot | undefined,
  storage = browserSessionStorage(),
): AgentsViewTarget | null {
  const remembered = readRememberedAgent(storage);
  if (remembered === null) {
    return null;
  }
  const resolution = resolveAgentsViewTarget(remembered, snapshot);
  if (resolution.kind === "end") {
    forgetRememberedAgent(storage);
    return null;
  }
  if (resolution.kind === "follow") {
    rememberAgent(resolution.target, storage);
  }
  return resolution.target;
}

/** The session page records the agent it resolved; a legacy overview link only redirects home. */
export function sessionAgentsViewTarget(agent: SessionAgentRow | null, redirecting: boolean): AgentsViewTarget | null {
  return agent === null || redirecting ? null : { kind: "session", selection: selectionForRow(agent) };
}

/** The pre-session page records its launch only while the fleet lists it with no session yet. */
export function startingAgentsViewTarget(view: PinnedOccurrenceView, cairnAgentId?: string): AgentsViewTarget | null {
  if (view.kind !== "starting" || view.agent.occurrenceId === undefined) {
    return null;
  }
  return {
    kind: "starting",
    machine: view.agent.machine,
    agentId: view.agent.id,
    occurrenceId: view.agent.occurrenceId,
    ...(cairnAgentId === undefined ? {} : { cairnAgentId }),
  };
}

/** The plain href for chrome rendered without a router, keeping the agent's machine and launch. */
export function agentsViewHref(target: AgentsViewTarget | null): string {
  if (target === null) {
    return "/";
  }
  if (target.kind === "starting") {
    const query = new URLSearchParams({
      occurrence: target.occurrenceId,
      ...(target.cairnAgentId === undefined ? {} : { cairnAgent: target.cairnAgentId }),
    });
    return `/agents/on/${encodeURIComponent(target.machine)}/${encodeURIComponent(target.agentId)}?${query.toString()}`;
  }
  const search = Object.entries(agentRouteSearch(target.selection))
    .filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const query = new URLSearchParams(search).toString();
  const path = `/agents/${encodeURIComponent(target.selection.sessionId)}`;
  return query.length === 0 ? path : `${path}?${query}`;
}
