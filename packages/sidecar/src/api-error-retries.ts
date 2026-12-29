import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AgentStateMessage } from "@cairn/contract";

import type { FeedConsumer } from "./feed/index.ts";
import type { InputAdmissionValidator, SessionInputHandler } from "./input/index.ts";
import type { LeaseRegistry } from "./lease/index.ts";

const MINUTE_MS = 60_000;
/** The wait before each try, from the newest error or the last try, whichever is later. */
const TRY_DELAYS_MS = [1, 2, 5, 30, 120].map(minutes => minutes * MINUTE_MS);
const REAL_WORK_MS = 10 * MINUTE_MS;
const MAX_ERROR_AGE_MS = 12 * 60 * MINUTE_MS;
const REFUSED_WAIT_MS = MINUTE_MS;
const KEEP_MS = 7 * 24 * 60 * MINUTE_MS;
const CONTINUE_TEXT = "Automated notice: your last turn ended on an API error. Go on where you left off.";

/** Keys that put no words into the conversation, so they answer nothing. A scroll wheel sends up and down. */
const WORDLESS_KEYS: ReadonlySet<string> = new Set(["up", "down", "shift+up", "shift+down", "ctrl+u", "escape"]);

/** One agent's stop on an API error. No text of the conversation belongs here. */
type Stop = Readonly<{
  /** The newest turn seen; empty for a Stop pressed before any error. */
  turnId: string;
  code: string;
  firstAt: number;
  tries: number;
  /** When the last try, or the person's Stop, happened: real work counts from here. */
  triedAt?: number | undefined;
  /** A person ended it: `stopped` holds until a person writes, `replied` only for this turn. */
  ended?: "stopped" | "replied" | undefined;
}>;

export type ApiErrorRetriesOptions = Readonly<{
  /** `sidecar.continueAfterApiError`; off means nothing is read, saved or sent. */
  enabled: boolean;
  path: string;
  feed: Pick<FeedConsumer, "getRoster" | "locateOccurrence" | "onRosterComplete" | "closePending">;
  isConnected: (nodeId: string) => boolean;
  holdsOperatorView: (ownerId: string) => boolean;
  authority: Readonly<{ holderOf: (nodeId: string, sessionId: string) => Readonly<{ ownerId: string }> | undefined }>;
  leases: Pick<LeaseRegistry, "claim" | "release">;
  input: Pick<SessionInputHandler, "handleClientMessage" | "occupiedLine">;
  /** Takes no error: its message can carry the saved file's path. */
  log: (line: string) => void;
  now?: () => number;
}>;

export type ApiErrorRetries = Readonly<{
  /** Call before any write leaves the host: a person's input and Stop are heard here. */
  onWrite: (write: Pick<InputAdmissionValidator, "guardedStop" | "inputAdmission">, keys?: readonly string[]) => void;
  close: () => void;
}>;

type Row = AgentStateMessage & Readonly<{ nodeId: string }>;
type LastTurn = NonNullable<AgentStateMessage["lastTurn"]>;
type Failed = LastTurn & Readonly<{ error: NonNullable<LastTurn["error"]> }>;

