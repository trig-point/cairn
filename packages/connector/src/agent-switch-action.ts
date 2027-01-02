import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  AGENT_SWITCH_REFUSALS as WORDS, HARNESS_END_REFUSALS as END_WORDS, type AgentSwitch, type AgentSwitchActionPayload, type AgentSwitchActionResult, type ManagedRoute, type ModelPair, type RawAgentSnapshot, type HarnessEndPayload, type HarnessEndResult,
  type SwitchLaunch,
} from "@cairn/contract/fleet";
import { agentKindAcceptsEffort, herdrAgentKindFor, type AgentPermissionMode, type CodexSpeed } from "@cairn/contract";

import {
  shownSwitch, type AgentIdentityRecord, type AgentIdentityStoreRead, type CancelSwitchOutcome, type ProcessIdentity,
  switchInEffect, switchOpen, type SavedSwitch, without, type SaveSwitchChecks, type SaveSwitchOutcome, type SavedHarnessEnd, providerTupleValue,
} from "./agent-identities.ts";
import { listedTuple, markFolders } from "./agent-identity-binder.ts";
import type { ModelSwitchRefusal } from "./actions/claude-prompt-input.ts";
import { museInFront } from "./muse-sessions.ts";
import { geminiPair, sameGeminiPair } from "./gemini-session-launch.ts";
import { CLAUDE_PERMISSION_MODES, isKeptClaudeMode, type KeptClaudeMode } from "./claude-mode.ts";
import { readSettingsSource, type SettingsBypass } from "./claude-settings-launch.ts";
import { agentProcessId, claudeArgvBypass, codexProcessPermissionMode, flagValues, geminiArgvBypass, geminiLaunch, harnessArgv, harnessCwd, inlineSettings, settingsFilePath, type CodexModeRecord } from "./launch-readback.ts";

/** The part of the executor's identity port a switch needs, named here so neither file imports the other. */
type SwitchStore = Readonly<{
  herdrSession: string;
  read(): Promise<AgentIdentityStoreRead>;
  saveSwitch?: (candidate: AgentIdentityRecord & Readonly<{ switch: SavedSwitch }>, checks?: SaveSwitchChecks) => Promise<SaveSwitchOutcome>;
  cancelSwitch?: (switchId: string, assertWanted?: () => void, unmark?: boolean, keepClosed?: boolean) => Promise<CancelSwitchOutcome>;
  /** The store as last read, re-read only when the file changed. */
  peek?: () => AgentIdentityStoreRead;
  updateSwitch?: (switchId: string, change: (saved: SavedSwitch) => SavedSwitch | undefined) => Promise<void>;
}>;

/** How long the checked process may stay alive before the switch is given up. */
export const SWITCH_STOP_DEADLINE_MS = 15 * 60_000;

/** A number is the last time an unacknowledged Windows request can act. */
export type SwitchEndWrites = Map<string, "sending" | "sent" | number>;

export type AgentSwitchDependencies = Readonly<{
  identities: SwitchStore;
  listAgents(): Promise<readonly RawAgentSnapshot[]>;
  processInfo(paneId: string): Promise<unknown>;
  readBirth(pid: number): Promise<ProcessIdentity | undefined>;
  nowMs(): number;
  newAgentId(): string;
  allowBypass: boolean;
  /** The mode the session runs in now; undefined where it cannot be read. */
  readMode(sessionId: string, processStartedAt?: number): Promise<string | undefined>;
  /** The newest permission record of a Codex session, or none/unread. */
  readCodexMode(sessionId: string): Promise<CodexModeRecord | undefined>;
  codexSpeed?: Readonly<{
    read(sessionId: string, startedAtMs: number): Promise<CodexSpeed | undefined>;
    refusal(paneId: string, status: unknown): Promise<keyof typeof WORDS | undefined>;
  }>;
  muse?: Readonly<{ mode(sessionId: string): Promise<AgentPermissionMode> }>;
  /** The route this machine recorded for a Gemini conversation; undefined is agy's own sign-in. Throws where unread. */
  geminiRoute(paneId: string, sessionId: string): ManagedRoute | undefined;
  /** What a model switch reads at its save; a connector without it saves none. */
  model?: Readonly<{
    refusal(paneId: string, status: unknown): Promise<ModelSwitchRefusal | undefined>;
    newestAnswer(sessionId: string): Promise<Readonly<{ pair: ModelPair; atMs: number }> | undefined>;
  }>;
  /** Whether these arguments, or the settings they give Claude, start it in bypass. */
  settingsBypass(argv: readonly string[], cwd: string): Promise<SettingsBypass>;
  end?: Readonly<{
    preflight(owner: AgentIdentityRecord, saved: SavedSwitch): Promise<void>;
    send(saved: SavedSwitch, dispatch: (deadlineAtMs?: number) => void): Promise<boolean | "endLate">;
    writes: SwitchEndWrites;
  }>;
  onError?: (message: string, error: unknown) => void;
  /** One line when a switch is saved and one when it is cancelled. */
  log?: (message: string) => void;
  refuse(code: "unsupported-action" | "not-found" | "busy" | "launch-precondition-failed", words: typeof WORDS[keyof typeof WORDS]): Error;
  /** Throws where the caller no longer waits for the answer. */
  assertWanted?: () => void;
  /** For an agent a Herdr restart ended and that is not back, cancel is the not-back list's dismissal. */
  cancelMissing?: (cairnAgentId: string, assertWanted: () => void, keepClosed: boolean) => Promise<MissingCancel>;
}>;

