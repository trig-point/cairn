import { randomUUID } from "node:crypto";
import { MUSE_UNCHECKED_REFUSALS } from "@cairn/contract/fleet";
import { herdrAgentKindFor, herdrSessionSourceFor, supportedAgentKindFor } from "@cairn/contract";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";

import type {
  AgentIdentityRecord,
  AgentIdentityStoreRead,
  ProviderTuple,
  RecordIdentityOutcome,
  RelaunchIdentityOutcome,
  RelaunchIdentityRequest,
  SavedLaunchSettings,
} from "./agent-identities.ts";
import { listedTuple } from "./agent-identity-binder.ts";
import { CodexThreadError, type OpenCodexThread } from "./codex-thread.ts";
import type { OpenMuseSession } from "./muse-session.ts";

/** How a launch carries its recorded provider session, and what the reply says about the ID. */
export type LaunchIdentity = Readonly<{
  prefixArgs: readonly string[];
  launchFlags: readonly string[];
  result: Readonly<{
    identity?: "recorded" | "unrecorded" | "store-unreadable" | "kept";
    identityReason?: "no-store" | "session-already-listed";
    cairnAgentId?: string;
  }>;
  recordedId?: string;
  recordedLaunchId?: string;
  /**
   * The session the pane launches with, for the connector to report to herdr. Codex reports only on its
   * first turn (CAI-2769); Claude only through herdr's hook, which a Cairn install never sets up (CAI-3227).
   */
  reportSession?: string;
  /** Clears this attempt's launch from the store if the attempt never reached Herdr. */
  restoreUnlaunched?: () => Promise<void>;
}>;

/**
 * State of one launch: the thread it created, whether it launched under a record, and whether the
 * launch request reached herdr. A created thread not named by a recorded, written launch is the
 * caller's to archive, exactly once.
 */
export type LaunchProgress = { threadId?: string; recorded: boolean; written: boolean; stillForeground?: () => Promise<boolean> };

/** The store operations a launch needs; the connector's `AgentIdentityPort` satisfies them. */
export type LaunchIdentityStore = Readonly<{
  herdrSession: string;
  read(): Promise<AgentIdentityStoreRead>;
  record(record: AgentIdentityRecord, listedTuples: readonly ProviderTuple[]): Promise<RecordIdentityOutcome>;
  newClaudeSessionId(): string;
}>;

type LaunchIdentityRefusalCode = "invalid-payload" | "id-already-recorded" | "bypass-unrecorded" | "session-live" | "profile-unverified";

export type LaunchIdentityRequest = Readonly<{
  cairnAgentId: string | undefined;
  kind: string;
  name: string;
  paneId?: string;
  workingDirectory?: string;
  /**
   * Present only for bypass. The launch is recorded with its pane's terminal, which the mark is
   * matched to, and refused when it cannot be, so its mark is never lost.
   */
  bypass?: Readonly<{ paneTerminalId(): Promise<string> }>;
  settings?: SavedLaunchSettings;
  attemptTerminalId?: string;
  /** If absent, an ID launches as before and reports as unrecorded with reason no-store. */
  identities: LaunchIdentityStore | undefined;
  progress: LaunchProgress;
  githubRepo?: string;
  hiddenSkills?: readonly string[];
  journalCodexProfile?: (sessionId: string) => string;
  /** Present when only a recorded session may launch: the refusal for every other outcome. */
  unrecordedRefusal?: () => Error;
  /** Puts a new Codex thread on the caller's own list before anything launches; a throw refuses the launch. */
  listThread?: (threadId: string) => void;
  /** Creates the Codex thread; the caller owns its deadline, cancellation and accounting. */
  openThread(workingDirectory: string): Promise<OpenCodexThread>;
  /** Maps a thread creation failure to the caller's own refusal. */
  threadRefusal(error: unknown): Error;
  /** Creates the muse session; the caller owns its deadline, cancellation and accounting. */
  openMuseSession(workingDirectory: string): Promise<OpenMuseSession>;
  /** Maps a muse or gemini session creation failure to the caller's own refusal. */
  museSessionRefusal(error: unknown): Error;
  /** Creates the Antigravity conversation; the caller owns its deadline, cancellation and accounting. */
  openGeminiSession?(workingDirectory: string): Promise<OpenMuseSession>;
  /** The guard's own complete list, taken for this launch; a failure refuses the write. */
  listTuples(): Promise<readonly ProviderTuple[]>;
  /** Throws when the launch may no longer run (cancelled or out of budget). */
  assertRunnable(): void;
  refuse(code: LaunchIdentityRefusalCode, message: string): Error;
  onDiagnostic(message: string): void;
}>;

