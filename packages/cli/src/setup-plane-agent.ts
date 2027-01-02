import { createHash, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { CHECK_AGENT_MODELS, SETUP_CHECK_CORPUS_TOOL, setupCheckAgentNamePrefix, type AgentSpawnedMessage, type AgentStateMessage, type ServerMessage, type TranscriptPageMessage } from "@cairn/contract";

import { limitResetTime } from "@cairn/critic-harness";
import { AGENT_CLI_START_REFUSAL_CODES, FEED_LOST_BEFORE_KILL_WRITE, GATEWAY_UNREACHABLE_FAILURE, GEMINI_MODEL_MISMATCH_FAILURE, GEMINI_REFUSED_FAILURE, occurrenceLeaseKey, startupClassifiers } from "@cairn/sidecar";
import { SETUP_FINAL_AGENTS, type SetupFinalAgent } from "./setup-final-types.ts";
import { SETUP_AGENT_CHECK_LIMIT_MS, SETUP_AGENT_CLEANUP_GRACE_MS } from "./agent-check-limits.ts";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { requireToolAnswer, SetupCheckFailure, startRefusalFault, type SetupCheckFault } from "./setup-check-fault.ts";
import { startSetupPlaneAgent, promptSetupPlaneAgent, readSetupPlaneAgent, trackTransferredLease, type TrackedLease } from "./lane-start.ts";

import { INPUT_READING_WAIT_MILLISECONDS, unknownReadingIndex, waitForKnownInput } from "./setup-plane-input.ts";
import { redactCommandText } from "./command-redaction.ts";
import { redactSecrets } from "@cairn/corpus-core/redact";
import { OFFLINE_CODES, openPlaneConnection, type OpenPlaneConnection, type PlaneConnection } from "@cairn/host-service/plane-client";

class KillRefusedError extends SetupCheckFailure {
  readonly feedLostBeforeWrite: boolean;
  constructor(code: string, message: string, feedLostBeforeWrite = false) {
    super("uncertain", code, message);
    this.feedLostBeforeWrite = feedLostBeforeWrite;
  }
}

type Stage = "start" | "brief" | "prompt" | "reply" | "kill" | "gone";
type Target = Pick<AgentSpawnedMessage, "nodeId" | "agentId" | "occurrenceId" | "paneId" | "sessionId">;
type KillProgress = { request?: { id: string; fromIndex: number; sessionId: string; occurrenceOnly: boolean }; accepted: boolean; retried?: boolean };
type BriefSubmission = { fromIndex: number; sessionId: string | null };
type Wait = (signal: AbortSignal, machine?: string | null) => Promise<void>;
export type PlaneAgentCheckInput = Readonly<{ machine: string; kind: SetupFinalAgent; workingDirectory: string;
  /** Ask the agent for one call of Cairn's tool, and pass only on its answer. */
  tool?: boolean }>;
export type PlaneAgentCheckResult = PlaneAgentCheckInput & Readonly<{
  ok: boolean;
  name: string;
  stage: Stage;
  cleanup: "gone" | "not-needed" | "unconfirmed";
  reason?: string;
  screenReadReason?: string;
  screenKind?: (typeof startupClassifiers)[number]["code"] | "unrecognized" | "unreadable";
  cleanupReason?: string;
  fault?: SetupCheckFault;
  code?: string;
  target?: Target;
  evidence: readonly ServerMessage[];
}>;
type Runtime = Readonly<{
  loadEndpoint: (environment: NodeJS.ProcessEnv) => Promise<import("@cairn/host-service/plane-client").PlaneEndpoint>;
  openPlane?: OpenPlaneConnection;
  signal?: AbortSignal;
  cleanupSignal?: () => AbortSignal;
  pause?: (signal: AbortSignal) => Promise<void>;
  nonce?: () => string;
  inputWaitSignal?: () => AbortSignal;
  promptStallClock?: ToolClock;
  blockedClock?: ToolClock;
  agentClock?: ToolClock;
  progressClock?: () => number;
  waitProgress?: (step: string, seconds: number) => void;
}>;

function sameTarget(message: ServerMessage, target: Target): boolean {
  return "nodeId" in message && message.nodeId === target.nodeId
    && "agentId" in message && message.agentId === target.agentId
    && "occurrenceId" in message && message.occurrenceId === target.occurrenceId
    && "paneId" in message && message.paneId === target.paneId;
}

function targetOf(message: Target): Target {
  return { nodeId: message.nodeId, agentId: message.agentId, occurrenceId: message.occurrenceId,
    paneId: message.paneId, sessionId: message.sessionId };
}

function spawnedTarget(plane: PlaneConnection, requestId: string | undefined, input: PlaneAgentCheckInput, name: string): Target | undefined {
  const start = plane.history().findLast((message) => message.type === "agent.spawned"
    && message.requestId === requestId && message.nodeId === input.machine && message.name === name);
  if (start?.type !== "agent.spawned") return undefined;
  const state = plane.history().findLast((message) => message.type === "agent.state" && sameTarget(message, start));
  return targetOf(state?.type === "agent.state" ? { ...state, nodeId: start.nodeId } : start);
}

/** The sidecar's line for a start it refused and left nothing behind; it is kept as evidence. */
function refusedStart(plane: PlaneConnection | undefined, requestId: string | undefined, evidence: ServerMessage[]): string | undefined {
  if (requestId === undefined) return undefined;
  const reply = plane?.history().find((message): message is Extract<ServerMessage, { type: "error" }> => message.type === "error"
    && message.requestId === requestId && (
      message.code === "validation-failed"
      || message.code === "machine-not-connected"
      || (message.code === "spawn-failed" && message.daemonCode !== undefined
        && (AGENT_CLI_START_REFUSAL_CODES.has(message.daemonCode)
          || message.daemonCode === GEMINI_REFUSED_FAILURE
          || message.daemonCode === GEMINI_MODEL_MISMATCH_FAILURE
          || message.daemonCode === GATEWAY_UNREACHABLE_FAILURE))
    ));
  if (reply !== undefined) evidence.push(reply);
  return reply?.message;
}

// A failed check keeps every input reading of its agent, so a run on a real machine shows how it moved.
function readingsOf(plane: PlaneConnection, target: Target, kept: readonly ServerMessage[]): AgentStateMessage[] {
  return plane.history().filter((message): message is AgentStateMessage => message.type === "agent.state"
    && message.nodeId === target.nodeId && message.occurrenceId === target.occurrenceId && !kept.includes(message));
}

async function response(plane: PlaneConnection, requestId: string, signal: AbortSignal): Promise<ServerMessage> {
  return plane.waitFor((message) => "requestId" in message && message.requestId === requestId ? message : undefined, signal);
}

export function currentTarget(plane: PlaneConnection, target: Target): Target {
  const history = plane.history();
  const outage = history.findLastIndex(message => message.type === "agent.feed.status"
    && message.nodeId === target.nodeId && message.status === "feed-unavailable");
  const departed = history.slice(0, outage).findLast((message): message is AgentStateMessage => message.type === "agent.state"
    && message.nodeId === target.nodeId && message.agentId === target.agentId && message.paneId === target.paneId
    && message.sessionId === target.sessionId)?.occurrenceId;
  const resumed = target.sessionId === null || outage < 0 ? undefined : history.findLast((message, index): message is AgentStateMessage =>
    index > outage && message.type === "agent.state" && message.nodeId === target.nodeId && message.agentId === target.agentId
    && message.paneId === target.paneId && message.sessionId === target.sessionId && message.occurrenceId !== departed);
  if (resumed !== undefined) return targetOf({ ...resumed, nodeId: target.nodeId });
  const latest = history.findLast((message): message is AgentStateMessage =>
    message.type === "agent.state" && sameTarget(message, target) && message.sessionId !== null);
  return latest === undefined ? target : { ...target, sessionId: latest.sessionId };
}

async function observeKill(plane: PlaneConnection, target: Target, progress: KillProgress, signal: AbortSignal,
  stage: (value: Stage) => void, evidence: ServerMessage[]): Promise<void> {
  const request = progress.request;
  if (request === undefined) throw new Error("No kill was sent.");
  if (!progress.accepted) {
    const ack = await response(plane, request.id, signal);
    evidence.push(safeRefusal(ack));
    const liveSession = currentTarget(plane, target).sessionId;
    if (ack.type !== "agent.kill.ack" || !sameTarget(ack, target)
      || (ack.sessionId !== request.sessionId && ack.sessionId !== liveSession) || ack.daemonResult !== "accepted") {
      const detail = ack.type === "error" ? `${ack.code}: ${safeMessage(ack.message)}` : "Kill was refused or unconfirmed.";
      throw new KillRefusedError(ack.type === "error" ? ack.code : "kill-failed", `Kill was refused or unconfirmed. ${detail}`,
        ack.type === "error" && ack.daemonCode === FEED_LOST_BEFORE_KILL_WRITE);
    }
    progress.accepted = true;
  }
  stage("gone");
  const gone = await plane.waitFor((message) => {
    if (message.type === "agent.kill.stalled" && message.requestId === request.id) throw new Error("Agent departure was not confirmed.");
    if (message.type !== "agent.gone" || !sameTarget(message, target)) return undefined;
    const liveSession = currentTarget(plane, target).sessionId;
    return message.sessionId === liveSession || (request.occurrenceOnly && message.sessionId === null) ? message : undefined;
  }, signal, request.fromIndex);
  evidence.push(gone);
}

function safeMessage(message: string): string {
  return redactSecrets(redactCommandText(message)).text;
}

function safeRefusal(message: ServerMessage): ServerMessage {
  return message.type === "error" ? { ...message, message: safeMessage(message.message) } : message;
}

async function releaseKillLease(plane: PlaneConnection, target: Target, lease: TrackedLease, signal: AbortSignal,
  evidence: ServerMessage[], note: (message: string) => void): Promise<void> {
  try {
    const closed = plane.closedError();
    if (closed !== undefined) throw closed;
    const requestId = `check-release-${randomUUID()}`;
    plane.send({ type: "lease.release", requestId, nodeId: target.nodeId, epoch: lease.epoch,
      ...(lease.kind === "occurrence" ? { occurrenceId: lease.occurrenceId } : { sessionId: lease.sessionId }) });
    const reply = await response(plane, requestId, signal);
    if (reply.type !== "lease.released") {
      evidence.push(reply);
      throw new Error(reply.type === "error" ? `${reply.code}: ${reply.message}` : `Unexpected ${reply.type}`);
    }
  } catch (error) { note(`Lease release unconfirmed: ${error instanceof Error ? error.message : "Unknown failure"}`); }
}

async function waitForMachine(plane: PlaneConnection, target: Target, signal: AbortSignal,
  wait: Wait, refusal?: string): Promise<void> {
  try { signal.throwIfAborted(); await wait(signal, target.nodeId); }
  catch (error) {
    if (!signal.aborted) throw error;
    const failure = disconnectedFailure(plane, target, refusal);
    failure.cause = error; throw failure;
  }
}

async function claimKillLease(plane: PlaneConnection, target: Target, signal: AbortSignal, evidence: ServerMessage[],
  wait: Wait): Promise<{ live: Target; claimFrom: number; grant: ServerMessage }> {
  let refusal: string | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const live = currentTarget(plane, target);
      const requestId = `check-lease-${randomUUID()}`;
      const claimFrom = plane.history().length;
      const key = live.sessionId === null ? { occurrenceId: live.occurrenceId } : { sessionId: live.sessionId };
      plane.send({ type: "lease.claim", requestId, nodeId: live.nodeId, ...key });
      const grant = await response(plane, requestId, signal);
      if (grant.type !== "error" || !OFFLINE_CODES.has(grant.code)) { await wait(signal, null); return { live, claimFrom, grant }; }
      refusal = grant.message;
      evidence.push(safeRefusal(grant));
      await waitForMachine(plane, target, signal, wait, refusal);
    }
  } catch (error) {
    if (!signal.aborted || refusal === undefined || error instanceof SetupCheckFailure) throw error;
    const failure = disconnectedFailure(plane, target, refusal);
    failure.cause = error;
    throw failure;
  }
}

