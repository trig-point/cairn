import { isAgentRole } from "../agent-role.ts";
import { isCodexSpeed } from "../agent-switch.ts";
import { githubOwnerSchema } from "../github-access.ts";
import { agentStateSchema } from "../generated/validators.ts";
import { agentKindForPeer } from "../agent-kinds.ts";
import {
  ACTIVE_RUN_LABEL_MAX,
  CLAUDE_SESSION_STATUSES,
  LIVE_PERMISSION_MODES,
  type LivePermissionMode,
  type AgentRole,
  type ClaudeSessionStatusReading,
  type DaemonAgentStatus,
  type RawAgentSnapshot,
  type RawCairnAgentIdStatus,
  type RawFeedEvent,
  type RawObservedLaunch,
  type RawPaneAgentDetected,
  type RawPaneAgentStatusChanged,
  type RawPaneLifecycleEvent,
} from "./feed-types.ts";
import { AGENT_EFFORT_LEVELS, isAgentEffortLevel } from "../agent-effort.ts";
import { AGENT_REPORT_MODEL_PATTERN } from "../agent-report-values.ts";
import { DROPPED_FLAG_MAX_LENGTH, DROPPED_FLAG_PATTERN, DROPPED_FLAGS_MAX } from "../agent-restart.ts";
import { parseAgentSwitch, CAIRN_AGENT_ID_PATTERN, UplinkWireError, parseAgentParentLink } from "./uplink-wire.ts";
import { isLaneTicketKey } from "./lane-ticket.ts";

const AGENT_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "working",
  "blocked",
  "done",
  "unknown",
]);

/**
 * Revalidates a feed event that crossed the uplink. The connector parsed it once against its own
 * daemon, but the sidecar must not take a wire payload's word for its shape.
 */
export function parseRawFeedEvent(value: unknown): RawFeedEvent {
  const record = asRecord(value, "feed event");
  const eventName = requiredString(record, "event");
  if (eventName === "subscription.started") {
    return { event: "subscription.started" };
  }
  if (eventName === "agent.list") {
    const agents = record.agents;
    if (!Array.isArray(agents)) {
      throw new UplinkWireError("agent.list must carry an agents array");
    }
    if (record.fresh !== undefined && typeof record.fresh !== "boolean") {
      throw new UplinkWireError("agent.list fresh marker must be a boolean");
    }
    const switches = record.open_switches;
    if (switches !== undefined && !Array.isArray(switches)) {
      throw new UplinkWireError("agent.list open_switches must be an array");
    }
    return { event: "agent.list", agents: agents.map(parseAgentSnapshot), ...(record.fresh === undefined ? {} : { fresh: record.fresh }),
      ...(switches === undefined ? {} : { open_switches: switches.map(parseOpenSwitch) }) };
  }
  if (eventName === "pane.agent_status_changed") {
    return { event: eventName, data: parseStatusChanged(asRecord(record.data, "event data")) };
  }
  if (eventName === "pane.agent_detected") {
    return { event: eventName, data: parseAgentDetected(asRecord(record.data, "event data")) };
  }
  if (eventName === "pane.closed" || eventName === "pane.exited") {
    return { event: eventName, data: parseLifecycle(asRecord(record.data, "event data")) };
  }
  throw new UplinkWireError(`Feed event ${eventName} is not a forwarded event`);
}

function parseOpenSwitch(value: unknown) {
  const open = asRecord(value, "open switch");
  return { ...parseAgentSwitch(open), pane_id: requiredString(open, "pane_id"), terminal_id: requiredString(open, "terminal_id"),
    session_id: requiredString(open, "session_id") };
}

