import type { AgentSwitch, AgentSwitchActionPayload, AgentSwitchActionResult, RawAgentSnapshot } from "@cairn/contract/fleet";

import type { AgentIdentityRecord, ProcessIdentity, SavedSwitch } from "./agent-identities.ts";
import type { AgentIdentityPort } from "./actions/executor.ts";
import { agentProcessId, harnessArgv } from "./launch-readback.ts";

/** How long the checked process may stay alive before the switch is given up. */
export const SWITCH_STOP_DEADLINE_MS = 15 * 60_000;

export type AgentSwitchDependencies = Readonly<{
  identities: AgentIdentityPort;
  listAgents(): Promise<readonly RawAgentSnapshot[]>;
  processInfo(paneId: string): Promise<unknown>;
  readBirth(pid: number): Promise<ProcessIdentity | undefined>;
  nowMs(): number;
  newAgentId(): string;
  allowBypass: boolean;
  refuse(code: "unsupported-action" | "not-found" | "busy" | "launch-precondition-failed", words: string): Error;
}>;

/** What a row may show: nothing the machine needs for itself. */
export function shownSwitch({ id, permissionMode, state, reason, detail }: SavedSwitch): AgentSwitch {
  return { id, permissionMode, state, ...(reason === undefined ? {} : { reason }), ...(detail === undefined ? {} : { detail }) };
}

export async function runAgentSwitch(payload: AgentSwitchActionPayload, deps: AgentSwitchDependencies): Promise<AgentSwitchActionResult> {
  const { identities, refuse } = deps;
  const { saveSwitch, cancelSwitch } = identities;
  if (saveSwitch === undefined || cancelSwitch === undefined) throw refuse("unsupported-action", "This connector saves no switch");
  if (payload.step === "cancel") {
    const outcome = await cancelSwitch(payload.switchId);
    if (outcome.kind === "cancelled") return { switch: shownSwitch(outcome.switch) };
    if (outcome.kind === "in-effect") throw refuse("busy", "The switch is already in effect");
    if (outcome.kind === "not-found") throw refuse("not-found", "No such switch");
    throw refuse("launch-precondition-failed", "Saved agents unreadable");
  }
  if (payload.step !== "save") throw refuse("unsupported-action", "Not built yet");
  const stored = await identities.read();
  if (stored.kind !== "ok") throw refuse("launch-precondition-failed", "Saved agents unreadable");
  // Answered before anything is read from the pane: the agent may be gone by the time the request is repeated.
  const saved = stored.records.find((record) => record.switch?.id === payload.switchId)?.switch;
  if (saved !== undefined) return { switch: shownSwitch(saved) };
  const outcome = await saveSwitch(await switchCandidate(payload, deps, stored.records));
  if (outcome.kind === "saved") return { switch: shownSwitch(outcome.switch) };
  if (outcome.kind === "another-open") throw refuse("busy", "A switch is already open");
  throw refuse("launch-precondition-failed",
    outcome.kind === "session-held-twice" ? "Conversation saved twice" : "Saved agents unreadable");
}

async function switchCandidate(payload: Extract<AgentSwitchActionPayload, { step: "save" }>, deps: AgentSwitchDependencies,
  records: readonly AgentIdentityRecord[]): Promise<AgentIdentityRecord & Readonly<{ switch: SavedSwitch }>> {
  const { switchId, paneId, terminalId, sessionId, permissionMode, expectedRoute, paidKey } = payload;
  const { refuse } = deps;
  if (permissionMode === "bypass" && !deps.allowBypass) throw refuse("launch-precondition-failed", "Bypass not allowed here");
  const agent = (await deps.listAgents()).find((row) => row.terminal_id === terminalId && row.pane_id === paneId);
  const session = agent?.agent_session;
  if (agent === undefined || session?.agent !== "claude" || session.value !== sessionId) throw refuse("not-found", "Agent gone");
  if (!agent.name) throw refuse("launch-precondition-failed", "Give it a name first");
  if (!agent.cwd) throw refuse("launch-precondition-failed", "Folder unread");
  const info = await deps.processInfo(paneId);
  const pid = agentProcessId(info);
  const process = pid === undefined ? undefined : await deps.readBirth(pid);
  if (process === undefined) throw refuse("launch-precondition-failed", "Process unread");
  const known = records.find((record) => record.tuple.value === sessionId && record.agentKind === "claude");
  // A hand-started agent has no record, so its own arguments say the mode it runs in now.
  const mode = known?.launchSettings?.permissionMode
    ?? (harnessArgv(info)?.includes("--dangerously-skip-permissions") ? "bypass" as const : "default" as const);
  return {
    cairnAgentId: deps.newAgentId(),
    herdrSession: deps.identities.herdrSession,
    agentKind: "claude",
    tuple: { agent: session.agent, source: session.source, kind: session.kind, value: session.value },
    lastName: agent.name,
    lastBoundTerminalId: terminalId,
    lastBoundPaneId: paneId,
    launchSettings: { permissionMode: mode },
    ...(mode === "bypass" ? { permissionMode: "bypass" as const } : {}),
    attached: { cwd: agent.cwd },
    switch: { id: switchId, permissionMode, state: "waiting", sessionId, terminalId, process,
      deadlineAtMs: deps.nowMs() + SWITCH_STOP_DEADLINE_MS,
      ...(expectedRoute === undefined ? {} : { expectedRoute }),
      ...(paidKey === undefined ? {} : { paidKey }) },
  };
}
