import {
  RECENT_FOLDERS_LIMIT,
  grokModelLimits,
  isGrokAccount,
  recentFolderKey,
  UNLINKABLE_PARENT_REASON,
  advanceActionStage,
  isGroupLeader,
  isValidAgentName,
  savedLaneTemplateSchema,
  walkFleetGroupingParent,
  type ActionStage,
  type AgentSpawnManagedMessage,
  type AgentSpawnMessage,
  type AgentSpawnPlacementMessage,
  type AgentSpawnedMessage,
  type ErrorMessage,
  type FleetGroupableAgent,
  type RecentClosedLane,
  type RecentLaneHistory,
  type SavedLaneTemplate,
  orchestratorStartRefusal,
  type ServerMessage,
} from "@cairn/contract";

import { webConfig } from "../../app/config.ts";
import { AGENT_NAME_MAX_LENGTH, committedAgentName, normalizeAgentNameInput } from "../../shared/agentNameInput.ts";
import {
  machineUnavailableLabel,
  realAgentName,
  type AgentRow,
  type FleetSnapshot,
  type MachineFeed,
} from "../../shared/fleet/model.ts";
import { machineSupportsSpawn } from "./capabilities.ts";
import { kindAcceptsEffort } from "./launchOptions.ts";

/** start-unconfirmed: the machine took the spawn, and the agent never appeared within the wait. */
export type SpawnStatus = "pending" | "confirm" | "reusable" | "acknowledged" | "start-unconfirmed" | "failed" | "unknown";
export type SpawnStartedState = NonNullable<AgentSpawnedMessage["startedState"]>;
export type SpawnRouteOffer = NonNullable<AgentSpawnPlacementMessage["offer"]>;

export interface SpawnMachineOption {
  readonly machine: string;
  readonly feed: MachineFeed | undefined;
  readonly disabled: boolean;
  readonly statusText: string;
}

function spawnMachineStatusText(machineFeed: MachineFeed | undefined): string {
  if (machineFeed === undefined) {
    return "no feed status yet";
  }
  if (machineFeed.feed === "live") {
    if (!machineSupportsSpawn(machineFeed)) {
      return "feed live; spawn unavailable";
    }
    return "feed live";
  }
  if (machineFeed.unavailable !== undefined) {
    const label = machineUnavailableLabel(machineFeed.unavailable);
    return machineFeed.unavailable === "never-connected"
      ? label
      : `${label} since ${machineFeed.since ?? "time unavailable"}`;
  }
  return `${machineFeed.feed} since ${machineFeed.since ?? "time unavailable"}`;
}

export function listSpawnMachineOptions(snapshot: FleetSnapshot): SpawnMachineOption[] {
  const feedByMachine = new Map(
    snapshot.feeds.map((machineFeed) => [machineFeed.machine, machineFeed]),
  );
  const machines = new Set([
    ...snapshot.feeds.map((machineFeed) => machineFeed.machine),
    ...snapshot.agents.map((agent) => agent.machine),
  ]);

  return Array.from(machines, (machine) => {
    const machineFeed = feedByMachine.get(machine);
    return {
      machine,
      feed: machineFeed,
      disabled: machineFeed?.feed !== "live" || !machineSupportsSpawn(machineFeed),
      statusText: spawnMachineStatusText(machineFeed),
    };
  });
}

export interface SpawnParentOption {
  readonly value: string;
  readonly label: string;
  readonly machine: string;
  readonly agentId: string;
  readonly isOrchestrator: boolean;
  /** False when the sidecar would refuse this parent, so the option is shown but not choosable. */
  readonly isLinkable: boolean;
  /** Present only on an unlinkable option: the phrase the row and the refusal both use. */
  readonly unlinkableReason?: string;
}

export type SpawnParentResolution =
  | Readonly<{ kind: "resolved"; draft: SpawnDraft }>
  | Readonly<{ kind: "none"; draft: SpawnDraft }>
  | Readonly<{ kind: "ambiguous"; parentAgentId: string; machines: readonly string[] }>;

/** Two machines can mint the same agent id, so one option value has to carry both halves. */
export function spawnParentOptionValue(
  parent: Readonly<{ machine: string; agentId: string }>,
): string {
  return `${encodeURIComponent(parent.machine)}::${encodeURIComponent(parent.agentId)}`;
}

function parseSpawnParentOptionValue(
  optionValue: string,
): Readonly<{ machine: string; agentId: string }> | null {
  const separatorIndex = optionValue.indexOf("::");
  if (separatorIndex <= 0) {
    return null;
  }
  const machine = decodeURIComponent(optionValue.slice(0, separatorIndex));
  const agentId = decodeURIComponent(optionValue.slice(separatorIndex + 2));
  if (machine.length === 0 || agentId.length === 0) {
    return null;
  }
  return { machine, agentId };
}

