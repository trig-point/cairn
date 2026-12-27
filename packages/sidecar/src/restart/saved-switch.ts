import type { AgentPermissionMode } from "@cairn/contract";
import type { AgentSwitch, AgentSwitchActionPayload, ManagedRoute, RawAgentSnapshot } from "@cairn/contract/fleet";

import type { AuthoritativeList, FeedConsumer } from "../feed/index.ts";
import { recognizeEmptyPrompt } from "../answer/index.ts";
import { PAID_RECORD_REFUSALS } from "./paid-record.ts";
import type { RestartCaller, RestartPort, RestartStep, RestartTimer } from "./index.ts";

export type SwitchStep =
  | Readonly<{ kind: "done"; switch: AgentSwitch }>
  | Readonly<{ kind: "refused"; code: string }>
  | Readonly<{ kind: "unknown" }>;

export type SwitchPromptStep =
  | Readonly<{ kind: "done"; submission: "confirmed" | "held" | "unconfirmed" }>
  | Exclude<RestartStep, Readonly<{ kind: "done" }>>;

export interface SavedSwitchPort extends Pick<RestartPort, "readScreen" | "sendKeys"> {
  /** Changes whenever the machine's connection does; undefined while there is none. */
  connection(nodeId: string): object | undefined;
  switchStep(nodeId: string, caller: RestartCaller, payload: AgentSwitchActionPayload): Promise<SwitchStep>;
  promptWrapUp(nodeId: string, caller: RestartCaller, paneId: string, text: string): Promise<SwitchPromptStep>;
}

export type SavedSwitchRequest = Readonly<{
  /** The browser request's own ID, so a saved switch can be traced to the click that made it. */
  switchId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  permissionMode: AgentPermissionMode;
  expectedRoute?: ManagedRoute;
  caller: RestartCaller;
}>;

export type SavedSwitchDependencies = Readonly<{
  feed: Pick<FeedConsumer, "lookupKillTarget" | "observeRawRecords" | "onAuthoritativeList">;
  port: SavedSwitchPort;
  paidKeyRefusalFor: (nodeId: string, name: string) => Promise<string | undefined>;
  inAgentOrder: <Result>(nodeId: string, sessionId: string, occurrenceId: string, operation: () => Promise<Result>) => Promise<Result>;
  schedule: RestartTimer;
  wrapUpWaitMs: number;
  onDiagnostic: (message: string, error?: unknown) => void;
}>;

export type SavedSwitchStop =
  | "gone" | "connection-lost" | "operator-required" | "not-saved" | "unsent-text" | "screen-unread"
  | "write-failed" | "wrap-up-timeout" | "paid-key" | "end-refused" | "end-unconfirmed";

export type SavedSwitchOutcome =
  | Readonly<{ kind: "end-requested"; switch: AgentSwitch }>
  | Readonly<{ kind: "stopped"; reason: SavedSwitchStop; detail?: string }>;

export function wrapUpPrompt(switchId: string): string {
  return `Cairn is about to restart you with different permissions (switch ${switchId}). `
    + "Wait for a command that is running now, then wrap up your current step and stop. Background commands will be stopped.";
}

type Stopped = Extract<SavedSwitchOutcome, { kind: "stopped" }>;
type Target = Readonly<{ sessionId: string; paneId: string; paidKey: string | undefined }>;

function stopped(reason: SavedSwitchStop, detail?: string): Stopped {
  return { kind: "stopped", reason, ...(detail === undefined ? {} : { detail }) };
}

function restingStatus(status: string): boolean {
  return status === "idle" || status === "done";
}

function snapshotOf(deps: SavedSwitchDependencies, { nodeId, agentId }: SavedSwitchRequest): RawAgentSnapshot | undefined {
  let found: RawAgentSnapshot | undefined;
  // Delivers the retained records synchronously, so the subscription ends before this returns.
  deps.feed.observeRawRecords(nodeId, ({ record }) => {
    if (record.terminal_id === agentId) found = record;
  })();
  return found;
}

/** The agent's record while it is still the same launch of the same conversation. */
function sameAgent(deps: SavedSwitchDependencies, request: SavedSwitchRequest, sessionId: string): RawAgentSnapshot | undefined {
  const record = deps.feed.lookupKillTarget(request.nodeId, request.agentId);
  return record?.sessionId === sessionId && record.occurrenceId === request.occurrenceId ? snapshotOf(deps, request) : undefined;
}

/** Saved twice before anything is typed: the second answer proves the machine kept the first. */
async function save(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target, link: object,
  onSaved: () => void): Promise<Stopped | undefined> {
  const { switchId, nodeId, agentId, permissionMode, expectedRoute, caller } = request;
  const payload: AgentSwitchActionPayload = {
    step: "save", switchId, paneId: target.paneId, terminalId: agentId, sessionId: target.sessionId, permissionMode,
    ...(expectedRoute === undefined ? {} : { expectedRoute }),
    ...(target.paidKey === undefined ? {} : { paidKey: target.paidKey }),
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const saved = await deps.port.switchStep(nodeId, caller, payload);
    if (saved.kind === "done") onSaved();
    if (deps.port.connection(nodeId) !== link) return stopped("connection-lost");
    if (saved.kind !== "done") return stopped("not-saved", saved.kind === "refused" ? saved.code : undefined);
    if (saved.switch.id !== switchId || saved.switch.state !== "waiting") return stopped("not-saved", saved.switch.state);
  }
  return undefined;
}

