import { GEMINI_REFUSED_FAILURE } from "./spawn/start-refusal-codes.ts";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ReservationRefused, StartDispatched } from "./spawn/reservations.ts";
import { CHECK_AGENT_MODELS, checkAgentModelAvailability, isSlashPrompt, isValidAgentName, prependPromptSenderLine, roleForAgentName, type AgentRole, type AgentSpawnManagedMessage, type AgentSpawnPlacementMessage, type AgentSpawnedMessage, type AgentStateMessage, type DirectorSnapshot, type LaunchModels, type PromptSender, type ServerMessage, orchestratorStartRefusal } from "@cairn/contract";
import { roleGuideLine } from "@cairn/contract/guides";
import { once } from "node:events";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { LANE_CANARY_FOLDER, LANE_CANARY_NAME, startOnlyFailure } from "@cairn/connector";
import { isProfileSpawnRefusal, SPAWN_PERSON_GATE_REASONS, SPAWN_RELAY_TIMEOUT_MS,
  type ConnectorAgentSpawnFrame, type SpawnRelayReply, type SpawnStartupReason as StartupReason,
  SIGN_IN_START_REFUSALS, GEMINI_GATEWAY_REFUSALS, MUSE_GATEWAY_REFUSALS, START_REFUSAL_DISPLAY, isMayBeOpenCause, isGeminiModelUnlistedCause, type AgentProfileIdentity, type ProfileSpawnRefusal, type SpawnProfile } from "@cairn/contract/fleet";
import { checkSpawnProfile, type ReadSpawnProfile } from "./connector-uplink/agent-profile.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { DISPATCH_UNCONFIRMED, NOT_DISPATCHED, relaySpawnFailureText, spawnErrorDetails,
  type SpawnHandler, type SpawnRequester, type StartSource } from "./spawn/index.ts";
import { ticketTeamRefusal } from "./spawn/ticket-team.ts";
import { OWN_COPY_DEADLINE_MS, RELAY_REPLY_RESERVE_MS, STARTUP_READ_BUDGET_MS } from "./spawn/own-copy.ts";
import { MAX_SESSION_KEYS_BYTES, type PaneObserver, type SessionInputHandler } from "./input/index.ts";
import { occurrenceLeaseKey, type LeaseRegistry } from "./lease/index.ts";
import { fleetBrief, type FleetBrief, type ReadFleet } from "./spawn-relay-fleet.ts";

/** Names the agent that ran a start; its relation to the lane is known only from the start's result. */
type StartedBy = (spawned: AgentSpawnedMessage) => PromptSender;
type BriefSenders = Readonly<{
  deliveryIdLength: number;
  agentInPane(nodeId: string, paneId: string, roster: ReturnType<FeedConsumer["getRoster"]>): StartedBy | string;
  bindStart(nodeId: string, occurrenceId: string, sessionId: string): void;
  agentNameInPane?(nodeId: string, paneId: string | undefined, roster: ReturnType<FeedConsumer["getRoster"]>): string | undefined;
}>;
type StartDirector = Readonly<{ ref: NonNullable<DirectorSnapshot["designation"]>["ref"]; name: string | null }>;
export type DirectorStarts = Readonly<{
  /** Whether a start asked for from this pane is the director's, or why not. */
  check(nodeId: string, paneId: string): StartDirector | Readonly<{ refused: string }>;
  /** Records a fresh start by the director. The answer says whether an asked-for Orchestrator role was set. */
  record(spawned: AgentSpawnedMessage, director: StartDirector, orchestrator: boolean): "set" | "not-set" | undefined;
}>;
type Options = Readonly<{
  spawn: Pick<SpawnHandler, "handleClientMessage"> & Partial<Pick<SpawnHandler, "claimReservation" | "handleManagedMessage" | "handleStartOnly">>;
  updateHeldOn?: () => string | undefined;
  canarySpawnRoot?: string | undefined;
  launchModelsFor?: (nodeId: string) => LaunchModels | undefined;
  input: Pick<SessionInputHandler, "handleClientMessage" | "deliverOccurrenceKeys">;
  feed: Pick<FeedConsumer, "subscribe" | "getRoster" | "availability" | "absenceProvenFor">;
  leases: LeaseRegistry;
  readSpawnProfile?: ReadSpawnProfile;
  /** The fleet each brief names; absent adds no machine lines. */
  fleet?: ReadFleet | undefined;
  observer?: PaneObserver;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
  schedule?: (callback: () => void, milliseconds: number) => () => void;
  onDiagnostic?: (error: Error) => void;
  onBriefLost?: (nodeId: string, occurrenceId: string, brief: LostBrief | undefined) => void;
  onBriefRoleGuideDelivered?: (nodeId: string, occurrenceId: string, role: AgentRole) => void;
  /** False for a plain terminal's pane, and then it logs that itself. */
  parentAllowed?: (nodeId: string, paneId: string, use?: string) => boolean;
  senders?: BriefSenders | undefined;
  director?: DirectorStarts | undefined;
  /** Whether no connected Linear workspace has the team. */
  lacksTeam: (teamKey: string) => Promise<boolean>;
}>;
const STARTUP_GATE_POLL_MS = 2_000;
const PERSON_GATES: ReadonlySet<string> = new Set(SPAWN_PERSON_GATE_REASONS);
const orchestratorField = ({ orchestrator }: Pick<PromptRelayFrame, "orchestrator">) => orchestrator === undefined ? {} : { orchestrator };
const orchestratorPayload = ({ orchestrator }: Pick<PromptRelayFrame, "orchestrator">) => orchestrator === undefined ? [] : [{ orchestrator }];

/** Why `--orchestrator` cannot be honoured, before anything starts. */
function orchestratorRefusal(request: PromptRelayFrame, director: ReturnType<DirectorStarts["check"]> | undefined): string | undefined {
  if (request.orchestrator !== true) return undefined;
  const never = orchestratorStartRefusal({ resumed: request.resumeSessionId !== undefined, oneShot: request.oneShot === true });
  if (never !== undefined) return never;
  if (director === undefined) return "run this from the director's own pane";
  return "refused" in director ? director.refused : undefined;
}

function spawnFacts(spawned: AgentSpawnedMessage) {
  return { relay: 1 as const, nodeId: spawned.nodeId, agentId: spawned.cairnAgentId ?? spawned.agentId, paneId: spawned.paneId, occurrenceId: spawned.occurrenceId, ...(spawned.trustSeeded === undefined ? {} : { trustSeeded: spawned.trustSeeded }),
    ...(spawned.route === undefined ? {} : { route: spawned.route }),
    ...(spawned.ownCopy === undefined ? {} : { ownCopy: spawned.ownCopy }),
    ...(spawned.ownCopyLine === undefined ? {} : { ownCopyLine: spawned.ownCopyLine }),
    ...(spawned.modelUnchecked === true ? { modelUnchecked: true as const } : {}),
    ...(spawned.groupingStatus === undefined ? {} : { groupingStatus: spawned.groupingStatus }),
    ...(spawned.groupingReason === undefined ? {} : { groupingReason: spawned.groupingReason }),
    ...(spawned.model === undefined ? {} : { model: spawned.model }), ...(spawned.effort === undefined ? {} : { effort: spawned.effort }) };
}
const NO_PARENT = "No parent orchestrator";
const UNVERIFIED_PARENT = "DONE report parent unverified";