function spawnParentRank(agent: AgentRow): readonly [number, string, string, string] {
  return [
    isGroupLeader(agent.role) ? 0 : 1,
    agent.machine,
    agent.name,
    agent.id,
  ];
}

function compareSpawnParents(firstAgent: AgentRow, secondAgent: AgentRow): number {
  const firstRank = spawnParentRank(firstAgent);
  const secondRank = spawnParentRank(secondAgent);
  for (let rankIndex = 0; rankIndex < firstRank.length; rankIndex += 1) {
    if (firstRank[rankIndex]! < secondRank[rankIndex]!) {
      return -1;
    }
    if (firstRank[rankIndex]! > secondRank[rankIndex]!) {
      return 1;
    }
  }
  return 0;
}

/** The fleet row in the vocabulary the shared grouping walk reads. */
function groupableFromRow(agent: AgentRow): FleetGroupableAgent {
  return {
    nodeId: agent.machine,
    agentId: agent.id,
    agentKind: agent.agentKind,
    sessionId: agent.sessionId,
    cairnAgentId: agent.cairnAgentId,
    cairnAgentIdStatus: agent.cairnAgentIdStatus,
    // Parent lookup uses the raw Herdr name instead of the row's display label.
    name: realAgentName(agent) ?? "",
    ...(agent.role === undefined ? {} : { role: agent.role }),
    ...(agent.parentRef === undefined ? {} : { parentRef: agent.parentRef }),
  };
}

/**
 * Why the sidecar would refuse this parent, or undefined when it would take it. The picker runs
 * the walk the handler runs, so a row it offers as choosable is one the spawn will honour.
 */
function unlinkableParentReason(
  groupable: readonly FleetGroupableAgent[],
  agent: AgentRow,
): string | undefined {
  const walk = walkFleetGroupingParent(groupable, agent.machine, agent.id);
  switch (walk.kind) {
    case "orchestrator":
      return undefined;
    case "no-orchestrator":
      return UNLINKABLE_PARENT_REASON;
    case "broken":
      return "its own parent is no longer on the fleet";
    case "cycle":
      return "its parent chain loops back on itself";
    case "absent":
      return "it is no longer on the fleet";
  }
}

/**
 * Every machine's agents, because a parent no longer has to run where its lane will. A stub stands
 * in for an agent nothing live answers to, so it can never be a parent.
 */
export function listSpawnParentOptions(snapshot: FleetSnapshot): readonly SpawnParentOption[] {
  const candidates = snapshot.agents.filter((agent) => agent.isParentStub !== true);
  const groupable: FleetGroupableAgent[] = candidates.map(groupableFromRow);
  return candidates
    .slice()
    .sort(compareSpawnParents)
    .map((agent) => {
      const reason = unlinkableParentReason(groupable, agent);
      return {
        value: spawnParentOptionValue({ machine: agent.machine, agentId: agent.id }),
        label: `${agent.name} (${agent.machine})`,
        machine: agent.machine,
        agentId: agent.id,
        isOrchestrator: isGroupLeader(agent.role),
        isLinkable: reason === undefined,
        ...(reason === undefined ? {} : { unlinkableReason: reason }),
      };
    });
}

export function resolveSpawnParentNode(
  draft: SpawnDraft,
  snapshot: FleetSnapshot,
): SpawnParentResolution {
  if (draft.parentAgentId === null) {
    return { kind: "resolved", draft: { ...draft, parentNodeId: null } };
  }

  const candidateOptions = listSpawnParentOptions(snapshot).filter((parentOption) => (
    parentOption.agentId === draft.parentAgentId
      && (draft.parentNodeId === null || parentOption.machine === draft.parentNodeId)
  ));
  const optionsByMachine = new Map<string, SpawnParentOption>();
  for (const candidateOption of candidateOptions) {
    optionsByMachine.set(candidateOption.machine, candidateOption);
  }
  const uniqueOptions = [...optionsByMachine.values()];
  if (uniqueOptions.length === 1) {
    const selectedOption = uniqueOptions[0];
    if (selectedOption === undefined) {
      return {
        kind: "none",
        draft: { ...draft, parentAgentId: null, parentNodeId: null },
      };
    }
    return {
      kind: "resolved",
      draft: {
        ...draft,
        parentAgentId: selectedOption.agentId,
        parentNodeId: selectedOption.machine,
      },
    };
  }
  if (uniqueOptions.length > 1) {
    return {
      kind: "ambiguous",
      parentAgentId: draft.parentAgentId,
      machines: uniqueOptions.map((parentOption) => parentOption.machine),
    };
  }
  return {
    kind: "none",
    draft: { ...draft, parentAgentId: null, parentNodeId: null },
  };
}

