import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { parseAgyScreen } from "@cairn/connector";
import { isGrokAccount, type AgentPermissionMode, type AgentRole, type CodexSpeed } from "@cairn/contract";
import type { AgentSwitch, AgentSwitchActionPayload, ManagedRoute, ModelPair, RawAgentSnapshot } from "@cairn/contract/fleet";

import type { AuthoritativeList, FeedConsumer } from "../feed/index.ts";
import {
  geminiTaskStripShowing, recognizeEmptyPrompt, recognizeGeminiWorkingEmptyPrompt, recognizeMuseWorkingEmptyPrompt,
} from "../answer/index.ts";
import { PAID_RECORD_REFUSALS } from "./paid-record.ts";
import type { RestartableKind, RestartCaller, RestartScreenRead, RestartStep, RestartTimer } from "./port.ts";

export type SwitchStep =
  | Readonly<{ kind: "done"; switch: AgentSwitch }>
  /** `words` is the machine's own reason, where it gave one. */
  | Readonly<{ kind: "refused"; code: string; words?: string }>
  | Readonly<{ kind: "unknown" }>;

export type SwitchPromptStep =
  | Readonly<{ kind: "done"; submission: "confirmed" | "held" | "unconfirmed" }>
  | Exclude<RestartStep, Readonly<{ kind: "done" }>>;

export interface SavedSwitchPort {
  readScreen(nodeId: string, paneId: string): Promise<RestartScreenRead>;
  /** Changes whenever the machine's connection does; undefined while there is none. */
  connection(nodeId: string): object | undefined;
  switchStep(nodeId: string, caller: RestartCaller, payload: AgentSwitchActionPayload, link: object): Promise<SwitchStep>;
  /** Both writes name what they expect to find, so the machine itself refuses anything else. */
  promptWrapUp(nodeId: string, caller: RestartCaller, at: SwitchTarget, text: string, link: object, kind: RestartableKind): Promise<SwitchPromptStep>;
  escapeQuestion(nodeId: string, caller: RestartCaller, at: SwitchTarget, link: object): Promise<RestartStep>;
}

export type SwitchTarget = Readonly<{ paneId: string; terminalId: string; sessionId: string }>;

export type SavedSwitchRequest = Readonly<{
  kind: RestartableKind;
  /** The browser request's own ID, so a saved switch can be traced to the click that made it. */
  switchId: string;
  nodeId: string;
  agentId: string;
  occurrenceId: string;
  aim: Readonly<{ permissionMode: AgentPermissionMode }> | Readonly<{ model: ModelPair }> | Readonly<{ codexSpeed: CodexSpeed }>;
  expectedRoute?: ManagedRoute;
  /** The role set at the click; null is none, absent is not known. */
  agentRole?: AgentRole | null;
  forRole?: true;
  caller: RestartCaller;
}>;

export type SavedSwitchDependencies = Readonly<{
  feed: Pick<FeedConsumer, "lookupKillTarget" | "observeRawRecords" | "onAuthoritativeList">;
  port: SavedSwitchPort;
  paidKeyRefusalFor: (nodeId: string, name: string) => Promise<string | undefined>;
  /** Asked before the end: why the machine would refuse the new start, as while the gateways move. */
  startRefusal?: (nodeId: string, paid: boolean) => string | undefined;
  inAgentOrder: <Result>(nodeId: string, sessionId: string, occurrenceId: string, operation: () => Promise<Result>) => Promise<Result>;
  schedule: RestartTimer;
  wrapUpWaitMs: number;
  onDiagnostic: (message: string, error?: unknown) => void;
  /** False once a move holds the machine, or its Herdr or connection is another one. */
  canWrite?: () => boolean;
  /** Told right before a model switch asks for the end. */
  forgetModelAfterEnd?: () => void;
}>;

type SavedSwitchStop =
  | "gone" | "left" | "connection-lost" | "operator-required" | "not-saved" | "unsent-text" | "screen-unread"
  | "question" | "write-failed" | "wrap-up-timeout" | "paid-key" | "start-refused" | "end-refused" | "end-unconfirmed" | "switch-closed" | "held" | "failed";

export type SavedSwitchOutcome =
  | Readonly<{ kind: "end-requested"; switch: AgentSwitch }>
  | Readonly<{ kind: "stopped"; reason: SavedSwitchStop; detail?: string }>;