function parentLine(name: string, machine: string): string {
  return `DONE report parent ${JSON.stringify({ name, machine })}`;
}

/** Undefined for a name that cannot be part of a file name. */
function laneFilesLine(name: string): string | undefined {
  if (!isValidAgentName(name)) return undefined;
  return `Put helper files in %LOCALAPPDATA%\\Temp\\agent-${name} (WSL: /var/tmp/agent-${name}) and label Docker objects cairn-lane=${name}. Remove all of it before your final report.`;
}

function ownCopyLine(branch: string, mainCheckout: string): string {
  return `You work in your own copy on branch ${branch}. .env files and dependencies are not in it. The main checkout is at ${mainCheckout}.`;
}

function ownCopyText({ ownCopy }: AgentSpawnedMessage): string[] {
  return ownCopy === undefined ? [] : [ownCopyLine(ownCopy.branch, ownCopy.mainCheckout)];
}

/** Sized before the copy exists, from the longest branch a copy gets and a path no shorter than the usual one. */
function ownCopyBytes(ticket: string | undefined, workingDirectory: string): number {
  return ticket === undefined ? 0 : Buffer.byteLength(ownCopyLine(`agent/${"x".repeat(80)}`, workingDirectory.padEnd(260, "x"))) + 1;
}

function startGuideRole(
  request: Pick<PromptRelayFrame, "name" | "orchestrator" | "resumeSessionId">,
  orchestratorRole?: "set" | "not-set",
): AgentRole | undefined {
  // A resume keeps its stored role rather than deriving one from the flag or name.
  if (request.resumeSessionId !== undefined) return undefined;
  if (orchestratorRole === "set") return "orchestrator";
  if (orchestratorRole === "not-set") return "lane";
  return request.orchestrator === true ? "orchestrator" : roleForAgentName(request.name);
}

function roleGuideText(role: AgentRole | undefined, name: string, nodeId: string): string[] {
  if (role === undefined) return [];
  const line = roleGuideLine(role, { name, nodeId });
  return line === undefined ? [] : [line];
}

function roleGuideBytes(request: Pick<PromptRelayFrame, "name" | "orchestrator" | "resumeSessionId">, fleet: FleetBrief): number {
  const role = startGuideRole(request);
  if (role === undefined) return 0;
  const line = roleGuideLine(role, { name: request.name, nodeId: fleet.longestNodeId });
  return line === undefined ? 0 : Buffer.byteLength(line) + 1;
}

function kickoffBytes(firstPrompt: string, fleet: FleetBrief, copyBytes: number, guideBytes: number): NonNullable<SpawnRequester["kickoffBytes"]> {
  const briefBytes = Buffer.byteLength(firstPrompt) + fleet.maxBytes + copyBytes + guideBytes;
  return parent => {
    const lineBytes = parent.kind === "standalone" ? Buffer.byteLength(NO_PARENT)
      : Math.max(Buffer.byteLength(UNVERIFIED_PARENT), Buffer.byteLength(parentLine(parent.parentName, parent.parentNode)));
    return briefBytes + lineBytes + 2;
  };
}

function kickoffLine(request: PromptRelayFrame, spawned: AgentSpawnedMessage): string {
  const parent = spawned.parentRef;
  if (spawned.groupingStatus === "grouped" && parent?.kind === "name") {
    return parentLine(parent.value, parent.node);
  }
  return request.parentName === undefined ? NO_PARENT : UNVERIFIED_PARENT;
}

function buildStartBrief(
  request: PromptRelayFrame,
  spawned: AgentSpawnedMessage,
  extraLines: readonly string[],
  laneLine?: string,
): string {
  return [
    request.firstPrompt,
    ...(laneLine === undefined ? [] : [laneLine]),
    ...extraLines,
    kickoffLine(request, spawned),
  ].join("\n");
}

type StartupShape = Readonly<{
  lineCount: number;
  finalLineClass: "empty" | "question" | "prompt" | "text";
  knownFragments: Readonly<{ claude: boolean; codex: boolean; welcome: boolean; theme: boolean; login: boolean; trust: boolean; apiKey: boolean; hooks: boolean; commandNotFound: boolean }>;
}>;
type StartOnlyFrame = Extract<ConnectorAgentSpawnFrame, { startOnly: true }>;
type PromptRelayFrame = Exclude<ConnectorAgentSpawnFrame, StartOnlyFrame>;
type TargetedRelayFrame = PromptRelayFrame & { nodeId: string };
export type ManagedRelayFrame = Extract<ConnectorAgentSpawnFrame, { placement: unknown }>;
/** What only the host may ask of a start. No frame field carries it, so no lane or browser can send it. */
export type HostStart = Required<Pick<SpawnRequester, "expectedRepository" | "onboarding">>;

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
}

async function hasGitMetadata(directory: string): Promise<boolean> {
  return await exists(join(directory, ".git"))
    || (await exists(join(directory, "HEAD")) && (await exists(join(directory, "objects")) || await exists(join(directory, "commondir"))));
}

async function checkCanaryFolder(root: string, folder: string, create: boolean): Promise<void> {
  if (await realpath(root) !== root || join(root, LANE_CANARY_FOLDER) !== folder) throw new Error("Canary folder is outside spawn root");
  for (let parent = root; ; parent = dirname(parent)) {
    if (await hasGitMetadata(parent)) throw new Error("Canary folder is in Git");
    if (parent === dirname(parent)) break;
  }
  if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder || await hasGitMetadata(folder)) {
    throw new Error("Canary folder must be a non-Git directory");
  }
}

/** A fresh Claude or Codex start on a named machine with no profile; `ticket` is not the test (CAI-6093). */
export function isUnmanagedRelayStart(frame: ConnectorAgentSpawnFrame): boolean {
  return frame.startOnly !== true && !("placement" in frame) && (frame.kind === "claude" || frame.kind === "codex")
    && frame.resumeSessionId === undefined && frame.profile === undefined;
}

function relayProfileException(frame: Pick<PromptRelayFrame, "kind" | "resumeSessionId">): Pick<SpawnRequester, "profileException"> {
  if (frame.kind === "muse" || frame.kind === "gemini") return { profileException: frame.kind };
  return frame.resumeSessionId === undefined ? {} : { profileException: frame.kind === "claude" ? "relay-resume" : "resume" };
}