export interface SpawnDraft {
  readonly machine: string;
  readonly name: string;
  readonly kind: string;
  readonly workingDirectory: string;
  readonly parentAgentId: string | null;
  /** Null when no parent is chosen, or until submit resolves a parent ID to a live machine. */
  readonly parentNodeId: string | null;
  /** Free text: a new model name must not need a web release. Empty means the harness default. */
  readonly model: string;
  readonly effort: string;
  /** Checked Bypass permissions. Never stored, so a reload always starts unchecked. */
  readonly bypass?: boolean;
  /** Close the lane after its report. Never stored, so a reload always starts unchecked. */
  readonly oneShot?: boolean;
  /** Start as an orchestrator; the parent chosen for a lane is kept beside it. */
  readonly orchestrator?: boolean;
  /** A saved setup's start, whose taken name the host numbers. A typed name is never numbered. */
  readonly numberTakenName?: boolean;
  /** The past conversation chosen to resume. Never stored; it belongs to one machine, type and folder. */
  readonly resumeSessionId?: string;
  /** The paid Claude key, by its name in Settings. Never stored; absent means the subscriptions. */
  readonly paidKey?: string;
  /** The start's Linear ticket. Never stored, so a reload always starts without one. */
  readonly ticket?: string;
}

export const emptySpawnDraft: SpawnDraft = {
  machine: "",
  name: "",
  kind: "",
  workingDirectory: "",
  parentAgentId: null,
  parentNodeId: null,
  model: "",
  effort: "",
};

export function spawnDraftFromDeepLink(
  link: Readonly<{
    machine?: string | undefined;
    parent?: string | undefined;
    parentMachine?: string | undefined;
  }>,
): Partial<SpawnDraft> {
  return {
    ...(link.machine === undefined ? {} : { machine: link.machine }),
    ...(link.parent === undefined
      ? {}
      : { parentAgentId: link.parent, parentNodeId: link.parentMachine ?? null }),
  };
}

export function recentLanesView(query: Readonly<{
  data: RecentLaneHistory | undefined; isError: boolean; isFetching: boolean; isPending: boolean;
}>) {
  return {
    lanes: query.data?.lanes,
    folders: query.isError ? undefined : query.data?.folders,
    isLoading: query.isPending || query.isFetching,
    isError: query.isError,
  };
}

export function recentFolderChoices(
  machine: string,
  folders: RecentLaneHistory["folders"],
  agents: readonly Pick<AgentRow, "machine" | "cwd">[],
): string[] {
  if (folders === undefined) return [];
  const ranked = Object.hasOwn(folders, machine) ? folders[machine] ?? [] : [];
  const paths = new Map(ranked.map((path) => [recentFolderKey(path), path]));
  for (const agent of agents) {
    if (paths.size >= RECENT_FOLDERS_LIMIT) break;
    if (agent.machine !== machine || !agent.cwd) continue;
    const key = recentFolderKey(agent.cwd);
    if (!paths.has(key)) paths.set(key, agent.cwd);
  }
  return [...paths.values()];
}

export function recentLanesRefreshKey(
  agents: readonly Pick<AgentRow, "machine" | "occurrenceId" | "sessionId">[],
  feeds: readonly Pick<MachineFeed, "machine" | "feed">[] = [],
): string {
  const agentPart = agents.map((agent) => `${agent.machine}:${agent.occurrenceId}:${agent.sessionId ?? ""}`).sort().join(",");
  const feedPart = feeds.map((feed) => `${feed.machine}:${feed.feed}`).sort().join(",");
  return `${agentPart}|${feedPart}`;
}

/** A Claude or Codex resume comes back at its session's settings, so only what is typed afterwards is sent. */
export function resumesAtSessionSettings(kind: string): boolean {
  return kind === "claude" || kind === "codex";
}

export function draftFromRecentLane(lane: RecentClosedLane): SpawnDraft {
  const effort = lane.effort !== null && kindAcceptsEffort(lane.kind, lane.effort) ? lane.effort : "";
  // Bypass is never auto-checked from history; the operator opts in explicitly each time.
  return {
    ...emptySpawnDraft,
    machine: lane.machine, name: lane.name, kind: lane.kind,
    workingDirectory: lane.workingDirectory ?? "", model: lane.model ?? "", effort,
    ...(lane.sessionId !== null ? { resumeSessionId: lane.sessionId } : {}),
    ...(lane.sessionId !== null && resumesAtSessionSettings(lane.kind) ? { model: "", effort: "" } : {}),
  };
}

