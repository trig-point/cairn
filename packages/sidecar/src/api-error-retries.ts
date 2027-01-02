import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AgentStateMessage } from "@cairn/contract";

import type { AnswerWriteRequest, AnswerWriteOutcome, DaemonAnswerPort } from "./answer/index.ts";
import type { FeedConsumer } from "./feed/index.ts";
import { roleFaultAskId } from "./host-ask-id.ts";
import type { InputAdmissionValidator, SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";
import type { operatorAskDisposition } from "./operator-asks.ts";
import { easternStamp } from "./router/lane-finished-notices.ts";
import type { NoticeTarget, ReportPrompts } from "./router/report-prompts.ts";

const MINUTE_MS = 60_000;
/** The wait before each try, from the newest error or the last try, whichever is later. */
const TRY_DELAYS_MS = [1, 2, 5, 30, 120].map(minutes => minutes * MINUTE_MS);
const REAL_WORK_MS = 10 * MINUTE_MS;
const MAX_ERROR_AGE_MS = 12 * 60 * MINUTE_MS;
const REFUSED_WAIT_MS = MINUTE_MS;
const KEEP_MS = 7 * 24 * 60 * MINUTE_MS;
const TRIES_BEFORE_NOTICE = 3;
const CONTINUE_TEXT = "Automated notice: your last turn ended on an API error. Go on where you left off.";
const STOPPED_LABEL = "Stopped on an API error";

export const API_ERROR_LABELS: ReadonlyMap<string, string> = new Map([
  ["authentication_failed", "Sign-in failed"],
  ["oauth_org_not_allowed", "Organization not allowed"],
  ["billing_error", "Billing error"],
  ["rate_limit", "Rate limit reached"],
  ["invalid_request", "Invalid request"],
  ["model_not_found", "Wrong model name"],
  ["max_output_tokens", "Output limit reached"],
  ["unknown", STOPPED_LABEL],
  ["context_window_exceeded", "Context window full"],
  ["usage_limit_exceeded", "Usage limit reached"],
  ["server_overloaded", "API overloaded"],
  ["http_connection_failed", "API connection failed"],
  ["response_stream_connection_failed", "API stream connection failed"],
  ["response_too_many_failed_attempts", "Too many failed API attempts"],
  ["internal_server_error", "API server error"],
  ["unauthorized", "API access denied"],
  ["bad_request", "Invalid request"],
  ["sandbox_error", "Sandbox error"],
  ["thread_rollback_failed", "Conversation rollback failed"],
  ["cyber_policy", "Blocked by cyber policy"],
  ["other", STOPPED_LABEL],
  ["session_budget_exceeded", "Session budget reached"],
  ["api_key_spend_limit_exceeded", "API key spending limit reached"],
  ["project_spend_limit_exceeded", "Project spending limit reached"],
  ["organization_spend_limit_exceeded", "Organization spending limit reached"],
  ["gateway_spend_limit_exceeded", "Gateway spending limit reached"],
  ["rate_limit_exceeded", "Rate limit reached"],
  ["flex_unavailable", "Flex unavailable"],
  ["policy_capacity_unavailable", "Policy capacity unavailable"],
  ["inference_hook_denied", "Request denied by inference hook"],
  ["bio_policy", "Blocked by biology policy"],
  ["misalignment_policy_violation", "Blocked by alignment policy"],
  ["too_many_denials", "Too many denied requests"],
  ["invalid_prompt", "Invalid prompt"],
  ["active_turn_not_steerable", "Active turn cannot be steered"],
]);

/** Keys that put no words into the conversation, so they answer nothing. A scroll wheel sends up and down. */
const WORDLESS_KEYS: ReadonlySet<string> = new Set(["up", "down", "shift+up", "shift+down", "ctrl+u", "escape"]);

/** One agent's stop on an API error. No text of the conversation belongs here. */
type Told = "sent" | Readonly<{ askId: string; label: string; posted: boolean }>;
type Stop = Readonly<{
  /** The newest turn seen; empty for a Stop pressed before any error. */
  turnId: string;
  code: string;
  firstAt: number;
  tries: number;
  /** When the last try, or the person's Stop, happened: real work counts from here. */
  triedAt?: number | undefined;
  continuedAt?: number | undefined;
  observedAt?: number | undefined;
  /** A Stop holds until a person writes. A reply covers turns that ended by the time of the reply. */
  ended?: "stopped" | "replied" | undefined;
  answeredAt?: number | undefined;
  noticeDue?: boolean | undefined;
  told?: Told | undefined;
  inboxNoticeId?: string | undefined;
}>;

export type ApiErrorRetriesOptions = Readonly<{
  /** `sidecar.continueAfterApiError`; off means nothing is read, saved or sent. */
  enabled: boolean;
  path: string;
  feed: Pick<FeedConsumer, "getRoster" | "locateOccurrence" | "onRosterComplete" | "closePending" | "absenceProvenFor" | "subscribe" | "restateApiErrorRetry" | "inputUnconfirmedForAgent">;
  isConnected: (nodeId: string) => boolean;
  holdsOperatorView: (ownerId: string) => boolean;
  authority: Readonly<{ holderOf: (nodeId: string, sessionId: string) => Readonly<{ ownerId: string }> | undefined }>;
  leases: Pick<LeaseRegistry, "claim" | "release">;
  input: Pick<SessionInputHandler, "handleClientMessage" | "occupiedLine">;
  /** Takes no error: its message can carry the saved file's path. */
  log: (line: string) => void;
  now?: () => number;
  restRetried?: ((node: string, occurrence: string) => void) | undefined;
  notices?: Readonly<{
    parentOf: (row: Row) => { kind: "none" } | { kind: "wait" } | { kind: "found"; target: NoticeTarget; unknownCrew?: boolean };
    reports: Pick<ReportPrompts, "submitNotice">;
    inbox?: Readonly<{ accepts: (target: NoticeTarget) => boolean; withdraw: (id: string) => boolean }> | undefined;
    asks: Pick<ReturnType<typeof operatorAskDisposition>, "postPressAsk" | "openAskIds" | "withdrawCommandAsk">;
    machineName?: ((nodeId: string) => string | undefined) | undefined;
  }>;
}>;

export type ApiErrorRetries = Readonly<{
  /** Call before any write leaves the host: a person's input and Stop are heard here. */
  onWrite: (write: Pick<InputAdmissionValidator, "guardedStop" | "inputAdmission">, keys?: readonly string[], at?: number) => void;
  onAnswer: (nodeId: string, sessionId: string, at: number) => void;
  view: (nodeId: string, message: AgentStateMessage) => AgentStateMessage["apiErrorRetry"];
  removeMachine: (nodeId: string) => void;
  finishedTurn: (nodeId: string, occurrenceId: string) => "pending" | "stopped" | "fine";
  close: () => void;
}>;

export function observeQuestionAnswers(port: DaemonAnswerPort, onAnswer: ApiErrorRetries["onAnswer"], now = Date.now): DaemonAnswerPort {
  const record = (request: AnswerWriteRequest, result: AnswerWriteOutcome, at: number) => {
    if (result.kind === "written") onAnswer(request.nodeId, request.caller.sessionKey.sessionId, at);
    return result;
  };
  return {
    readPane: (...args) => port.readPane(...args),
    sendText: async (request, text) => {
      const at = now();
      return record(request, await port.sendText(request, text), at);
    },
    sendKeys: async (request, keys) => {
      const at = now();
      const result = await port.sendKeys(request, keys);
      return keys.at(-1) === "Enter" ? record(request, result, at) : result;
    },
    submitPrompt: async (request, text) => {
      const at = now();
      return record(request, await port.submitPrompt(request, text), at);
    },
  };
}

type Row = AgentStateMessage & Readonly<{ nodeId: string }>;
const unknownCrewText = (parent: ReturnType<NonNullable<ApiErrorRetriesOptions["notices"]>["parentOf"]>) =>
  parent.kind === "found" && parent.unknownCrew === true ? " No crew could be determined." : "";
type LastTurn = NonNullable<AgentStateMessage["lastTurn"]>;
type Failed = LastTurn & Readonly<{ error: NonNullable<LastTurn["error"]> }>;
type StopReason = "person-ended" | "not-curable" | "too-old" | "tries-used";

function isWireTime(milliseconds: unknown): milliseconds is number {
  return typeof milliseconds === "number" && milliseconds >= 0 && milliseconds <= 253_402_300_799_999;
}

function isStop(value: unknown): value is Stop {
  if (typeof value !== "object" || value === null) return false;
  const stop = value as Partial<Stop>;
  return typeof stop.turnId === "string" && typeof stop.code === "string" && isWireTime(stop.firstAt) && Number.isInteger(stop.tries)
    && (stop.ended === undefined || stop.ended === "stopped" || stop.ended === "replied")
    && (stop.answeredAt === undefined || isWireTime(stop.answeredAt))
    && (stop.triedAt === undefined || isWireTime(stop.triedAt))
    && (stop.continuedAt === undefined || isWireTime(stop.continuedAt))
    && (stop.observedAt === undefined || isWireTime(stop.observedAt))
    && (stop.noticeDue === undefined || typeof stop.noticeDue === "boolean")
    && (stop.inboxNoticeId === undefined || (typeof stop.inboxNoticeId === "string" && stop.inboxNoticeId.length > 0))
    && (stop.told === undefined || stop.told === "sent" || (typeof stop.told === "object" && stop.told !== null
      && typeof stop.told.askId === "string" && typeof stop.told.label === "string" && typeof stop.told.posted === "boolean"));
}

function sameAttempt(current: Stop | undefined, tried: Stop): current is Stop {
  return current?.turnId === tried.turnId && current.triedAt === tried.triedAt && current.tries === tried.tries
    && current.ended === undefined && current.continuedAt === undefined;
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? (error as Error).name;

/** Undefined for a file that cannot be trusted: starting from nothing would repeat tries already made. */
function loadStops(path: string, log: ApiErrorRetriesOptions["log"]): Map<string, Stop> | undefined {
  try {
    const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof saved === "object" && saved !== null && !Array.isArray(saved)) {
      const entries = Object.entries(saved) as [string, unknown][];
      if (entries.every((entry): entry is [string, Stop] => isStop(entry[1]))) return new Map(entries);
    }
    log("API error retries are off: the saved state is not in its form");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    log(`API error retries are off: the saved state could not be read (${codeOf(error)})`);
  }
  return undefined;
}

function answered(stop: Stop | undefined, turn: LastTurn): boolean {
  return stop?.ended === "stopped" || (stop?.ended === "replied" &&
    (stop.turnId === turn.id || Date.parse(turn.at) <= (stop.answeredAt ?? -Infinity)));
}

/** What the newest turn says about the stop: a clean end clears it, real work starts the count again. */
function after(stop: Stop | undefined, turn: LastTurn, workStarted: number | undefined, now: number): Stop | undefined {
  // Cairn's Stop leaves a turn that reads as a clean end. The newest turn is kept, so a later write answers it.
  if (stop !== undefined && answered(stop, turn)) {
    if (stop.turnId === turn.id && (turn.error !== undefined || stop.continuedAt === undefined)) return stop;
    return { ...stop, turnId: turn.id, code: turn.error?.code ?? stop.code, continuedAt: undefined };
  }
  if (turn.error === undefined) return undefined;
  const fresh: Stop = { turnId: turn.id, code: turn.error.code, firstAt: Date.parse(turn.at), observedAt: now, tries: 0 };
  if (stop === undefined || stop.ended === "replied") return fresh;
  const worked = turn.workedAt === undefined || workStarted === undefined ? 0 : Date.parse(turn.workedAt) - workStarted;
  if (worked > REAL_WORK_MS) return fresh;
  return stop.turnId === turn.id ? stop : { ...stop, turnId: turn.id, code: turn.error.code, observedAt: now, continuedAt: undefined };
}

/** Why no try will follow, or undefined while one still may. */
function leftBecause(stop: Stop | undefined, turn: Failed, now: number): StopReason | undefined {
  if (stop?.ended !== undefined) return "person-ended";
  if (!turn.error.curable) return "not-curable";
  if (now - Date.parse(turn.at) > MAX_ERROR_AGE_MS) return "too-old";
  return (stop?.tries ?? 0) >= TRY_DELAYS_MS.length ? "tries-used" : undefined;
}

const LEFT_TEXT: Record<StopReason, string> = {
  "person-ended": "a person ended it",
  "not-curable": "a retry cannot cure it",
  "too-old": "the error is too old",
  "tries-used": "every try is used",
};

const nextTryAt = (stop: Stop, turn: Failed): number =>
  Math.max(stop.observedAt ?? stop.triedAt ?? Date.parse(turn.at), stop.triedAt ?? 0)
    + (TRY_DELAYS_MS[stop.tries] ?? Infinity);

const keyOf = (nodeId: string, sessionId: string): string => JSON.stringify([nodeId, sessionId]);
const named = (nodeId: string, sessionId: string): string => `machine ${nodeId}, session ${sessionId}`;

/** Lets an agent that stopped on an API error go on by itself. The only owner of the state of such a stop. */
export function apiErrorRetries(options: ApiErrorRetriesOptions): ApiErrorRetries {
  const stops = options.enabled ? loadStops(options.path, options.log) : undefined;
  if (stops === undefined) return { onWrite: () => undefined, onAnswer: () => undefined, view: () => undefined,
    removeMachine: () => undefined, finishedTurn: () => "fine", close: () => undefined };
  const now = options.now ?? Date.now;
  const sending = new Map<string, { tried: Stop; before: AgentStateMessage["apiErrorRetry"] } | null>();
  const queuedNotices = new Set<string>();
  // Memory only: a restart can repeat one refused send early, or one log line.
  const waitUntil = new Map<string, number>();
  const noticeWaitUntil = new Map<string, number>();
  // When a list first showed the agent at work in its newest turn, after a try.
  const workStarted = new Map<string, number>();
  const toldRefused = new Map<string, string>();
  let behind = false;
  const otherTurn = new Map<string, string>();
  const told = new Map<string, string>();
  const closing = new AbortController();

  function write(): boolean {
    try {
      writeFileSync(`${options.path}.tmp`, JSON.stringify(Object.fromEntries(stops!)), { mode: 0o600 });
      renameSync(`${options.path}.tmp`, options.path);
      behind = false;
    } catch (error: unknown) {
      if (!behind) options.log(`API error retries: the state was not saved (${codeOf(error)})`);
      behind = true;
    }
    return !behind;
  }

  /** False while the file is behind the memory. */
  function save(key: string, stop: Stop | undefined): boolean {
    const before = stops!.get(key);
    if (stop === before) return !behind;
    if (stop === undefined) stops!.delete(key);
    else stops!.set(key, stop);
    let pruned = false;
    for (const [other, { firstAt, triedAt, continuedAt, ended, answeredAt, told: notice, noticeDue }] of stops!) {
      if (other !== key && ended !== "stopped" && stops!.get(other)?.inboxNoticeId === undefined && typeof notice !== "object" && !(ended === undefined && noticeDue && notice === undefined)
        && now() - Math.max(firstAt, triedAt ?? 0, answeredAt ?? 0, continuedAt ?? 0) > KEEP_MS) {
        stops!.delete(other);
        noticeWaitUntil.delete(other);
        pruned = true;
      }
    }
    if (pruned) queueMicrotask(() => {
      if (!closing.signal.aborted) options.feed.restateApiErrorRetry();
    });
    return write();
  }

  /** The one place that learns an agent stays stopped; the notice to its orchestrator hooks in here. */
  function leftStopped(nodeId: string, sessionId: string, stop: Stop, reason: string): void {
    const seen = `${stop.turnId} ${reason}`;
    const key = keyOf(nodeId, sessionId);
    if (told.get(key) === seen) return;
    told.set(key, seen);
    options.log(`API error ${stop.code}: ${named(nodeId, sessionId)} stays stopped, ${reason}`);
  }

  const rowOf = (nodeId: string, sessionId: string): Row | undefined =>
    options.feed.getRoster({ completedOnly: true }).map(frame => ({ ...frame.message, nodeId: frame.nodeId }))
      .find(row => row.nodeId === nodeId && row.sessionId === sessionId);

  const machineName = (nodeId: string): string => options.notices?.machineName?.(nodeId) ?? nodeId;
  const name = (row: Row): string => row.agentName ?? row.name;
  const labelOf = (row: Row): string => `${name(row)} on ${machineName(row.nodeId)}`;

  function withdraw(stop: Stop): Stop {
    const { asks, inbox } = options.notices ?? {};
    if (stop.inboxNoticeId !== undefined) return inbox?.withdraw(stop.inboxNoticeId) === true ? { ...stop, inboxNoticeId: undefined, told: "sent" } : stop;
    if (typeof stop.told !== "object" || asks === undefined) return stop;
    if (asks.openAskIds().includes(stop.told.askId)) {
      asks.withdrawCommandAsk(stop.told.askId);
      options.log(`API error ${stop.code}: ask withdrawn for ${stop.told.label}`);
    }
    return { ...stop, told: "sent" };
  }

  function turnError(turn: LastTurn | undefined): turn is Failed {
    if (turn?.error === undefined) return false;
    const at = Date.parse(turn.at);
    return Number.isFinite(at) && now() - at <= MAX_ERROR_AGE_MS;
  }

  function receiverReady(target: NoticeTarget): boolean {
    if (options.notices?.inbox?.accepts(target)) return true;
    const row = rowOf(target.nodeId, target.sessionId);
    if (row?.occurrenceId !== target.occurrenceId || !presentForInput(row)) return false;
    const status = options.feed.locateOccurrence(row.nodeId, row.occurrenceId)?.agentStatus;
    if (status !== "working" && status !== "idle" && status !== "done") return false;
    const stop = stops!.get(keyOf(target.nodeId, target.sessionId));
    if (stop?.ended === "stopped") return false;
    return row.lastTurn === undefined ? stop === undefined || stop.ended === "replied"
      : row.lastTurn.error === undefined || answered(stop, row.lastTurn);
  }

  function noticeText(row: Row, stop: Stop, turn: Failed): string {
    const current = new Date(now());
    const when = (at: number) => easternStamp(new Date(at), current);
    const next = nextTryAt(stop, turn);
    const reason = !turn.error.curable ? `${PRODUCT_NAME} can't fix this one: a retry cannot cure it.`
      : Number.isFinite(next) ? `${PRODUCT_NAME} tried ${stop.tries} times; the next try is at ${when(next)}.`
        : `${PRODUCT_NAME} tried ${stop.tries} times and used all its tries.`;
    return `Automated notice: ${row.role ?? "agent"} ${labelOf(row)} stopped on an API error (${stop.code}) at ${when(stop.firstAt)}. ${reason}`;
  }

  function notify(key: string, row: Row, turn: Failed, stop: Stop): void {
    const ports = options.notices;
    if (ports === undefined || stop.ended !== undefined || stop.told === "sent" || queuedNotices.has(key)
      || now() < (noticeWaitUntil.get(key) ?? 0)) return;
    if (stop.noticeDue !== true) {
      if (!turnError(turn) || (turn.error.curable && (stop.tries < TRIES_BEFORE_NOTICE || sending.has(key)))) return;
      stop = { ...stop, noticeDue: true };
      if (!save(key, stop)) return;
    }
    const parent = typeof stop.told === "object" ? { kind: "none" as const } : ports.parentOf(row);
    if (parent.kind === "wait" || (parent.kind === "found" && !receiverReady(parent.target))) return;
    const text = noticeText(row, stop, turn) + unknownCrewText(parent);
    if (parent.kind === "none") {
      if (typeof stop.told === "object" && stop.told.posted) return;
      const askId = typeof stop.told === "object" ? stop.told.askId : roleFaultAskId(["api-error", key, randomUUID()]);
      const label = labelOf(row);
      const pending: Stop = { ...stop, told: { askId, label, posted: false } };
      if (!save(key, pending)) { stops!.set(key, stop); return; }
      const refused = ports.asks.postPressAsk({ id: askId, machine: row.nodeId, title: "Agent stopped on an API error", body: text });
      if (refused !== undefined) {
        noticeWaitUntil.set(key, now() + REFUSED_WAIT_MS);
        options.log(`API error ${stop.code}: ask refused for ${label}: ${refused}`);
        return;
      }
      save(key, { ...pending, told: { askId, label, posted: true } });
      options.log(`API error ${stop.code}: ask posted for ${label}`);
      return;
    }
    queueNotice(ports, key, row, stop, parent.target, text);
  }
  function queueNotice(ports: NonNullable<ApiErrorRetriesOptions["notices"]>, key: string, row: Row, stop: Stop, target: NoticeTarget, text: string): void {
    const id = stop.inboxNoticeId ?? roleFaultAskId(["api-error-notice", key, stop.firstAt, stop.turnId]);
    if (ports.inbox && !save(key, { ...stop, inboxNoticeId: id })) { stops!.set(key, stop); return; }
    queuedNotices.add(key);
    const markSent = (typed = false) => {
      const current = stops!.get(key);
      if (current?.firstAt !== stop.firstAt || current.ended !== undefined) return false;
      if (current.told === "sent") return !behind;
      if (save(key, { ...current, told: "sent", inboxNoticeId: typed ? undefined : current.inboxNoticeId })) return true;
      stops!.set(key, current);
      return false;
    };
    ports.reports.submitNotice(target, text, {
      respectDraft: true,
      wanted: () => {
        const latest = rowOf(row.nodeId, row.sessionId!);
        const current = stops!.get(key);
        if (closing.signal.aborted || current?.firstAt !== stop.firstAt || current.ended !== undefined
          || latest?.occurrenceId !== row.occurrenceId || !reachable(latest) || latest.lastTurn?.error === undefined) return false;
        const destination = ports.parentOf(latest);
        return destination.kind === "found" && destination.target.nodeId === target.nodeId
          && destination.target.occurrenceId === target.occurrenceId && receiverReady(target);
      },
      beforeDispatch: inboxId => { if (!markSent(inboxId === undefined)) throw new Error("API error notice could not be saved"); },
      written: () => undefined,
      settled: outcome => {
        queuedNotices.delete(key);
        if (outcome !== "not-written") {
          markSent();
          options.log(`API error ${stop.code}: notice sent for ${labelOf(row)}${outcome === "possibly-written" ? " (unconfirmed)" : ""}`);
          return;
        }
        options.log(`API error ${stop.code}: notice refused for ${labelOf(row)}`);
        noticeWaitUntil.set(key, now() + REFUSED_WAIT_MS);
        const current = stops!.get(key);
        if (current?.firstAt !== stop.firstAt) return;
        save(key, { ...current, told: undefined, inboxNoticeId: undefined });
      },
    }, { id });
  }

  const presentForInput = (row: Row): boolean =>
    options.isConnected(row.nodeId) && row.state !== "question" && row.away !== true && row.agentSwitch === undefined
      && !options.feed.inputUnconfirmedForAgent(row.nodeId, row.agentId)
      && !options.feed.closePending(row.nodeId, row.occurrenceId);

  /** Idle, here to stay, and reachable: nothing is typed at an agent that is away, switching or closing. */
  function reachable(row: Row): boolean {
    const status = options.feed.locateOccurrence(row.nodeId, row.occurrenceId)?.agentStatus;
    return (status === "idle" || status === "done") && presentForInput(row);
  }

  function view(nodeId: string, message: AgentStateMessage): AgentStateMessage["apiErrorRetry"] {
    const { sessionId, lastTurn } = message;
    if (sessionId === null || message.away === true) return undefined;
    const key = keyOf(nodeId, sessionId);
    const stop = stops!.get(key);
    if (lastTurn !== undefined && (lastTurn.error === undefined || !Number.isFinite(Date.parse(lastTurn.at)))) return undefined;
    if (isWireTime(stop?.continuedAt) && stop.ended !== "stopped"
      && (lastTurn === undefined || lastTurn.id === stop.turnId)) {
      return { kind: "continued", continuedAt: new Date(stop.continuedAt).toISOString() };
    }
    if (lastTurn?.error === undefined || answered(stop, lastTurn)) return undefined;
    const turn = lastTurn as Failed;
    const dispatch = sending.get(key);
    if (dispatch && sameAttempt(stop, dispatch.tried) && stop.turnId === turn.id) return dispatch.before;
    const current = stop?.turnId === turn.id ? stop : undefined;
    const at = now();
    const reason = leftBecause(current, turn, at);
    if (reason === "person-ended") return undefined;
    if (reason === "not-curable") return { kind: reason, label: API_ERROR_LABELS.get(turn.error.code) ?? STOPPED_LABEL };
    if (otherTurn.get(key) === turn.id) return undefined;
    if (reason !== undefined) return { kind: "exhausted", reason };
    const next = current === undefined ? NaN : Math.max(nextTryAt(current, turn), waitUntil.get(key) ?? 0);
    return isWireTime(next) && next > at && next - Date.parse(turn.at) <= MAX_ERROR_AGE_MS && !behind && reachable({ ...message, nodeId })
      ? { kind: "waiting", nextTryAt: new Date(next).toISOString() }
      : { kind: "waiting" };
  }

  /** Lists are all that says when a turn's work began; a restart forgets it, and the count then goes on. */
  function noteWork(key: string, row: Row): void {
    const status = options.feed.locateOccurrence(row.nodeId, row.occurrenceId)?.agentStatus;
    if (status === "working" && !workStarted.has(key) && stops!.get(key)?.triedAt !== undefined) workStarted.set(key, now());
  }

  /** The record as the newest turn leaves it, saved; undefined when there is nothing to try. */
  function settle(key: string, row: Row, turn: LastTurn): Stop | undefined {
    const before = stops!.get(key);
    // Too old to ever be tried, so there is nothing to keep about it.
    if (before === undefined && !turnError(turn)) return undefined;
    if (!Number.isFinite(Date.parse(turn.at))) return undefined;
    const stop = after(before, turn, workStarted.get(key), now());
    if (before !== undefined && before.turnId !== turn.id) workStarted.delete(key);
    if (before !== undefined && (stop === undefined || stop.firstAt !== before.firstAt)) {
      retireAsk(key);
      const remaining = stops!.get(key);
      if (typeof remaining?.told === "object" || remaining?.inboxNoticeId !== undefined) return undefined;
      noticeWaitUntil.delete(key);
    }
    if (!save(key, stop)) return undefined;
    if (before !== undefined && before.tries > 0 && (stop === undefined || stop.tries === 0)) {
      options.log(`API error: ${named(row.nodeId, row.sessionId!)} went on, the count starts again`);
    }
    return stop;
  }

  function look(row: Row): void {
    const { nodeId, sessionId, lastTurn } = row;
    if (sessionId === null) return;
    const key = keyOf(nodeId, sessionId);
    noteWork(key, row);
    // Absent while it is read again, which says nothing.
    if (lastTurn === undefined || row.away === true) return;
    if (stops!.get(key)?.ended !== undefined) retireAsk(key);
    const stop = settle(key, row, lastTurn);
    if (stop === undefined || lastTurn.error === undefined) return;
    const turn = lastTurn as Failed;
    if (reachable(row) && stop.tries >= TRIES_BEFORE_NOTICE && !sending.has(key) && stop.noticeDue !== true && stop.told === undefined
      && stop.ended === undefined && turnError(turn)) {
      save(key, { ...stop, noticeDue: true });
    }
    const reason = leftBecause(stop, turn, now());
    if (reason !== undefined) return leftStopped(nodeId, sessionId, stop, LEFT_TEXT[reason]);
    if (stop.continuedAt !== undefined || sending.has(key) || otherTurn.get(key) === turn.id
      || now() < (waitUntil.get(key) ?? 0) || now() < nextTryAt(stop, turn) || !reachable(row) || behind) return;
    sending.set(key, null);
    void send(key, row, turn)
      .catch((error: unknown) => {
        waitUntil.set(key, now() + REFUSED_WAIT_MS);
        options.log(`API error: the try for ${named(nodeId, sessionId)} failed (${codeOf(error)})`);
      })
      .finally(() => {
        sending.delete(key);
        if (!closing.signal.aborted) options.feed.restateApiErrorRetry();
      });
  }

  /** The row, if it still stands at this failed turn and may be typed at. */
  function standing(nodeId: string, sessionId: string, turnId: string): Row | undefined {
    const row = rowOf(nodeId, sessionId);
    return !closing.signal.aborted && row?.lastTurn?.id === turnId && reachable(row) ? row : undefined;
  }

  function refused(key: string, row: Row, why: string): void {
    waitUntil.set(key, now() + REFUSED_WAIT_MS);
    const seen = `${row.lastTurn!.id} ${why}`;
    if (toldRefused.get(key) === seen) return;
    toldRefused.set(key, seen);
    options.log(`API error: nothing typed for ${named(row.nodeId, row.sessionId!)}, ${why}`);
  }

  async function send(key: string, row: Row, turn: Failed): Promise<void> {
    const { nodeId, occurrenceId } = row;
    const sessionId = row.sessionId!;
    const stop = stops!.get(key)!;
    const occupied = await options.input.occupiedLine({ nodeId, sessionId, occurrenceId });
    // Read again after the wait: a person may have typed, stopped or closed meanwhile.
    if (stops!.get(key) !== stop || standing(nodeId, sessionId, turn.id) === undefined) return;
    if (occupied !== undefined) return refused(key, row, "the input line is not free");
    const requestId = randomUUID();
    const ownerId = `api-error.retry.${requestId}`;
    const holder = options.authority.holderOf(nodeId, sessionId);
    const operatorView = holder !== undefined && options.holdsOperatorView(holder.ownerId);
    const lease = holder !== undefined && !operatorView ? undefined
      : options.leases.claim({ nodeId, sessionId }, ownerId, requestId, { takeover: operatorView });
    if (lease?.type !== "lease.granted") return refused(key, row, "another sender is typing");
    try {
      await type(key, row, turn, stop, { requestId, ownerId, epoch: lease.epoch });
    } finally {
      options.leases.release({ nodeId, sessionId }, ownerId, lease.epoch, requestId);
    }
  }

  async function type(key: string, row: Row, turn: Failed, stop: Stop,
    { requestId, ownerId, epoch }: Readonly<{ requestId: string; ownerId: string; epoch: number }>): Promise<void> {
    const { nodeId, occurrenceId } = row;
    const sessionId = row.sessionId!;
    const before = view(nodeId, row);
    const tried: Stop = { ...stop, tries: stop.tries + 1, triedAt: now() };
    // Saved first, so a host that dies mid-send has counted it.
    if (!save(key, tried)) {
      stops!.set(key, stop);
      waitUntil.set(key, now() + REFUSED_WAIT_MS);
      return;
    }
    sending.set(key, { tried, before });
    workStarted.delete(key);
    const stillWanted = () => sameAttempt(stops!.get(key), tried) && standing(nodeId, sessionId, turn.id) !== undefined;
    let sent = false;
    let notTyped = false;
    let refusal: string | undefined;
    let delivered = false;
    const onDelivered = () => {
      delivered = true;
      const current = stops!.get(key);
      if (closing.signal.aborted || !sameAttempt(current, tried)) return;
      save(key, { ...current, continuedAt: now() });
      options.restRetried?.(nodeId, occurrenceId);
      options.feed.restateApiErrorRetry();
    };
    const answer = await options.input.handleClientMessage(
      { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch, prompt: CONTINUE_TEXT },
      ownerId, onDelivered, onDelivered, closing.signal, "automation", undefined,
      () => { sent = true; }, (_busy, code) => { notTyped = true; refusal = code; },
      { receiptOnly: true, observeWireSend: true, current: stillWanted, canDispatch: stillWanted,
        failedTurn: { sessionId, turnId: turn.id } },
    );
    const attempt = `try ${tried.tries} for ${named(nodeId, sessionId)} after ${tried.code}`;
    if (answer.type === "prompt.delivered") onDelivered();
    if (delivered) return options.log(`API error: ${attempt} was typed`);
    if (answer.type !== "error" || (sent && !notTyped)) return options.log(`API error: ${attempt} may have been typed`);
    // A person's input or Stop during the send replaced the record, which then stays.
    const current = stops!.get(key);
    if (sameAttempt(current, tried)) save(key, { ...stop, told: current.told, noticeDue: current.noticeDue, inboxNoticeId: current.inboxNoticeId });
    if (refusal === "failed-turn-changed") otherTurn.set(key, turn.id);
    refused(key, row, `the machine answered ${refusal ?? answer.code}`);
  }

  function retireAsk(key: string): void {
    const stop = stops!.get(key);
    if (stop === undefined || (stop.inboxNoticeId === undefined && typeof stop.told !== "object")) return;
    try { save(key, withdraw(stop)); }
    catch (error: unknown) { options.log(`API error: ask could not be withdrawn (${codeOf(error)})`); }
  }

  function reply(nodeId: string, sessionId: string, at: number): void {
    const key = keyOf(nodeId, sessionId);
    const row = rowOf(nodeId, sessionId);
    const last = row?.lastTurn;
    const lastAt = last === undefined ? NaN : Date.parse(last.at);
    const stop = stops!.get(key) ?? (last?.error !== undefined && Number.isFinite(lastAt)
      ? { turnId: last.id, code: last.error.code, firstAt: lastAt, tries: 0 } : undefined);
    if (stop === undefined || stop.ended === "replied") return;
    if ((stop.answeredAt ?? -Infinity) >= at || stop.firstAt > at) return;
    if (last !== undefined && Date.parse(last.at) > at && stop?.ended !== "stopped") return;
    save(key, { ...stop, turnId: last !== undefined && Date.parse(last.at) <= at ? last.id : stop.turnId,
      tries: 0, ended: "replied", answeredAt: at });
    const label = row === undefined ? named(nodeId, sessionId) : labelOf(row);
    retireAsk(key);
    options.feed.restateApiErrorRetry();
    const outcome = stop.ended === "stopped" ? "the stop is over" : "the count starts again";
    options.log(`API error: a person wrote to ${label}, ${outcome}`);
  }

  const unsubscribeRoster = options.feed.onRosterComplete(nodeId => {
    // A Stop that could not be written is written at the next chance.
    if (behind) write();
    const roster = options.feed.getRoster({ completedOnly: true }).map(frame => ({ ...frame.message, nodeId: frame.nodeId }));
    const present = new Set<string>();
    for (const row of roster) {
      if (row.nodeId !== nodeId || row.sessionId === null) continue;
      present.add(keyOf(nodeId, row.sessionId));
      try { look(row); }
      catch (error: unknown) { options.log(`API error retries: a list was not read (${codeOf(error)})`); }
    }
    if (options.feed.absenceProvenFor(nodeId)) {
      const prefix = JSON.stringify([nodeId]).slice(0, -1) + ",";
      for (const key of stops.keys()) {
        if (key.startsWith(prefix) && !present.has(key)) retireAsk(key);
      }
    }
    for (const row of roster) {
      if (row.sessionId === null || row.lastTurn?.error === undefined || !reachable(row) || behind) continue;
      const key = keyOf(row.nodeId, row.sessionId);
      const stop = stops.get(key);
      if (stop?.turnId !== row.lastTurn.id) continue;
      try { notify(key, row, row.lastTurn as Failed, stop); }
      catch (error: unknown) {
        queuedNotices.delete(key);
        noticeWaitUntil.set(key, now() + REFUSED_WAIT_MS);
        options.log(`API error ${stop.code}: notice failed for ${labelOf(row)} (${codeOf(error)})`);
      }
    }
    options.feed.restateApiErrorRetry();
  });
  const unsubscribeGone = options.feed.subscribe(({ nodeId, message }) => {
    if (message.type === "agent.gone" && message.sessionId !== null && message.reason === "pane-closed" && message.switched !== true) {
      retireAsk(keyOf(nodeId, message.sessionId));
    }
  });

  return {
    view,
    onWrite: ({ guardedStop: stopped, inputAdmission: { nodeId, sessionId, origin, sender } }, keys, at = now()) => {
      if (!stopped && origin !== "operator" && sender?.kind !== "operator") return;
      // A Stop is itself an escape, and is never passed over.
      if (!stopped && keys?.every(each => WORDLESS_KEYS.has(each)) === true) return;
      const key = keyOf(nodeId, sessionId);
      const stop = stops.get(key);
      if (stopped) {
        const ended: Stop = { turnId: "", code: "", firstAt: now(), tries: 0, ...stop, triedAt: now(), ended: "stopped",
          answeredAt: undefined, continuedAt: undefined };
        save(key, ended);
        retireAsk(key);
        options.feed.restateApiErrorRetry();
        options.log(`API error: ${named(nodeId, sessionId)} was stopped by a person`);
      } else reply(nodeId, sessionId, at);
    },
    onAnswer: reply,
    removeMachine: nodeId => {
      const prefix = JSON.stringify([nodeId]).slice(0, -1) + ",";
      for (const key of stops.keys()) {
        if (key.startsWith(prefix)) retireAsk(key);
      }
    },
    finishedTurn: (nodeId, occurrenceId) => {
      const row = options.feed.getRoster({ completedOnly: true })
        .find(frame => frame.nodeId === nodeId && frame.message.occurrenceId === occurrenceId)?.message;
      if (row?.sessionId == null) return "fine";
      if (row.lastTurn === undefined) return row.agentKind === "claude" || row.agentKind === "codex" ? "pending" : "fine";
      return turnError(row.lastTurn) && !answered(stops.get(keyOf(nodeId, row.sessionId)), row.lastTurn) ? "stopped" : "fine";
    },
    close: () => {
      closing.abort();
      unsubscribeRoster();
      unsubscribeGone();
    },
  };
}
