import { webConfig } from "../../../app/config.ts";
import type { AgentView } from "../components/AgentViewRow.tsx";

/** A start-up ask's address has to land on the terminal, and leaves the saved choice alone. */
export function openingView(search: string, saved: string | null): AgentView {
  return saved === "terminal" || new URLSearchParams(search).get("view") === "ask-terminal" ? "terminal" : "chat";
}

export function readAgentView(): AgentView {
  try {
    return openingView(window.location.search, window.localStorage.getItem(webConfig.agentViewStorageKey));
  } catch {
    return "chat";
  }
}

export function readToolCalls(): boolean {
  try {
    return window.localStorage.getItem(webConfig.agentToolCallsStorageKey) === "true";
  } catch {
    return false;
  }
}

export function saveAgentView(view: AgentView): void {
  try {
    window.localStorage.setItem(webConfig.agentViewStorageKey, view);
  } catch {
    // Storage may be blocked; the current page still keeps the choice in memory.
  }
}

export function saveToolCalls(toolCalls: boolean): void {
  try {
    window.localStorage.setItem(webConfig.agentToolCallsStorageKey, String(toolCalls));
  } catch {
    // Storage may be blocked; the current page still keeps the choice in memory.
  }
}

export function readHeaderCollapsed(): boolean {
  try {
    return window.localStorage.getItem(webConfig.agentHeaderCollapsedStorageKey) === "true";
  } catch {
    return false;
  }
}

export function saveHeaderCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(webConfig.agentHeaderCollapsedStorageKey, String(collapsed));
  } catch {
    return;
  }
}