function wrapUpPrompt(switchId: string, forRole: boolean): string {
  return `${PRODUCT_NAME} is about to restart you with ${forRole ? "your new role" : "different permissions"} (switch ${switchId}). `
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
  /** The message was written, so a turn seen from here on is the agent taking it. */
  sent: boolean;
  /** A working Claude takes the message before it rests; a resting one has to show that it did. */
  taken: boolean;
  /** Resting lists in a row, counted as they arrive. */
  restingLists: number;
  /** The question on screen has had its Escape. */
  asked: boolean;
};

/** Saved twice before anything is typed: the second answer proves the machine kept the first. */
async function save(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target, link: object,
  progress: Progress): Promise<Stopped | undefined> {
  const { switchId, nodeId, aim, expectedRoute, agentRole, forRole, caller } = request;
  const payload: AgentSwitchActionPayload = {
    step: "save", switchId, paneId: target.paneId, terminalId: target.terminalId, sessionId: target.sessionId,
    ..."model" in aim ? { launch: { to: aim.model } } : aim,
    ...(expectedRoute === undefined ? {} : { expectedRoute }),
    ...(target.paidKey === undefined ? {} : { paidKey: target.paidKey }),
    ...(agentRole === undefined ? {} : { agentRole }),
    ...(forRole === undefined ? {} : { forRole }),
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // Possibly saved from the moment it is sent, so a throw cancels too.
    const before = progress.saved;
    progress.saved = true;
    const saved = await deps.port.switchStep(nodeId, caller, payload, link);
    if (saved.kind === "refused") progress.saved = before;
    const open = saved.kind === "done" && saved.switch.id === switchId && !["closed", "switched"].includes(saved.switch.state);
    if (saved.kind === "done") progress.saved = open;
    if (deps.port.connection(nodeId) !== link) return stopped("connection-lost");
    if (!open) {
      // Only the machine's own sentence is shown, never a code or a state.
      return stopped("not-saved", saved.kind === "refused" ? saved.words : undefined);
    }
    // The agent has gone already, and its machine carries the switch on.
    if (saved.switch.state !== "waiting") return stopped("left");
  }
  return undefined;
}

type Wake = Readonly<{ list: AuthoritativeList }> | "change" | "expired";

function rowOf({ agentId, occurrenceId }: SavedSwitchRequest, target: Target, list: AuthoritativeList): ListedRow | undefined {
  return list.turns.find((turn) => turn.terminalId === agentId && turn.lane.occurrenceId === occurrenceId
    && turn.lane.sessionId === target.sessionId);
}