function isStop(value: unknown): value is Stop {
  if (typeof value !== "object" || value === null) return false;
  const stop = value as Partial<Stop>;
  return typeof stop.turnId === "string" && typeof stop.code === "string" && Number.isFinite(stop.firstAt) && Number.isInteger(stop.tries);
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? (error as Error).name;

/** Undefined for a file that cannot be trusted: starting from nothing would repeat tries already made. */
function loadStops(path: string, log: ApiErrorRetriesOptions["log"]): Map<string, Stop> | undefined {
  try {
    const entries = Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
    if (entries.every((entry): entry is [string, Stop] => isStop(entry[1]))) return new Map(entries);
    log("API error retries are off: the saved state is not in its form");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    log(`API error retries are off: the saved state could not be read (${codeOf(error)})`);
  }
  return undefined;
}

/** What the newest turn says about the stop: a clean end clears it, real work starts the count again. */
function after(stop: Stop | undefined, turn: LastTurn, workStarted: number | undefined): Stop | undefined {
  // Cairn's Stop leaves a turn that reads as a clean end. The newest turn is kept, so a later write answers it.
  if (stop?.ended === "stopped") {
    return stop.turnId === turn.id ? stop : { ...stop, turnId: turn.id, code: turn.error?.code ?? stop.code };
  }
  if (turn.error === undefined) return undefined;
  const fresh: Stop = { turnId: turn.id, code: turn.error.code, firstAt: Date.parse(turn.at), tries: 0 };
  if (stop === undefined || (stop.ended === "replied" && stop.turnId !== turn.id)) return fresh;
  const worked = turn.workedAt === undefined || workStarted === undefined ? 0 : Date.parse(turn.workedAt) - workStarted;
  if (worked > REAL_WORK_MS) return fresh;
  return stop.turnId === turn.id ? stop : { ...stop, turnId: turn.id, code: turn.error.code };
}

/** Why no try will follow, or undefined while one still may. */
function leftBecause(stop: Stop, turn: Failed, now: number): string | undefined {
  if (stop.ended !== undefined) return "a person ended it";
  if (!turn.error.curable) return "a retry cannot cure it";
  if (now - Date.parse(turn.at) > MAX_ERROR_AGE_MS) return "the error is too old";
  return stop.tries >= TRY_DELAYS_MS.length ? "every try is used" : undefined;
}

const isDue = (stop: Stop, turn: Failed, now: number): boolean =>
  now >= Math.max(Date.parse(turn.at), stop.triedAt ?? 0) + (TRY_DELAYS_MS[stop.tries] ?? Infinity);

const keyOf = (nodeId: string, sessionId: string): string => JSON.stringify([nodeId, sessionId]);
const named = (nodeId: string, sessionId: string): string => `machine ${nodeId}, session ${sessionId}`;

/** Lets an agent that stopped on an API error go on by itself. The only owner of the state of such a stop. */
export function apiErrorRetries(options: ApiErrorRetriesOptions): ApiErrorRetries {
  const stops = options.enabled ? loadStops(options.path, options.log) : undefined;
  if (stops === undefined) return { onWrite: () => undefined, close: () => undefined };
  const now = options.now ?? Date.now;
  const sending = new Set<string>();
  // Memory only: a restart can repeat one refused send early, or one log line.
  const waitUntil = new Map<string, number>();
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
    for (const [other, { firstAt, triedAt, ended }] of stops!) {
      // A person's Stop does not age out.
      if (other !== key && ended !== "stopped" && now() - Math.max(firstAt, triedAt ?? 0) > KEEP_MS) stops!.delete(other);
    }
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

  /** Idle, here to stay, and reachable: nothing is typed at an agent that is away, switching or closing. */
  function reachable(row: Row): boolean {
    const status = options.feed.locateOccurrence(row.nodeId, row.occurrenceId)?.agentStatus;
    return options.isConnected(row.nodeId) && (status === "idle" || status === "done") && row.state !== "question"
      && row.away !== true && row.agentSwitch === undefined && !options.feed.closePending(row.nodeId, row.occurrenceId);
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
    if (before === undefined && now() - Date.parse(turn.at) > MAX_ERROR_AGE_MS) return undefined;
    const stop = after(before, turn, workStarted.get(key));
    if (before !== undefined && before.turnId !== turn.id) workStarted.delete(key);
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
    if (lastTurn === undefined) return;
    const stop = settle(key, row, lastTurn);
    if (stop === undefined || lastTurn.error === undefined) return;
    const turn = lastTurn as Failed;
    const reason = leftBecause(stop, turn, now());
    if (reason !== undefined) return leftStopped(nodeId, sessionId, stop, reason);
    if (sending.has(key) || otherTurn.get(key) === turn.id || now() < (waitUntil.get(key) ?? 0) || !isDue(stop, turn, now()) || !reachable(row)) return;
    sending.add(key);
    void send(key, row, turn)
      .catch((error: unknown) => {
        waitUntil.set(key, now() + REFUSED_WAIT_MS);
        options.log(`API error: the try for ${named(nodeId, sessionId)} failed (${codeOf(error)})`);
      })
      .finally(() => { sending.delete(key); });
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
    const tried: Stop = { ...stop, tries: stop.tries + 1, triedAt: now() };
    // Saved first, so a host that dies mid-send has counted it.
    if (!save(key, tried)) {
      stops!.set(key, stop);
      waitUntil.set(key, now() + REFUSED_WAIT_MS);
      return;
    }
    workStarted.delete(key);
    const stillWanted = () => stops!.get(key) === tried && standing(nodeId, sessionId, turn.id) !== undefined;
    let sent = false;
    let notTyped = false;
    let refusal: string | undefined;
    let delivered = false;
    const onDelivered = () => { delivered = true; };
    const answer = await options.input.handleClientMessage(
      { type: "session.prompt", requestId, nodeId, sessionId, occurrenceId, epoch, prompt: CONTINUE_TEXT },
      ownerId, onDelivered, onDelivered, closing.signal, "automation", undefined,
      () => { sent = true; }, (_busy, code) => { notTyped = true; refusal = code; },
      { receiptOnly: true, observeWireSend: true, current: stillWanted, canDispatch: stillWanted,
        failedTurn: { sessionId, turnId: turn.id } },
    );
    const attempt = `try ${tried.tries} for ${named(nodeId, sessionId)} after ${tried.code}`;
    if (delivered || answer.type !== "error") return options.log(`API error: ${attempt} was typed`);
    if (sent && !notTyped) return options.log(`API error: ${attempt} may have been typed`);
    // A person's input or Stop during the send replaced the record, which then stays.
    if (stops!.get(key) === tried) save(key, stop);
    if (refusal === "failed-turn-changed") otherTurn.set(key, turn.id);
    refused(key, row, `the machine answered ${refusal ?? answer.code}`);
  }

  const unsubscribe = options.feed.onRosterComplete(nodeId => {
    // A Stop that could not be written is written at the next chance.
    if (behind) write();
    for (const frame of options.feed.getRoster({ completedOnly: true })) {
      if (frame.nodeId !== nodeId) continue;
      try { look({ ...frame.message, nodeId }); }
      catch (error: unknown) { options.log(`API error retries: a list was not read (${codeOf(error)})`); }
    }
  });

  return {
    onWrite: ({ guardedStop: stopped, inputAdmission: { nodeId, sessionId, origin, sender } }, keys) => {
      if (!stopped && origin !== "operator" && sender?.kind !== "operator") return;
      // A Stop is itself an escape, and is never passed over.
      if (!stopped && keys?.every(each => WORDLESS_KEYS.has(each)) === true) return;
      const key = keyOf(nodeId, sessionId);
      const stop = stops.get(key);
      if (stopped) {
        const ended: Stop = { turnId: "", code: "", firstAt: now(), tries: 0, ...stop, triedAt: now(), ended: "stopped" };
        save(key, ended);
        options.log(`API error: ${named(nodeId, sessionId)} was stopped by a person`);
      } else if (stop !== undefined && stop.ended !== "replied") {
        // Once per stop: a person's typing arrives key by key.
        save(key, { turnId: stop.turnId, code: stop.code, firstAt: stop.firstAt, tries: 0, ended: "replied" });
        const outcome = stop.ended === "stopped" ? "the stop is over" : "the count starts again";
        options.log(`API error: a person wrote to ${named(nodeId, sessionId)}, ${outcome}`);
      }
    },
    close: () => {
      closing.abort();
      unsubscribe();
    },
  };
}