/** A one-click start needs a type and a folder; the machine may be left to automatic placement. */
export function templateStartable(template: SavedLaneTemplate): boolean {
  return template.kind !== undefined && template.folder !== undefined;
}

/** The host gives the lane the next free number when its saved name is in use. */
export function draftFromTemplate(template: SavedLaneTemplate): SpawnDraft {
  const name = template.agentName ?? committedAgentName(normalizeAgentNameInput(template.id)).slice(0, AGENT_NAME_MAX_LENGTH).replace(/-+$/u, "");
  const kind = template.kind ?? "";
  const effort = template.effort !== undefined && kindAcceptsEffort(kind, template.effort) ? template.effort : "";
  return {
    ...emptySpawnDraft,
    machine: template.machine ?? "", name: name || "lane", kind,
    workingDirectory: template.folder ?? "", model: template.model ?? "", effort, numberTakenName: true,
    ...(template.bypass === true ? { bypass: true } : {}),
    ...(template.orchestrator === true ? { orchestrator: true } : {}),
  };
}

/** The template a Save would write from the form; undefined until it has a type and a folder. */
export function templateFromDraft(id: string, draft: SpawnDraft): SavedLaneTemplate | undefined {
  const optional = (value: string) => value.trim() === "" ? undefined : value.trim();
  const agentName = committedAgentName(normalizeAgentNameInput(draft.name)).slice(0, AGENT_NAME_MAX_LENGTH).replace(/-+$/u, "");
  const fields = {
    id: optional(id), agentName: isValidAgentName(agentName) ? agentName : undefined, kind: optional(draft.kind), folder: optional(draft.workingDirectory),
    machine: optional(draft.machine), model: optional(draft.model), effort: optional(draft.effort),
    bypass: draft.bypass === true ? true : undefined,
    orchestrator: draft.orchestrator === true ? true : undefined,
  };
  if (fields.id === undefined || fields.kind === undefined || fields.folder === undefined) return undefined;
  const parsed = savedLaneTemplateSchema.safeParse(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));
  return parsed.success ? parsed.data : undefined;
}

export type SpawnDraftField =
  | "machine"
  | "name"
  | "kind"
  | "workingDirectory"
  | "parent"
  | "model"
  | "effort"
  | "resume"
  | "paidKey"
  | "ticket";

/** The kinds that can run on a paid key, each with its own list in Settings. */
export type PaidKeyKind = "claude" | "codex";

export function isPaidKeyKind(kind: string): kind is PaidKeyKind {
  return kind === "claude" || kind === "codex";
}

function draftForKind(currentDraft: SpawnDraft, nextKind: string): SpawnDraft {
  // A level the new harness does not accept would be refused at the connector, so it is
  // dropped here rather than left in a picker that no longer offers it.
  const keepsEffort = currentDraft.effort === ""
    || kindAcceptsEffort(nextKind, currentDraft.effort);
  // A model belongs to the kind it was picked for.
  const model = currentDraft.kind === "" || currentDraft.kind === nextKind ? currentDraft.model : "";
  return { ...draftWithoutPaidKey(draftWithoutResume(currentDraft)), kind: nextKind, model, effort: keepsEffort ? currentDraft.effort : "" };
}

function grokEffortFor(model: string, effort: string): string {
  const limits = grokModelLimits(model);
  return effort === "" || (limits !== undefined && (limits.levels as readonly string[]).includes(effort)) ? effort : "";
}

function draftForPaidKey(currentDraft: SpawnDraft, fieldValue: string | null): SpawnDraft {
  const wasGrok = isGrokAccount(currentDraft.paidKey);
  const nextGrok = isGrokAccount(fieldValue);
  const base = fieldValue === null ? draftWithoutPaidKey(currentDraft) : { ...currentDraft, paidKey: fieldValue };
  if (wasGrok === nextGrok) return base;
  const keepsModel = nextGrok ? grokModelLimits(base.model) !== undefined : grokModelLimits(base.model) === undefined;
  const model = keepsModel ? base.model : "";
  return { ...base, model, effort: nextGrok ? grokEffortFor(model, base.effort) : base.effort };
}