/** "not-missing" leaves the plain close to the caller. */
export type MissingCancel = Readonly<{ cancelled: SavedSwitch }> | "not-missing" | "waiting" | "running" | "unrecorded";

export async function runAgentSwitch(payload: AgentSwitchActionPayload, deps: AgentSwitchDependencies): Promise<AgentSwitchActionResult> {
  const { identities, refuse, assertWanted = () => undefined } = deps;
  const { saveSwitch, cancelSwitch } = identities;
  if (saveSwitch === undefined || cancelSwitch === undefined) throw refuse("unsupported-action", WORDS.unsupported);
  const stored = await identities.read();
  if (stored.kind !== "ok") throw refuse("launch-precondition-failed", WORDS.unreadable);
  const owner = stored.records.find((record) => record.switch?.id === payload.switchId);
  if (payload.step === "end" && deps.end !== undefined) return { switch: await endSwitch(owner, deps, deps.end) };
  if (payload.step === "cancel") return { switch: await cancel(payload.switchId, owner, cancelSwitch, deps, payload.onlyOpen === true) };
  if (payload.step === "start") return { switch: await startAgain(payload, owner, deps) };
  if (payload.step !== "save") throw refuse("unsupported-action", WORDS.notBuilt);
  // Answered before anything is read from the pane: the agent may be gone by the time the request is repeated.
  if (owner?.switch !== undefined) return { switch: shownSwitch(owner.switch) };
  const candidate = await switchCandidate(payload, deps, stored.records);
  const hadRecord = stored.records.some((record) => sameConversation(record, candidate.tuple.value));
  const outcome = await saveSwitch(candidate, { hadRecord, assertWanted });
  if (outcome.kind === "saved") {
    const { launch, permissionMode, codexSpeed } = outcome.switch;
    deps.log?.(`switch ${outcome.switch.id}: saved, to ${codexSpeed ?? launch?.to.model ?? permissionMode}`);
    return { switch: shownSwitch(outcome.switch) };
  }
  if (outcome.kind === "another-open") throw refuse("busy", WORDS.open);
  if (outcome.kind === "conversation-changed") throw refuse("launch-precondition-failed", WORDS.changed);
  throw refuse("launch-precondition-failed", outcome.kind === "session-held-twice" ? WORDS.twice : WORDS.unreadable);
}

async function cancel(switchId: string, owner: AgentIdentityRecord | undefined,
  cancelSwitch: NonNullable<SwitchStore["cancelSwitch"]>, deps: AgentSwitchDependencies,
  keepClosed: boolean): Promise<AgentSwitch> {
  const { refuse, assertWanted = () => undefined } = deps;
  const saved = owner?.switch;
  if (owner === undefined || saved === undefined) throw refuse("not-found", WORDS.notFound);
  if (deps.end?.writes.get(switchId) === "sending") throw refuse("busy", WORDS.running);
  const missing = await deps.cancelMissing?.(owner.cairnAgentId, assertWanted, keepClosed) ?? "not-missing";
  if (typeof missing === "object") return shownSwitch(missing.cancelled);
  if (missing === "waiting") throw refuse("busy", WORDS.waiting);
  if (missing === "unrecorded") throw refuse("launch-precondition-failed", WORDS.unrecorded);
  if (missing === "running" || switchInEffect(saved)) throw refuse("busy", WORDS.running);
  const outcome = await cancelSwitch(switchId, assertWanted, false, keepClosed);
  if (outcome.kind === "kept") return shownSwitch(outcome.switch);
  if (outcome.kind === "cancelled") {
    deps.log?.(`switch ${switchId}: cancelled`);
    return shownSwitch(outcome.switch);
  }
  if (outcome.kind === "in-effect") throw refuse("busy", WORDS.running);
  if (outcome.kind === "not-found") throw refuse("not-found", WORDS.notFound);
  throw refuse("launch-precondition-failed", WORDS.unreadable);
}

/** The row's Start: a stopped switch waits again, and the sweep starts it behind the same checks. */
async function startAgain({ switchId, next }: Extract<AgentSwitchActionPayload, { step: "start" }>,
  owner: AgentIdentityRecord | undefined, deps: AgentSwitchDependencies): Promise<AgentSwitch> {
  const { refuse, identities } = deps;
  if (owner?.switch === undefined || identities.updateSwitch === undefined) throw refuse("not-found", WORDS.notFound);
  let started: SavedSwitch | undefined;
  await identities.updateSwitch(switchId, (saved) => {
    // What the store holds now, so a second tap is not answered with the state it has left.
    started = saved;
    // Only a switch whose process is proved gone may wait for a start; nothing here proves it.
    if (saved.state !== "stopped" || saved.goneAtMs === undefined) {
      if ((saved.launch?.next ?? "to") !== (next ?? "to")) throw refuse("launch-precondition-failed", WORDS.anotherModelQueued);
      return undefined;
    }
    if (next === "from" && saved.launch?.from === undefined) throw refuse("launch-precondition-failed", WORDS.previousModelUnknown);
    deps.assertWanted?.();
    const launch = saved.launch === undefined ? {} : { launch: {
      ...without(saved.launch, "next"), ...(next === undefined ? {} : { next }),
    } };
    return started = { ...without(saved, "written", "reason", "detail", "endSentAtMs", "endSettled"), ...launch, state: "waiting", byPerson: true };
  });
  if (started === undefined) throw refuse("not-found", WORDS.notFound);
  return shownSwitch(started);
}

function switchById(stored: AgentIdentityStoreRead, id: string): SavedSwitch | undefined {
  return stored.kind === "ok" ? stored.records.find((record) => record.switch?.id === id)?.switch : undefined;
}

