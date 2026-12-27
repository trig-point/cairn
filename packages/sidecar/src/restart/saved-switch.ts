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

export interface SavedSwitchPort extends Pick<RestartPort, "readScreen"> {
  /** Changes whenever the machine's connection does; undefined while there is none. */
  connection(nodeId: string): object | undefined;
  switchStep(nodeId: string, caller: RestartCaller, payload: AgentSwitchActionPayload): Promise<SwitchStep>;
  /** Both writes name what they expect to find, so the machine itself refuses anything else. */
  promptWrapUp(nodeId: string, caller: RestartCaller, at: SwitchTarget, text: string): Promise<SwitchPromptStep>;
  escapeQuestion(nodeId: string, caller: RestartCaller, at: SwitchTarget): Promise<RestartStep>;
}

export type SwitchTarget = Readonly<{ paneId: string; terminalId: string; sessionId: string }>;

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

type SavedSwitchStop =
  | "gone" | "connection-lost" | "operator-required" | "not-saved" | "unsent-text" | "screen-unread"
  | "write-failed" | "wrap-up-timeout" | "paid-key" | "end-refused" | "end-unconfirmed" | "switch-closed";

export type SavedSwitchOutcome =
  | Readonly<{ kind: "end-requested"; switch: AgentSwitch }>
  | Readonly<{ kind: "stopped"; reason: SavedSwitchStop; detail?: string }>;

function wrapUpPrompt(switchId: string): string {
  return `Cairn is about to restart you with different permissions (switch ${switchId}). `
    + "Wait for a command that is running now, then wrap up your current step and stop. Background commands will be stopped.";
}

type Stopped = Extract<SavedSwitchOutcome, { kind: "stopped" }>;
type Target = SwitchTarget & Readonly<{ paidKey: string | undefined }>;
type ListedRow = AuthoritativeList["turns"][number];

/** Refusals that say something else stands there now, which is no failure of the switch. */
const CHANGED_REFUSALS: ReadonlySet<string> = new Set(["not-found", "prompt-menu-open", "prompt-draft-present", "prompt-composer-unconfirmed"]);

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

type Progress = {
  /** Saved on the machine, or possibly saved: a run that ends nothing then cancels. */
  saved: boolean;
  /** A list has named the switch, so one that does not says it is closed. */
  named: boolean;
  /** The message is on its way, so a turn seen from here on is the agent taking it. */
  written: boolean;
  sent: boolean;
  /** A working Claude takes the message before it rests; a resting one has to show that it did. */
  taken: boolean;
  restingLists: number;
  /** A record said the agent was not resting since this was last lowered. */
  stirred: boolean;
  /** The question on screen has had its Escape. */
  asked: boolean;
  /** The code of a refused end, which the next list judges. */
  endRefused?: string;
};

