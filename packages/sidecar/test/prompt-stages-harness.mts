import type { PromptDeliveredMessage, ServerMessage } from "@cairn/contract";
import { readFile } from "node:fs/promises";
import { SessionInputHandler, type SessionActivitySource } from "../src/input/index.ts";
import { LeaseRegistry, occurrenceLeaseKey, type LeaseKey } from "../src/lease/index.ts";
import { SteppedClock, drainMicrotasks } from "./spawn-stages-harness.mts";

export const PROMPT_START_TIMEOUT_MS = 1_000;
export const PROMPT_POLL_INTERVAL_MS = 100;
export const PROMPT_TEXT = "summarize the open review threads";
export const PROMPT_REQUEST_ID = "prompt-stage-request";

const PROMPT_KEY: LeaseKey = { nodeId: "node-stage", sessionId: "session-stage" };
const PROMPT_OWNER_ID = "prompt-owner";

export type PromptRunOptions = Readonly<{
  readRecent?: () => Promise<string>;
  /** The session's record the feed already holds when the prompt starts watching; absent means none. */
  initialWorking?: boolean;
  /** Records the feed reports after the watch starts and before the write is issued. */
  beforeWrite?: readonly boolean[];
  refuseWrite?: boolean;
  prompt?: string;
  /** Aborted by the test to stand for the sending connection closing. */
  signal?: AbortSignal;
  /** Replaces the scripted feed, for runs against the real feed consumer. */
  activity?: SessionActivitySource;
  /** The spawn relay's mark on a lane's first brief. */
  kickoff?: true;
  /** The agent's fleet name; when set, the prompt names its occurrence as the CLI's does. */
  agentName?: string;
  /** What the feed says the named agent is; Claude unless a case says otherwise. */
  agentKind?: string;
  onSubmit?: () => void;
}>;

export type PromptRun = Readonly<{
  clock: SteppedClock;
  delivered: PromptDeliveredMessage[];
  /** Every frame in the order the browser would receive it, the final reply last once settled. */
  frames: ServerMessage[];
  settled: () => ServerMessage | undefined;
  finished: Promise<ServerMessage>;
  reportWorking: (working: boolean) => void;
  showPromptInPane: () => void;
  watchers: () => number;
  releaseLease: () => void;
}>;