export function rawFeedEventForPeer(event: RawFeedEvent, geminiKind: boolean, directorRole = false): RawFeedEvent {
  const forPeer = <Agent extends { agent?: string }>(agent: Agent): Agent => {
    const kind = agentKindForPeer(agent.agent, geminiKind, "unknown");
    return kind === agent.agent ? agent : { ...agent, agent: kind };
  };
  if (event.event === "agent.list") {
    const agents = event.agents.map(agent => {
      const snapshot = forPeer(agent);
      if (directorRole || snapshot.role !== "director") return snapshot;
      const legacy = { ...snapshot, role: "orchestrator" as const };
      delete legacy.parent_link;
      delete legacy.parent_agent_id;
      delete legacy.parent_label;
      delete legacy.parent_node;
      delete legacy.parent_name;
      return legacy;
    });
    return agents.every((agent, index) => agent === event.agents[index]) ? event : { ...event, agents };
  }
  if (geminiKind) return event;
  switch (event.event) {
    case "pane.agent_detected": {
      const data = forPeer(event.data);
      return data === event.data ? event : { ...event, data };
    }
    case "pane.agent_status_changed": {
      const data = forPeer(event.data);
      return data === event.data ? event : { ...event, data };
    }
    default:
      return event;
  }
}

function parseAgentSnapshot(value: unknown): RawAgentSnapshot {
  const record = asRecord(value, "agent snapshot");
  return {
    terminal_id: requiredString(record, "terminal_id"),
    ...(record.parent_link === undefined ? {} : { parent_link: parseAgentParentLink(record.parent_link) }),
    ...optionalFlags(record, "parent_links_unavailable", "dispatch_roster_unavailable"),
    agent_status: parseAgentStatus(record.agent_status),
    pane_id: requiredString(record, "pane_id"),
    workspace_id: requiredString(record, "workspace_id"),
    ...(record.agent === undefined ? {} : { agent: requiredString(record, "agent") }),
    ...(record.interactive_ready === undefined
      ? {}
      : { interactive_ready: requiredBoolean(record, "interactive_ready") }),
    ...(record.background_work === undefined
      ? {}
      : { background_work: requiredBoolean(record, "background_work") }),
    ...(record.agent_session === undefined
      ? {}
      : {
          agent_session:
            record.agent_session === null
              ? null
              : parseAgentSession(asRecord(record.agent_session, "agent_session")),
        }),
    ...(record.state_change_seq === undefined
      ? {}
      : { state_change_seq: requiredCounter(record, "state_change_seq") }),
    ...parseCompletionSeq(record),
    ...parseFolders(record),
    ...parseAgentNames(record),
    ...(record.parent_agent_id === undefined
      ? {}
      : { parent_agent_id: nullableString(record, "parent_agent_id") }),
    ...(record.parent_node === undefined
      ? {}
      : { parent_node: nullableString(record, "parent_node") }),
    ...(record.parent_name === undefined
      ? {}
      : { parent_name: nullableString(record, "parent_name") }),
    ...(record.parent_label === undefined
      ? {}
      : { parent_label: nullableString(record, "parent_label") }),
    ...(record.native_rows === undefined
      ? {}
      : { native_rows: requiredDimension(record, "native_rows") }),
    ...(record.native_columns === undefined
      ? {}
      : { native_columns: requiredDimension(record, "native_columns") }),
    ...(record.role === undefined ? {} : { role: parseAgentRole(record.role) }),
    ...(record.observed_launch === undefined
      ? {}
      : { observed_launch: parseObservedLaunch(asRecord(record.observed_launch, "observed_launch")) }),
    ...parseCairnAgentIdentity(record),
    ...parsePaid(record),
    ...parsePermissionMode(record),
    ...(record.agent_switch === undefined ? {} : { agent_switch: parseAgentSwitch(record.agent_switch) }),
    ...parseLivePermissionMode(record),
    ...parseLastTurn(record.last_turn),
    ...parseStartedRole(record.started_role),
    ...parseLiveLaunch(record.live_launch),
    ...parseCodexSpeed(record.codex_speed),
    ...(record.gemini_route === "gateway" || record.gemini_route === "own-login" ? { gemini_route: record.gemini_route } : {}),
    ...parseGitHubRepo(record.github_repo),
    ...(record.slash_commands === undefined ? {} : { slash_commands: agentStateSchema.shape.slashCommands.parse(record.slash_commands)! }),
    ...parseClaudeSessionStatus(record),
    ...(isLaneTicketKey(record.lane_ticket) ? { lane_ticket: record.lane_ticket } : {}),
    ...parseActiveRun(record.active_run),
  };
}