function canEnd(saved: SavedSwitch): boolean {
  return saved.state === "waiting" && saved.goneAtMs === undefined && saved.endSentAtMs === undefined;
}

async function endSwitch(owner: AgentIdentityRecord | undefined, deps: AgentSwitchDependencies,
  end: NonNullable<AgentSwitchDependencies["end"]>): Promise<AgentSwitch> {
  const { identities, refuse, assertWanted } = deps;
  const { updateSwitch } = identities;
  const saved = owner?.switch;
  if (owner === undefined || saved === undefined) throw refuse("not-found", WORDS.notFound);
  if (!canEnd(saved)) return shownSwitch(saved);
  if (updateSwitch === undefined) throw refuse("unsupported-action", WORDS.unsupported);
  if (deps.nowMs() >= saved.deadlineAtMs) throw refuse("busy", WORDS.waiting);
  await end.preflight(owner, saved);
  let marked: SavedSwitch | undefined;
  let sent = false;
  let recoverAtMs: number | undefined;
  try {
    try {
      await updateSwitch(saved.id, (current) => {
        if (!isDeepStrictEqual(current, saved) || deps.nowMs() >= saved.deadlineAtMs) return undefined;
        assertWanted?.();
        end.writes.set(saved.id, "sending");
        return marked = { ...current, endSentAtMs: deps.nowMs() };
      });
    } catch (error: unknown) {
      deps.onError?.("Could not reserve the saved end", error);
      throw refuse("launch-precondition-failed", WORDS.endUnrecorded);
    }
    const stored = await identities.read();
    if (stored.kind !== "ok") throw refuse("launch-precondition-failed", WORDS.unreadable);
    const current = switchById(stored, saved.id);
    if (current === undefined) throw refuse("not-found", WORDS.notFound);
    if (marked === undefined && !canEnd(current)) return shownSwitch(current);
    if (marked === undefined || !isDeepStrictEqual(marked, current)) throw refuse("busy", WORDS.changed);
    const dispatch = (deadlineAtMs?: number) => {
      assertWanted?.();
      if (deps.nowMs() >= saved.deadlineAtMs) throw refuse("busy", WORDS.waiting);
      const latest = identities.peek?.();
      if (latest !== undefined && !isDeepStrictEqual(switchById(latest, saved.id), marked)) throw refuse("busy", WORDS.changed);
      sent = true;
      recoverAtMs = deadlineAtMs;
      if (deadlineAtMs !== undefined) end.writes.set(saved.id, deadlineAtMs);
    };
    let outcome: Awaited<ReturnType<typeof end.send>>;
    try {
      outcome = await end.send(marked, dispatch);
    } catch (error: unknown) {
      if (!sent) throw error;
      deps.onError?.("Saved end reply unconfirmed", error);
      throw new Error(WORDS.endUnconfirmed, { cause: error });
    }
    sent = outcome === true;
    recoverAtMs = undefined;
    if (!sent) throw refuse("launch-precondition-failed", WORDS[outcome === "endLate" ? outcome : "endFailed"]);
    return shownSwitch(marked);
  } finally {
    if (marked !== undefined) {
      if (sent) end.writes.set(saved.id, recoverAtMs ?? "sent");
      else await releaseEnd(marked, updateSwitch, end.writes, deps.onError);
    }
  }
}

async function releaseEnd(marked: SavedSwitch, updateSwitch: NonNullable<SwitchStore["updateSwitch"]>,
  writes: NonNullable<AgentSwitchDependencies["end"]>["writes"], onError: AgentSwitchDependencies["onError"]): Promise<void> {
  try {
    await updateSwitch(marked.id, (current) => {
      if (current.state !== "waiting" || current.endSentAtMs !== marked.endSentAtMs) return undefined;
      const { endSentAtMs, endSettled, ...saved } = current;
      void endSentAtMs;
      void endSettled;
      return saved;
    });
  } catch (error: unknown) {
    onError?.("Could not release the unsent end", error);
  } finally {
    writes.delete(marked.id);
  }
}

function sameConversation(record: AgentIdentityRecord, sessionId: string): boolean {
  return switchKind(record.agentKind === "gemini" ? "agy" : record.agentKind) !== undefined && record.tuple.value === sessionId;
}