// The Bypass mark cannot show for a muse row until muse session binding lands, so a muse
// bypass launch is refused on every platform rather than run unmarked.
function refuseMuseBypass(
  kind: string,
  bypass: boolean,
  name: string,
  refuse: LaunchIdentityRequest["refuse"],
): void {
  if (kind === "muse" && bypass) {
    throw refuse("bypass-unrecorded", `agent.start ${name} refused: muse bypass needs session binding (follow-up ticket)`);
  }
}

function refuseUnrecordedProfile(request: LaunchIdentityRequest): void {
  if (request.journalCodexProfile !== undefined) throw request.refuse("profile-unverified", "Codex profile pin was not recorded.");
}

function codexProfileFields(request: LaunchIdentityRequest, sessionId: string): Pick<AgentIdentityRecord, "codexProfileDigest"> {
  const codexProfileDigest = request.journalCodexProfile?.(sessionId);
  return codexProfileDigest === undefined ? {} : { codexProfileDigest };
}

async function initialLaunchFields(request: LaunchIdentityRequest) {
  const launchTerminalId = request.bypass === undefined ? request.attemptTerminalId : await bypassTerminal(request, request.bypass);
  return {
    ...(request.paneId === undefined ? {} : { launchPaneId: request.paneId }),
    ...(launchTerminalId === undefined ? {} : { launchTerminalId }),
    ...(request.bypass === undefined ? {} : { permissionMode: "bypass" as const }),
    launchedAtMs: Date.now(),
    // Every start keeps its settings for a later resume; only a known terminal names the launch.
    ...(request.settings === undefined ? {} : { launchSettings: request.settings }),
    ...(request.settings === undefined || launchTerminalId === undefined ? {} : { launchId: randomUUID() }),
  };
}

function recordedLaunch(
  kind: "claude" | "codex" | "muse" | "gemini",
  cairnAgentId: string,
  sessionId: string,
  launchId?: string,
  thread?: OpenCodexThread,
): LaunchIdentity {
  const base = {
    result: { identity: "recorded" as const },
    recordedId: cairnAgentId,
    ...(launchId === undefined ? {} : { recordedLaunchId: launchId }),
  };
  if (kind === "gemini") {
    return { ...base, prefixArgs: [], launchFlags: ["--conversation", sessionId], reportSession: sessionId };
  }
  if (kind === "codex" || kind === "muse") {
    return { ...base, prefixArgs: ["resume", sessionId], launchFlags: [], ...threadReport(thread) };
  }
  return { ...base, prefixArgs: [], launchFlags: ["--session-id", sessionId], reportSession: sessionId };
}

/**
 * Records the Cairn ID before launch: Claude uses a chosen session ID; Codex and Muse resume a
 * persisted session. A recorded ID cannot launch a second agent (CAI-2034).
 * Shared by agent.start and lane-start.
 */