/** Saved twice before anything is typed: the second answer proves the machine kept the first. */
async function save(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target, link: object,
  progress: Progress): Promise<Stopped | undefined> {
  const { switchId, nodeId, permissionMode, expectedRoute, caller } = request;
  const payload: AgentSwitchActionPayload = {
    step: "save", switchId, paneId: target.paneId, terminalId: target.terminalId, sessionId: target.sessionId, permissionMode,
    ...(expectedRoute === undefined ? {} : { expectedRoute }),
    ...(target.paidKey === undefined ? {} : { paidKey: target.paidKey }),
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const saved = await deps.port.switchStep(nodeId, caller, payload);
    const waiting = saved.kind === "done" && saved.switch.id === switchId && saved.switch.state === "waiting";
    if (waiting || saved.kind === "unknown") progress.saved = true;
    else if (saved.kind === "done") progress.saved = false;
    if (deps.port.connection(nodeId) !== link) return stopped("connection-lost");
    if (!waiting) {
      return stopped("not-saved", saved.kind === "done" ? saved.switch.state : saved.kind === "refused" ? saved.code : undefined);
    }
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
  // A record is only part of a reading, so it may take something back and never makes the agent ready.
  const changes = deps.feed.observeRawRecords(nodeId, ({ record }) => {
    if (record.terminal_id !== agentId) return;
    if (progress.written && record.agent_status === "working") progress.taken = true;
    if (!restingStatus(record.agent_status)) {
      progress.restingLists = 0;
      progress.stirred = true;
    }
    if (record.agent_status !== "blocked") progress.asked = false;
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

type Run = Readonly<{
  deps: SavedSwitchDependencies; request: SavedSwitchRequest; target: Target; link: object; progress: Progress;
  events: ReturnType<typeof listen>;
}>;

async function paidKeyStop(deps: SavedSwitchDependencies, nodeId: string, snapshot: RawAgentSnapshot,
  paidKey: string | undefined): Promise<Stopped | undefined> {
  if (snapshot.paid_record !== undefined) return stopped("paid-key", PAID_RECORD_REFUSALS[snapshot.paid_record]);
  if (snapshot.paid_key !== paidKey) return stopped("paid-key", "Paid key changed.");
  const refusal = paidKey === undefined ? undefined : await deps.paidKeyRefusalFor(nodeId, paidKey);
  return refusal === undefined ? undefined : stopped("paid-key", refusal);
}

/** Why the run may not go on, asked again after every wait. */
function interrupted({ deps, request, link }: Run): Stopped | undefined {
  if (deps.port.connection(request.nodeId) !== link) return stopped("connection-lost");
  return request.caller.operatorCurrent?.() === false ? stopped("operator-required") : undefined;
}

/** Every write into the pane: the record is read again right before it, and nothing earlier counts after it. */
async function write<Step extends RestartStep | SwitchPromptStep>(run: Run, fits: (status: string) => boolean,
  send: () => Promise<Step>): Promise<Extract<Step, { kind: "done" }> | Stopped | "changed"> {
  const { deps, request, target, events } = run;
  return await deps.inAgentOrder(request.nodeId, target.sessionId, request.occurrenceId, async () => {
    const before = interrupted(run);
    if (before !== undefined) return before;
    const latest = sameAgent(deps, request, target.sessionId);
    if (latest === undefined) return stopped("gone");
    if (!fits(latest.agent_status)) return "changed";
    const step = await send();
    events.forget();
    if (step.kind === "done") return step as Extract<Step, { kind: "done" }>;
    if (step.kind === "refused" && CHANGED_REFUSALS.has(step.code)) return "changed";
    return stopped("write-failed", step.kind === "refused" ? step.code : undefined);
  });
}

async function emptyBox({ deps, request, target }: Run): Promise<boolean | Stopped> {
  const screen = await deps.port.readScreen(request.nodeId, target.paneId);
  return screen.kind === "read" ? recognizeEmptyPrompt(screen.text, "claude") : stopped("screen-unread", screen.reason);
}

async function sendWrapUp(run: Run, working: boolean): Promise<Stopped | undefined> {
  const { deps, request, target, progress } = run;
  const empty = await emptyBox(run);
  if (typeof empty !== "boolean") return empty;
  if (!empty) return stopped("unsent-text");
  const sent = await write(run, (status) => status === "working" || restingStatus(status), async () => {
    progress.written = true;
    return await deps.port.promptWrapUp(request.nodeId, request.caller, target, wrapUpPrompt(request.switchId));
  });
  if (sent === "changed") progress.written = progress.taken = false;
  else if (sent.kind === "stopped") return sent;
  else {
    progress.sent = true;
    progress.taken ||= working || sent.submission === "confirmed";
  }
  return undefined;
}

/** One Escape per question, which declines it. */
async function declineQuestion(run: Run): Promise<Stopped | undefined> {
  const { deps, request, target, progress } = run;
  const escaped = await write(run, (status) => status === "blocked", async () => {
    progress.asked = true;
    return await deps.port.escapeQuestion(request.nodeId, request.caller, target);
  });
  if (escaped === "changed") progress.asked = false;
  else if (escaped.kind === "stopped") return escaped;
  return undefined;
}

/** Asked again while the old agent still runs: a key removed meanwhile would leave nothing to start it again with. */
async function requestEnd(run: Run): Promise<SavedSwitchOutcome | undefined> {
  const { deps, request, target, progress, events } = run;
  const { nodeId, caller, switchId } = request;
  const before = sameAgent(deps, request, target.sessionId);
  if (before === undefined) return stopped("gone");
  const unpaid = await paidKeyStop(deps, nodeId, before, target.paidKey);
  if (unpaid !== undefined) return unpaid;
  const halted = interrupted(run);
  if (halted !== undefined) return halted;
  const latest = sameAgent(deps, request, target.sessionId);
  if (latest === undefined) return stopped("gone");
  if (!restingStatus(latest.agent_status)) return undefined;
  const ended = await deps.port.switchStep(nodeId, caller, { step: "end", switchId });
  if (ended.kind === "unknown") return stopped("end-unconfirmed");
  if (ended.kind === "done") {
    return ended.switch.state === "waiting" ? { kind: "end-requested", switch: ended.switch } : stopped("switch-closed");
  }
  // The agent may still leave after a refusal, so only a list from after it says whether to cancel.
  events.forget();
  progress.endRefused = ended.code;
  return undefined;
}

/** A resting list counts only over an empty box, and only if no turn came while the box was read. */
async function countResting(run: Run): Promise<Stopped | "ready" | undefined> {
  const { progress } = run;
  progress.stirred = false;
  const empty = await emptyBox(run);
  if (typeof empty !== "boolean") return empty;
  progress.restingLists = empty && !progress.stirred ? progress.restingLists + 1 : 0;
  return progress.taken && progress.restingLists >= 2 ? "ready" : undefined;
}

/** What a complete list decides: end the agent, stop, write, or wait for the next one. */
async function decide(run: Run, row: ListedRow): Promise<Stopped | "ready" | undefined> {
  const { progress } = run;
  if (row.status === "blocked") return progress.asked ? undefined : await declineQuestion(run);
  const resting = restingStatus(row.status);
  if (!resting) progress.restingLists = 0;
  if (progress.sent) return resting ? await countResting(run) : undefined;
  // No status named is no proof that nothing runs in the background.
  if (resting && row.sessionStatus !== undefined && row.sessionStatus !== "shell") return "ready";
  return resting || row.status === "working" ? await sendWrapUp(run, !resting) : undefined;
}

async function onList(run: Run, list: AuthoritativeList): Promise<SavedSwitchOutcome | undefined> {
  const { request, target, progress } = run;
  const row = list.turns.find((turn) => turn.terminalId === request.agentId && turn.lane.occurrenceId === request.occurrenceId
    && turn.lane.sessionId === target.sessionId);
  if (row === undefined) return stopped("gone");
  if (list.openSwitches?.has(request.switchId) !== true) return progress.named ? stopped("switch-closed") : undefined;
  progress.named = true;
  if (progress.endRefused !== undefined) return stopped("end-refused", progress.endRefused);
  const decided = await decide(run, row);
  return decided === "ready" ? await requestEnd(run) : decided;
}

async function carryOut(run: Run): Promise<SavedSwitchOutcome> {
  const { deps, request, target, progress, events } = run;
  for (;;) {
    const event = await events.next();
    const halted = interrupted(run);
    if (halted !== undefined) return halted;
    if (event === "expired") {
      return progress.endRefused === undefined ? stopped("wrap-up-timeout") : stopped("end-unconfirmed", progress.endRefused);
    }
    if (event === "change") {
      if (sameAgent(deps, request, target.sessionId) === undefined) return stopped("gone");
      continue;
    }
    const outcome = await onList(run, event.list);
    if (outcome !== undefined) return outcome;
  }
}

/** Where the run stops without cancelling: the saved switch decides, or the cancel could not be sent. */
const LEFT_SAVED: ReadonlySet<SavedSwitchStop> = new Set(["gone", "connection-lost", "operator-required", "end-unconfirmed", "switch-closed"]);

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
  const target: Target = { sessionId, paneId: record.paneId, terminalId: request.agentId, paidKey: snapshot.paid_key };
  const unpaid = await paidKeyStop(deps, request.nodeId, snapshot, target.paidKey);
  if (unpaid !== undefined) return unpaid;
  const progress: Progress = { saved: false, named: false, written: false, sent: false, taken: false, restingLists: 0, stirred: false, asked: false };
  let outcome: SavedSwitchOutcome | undefined = await save(deps, request, target, link, progress);
  if (outcome === undefined) {
    const events = listen(deps, request, progress);
    try {
      outcome = await carryOut({ deps, request, target, link, progress, events });
    } finally {
      events.close();
    }
  }
  if (progress.saved && outcome.kind === "stopped" && !LEFT_SAVED.has(outcome.reason)) await cancel(deps, request, link);
  return outcome;
}