async function switchCandidate(payload: Extract<AgentSwitchActionPayload, { step: "save" }>, deps: AgentSwitchDependencies,
  records: readonly AgentIdentityRecord[]): Promise<AgentIdentityRecord & Readonly<{ switch: SavedSwitch }>> {
  const { switchId, paneId, terminalId, sessionId, expectedRoute, paidKey } = payload;
  const { refuse } = deps;
  const agents = await deps.listAgents();
  const agent = agents.find((row) => row.terminal_id === terminalId && row.pane_id === paneId);
  const session = agent?.agent_session;
  const kind = switchKind(session?.agent);
  if (agent === undefined || !session || kind === undefined || session.value !== sessionId) throw refuse("not-found", WORDS.gone);
  if (agents.filter((row) => listedTuple(row)?.value === sessionId).length > 1) throw refuse("launch-precondition-failed", WORDS.twoPanes);
  if (!agent.name) throw refuse("launch-precondition-failed", WORDS.unnamed);
  if (kind === "codex") requireRestartableCodex(payload, deps, records);
  const muse = kind === "muse" ? requireRestartableMuse(payload, deps) : undefined;
  const info = await deps.processInfo(paneId);
  const process = await switchProcess(deps, kind, info);
  const known = records.find((record) => sameConversation(record, sessionId));
  const { cwd, agentFolder } = markFolders(kind, agent, known?.attached);
  if (!cwd) throw refuse("launch-precondition-failed", WORDS.folder);
  const aim = await switchAim(payload, deps, records, { kind, paneId, status: agent.agent_status, sessionId, info, startedAtMs: process.startedAtMs });
  const { permissionMode, mode, keptMode } = await switchModes(deps, payload,
    { kind, info, startedAtMs: process.startedAtMs, cwd: agentFolder ?? cwd, recorded: known?.launchSettings?.permissionMode }, muse);
  const route = kind === "gemini" ? geminiSavedRoute(deps, paneId, sessionId) : claudeRoute(kind, expectedRoute);
  return {
    cairnAgentId: deps.newAgentId(),
    herdrSession: deps.identities.herdrSession,
    agentKind: kind,
    tuple: { agent: session.agent, source: session.source, kind: session.kind, value: session.value },
    lastName: agent.name,
    lastBoundTerminalId: terminalId,
    lastBoundPaneId: paneId,
    ...(mode === undefined ? {} : { launchSettings: { permissionMode: mode } }),
    ...(mode === "bypass" ? { permissionMode: "bypass" as const } : {}),
    switch: { id: switchId, permissionMode, state: "waiting", sessionId, process,
      ...(mode === undefined ? { detail: "Previous mode unread" } : {}),
      ...aim,
      home: { paneId, terminalId, cwd, ...(agentFolder === undefined ? {} : { agentFolder }) },
      deadlineAtMs: deps.nowMs() + SWITCH_STOP_DEADLINE_MS,
      ...(route === undefined ? {} : { expectedRoute: route }),
      ...(paidKey === undefined ? {} : { paidKey }),
      ...(payload.agentRole === undefined ? {} : { agentRole: payload.agentRole }),
      ...(payload.forRole === true ? { forRole: true as const } : {}),
      ...(keptMode === undefined ? {} : { keptMode }) },
  };
}

async function switchAim(payload: Extract<AgentSwitchActionPayload, { step: "save" }>, deps: AgentSwitchDependencies,
  records: readonly AgentIdentityRecord[], agent: Parameters<typeof modelAim>[2]): Promise<Pick<SavedSwitch, "codexSpeed" | "launch">> {
  const { codexSpeed, launch, paidKey } = payload;
  if (launch !== undefined) return { launch: await modelAim(deps, launch.to, agent) };
  if (codexSpeed === undefined) return {};
  const { sessionId, paneId, startedAtMs, kind, status } = agent;
  const { refuse, codexSpeed: reading } = deps;
  if (kind !== "codex" || reading === undefined || paidKey !== undefined) throw refuse("unsupported-action", WORDS.unsupported);
  if (records.some(({ switch: saved }) => saved !== undefined && switchOpen(saved)
    && (saved.sessionId === sessionId || saved.home.paneId === paneId))) throw refuse("busy", WORDS.open);
  const speed = await reading.read(sessionId, startedAtMs);
  if (speed === undefined) throw refuse("launch-precondition-failed", WORDS.speedUnread);
  if (speed === codexSpeed) throw refuse("busy", WORDS.sameSpeed);
  const reason = await reading.refusal(paneId, status);
  if (reason !== undefined) throw refuse("busy", WORDS[reason]);
  return { codexSpeed };
}

async function switchProcess(deps: AgentSwitchDependencies, kind: SwitchKind, info: unknown): Promise<ProcessIdentity> {
  const pid = kind === "muse" ? await museInFront(info, {}).catch((error: unknown) => {
    deps.onError?.("Could not identify the foreground Muse", error);
    throw deps.refuse("launch-precondition-failed", WORDS.process);
  }) : agentProcessId(info);
  const process = pid === undefined ? undefined : await deps.readBirth(pid);
  if (process === undefined) throw deps.refuse("launch-precondition-failed", WORDS.process);
  return process;
}

function claudeRoute(kind: SwitchKind, route: ManagedRoute | undefined): ManagedRoute | undefined {
  return kind === "claude" ? route : undefined;
}

function requireRestartableCodex({ sessionId, launch }: Extract<AgentSwitchActionPayload, { step: "save" }>,
  { refuse }: AgentSwitchDependencies, records: readonly AgentIdentityRecord[]): void {
  if (launch !== undefined) throw refuse("unsupported-action", WORDS.unsupported);
  // Its start would be refused, which is too late once the agent has ended.
  if (records.some((record) => sameConversation(record, sessionId) && record.codexProfileDigest !== undefined)) {
    throw refuse("launch-precondition-failed", WORDS.codexProfile);
  }
}

function requireRestartableMuse({ forRole, launch, paidKey }: Extract<AgentSwitchActionPayload, { step: "save" }>,
  { muse, refuse }: AgentSwitchDependencies): NonNullable<AgentSwitchDependencies["muse"]> {
  if (muse === undefined || forRole === true || launch !== undefined || typeof paidKey === "string") {
    throw refuse("unsupported-action", WORDS.unsupported);
  }
  return muse;
}