function retryableKillRefusal(error: unknown): boolean {
  return error instanceof KillRefusedError && (OFFLINE_CODES.has(error.code)
    || (error.feedLostBeforeWrite && (error.code === "target-not-found" || error.code === "no-lease")));
}

async function killAndObserve(plane: PlaneConnection, target: Target, progress: KillProgress, signal: AbortSignal,
  stage: (value: Stage) => void, evidence: ServerMessage[], note: (message: string) => void,
  wait: Wait): Promise<void> {
  const retryWithSession = async (error: unknown, initial: TrackedLease | undefined, fromIndex: number): Promise<boolean> => {
    const attempted = progress.request;
    const after = currentTarget(plane, target);
    if (!(error instanceof KillRefusedError) || progress.accepted || progress.retried === true || signal.aborted
      || plane.closedError() !== undefined || attempted === undefined || after.sessionId === null || after.sessionId === attempted.sessionId) {
      return false;
    }
    progress.retried = true;
    delete progress.request;
    const staleNotes: string[] = [];
    if (initial !== undefined) {
      const stale = trackTransferredLease(plane, after.nodeId, fromIndex, initial);
      await releaseKillLease(plane, after, stale, signal, evidence, (message) => { staleNotes.push(message); });
    }
    try {
      await killAndObserve(plane, after, progress, signal, stage, evidence, note, wait);
      return true;
    } catch (retryError) {
      for (const staleNote of staleNotes) note(staleNote);
      throw retryError;
    }
  };
  if (progress.request !== undefined) {
    try { await observeKill(plane, target, progress, signal, stage, evidence); }
    catch (error) { if (!await retryWithSession(error, undefined, 0)) throw error; }
    return;
  }
  stage("kill");
  const { live, claimFrom, grant } = await claimKillLease(plane, target, signal, evidence, wait);
  const owner = plane.history().find((message) => message.type === "hello.ack")?.ownerId;
  if (grant.type !== "lease.granted" || grant.nodeId !== live.nodeId || grant.ownerId !== owner
    || (live.sessionId === null ? !("occurrenceId" in grant) || grant.occurrenceId !== live.occurrenceId
      : !("sessionId" in grant) || grant.sessionId !== live.sessionId)) {
    evidence.push(safeRefusal(grant));
    if (grant.type === "error") throw new SetupCheckFailure("uncertain", grant.code, `Kill lease not granted: ${grant.code}: ${safeMessage(grant.message)}`);
    if (grant.type === "lease.rejected") throw new SetupCheckFailure("uncertain", grant.reason, `Kill lease not granted: ${grant.reason}`);
    throw new Error("Kill lease not granted for this agent.");
  }
  const initialLease: TrackedLease = "sessionId" in grant
    ? { kind: "session", sessionId: grant.sessionId, epoch: grant.epoch, ownerId: owner }
    : { kind: "occurrence", occurrenceId: grant.occurrenceId, epoch: grant.epoch, ownerId: owner };
  const lease = () => trackTransferredLease(plane, live.nodeId, claimFrom, initialLease);
  try {
    signal.throwIfAborted();
    const active = lease();
    const current = currentTarget(plane, live);
    const killSessionId = active.kind === "session"
      ? active.sessionId
      : occurrenceLeaseKey(live.nodeId, active.occurrenceId).sessionId;
    progress.request = { id: `check-kill-${randomUUID()}`, fromIndex: plane.history().length, sessionId: killSessionId,
      occurrenceOnly: active.kind === "occurrence" };
    plane.send({ type: "agent.kill", requestId: progress.request.id, ...current, sessionId: killSessionId, epoch: active.epoch });
    await observeKill(plane, current, progress, signal, stage, evidence);
  } catch (error) {
    if (retryableKillRefusal(error)) {
      delete progress.request;
      await waitForMachine(plane, live, signal, wait);
      await killAndObserve(plane, target, progress, signal, stage, evidence, note, wait);
      return;
    }
    if (await retryWithSession(error, initialLease, claimFrom)) return;
    // Only without agent.gone: departure ends the lease, and closing the plane drops any it leaves held.
    await releaseKillLease(plane, live, lease(), signal, evidence, note);
    throw error;
  }
}