// An invalid run reads as no run, so the row shows what it would without one.
function parseActiveRun(value: unknown): Pick<RawAgentSnapshot, "active_run"> {
  if (typeof value !== "object" || value === null) return {};
  const { label, started_at: startedAt } = value as Record<string, unknown>;
  return typeof label === "string" && label.length > 0 && label.length <= ACTIVE_RUN_LABEL_MAX
    && typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt))
    ? { active_run: { label, started_at: startedAt } } : {};
}

// A bad repository only costs its links, so it is dropped rather than refusing the whole list.
function parseGitHubRepo(value: unknown): Pick<RawAgentSnapshot, "github_repo"> {
  if (typeof value !== "string") return {};
  const owner = /^([^\s/]+)\/(?!\.{1,2}$)[a-z0-9_.-]+$/iu.exec(value)?.[1];
  return githubOwnerSchema.safeParse(owner).success ? { github_repo: value } : {};
}

// A daemon that sends null for "no finished turn" means the same as absent.
function parseCompletionSeq(record: Record<string, unknown>): Pick<RawAgentSnapshot, "completion_seq"> {
  return record.completion_seq === undefined || record.completion_seq === null
    ? {} : { completion_seq: requiredCounter(record, "completion_seq") };
}

function parseFolders(record: Record<string, unknown>): Pick<RawAgentSnapshot, "cwd" | "foreground_cwd"> {
  return {
    ...(record.cwd === undefined ? {} : { cwd: nullableString(record, "cwd") }),
    ...(record.foreground_cwd === undefined ? {} : { foreground_cwd: nullableString(record, "foreground_cwd") }),
  };
}

function parseAgentNames(record: Record<string, unknown>): Pick<RawAgentSnapshot, "name" | "restored_name"> {
  return {
    ...(record.name === undefined ? {} : { name: nullableString(record, "name") }),
    ...(record.restored_name === undefined ? {} : { restored_name: requiredString(record, "restored_name") }),
  };
}

function parseLivePermissionMode(record: Record<string, unknown>): Pick<RawAgentSnapshot, "live_permission_mode"> {
  const value = record.live_permission_mode;
  if (value === undefined) return {};
  if (typeof value !== "string" || !LIVE_PERMISSION_MODES.some((mode) => mode === value)) {
    throw new UplinkWireError("live_permission_mode is not a supported mode");
  }
  return { live_permission_mode: value as LivePermissionMode };
}

// A bad turn reads as not known.
function parseLastTurn(value: unknown): Pick<RawAgentSnapshot, "last_turn"> {
  const turn = agentStateSchema.shape.lastTurn.safeParse(value);
  return turn.success && turn.data !== undefined ? { last_turn: turn.data } : {};
}

const liveModelPattern = new RegExp(AGENT_REPORT_MODEL_PATTERN, "u");

function parseCodexSpeed(value: unknown): Pick<RawAgentSnapshot, "codex_speed"> {
  return isCodexSpeed(value) ? { codex_speed: value } : {};
}

// A bad value only costs the reading, so it is dropped rather than refusing the whole list.
function parseLiveLaunch(value: unknown): Pick<RawAgentSnapshot, "live_launch"> {
  if (typeof value !== "object" || value === null) return {};
  const { model, effort, effortUnnamed, unconfirmed, switching } = value as Record<string, unknown>;
  const level = AGENT_EFFORT_LEVELS.find((known) => known === effort);
  return { live_launch: {
    ...(typeof model === "string" && liveModelPattern.test(model) ? { model } : {}),
    ...(level === undefined ? {} : { effort: level }),
    ...(effortUnnamed === true ? { effortUnnamed: true as const } : {}),
    ...(unconfirmed === true ? { unconfirmed: true as const } : {}),
    ...(switching === true ? { switching: true as const } : {}),
  } };
}