/** The mode the switch starts in, and the one the record says the agent ran in before. */
async function switchModes(deps: AgentSwitchDependencies, payload: Extract<AgentSwitchActionPayload, { step: "save" }>,
  agent: Readonly<{ kind: SwitchKind; info: unknown; startedAtMs: number; cwd: string; recorded: "default" | "bypass" | undefined }>,
  muse: AgentSwitchDependencies["muse"]) {
  const { kind, info, startedAtMs, cwd, recorded } = agent;
  if (kind === "codex") return await codexSwitchModes(deps, payload, info, startedAtMs);
  // A model switch and a restart for the role both keep the running mode, which only this machine reads.
  const running = payload.forRole === true || payload.launch !== undefined
    ? await runningMode(deps, kind, payload.sessionId, info, startedAtMs, cwd) : undefined;
  const permissionMode = running?.permissionMode ?? payload.permissionMode;
  if (permissionMode === undefined) throw deps.refuse("launch-precondition-failed", WORDS.modeUnread);
  // Asked once the mode is known, which for those two is only here.
  if (permissionMode === "bypass" && !deps.allowBypass) throw deps.refuse("launch-precondition-failed", WORDS.bypass);
  if (muse !== undefined) {
    const mode = await muse.mode(payload.sessionId);
    if (mode === permissionMode) throw deps.refuse("launch-precondition-failed", WORDS.sameMode);
    return { permissionMode, mode, keptMode: undefined };
  }
  const mode = (payload.launch !== undefined ? permissionMode : undefined) ?? recorded
    ?? await unrecordedMode(deps, kind, payload.sessionId, info);
  return { permissionMode, mode, keptMode: running?.keptMode };
}

async function codexSwitchModes(deps: AgentSwitchDependencies, payload: Extract<AgentSwitchActionPayload, { step: "save" }>,
  info: unknown, startedAtMs: number) {
  const current = await codexRunningMode(deps, payload.sessionId, harnessArgv(info), startedAtMs);
  const keepRunning = payload.forRole === true || payload.codexSpeed !== undefined;
  const permissionMode = keepRunning ? current : payload.permissionMode;
  if (current === undefined || permissionMode === undefined) throw deps.refuse("launch-precondition-failed", WORDS.modeUnread);
  if (!keepRunning && current === permissionMode) throw deps.refuse("launch-precondition-failed", WORDS.sameMode);
  if (permissionMode === "bypass" && !deps.allowBypass) throw deps.refuse("launch-precondition-failed", WORDS.bypass);
  return { permissionMode, mode: current, keptMode: undefined };
}

const MODEL_REFUSAL_WORDS = {
  working: WORDS.busy, question: WORDS.question, draft: WORDS.draft, queued: WORDS.queued,
  "background-task": WORDS.backgroundTask, "screen-unread": WORDS.input,
} as const satisfies Record<ModelSwitchRefusal, string>;

/** Refuses an agent that cannot take the pair now, and names the pair it leaves. */
async function modelAim(deps: AgentSwitchDependencies, to: ModelPair, agent: Readonly<{
  kind: SwitchKind; paneId: string; status: unknown; sessionId: string; info: unknown; startedAtMs: number;
}>): Promise<SwitchLaunch> {
  const { refuse, model } = deps;
  if (model === undefined || agent.kind !== "gemini") throw refuse("unsupported-action", WORDS.unsupported);
  // An effort agy does not take would leave a record nothing can read back.
  if (to.effort !== null && !agentKindAcceptsEffort("gemini", to.effort)) throw refuse("unsupported-action", WORDS.modelNotPassed);
  const argv = harnessArgv(agent.info);
  if (argv === undefined) throw refuse("launch-precondition-failed", WORDS.modeUnread);
  const refusal = await model.refusal(agent.paneId, agent.status);
  if (refusal !== undefined) throw refuse("busy", MODEL_REFUSAL_WORDS[refusal]);
  const answer = await model.newestAnswer(agent.sessionId).catch((error: unknown) => {
    deps.onError?.("Could not read the newest answer's model", error);
    return undefined;
  });
  // An answer older than the process came from an earlier launch.
  const from = answer !== undefined && answer.atMs >= agent.startedAtMs ? answer.pair : geminiPair(geminiLaunch(argv));
  if (from !== undefined && sameGeminiPair(from, to)) throw refuse("busy", WORDS.sameModel);
  return { to, ...(from === undefined ? {} : { from }) };
}

export function modelRefusalWords(refusal: ModelSwitchRefusal) {
  return MODEL_REFUSAL_WORDS[refusal];
}

type RunningMode = Readonly<{ permissionMode: "bypass" | "default"; keptMode?: KeptClaudeMode }>;

/** The mode the agent runs in now, which a restart for the role has to bring back; refused where nothing says it. */
async function runningMode(deps: AgentSwitchDependencies, kind: SwitchKind, sessionId: string, info: unknown,
  startedAtMs: number, cwd: string): Promise<RunningMode> {
  const argv = harnessArgv(info);
  const found = kind === "gemini" ? geminiRunningMode(argv) : await claudeRunningMode(deps, sessionId, argv, harnessCwd(info, process.platform) ?? cwd, startedAtMs);
  if (found === undefined) throw deps.refuse("launch-precondition-failed", WORDS.modeUnread);
  return found;
}

function geminiRunningMode(argv: readonly string[] | undefined): RunningMode | undefined {
  return argv === undefined ? undefined : { permissionMode: geminiArgvBypass(argv) ? "bypass" : "default" };
}

async function codexRunningMode(deps: AgentSwitchDependencies, sessionId: string, argv: readonly string[] | undefined,
  startedAtMs: number): Promise<"bypass" | "default" | undefined> {
  const recorded = await deps.readCodexMode(sessionId).catch((error: unknown) => {
    deps.onError?.("Could not read the session's mode", error);
    throw deps.refuse("launch-precondition-failed", WORDS.modeUnread);
  });
  return codexProcessPermissionMode({
    record: recorded ?? { kind: "unread" }, argv, sessionId, processStartedAtMs: startedAtMs, cutAtMs: startedAtMs,
  })?.mode;
}