/** A check stopped between its spawn and the answer still owes that agent a kill. */
async function lateSpawnedTarget(plane: PlaneConnection, requestId: string | undefined, input: PlaneAgentCheckInput, name: string,
  owed: boolean, signal: () => AbortSignal): Promise<Target | undefined> {
  // With no answer in time the target stays unknown, and the cleanup says so.
  if (owed) await plane.waitFor(message => "requestId" in message && message.requestId === requestId && message.type !== "agent.spawn.delivered"
    ? true : undefined, signal()).catch((error: unknown) => error);
  return spawnedTarget(plane, requestId, input, name);
}

type CleanupResult = { kind: "gone" | "not-needed" } | { kind: "unconfirmed"; error?: unknown };

function recordDeparture(evidence: ServerMessage[], message: ServerMessage): void {
  if (!evidence.includes(message)) evidence.push(message);
}

function cleanupFailure(result: CleanupResult, prior: unknown): unknown {
  return result.kind === "unconfirmed" && result.error instanceof SetupCheckFailure && result.error.code === "machine-not-connected"
    ? result.error : prior;
}

async function cleanupFailedCheck(plane: PlaneConnection | undefined, target: Target | undefined, spawned: boolean,
  refused: boolean, kill: KillProgress, signal: () => AbortSignal, evidence: ServerMessage[], note: (message: string) => void,
  wait: Wait): Promise<CleanupResult> {
  if (refused) {
    note("No agent was started.");
    return { kind: "not-needed" };
  }
  if (!spawned) {
    note("No spawn was sent; no kill was needed.");
    return { kind: "not-needed" };
  }
  if (plane === undefined || target === undefined) {
    note("No kill attempted: spawned identity is unavailable.");
    return { kind: "unconfirmed" };
  }
  const ended = (message: ServerMessage): boolean => {
    if (message.type !== "agent.gone") return false;
    return message.reason === "pane-closed" && sameTarget(message, currentTarget(plane, target));
  };
  const departure = () => plane.history().find(ended);
  const alreadyGone = departure();
  if (alreadyGone !== undefined) {
    recordDeparture(evidence, alreadyGone);
    return { kind: "gone" };
  }
  const stop = new AbortController();
  const cleanupSignal = AbortSignal.any([signal(), stop.signal]);
  const killing = killAndObserve(plane, target, kill, cleanupSignal, () => undefined, evidence, note, wait)
    .then(() => ({ kind: "killed" as const }), (error: unknown) => ({ kind: "failed" as const, error }));
  const watching = plane.waitFor(message => ended(message) ? message : undefined, cleanupSignal)
    .then(message => ({ kind: "reported" as const, message }),
    (error: unknown) => ({ kind: "watch-failed" as const, error }));
  try {
    const first = await Promise.race([watching, killing]);
    let outcome = first.kind === "watch-failed" ? await killing : first;
    if (outcome.kind === "reported") {
      if (kill.request === undefined) {
        stop.abort();
        await killing;
        recordDeparture(evidence, outcome.message);
        return { kind: "gone" };
      }
      outcome = await killing;
    }
    if (outcome.kind === "failed") throw outcome.error;
    return { kind: "gone" };
  } catch (error) {
    const gone = departure();
    if (gone !== undefined) {
      stop.abort();
      await killing;
      recordDeparture(evidence, gone);
      return { kind: "gone" };
    }
    note(error instanceof Error ? error.message : "Cleanup unconfirmed.");
    return { kind: "unconfirmed", error };
  } finally {
    stop.abort();
  }
}