export function updateSpawnDraft(
  currentDraft: SpawnDraft,
  fieldName: SpawnDraftField,
  fieldValue: string | null,
): SpawnDraft {
  switch (fieldName) {
    case "machine": {
      // The parent survives a machine change: it never had to be on the machine being spawned onto.
      // Bypass does not: each machine allows it or not.
      return {
        ...draftWithoutBypass(currentDraft),
        ...(currentDraft.oneShot === true ? { oneShot: true } : {}),
        ...(currentDraft.numberTakenName === true ? { numberTakenName: true } : {}),
        machine: fieldValue ?? "",
        workingDirectory: "",
      };
    }
    case "name":
      return { ...currentDraft, name: fieldValue ?? "", ...(currentDraft.numberTakenName === true ? { numberTakenName: false } : {}) };
    case "kind":
      return draftForKind(currentDraft, fieldValue ?? "");
    case "ticket":
      return { ...currentDraft, ticket: fieldValue ?? "" };
    case "model": {
      const model = fieldValue ?? "";
      return isGrokAccount(currentDraft.paidKey)
        ? { ...currentDraft, model, effort: grokEffortFor(model, currentDraft.effort) }
        : { ...currentDraft, model };
    }
    case "effort":
      return { ...currentDraft, effort: fieldValue ?? "" };
    case "workingDirectory":
      return { ...draftWithoutResume(currentDraft), workingDirectory: fieldValue ?? "" };
    case "resume":
      return fieldValue === null || fieldValue === ""
        ? draftWithoutResume(currentDraft)
        : { ...draftWithoutPaidKey(currentDraft), resumeSessionId: fieldValue,
          ...(resumesAtSessionSettings(currentDraft.kind) ? { model: "", effort: "" } : {}) };
    case "paidKey":
      return draftForPaidKey(currentDraft, fieldValue);
    case "parent": {
      const chosenParent = fieldValue === null ? null : parseSpawnParentOptionValue(fieldValue);
      return {
        ...currentDraft,
        parentAgentId: chosenParent?.agentId ?? null,
        parentNodeId: chosenParent?.machine ?? null,
      };
    }
  }
}

export interface SpawnDraftStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export function readStoredSpawnDraft(
  storage: SpawnDraftStorage | undefined = browserSessionStorage(),
): Partial<SpawnDraft> {
  if (storage === undefined) {
    return {};
  }
  const rawDraft = storage.getItem(webConfig.spawnDraftStorageKey);
  if (rawDraft === null) {
    return {};
  }
  try {
    const parsedDraft: unknown = JSON.parse(rawDraft) as unknown;
    if (!isRecord(parsedDraft)) {
      return {};
    }
    return {
      ...(typeof parsedDraft.machine === "string" ? { machine: parsedDraft.machine } : {}),
      ...(typeof parsedDraft.name === "string" ? { name: parsedDraft.name } : {}),
      ...(typeof parsedDraft.kind === "string" ? { kind: parsedDraft.kind } : {}),
      ...(typeof parsedDraft.model === "string" ? { model: parsedDraft.model } : {}),
      ...(typeof parsedDraft.effort === "string" ? { effort: parsedDraft.effort } : {}),
      ...(typeof parsedDraft.workingDirectory === "string"
        ? { workingDirectory: parsedDraft.workingDirectory }
        : {}),
      ...(typeof parsedDraft.parentAgentId === "string" || parsedDraft.parentAgentId === null
        ? { parentAgentId: parsedDraft.parentAgentId }
        : {}),
      ...(typeof parsedDraft.parentNodeId === "string" || parsedDraft.parentNodeId === null
        ? { parentNodeId: parsedDraft.parentNodeId }
        : {}),
      ...(parsedDraft.orchestrator === true ? { orchestrator: true } : {}),
    };
  } catch {
    return {};
  }
}

export function writeSpawnDraft(
  draft: SpawnDraft,
  storage: SpawnDraftStorage | undefined = browserSessionStorage(),
): void {
  const { ticket, ...kept } = draftWithoutPaidKey(draftWithoutBypass(draft));
  void ticket;
  storage?.setItem(webConfig.spawnDraftStorageKey, JSON.stringify(kept));
}

function draftWithoutPaidKey(draft: SpawnDraft): SpawnDraft {
  const { paidKey, ...rest } = draft;
  void paidKey;
  return rest;
}

/**
 * A resume names the key saved in its row, so the host checks that key and asks for no subscription.
 * With no row the person's choice stands, and the host refuses one that is not the conversation's.
 */
export function withSavedPaidKey(draft: SpawnDraft, saved: Readonly<{ paidKey?: string | undefined }> | undefined): SpawnDraft {
  if (draft.resumeSessionId === undefined || saved === undefined) return draft;
  return saved.paidKey === undefined ? draftWithoutPaidKey(draft) : { ...draft, paidKey: saved.paidKey };
}

export function draftWithoutResume(draft: SpawnDraft): SpawnDraft {
  return { ...draftWithoutBypass(draft), ...(draft.bypass === true ? { bypass: true } : {}), ...(draft.oneShot === true ? { oneShot: true } : {}),
    ...(draft.numberTakenName === true ? { numberTakenName: true } : {}) };
}