/** What Claude recorded, else what its arguments name, else what its settings give those arguments. */
async function claudeRunningMode(deps: AgentSwitchDependencies, sessionId: string, argv: readonly string[] | undefined,
  cwd: string, startedAtMs: number): Promise<RunningMode | undefined> {
  // A read that fails is not a session with nothing recorded.
  const recorded = await deps.readMode(sessionId, startedAtMs).catch((error: unknown) => {
    deps.onError?.("Could not read the session's mode", error);
    throw deps.refuse("launch-precondition-failed", WORDS.modeUnread);
  });
  if (recorded !== undefined) return namedMode(recorded);
  if (argv === undefined || await namesOwnMode(argv, cwd)) return undefined;
  const flag = argvMode(argv);
  if (flag !== undefined) return namedMode(flag);
  const settings = await deps.settingsBypass(argv, cwd);
  if (settings === "named") return { permissionMode: "bypass" };
  // Nothing is named then, so the same start gives the same mode again.
  return settings === "none" ? { permissionMode: "default" } : undefined;
}

/** Undefined for a name Cairn has no start argument for. */
function namedMode(named: string): RunningMode | undefined {
  if (named === "bypass") return { permissionMode: "bypass" };
  return isKeptClaudeMode(named) ? { permissionMode: "default", keptMode: named } : undefined;
}

function argvMode(argv: readonly string[]): string | undefined {
  if (claudeArgvBypass(argv)) return "bypass";
  const flag = flagValues(argv, ["--permission-mode"]).at(-1);
  // Claude's help offers "manual" as its name for the default mode.
  if (flag === undefined || flag === "manual") return flag && "default";
  return Object.entries(CLAUDE_PERMISSION_MODES).find(([name]) => name === flag)?.[1] ?? flag;
}

/** The restart does not pass the agent's own `--settings` on, so a mode named there would be lost. */
async function namesOwnMode(argv: readonly string[], cwd: string): Promise<boolean> {
  const path = settingsFilePath(argv);
  const file = path === undefined ? undefined : await readSettingsSource(resolve(cwd, path));
  const settings = file?.kind === "text" ? parsedJson(file.text) : inlineSettings(argv);
  const mode = (settings as { permissions?: { defaultMode?: unknown } } | undefined)?.permissions?.defaultMode;
  return mode !== undefined && mode !== "bypassPermissions";
}

/** A file that is not JSON names nothing; the settings reading that follows says it is unread. */
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function liveMode(deps: AgentSwitchDependencies, sessionId: string): Promise<string | undefined> {
  return await deps.readMode(sessionId).catch((error: unknown) => {
    deps.onError?.("Could not read the session's mode", error);
    return undefined;
  });
}

type SwitchKind = "claude" | "codex" | "gemini" | "muse";

function switchKind(listed: string | undefined): SwitchKind | undefined {
  if (listed === "claude" || listed === "codex" || listed === "muse") return listed;
  return listed === "agy" ? "gemini" : undefined;
}

/** A hand-started agent has no record, and its arguments only say the mode it began in. */
async function unrecordedMode(deps: AgentSwitchDependencies, kind: SwitchKind, sessionId: string,
  processInfo: unknown): Promise<"bypass" | "default" | undefined> {
  // agy changes its mode by no command, so the arguments it runs with say it.
  const argv = kind === "gemini" ? harnessArgv(processInfo) : undefined;
  if (argv !== undefined) return geminiArgvBypass(argv) ? "bypass" : "default";
  if (kind === "gemini") return undefined;
  const live = await liveMode(deps, sessionId);
  if (live === undefined) return undefined;
  return live === "bypass" ? "bypass" : "default";
}

function geminiSavedRoute(deps: AgentSwitchDependencies, paneId: string, sessionId: string): ManagedRoute | undefined {
  try {
    return deps.geminiRoute(paneId, sessionId);
  } catch (error: unknown) {
    deps.onError?.("Could not read the Gemini conversation's route", error);
    throw deps.refuse("launch-precondition-failed", WORDS.conversationUnreadable);
  }
}

export type SwitchSettleDependencies = Readonly<{
  identities: SwitchStore;
  readBirth(pid: number): Promise<ProcessIdentity | undefined>;
  processExists(pid: number): boolean;
  nowMs(): number;
  /** When each switch's start time was last read, kept between lists. */
  lastReads: Map<string, number>;
  /** For a process found dead, the newest list there was then: only a later one can call it gone. */
  seenDead: Map<string, number>;
  /** The fresh list this settling follows, and the newest one received by now. */
  list: number;
  newestList(): number;
  onError(message: string, error: unknown): void;
  log?: (message: string) => void;
  endWrites?: SwitchEndWrites;
}>;

/** A start-time read starts PowerShell on Windows; it is only there to notice a PID used again. */
const BIRTH_READ_EVERY_MS = 60_000;

async function switchProcessState(target: ProcessIdentity, deps: Pick<SwitchSettleDependencies, "processExists" | "readBirth">):
  Promise<"gone" | "alive" | "unread"> {
  if (!deps.processExists(target.pid)) return "gone";
  const birth = await deps.readBirth(target.pid);
  if (birth === undefined) return "unread";
  return birth.startedAtMs === target.startedAtMs ? "alive" : "gone";
}