type StartupDiagnosis = Readonly<{ reasonCode: StartupReason; startupShape?: StartupShape }>;
function startupFinalLineClass(text: string): StartupShape["finalLineClass"] {
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) return "empty";
  if (trimmed.endsWith("?")) return "question";
  if (/[>$%#]$/u.test(trimmed)) return "prompt";
  return "text";
}
function unmatchedStartupShape(text: string): StartupShape {
  return {
    lineCount: Math.min(text.length === 0 ? 0 : text.split(/\r?\n/u).length, STARTUP_SCREEN_LINES),
    finalLineClass: startupFinalLineClass(text),
    knownFragments: {
      claude: /claude/iu.test(text), codex: /codex/iu.test(text), welcome: /welcome/iu.test(text),
      theme: /theme|text style|light mode|dark mode/iu.test(text), login: /login|log in|sign in/iu.test(text),
      trust: /trust/iu.test(text), apiKey: /api key/iu.test(text), hooks: /hooks/iu.test(text),
      commandNotFound: /command not found|not recognized/iu.test(text),
    },
  };
}
function isStartupShellPrompt(text: string): boolean {
  const lastLine = text.trimEnd().split("\n").at(-1);
  return lastLine !== undefined && /^(?:[\w.-]+@[\w.-]+(?:[ \t:]+[^\r\n]*)?[$%#]|[\w.-]+:[^\r\n]+\s[\w.-]+\$|PS [^\r\n]+>)\s*$/u.test(lastLine);
}
// The prompt below the words shows Codex has exited.
function isExpiredCodexSignIn(text: string): boolean {
  return isStartupShellPrompt(text) && /please log out and sign in again/iu.test(text.replace(/\s+/gu, " "));
}
/** How far back a start-up screen is read. */
export const STARTUP_SCREEN_LINES = 80;
export const startupClassifiers: readonly Readonly<{ code: StartupReason; matches: (text: string) => boolean }>[] = [
  { code: "claude-auto-default", matches: text => /\bmake\s+auto\s+mode\s+your\s+default\s+permission\s+mode\s*\?/iu.test(text) },
  { code: "hooks-review", matches: text => /hooks need review/iu.test(text) },
  { code: "custom-api-key", matches: text => /detected a custom api key/iu.test(text) && /use this (?:api )?key/iu.test(text) },
  { code: "folder-trust", matches: text => /trust (?:this folder|the files in this folder|this workspace|the contents of this project)/iu.test(text) || /(?:trust|safety check)[\s\S]*yes, i trust this folder/iu.test(text)
    || /trust this repository\?[\s\S]*no, exit[\s\S]*yes, i trust this repository/iu.test(text) },
  { code: "agent-command-not-found", matches: text => /(?:zsh|bash|sh|fish): (?:command not found: (?:claude|codex|agy)|(?:claude|codex|agy): command not found)/iu.test(text)
    || /['"]?(?:claude|codex|agy)['"]? is not recognized as an internal or external command/iu.test(text)
    || /the term ['"](?:claude|codex|agy)['"] is not recognized/iu.test(text) },
  { code: "codex-sign-in", matches: text => /sign in with (?:chatgpt|device code)/iu.test(text)
    || /(?:welcome to codex|openai codex)/iu.test(text) && /sign in|log in/iu.test(text) },
  { code: "claude-theme-selection", matches: text => /choose the text style/iu.test(text) && /light mode|dark mode/iu.test(text)
    || /claude code/iu.test(text) && /select (?:a |your )?theme/iu.test(text) },
  { code: "claude-login", matches: text => /(?:claude|anthropic)/iu.test(text) && /select login method|log in|sign in/iu.test(text) },
  { code: "claude-onboarding", matches: text => /claude code/iu.test(text) && /let['’]s get started|terms of service|press enter to (?:continue|begin)/iu.test(text) },
  { code: "claude-welcome", matches: text => /welcome to claude code/iu.test(text) },
  { code: "shell-prompt", matches: isStartupShellPrompt },
];
function startupTimedOut(cause: unknown, sent: boolean, timeout: AbortSignal, source: AbortSignal, lease: AbortSignal): boolean {
  return !sent && timeout.aborted && !source.aborted && !lease.aborted && cause instanceof Error && cause.message === "spawn-relay-feed-ended";
}
/** How a relayed start's brief ended when it may not have arrived. */
export type LostBrief = "started-not-delivered" | "delivery-unconfirmed";

// Reported as a refusal even when the pane stays: no launch was written, the agent has exited, or an unended gemini-model-mismatch still runs in the pane.
const CONFIRMED_START_REFUSALS: ReadonlySet<string> = new Set([GEMINI_REFUSED_FAILURE, "mcp-list-unavailable", "codex-version-mismatch", "gemini-model-mismatch", "session-not-found", "codex-sign-in-expired", "ticket-waits"]);
const MANAGED_SIGN_IN_REFUSALS: ReadonlySet<string> = new Set(SIGN_IN_START_REFUSALS);

// An earlier start may have been dispatched, so its repeat must not say that nothing was.
function claimRefusal(error: ReservationRefused): SpawnRelayReply {
  return relayRefusal("spawn-failed", error.message, error instanceof StartDispatched ? DISPATCH_UNCONFIRMED : NOT_DISPATCHED);
}

function relayRefusal(code: string, message: string, dispatch: string, ticket?: string): SpawnRelayReply {
  return { relay: 1, outcome: "refused", code, message: relayErrorText(message, dispatch, code === "ticket-waits" ? 3999 : undefined), ...(ticket === undefined ? {} : { ticket }) };
}

function managedErrorReply(result: Extract<ServerMessage, { type: "error" }>, refusedTicket: string | undefined): SpawnRelayReply {
  const code = result.fieldPath === "profile" && (isProfileSpawnRefusal(result.message) || result.message === "profile-busy") ? result.message : undefined;
  const finalCode = code ?? result.code ?? "spawn-failed";
  return relayRefusal(finalCode, code === undefined ? result.message : "", result.dispatch ?? DISPATCH_UNCONFIRMED,
    finalCode === "ticket-waits" ? refusedTicket : undefined);
}

function confirmedPlacementRefusal(reply: AgentSpawnPlacementMessage, refusalCode: string | undefined, refusedTicket?: string): SpawnRelayReply | undefined {
  if (refusalCode === undefined || (reply.status !== "consumed" && reply.status !== "reusable")) return undefined;
  return { relay: 1, outcome: "refused", code: refusalCode,
    ...(reply.message === undefined ? {} : { message: reply.message.slice(0, refusalCode === "ticket-waits" ? 3999 : 4096) }),
    ...(refusedTicket === undefined ? {} : { ticket: refusedTicket }) };
}

/** What the start named and this host could not find. */
function missingRefusal(team: string | undefined, parent: string | undefined): SpawnRelayReply | undefined {
  if (team !== undefined) return relayRefusal("lane-team-not-connected", team, NOT_DISPATCHED);
  return parent === undefined ? undefined : relayRefusal("parent-not-found", parent, NOT_DISPATCHED);
}

function relayErrorText(message: string, dispatch: string, limit = 4096): string {
  // A gateway refusal, or a conversation that may be open, is one sentence a person reads, with nothing added to it.
  if ([...Object.values<string>(GEMINI_GATEWAY_REFUSALS), ...Object.values<string>(MUSE_GATEWAY_REFUSALS)]
    .some(sentence => sentence === message || START_REFUSAL_DISPLAY.get(sentence) === message)
    || isMayBeOpenCause(message) || isGeminiModelUnlistedCause(message)) return message;
  const failure = spawnErrorDetails(message, dispatch);
  const fit = failure.message.slice(0, Math.max(0, limit - failure.dispatch.length - 3));
  return relaySpawnFailureText(fit, failure.dispatch).slice(0, limit);
}

function fencedStartReply(reply: ServerMessage): SpawnRelayReply {
  return relayRefusal("agent-not-started", "Safe to retry", reply.type === "error" ? reply.dispatch ?? DISPATCH_UNCONFIRMED : DISPATCH_UNCONFIRMED);
}

export class SpawnRelay {
  readonly #options: Options;
  readonly #resumeOfferKey = randomBytes(32);
  public constructor(options: Options) { this.#options = options; }
  private findNamedParent(source: string, target: string, name: string, savedNode?: string) {
    const nodes = savedNode !== undefined ? [savedNode] : source === target ? [source] : [source, target];
    const roster = this.#options.feed.getRoster({ completedOnly: true });
    const available = this.#options.feed.availability();
    for (const nodeId of nodes) {
      const parent = roster.findLast(value => value.nodeId === nodeId && value.message.agentName === name);
      // Refused in the words of a miss, so a lane cannot tell a terminal's agent from no agent.
      if (parent !== undefined && this.#options.parentAllowed?.(nodeId, parent.message.paneId) === false) break;
      if (parent !== undefined) return parent;
      // The first completed-roster match wins. A miss on a known machine can hide a parent until absence is proven.
      if (available.has(nodeId) && !this.#options.feed.absenceProvenFor(nodeId)) return `${nodeId} feed unavailable; retry`;
    }
    return savedNode === undefined ? `Searched machines ${nodes.join(" and ")}` : `Searched machine ${savedNode}`;
  }
  private async approveProfile(profile: SpawnProfile | undefined, signal: AbortSignal, sourceSignal: AbortSignal): Promise<AgentProfileIdentity | null | ProfileSpawnRefusal | "profile-busy"> {
    const identity = profile === undefined ? null : profile.identity;
    if (identity === undefined) return "profile-missing";
    if (identity === "malformed") return "profile-malformed";
    if (signal.aborted) return sourceSignal.aborted ? "profile-unverified" : "profile-busy";
    if (this.#options.readSpawnProfile === undefined) return checkSpawnProfile(identity, null) ?? identity;
    const done = new AbortController();
    try {
      const approved = await Promise.race([
        this.#options.readSpawnProfile(signal),
        once(signal, "abort", { signal: done.signal }).then(() => "busy" as const),
      ]);
      return checkSpawnProfile(identity, approved) ?? identity;
    } finally { done.abort(); }
  }
  private async relayIdentity(frame: TargetedRelayFrame, unmanaged: boolean, signal: AbortSignal, sourceSignal: AbortSignal): Promise<AgentProfileIdentity | null | ProfileSpawnRefusal | "profile-busy"> {
    // Skipping approveProfile keeps its reply to an already aborted start.
    if (unmanaged) return signal.aborted ? "profile-unverified" : null;
    return frame.kind === "muse" || frame.kind === "gemini" || frame.resumeSessionId !== undefined ? null : await this.approveProfile(frame.profile, signal, sourceSignal);
  }
  private profileRefusal(code: ProfileSpawnRefusal | "profile-busy", nodeId: string, signal: AbortSignal): SpawnRelayReply {
    if (code === "profile-busy" && !signal.aborted) this.#options.onDiagnostic?.(new Error(`Start on ${nodeId} refused: profile read busy`));
    return relayRefusal(code, "", NOT_DISPATCHED);
  }
  public async relay(source: string, request: ConnectorAgentSpawnFrame, sourceSignal: AbortSignal): Promise<SpawnRelayReply> {
    const heldNode = this.#options.updateHeldOn?.();
    if (heldNode !== undefined && (source !== heldNode || request.startOnly !== true)) {
      return { relay: 1, outcome: "refused", code: "sidecar is still starting" };
    }
    if (request.startOnly === true) return await this.startOnly(source, request, sourceSignal);
    return await this.startAndBrief(source, request, sourceSignal);
  }
  /** The host's own managed start, briefed under a lease like a relayed one. */
  public async relayForHost(source: string, request: ManagedRelayFrame, host: HostStart, signal: AbortSignal): Promise<SpawnRelayReply> {
    if (this.#options.updateHeldOn?.() !== undefined) return { relay: 1, outcome: "refused", code: "sidecar is still starting" };
    return await this.startAndBrief(source, request, signal, host);
  }
  private recordDirectorStart(request: Pick<PromptRelayFrame, "orchestrator" | "resumeSessionId">, spawned: AgentSpawnedMessage,
    director: ReturnType<DirectorStarts["check"]> | undefined): { orchestratorRole?: "set" | "not-set" } {
    if (director === undefined || "refused" in director || request.resumeSessionId !== undefined) return {};
    const recorded = this.#options.director?.record(spawned, director, request.orchestrator === true && spawned.orchestratorRole !== "not-set");
    const orchestratorRole = spawned.orchestratorRole ?? recorded;
    return orchestratorRole === undefined ? {} : { orchestratorRole };
  }
  /** Refuses a new start when no connected workspace has its ticket's team. */
  private async checkTeam(ticket: string | undefined, resumeSessionId: string | undefined, host: HostStart | undefined,
    refused: (words: string) => void): Promise<void> {
    if (host !== undefined || ticket === undefined) return;
    const words = await ticketTeamRefusal(ticket, resumeSessionId, this.#options.lacksTeam);
    if (words === undefined) return;
    refused(words);
    throw new ReservationRefused(words);
  }
  private async startAndBrief(source: string, named: PromptRelayFrame, sourceSignal: AbortSignal, host?: HostStart): Promise<SpawnRelayReply> {
    // Taken out first: a retry from another pane is still the same start, and no managed machine is told the pane.
    const { senderPane, ...request } = named;
    if (sourceSignal.aborted) return relayRefusal("source-revoked", "", NOT_DISPATCHED);
    const startedBy = host === undefined ? this.startedBy(source, senderPane) : undefined;
    const director = host !== undefined || senderPane === undefined ? undefined : this.#options.director?.check(source, senderPane);
    const refusal = orchestratorRefusal(request, director);
    if (refusal !== undefined) return relayRefusal("orchestrator-refused", refusal, NOT_DISPATCHED);
    const arrived = performance.now();
    const copyTimeLeft = () => OWN_COPY_DEADLINE_MS - (performance.now() - arrived);
    const leaseLost = new AbortController();
    const timeout = (this.#options.timeoutSignal ?? AbortSignal.timeout)(SPAWN_RELAY_TIMEOUT_MS - RELAY_REPLY_RESERVE_MS - STARTUP_READ_BUDGET_MS);
    const signal = AbortSignal.any([leaseLost.signal, sourceSignal, timeout]);
    const ownerId = `node:${source}`;
    const target = "placement" in request ? ("nodeId" in request.placement ? request.placement.nodeId : undefined) : request.nodeId;
    const fleet = fleetBrief(this.#options.fleet, target, cause => { this.#options.onDiagnostic?.(new Error("brief-without-machine-list", { cause })); });
    const origin: StartSource = { via: host === undefined ? "command" : "host", machine: source,
      agent: this.#options.senders?.agentNameInPane?.(source, senderPane, this.#options.feed.getRoster({ completedOnly: true })) };
    const spawned = "placement" in request
      ? await this.startManaged(source, request, ownerId, fleet, signal, sourceSignal, origin, copyTimeLeft, host)
      : await this.startForRelay(source, request, ownerId, fleet, signal, sourceSignal, origin, copyTimeLeft);
    if (!("type" in spawned)) return spawned;
    // Written before the brief, so the new agent has its role when it first acts.
    const facts = { ...spawnFacts(spawned), ...this.recordDirectorStart(request, spawned, director) };
    const guideRole = startGuideRole(request, facts.orchestratorRole);
    const guideLines = roleGuideText(guideRole, request.name, spawned.nodeId);
    const deliveredGuideRole = guideLines.length > 0 ? guideRole : undefined;
    const extraLines = [
      ...ownCopyText(spawned),
      ...fleet.lines(spawned.nodeId),
      ...guideLines,
    ];
    const frame = { ...request, nodeId: spawned.nodeId, firstPrompt: buildStartBrief(request, spawned, extraLines) };
    const sender = startedBy === undefined ? undefined : this.briefSender(source, frame, startedBy, spawned);
    let epoch: number | undefined;
    let sessionId: string | undefined;
    let sent = false;
    let reachedWaiting = false;
    let stopRenewing = (): void => undefined;
    const stopLeaseTracking = this.#options.leases.onLeaseEvent(event => {
      if (event.kind === "transferred" && event.ownerId === ownerId && event.fromKey.nodeId === frame.nodeId && event.fromKey.sessionId === sessionId) {
        sessionId = event.toKey.sessionId; epoch = event.epoch;
      }
    });
    const release = (): void => {
      stopRenewing();
      if (epoch !== undefined && sessionId !== undefined) this.#options.leases.release({ nodeId: frame.nodeId, sessionId }, ownerId, epoch, frame.requestId);
    };
    signal.addEventListener("abort", release, { once: true });
    const gate = new AbortController();
    let gateReason: StartupReason | undefined;
    const stopGateWatch = this.watchStartupGate(frame.nodeId, spawned.paneId, signal, () => reachedWaiting, reason => { gateReason = reason; gate.abort(); });
    // A ready reading does not prove the screen: a sessionless one is set while a trust dialog is up.
    // This read replaces a watcher result that landed with the ready reading, so a later failure names the current screen.
    const refuseGate = async (): Promise<void> => {
      const { reasonCode } = await this.startupReason(frame.nodeId, spawned.paneId);
      gateReason = PERSON_GATES.has(reasonCode) ? reasonCode : undefined;
      if (gateReason !== undefined) throw new Error("spawn-relay-startup-gate");
    };
    try {
      const waiting = await this.wait(frame.nodeId, spawned.occurrenceId, AbortSignal.any([signal, gate.signal]), message => message.state === "waiting" || message.sessionId === null && message.inputReady === true);
      stopGateWatch();
      await refuseGate();
      reachedWaiting = true;
      const briefed = { ...frame, firstPrompt: this.withLaneLine(request, spawned, waiting.cwd ?? request.workingDirectory, extraLines, sender) ?? frame.firstPrompt };
      if (signal.aborted) throw new Error("source-revoked");
      sessionId = waiting.sessionId ?? occurrenceLeaseKey(frame.nodeId, spawned.occurrenceId).sessionId;
      const claim = this.#options.leases.claim({ nodeId: frame.nodeId, sessionId }, ownerId, frame.requestId);
      if (claim.type !== "lease.granted") throw new Error("lease-refused");
      epoch = claim.epoch;
      if (claim.expiresInMilliseconds === undefined) throw new Error("lease-missing-lifetime");
      stopRenewing = this.renewLease(() => ({ nodeId: frame.nodeId, sessionId: sessionId!, epoch: epoch! }), ownerId, claim.expiresInMilliseconds, leaseLost);
      const answer = await this.deliverFirstPrompt(briefed, spawned, sender, ownerId, waiting, () => ({ sessionId: sessionId!, epoch: epoch! }), signal, refuseGate, () => {
        sent = true;
        if (sender !== undefined) this.bindToFirstSession(source, frame, spawned);
      });
      return this.tellBrief(frame.nodeId, spawned.occurrenceId, this.deliveryReply(facts, answer, sent, leaseLost.signal, signal), deliveredGuideRole);
    } catch (cause: unknown) {
      const diagnosis = await this.startupFailure(gateReason,
        () => !reachedWaiting && startupTimedOut(cause, sent, timeout, sourceSignal, leaseLost.signal), frame.nodeId, spawned.paneId);
      const reasonCode = diagnosis?.reasonCode;
      this.#options.onDiagnostic?.(new Error(JSON.stringify({ action: "spawn-relay-failed", source, target: frame.nodeId, kind: frame.kind, permissionMode: frame.permissionMode ?? "default", ...diagnosis }), { cause }));
      return this.tellBrief(frame.nodeId, spawned.occurrenceId,
        { ...facts, ...(reasonCode === undefined ? {} : { reasonCode }), ...(sent ? { outcome: "delivery-unconfirmed" as const } : { outcome: "started-not-delivered" as const }) });
    } finally { stopGateWatch(); release(); stopLeaseTracking(); signal.removeEventListener("abort", release); }
  }

  private startedBy(source: string, paneId: string | undefined): StartedBy | string | undefined {
    const { senders, parentAllowed } = this.#options;
    if (senders === undefined) return undefined;
    if (paneId === undefined) return "the start named no pane";
    if (parentAllowed?.(source, paneId, "a brief's sender") === false) return undefined;
    return senders.agentInPane(source, paneId, this.#options.feed.getRoster({ completedOnly: true }));
  }

  /** The brief's sender, unless its line cannot be added; the start itself never depends on it. */
  private briefSender(source: string, { nodeId, firstPrompt }: TargetedRelayFrame, startedBy: StartedBy | string, spawned: AgentSpawnedMessage): PromptSender | undefined {
    let reason = typeof startedBy === "string" ? startedBy : "the brief is a slash command";
    if (typeof startedBy !== "string" && !isSlashPrompt(firstPrompt)) {
      const sender = startedBy(spawned);
      if (this.fitsWhenTyped(firstPrompt, sender)) return sender;
      reason = "the brief has no room for the line";
    }
    this.logNoSender(source, nodeId, reason);
    return undefined;
  }

  private fitsWhenTyped(prompt: string, sender: PromptSender | undefined): boolean {
    const typed = sender === undefined ? prompt : prependPromptSenderLine(prompt, sender, "0".repeat(this.#options.senders?.deliveryIdLength ?? 0));
    return Buffer.byteLength(`${typed}\r`) <= MAX_SESSION_KEYS_BYTES;
  }

  /** A drive letter means a Windows lane, the only kind told where its files go, and only when the line has room. */
  private withLaneLine(request: PromptRelayFrame, spawned: AgentSpawnedMessage, folder: string, extraLines: readonly string[], sender: PromptSender | undefined): string | undefined {
    const laneLine = /^[A-Za-z]:[\\/]/u.test(folder) ? laneFilesLine(request.name) : undefined;
    if (laneLine === undefined) return undefined;
    const prompt = buildStartBrief(request, spawned, extraLines, laneLine);
    return this.fitsWhenTyped(prompt, sender) ? prompt : undefined;
  }

  private logNoSender(source: string, target: string, reason: string): void {
    this.#options.onDiagnostic?.(new Error(JSON.stringify({ action: "brief-without-sender", source, target, reason })));
  }

  /** A first session proves the launch by its kind and, where the start recorded one, its Cairn ID. */
  private bindToFirstSession(source: string, { nodeId, kind }: TargetedRelayFrame, { occurrenceId, cairnAgentId, cairnAgentIdStatus }: AgentSpawnedMessage): void {
    void this.wait(nodeId, occurrenceId, new AbortController().signal, message => message.sessionId !== null && message.agentKind === kind
      && (cairnAgentIdStatus !== "recorded" || (message.cairnAgentIdStatus === "bound" && message.cairnAgentId === cairnAgentId)))
      .then(({ sessionId }) => { if (sessionId !== null) this.#options.senders?.bindStart(nodeId, occurrenceId, sessionId); },
        (error: unknown) => { this.logNoSender(source, nodeId, `the start ended without a session: ${String(error)}`); });
  }

  private tellBrief(nodeId: string, occurrenceId: string, reply: SpawnRelayReply, guideRole?: AgentRole): SpawnRelayReply {
    if ("outcome" in reply) {
      const lost = reply.outcome === "started-not-delivered" || reply.outcome === "delivery-unconfirmed" ? reply.outcome : undefined;
      // A delivered brief is reported too: it replaces what was kept for an earlier start in the terminal.
      this.#options.onBriefLost?.(nodeId, occurrenceId, lost);
      if (reply.outcome === "started" && guideRole !== undefined) {
        this.#options.onBriefRoleGuideDelivered?.(nodeId, occurrenceId, guideRole);
      }
    }
    return reply;
  }

  private async startOnly(source: string, frame: StartOnlyFrame, signal: AbortSignal): Promise<SpawnRelayReply> {
    const { spawn, canarySpawnRoot } = this.#options;
    if (spawn.handleStartOnly === undefined || canarySpawnRoot === undefined) return startOnlyFailure("admission", "start-only-unavailable");
    if (source !== frame.nodeId || signal.aborted) return startOnlyFailure("admission", "start-only-local-control-required");
    const deadline = frame.deadlineAt === undefined ? undefined
      : performance.now() + Math.min(SPAWN_RELAY_TIMEOUT_MS, frame.deadlineAt - Date.now());
    const remainingMs = deadline === undefined ? undefined : () => deadline - performance.now();
    if (remainingMs !== undefined && remainingMs() <= 0) return startOnlyFailure("admission", "canary-timeout");
    const availability = checkAgentModelAvailability(frame.kind, this.#options.launchModelsFor?.(frame.nodeId));
    if (availability === "unavailable") return { ...startOnlyFailure("validation", "check-model-unavailable"),
      message: `${CHECK_AGENT_MODELS[frame.kind].model} is not available.` };
    const root = resolve(canarySpawnRoot);
    const folder = frame.workingDirectory;
    if (frame.name !== LANE_CANARY_NAME) return startOnlyFailure("workspace", "invalid-canary-name");
    try { await checkCanaryFolder(root, folder, true); }
    catch { return startOnlyFailure("workspace", "invalid-canary-folder"); }
    return await spawn.handleStartOnly({
      type: "agent.spawn", requestId: frame.requestId, nodeId: frame.nodeId, name: frame.name,
      kind: frame.kind, workingDirectory: folder, parentAgentId: null, ...CHECK_AGENT_MODELS[frame.kind],
    }, {
      ownerId: `node:${source}`, requestId: frame.requestId, isCurrent: () => !signal.aborted, fromLane: true,
      profile: null, profileException: "unmanaged", recheckWorkspace: () => checkCanaryFolder(root, folder, false),
      startOnly: { remainingMs, diagnose: async (paneId, budget) => (await this.startupReason(frame.nodeId, paneId, budget)).reasonCode },
    });
  }
  private async startManaged(source: string, frame: ManagedRelayFrame,
    ownerId: string, fleet: FleetBrief, signal: AbortSignal, sourceSignal: AbortSignal, origin: StartSource, copyTimeLeft: () => number, host?: HostStart): Promise<AgentSpawnedMessage | SpawnRelayReply> {
    const { type, firstPrompt, parentName, parentNode, profile, placement, requestId, resumeOfferProof, ticket, oneShot, orchestrator, ...intent } = frame;
    void type; void orchestrator;
    const { resumeSessionId } = intent;
    const { confirmation } = placement;
    const admissionPayload = [intent, parentName, profile, oneShot, createHash("sha256").update(firstPrompt).digest("hex"),
      ...(parentNode === undefined ? [] : [parentNode]), ...orchestratorPayload(frame)] as const;
    if (resumeSessionId !== undefined && confirmation !== undefined) {
      const expected = this.resumeOfferProof(ownerId, admissionPayload, confirmation);
      const supplied = Buffer.from(resumeOfferProof ?? "", "hex");
      if (confirmation.startId !== placement.startId || placement.mode !== "explicit" || confirmation.nodeId !== placement.nodeId
        || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return { relay: 1, outcome: "placement", status: "reusable", message: "Request a new resume offer" };
      }
    }
    const message: AgentSpawnManagedMessage = { ...intent, placement, requestId, type: "agent.spawn.managed", parentAgentId: null };
    const target = placement.mode === "explicit" ? placement.nodeId : source;
    let parentNotFound: string | undefined;
    let teamNotFound: string | undefined;
    let refusalCode: string | undefined;
    let refusedTicket: string | undefined;
    const result = await this.#options.spawn.handleManagedMessage?.(message, {
      ownerId, admissionOwner: ownerId, isCurrent: () => !signal.aborted, signal, profileCancelSignal: sourceSignal, ...(ticket === undefined ? {} : { ticket }),
      oneShot,
      source: origin,
      ...orchestratorField(frame),
      ...(host === undefined ? { fromLane: true as const } : {}),
      copyTimeLeft,
      ...this.codexSignInCheck(frame),
      // The spawn handler reports stale-fence only after the pane has read empty and closed, so the start can be offered again.
      onStartRefused: (code, refused) => {
        refusalCode = host !== undefined || CONFIRMED_START_REFUSALS.has(code) || MANAGED_SIGN_IN_REFUSALS.has(code) || code === "stale-fence" ? code : undefined;
        refusedTicket = refusalCode !== undefined ? refused : undefined;
      },
      ...host,
      admissionPayload, kickoffBytes: kickoffBytes(firstPrompt, fleet, ownCopyBytes(ticket, frame.workingDirectory), roleGuideBytes(frame, fleet)),
      ...(frame.kind === "muse" || frame.kind === "gemini" || resumeSessionId !== undefined ? { profile: null, ...relayProfileException(frame) } : {
        readApprovedProfile: async (readSignal?: AbortSignal) => {
          const combined = readSignal === undefined ? signal : AbortSignal.any([signal, readSignal]);
          if (host !== undefined) return await this.#options.readSpawnProfile?.(combined) ?? null;
          const approved = await this.approveProfile(frame.profile, combined, sourceSignal);
          return approved === "profile-busy" ? "busy" : typeof approved === "string" ? "unavailable" : approved;
        },
      }),
    }, undefined, async request => {
      // Only a start the host does not know gets here: a repeat is answered from its saved record, whatever Linear says.
      await this.checkTeam(ticket, resumeSessionId, host, words => { teamNotFound = words; });
      if (parentName === undefined) return request;
      const parent = this.findNamedParent(source, target, parentName, parentNode);
      if (typeof parent === "string") {
        parentNotFound = parent;
        throw new ReservationRefused(parent);
      }
      return { ...request, parentAgentId: parent.message.agentId, parentNodeId: parent.nodeId };
    });
    const missing = missingRefusal(teamNotFound, parentNotFound);
    if (missing !== undefined) return missing;
    if (result?.type === "agent.spawned") return result;
    if (result?.type === "agent.spawn.placement") {
      const { type: resultType, requestId: correlation, orchestratorRole: unused, ...facts } = result;
      void resultType; void correlation; void unused;
      return confirmedPlacementRefusal(result, refusalCode, refusedTicket) ?? { relay: 1, outcome: "placement", ...facts,
        ...(resumeSessionId === undefined || facts.offer === undefined ? {} : {
          resumeOfferProof: this.resumeOfferProof(ownerId, admissionPayload, facts.offer).toString("hex"),
        }) };
    }
    if (result?.type === "error") return managedErrorReply(result, refusedTicket);
    return { relay: 1, outcome: "placement", status: "reusable", message: "Lane placement unavailable" };
  }

  private resumeOfferProof(
    ownerId: string,
    admissionPayload: readonly unknown[],
    offer: NonNullable<AgentSpawnPlacementMessage["offer"]>,
  ): Buffer {
    // An offer has no reservation yet, so sign the request before any slot can be claimed.
    const { startId, nodeId, kind, route } = offer;
    return createHmac("sha256", this.#resumeOfferKey)
      .update(JSON.stringify([ownerId, admissionPayload, startId, nodeId, kind, route.revision, route.label])).digest();
  }

  private async startForRelay(source: string, frame: Extract<PromptRelayFrame, { nodeId: string }>,
    ownerId: string, fleet: FleetBrief, signal: AbortSignal, sourceSignal: AbortSignal, origin: StartSource, copyTimeLeft: () => number): Promise<AgentSpawnedMessage | SpawnRelayReply> {
    const { ticket, ...admissionPayload } = frame;
    const requester = { ownerId, admissionOwner: ownerId, admissionPayload, ...(ticket === undefined ? {} : { ticket }), kickoffBytes: kickoffBytes(frame.firstPrompt, fleet, ownCopyBytes(ticket, frame.workingDirectory), roleGuideBytes(frame, fleet)), isCurrent: () => !signal.aborted, signal, profileCancelSignal: sourceSignal,
      source: origin, oneShot: frame.oneShot, copyTimeLeft, ...orchestratorField(frame), ...this.codexSignInCheck(frame) };
    let claim: ReturnType<SpawnHandler["claimReservation"]>;
    let createdPaneId: string | undefined;
    let launchFenced = false;
    let refusalCode: string | undefined;
    let refusedTicket: string | undefined;
    let spawned: ServerMessage;
    let handedToHandler = false;
    try {
      claim = this.#options.spawn.claimReservation?.(frame, requester);
      if (claim !== undefined && "reply" in claim) return { ...spawnFacts(claim.reply), outcome: "delivery-unconfirmed" };
      const unmanaged = isUnmanagedRelayStart(frame);
      const identity = await this.relayIdentity(frame, unmanaged, signal, sourceSignal);
      if (typeof identity === "string") return this.profileRefusal(identity, frame.nodeId, sourceSignal);
      const parent = frame.parentName === undefined ? undefined : this.findNamedParent(source, frame.nodeId, frame.parentName, frame.parentNode);
      if (typeof parent === "string") return relayRefusal("parent-not-found", parent, NOT_DISPATCHED);
      handedToHandler = true;
      spawned = await this.#options.spawn.handleClientMessage({
        type: "agent.spawn", requestId: frame.requestId, nodeId: frame.nodeId, name: frame.name, kind: frame.kind,
        workingDirectory: frame.workingDirectory, parentAgentId: parent?.message.agentId ?? null, parentNodeId: parent?.nodeId ?? source,
        ...(frame.resumeSessionId === undefined ? {} : { resumeSessionId: frame.resumeSessionId }),
        ...(frame.model === undefined ? {} : { model: frame.model }),
        ...(frame.effort === undefined ? {} : { effort: frame.effort }),
        ...(frame.permissionMode === undefined ? {} : { permissionMode: frame.permissionMode }),
      }, {
        ...requester, admissionClaim: claim,
        profile: identity === null ? null : { harness: frame.kind, identity },
        ...relayProfileException(frame),
        fromLane: true,
        ...(unmanaged ? { profile: null, profileException: "unmanaged" as const } : {}),
        onPaneCreated: pane => { createdPaneId = pane.paneId; },
        onPaneClosed: () => { createdPaneId = undefined; },
        onFencedLaunchClosed: () => { launchFenced = true; },
        onStartRefused: (code, refused) => {
          if (CONFIRMED_START_REFUSALS.has(code) || code === "codex-app-server-start-timeout" || code === "stale-fence") {
            refusalCode = code;
            refusedTicket = refused;
          }
        },
      });
    } catch (error) {
      if (!(error instanceof ReservationRefused)) throw error;
      return claimRefusal(error);
    } finally {
      if (!handedToHandler && claim !== undefined && "finish" in claim) claim.finish();
    }
    if (launchFenced) return fencedStartReply(spawned);
    return spawned.type === "agent.spawned" ? spawned : this.spawnFailure(spawned, source, frame, createdPaneId, refusalCode, refusedTicket);
  }
  private async startupFailure(gateReason: StartupReason | undefined, timedOut: () => boolean, nodeId: string, paneId: string): Promise<StartupDiagnosis | undefined> {
    if (gateReason !== undefined) return { reasonCode: gateReason };
    return timedOut() ? await this.startupReason(nodeId, paneId) : undefined;
  }
  /**
   * Polls the startup screen while the relay waits, and reports a person-only gate once two reads in
   * a row name it, so a passing frame never ends a start. The pane is only read, never written.
   */
  private watchStartupGate(nodeId: string, paneId: string, signal: AbortSignal, settled: () => boolean, found: (reason: StartupReason) => void): () => void {
    if (this.#options.observer === undefined) return () => undefined;
    const schedule = this.#schedule();
    let stopped = false;
    let previous: StartupReason | undefined;
    let cancel = (): void => undefined;
    const done = (): boolean => stopped || signal.aborted || settled();
    const poll = async (): Promise<void> => {
      if (done()) return;
      const { reasonCode } = await this.startupReason(nodeId, paneId);
      if (done()) return;
      if (reasonCode === previous && PERSON_GATES.has(reasonCode)) { found(reasonCode); return; }
      previous = reasonCode;
      cancel = schedule(() => { void poll(); }, STARTUP_GATE_POLL_MS);
    };
    cancel = schedule(() => { void poll(); }, STARTUP_GATE_POLL_MS);
    return () => { stopped = true; cancel(); };
  }
  #schedule(): NonNullable<Options["schedule"]> {
    return this.#options.schedule ?? ((callback, milliseconds) => {
      const timer = setTimeout(callback, milliseconds); timer.unref();
      return () => { clearTimeout(timer); };
    });
  }
  // An accepted "text" start read above the composer confirms submission; a fast turn
  // can finish before the feed reports running (CAI-3883). An unconfirmed reply names a
  // reason only from a composer reading taken while the relay was still live.
  private deliveryReply(facts: ReturnType<typeof spawnFacts>, answer: ServerMessage, sent: boolean, leaseLost: AbortSignal, startSignal: AbortSignal): SpawnRelayReply {
    if (!sent) return { ...facts, outcome: "started-not-delivered" };
    if (leaseLost.aborted) return { ...facts, outcome: "delivery-unconfirmed" };
    if (answer.type === "prompt.accepted") return { ...facts, outcome: "started" };
    const promptInComposer = answer.type === "prompt.pending" && !startSignal.aborted ? answer.promptInComposer : undefined;
    if (promptInComposer === undefined) return { ...facts, outcome: "delivery-unconfirmed" };
    return { ...facts, outcome: "delivery-unconfirmed", reasonCode: promptInComposer ? "brief-in-composer" : "start-not-observed" };
  }
  // Skip resumes: only a fresh start's pane is known to hold nothing but its own output.
  private codexSignInCheck(frame: Pick<PromptRelayFrame, "kind" | "resumeSessionId">): Pick<SpawnRequester, "codexSignInExpired"> {
    if (frame.kind !== "codex" || frame.resumeSessionId !== undefined) return {};
    return { codexSignInExpired: async (nodeId, paneId) => isExpiredCodexSignIn(await this.readStartupScreen(nodeId, paneId) ?? "") };
  }
  private async startupReason(nodeId: string, paneId: string, budget = STARTUP_READ_BUDGET_MS): Promise<StartupDiagnosis> {
    const text = await this.readStartupScreen(nodeId, paneId, budget);
    if (text === undefined) return { reasonCode: "pane-read-unavailable" };
    const reasonCode = startupClassifiers.find(classifier => classifier.matches(text))?.code ?? "startup-unrecognized";
    return reasonCode === "startup-unrecognized" ? { reasonCode, startupShape: unmatchedStartupShape(text) } : { reasonCode };
  }
  private async readStartupScreen(nodeId: string, paneId: string, budget = STARTUP_READ_BUDGET_MS): Promise<string | undefined> {
    const observer = this.#options.observer;
    if (observer === undefined || budget <= 0) return undefined;
    const deadline = (this.#options.timeoutSignal ?? AbortSignal.timeout)(Math.min(STARTUP_READ_BUDGET_MS, Math.floor(budget)));
    let expired = (): void => undefined;
    try {
      // Fixed public fields keep pane contents and read errors out of diagnostics.
      return await Promise.race([
        observer.readRecent(nodeId, paneId, STARTUP_SCREEN_LINES),
        new Promise<never>((_resolve, reject) => {
          expired = () => { reject(new Error("pane-read-unavailable")); };
          deadline.addEventListener("abort", expired, { once: true });
          if (deadline.aborted) expired();
        }),
      ]);
    } catch {
      return undefined;
    } finally { deadline.removeEventListener("abort", expired); }
  }
  private async deliverFirstPrompt(
    frame: TargetedRelayFrame,
    spawned: AgentSpawnedMessage,
    sender: PromptSender | undefined,
    ownerId: string,
    initial: AgentStateMessage,
    currentLease: () => { sessionId: string; epoch: number },
    signal: AbortSignal,
    refuseGate: () => Promise<void>,
    onPromptWriteIssued: () => void,
  ): Promise<ServerMessage> {
    let ready = initial;
    let attempts = 0;
    for (;;) {
      attempts++;
      if (signal.aborted) throw new Error("source-revoked");
      let writeIssued = false;
      const onWrite = (): void => { writeIssued = true; onPromptWriteIssued(); };
      const lease = currentLease();
      const answer = ready.sessionId === null
        ? await this.#options.input.deliverOccurrenceKeys({ type: "occurrence.keys", requestId: frame.requestId, nodeId: frame.nodeId, agentId: spawned.agentId, occurrenceId: spawned.occurrenceId, epoch: lease.epoch, data: `${frame.firstPrompt}\r` }, ownerId, () => undefined, signal, undefined, "automation", undefined, onWrite, undefined, { kickoff: true, sender })
        : await this.#options.input.handleClientMessage({ type: "session.prompt", requestId: frame.requestId, nodeId: frame.nodeId, sessionId: lease.sessionId, occurrenceId: spawned.occurrenceId, epoch: lease.epoch, prompt: frame.firstPrompt },
            ownerId, undefined, undefined, signal, frame.kind === "claude" ? { firstClaudeTerminalId: spawned.agentId } : "automation",
            undefined, onWrite, undefined, { kickoff: true, sender });
      // Retained readiness would retry a failed read without a new signal from the agent.
      if (attempts >= 3 || writeIssued || answer.type !== "error" || !["operator-session-required", "delivery-unconfirmed", "internal"].includes(answer.code ?? "")) return answer;
      ready = await this.wait(frame.nodeId, spawned.occurrenceId, signal, message => message.state === "waiting" || message.sessionId === null && message.inputReady === true, false);
      await refuseGate();
    }
  }
  private renewLease(current: () => { nodeId: string; sessionId: string; epoch: number }, ownerId: string, lifetime: number, lost: AbortController): () => void {
    const schedule = this.#schedule();
    let stopped = false;
    let cancel = (): void => undefined;
    // Confirmation can outlive one lease period; touch cannot reclaim a lost lease.
    const renew = (): void => {
      if (stopped) return;
      const lease = current();
      if (!this.#options.leases.touch({ nodeId: lease.nodeId, sessionId: lease.sessionId }, ownerId, lease.epoch).ok) {
        lost.abort(); return;
      }
      cancel = schedule(renew, Math.max(1, Math.floor(lifetime / 2)));
    };
    cancel = schedule(renew, Math.max(1, Math.floor(lifetime / 2)));
    return () => { stopped = true; cancel(); };
  }
  private spawnFailure(reply: ServerMessage, source: string, frame: TargetedRelayFrame, paneId: string | undefined, refusalCode?: string, refusedTicket?: string): SpawnRelayReply {
    const nodeId = frame.nodeId;
    if (reply.type === "error") {
      const dispatch = reply.dispatch ?? DISPATCH_UNCONFIRMED;
      if (reply.fieldPath === "profile" && (isProfileSpawnRefusal(reply.message) || reply.message === "profile-busy")) {
        return relayRefusal(reply.message, "", dispatch);
      }
      const code = refusalCode ?? reply.code ?? "spawn-failed";
      if (paneId === undefined || CONFIRMED_START_REFUSALS.has(code)) {
        return relayRefusal(code, reply.message, dispatch, code === "ticket-waits" ? refusedTicket : undefined);
      }
      const message = relayErrorText(reply.message, dispatch);
      this.#options.onDiagnostic?.(new Error(JSON.stringify({ action: "spawn-relay-start-failed", source, target: nodeId, kind: frame.kind, paneId, code, message })));
      return { relay: 1, outcome: "delivery-unconfirmed", nodeId, paneId, code, message };
    }
    return { relay: 1, outcome: "delivery-unconfirmed", ...("paneId" in reply ? { nodeId, paneId: reply.paneId } : {}) };
  }
  private wait(nodeId: string, occurrenceId: string, signal: AbortSignal, matches: (message: AgentStateMessage) => boolean, includeRetained = true): Promise<AgentStateMessage> {
    return new Promise((resolveState, rejectState) => {
      let settled = false;
      let unsubscribe = (): void => undefined;
      const finish = (message?: AgentStateMessage): void => {
        settled = true; unsubscribe(); signal.removeEventListener("abort", aborted);
        if (message === undefined) rejectState(new Error("spawn-relay-feed-ended")); else resolveState(message);
      };
      const aborted = (): void => finish();
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) { finish(); return; }
      let subscribing = true;
      unsubscribe = this.#options.feed.subscribe(value => {
        if (subscribing && !includeRetained) return;
        if (settled || value.nodeId !== nodeId) return;
        const message = value.message;
        if (message.type === "agent.gone" && message.occurrenceId === occurrenceId) finish();
        if (message.type === "agent.state" && message.occurrenceId === occurrenceId && matches(message)) finish(message);
      }, { screenOnly: true });
      subscribing = false;
      if (settled) unsubscribe();
    });
  }
}