function recordReplyPage(page: ServerMessage, target: Target, marker: string, evidence: ServerMessage[]): boolean {
  if (page.type !== "transcript.page" || page.nodeId !== target.nodeId || page.sessionId !== target.sessionId) {
    evidence.push(page);
    throw new Error(`Cannot read this agent's reply: reply read answered ${page.type}.`);
  }
  const matches = page.items.filter((item) => item.kind === "agent" && !item.abandoned && !item.clip.clipped
    && (item.text === marker || (marker === "READY" && item.text.trim() === marker)));
  if (matches.length > 0) evidence.push(page);
  if (matches.length > 1) throw new Error("Multiple assistant replies matched the marker.");
  return matches.length === 1;
}

function requireAgentPresent(plane: PlaneConnection, target: Target): void {
  if (plane.history().some(message => message.type === "agent.gone" && sameTarget(message, currentTarget(plane, target)))) throw new Error("Agent exited before replying.");
}

/** One page before `cursor`, turned round to oldest first: the reader serves it newest first. */
async function readPage(plane: PlaneConnection, target: Target & { sessionId: string }, kind: SetupFinalAgent,
  cursor: string | undefined, signal: AbortSignal): Promise<ServerMessage> {
  const requestId = `check-reply-${randomUUID()}`;
  plane.send({ type: "transcript.read", requestId, nodeId: target.nodeId, sessionId: target.sessionId, vendor: kind, direction: "before", limit: 20,
    ...(cursor === undefined ? {} : { cursor }) });
  const page = await plane.waitFor(message => {
    if (message.type === "agent.gone" && sameTarget(message, currentTarget(plane, target))) throw new Error("Agent exited before replying.");
    return "requestId" in message && message.requestId === requestId ? message : undefined;
  }, signal);
  return page.type === "transcript.page" ? { ...page, items: [...page.items].reverse() } : page;
}

// A read refusal does not confirm output; only the sidecar's transient read failures are retried.
function transientRead(page: ServerMessage): boolean {
  return page.type === "error" && (page.code === "too-soon" || OFFLINE_CODES.has(page.code));
}

// A machine that dropped off keeps the plane's code, so the caller can tell it from a reply that never came.
function readRefusal(page: Extract<ServerMessage, { type: "error" }>): Error {
  const reason = `Cannot read this agent's reply: reply read answered error ${page.code}: ${page.message}`;
  return new Error(reason);
}

const PROMPT_SEARCH_PAGES = 10;

/** Every row after the check's own prompt, read back as far as its oldest copy. */
async function rowsSincePrompt(plane: PlaneConnection, target: Target, kind: SetupFinalAgent, marker: string, newest: ServerMessage,
  signal: AbortSignal, wait: Wait, evidence: ServerMessage[]): Promise<TranscriptPageMessage["items"]> {
  if (newest.type !== "transcript.page" || target.sessionId === null) throw new Error("Agent has no session.");
  const session = { ...target, sessionId: target.sessionId };
  let rows = newest.items;
  for (let pages = 1, last = newest; !last.reachedEnd && pages < PROMPT_SEARCH_PAGES;) {
    const older = await readPage(plane, session, kind, last.cursor, signal);
    if (transientRead(older)) {
      if (older.type === "error" && OFFLINE_CODES.has(older.code)) {
        await waitForMachine(plane, target, signal, wait, older.message);
      } else await wait(signal);
      continue;
    }
    evidence.push(older);
    await wait(signal, null);
    if (older.type === "error") throw readRefusal(older);
    if (older.type !== "transcript.page") throw new Error(`Cannot read this agent's reply: reply read answered ${older.type}.`);
    rows = [...older.items, ...rows];
    last = older;
    pages += 1;
  }
  const asked = rows.findIndex(item => item.kind === "you" && item.text.includes(marker));
  if (asked < 0) throw new SetupCheckFailure("uncertain", "prompt-not-found", "The check's own prompt is not in the transcript.");
  return rows.slice(asked + 1);
}