function parseStartedRole(value: unknown): Pick<RawAgentSnapshot, "started_role"> {
  return isAgentRole(value) ? { started_role: value } : {};
}

function parsePaid(record: Record<string, unknown>): Pick<RawAgentSnapshot, "paid_key" | "paid_record"> {
  const mark = (["unreadable", "unmatched"] as const).find((known) => known === record.paid_record);
  const unkeyed = mark === undefined ? {} : { paid_record: mark };
  const value = record.paid_key;
  if (value === undefined) return unkeyed;
  if (typeof value !== "string") throw new UplinkWireError("paid_key is not a string");
  return { ...unkeyed, paid_key: value };
}

function parsePermissionMode(record: Record<string, unknown>): Pick<RawAgentSnapshot, "permission_mode"> {
  const value = record.permission_mode;
  if (value === undefined) {
    return {};
  }
  if (value !== "bypass") {
    throw new UplinkWireError(`permission_mode ${JSON.stringify(value)} is not bypass`);
  }
  return { permission_mode: value };
}

const CLAUDE_SESSION_STATUS_READINGS: ReadonlySet<string> = new Set([...CLAUDE_SESSION_STATUSES, "unread"]);

function parseClaudeSessionStatus(record: Record<string, unknown>): Pick<RawAgentSnapshot, "claude_session_status"> {
  const value = record.claude_session_status;
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || !CLAUDE_SESSION_STATUS_READINGS.has(value)) {
    throw new UplinkWireError(`claude_session_status ${JSON.stringify(value)} is not a session status reading`);
  }
  return { claude_session_status: value as ClaudeSessionStatusReading };
}

const CAIRN_AGENT_ID_STATUSES: ReadonlySet<string> = new Set(["bound", "unproven", "none", "store-unreadable"]);

/** Both fields or neither, and the ID non-null exactly when the status is bound. */
function parseCairnAgentIdentity(
  record: Record<string, unknown>,
): Pick<RawAgentSnapshot, "cairn_agent_id" | "cairn_agent_id_status"> {
  const cairnAgentId = record.cairn_agent_id;
  const status = record.cairn_agent_id_status;
  if (cairnAgentId === undefined && status === undefined) {
    return {};
  }
  if (typeof status !== "string" || !CAIRN_AGENT_ID_STATUSES.has(status)) {
    throw new UplinkWireError(`cairn_agent_id_status ${String(status)} is not a known status`);
  }
  if (status === "bound"
    ? typeof cairnAgentId !== "string" || !CAIRN_AGENT_ID_PATTERN.test(cairnAgentId)
    : cairnAgentId !== null) {
    throw new UplinkWireError("cairn_agent_id must be a Cairn agent ID exactly when cairn_agent_id_status is bound");
  }
  return {
    cairn_agent_id: cairnAgentId as string | null,
    cairn_agent_id_status: status as RawCairnAgentIdStatus,
  };
}

function parseObservedLaunch(record: Record<string, unknown>): RawObservedLaunch {
  if (record.source !== "observed") {
    throw new UplinkWireError(`observed_launch source ${String(record.source)} is not "observed"`);
  }
  const effort = record.effort === undefined ? undefined : requiredString(record, "effort");
  if (effort !== undefined && !isAgentEffortLevel(effort)) {
    throw new UplinkWireError(`observed_launch effort ${effort} is not a known effort level`);
  }
  if (record.profilePinned !== undefined && record.profilePinned !== true) {
    throw new UplinkWireError("observed_launch profilePinned must be true when supplied");
  }
  if (record.homeFolder !== undefined && record.homeFolder !== true) {
    throw new UplinkWireError("observed_launch homeFolder must be true when supplied");
  }
  return {
    source: "observed",
    ...(record.model === undefined ? {} : { model: requiredString(record, "model") }),
    ...(effort === undefined ? {} : { effort }),
    ...(record.otherFlags === undefined ? {} : { otherFlags: parseOtherFlags(record.otherFlags) }),
    ...(record.profilePinned === true ? { profilePinned: true } : {}),
    ...(record.homeFolder === true ? { homeFolder: true } : {}),
  };
}