type Wake = Readonly<{ list: AuthoritativeList }> | "change" | "expired";

function listen(deps: SavedSwitchDependencies, { nodeId, agentId }: SavedSwitchRequest, progress: Progress) {
  const queue: Wake[] = [];
  let wake: (() => void) | undefined;
  const push = (event: Wake) => {
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  const lists = deps.feed.onAuthoritativeList((list) => {
    if (list.nodeId === nodeId && list.complete) push({ list });
  });
  // Read as each record arrives: a turn can start and end again before the loop next looks.
  const changes = deps.feed.observeRawRecords(nodeId, ({ record }) => {
    if (record.terminal_id !== agentId) return;
    if (progress.written && record.agent_status === "working") progress.taken = true;
    push("change");
  });
  const cancel = deps.schedule(() => push("expired"), deps.wrapUpWaitMs);
  return {
    next: async (): Promise<Wake> => {
      while (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
      return queue.shift()!;
    },
    /** What was said before a write says nothing about what followed it. */
    forget: () => {
      const expired = queue.includes("expired");
      queue.length = 0;
      if (expired) queue.push("expired");
    },
    close: () => {
      cancel();
      lists();
      changes();
    },
  };
}

type Progress = {
  /** The message is on its way, so a turn seen from here on is the agent taking it. */
  written: boolean;
  sent: boolean;
  /** A working Claude takes the message before it rests; a resting one has to show that it did. */
  taken: boolean;
  restingLists: number;
  escapedAt: number | undefined;
};

async function emptyBox(deps: SavedSwitchDependencies, nodeId: string, paneId: string): Promise<boolean | Stopped> {
  const screen = await deps.port.readScreen(nodeId, paneId);
  return screen.kind === "read" ? recognizeEmptyPrompt(screen.text, "claude") : stopped("screen-unread", screen.reason);
}

async function sendWrapUp(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target,
  progress: Progress): Promise<Stopped | undefined> {
  const { nodeId, caller, switchId, occurrenceId } = request;
  return await deps.inAgentOrder(nodeId, target.sessionId, occurrenceId, async () => {
    const empty = await emptyBox(deps, nodeId, target.paneId);
    if (typeof empty !== "boolean") return empty;
    if (!empty) return stopped("unsent-text");
    const latest = sameAgent(deps, request, target.sessionId);
    if (latest === undefined) return stopped("gone");
    const working = latest.agent_status === "working";
    progress.written = true;
    const sent = await deps.port.promptWrapUp(nodeId, caller, target.paneId, wrapUpPrompt(switchId));
    if (sent.kind !== "done") return stopped("write-failed", sent.kind === "refused" ? sent.code : undefined);
    progress.sent = true;
    progress.taken ||= working || sent.submission === "confirmed";
    return undefined;
  });
}

/** One Escape per question, which declines it. */
async function declineQuestion(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target,
  latest: RawAgentSnapshot, progress: Progress): Promise<Stopped | undefined> {
  const question = latest.state_change_seq ?? -1;
  if (latest.agent_status !== "blocked" || progress.escapedAt === question) return undefined;
  progress.escapedAt = question;
  const escaped = await deps.port.sendKeys(request.nodeId, request.caller, target.paneId, ["Escape"]);
  return escaped.kind === "done" ? undefined : stopped("write-failed", escaped.kind === "refused" ? escaped.code : undefined);
}

async function countList(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target,
  list: AuthoritativeList, progress: Progress): Promise<Stopped | undefined> {
  const row = list.turns.find((turn) => turn.terminalId === request.agentId && turn.lane.occurrenceId === request.occurrenceId
    && turn.lane.sessionId === target.sessionId);
  if (row === undefined || !restingStatus(row.status) || !progress.sent) {
    progress.restingLists = 0;
    return undefined;
  }
  const empty = await emptyBox(deps, request.nodeId, target.paneId);
  if (typeof empty !== "boolean") return empty;
  progress.restingLists = empty ? progress.restingLists + 1 : 0;
  return undefined;
}

async function paidKeyStop(deps: SavedSwitchDependencies, nodeId: string, snapshot: RawAgentSnapshot,
  paidKey: string | undefined): Promise<Stopped | undefined> {
  if (snapshot.paid_record !== undefined) return stopped("paid-key", PAID_RECORD_REFUSALS[snapshot.paid_record]);
  if (snapshot.paid_key !== paidKey) return stopped("paid-key", "Paid key changed.");
  const refusal = paidKey === undefined ? undefined : await deps.paidKeyRefusalFor(nodeId, paidKey);
  return refusal === undefined ? undefined : stopped("paid-key", refusal);
}

/** Why the run may not go on, asked again after every wait. */
function interrupted(deps: SavedSwitchDependencies, request: SavedSwitchRequest, link: object): Stopped | undefined {
  if (deps.port.connection(request.nodeId) !== link) return stopped("connection-lost");
  return request.caller.operatorCurrent?.() === false ? stopped("operator-required") : undefined;
}

/** One look at the agent: "ready" to be ended, a reason to stop, or neither yet. */
async function look(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target, event: Wake, progress: Progress,
  events: ReturnType<typeof listen>): Promise<Stopped | "ready" | undefined> {
  const latest = sameAgent(deps, request, target.sessionId);
  if (latest === undefined) return stopped("gone");
  const resting = restingStatus(latest.agent_status);
  if (!resting) progress.restingLists = 0;
  if (typeof event === "object") {
    const counted = await countList(deps, request, target, event.list, progress);
    if (counted !== undefined) return counted;
  }
  const background = latest.claude_session_status === "shell";
  if (!progress.sent && resting && !background) return "ready";
  if (progress.taken && progress.restingLists >= 2) return "ready";
  if (!progress.sent && (latest.agent_status === "working" || background)) {
    const failed = await sendWrapUp(deps, request, target, progress);
    if (failed !== undefined) return failed;
    events.forget();
  }
  return await declineQuestion(deps, request, target, latest, progress);
}

async function wrapUp(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target, link: object): Promise<Stopped | undefined> {
  const progress: Progress = { written: false, sent: false, taken: false, restingLists: 0, escapedAt: undefined };
  const events = listen(deps, request, progress);
  try {
    let event: Wake = "change";
    for (;;) {
      const before = interrupted(deps, request, link);
      if (before !== undefined) return before;
      if (event === "expired") return stopped("wrap-up-timeout");
      const seen = await look(deps, request, target, event, progress, events);
      if (seen !== undefined) return seen === "ready" ? undefined : seen;
      event = await events.next();
    }
  } finally {
    events.close();
  }
}

async function requestEnd(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target,
  link: object): Promise<SavedSwitchOutcome> {
  const { nodeId, caller, switchId } = request;
  const latest = sameAgent(deps, request, target.sessionId);
  if (latest === undefined) return stopped("gone");
  // Asked again while the old agent still runs: a key removed meanwhile would leave nothing to start it again with.
  const unpaid = await paidKeyStop(deps, nodeId, latest, target.paidKey);
  if (unpaid !== undefined) return unpaid;
  const before = interrupted(deps, request, link);
  if (before !== undefined) return before;
  const ended = await deps.port.switchStep(nodeId, caller, { step: "end", switchId });
  if (ended.kind === "done") return { kind: "end-requested", switch: ended.switch };
  return ended.kind === "refused" ? stopped("end-refused", ended.code) : stopped("end-unconfirmed");
}

/** Where the run stops without cancelling: the saved switch decides, or the cancel could not be sent. */
const LEFT_SAVED: ReadonlySet<SavedSwitchStop> = new Set(["gone", "connection-lost", "operator-required", "end-unconfirmed"]);

/** A switch that will not be carried out must not keep holding its pane, or refuse the next click. */
async function cancel(deps: SavedSwitchDependencies, { nodeId, caller, switchId }: SavedSwitchRequest, link: object): Promise<void> {
  if (deps.port.connection(nodeId) !== link) return;
  const cancelled = await deps.port.switchStep(nodeId, caller, { step: "cancel", switchId });
  if (cancelled.kind !== "done") {
    deps.onDiagnostic(`Could not cancel switch ${switchId}: ${cancelled.kind === "refused" ? cancelled.code : "no answer"}`);
  }
}

/**
 * The host's part of a saved permission switch, up to the end request. The agent's machine ends the
 * process and starts it again. Nothing is repeated after a lost answer: the saved switch decides.
 */
export async function runSavedSwitch(request: SavedSwitchRequest, deps: SavedSwitchDependencies): Promise<SavedSwitchOutcome> {
  const record = deps.feed.lookupKillTarget(request.nodeId, request.agentId);
  const snapshot = snapshotOf(deps, request);
  const sessionId = record?.sessionId;
  if (record === undefined || snapshot === undefined || sessionId === undefined || record.occurrenceId !== request.occurrenceId) {
    return stopped("gone");
  }
  const link = deps.port.connection(request.nodeId);
  if (link === undefined) return stopped("connection-lost");
  const target: Target = { sessionId, paneId: record.paneId, paidKey: snapshot.paid_key };
  const unpaid = await paidKeyStop(deps, request.nodeId, snapshot, target.paidKey);
  if (unpaid !== undefined) return unpaid;
  let saved = false;
  const outcome = await save(deps, request, target, link, () => { saved = true; })
    ?? await wrapUp(deps, request, target, link)
    ?? await requestEnd(deps, request, target, link);
  if (saved && outcome.kind === "stopped" && !LEFT_SAVED.has(outcome.reason)) await cancel(deps, request, link);
  return outcome;
}