export async function prepareLaunchIdentity(request: LaunchIdentityRequest): Promise<LaunchIdentity> {
  const cairnAgentId = request.cairnAgentId;
  const bypass = request.bypass !== undefined;
  refuseMuseBypass(request.kind, bypass, request.name, request.refuse);
  const plain = (result: LaunchIdentity["result"]): LaunchIdentity => {
    if (request.unrecordedRefusal !== undefined) throw request.unrecordedRefusal();
    if (request.githubRepo !== undefined) throw request.refuse("invalid-payload", "GitHub lane repository could not be recorded.");
    refuseUnrecordedProfile(request);
    if (bypass) {
      throw request.refuse("bypass-unrecorded", `agent.start ${request.name} refused: bypass needs a recorded launch`);
    }
    return { prefixArgs: [], launchFlags: [], result };
  };
  if (cairnAgentId === undefined) {
    return plain({});
  }
  const identities = request.identities;
  if (identities === undefined) {
    return plain({ identity: "unrecorded", identityReason: "no-store" });
  }
  const kind = request.kind;
  if (kind !== "claude" && kind !== "codex" && kind !== "muse" && kind !== "gemini") {
    throw request.refuse("invalid-payload", `agent kind ${kind} has no provider session to record`);
  }
  const existing = await identities.read();
  if (existing.kind === "unreadable") {
    request.onDiagnostic(`agent.start ${request.name} has no record: identity store unreadable (${existing.reason})`);
    return plain({ identity: "store-unreadable" });
  }
  if (existing.records.some((record) => record.cairnAgentId === cairnAgentId)) {
    throw request.refuse("id-already-recorded", `Cairn agent ID ${cairnAgentId} is already recorded`);
  }
  const launchFields = await initialLaunchFields(request);
  const thread = kind === "codex" ? await openThread(request) : undefined;
  const serveSession = kind === "muse" || kind === "gemini" ? await openSession(request, kind) : undefined;
  const created = thread ?? serveSession;
  const sessionValue = thread?.threadId ?? serveSession?.sessionId ?? identities.newClaudeSessionId();
  const tuple: ProviderTuple = {
    agent: herdrAgentKindFor(kind),
    source: herdrSessionSourceFor(kind),
    kind: "id",
    value: sessionValue,
  };
  let listedTuples: readonly ProviderTuple[];
  try {
    listedTuples = await request.listTuples();
    request.assertRunnable();
  } catch (error: unknown) {
    await created?.reap();
    throw error;
  }
  let outcome: RecordIdentityOutcome;
  try {
    outcome = await identities.record({
      cairnAgentId,
      herdrSession: identities.herdrSession,
      agentKind: kind,
      tuple,
      ...codexProfileFields(request, sessionValue),
      ...(request.githubRepo === undefined ? {} : { githubRepo: request.githubRepo, githubRepoVerified: true as const }),
      ...(request.hiddenSkills === undefined || request.hiddenSkills.length === 0 ? {} : { hiddenSkills: request.hiddenSkills }),
      ...launchFields,
    }, listedTuples);
  } catch (error: unknown) {
    await created?.reap();
    refuseUnrecordedProfile(request);
    if (!bypass) {
      throw error;
    }
    request.onDiagnostic(`agent.start ${request.name} bypass record failed: ${errorText(error)}`);
    throw request.refuse("bypass-unrecorded", `agent.start ${request.name} refused: bypass needs a recorded launch`);
  }
  await created?.reap();
  if (outcome.kind === "recorded") return recordedLaunch(kind, cairnAgentId, sessionValue, launchFields.launchId, thread);
  if (outcome.kind === "id-already-recorded") {
    throw request.refuse("id-already-recorded", `Cairn agent ID ${cairnAgentId} is already recorded`);
  }
  // The store became unreadable under the lock, or the chosen session collides with one already
  // held or listed: either way the agent launches without a recorded session.
  request.onDiagnostic(`agent.start ${request.name} has no record: ${outcome.kind}`);
  return plain(outcome.kind === "store-unreadable"
    ? { identity: "store-unreadable" }
    : { identity: "unrecorded", identityReason: "session-already-listed" });
}

function threadReport(thread: OpenCodexThread | undefined): Pick<LaunchIdentity, "reportSession"> {
  return thread === undefined ? {} : { reportSession: thread.threadId };
}

