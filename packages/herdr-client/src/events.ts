import {
  isAgentRole,
  type DaemonAgentStatus,
  type DaemonAgentSession,
  type RawAgentSnapshot,
  type RawFeedEvent,
  type RawPaneAgentDetected,
  type RawPaneAgentStatusChanged,
  type RawPaneLifecycleEvent,
} from "@cairn/contract/fleet";

const MAX_TERMINAL_DIMENSION = 0xffff;
type ParserDiagnostic = (message: string) => void;

export function parseHerdrAgentListResponse(input: unknown): readonly RawAgentSnapshot[] {
  const responseRecord = asRecord(input, "agent.list response");
  const resultRecord = asRecord(responseRecord.result, "agent.list result");
  if (resultRecord.type !== "agent_list") {
    throw new Error("Expected an agent_list result from herdr");
  }
  if (!Array.isArray(resultRecord.agents)) {
    throw new Error("Expected agent_list result to contain an agents array");
  }
  return resultRecord.agents.map((agentValue, agentIndex) =>
    parseAgentSnapshot(agentValue, agentIndex),
  );
}

export function parseHerdrAgentAndPaneListResponses(
  agentListInput: unknown,
  paneListInput: unknown,
  onDiagnostic: ParserDiagnostic = () => undefined,
): readonly RawAgentSnapshot[] {
  const agents = parseHerdrAgentListResponse(agentListInput);
  const paneGeometryById = parsePaneGeometryById(paneListInput, onDiagnostic);
  return agents.map((agent) => {
    const paneGeometry = paneGeometryById.get(agent.pane_id);
    return paneGeometry === undefined ? agent : { ...agent, ...paneGeometry };
  });
}

export type ListedPane = Readonly<{ paneId: string; terminalId: string; workspaceId?: string; restoreError?: string;
  cwd?: string; agent?: string; session?: DaemonAgentSession }>;

/** Every pane of a pane.list response, or undefined if one lacks an ID: a partial list closes nothing. */
export function parseHerdrListedPanes(input: unknown): readonly ListedPane[] | undefined {
  const panes = asRecord(asRecord(input, "pane.list response").result, "pane.list result").panes;
  if (!Array.isArray(panes)) return undefined;
  const listed = panes.flatMap((value) => {
    const pane = asOptionalRecord(value);
    const paneId = pane?.pane_id;
    const terminalId = pane?.terminal_id;
    if (typeof paneId !== "string" || typeof terminalId !== "string") return [];
    const workspaceId = readableText(pane?.workspace_id);
    const restoreError = readableText(pane?.restore_error);
    const cwd = readableText(pane?.cwd);
    const agent = readableText(pane?.agent);
    const session = readableSession(pane?.agent_session);
    return [{ paneId, terminalId, ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(restoreError === undefined ? {} : { restoreError }), ...(cwd === undefined ? {} : { cwd }), ...(agent === undefined ? {} : { agent }),
      ...(session === undefined ? {} : { session }) }];
  });
  return listed.length === panes.length ? listed : undefined;
}

function readableText(input: unknown): string | undefined {
  return typeof input === "string" && input.length > 0 ? input : undefined;
}

/** A pane fact that does not read is left out: throwing here would drop the machine's whole feed. */
function readableSession(input: unknown): DaemonAgentSession | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const { source, agent, kind, value } = input as Record<string, unknown>;
  if ([source, agent, kind].some((field) => readableText(field) === undefined) || typeof value !== "string") return undefined;
  return parseAgentSession(input) ?? undefined;
}

export function parseHerdrFeedEvent(input: unknown): RawFeedEvent | undefined {
  const responseRecord = asRecord(input, "herdr feed message");
  const resultRecord = asOptionalRecord(responseRecord.result);
  if (resultRecord !== undefined) {
    if (resultRecord.type === "subscription_started") {
      return { event: "subscription.started" };
    }
    if (resultRecord.type === "agent_list") {
      return {
        event: "agent.list",
        agents: parseHerdrAgentListResponse(input),
      };
    }
  }

  const eventName = responseRecord.event;
  const eventData = responseRecord.data;
  if (eventName === "pane_agent_status_changed" || eventName === "pane.agent_status_changed") {
    return {
      event: "pane.agent_status_changed",
      data: parseStatusChanged(eventData),
    };
  }
  if (eventName === "pane_agent_detected" || eventName === "pane.agent_detected") {
    return {
      event: "pane.agent_detected",
      data: parseAgentDetected(eventData),
    };
  }
  if (eventName === "pane_closed" || eventName === "pane.closed") {
    return {
      event: "pane.closed",
      data: parsePaneLifecycle(eventData),
    };
  }
  if (eventName === "pane_exited" || eventName === "pane.exited") {
    return {
      event: "pane.exited",
      data: parsePaneLifecycle(eventData),
    };
  }
  return undefined;
}