async function checkedBirth(saved: SavedSwitch, deps: SwitchSettleDependencies, recoverAtMs: number) {
  return await switchProcessState(saved.process, { processExists: deps.processExists, readBirth: async () => {
    const now = deps.nowMs();
    const last = deps.lastReads.get(saved.id) ?? -Infinity;
    // A fresh read at either deadline can release the reservation.
    const due = Math.min(saved.deadlineAtMs, recoverAtMs);
    if (!deps.seenDead.has(saved.id) && now - last < BIRTH_READ_EVERY_MS && !(now >= due && last < due)) return undefined;
    deps.lastReads.set(saved.id, now);
    return await deps.readBirth(saved.process.pid);
  } });
}

/** A process that cannot be read is neither alive nor gone, so its switch waits. */
export async function settleAgentSwitches(deps: SwitchSettleDependencies): Promise<void> {
  const { identities } = deps;
  const { updateSwitch } = identities;
  if (updateSwitch === undefined) return;
  const stored = identities.peek?.() ?? await identities.read();
  if (stored.kind !== "ok") return;
  const open = new Set(stored.records.flatMap((record) => record.switch?.state === "waiting" ? [record.switch.id] : []));
  for (const [id, write] of deps.endWrites ?? []) if (write !== "sending" && !open.has(id)) deps.endWrites?.delete(id);
  for (const kept of [deps.lastReads, deps.seenDead]) for (const id of kept.keys()) if (!open.has(id)) kept.delete(id);
  for (const saved of stored.records.map((record) => record.switch)) {
    if (saved === undefined || saved.state !== "waiting" || saved.goneAtMs !== undefined) continue;
    // One switch's unreadable process or failed write is its own; the others are still settled.
    try { await settleSwitch(saved, updateSwitch, deps); }
    catch (error: unknown) { deps.onError("Could not settle a saved switch", error); }
  }
}

async function settleSwitch(saved: SavedSwitch, updateSwitch: NonNullable<SwitchStore["updateSwitch"]>,
  deps: SwitchSettleDependencies): Promise<void> {
  const write = deps.endWrites?.get(saved.id);
  if (write === "sending") return;
  const recoverAtMs = typeof write === "number" ? write : Infinity;
  const canRecover = write === undefined || deps.nowMs() >= recoverAtMs;
  const process = await checkedBirth(saved, deps, recoverAtMs);
  if (process === "unread") return;
  const alive = process === "alive";
  if (!alive) {
    // The list this follows may have been made before the death, and show what was there then.
    const seen = deps.seenDead.get(saved.id);
    if (seen === undefined) deps.seenDead.set(saved.id, deps.newestList());
    if (seen === undefined || deps.list <= seen) return;
  } else {
    deps.seenDead.delete(saved.id);
    if (deps.nowMs() < saved.deadlineAtMs) {
      if (saved.endSentAtMs !== undefined && !saved.endSettled && canRecover) {
        await updateSwitch(saved.id, (current) => deps.endWrites?.get(saved.id) === write && isDeepStrictEqual(current, saved)
          ? { ...current, endSettled: true } : undefined);
      }
      return;
    }
  }
  let closed = false;
  await updateSwitch(saved.id, (current) => {
    if (deps.endWrites?.get(saved.id) === "sending" || !isDeepStrictEqual(current, saved)) return undefined;
    closed = alive;
    return alive ? { ...current, state: "closed", reason: "not-stopped" } : { ...current, goneAtMs: deps.nowMs() };
  });
  if (closed) deps.log?.(`switch ${saved.id}: closed (not-stopped)`);
}

type HarnessEndChange = (record: AgentIdentityRecord) => SavedHarnessEnd | null | undefined;

type HarnessEndDependencies = Pick<SwitchSettleDependencies, "processExists" | "readBirth" | "onError" | "nowMs"> & Readonly<{
  read: SwitchStore["read"];
  update(id: string, change: HarnessEndChange): Promise<boolean>;
  listAgents(): Promise<readonly RawAgentSnapshot[]>;
  close(owner: AgentIdentityRecord, reserve: (children: SavedHarnessEnd["children"]) => Promise<boolean>, written: () => void): Promise<void>;
  refusedClose(error: unknown): Error | undefined;
  refuse(words: string): Error;
  assertWanted(): void;
}>;

function harnessWait(marker?: SavedHarnessEnd): Extract<HarnessEndResult, { kind: "wait" }> {
  return { kind: "wait", reason: marker?.phase === "pending" ? "close-unconfirmed" : "checking" };
}

export async function endHarnessAgent(payload: HarnessEndPayload, deps: HarnessEndDependencies): Promise<HarnessEndResult> {
  const { cairnAgentId, step, switchId, ...target } = payload;
  const store = await deps.read();
  if (store.kind !== "ok") throw deps.refuse(END_WORDS.unread);
  const owner = store.records.find(record => record.cairnAgentId === cairnAgentId);
  if (owner === undefined) throw deps.refuse(END_WORDS.missing);
  const saved = owner.harnessEnd;
  const marker = saved?.id === switchId && isDeepStrictEqual(saved.target, target) ? saved : undefined;
  const update = async (expected: SavedHarnessEnd | undefined, next: SavedHarnessEnd | null) =>
    await deps.update(cairnAgentId, current => isDeepStrictEqual(current.harnessEnd, expected) ? next : undefined);
  if (step === "check" && marker === undefined) return { kind: "no-marker" };

  if (step === "release" || step === "cancel") {
    return await withdrawHarnessEnd(step, marker, saved, deps, update);
  }

  const sending = step === "close" && (marker === undefined || marker.phase === "prepared");
  const next = sending ? await sendHarnessClose(owner, target, switchId, marker, deps, update) : marker;
  if (next === undefined || next.phase === "prepared" || (sending && next.phase === "pending")) return harnessWait(next);
  return await proveHarnessEnd(target, next, owner.agentKind === "muse", deps, update);
}