function draftWithoutBypass(draft: SpawnDraft): SpawnDraft {
  return {
    machine: draft.machine,
    name: draft.name,
    kind: draft.kind,
    workingDirectory: draft.workingDirectory,
    parentAgentId: draft.parentAgentId,
    parentNodeId: draft.parentNodeId,
    model: draft.model,
    effort: draft.effort,
    ...(draft.orchestrator === true ? { orchestrator: true } : {}),
    ...(draft.paidKey === undefined ? {} : { paidKey: draft.paidKey }),
    ...(draft.ticket === undefined ? {} : { ticket: draft.ticket }),
  };
}

/** Why the form's start cannot be an orchestrator. */
export const orchestratorRefusal = (draft: SpawnDraft): string | undefined =>
  orchestratorStartRefusal({ resumed: draft.resumeSessionId !== undefined, oneShot: draft.oneShot === true });

/** Whether this start is sent as an orchestrator; where it cannot be, the choice is off and the start is a lane. */
export const startsOrchestrator = (draft: SpawnDraft): boolean => draft.orchestrator === true && orchestratorRefusal(draft) === undefined;

export function agentSpawnMessage(
  draft: SpawnDraft,
  requestId: string,
  startId: string = crypto.randomUUID(),
  confirmation?: SpawnRouteOffer,
): AgentSpawnMessage | AgentSpawnManagedMessage {
  const orchestrator = startsOrchestrator(draft);
  const shared = {
    requestId,
    name: draft.name,
    kind: draft.kind,
    workingDirectory: draft.workingDirectory,
    parentAgentId: orchestrator ? null : draft.parentAgentId,
    ...(orchestrator || draft.parentNodeId === null ? {} : { parentNodeId: draft.parentNodeId }),
    ...(orchestrator ? { orchestrator: true as const } : {}),
    // Empty means the harness default, so the field is dropped rather than sent blank.
    ...(draft.model === "" ? {} : { model: draft.model }),
    ...(draft.effort === "" ? {} : { effort: draft.effort as AgentSpawnManagedMessage["effort"] }),
    ...(draft.bypass === true ? { permissionMode: "bypass" as const } : {}),
    ...(draft.oneShot === true ? { oneShot: true } : {}),
    ...(draft.numberTakenName === true ? { numberTakenName: true } : {}),
    ...(draft.resumeSessionId === undefined ? {} : { resumeSessionId: draft.resumeSessionId }),
    ...(draft.ticket === undefined ? {} : { ticket: draft.ticket }),
    ...(!isPaidKeyKind(draft.kind) || draft.paidKey === undefined ? {} : { paidKey: draft.paidKey }),
  };
  if ((draft.kind === "gemini" || draft.kind === "muse") && draft.machine !== "") {
    return { type: "agent.spawn", nodeId: draft.machine, ...shared };
  }
  const placement = { version: "1", startId, ...(confirmation === undefined ? {} : { confirmation }) } as const;
  return {
    type: "agent.spawn.managed",
    placement: draft.machine === "" ? { ...placement, mode: "automatic" } : { ...placement, mode: "explicit", nodeId: draft.machine },
    ...shared,
  };
}

export function clearStoredSpawnDraft(
  storage: SpawnDraftStorage | undefined = browserSessionStorage(),
): void {
  storage?.removeItem(webConfig.spawnDraftStorageKey);
}

export interface SpawnRecord extends SpawnDraft {
  readonly requestId: string;
  readonly sentAt: string;
  readonly status: SpawnStatus;
  readonly startId?: string;
  readonly confirmation?: SpawnRouteOffer;
  readonly offer?: SpawnRouteOffer;
  readonly targetNodeId?: string;
  /** The name the host gave a numbered start. Shown only: a retry sends `name`, the one asked for. */
  readonly givenName?: string;
  /** How far the spawn has been observed to get, separate from whether the request settled. */
  readonly stage: ActionStage;
  /** The pane the machine created, known from the delivered stage onward. */
  readonly deliveredPaneId?: string;
  readonly startWaitedMs?: number;
  readonly errorCode?: ErrorMessage["code"];
  readonly errorMessage?: string;
  /** The started agent's Orchestrator role could not be saved. */
  readonly roleNotSet?: true;
  readonly errorFieldPath?: string;
  readonly unknownReason?: string;
  readonly departedReason?: string;
  readonly startedState?: SpawnStartedState;
  readonly spawnedAgent?: AgentSpawnedMessage;
}

export interface SpawnStateStoreOptions {
  readonly now?: () => string;
  readonly onProtocolError?: (error: Error) => void;
}

export type SpawnStateListener = () => void;

export class SpawnStateStore {
  private readonly records = new Map<string, SpawnRecord>();
  private readonly listeners = new Set<SpawnStateListener>();
  private readonly now: () => string;
  private readonly onProtocolError: (error: Error) => void;
  private latest: string | null = null;
  public constructor(options: SpawnStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.onProtocolError = options.onProtocolError ?? (() => undefined);
  }