function parseAgentSnapshot(input: unknown, agentIndex: number): RawAgentSnapshot {
  const record = asRecord(input, `agent.list agent ${agentIndex}`);
  const optionalFields: {
    name?: string | null;
    interactive_ready?: boolean;
    background_work?: boolean;
    state_change_seq?: number;
    completion_seq?: number;
    cwd?: string | null;
    foreground_cwd?: string | null;
    parent_agent_id?: string | null;
    parent_label?: string | null;
  } = {};
  const name = optionalNullableString(record.name, "name");
  if (name !== undefined) {
    optionalFields.name = name;
  }
  const interactiveReady = optionalBoolean(record.interactive_ready, "interactive_ready");
  if (interactiveReady !== undefined) {
    optionalFields.interactive_ready = interactiveReady;
  }
  const backgroundWork = optionalBoolean(record.background_work, "background_work");
  if (backgroundWork !== undefined) {
    optionalFields.background_work = backgroundWork;
  }
  const stateChangeSeq = optionalNonNegativeInteger(record.state_change_seq, "state_change_seq");
  if (stateChangeSeq !== undefined) {
    optionalFields.state_change_seq = stateChangeSeq;
  }
  const completionSeq = optionalNonNegativeInteger(record.completion_seq, "completion_seq");
  if (completionSeq !== undefined) {
    optionalFields.completion_seq = completionSeq;
  }
  const cwd = optionalNullableString(record.cwd, "cwd");
  if (cwd !== undefined) {
    optionalFields.cwd = cwd;
  }
  const foregroundCwd = optionalNullableString(record.foreground_cwd, "foreground_cwd");
  if (foregroundCwd !== undefined) {
    optionalFields.foreground_cwd = foregroundCwd;
  }
  const parentAgentId = optionalNullableString(record.parent_agent_id, "parent_agent_id");
  if (parentAgentId !== undefined) {
    optionalFields.parent_agent_id = parentAgentId;
  }
  const parentLabel = optionalNullableString(record.parent_label, "parent_label");
  if (parentLabel !== undefined) {
    optionalFields.parent_label = parentLabel;
  }
  const agent = optionalString(record.agent, "agent");
  return {
    terminal_id: requiredString(record.terminal_id, "terminal_id"),
    agent_status: parseAgentStatus(record.agent_status),
    ...(agent === undefined ? {} : { agent }),
    ...(isAgentRole(record.role) ? { role: record.role } : {}),
    agent_session: parseAgentSession(record.agent_session),
    pane_id: requiredString(record.pane_id, "pane_id"),
    workspace_id: requiredString(record.workspace_id, "workspace_id"),
    ...optionalFields,
  };
}

function parsePaneGeometryById(
  input: unknown,
  onDiagnostic: ParserDiagnostic,
): ReadonlyMap<string, Readonly<{ native_rows?: number; native_columns?: number }>> {
  const responseRecord = asRecord(input, "pane.list response");
  const resultRecord = asRecord(responseRecord.result, "pane.list result");
  if (resultRecord.type !== "pane_list") {
    throw new Error("Expected a pane_list result from herdr");
  }
  if (!Array.isArray(resultRecord.panes)) {
    throw new Error("Expected pane_list result to contain a panes array");
  }
  const paneGeometryById = new Map<
    string,
    Readonly<{ native_rows?: number; native_columns?: number }>
  >();
  for (const [paneIndex, paneValue] of resultRecord.panes.entries()) {
    const pane = asRecord(paneValue, `pane.list pane ${paneIndex}`);
    const paneId = requiredString(pane.pane_id, "pane_id");
    const scroll = asOptionalRecord(pane.scroll);
    if (scroll === undefined) {
      continue;
    }
    const nativeRows = optionalNativeDimension(
      scroll.viewport_rows,
      "scroll.viewport_rows",
      paneId,
      onDiagnostic,
    );
    const nativeColumns = optionalNativeDimension(
      scroll.viewport_columns,
      "scroll.viewport_columns",
      paneId,
      onDiagnostic,
    );
    if (nativeRows === undefined && nativeColumns === undefined) {
      continue;
    }
    paneGeometryById.set(paneId, {
      ...(nativeRows === undefined ? {} : { native_rows: nativeRows }),
      ...(nativeColumns === undefined ? {} : { native_columns: nativeColumns }),
    });
  }
  return paneGeometryById;
}