/** A prompt handler whose daemon, pane and feed are scripted and whose waits run on a stepped clock. */
export async function startPromptRun(options: PromptRunOptions = {}): Promise<PromptRun> {
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  const clock = new SteppedClock();
  const prompt = options.prompt ?? PROMPT_TEXT;
  const leases = new LeaseRegistry({ ttlMs: 60_000, schedule: () => () => undefined });
  const claim = leases.claim(PROMPT_KEY, PROMPT_OWNER_ID, "prompt-stage-claim");
  if (claim.type !== "lease.granted") {
    throw new Error("the stage harness could not claim its lease");
  }
  let paneText = "earlier output";
  const listeners = new Set<(working: boolean) => void>();
  const activity: SessionActivitySource = {
    watchSession: (_nodeId, _sessionId, listener) => {
      listeners.add(listener);
      if (options.initialWorking !== undefined) {
        listener(options.initialWorking);
      }
      for (const working of options.beforeWrite ?? []) {
        listener(working);
      }
      return () => listeners.delete(listener);
    },
    watchAgent: () => () => undefined,
  };
  const handler = new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: "pane-stage" }) },
    occurrenceLocator: {
      locateOccurrence: () => ({ paneId: "pane-stage", agentId: "terminal-stage", sessionId: PROMPT_KEY.sessionId, name: options.agentName ?? "", agentKind: options.agentKind ?? "claude" }),
    },
    port: {
      sendText: () => Promise.resolve(),
      sendKeys: () => Promise.resolve(),
      submitPrompt: () => {
        options.onSubmit?.();
        return options.refuseWrite === true ? Promise.reject(new Error("daemon refused the prompt")) : Promise.resolve();
      },
    },
    observer: { readRecent: options.readRecent ?? (() => Promise.resolve(`${paneText}\n${composer}`)) },
    deliveryTimeoutMs: PROMPT_START_TIMEOUT_MS,
    pollIntervalMs: PROMPT_POLL_INTERVAL_MS,
    observationLines: 40,
    now: clock.clock,
    timer: clock.timer,
    activity: options.activity ?? activity,
  });
  const delivered: PromptDeliveredMessage[] = [];
  const frames: ServerMessage[] = [];
  let finalMessage: ServerMessage | undefined;
  const finished = handler.handleClientMessage(
    {
      type: "session.prompt",
      requestId: PROMPT_REQUEST_ID,
      nodeId: PROMPT_KEY.nodeId,
      sessionId: PROMPT_KEY.sessionId,
      epoch: claim.epoch,
      prompt,
      ...(options.agentName === undefined ? {} : { occurrenceId: "occurrence-stage" }),
    },
    PROMPT_OWNER_ID,
    undefined,
    (message) => {
      delivered.push(message);
      frames.push(message);
    },
    options.signal,
    undefined, undefined, undefined, undefined,
    options.kickoff === undefined ? {} : { kickoff: options.kickoff },
  ).then((message) => {
    finalMessage = message;
    frames.push(message);
    return message;
  });
  await drainMicrotasks();
  return {
    clock,
    delivered,
    frames,
    settled: () => finalMessage,
    finished,
    reportWorking: (working) => {
      for (const listener of [...listeners]) {
        listener(working);
      }
    },
    showPromptInPane: () => {
      paneText = `earlier output\n> ${prompt}`;
    },
    watchers: () => listeners.size,
    releaseLease: () => {
      leases.release(PROMPT_KEY, PROMPT_OWNER_ID, claim.epoch, "prompt-stage-release");
    },
  };
}

/** Steps the clock one poll at a time until the prompt settles or the deadline has passed. */
export async function runToDeadline(run: PromptRun): Promise<ServerMessage> {
  while (run.settled() === undefined && run.clock.nowMs < PROMPT_START_TIMEOUT_MS) {
    run.clock.advance(PROMPT_POLL_INTERVAL_MS);
    await drainMicrotasks();
  }
  return await run.finished;
}

export const OCCURRENCE_REQUEST_ID = "occurrence-prompt-stage-request";
export const OCCURRENCE_NODE_ID = "node-stage";
export const OCCURRENCE_AGENT_ID = "terminal-stage";
const OCCURRENCE_ID = "occurrence-stage";

export type OccurrenceSend = Readonly<{
  /** This request's frames in arrival order: keys.accepted, then the settlement. */
  frames: ServerMessage[];
  settlement: () => ServerMessage | undefined;
  finished: Promise<ServerMessage>;
}>;

export type OccurrenceHandlerRun = Readonly<{
  clock: SteppedClock;
  /** The prompt texts in the order the daemon was asked to write them. */
  writes: string[];
  send: (requestId: string, prompt: string, signal?: AbortSignal) => OccurrenceSend;
  reportWorking: (working: boolean) => void;
  watchers: () => number;
  releaseLease: () => void;
  /** Binds the agent's session: the owner's occurrence lease moves to the session key. */
  transferToSession: () => void;
  releaseSessionLease: () => void;
  /** Runs every armed lease expiry, as the TTL passing would. */
  expireLeases: () => void;
  claimSessionAs: (ownerId: string) => void;
  disconnectOwner: () => void;
  /** A later session prompt from the same owner once the session is bound, in the pane the agent moved to. */
  sendSessionPrompt: (requestId: string, prompt: string, options?: Readonly<{ refuseWrite?: boolean }>) => Promise<ServerMessage>;
}>;

export const OCCURRENCE_SESSION_ID = "session-bound";