function disconnectedFailure(plane: PlaneConnection, target: Target, refusal?: string): SetupCheckFailure {
  const agent = plane.history().findLast(message => (message.type === "agent.state" || message.type === "agent.spawned") && sameTarget(message, target));
  const name = agent !== undefined && (agent.type === "agent.state" || agent.type === "agent.spawned") ? agent.name : target.agentId;
  const detail = refusal?.includes("could not be identified after the reconnect") === true
    ? refusal : `Machine ${target.nodeId} is not connected.`;
  return new SetupCheckFailure("uncertain", "machine-not-connected", `${detail} ${name} may still be running.`);
}

export function replyReadFailure(error: unknown, signal: AbortSignal, lastError: string | undefined, disconnected: boolean,
  plane: PlaneConnection, target: Target): unknown {
  if (signal.aborted && disconnected) {
    const failure = disconnectedFailure(plane, target, lastError?.replace(/^error [^:]+: /u, ""));
    failure.cause = error;
    return failure;
  }
  if (signal.aborted && lastError !== undefined) return new Error(`${error instanceof Error ? error.message : "Reply deadline expired"}; last reply read answered ${lastError}`, { cause: error });
  return error;
}

async function readReply(plane: PlaneConnection, target: Target, kind: SetupFinalAgent, marker: string,
  signal: AbortSignal, wait: Wait, evidence: ServerMessage[]): Promise<ServerMessage> {
  if (target.sessionId === null) throw new Error("Agent has no session.");
  let lastError: string | undefined;
  let disconnected = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      requireAgentPresent(plane, target);
      const page = await readPage(plane, { ...target, sessionId: target.sessionId }, kind, undefined, signal);
      if (page.type === "error") evidence.push(page);
      const matched = page.type !== "error" && recordReplyPage(page, target, marker, evidence);
      signal.throwIfAborted();
      requireAgentPresent(plane, target);
      if (page.type === "error") {
        const detail = `error ${page.code}: ${page.message}`;
        if (!transientRead(page)) throw readRefusal(page);
        lastError = detail;
        disconnected = OFFLINE_CODES.has(page.code);
        if (disconnected) { await waitForMachine(plane, target, signal, wait, page.message); continue; }
      } else {
        disconnected = false;
      }
      await wait(signal, null);
      if (matched) return page;
      await wait(signal);
    }
  } catch (error) {
    throw replyReadFailure(error, signal, lastError, disconnected, plane, target);
  }
}

async function waitForBriefInput(plane: PlaneConnection, target: Target, fromIndex: number, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const reading = await plane.waitFor(message => {
      if (!sameTarget(message, currentTarget(plane, target))) return undefined;
      if (message.type === "agent.gone") throw new Error("Agent exited before replying.");
      if (message.type !== "agent.state") return undefined;
      if (message.sessionId !== target.sessionId) throw new Error("Agent session changed after its brief.");
      return message.state !== "running" && message.state !== "unknown" && message.state !== "blocked" && message.state !== "question" ? message : undefined;
    }, signal, fromIndex);
    const history = plane.history();
    // Recheck the batch so an older waiting reading cannot hide a later running or unknown one.
    if (history.findLast(message => (message.type === "agent.state" || message.type === "agent.gone")
      && sameTarget(message, currentTarget(plane, target))) !== reading) {
      fromIndex = history.indexOf(reading) + 1;
      continue;
    }
    if (reading.state !== "waiting") throw new Error(`Agent cannot accept a marker after its brief (${reading.state}).`);
    return;
  }
}

async function readBriefReply(plane: PlaneConnection, target: Target, kind: PlaneAgentCheckInput["kind"],
  submission: BriefSubmission | undefined, signal: AbortSignal, runtime: Runtime, wait: Wait, evidence: ServerMessage[], onAnswer: () => void): Promise<Target> {
  if (submission === undefined) throw new Error("Initial brief submission is unconfirmed.");
  if (submission.sessionId !== null && target.sessionId !== submission.sessionId) throw new Error("Initial brief session changed.");
  // Prompt acceptance proves submission, but Codex queues another prompt until the brief's turn finishes.
  const briefPause = runtime.pause ?? ((waitSignal: AbortSignal) => pause(500, undefined, { signal: waitSignal }));
  await readReply(plane, target, kind, "READY", signal,
    (waitSignal, machine) => machine === undefined ? briefPause(waitSignal) : wait(waitSignal, machine), evidence);
  onAnswer();
  const sessionIndex = submission.sessionId !== null ? -1 : plane.history().findIndex((message, index) =>
    index >= submission.fromIndex && message.type === "agent.state" && sameTarget(message, target) && message.sessionId === target.sessionId);
  await waitForBriefInput(plane, target, Math.max(submission.fromIndex, sessionIndex), signal);
  return currentTarget(plane, target);
}

// Herdr accepts agent names of at most 32 characters; the full nonce stays in the reply marker.
export function planeAgentCheckName(nonce: string): string {
  return `${setupCheckAgentNamePrefix}${createHash("sha256").update(nonce).digest("hex").slice(0, 20)}`;
}

async function captureFailedPromptScreen(plane: PlaneConnection, target: Target,
  evidence: ServerMessage[], cleanupSignal?: AbortSignal): Promise<string | undefined> {
  // Leave 30 seconds for cleanup within the parent's 35-second cancellation grace.
  const readFrom = plane.history().length;
  try {
    cleanupSignal?.throwIfAborted();
    const screenSignal = AbortSignal.timeout(2_000);
    await readSetupPlaneAgent(plane, target, cleanupSignal === undefined ? screenSignal : AbortSignal.any([screenSignal, cleanupSignal]));
  }
  catch (error) { return error instanceof Error ? error.message : "Screen read failed."; }
  finally {
    evidence.push(...plane.history().slice(readFrom).filter(message => "requestId" in message && message.requestId === "setup-check-read"));
  }
  return undefined;
}