  public subscribe(listener: SpawnStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(requestId: string): SpawnRecord | undefined {
    return this.records.get(requestId);
  }

  /** True while the latest spawn request is in flight or dropped without a reply. */
  public hasPending(): boolean {
    const status = this.latest === null ? undefined : this.records.get(this.latest)?.status;
    return status === "pending" || status === "unknown";
  }

  public get activeRequestId(): string | null {
    const record = this.latest === null ? undefined : this.get(this.latest);
    if (record === undefined || record.status === "acknowledged" || record.status === "failed") return null;
    return record.status !== "pending" && record.startId === undefined ? null : this.latest;
  }

  public prepareRequest(draft: SpawnDraft, requestId: string, previousRequestId?: string): AgentSpawnMessage | AgentSpawnManagedMessage | undefined {
    const activeId = this.activeRequestId;
    if (activeId !== null && activeId !== previousRequestId) return undefined;
    const previous = previousRequestId === undefined ? undefined : this.get(previousRequestId);
    if (previousRequestId !== undefined && (previous === undefined || this.latest !== previousRequestId)) return undefined;
    // Route confirmation belongs to the previous start ID.
    const continuing = previous?.status === "failed" ? undefined : previous;
    if (continuing !== undefined && (activeId === null || continuing.status === "pending")) return undefined;
    // Confirmation and a reusable request can drop an unsupported effort before dispatch.
    const chosen = (continuing?.status === "confirm" || continuing?.status === "reusable") && continuing.kind === "codex" && draft.effort === ""
      ? { ...continuing, effort: "" }
      : continuing ?? draft;
    // A retry under a new start ID could run beside its first try, so the taken name has to stop it.
    const payload = previousRequestId === undefined || continuing?.startId !== undefined ? chosen : { ...chosen, numberTakenName: false };
    const confirmation = continuing?.status === "confirm" ? continuing.offer : continuing?.confirmation;
    const message = agentSpawnMessage(payload, requestId, continuing?.startId, confirmation);
    return this.begin({ ...draftWithoutBypass(payload),
      ...(payload.bypass === true ? { bypass: true } : {}),
      ...(payload.oneShot === true ? { oneShot: true } : {}),
      ...(payload.numberTakenName === true ? { numberTakenName: true } : {}),
      ...(payload.resumeSessionId === undefined ? {} : { resumeSessionId: payload.resumeSessionId }),
      requestId,
      ...(continuing?.givenName === undefined ? {} : { givenName: continuing.givenName }),
      ...(message.type === "agent.spawn.managed" ? { startId: message.placement.startId } : {}),
      ...(confirmation === undefined ? {} : { confirmation }),
    }) ? message : undefined;
  }

  public discardPreview(requestId: string): boolean {
    const record = this.get(requestId);
    if (requestId !== this.latest || (record?.status !== "confirm" && record?.status !== "reusable")) return false;
    this.latest = null;
    this.publish();
    return true;
  }

  public begin(draft: SpawnDraft & Pick<SpawnRecord, "requestId" | "startId" | "confirmation" | "givenName">): boolean {
    if (this.records.has(draft.requestId)) {
      this.onProtocolError(new Error(`Spawn request ${draft.requestId} was already recorded`));
      return false;
    }

    this.latest = draft.requestId;
    this.records.set(draft.requestId, {
      ...draft,
      sentAt: this.now(),
      status: "pending",
      stage: "sent",
    });
    this.publish();
    return true;
  }

  public receive(message: ServerMessage): boolean {
    if (
      message.type !== "agent.spawned"
      && message.type !== "agent.spawn.delivered"
      && message.type !== "agent.spawn.pending"
      && message.type !== "agent.spawn.placement"
      && message.type !== "error"
    ) {
      return false;
    }

    if (message.requestId === undefined) {
      return false;
    }
    const currentRecord = this.records.get(message.requestId);
    if (currentRecord === undefined || currentRecord.status !== "pending") {
      return false;
    }

    if (message.type === "agent.spawn.placement") {
      this.records.set(message.requestId, this.placementRecord(currentRecord, message));
    } else if (message.type === "agent.spawn.delivered") {
      this.records.set(message.requestId, {
        ...currentRecord,
        ...hostGivenName(currentRecord, message.name),
        targetNodeId: message.nodeId,
        stage: advanceActionStage(currentRecord.stage, "delivered"),
        deliveredPaneId: message.paneId,
      });
    } else if (message.type === "agent.spawn.pending") {
      this.records.set(message.requestId, {
        ...currentRecord,
        ...hostGivenName(currentRecord, message.name),
        ...(message.orchestratorRole === "not-set" ? { roleNotSet: true as const } : {}),
        targetNodeId: message.nodeId,
        status: "start-unconfirmed",
        stage: advanceActionStage(currentRecord.stage, "delivered"),
        deliveredPaneId: message.paneId,
        startWaitedMs: message.waitedMs,
      });
    } else if (message.type === "agent.spawned") {
      this.records.set(message.requestId, acknowledgedSpawn(currentRecord, message));
    } else {
      this.records.set(message.requestId, {
        ...currentRecord,
        status: currentRecord.startId !== undefined && message.code === "internal" ? "unknown" : "failed",
        errorCode: message.code,
        errorMessage: message.message,
        ...(message.fieldPath === undefined ? {} : { errorFieldPath: message.fieldPath }),
      });
    }
    this.publish();
    return true;
  }

  private placementRecord(record: SpawnRecord, message: AgentSpawnPlacementMessage): SpawnRecord {
    const { status, offer, result, nodeId } = message;
    const expectedNode = record.machine || undefined;
    if (status === "confirm" && result === undefined && nodeId === undefined && message.message === undefined
      && offer !== undefined && offer.startId === record.startId && offer.kind === record.kind
      && offer.paidKey === (isPaidKeyKind(record.kind) ? record.paidKey : undefined)
      && (expectedNode === undefined || offer.nodeId === expectedNode)) return { ...record, status, offer };
    const replayNode = record.confirmation?.nodeId ?? expectedNode ?? record.targetNodeId;
    const automaticReplay = replayNode === undefined && record.startId !== undefined;
    if (status === "replay" && offer === undefined && result !== undefined && nodeId === result.nodeId
      && (automaticReplay || replayNode === result.nodeId)
      && (record.numberTakenName === true || result.name === record.name)
      && message.message === undefined) {
      return acknowledgedSpawn(record, { type: "agent.spawned", requestId: message.requestId, ...result,
        ...(message.orchestratorRole === undefined ? {} : { orchestratorRole: message.orchestratorRole }) });
    }
    if (offer === undefined && result === undefined && (expectedNode === undefined || nodeId === undefined || nodeId === expectedNode)) {
      if (status === "reusable" && message.message !== undefined) return { ...record, status, errorMessage: message.message };
      if (status === "replay" || status === "consumed") {
        return { ...record, status: "unknown", ...(message.message === undefined ? {} : { unknownReason: message.message }) };
      }
    }
    this.onProtocolError(new Error("Invalid managed spawn reply"));
    return { ...record, status: "unknown", unknownReason: "Invalid placement reply" };
  }

  public markConnectionLost(reason = "connection lost while spawn was pending"): void {
    let changed = false;
    for (const [requestId, record] of this.records) {
      if (record.status !== "pending") {
        continue;
      }
      this.records.set(requestId, {
        ...record,
        status: "unknown",
        unknownReason: reason,
      });
      changed = true;
    }
    if (changed) {
      this.publish();
    }
  }

  public markSpawnedAgentDeparted(requestId: string, reason: string): boolean {
    const currentRecord = this.records.get(requestId);
    if (currentRecord?.status !== "acknowledged"
      || currentRecord.spawnedAgent?.sessionId !== null
      || currentRecord.departedReason !== undefined) {
      return false;
    }
    this.records.set(requestId, {
      ...currentRecord,
      status: "failed",
      departedReason: reason,
    });
    this.publish();
    return true;
  }

  public markRequestUnknown(requestId: string, reason: string): boolean {
    const currentRecord = this.records.get(requestId);
    if (currentRecord === undefined || currentRecord.status !== "pending") {
      return false;
    }
    this.records.set(requestId, {
      ...currentRecord,
      status: "unknown",
      unknownReason: reason,
    });
    this.publish();
    return true;
  }

  public reset(): void {
    this.records.clear();
    this.latest = null;
    this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

/** Only a numbered start gets a name other than the one asked for. */
function hostGivenName(record: SpawnRecord, name: string): Pick<SpawnRecord, "givenName"> {
  return name === record.name ? {} : { givenName: name };
}

function acknowledgedSpawn(record: SpawnRecord, message: AgentSpawnedMessage): SpawnRecord {
  return {
    ...record,
    ...(message.orchestratorRole === "not-set" ? { roleNotSet: true as const } : {}),
    status: "acknowledged",
    stage: advanceActionStage(record.stage, "started"),
    ...(message.startedState === undefined ? {} : { startedState: message.startedState }),
    spawnedAgent: message,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function browserSessionStorage(): SpawnDraftStorage | undefined {
  try {
    if (typeof window === "undefined") {
      return undefined;
    }
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}