/** One occurrence handler for a starting agent, driven by keys ending in Enter and a scripted terminal feed. */
export function startOccurrenceHandler(options: PromptRunOptions = {}): OccurrenceHandlerRun {
  const clock = new SteppedClock();
  const expiries = new Set<() => void>();
  const leases = new LeaseRegistry({
    ttlMs: 60_000,
    schedule: (_delayMs, expire) => {
      expiries.add(expire);
      return () => expiries.delete(expire);
    },
  });
  const leaseKey = occurrenceLeaseKey(OCCURRENCE_NODE_ID, OCCURRENCE_ID);
  const sessionKey: LeaseKey = { nodeId: OCCURRENCE_NODE_ID, sessionId: OCCURRENCE_SESSION_ID };
  let sessionEpoch: number | undefined;
  const claim = leases.claim(leaseKey, PROMPT_OWNER_ID, "occurrence-stage-claim");
  if (claim.type !== "lease.granted") {
    throw new Error("the stage harness could not claim its occurrence lease");
  }
  const listeners = new Set<(working: boolean) => void>();
  const scripted: SessionActivitySource = {
    watchSession: () => () => undefined,
    watchAgent: (_nodeId, agentId, listener) => {
      if (agentId !== OCCURRENCE_AGENT_ID) {
        return () => undefined;
      }
      listeners.add(listener);
      if (options.initialWorking !== undefined) {
        listener(options.initialWorking);
      }
      for (const working of options.beforeWrite ?? []) {
        listener(working);
      }
      return () => listeners.delete(listener);
    },
  };
  const writes: string[] = [];
  let refuseSessionWrite = false;
  const handler = new SessionInputHandler({
    leases,
    locator: {
      locate: (_nodeId, sessionId) => (sessionId === OCCURRENCE_SESSION_ID ? { paneId: "pane-moved" } : undefined),
    },
    occurrenceLocator: {
      locateOccurrence: () => ({
        paneId: "pane-stage",
        agentId: OCCURRENCE_AGENT_ID,
        sessionId: null,
        agentStatus: "idle",
        agentKind: options.agentKind ?? "claude",
      }),
    },
    port: {
      sendText: () => Promise.resolve(),
      sendKeys: () => Promise.resolve(),
      submitPrompt: (_nodeId, paneId, text) => {
        if (options.refuseWrite === true || (refuseSessionWrite && paneId === "pane-moved")) {
          return Promise.reject(new Error("daemon refused the prompt"));
        }
        options.onSubmit?.();
        writes.push(text);
        return Promise.resolve();
      },
    },
    observer: { readRecent: options.readRecent ?? (() => Promise.resolve("earlier output")) },
    deliveryTimeoutMs: PROMPT_START_TIMEOUT_MS,
    pollIntervalMs: PROMPT_POLL_INTERVAL_MS,
    observationLines: 40,
    now: clock.clock,
    timer: clock.timer,
    activity: options.activity ?? scripted,
  });
  const send = (requestId: string, prompt: string, signal?: AbortSignal): OccurrenceSend => {
    const frames: ServerMessage[] = [];
    let settled: ServerMessage | undefined;
    const finished = handler.deliverOccurrenceKeys(
      {
        type: "occurrence.keys",
        requestId,
        nodeId: OCCURRENCE_NODE_ID,
        agentId: OCCURRENCE_AGENT_ID,
        occurrenceId: OCCURRENCE_ID,
        epoch: claim.epoch,
        data: `${prompt}\r`,
      },
      PROMPT_OWNER_ID,
      (delivered) => {
        frames.push(delivered);
      },
      signal,
      undefined, undefined, undefined, undefined, undefined,
      options.kickoff === undefined ? {} : { kickoff: options.kickoff },
    ).then((message) => {
      frames.push(message);
      settled = message;
      return message;
    });
    return { frames, settlement: () => settled, finished };
  };
  return {
    clock,
    writes,
    send,
    reportWorking: (working) => {
      for (const listener of [...listeners]) {
        listener(working);
      }
    },
    watchers: () => listeners.size,
    releaseLease: () => {
      leases.release(leaseKey, PROMPT_OWNER_ID, claim.epoch, "occurrence-stage-release");
    },
    transferToSession: () => {
      const moved = leases.transfer(leaseKey, sessionKey, PROMPT_OWNER_ID, claim.epoch);
      if (moved.outcome !== "carried") {
        throw new Error(`the occurrence lease did not carry to the session key: ${moved.outcome}`);
      }
      sessionEpoch = moved.epoch;
    },
    releaseSessionLease: () => {
      if (sessionEpoch === undefined) {
        throw new Error("the session lease was never carried");
      }
      leases.release(sessionKey, PROMPT_OWNER_ID, sessionEpoch, "occurrence-stage-session-release");
    },
    expireLeases: () => {
      for (const expire of [...expiries]) {
        expiries.delete(expire);
        expire();
      }
    },
    claimSessionAs: (ownerId) => {
      const granted = leases.claim(sessionKey, ownerId, "occurrence-stage-takeover");
      if (granted.type !== "lease.granted") {
        throw new Error(`the session lease was not free for ${ownerId}`);
      }
    },
    disconnectOwner: () => {
      leases.disconnect(PROMPT_OWNER_ID);
    },
    sendSessionPrompt: (requestId, prompt, sendOptions) => {
      if (sessionEpoch === undefined) {
        throw new Error("the session lease was never carried");
      }
      refuseSessionWrite = sendOptions?.refuseWrite === true;
      return handler.handleClientMessage(
        {
          type: "session.prompt",
          requestId,
          nodeId: OCCURRENCE_NODE_ID,
          sessionId: OCCURRENCE_SESSION_ID,
          epoch: sessionEpoch,
          prompt,
        },
        PROMPT_OWNER_ID,
      );
    },
  };
}