const DROPPED_FLAG = new RegExp(DROPPED_FLAG_PATTERN, "u");

function parseOtherFlags(value: unknown): readonly string[] {
  if (
    !Array.isArray(value)
    || value.length > DROPPED_FLAGS_MAX
    || !value.every((entry) => typeof entry === "string" && entry.length <= DROPPED_FLAG_MAX_LENGTH && DROPPED_FLAG.test(entry))
  ) {
    throw new UplinkWireError(
      `observed_launch otherFlags must be at most ${String(DROPPED_FLAGS_MAX)} flag names, never a flag's value`,
    );
  }
  return value as readonly string[];
}

function parseAgentRole(value: unknown): AgentRole {
  if (!isAgentRole(value)) {
    throw new UplinkWireError(`agent role ${String(value)} is not a known role`);
  }
  return value;
}

function parseAgentSession(record: Record<string, unknown>): NonNullable<RawAgentSnapshot["agent_session"]> {
  return {
    source: requiredString(record, "source"),
    agent: requiredString(record, "agent"),
    kind: requiredString(record, "kind"),
    value: requiredString(record, "value"),
  };
}

function parseStatusChanged(record: Record<string, unknown>): RawPaneAgentStatusChanged {
  return {
    pane_id: requiredString(record, "pane_id"),
    workspace_id: requiredString(record, "workspace_id"),
    agent_status: parseAgentStatus(record.agent_status),
    ...(record.agent === undefined ? {} : { agent: requiredString(record, "agent") }),
    ...(record.title === undefined ? {} : { title: requiredString(record, "title") }),
  };
}

function parseAgentDetected(record: Record<string, unknown>): RawPaneAgentDetected {
  return {
    pane_id: requiredString(record, "pane_id"),
    workspace_id: requiredString(record, "workspace_id"),
    ...(record.agent === undefined ? {} : { agent: requiredString(record, "agent") }),
    ...(record.released === undefined ? {} : { released: requiredBoolean(record, "released") }),
    ...(record.final_status === undefined
      ? {}
      : { final_status: parseAgentStatus(record.final_status) }),
  };
}

function parseLifecycle(record: Record<string, unknown>): RawPaneLifecycleEvent {
  return {
    pane_id: requiredString(record, "pane_id"),
    workspace_id: requiredString(record, "workspace_id"),
  };
}

function parseAgentStatus(value: unknown): DaemonAgentStatus {
  if (typeof value !== "string" || !AGENT_STATUSES.has(value)) {
    throw new UplinkWireError(`agent_status ${String(value)} is not a known status`);
  }
  return value as DaemonAgentStatus;
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UplinkWireError(`${context} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new UplinkWireError(`feed event field ${key} must be a non-empty string`);
  }
  return value;
}

function nullableString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new UplinkWireError(`feed event field ${key} must be a string or null`);
  }
  return value;
}

/** The daemon's counters only ever go up from zero, so anything else is a payload to refuse. */
function requiredCounter(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new UplinkWireError(`feed event field ${key} must be a non-negative integer`);
  }
  return value;
}

function requiredDimension(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new UplinkWireError(`feed event field ${key} must be a positive integer`);
  }
  return value;
}

function optionalFlags<TKey extends string>(record: Record<string, unknown>, ...keys: readonly TKey[]): Partial<Record<TKey, boolean>> {
  return Object.fromEntries(keys.flatMap((key) => record[key] === undefined ? [] : [[key, requiredBoolean(record, key)]])) as Partial<Record<TKey, boolean>>;
}

function requiredBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new UplinkWireError(`feed event field ${key} must be a boolean`);
  }
  return value;
}