function parseAgentSession(input: unknown): DaemonAgentSession | null {
  if (input === undefined || input === null) {
    return null;
  }
  const record = asRecord(input, "agent_session");
  const source = requiredString(record.source, "agent_session.source");
  const agent = requiredString(record.agent, "agent_session.agent");
  const kind = requiredString(record.kind, "agent_session.kind");
  if (typeof record.value !== "string") {
    throw new Error("Expected agent_session.value to be a non-empty string");
  }
  if (record.value.trim().length === 0) {
    return null;
  }
  return {
    source,
    agent,
    kind,
    value: record.value,
  };
}

function parseStatusChanged(input: unknown): RawPaneAgentStatusChanged {
  const record = asRecord(input, "pane.agent_status_changed data");
  return {
    pane_id: requiredString(record.pane_id, "pane.agent_status_changed.pane_id"),
    workspace_id: requiredString(
      record.workspace_id,
      "pane.agent_status_changed.workspace_id",
    ),
    agent_status: parseAgentStatus(record.agent_status),
  };
}

function parseAgentDetected(input: unknown): RawPaneAgentDetected {
  const record = asRecord(input, "pane.agent_detected data");
  const optionalFields: {
    agent?: string;
    released?: boolean;
    final_status?: DaemonAgentStatus;
  } = {};
  const agent = optionalString(record.agent, "pane.agent_detected.agent");
  if (agent !== undefined) {
    optionalFields.agent = agent;
  }
  const released = optionalBoolean(record.released, "pane.agent_detected.released");
  if (released !== undefined) {
    optionalFields.released = released;
  }
  if (record.final_status !== undefined && record.final_status !== null) {
    optionalFields.final_status = parseAgentStatus(record.final_status);
  }
  return {
    pane_id: requiredString(record.pane_id, "pane.agent_detected.pane_id"),
    workspace_id: requiredString(record.workspace_id, "pane.agent_detected.workspace_id"),
    ...optionalFields,
  };
}

function parsePaneLifecycle(input: unknown): RawPaneLifecycleEvent {
  const record = asRecord(input, "pane lifecycle data");
  return {
    pane_id: requiredString(record.pane_id, "pane lifecycle.pane_id"),
    workspace_id: requiredString(record.workspace_id, "pane lifecycle.workspace_id"),
  };
}

function parseAgentStatus(input: unknown): DaemonAgentStatus {
  if (
    input === "idle"
    || input === "working"
    || input === "blocked"
    || input === "done"
    || input === "unknown"
  ) {
    return input;
  }
  throw new Error(`Unknown herdr agent status: ${String(input)}`);
}

function asRecord(input: unknown, context: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error(`Expected ${context} to be an object`);
  }
  return input as Record<string, unknown>;
}

function asOptionalRecord(input: unknown): Record<string, unknown> | undefined {
  if (input === undefined || input === null) {
    return undefined;
  }
  return asRecord(input, "herdr result");
}

function requiredString(input: unknown, fieldName: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error(`Expected ${fieldName} to be a non-empty string`);
  }
  return input;
}
function optionalString(input: unknown, fieldName: string): string | undefined {
  if (input === undefined || input === null) {
    return undefined;
  }
  return requiredString(input, fieldName);
}

function optionalNullableString(input: unknown, fieldName: string): string | null | undefined {
  if (input === null) {
    return null;
  }
  return optionalString(input, fieldName);
}

function optionalNonNegativeInteger(input: unknown, fieldName: string): number | undefined {
  if (input === undefined || input === null) {
    return undefined;
  }
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) {
    throw new Error(`Expected ${fieldName} to be a non-negative safe integer`);
  }
  return input;
}

function optionalNativeDimension(
  input: unknown,
  fieldName: string,
  paneId: string,
  onDiagnostic: ParserDiagnostic,
): number | undefined {
  if (input === undefined || input === null) {
    return undefined;
  }
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 1) {
    emitDiagnostic(
      onDiagnostic,
      `pane ${paneId} omitted ${fieldName}: expected a positive safe integer`,
    );
    return undefined;
  }
  if (input > MAX_TERMINAL_DIMENSION) {
    emitDiagnostic(
      onDiagnostic,
      `pane ${paneId} capped ${fieldName} at ${MAX_TERMINAL_DIMENSION}`,
    );
    return MAX_TERMINAL_DIMENSION;
  }
  return input;
}

function emitDiagnostic(onDiagnostic: ParserDiagnostic, message: string): void {
  try {
    onDiagnostic(message);
  } catch {
    return;
  }
}

function optionalBoolean(input: unknown, fieldName: string): boolean | undefined {
  if (input === undefined || input === null) {
    return undefined;
  }
  if (typeof input !== "boolean") {
    throw new Error(`Expected ${fieldName} to be a boolean`);
  }
  return input;
}