export type OccurrencePromptRun = OccurrenceHandlerRun & OccurrenceSend;

/** A starting agent's first prompt, sent as keys ending in Enter. */
export async function startOccurrencePromptRun(options: PromptRunOptions = {}): Promise<OccurrencePromptRun> {
  const run = startOccurrenceHandler(options);
  const sent = run.send(OCCURRENCE_REQUEST_ID, options.prompt ?? PROMPT_TEXT, options.signal);
  await drainMicrotasks();
  return { ...run, ...sent };
}

/** Steps the clock one poll at a time until the send settles or twice the wait has passed. */
export async function runOccurrenceToDeadline(
  run: Readonly<{ clock: SteppedClock }>,
  sent: Readonly<{ settlement: () => ServerMessage | undefined }>,
): Promise<void> {
  const until = run.clock.nowMs + PROMPT_START_TIMEOUT_MS * 2;
  while (sent.settlement() === undefined && run.clock.nowMs < until) {
    run.clock.advance(PROMPT_POLL_INTERVAL_MS);
    await drainMicrotasks();
  }
}

const SHARED_PANE_ID = "pane-shared";
const ORDERING_NODE_ID = "node-ordering";

/** A slash prompt skips the pane baseline read; an ordinary one awaits it before the write. */
export type SessionPromptKind = "slash" | "ordinary";

export type OrderedSend = Readonly<{
  /** This request's frames in arrival order, including a late prompt.pending after an unknown reply. */
  frames: ServerMessage[];
  finished: Promise<ServerMessage>;
}>;

