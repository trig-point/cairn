import type { RawAgentSnapshot, RawFeedEvent } from "@cairn/contract/fleet";
import type { AgentIdentityRecord, AgentIdentityStoreRead } from "../../src/agent-identities.ts";

export const BYPASS_AGENT_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
export const BYPASS_SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
export const BYPASS_LAUNCH_PROCESS = { pid: 4242, startedAtMs: Date.UTC(2026, 9, 7, 6, 30, 1) };

export function bypassRecord(extra: Partial<AgentIdentityRecord> = {}): AgentIdentityRecord {
  return {
    cairnAgentId: BYPASS_AGENT_ID,
    herdrSession: "default",
    agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: BYPASS_SESSION },
    launchPaneId: "w1:p1",
    launchTerminalId: "term-1",
    permissionMode: "bypass",
    ...extra,
  };
}

export function defaultRecord(extra: Partial<AgentIdentityRecord> = {}): AgentIdentityRecord {
  const launched = Object.entries(bypassRecord()).filter(([key]) => key !== "permissionMode");
  return { ...Object.fromEntries(launched) as AgentIdentityRecord, ...extra };
}

export function bypassStore(records: readonly AgentIdentityRecord[] = [bypassRecord()]): AgentIdentityStoreRead {
  return { kind: "ok", records };
}

export function agentSnapshot(terminal: string, pane: string, session: string | undefined): RawAgentSnapshot {
  return {
    terminal_id: terminal,
    pane_id: pane,
    workspace_id: "w1",
    agent_status: "idle",
    agent: "claude",
    name: "lane",
    ...(session === undefined ? {} : { agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: session } }),
  };
}

export function agentList(...agents: RawAgentSnapshot[]): RawFeedEvent {
  return { event: "agent.list", agents };
}

export function paneProcessInfo(pid: number | undefined) {
  return { shell_pid: 42, foreground_process_group_id: pid, foreground_processes: [{ pid, name: "claude" }] };
}