function listen(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target, progress: Progress) {
  const { nodeId, agentId } = request;
  const queue: Wake[] = [];
  let wake: (() => void) | undefined;
  const push = (event: Wake) => {
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  // Lists still waiting were said before whatever ends the run of resting lists, so they go with it.
  const startOver = () => {
    progress.restingLists = 0;
    for (let index = queue.length - 1; index >= 0; index -= 1) if (typeof queue[index] === "object") queue.splice(index, 1);
  };
  // Without a message only "idle" counts: any other reading may hide a background command.
  const fits = (list: AuthoritativeList) => {
    const row = rowOf(request, target, list);
    return row !== undefined && list.openSwitches?.has(request.switchId) === true && restingStatus(row.status)
      && (progress.sent || request.kind !== "claude" || row.sessionStatus === "idle");
  };
  const lists = deps.feed.onAuthoritativeList((list) => {
    if (list.nodeId !== nodeId || !list.complete) return;
    if (fits(list)) progress.restingLists += 1;
    else startOver();
    push({ list });
  });
  // A record is only part of a reading, so it may take something back and never makes the agent ready.
  const changes = deps.feed.observeRawRecords(nodeId, ({ record }) => {
    if (record.terminal_id !== agentId) return;
    if (progress.sent && record.agent_status === "working") progress.taken = true;
    if (!restingStatus(record.agent_status)) startOver();
    if (record.agent_status !== "blocked") progress.asked = false;
    push("change");
  });
  const cancel = deps.schedule(() => push("expired"), deps.wrapUpWaitMs);
  return {
    next: async (): Promise<Wake> => {
      while (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
      return queue.shift()!;
    },
    startOver,
    /** Two resting lists in a row, and nothing newer waiting to be read. */
    settled: () => progress.restingLists >= 2 && !queue.some((event) => typeof event === "object"),
    /** What was said before a write says nothing about what followed it. */
    forget: () => {
      progress.restingLists = 0;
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
  if (snapshot.paid_record !== undefined) {
    const detail = isGrokAccount(paidKey)
      ? (snapshot.paid_record === "unreadable" ? "Grok account record unreadable." : "This conversation is recorded on the Grok account.")
      : PAID_RECORD_REFUSALS[snapshot.paid_record];
    return stopped("paid-key", detail);
  }
  if (snapshot.paid_key !== paidKey) {
    return stopped("paid-key", isGrokAccount(paidKey) || isGrokAccount(snapshot.paid_key) ? "Grok account changed." : "Paid key changed.");
  }
  const refusal = paidKey === undefined ? undefined : await deps.paidKeyRefusalFor(nodeId, paidKey);
  return refusal === undefined ? undefined : stopped("paid-key", refusal);
}

/** Why the run may not go on, asked again after every wait. */
function interrupted({ deps, request, link }: Pick<Run, "deps" | "request" | "link">): Stopped | undefined {
  if (deps.port.connection(request.nodeId) !== link) return stopped("connection-lost");
  if (request.caller.operatorCurrent?.() === false) return stopped("operator-required");
  return deps.canWrite?.() === false ? stopped("held") : undefined;
}

/** A model switch writes its end without listening for lists. */
type Writer = Pick<Run, "deps" | "request" | "target" | "link"> & Partial<Pick<Run, "events">>;

/** Every write into the pane: the record is read again right before it, and nothing earlier counts after it. */
async function write<Step extends RestartStep | SwitchPromptStep | Readonly<{ kind: "done"; ended: SavedSwitchOutcome }>>(run: Writer, fits: (status: string) => boolean,
  send: (status: string) => Promise<Step>): Promise<Extract<Step, { kind: "done" }> | Stopped | "changed"> {
  const { deps, request, target, events } = run;
  return await deps.inAgentOrder(request.nodeId, target.sessionId, request.occurrenceId, async () => {
    const before = interrupted(run);
    if (before !== undefined) return before;
    const latest = sameAgent(deps, request, target.sessionId);
    if (latest === undefined) return stopped("gone");
    if (!fits(latest.agent_status)) return "changed";
    const step = await send(latest.agent_status);
    events?.forget();
    if (step.kind === "done") return step as Extract<Step, { kind: "done" }>;
    if (step.kind === "refused" && CHANGED_REFUSALS.has(step.code)) return "changed";
    return stopped("write-failed", step.kind === "refused" ? step.code : undefined);
  });
}

async function emptyBox({ deps, request, target, progress }: Run): Promise<boolean | Stopped> {
  const screen = await deps.port.readScreen(request.nodeId, target.paneId);
  if (screen.kind !== "read") return stopped("screen-unread", screen.reason);
  // A working agy shows its empty box over another footer.
  const gemini = request.kind === "gemini" ? parseAgyScreen(screen.text) : undefined;
  if (progress.sent && gemini !== undefined && geminiTaskStripShowing(gemini)) return false;
  return recognizeEmptyPrompt(screen.text, request.kind, gemini)
    || (!progress.sent && ((gemini !== undefined && recognizeGeminiWorkingEmptyPrompt(gemini))
      || (request.kind === "muse" && recognizeMuseWorkingEmptyPrompt(screen.text))));
}

async function sendWrapUp(run: Run): Promise<Stopped | undefined> {
  const { deps, request, target, progress } = run;
  const empty = await emptyBox(run);
  if (typeof empty !== "boolean") return empty;
  if (!empty) return stopped("unsent-text");
  let working = false;
  const sent = await write(run, (status) => status === "working" || restingStatus(status), async (status) => {
    working = status === "working";
    return await deps.port.promptWrapUp(request.nodeId, request.caller, target, wrapUpPrompt(request.switchId, request.forRole === true), run.link, request.kind);
  });
  if (sent === "changed") return undefined;
  if (sent.kind === "stopped") return sent;
  progress.sent = true;
  progress.taken ||= working || sent.submission === "confirmed";
  return undefined;
}

/** One Escape per question, which declines it. */
async function declineQuestion(run: Run): Promise<Stopped | undefined> {
  const { deps, request, target, progress } = run;
  const escaped = await write(run, (status) => status === "blocked", async () => {
    progress.asked = true;
    return await deps.port.escapeQuestion(request.nodeId, request.caller, target, run.link);
  });
  if (escaped === "changed") progress.asked = false;
  else if (escaped.kind === "stopped") return escaped;
  else deps.onDiagnostic(`Sent Escape to decline a question for switch ${request.switchId}`);
  return undefined;
}

/** Asked again while the old agent still runs: a key removed meanwhile would leave nothing to start it again with. */
async function endRefusal(run: Pick<Run, "deps" | "request" | "target" | "link">): Promise<Stopped | undefined> {
  const { deps, request, target } = run;
  const { nodeId } = request;
  const before = sameAgent(deps, request, target.sessionId);
  if (before === undefined) return stopped("gone");
  const unpaid = await paidKeyStop(deps, nodeId, before, target.paidKey);
  if (unpaid !== undefined) return unpaid;
  const halted = interrupted(run);
  if (halted !== undefined) return halted;
  const refused = deps.startRefusal?.(nodeId, before.paid_key !== undefined);
  return refused === undefined ? undefined : stopped("start-refused", refused);
}

async function sendEnd({ deps, request, link }: Pick<Run, "deps" | "request" | "link">): Promise<SavedSwitchOutcome> {
  const { nodeId, caller, switchId } = request;
  const ended = await deps.port.switchStep(nodeId, caller, { step: "end", switchId }, link);
  if (ended.kind === "unknown") return stopped("end-unconfirmed");
  // The machine refuses only an end that touched nothing; anything else it answers as unknown.
  if (ended.kind === "refused") return stopped("end-refused", ended.words);
  if (ended.switch.state === "waiting") return { kind: "end-requested", switch: ended.switch };
  // "starting" and "stopped" say that the agent left first; the machine carries the switch on.
  return stopped(ended.switch.state === "closed" ? "switch-closed" : "left");
}

async function requestEnd(run: Run): Promise<SavedSwitchOutcome | undefined> {
  const { deps, request, target, events } = run;
  const refused = await endRefusal(run);
  if (refused !== undefined) return refused;
  const latest = sameAgent(deps, request, target.sessionId);
  if (latest === undefined) return stopped("gone");
  // Asked last, with nothing to wait for before the end goes out.
  if (!restingStatus(latest.agent_status) || !events.settled()) return undefined;
  // Without a message, a command begun since the last list still has to be asked about.
  if (!run.progress.sent && request.kind === "claude" && latest.claude_session_status !== "idle") return undefined;
  return await sendEnd(run);
}

/** A model switch types nothing: its machine asks whether the agent is quiet right before it ends it. */
async function endAtOnce(run: Pick<Run, "deps" | "request" | "target" | "link">): Promise<SavedSwitchOutcome> {
  const { deps } = run;
  // Written as input is: what was sent first lands first, for the machine to see, and later input waits.
  const sent = await write(run, () => true, async () => ({ kind: "done" as const, ended: await endRefusal(run) ?? await sendEnd(run) }));
  if (sent === "changed") return stopped("gone");
  if (sent.kind === "stopped") return sent;
  const { ended } = sent;
  // A refused or cancelled end leaves the agent running on the model its row names.
  if (ended.kind === "end-requested" && "model" in run.request.aim) deps.forgetModelAfterEnd?.();
  return ended;
}

/** A resting list after the message counts only over an empty box. */
async function checkBox(run: Run): Promise<Stopped | "ready" | undefined> {
  const empty = await emptyBox(run);
  if (typeof empty !== "boolean") return empty;
  if (!empty) run.events.startOver();
  return run.progress.taken && run.events.settled() ? "ready" : undefined;
}

/** agy's and Codex's lists say nothing of a session's rest, so the screen does. */
async function screenRest(run: Run): Promise<Stopped | "ready" | undefined> {
  const { deps, request, target } = run;
  const screen = await deps.port.readScreen(request.nodeId, target.paneId);
  if (screen.kind !== "read") return stopped("screen-unread", screen.reason);
  const gemini = request.kind === "gemini" ? parseAgyScreen(screen.text) : undefined;
  const quiet = recognizeEmptyPrompt(screen.text, request.kind, gemini) && (gemini === undefined || !geminiTaskStripShowing(gemini));
  if (!quiet) return await sendWrapUp(run);
  return run.events.settled() ? "ready" : undefined;
}

/** What a complete list decides: end the agent, stop, write, or wait for the next one. */
async function decide(run: Run, row: ListedRow): Promise<Stopped | "ready" | undefined> {
  const { progress, events } = run;
  // A question of agy's or Codex's, an approval too, is the person's to answer.
  if (row.status === "blocked" && run.request.kind !== "claude") return stopped("question");
  if (row.status === "blocked") return progress.asked ? undefined : await declineQuestion(run);
  const resting = restingStatus(row.status);
  if (progress.sent) return resting ? await checkBox(run) : undefined;
  if (resting && run.request.kind !== "claude") return await screenRest(run);
  if (resting && row.sessionStatus === "idle") return events.settled() ? "ready" : undefined;
  return resting || row.status === "working" ? await sendWrapUp(run) : undefined;
}

async function onList(run: Run, list: AuthoritativeList): Promise<SavedSwitchOutcome | undefined> {
  const { request, target, progress } = run;
  const row = rowOf(request, target, list);
  if (row === undefined) return stopped("gone");
  if (list.openSwitches?.has(request.switchId) !== true) return progress.named ? stopped("switch-closed") : undefined;
  progress.named = true;
  const decided = await decide(run, row);
  return decided === "ready" ? await requestEnd(run) : decided;
}

async function carryOut(run: Run): Promise<SavedSwitchOutcome> {
  const { deps, request, target, events } = run;
  for (;;) {
    const event = await events.next();
    const halted = interrupted(run);
    if (halted !== undefined) return halted;
    if (event === "expired") return stopped("wrap-up-timeout");
    if (event === "change") {
      if (sameAgent(deps, request, target.sessionId) === undefined) return stopped("gone");
      continue;
    }
    const outcome = await onList(run, event.list);
    if (outcome !== undefined) return outcome;
  }
}

async function listenAndCarryOut(deps: SavedSwitchDependencies, request: SavedSwitchRequest, target: Target, link: object,
  progress: Progress): Promise<SavedSwitchOutcome> {
  const events = listen(deps, request, target, progress);
  try {
    return await carryOut({ deps, request, target, link, progress, events });
  } finally {
    events.close();
  }
}

/** Where the run stops without cancelling: the saved switch decides, or the cancel could not be sent. */
const LEFT_SAVED: ReadonlySet<SavedSwitchStop> = new Set(["gone", "connection-lost", "operator-required", "end-unconfirmed", "switch-closed", "left"]);

/** A switch that will not be carried out must not keep holding its pane, or refuse the next click. */
async function cancel(deps: SavedSwitchDependencies, { nodeId, caller, switchId }: SavedSwitchRequest, link: object): Promise<void> {
  if (deps.port.connection(nodeId) !== link) return;
  const cancelled = await deps.port.switchStep(nodeId, caller, { step: "cancel", switchId, onlyOpen: true }, link);
  // "busy": the machine keeps the switch. "not-found": it is done or dismissed. Neither is a fault.
  if (cancelled.kind !== "done" && !(cancelled.kind === "refused" && ["busy", "not-found"].includes(cancelled.code))) {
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
  const progress: Progress = { saved: false, named: false, sent: false, taken: false, restingLists: 0, asked: false };
  let outcome: SavedSwitchOutcome;
  try {
    outcome = await save(deps, request, target, link, progress) ?? ("permissionMode" in request.aim
      ? await listenAndCarryOut(deps, request, target, link, progress) : await endAtOnce({ deps, request, target, link }));
  } catch (error: unknown) {
    deps.onDiagnostic(`Switch ${request.switchId} failed`, error);
    outcome = stopped("failed");
  }
  if (progress.saved && outcome.kind === "stopped" && !LEFT_SAVED.has(outcome.reason)) await cancel(deps, request, link);
  // After the save the row says how it went: the machine may carry the switch on, or have taken the cancel.
  if (progress.saved && outcome.kind === "stopped" && (outcome.reason === "gone" || outcome.reason === "held")) return stopped("left");
  return outcome;
}