export type OrderingRun = Readonly<{
  clock: SteppedClock;
  /** Prompt texts in the order the daemon was asked to write them. */
  writes: string[];
  sendOccurrence: (requestId: string, occurrenceId: string) => OrderedSend;
  sendSession: (requestId: string, sessionId: string, kind: SessionPromptKind) => OrderedSend;
  /** Terminal keys to a session; the daemon accepts them at once. */
  sendSessionKeys: (requestId: string, sessionId: string, data: string) => OrderedSend;
  /** Bare terminal keys to an occurrence; the daemon accepts them at once. */
  sendOccurrenceKeys: (requestId: string, occurrenceId: string, data: string) => OrderedSend;
  /** Pane reads, including an ordinary prompt's baseline read, stay pending until released. */
  holdPaneReads: () => void;
  releasePaneReads: () => Promise<void>;
  /** The daemon accepts the write it was asked for under this request. */
  confirm: (requestId: string) => Promise<void>;
  refuse: (requestId: string) => Promise<void>;
  /** The write's reply is lost: the handler hears it as unknown, while the late reply stays possible. */
  loseReply: (requestId: string) => Promise<void>;
  /** The lost reply arrives late and accepted. */
  lateAccept: (requestId: string) => Promise<void>;
  reportWorking: (working: boolean) => void;
  runToDeadline: () => Promise<void>;
}>;

type HeldWrite = {
  resolve: () => void;
  reject: (failure: Error) => void;
  onLateAccepted: (() => void) | undefined;
};

function promptTextFor(requestId: string, kind: SessionPromptKind): string {
  return kind === "slash" ? `/${requestId}` : `${requestId} please`;
}

/**
 * Two routes into one agent pane: occurrences and sessions that all live in the same pane, each
 * with its own lease held by one owner. Every prompt write waits until the test confirms, refuses
 * or loses it, so the order of issue and confirmation is the test's to choose.
 */