/** A pane whose terminal cannot be read cannot carry the mark, so bypass is refused before launch. */
async function bypassTerminal(
  request: LaunchIdentityRequest,
  bypass: NonNullable<LaunchIdentityRequest["bypass"]>,
): Promise<string> {
  try {
    return await bypass.paneTerminalId();
  } catch (error: unknown) {
    request.onDiagnostic(`agent.start ${request.name} could not read its pane terminal: ${errorText(error)}`);
    throw request.refuse("bypass-unrecorded", `agent.start ${request.name} refused: bypass needs a recorded launch`);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function openSession(request: LaunchIdentityRequest, kind: "muse" | "gemini"): Promise<OpenMuseSession> {
  const workingDirectory = request.workingDirectory;
  if (workingDirectory === undefined) {
    throw request.refuse("invalid-payload", `a ${kind} agent.start with a Cairn agent ID needs a working directory`);
  }
  const open = kind === "muse" ? request.openMuseSession : request.openGeminiSession;
  if (open === undefined) {
    throw request.refuse("invalid-payload", `${kind} session creation is unavailable`);
  }
  try {
    return await open(workingDirectory);
  } catch (error: unknown) {
    throw request.museSessionRefusal(error);
  }
}

async function openThread(request: LaunchIdentityRequest): Promise<OpenCodexThread> {
  const workingDirectory = request.workingDirectory;
  if (workingDirectory === undefined) {
    throw request.refuse("invalid-payload", "a Codex agent.start with a Cairn agent ID needs a working directory");
  }
  let thread: OpenCodexThread;
  try {
    thread = await request.openThread(workingDirectory);
  } catch (error: unknown) {
    if (error instanceof CodexThreadError && error.threadId !== undefined) {
      request.progress.threadId = error.threadId;
    }
    throw request.threadRefusal(error);
  }
  request.progress.threadId = thread.threadId;
  try {
    request.listThread?.(thread.threadId);
  } catch (error: unknown) {
    await thread.reap();
    throw error;
  }
  return thread;
}

/**
 * One `agent.list` entry as a snapshot: terminal, pane, agent kind, name and provider session are
 * copied; the status reads unknown and the workspace is blank, because nothing here reads them.
 */
function listedAgentSnapshot(listed: Readonly<Record<string, unknown>>): RawAgentSnapshot {
  return {
    terminal_id: typeof listed.terminal_id === "string" ? listed.terminal_id : "",
    agent_status: "unknown",
    pane_id: typeof listed.pane_id === "string" ? listed.pane_id : "",
    workspace_id: "",
    ...(typeof listed.agent === "string" ? { agent: listed.agent } : {}),
    ...(typeof listed.name === "string" ? { name: listed.name } : {}),
    agent_session: sessionOf(listed.agent_session),
  };
}

/** The provider tuple of one `agent.list` entry, read the way the binder reads a snapshot. */
export function listedTupleOfAgentRecord(listed: Readonly<Record<string, unknown>>): ProviderTuple | undefined {
  return listedTuple(listedAgentSnapshot(listed));
}

function sessionOf(value: unknown): NonNullable<RawAgentSnapshot["agent_session"]> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const session = value as Record<string, unknown>;
  return typeof session.agent === "string" && typeof session.source === "string"
    && typeof session.kind === "string" && typeof session.value === "string"
    ? { agent: session.agent, source: session.source, kind: session.kind, value: session.value }
    : null;
}

/** One `agent.list` entry, reduced to what the live check reads. */
export type ListedLaunch = Readonly<{ terminalId: string; agentKind: string | undefined; tuple: ProviderTuple | undefined }>;

type ResumeIdentityStore = LaunchIdentityStore & Readonly<{
  relaunch(request: RelaunchIdentityRequest): Promise<RelaunchIdentityOutcome>;
  forget(cairnAgentId: string, expectedLaunchId: string): Promise<boolean>;
}>;

export type ResumeIdentityRequest = Readonly<{
  cairnAgentId: string | undefined;
  kind: "claude" | "codex" | "muse" | "gemini";
  name: string;
  paneId: string;
  sessionId: string;
  expectedCodexProfileDigest?: string;
  storeUnreadable?: true;
  /** This resume checked its folder against the record's saved repository. */
  repoVerified?: true;
  priorLaunch?: AgentIdentityRecord;
  /** The resume's model, effort and resolved role; the record takes them as they are. */
  resumeSettings?: Omit<SavedLaunchSettings, "permissionMode">;
  hiddenSkills?: readonly string[];
  preserveSavedHiddenSkills?: true;
  bypass: boolean;
  identities: ResumeIdentityStore | undefined;
  /** The guard's own complete list, taken for this launch; a failure refuses the launch. */
  listLaunches(): Promise<readonly ListedLaunch[]>;
  /** Present on macOS, where the connector reads Muse conversations; undefined is a reading that failed. */
  museHeld?(conversation: string): Promise<boolean | undefined>;
  paneTerminalId(): Promise<string>;
  assertRunnable(): void;
  refuse(code: LaunchIdentityRefusalCode, message: string): Error;
  onStoreWriteFailure?(): void;
  onDiagnostic(message: string): void;
}>;

function resumeSelector(request: ResumeIdentityRequest) {
  if (request.kind === "gemini") {
    return { prefixArgs: [], launchFlags: ["--conversation", request.sessionId], reportSession: request.sessionId };
  }
  return request.kind === "claude"
    ? { prefixArgs: [], launchFlags: ["--resume", request.sessionId], reportSession: request.sessionId }
    : {
        prefixArgs: ["resume", request.sessionId],
        launchFlags: [],
        ...(request.kind === "codex" ? { reportSession: request.sessionId } : {}),
      };
}

function assertPriorLaunch(prior: AgentIdentityRecord | undefined, held: AgentIdentityRecord | undefined, refuse: () => Error): void {
  if (prior !== undefined && (held?.cairnAgentId !== prior.cairnAgentId
    || held.launchId !== prior.launchId || held.launchTerminalId !== prior.launchTerminalId)) throw refuse();
}

async function readResumeStore(identities: ResumeIdentityStore, storeUnreadable: boolean | undefined): Promise<AgentIdentityStoreRead> {
  return storeUnreadable ? { kind: "unreadable", reason: "identity store unreadable at launch admission" } : await identities.read();
}

function resumedLaunchSettings(settings: Omit<SavedLaunchSettings, "permissionMode"> | undefined, bypass: boolean): SavedLaunchSettings {
  return {
    ...(settings?.model === undefined ? {} : { model: settings.model }),
    ...(settings?.effort === undefined ? {} : { effort: settings.effort }),
    ...(settings?.effortAuto === true ? { effortAuto: true } : {}),
    ...(settings?.agentRole === undefined ? {} : { agentRole: settings.agentRole }),
    ...(settings?.startedRole === undefined ? {} : { startedRole: settings.startedRole }),
    ...(settings?.paidKey === undefined ? {} : { paidKey: settings.paidKey }),
    permissionMode: bypass ? "bypass" : "default",
  };
}

function savedResumeHiddenSkills(
  request: ResumeIdentityRequest,
  held: AgentIdentityRecord | undefined,
): readonly string[] | undefined {
  if (request.hiddenSkills !== undefined) return request.hiddenSkills;
  return request.preserveSavedHiddenSkills === true && held?.hiddenSkills?.length ? held.hiddenSkills : undefined;
}

async function assertMuseFree(request: ResumeIdentityRequest, live: () => Error): Promise<void> {
  if (request.kind !== "muse" || request.museHeld === undefined) return;
  const held = await request.museHeld(request.sessionId);
  if (held === true) throw live();
  if (held === undefined) throw request.refuse("session-live", MUSE_UNCHECKED_REFUSALS.resume);
}

/**
 * The identity of a resume. A conversation already running is refused. One with a record keeps its
 * Cairn agent ID and the record moves to this launch; any other conversation records the minted ID.
 */
export async function prepareResumeIdentity(request: ResumeIdentityRequest): Promise<LaunchIdentity> {
  refuseMuseBypass(request.kind, request.bypass, request.name, request.refuse);
  const tuple: ProviderTuple = {
    agent: herdrAgentKindFor(request.kind),
    source: herdrSessionSourceFor(request.kind),
    kind: "id",
    value: request.sessionId,
  };
  const selector = resumeSelector(request);
  const live = (): Error => request.refuse("session-live", `${request.kind} conversation ${request.sessionId} is already running`);
  const expectedDigest = request.expectedCodexProfileDigest;
  const verifyPin = (digest: string | undefined): void => {
    if (expectedDigest !== undefined && digest !== expectedDigest) throw request.refuse("profile-unverified", "Codex resume identity changed.");
  };
  const launches = await request.listLaunches();
  if (launches.some((launch) => launch.tuple !== undefined && sameTuple(launch.tuple, tuple))) {
    throw live();
  }
  await assertMuseFree(request, live);
  const plain = (result: LaunchIdentity["result"]): LaunchIdentity => {
    assertPriorLaunch(request.priorLaunch, undefined, live);
    verifyPin(undefined);
    if (request.bypass) {
      throw request.refuse("bypass-unrecorded", `agent.start ${request.name} refused: bypass needs a recorded launch`);
    }
    return { ...selector, result };
  };
  const identities = request.identities;
  const cairnAgentId = request.cairnAgentId;
  if (cairnAgentId === undefined) {
    return plain({});
  }
  if (identities === undefined) {
    return plain({ identity: "unrecorded", identityReason: "no-store" });
  }
  const existing = await readResumeStore(identities, request.storeUnreadable);
  const priorLaunch = request.priorLaunch;
  if (existing.kind === "unreadable") {
    assertPriorLaunch(priorLaunch, undefined, live);
    request.onDiagnostic(`Resume identity store unreadable for ${request.kind} session ${request.sessionId}.`);
    return plain({ identity: "store-unreadable" });
  }
  const held = existing.records.find((record) => sameTuple(record.tuple, tuple));
  assertPriorLaunch(priorLaunch, held, live);
  verifyPin(held?.codexProfileDigest);
  // Herdr lists a resumed session late (Claude about 5 s after ready, Codex only from its first
  // turn), so Cairn's own earlier launch is live while its terminal holds that kind with no session.
  // Where no Muse conversation is read, this could never clear for one; muse's own sessionInUse is the backstop.
  if ((request.kind !== "muse" || request.museHeld !== undefined) && held?.launchTerminalId !== undefined && launches.some((launch) => launch.terminalId === held.launchTerminalId
    && supportedAgentKindFor(launch.agentKind) === request.kind && launch.tuple === undefined)) {
    throw live();
  }
  if (held === undefined && existing.records.some((record) => record.cairnAgentId === cairnAgentId)) {
    throw request.refuse("id-already-recorded", `Cairn agent ID ${cairnAgentId} is already recorded`);
  }
  const launchTerminalId = await resumeTerminal(request);
  // A relaunch replaces every launch field, so a resume writes its own settings or a later restore loses them.
  const resumeSettings = request.resumeSettings;
  const savedHiddenSkills = savedResumeHiddenSkills(request, held);
  const launch = {
    herdrSession: identities.herdrSession,
    launchPaneId: request.paneId,
    launchTerminalId,
    launchId: randomUUID(),
    launchedAtMs: Date.now(),
    ...(resumeSettings === undefined ? {} : {
      launchSettings: resumedLaunchSettings(resumeSettings, request.bypass),
    }),
    ...(request.bypass ? { permissionMode: "bypass" as const } : {}),
    ...(request.repoVerified ? { githubRepoVerified: true as const } : {}),
    ...(savedHiddenSkills === undefined ? {} : { hiddenSkills: savedHiddenSkills }),
  } satisfies RelaunchIdentityRequest["launch"];
  request.assertRunnable();
  if (held !== undefined) {
    const outcome = await storeWrite(request, async () => await identities.relaunch({
      cairnAgentId: held.cairnAgentId,
      tuple,
      expectedLaunchTerminalId: held.launchTerminalId,
      expectedLaunchId: held.launchId,
      ...(expectedDigest === undefined ? {} : { expectedCodexProfileDigest: expectedDigest }),
      launch,
    }));
    if (outcome.kind === "changed") throw live();
    if (outcome.kind === "store-unreadable") return plain({ identity: "store-unreadable" });
    return {
      ...selector,
      result: { identity: "kept", cairnAgentId: held.cairnAgentId },
      restoreUnlaunched: async () => {
        const restored = await identities.relaunch({
          cairnAgentId: held.cairnAgentId, tuple, expectedLaunchTerminalId: launchTerminalId,
          expectedLaunchId: launch.launchId, launch: outcome.previous,
        });
        if (restored.kind === "store-unreadable") throw new Error(restored.reason);
      },
    };
  }
  const listedTuples = launches.flatMap((listed) => listed.tuple === undefined ? [] : [listed.tuple]);
  const outcome = await storeWrite(request, async () => await identities.record({
    cairnAgentId,
    agentKind: request.kind,
    tuple,
    ...launch,
  }, listedTuples));
  if (outcome.kind === "recorded") {
    return { ...selector, result: { identity: "recorded" }, recordedId: cairnAgentId,
      restoreUnlaunched: async () => { await identities.forget(cairnAgentId, launch.launchId); } };
  }
  if (outcome.kind === "id-already-recorded") {
    throw request.refuse("id-already-recorded", `Cairn agent ID ${cairnAgentId} is already recorded`);
  }
  // Another resume of this conversation recorded it first, under the same lock.
  if (outcome.kind === "session-already-listed") throw live();
  return plain({ identity: "store-unreadable" });
}

async function resumeTerminal(request: ResumeIdentityRequest): Promise<string> {
  try {
    return await request.paneTerminalId();
  } catch (error: unknown) {
    if (!request.bypass) throw error;
    request.onDiagnostic(`resume ${request.name} could not read its pane terminal: ${errorText(error)}`);
    throw request.refuse("bypass-unrecorded", `agent.start ${request.name} refused: bypass needs a recorded launch`);
  }
}

async function storeWrite<TOutcome>(request: ResumeIdentityRequest, write: () => Promise<TOutcome>): Promise<TOutcome> {
  try {
    return await write();
  } catch (error: unknown) {
    request.onStoreWriteFailure?.();
    if (!request.bypass) throw error;
    request.onDiagnostic(`resume ${request.name} bypass record failed: ${errorText(error)}`);
    throw request.refuse("bypass-unrecorded", `agent.start ${request.name} refused: bypass needs a recorded launch`);
  }
}

function sameTuple(left: ProviderTuple, right: ProviderTuple): boolean {
  return left.agent === right.agent && left.source === right.source && left.kind === right.kind && left.value === right.value;
}
