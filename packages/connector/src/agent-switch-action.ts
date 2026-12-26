import type { AgentSwitchActionPayload, AgentSwitchActionResult, RawAgentSnapshot } from "@cairn/contract/fleet";

import {
  shownSwitch, type AgentIdentityRecord, type AgentIdentityStoreRead, type CancelSwitchOutcome, type ProcessIdentity,
  type SavedSwitch, type SaveSwitchOutcome,
} from "./agent-identities.ts";
import { markFolders } from "./agent-identity-binder.ts";
import { agentProcessId, claudeArgvPermissionMode, harnessArgv } from "./launch-readback.ts";

/** The part of the executor's identity port a switch needs, named here so neither file imports the other. */
export type SwitchStore = Readonly<{
  herdrSession: string;
  read(): Promise<AgentIdentityStoreRead>;
  saveSwitch?: (candidate: AgentIdentityRecord & Readonly<{ switch: SavedSwitch }>) => Promise<SaveSwitchOutcome>;
  cancelSwitch?: (switchId: string) => Promise<CancelSwitchOutcome>;
  updateSwitch?: (switchId: string, change: (saved: SavedSwitch) => SavedSwitch | undefined) => Promise<void>;
}>;

/** How long the checked process may stay alive before the switch is given up. */
export const SWITCH_STOP_DEADLINE_MS = 15 * 60_000;

export type AgentSwitchDependencies = Readonly<{
  identities: SwitchStore;
  listAgents(): Promise<readonly RawAgentSnapshot[]>;
  processInfo(paneId: string): Promise<unknown>;
  readBirth(pid: number): Promise<ProcessIdentity | undefined>;
  nowMs(): number;
  newAgentId(): string;
  allowBypass: boolean;
  refuse(code: "unsupported-action" | "not-found" | "busy" | "launch-precondition-failed", words: string): Error;
}>;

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

export type SwitchSettleDependencies = Readonly<{
  identities: SwitchStore;
  readBirth(pid: number): Promise<ProcessIdentity | undefined>;
  processExists(pid: number): boolean;
  nowMs(): number;
  /** When each switch's start time was last read, kept between lists. */
  lastReads: Map<string, number>;
}>;

/** A start-time read starts PowerShell on Windows; it is only there to notice a PID used again. */
const BIRTH_READ_EVERY_MS = 60_000;

/** A process that cannot be read is neither alive nor gone, so its switch waits. */
export async function settleAgentSwitches(deps: SwitchSettleDependencies): Promise<void> {
  const { identities } = deps;
  const { updateSwitch } = identities;
  const stored = await identities.read();
  if (updateSwitch === undefined || stored.kind !== "ok") return;
  for (const saved of stored.records.map((record) => record.switch)) {
    if (saved === undefined || saved.state !== "waiting" || saved.goneAtMs !== undefined) continue;
    let birth: ProcessIdentity | "gone" | undefined = "gone";
    if (deps.processExists(saved.process.pid)) {
      const now = deps.nowMs();
      const last = deps.lastReads.get(saved.id) ?? -Infinity;
      // Once more as the deadline passes, which only a confirmed process may end the switch at.
      if (now - last < BIRTH_READ_EVERY_MS && !(now >= saved.deadlineAtMs && last < saved.deadlineAtMs)) continue;
      deps.lastReads.set(saved.id, now);
      birth = await deps.readBirth(saved.process.pid);
    }
    if (birth === undefined) continue;
    const alive = birth !== "gone" && birth.startedAtMs === saved.process.startedAtMs;
    if (alive && deps.nowMs() < saved.deadlineAtMs) continue;
    await updateSwitch(saved.id, (current) => current.state !== "waiting" || current.goneAtMs !== undefined ? undefined
      : alive ? { ...current, state: "closed", reason: "not-stopped" } : { ...current, goneAtMs: deps.nowMs() });
  }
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
  const info = await deps.processInfo(paneId);
  const pid = agentProcessId(info);
  const process = pid === undefined ? undefined : await deps.readBirth(pid);
  if (process === undefined) throw refuse("launch-precondition-failed", "Process unread");
  const known = records.find((record) => record.tuple.value === sessionId && record.agentKind === "claude");
  const { cwd, agentFolder } = markFolders("claude", agent, known?.attached);
  if (!cwd) throw refuse("launch-precondition-failed", "Folder unread");
  // A hand-started agent has no record, so its own arguments say the mode it runs in now.
  const mode = known?.launchSettings?.permissionMode ?? claudeArgvPermissionMode(harnessArgv(info) ?? []);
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
    attached: { cwd, ...(agentFolder === undefined ? {} : { agentFolder }) },
    switch: { id: switchId, permissionMode, state: "waiting", sessionId, terminalId, process,
      deadlineAtMs: deps.nowMs() + SWITCH_STOP_DEADLINE_MS,
      ...(expectedRoute === undefined ? {} : { expectedRoute }),
      ...(paidKey === undefined ? {} : { paidKey }) },
  };
}