type HarnessEndUpdate = (expected: SavedHarnessEnd, next: SavedHarnessEnd | null) => Promise<boolean>;

async function withdrawHarnessEnd(step: "release" | "cancel", marker: SavedHarnessEnd | undefined, saved: SavedHarnessEnd | undefined,
  deps: HarnessEndDependencies, update: HarnessEndUpdate): Promise<HarnessEndResult> {
  const result = { kind: step === "release" ? "released" : "cancelled" } as const;
  if (saved === undefined) return result;
  // Herdr can run a close after the client gives up, so expiry or restart cannot clear a pending hold.
  if (marker === undefined || marker.phase === "pending") return harnessWait(saved);
  if ((step === "release") !== (marker.phase === "ended")) return harnessWait(marker);
  if (marker.phase === "settled" && await switchProcessState(marker.target.process, deps).catch((error: unknown) => {
    deps.onError("Harness cancellation process unreadable", error);
    return "unread";
  }) !== "alive") return harnessWait(marker);
  deps.assertWanted();
  return await update(marker, null) ? result : harnessWait(marker);
}

function matchesHarnessTarget(record: AgentIdentityRecord, target: SavedHarnessEnd["target"]): boolean {
  return record.lastBoundPaneId === target.paneId && record.lastBoundTerminalId === target.terminalId
    && providerTupleValue(record.tuple) === target.sessionId;
}

async function prepareHarnessEnd(owner: AgentIdentityRecord, target: SavedHarnessEnd["target"], switchId: string,
  deps: HarnessEndDependencies): Promise<SavedHarnessEnd | undefined> {
  if (owner.harnessEnd !== undefined) throw deps.refuse(END_WORDS.recorded);
  if (owner.switch !== undefined && switchOpen(owner.switch)) throw deps.refuse(END_WORDS.permission);
  if (!matchesHarnessTarget(owner, target)) throw deps.refuse(END_WORDS.binding);
  const prepared = { target, id: switchId, phase: "prepared", markedAtMs: deps.nowMs(), children: null } as const;
  deps.assertWanted();
  return await deps.update(owner.cairnAgentId, current =>
    current.harnessEnd === undefined && (current.switch === undefined || !switchOpen(current.switch))
      && matchesHarnessTarget(current, target) ? prepared : undefined)
    ? prepared : undefined;
}

async function sendHarnessClose(owner: AgentIdentityRecord, target: SavedHarnessEnd["target"], switchId: string, marker: SavedHarnessEnd | undefined,
  deps: HarnessEndDependencies, update: HarnessEndUpdate): Promise<SavedHarnessEnd | undefined> {
  const prepared = marker ?? await prepareHarnessEnd(owner, target, switchId, deps);
  if (prepared === undefined) return undefined;
  let reservation: Promise<SavedHarnessEnd | undefined> | undefined;
  let written = false;
  try {
    await deps.close(owner, async children => {
      deps.assertWanted();
      const next = { ...prepared, phase: "pending", children } as const;
      reservation = update(prepared, next).then(updated => updated ? next : undefined);
      return await reservation !== undefined;
    }, () => { written = true; });
  } catch (error: unknown) {
    const pending = await reservation?.catch((failure: unknown) => {
      deps.onError("Harness close reservation failed", failure);
      return undefined;
    });
    const refusal = written ? deps.refusedClose(error) : undefined;
    if (!written || refusal !== undefined) {
      await update(pending ?? prepared, null).catch((failure: unknown) => {
        deps.onError("Harness close hold could not be cleared", failure);
      });
      throw refusal ?? error;
    }
    deps.onError("Harness close unconfirmed", error);
    return pending;
  }
  const pending = await reservation;
  if (!written || pending === undefined) throw deps.refuse(END_WORDS.unrecorded);
  const settled: SavedHarnessEnd = { ...pending, phase: "settled" };
  return await update(pending, settled) ? settled : undefined;
}

async function proveHarnessEnd(target: SavedHarnessEnd["target"],
  marker: SavedHarnessEnd, muse: boolean, deps: HarnessEndDependencies, update: HarnessEndUpdate): Promise<HarnessEndResult> {
  try {
    if (await switchProcessState(target.process, deps) !== "gone") return harnessWait(marker);
    if ((await deps.listAgents()).some(row => {
      if (muse && row.agent === herdrAgentKindFor("muse")) {
        return row.agent_session === undefined || row.agent_session?.value === target.sessionId;
      }
      const tuple = listedTuple(row);
      return tuple === undefined ? row.terminal_id === target.terminalId : providerTupleValue(tuple) === target.sessionId;
    })) return harnessWait(marker);
    const survivors = await Promise.all(marker.children?.map(async child =>
      ({ pid: child.pid, kind: child.kind, state: await switchProcessState(child, deps).catch((error: unknown) => {
        deps.onError("Surviving child could not be checked", error);
        return "unread" as const;
      }) })) ?? []);
    if (marker.phase !== "ended" && !await update(marker, { ...marker, phase: "ended" })) return harnessWait(marker);
    return { kind: "ended",
      survivors: survivors.flatMap(({ pid, kind, state }) => state === "alive" ? [{ pid, kind }] : []),
      survivorCensus: marker.children === null || survivors.some(child => child.state === "unread") ? "incomplete" : "complete" };
  } catch (error: unknown) {
    deps.onError("Harness end proof unavailable", error);
  }
  return harnessWait(marker);
}