function briefScreenKind(screenEvidence: readonly ServerMessage[], failure: string | undefined): NonNullable<PlaneAgentCheckResult["screenKind"]> {
  if (failure !== undefined) return "unreadable";
  const screen = screenEvidence.findLast(message => message.type === "pane.recent");
  if (screen?.type !== "pane.recent") return "unreadable";
  return startupClassifiers.find(classifier => classifier.matches(stripVTControlCharacters(screen.text)))?.code ?? "unrecognized";
}

// The daemon's blocked reaches the plane as one of these three, by what the sidecar's screen read made of it.
function waitsOnScreen(message: AgentStateMessage): boolean {
  return message.state === "blocked" || message.state === "question" || message.unknownReason === "screen-unparsed";
}

// Counts only while the check knows the agent it must close and can still see it waiting.
function watchForBlock(plane: PlaneConnection, machine: string, name: string, spawnId: () => string | undefined,
  clock: ToolClock): { signal: AbortSignal; stop: () => void } {
  const blocked = new AbortController();
  const stopped = new AbortController();
  let timer: unknown;
  let agentId: string | undefined;
  let waits = false;
  const disarm = (): void => { if (timer !== undefined) clock.clear(timer); timer = undefined; };
  void plane.waitFor((message) => {
    if (message.type === "agent.spawned" && message.requestId === spawnId() && message.nodeId === machine && message.name === name) agentId = message.agentId;
    else if (message.type === "agent.state" && message.nodeId === machine && message.name === name) waits = waitsOnScreen(message);
    // A lost feed drops the machine's agents; the sidecar publishes them again when it returns.
    else if (message.type === "agent.feed.status" && message.nodeId === machine && message.status === "feed-unavailable") waits = false;
    else if (message.type === "agent.gone" && message.agentId === agentId) waits = false;
    else return undefined;
    if (agentId !== undefined && waits) timer ??= clock.set(() => blocked.abort(), INPUT_READING_WAIT_MILLISECONDS);
    else disarm();
    return undefined;
    // It only ever rejects: on stop, or on a lost connection, which the running stage reports itself.
  }, stopped.signal).catch((error: unknown) => { disarm(); return error; });
  return { signal: blocked.signal, stop: () => { disarm(); stopped.abort(); } };
}

function usageReset(kind: PlaneAgentCheckInput["kind"], evidence: readonly ServerMessage[]): string | undefined {
  const screen = evidence.findLast((message) => message.type === "pane.recent");
  const reset = kind === "claude" && screen?.type === "pane.recent" ? limitResetTime(stripVTControlCharacters(screen.text)) : undefined;
  return reset;
}

function blockedReason(kind: PlaneAgentCheckInput["kind"], evidence: readonly ServerMessage[]): string {
  const reset = usageReset(kind, evidence);
  return reset === undefined ? "the agent waits for an answer on its screen"
    : `Claude Code has reached its usage limit; it resets ${reset}`;
}

async function gatherFailure(plane: PlaneConnection, target: Target, stage: Stage, kind: PlaneAgentCheckInput["kind"],
  blocked: boolean, expired: boolean, failure: unknown, reason: string, evidence: ServerMessage[], cleanupSignal: () => AbortSignal): Promise<{
    reason: string; screenReadReason: string | undefined; screenKind: PlaneAgentCheckResult["screenKind"]; atLimit: boolean;
  }> {
  evidence.push(...readingsOf(plane, target, evidence));
  const reportLimit = failure instanceof SetupCheckFailure && failure.code === "agent-time-limit";
  if (expired && stage !== "brief" && (stage === "prompt" || stage === "reply" || blocked)) {
    return await gatherBriefFailure(plane, target, kind, blocked, expired, reportLimit, reason, cleanupSignal());
  }
  if (stage === "brief") return await gatherBriefFailure(plane, target, kind, blocked, expired, reportLimit, reason, expired ? cleanupSignal() : undefined);
  if (stage === "prompt") evidence.push(...plane.history().filter(message => "requestId" in message && message.requestId === "setup-check-prompt"));
  const screenReadReason = stage === "prompt" || blocked ? await captureFailedPromptScreen(plane, target, evidence) : undefined;
  const found = blocked ? blockedReason(kind, evidence) : reason;
  return { reason: stage === "prompt" ? `${found}; do not resend.` : found, screenReadReason, screenKind: undefined,
    atLimit: blocked && usageReset(kind, evidence) !== undefined };
}

async function gatherBriefFailure(plane: PlaneConnection, target: Target, kind: SetupFinalAgent, blocked: boolean,
  expired: boolean, reportLimit: boolean, reason: string, cleanupSignal?: AbortSignal): Promise<{ reason: string; screenReadReason: string | undefined;
    screenKind: PlaneAgentCheckResult["screenKind"]; atLimit: boolean }> {
  if (kind !== "gemini" && !blocked && !expired) return { reason, screenReadReason: undefined, screenKind: undefined, atLimit: false };
  const screenEvidence: ServerMessage[] = [];
  const failure = await captureFailedPromptScreen(plane, target, screenEvidence, cleanupSignal);
  const atLimit = (blocked || reportLimit) && usageReset(kind, screenEvidence) !== undefined;
  return { reason: blocked || atLimit ? blockedReason(kind, screenEvidence) : reason,
    screenReadReason: failure === undefined ? undefined : "Screen read failed",
    screenKind: briefScreenKind(screenEvidence, failure), atLimit };
}

type Fault = { fault: SetupCheckFault; code: string };