export function startOrderingHandler(): OrderingRun {
  const clock = new SteppedClock();
  const leases = new LeaseRegistry({ ttlMs: 60_000, schedule: () => () => undefined });
  const epochs = new Map<string, number>();
  const epochFor = (key: LeaseKey): number => {
    const keyValue = JSON.stringify(key);
    const known = epochs.get(keyValue);
    if (known !== undefined) {
      return known;
    }
    const granted = leases.claim(key, PROMPT_OWNER_ID, `ordering-claim-${String(epochs.size)}`);
    if (granted.type !== "lease.granted") {
      throw new Error("the ordering harness could not claim a lease");
    }
    epochs.set(keyValue, granted.epoch);
    return granted.epoch;
  };
  const listeners = new Set<(working: boolean) => void>();
  const subscribe = (listener: (working: boolean) => void): (() => void) => {
    listeners.add(listener);
    listener(false);
    return () => listeners.delete(listener);
  };
  const held = new Map<string, HeldWrite>();
  const texts = new Map<string, string>();
  const writes: string[] = [];
  let paneReadsHeld = false;
  const heldReads: Array<() => void> = [];
  const handler = new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: SHARED_PANE_ID }) },
    occurrenceLocator: {
      locateOccurrence: (_nodeId, occurrenceId) => ({
        paneId: SHARED_PANE_ID,
        agentId: `terminal-${occurrenceId}`,
        sessionId: null,
        agentStatus: "idle",
      }),
    },
    port: {
      sendText: () => Promise.resolve(),
      sendKeys: () => Promise.resolve(),
      submitPrompt: (_nodeId, _paneId, text, _admission, onLateAccepted) =>
        new Promise<void>((resolve, reject) => {
          writes.push(text);
          held.set(text, { resolve, reject, onLateAccepted });
        }),
    },
    observer: {
      readRecent: () => (paneReadsHeld
        ? new Promise<string>((resolve) => {
          heldReads.push(() => resolve(""));
        })
        : Promise.resolve("")),
    },
    deliveryTimeoutMs: PROMPT_START_TIMEOUT_MS,
    pollIntervalMs: PROMPT_POLL_INTERVAL_MS,
    observationLines: 40,
    now: clock.clock,
    timer: clock.timer,
    activity: {
      watchSession: (_nodeId, _sessionId, listener) => subscribe(listener),
      watchAgent: (_nodeId, _agentId, listener) => subscribe(listener),
    },
  });
  const collect = (started: (frames: ServerMessage[]) => Promise<ServerMessage>): OrderedSend => {
    const frames: ServerMessage[] = [];
    const finished = started(frames).then((message) => {
      frames.push(message);
      return message;
    });
    return { frames, finished };
  };
  const heldWrite = (requestId: string): HeldWrite => {
    const write = held.get(texts.get(requestId) ?? "");
    if (write === undefined) {
      throw new Error(`no write is held for ${requestId}`);
    }
    return write;
  };
  return {
    clock,
    writes,
    sendOccurrence: (requestId, occurrenceId) => {
      texts.set(requestId, `/${requestId}`);
      return collect((frames) => handler.deliverOccurrenceKeys(
        {
          type: "occurrence.keys",
          requestId,
          nodeId: ORDERING_NODE_ID,
          agentId: `terminal-${occurrenceId}`,
          occurrenceId,
          epoch: epochFor(occurrenceLeaseKey(ORDERING_NODE_ID, occurrenceId)),
          data: `/${requestId}\r`,
        },
        PROMPT_OWNER_ID,
        (delivered) => {
          frames.push(delivered);
        },
        undefined,
        (late) => {
          frames.push(late);
        },
      ));
    },
    sendSession: (requestId, sessionId, kind) => {
      const prompt = promptTextFor(requestId, kind);
      texts.set(requestId, prompt);
      return collect((frames) => handler.handleClientMessage(
        {
          type: "session.prompt",
          requestId,
          nodeId: ORDERING_NODE_ID,
          sessionId,
          epoch: epochFor({ nodeId: ORDERING_NODE_ID, sessionId }),
          prompt,
        },
        PROMPT_OWNER_ID,
        (late) => {
          frames.push(late);
        },
        (delivered) => {
          frames.push(delivered);
        },
      ));
    },
    sendSessionKeys: (requestId, sessionId, data) => collect(() => handler.deliverKeys(
      {
        type: "session.keys",
        requestId,
        nodeId: ORDERING_NODE_ID,
        sessionId,
        epoch: epochFor({ nodeId: ORDERING_NODE_ID, sessionId }),
        data,
      },
      PROMPT_OWNER_ID,
    )),
    sendOccurrenceKeys: (requestId, occurrenceId, data) => collect(() => handler.deliverOccurrenceKeys(
      {
        type: "occurrence.keys",
        requestId,
        nodeId: ORDERING_NODE_ID,
        agentId: `terminal-${occurrenceId}`,
        occurrenceId,
        epoch: epochFor(occurrenceLeaseKey(ORDERING_NODE_ID, occurrenceId)),
        data,
      },
      PROMPT_OWNER_ID,
    )),
    holdPaneReads: () => {
      paneReadsHeld = true;
    },
    releasePaneReads: async () => {
      paneReadsHeld = false;
      for (const release of heldReads.splice(0)) {
        release();
      }
      await drainMicrotasks();
    },
    confirm: async (requestId) => {
      heldWrite(requestId).resolve();
      await drainMicrotasks();
    },
    refuse: async (requestId) => {
      heldWrite(requestId).reject(new Error("daemon refused the prompt"));
      await drainMicrotasks();
    },
    loseReply: async (requestId) => {
      heldWrite(requestId).reject(new Error("the prompt reply was lost"));
      await drainMicrotasks();
    },
    lateAccept: async (requestId) => {
      heldWrite(requestId).onLateAccepted?.();
      await drainMicrotasks();
    },
    reportWorking: (working) => {
      for (const listener of [...listeners]) {
        listener(working);
      }
    },
    runToDeadline: async () => {
      const until = clock.nowMs + PROMPT_START_TIMEOUT_MS * 2;
      while (clock.nowMs < until) {
        clock.advance(PROMPT_POLL_INTERVAL_MS);
        await drainMicrotasks();
      }
    },
  };
}