/** The code of a failure nothing more exact names. */
export function fallbackCode(signal: AbortSignal, connectionLost: boolean, otherwise: string): string {
  if (signal.aborted) return (signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError" ? "time-limit" : "interrupted";
  return connectionLost ? "connection-lost" : otherwise;
}

function checkPrompt(input: PlaneAgentCheckInput, marker: string): string {
  return input.tool === true
    ? `Call the ${SETUP_CHECK_CORPUS_TOOL} tool of the cairn-corpus server once and use no other tool. Then reply with exactly ${marker}.`
    : `Reply with exactly ${marker}. Do not use tools.`;
}

async function requireTool(input: PlaneAgentCheckInput, ...read: Parameters<typeof rowsSincePrompt>): Promise<void> {
  if (input.tool === true) requireToolAnswer(await rowsSincePrompt(...read));
}

function checkFault(failed: boolean, cleanup: PlaneAgentCheckResult["cleanup"], thrown: unknown, atLimit: boolean,
  history: readonly ServerMessage[], spawnRequestId: string | undefined, fallback: string): Fault | undefined {
  if (!failed && cleanup !== "unconfirmed") return undefined;
  let found: Fault = { fault: "uncertain", code: fallback };
  if (thrown instanceof SetupCheckFailure && !(atLimit && thrown.code === "agent-time-limit")) found = { fault: thrown.fault, code: thrown.code };
  else if (atLimit) found = { fault: "outside", code: "usage-limit" };
  else found = startRefusalFault(history, spawnRequestId) ?? found;
  // An agent that may still be running leaves the whole answer open.
  return cleanup === "unconfirmed" ? { ...found, fault: "uncertain" } : found;
}

type DeadlineConnection = "host" | "machine" | "connected";

function deadlineConnection(plane: PlaneConnection | undefined, machine: string): DeadlineConnection {
  if (plane === undefined || plane.closedError() !== undefined) return "host";
  const status = plane.history().findLast(message => message.type === "agent.feed.status" && message.nodeId === machine);
  return status?.type === "agent.feed.status" && status.status === "feed-unavailable" ? "machine" : "connected";
}

function deadlineReason(kind: SetupFinalAgent, stage: Stage, briefAnswered: boolean): string {
  const label = kind === "claude" ? "Claude Code" : kind === "codex" ? "Codex" : "Gemini";
  const reason = stage === "brief" ? briefAnswered ? "answered but didn't become ready for the next question" : "started but didn't answer"
    : stage === "start" ? "did not start in time" : stage === "prompt" ? "did not accept the question in time"
    : stage === "reply" ? "did not answer the question in time" : "did not close in time";
  return `${label} ${reason}${stage === "brief" && !briefAnswered ? ` (${CHECK_AGENT_MODELS[kind].model})` : ""}`;
}

function agentDeadlineFailure(error: unknown, expired: boolean, parentAborted: boolean, kind: SetupFinalAgent, stage: Stage,
  briefAnswered: boolean, connection: DeadlineConnection): unknown {
  if (!expired || parentAborted) return error;
  if (connection === "host") return Object.assign(new SetupCheckFailure("uncertain", "connection-lost", "The host is not connected."), { cause: error });
  if (connection === "machine") return Object.assign(new SetupCheckFailure("uncertain", "machine-not-connected", "The machine is not connected."), { cause: error });
  if (error instanceof SetupCheckFailure) return error;
  return Object.assign(new SetupCheckFailure("uncertain", "agent-time-limit", deadlineReason(kind, stage, briefAnswered)), { cause: error });
}

function screenKindOf(screenKind: PlaneAgentCheckResult["screenKind"]): Pick<PlaneAgentCheckResult, "screenKind"> {
  return screenKind === undefined ? {} : { screenKind };
}

export async function checkPlaneAgent(input: PlaneAgentCheckInput, environment: NodeJS.ProcessEnv = process.env,
  runtime: Runtime): Promise<PlaneAgentCheckResult> {
  let stage: Stage = "start";
  let target: Target | undefined;
  let plane: PlaneConnection | undefined;
  let spawned = false;
  let spawnRequestId: string | undefined;
  let briefSubmission: BriefSubmission | undefined;
  let briefAnswered = false;
  let proofComplete = false;
  const kill: KillProgress = { accepted: false };
  let cleanup: PlaneAgentCheckResult["cleanup"] = "not-needed";
  let reason: string | undefined;
  let screenReadReason: string | undefined;
  let screenKind: PlaneAgentCheckResult["screenKind"];
  const cleanupNotes: string[] = [];
  let thrown: unknown;
  let fault: Fault | undefined;
  let atLimit = false;
  const noteCleanup = (message: string): void => { cleanupNotes.push(message); };
  const evidence: ServerMessage[] = [];
  const nonce = (runtime.nonce ?? randomUUID)();
  const name = planeAgentCheckName(nonce);
  const marker = `CAIRN_CHECK_${nonce}`;
  const parentSignal = runtime.signal ?? AbortSignal.timeout(300_000);
  const deadline = new AbortController();
  const agentClock = runtime.agentClock ?? SYSTEM_TOOL_CLOCK;
  let limitConnection: DeadlineConnection = "connected";
  const expire = (): void => { limitConnection = deadlineConnection(plane, input.machine); deadline.abort(); };
  let deadlineTimer = agentClock.set(expire, SETUP_AGENT_CHECK_LIMIT_MS);
  const signal = AbortSignal.any([parentSignal, deadline.signal]);
  const pauseWait = runtime.pause ?? ((waitSignal: AbortSignal) => pause(500, undefined, { signal: waitSignal }));
  let waitingSince: number | undefined;
  let lastProgress = -1;
  let cleaning = false;
  const wait: Wait = (waitSignal, machine) => {
    if (machine === null) { waitingSince = undefined; lastProgress = -1; return Promise.resolve(); }
    if (machine !== undefined) {
      const now = (runtime.progressClock ?? performance.now.bind(performance))();
      waitingSince ??= now;
      const seconds = Math.floor((now - waitingSince) / 1_000);
      if (lastProgress < 0 || seconds - lastProgress >= 2) {
        try { runtime.waitProgress?.(`Waiting for ${machine} during ${cleaning ? "cleanup" : stage}`, seconds); } catch { /* Progress is advisory. */ }
        lastProgress = seconds;
      }
    }
    return pauseWait(waitSignal);
  };
  const setStage = (value: Stage): void => { stage = value; waitingSince = undefined; lastProgress = -1; };
  let block: ReturnType<typeof watchForBlock> | undefined;
  try {
    signal.throwIfAborted();
    if (!input.machine.trim() || !(SETUP_FINAL_AGENTS as readonly string[]).includes(input.kind) || !input.workingDirectory.trim()) throw new Error("Machine, kind and working directory are required.");
    const endpoint = await runtime.loadEndpoint(environment);
    plane = await (runtime.openPlane ?? openPlaneConnection)(endpoint, signal);
    const connection = plane;
    block = watchForBlock(connection, input.machine, name, () => spawnRequestId, runtime.blockedClock ?? SYSTEM_TOOL_CLOCK);
    const waiting = AbortSignal.any([signal, block.signal]);
    const shared: PlaneConnection = { ...connection, close: () => undefined, send: (message) => {
      if (message.type === "agent.spawn") { spawned = true; spawnRequestId = message.requestId; cleanup = "unconfirmed"; }
      if ((message.type === "session.prompt" || message.type === "occurrence.keys") && message.requestId.startsWith("lane-start-brief")) {
        briefSubmission = { fromIndex: connection.history().length, sessionId: "sessionId" in message ? message.sessionId : null };
      }
      connection.send(message);
    } };
    await startSetupPlaneAgent(shared, { ...input, name }, waiting, runtime.inputWaitSignal, runtime.promptStallClock);
    const state = connection.history().findLast((message): message is AgentStateMessage => message.type === "agent.state"
      && message.nodeId === input.machine && message.name === name && message.sessionId !== null);
    const start = connection.history().findLast((message) => message.type === "agent.spawned" && message.requestId === spawnRequestId && message.nodeId === input.machine && message.name === name);
    if (state === undefined || start?.type !== "agent.spawned" || !sameTarget(state, start)) throw new Error("Started agent identity is unconfirmed.");
    target = targetOf({ ...state, nodeId: input.machine });
    evidence.push(start, state);
    stage = "brief";
    target = await readBriefReply(connection, target, input.kind, briefSubmission, waiting, runtime, wait, evidence, () => { briefAnswered = true; });
    stage = "prompt";
    const unknownAt = unknownReadingIndex(connection, input.machine, target.occurrenceId);
    if (unknownAt !== undefined) {
      await waitForKnownInput(connection, input.machine, target.occurrenceId, unknownAt + 1,
        AbortSignal.any([waiting, (runtime.inputWaitSignal ?? (() => AbortSignal.timeout(INPUT_READING_WAIT_MILLISECONDS)))()]));
    }
    if (!await promptSetupPlaneAgent(connection, target, checkPrompt(input, marker), waiting)) throw new Error("Prompt was not confirmed");
    stage = "reply";
    const screenTarget = target;
    await readSetupPlaneAgent(connection, target, waiting, { target: () => currentTarget(connection, screenTarget),
      wait: refusal => waitForMachine(connection, screenTarget, waiting, wait, refusal.message) }).catch((error: unknown) => {
      if (error instanceof SetupCheckFailure && OFFLINE_CODES.has(error.code)) throw error;
      throw new Error("Cannot read the agent's terminal.", { cause: error });
    });
    await wait(waiting, null);
    const page = await readReply(connection, target, input.kind, marker, waiting, wait, evidence);
    target = currentTarget(connection, target);
    await requireTool(input, connection, target, input.kind, marker, page, waiting, wait, evidence);
    block.stop();
    proofComplete = true;
    agentClock.clear(deadlineTimer);
    deadlineTimer = agentClock.set(expire, SETUP_AGENT_CLEANUP_GRACE_MS);
    await killAndObserve(connection, target, kill, signal, setStage, evidence, noteCleanup, wait);
    cleanup = "gone";
  } catch (error) {
    thrown = agentDeadlineFailure(error, deadline.signal.aborted, parentSignal.aborted, input.kind, stage, briefAnswered, limitConnection);
    reason = thrown instanceof Error ? thrown.message : "Plane check failed.";
  }
  finally {
    block?.stop();
    const blocked = reason !== undefined && block?.signal.aborted === true;
    // One limit for the late answer and the kill: the caller ends this program soon after.
    let limit: AbortSignal | undefined;
    const cleanupSignal = (): AbortSignal => limit ??= proofComplete ? deadline.signal : (runtime.cleanupSignal ?? (() => AbortSignal.timeout(SETUP_AGENT_CLEANUP_GRACE_MS)))();
    if (plane !== undefined) target ??= await lateSpawnedTarget(plane, spawnRequestId, input, name, spawned && signal.aborted, cleanupSignal);
    if (plane !== undefined && target !== undefined && reason !== undefined) {
      ({ reason, screenReadReason, screenKind, atLimit } = await gatherFailure(plane, target, stage, input.kind, blocked, deadline.signal.aborted,
        thrown, reason, evidence, cleanupSignal));
    }
    const refusal = refusedStart(plane, spawnRequestId, evidence);
    // The sidecar's line leads with what to do, so it replaces the wrapped one.
    reason = deadline.signal.aborted && limitConnection !== "connected" ? reason : refusal ?? reason;
    if (reason !== undefined) {
      cleaning = true;
      waitingSince = undefined;
      lastProgress = -1;
      const result = await cleanupFailedCheck(plane, target, spawned, refusal !== undefined, kill,
        cleanupSignal, evidence, noteCleanup, wait);
      cleanup = result.kind;
      thrown = cleanupFailure(result, thrown);
    }
    fault = checkFault(reason !== undefined, cleanup, thrown, atLimit, plane?.history() ?? [], spawnRequestId,
      fallbackCode(signal, plane?.closedError() !== undefined, `${stage}-failed`));
    agentClock.clear(deadlineTimer);
    plane?.close();
  }
  return { ...input, name, ok: reason === undefined && cleanup === "gone", stage, cleanup, evidence, ...fault,
    ...(reason === undefined ? {} : { reason: `${input.machine} ${input.kind} ${stage}: ${reason}` }),
    ...screenKindOf(screenKind),
    ...(screenReadReason === undefined ? {} : { screenReadReason }),
    ...(cleanupNotes.length === 0 ? {} : { cleanupReason: cleanupNotes.join("; ") }), ...(target === undefined ? {} : { target }) };
}
