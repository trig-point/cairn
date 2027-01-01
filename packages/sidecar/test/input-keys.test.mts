import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

import type { ErrorMessage, OccurrenceKeysMessage, ServerMessage } from "@cairn/contract";
import {
  LeaseRegistry,
  occurrenceLeaseKey,
  type LeaseKey,
  type LeaseScheduler,
} from "../src/lease/index.ts";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type InputAdmissionValidator,
  type OccurrenceLocator,
  type PaneObserver,
  type SessionInputHandlerOptions,
  type SessionLocator,
} from "../src/input/index.ts";
import { agentList, createQuestionHarness, rawAgent, readPromptFixture, withFakeClock } from "./feed-question-harness.mts";
import { withTestDeadline } from "./helpers.mts";
import { drainMicrotasks, SteppedClock } from "./spawn-stages-harness.mts";

const leaseKey: LeaseKey = { nodeId: "node-keys", sessionId: "session-keys" };
const ownerId = "owner-keys";
const paneId = "pane-keys";
const noExpiryScheduler: LeaseScheduler = (delayMs, callback) => {
  void delayMs;
  void callback;
  return () => undefined;
};

interface SessionKeysMessage {
  readonly type: "session.keys";
  readonly requestId: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly data: string;
}

interface KeyHandlerSurface {
  deliverKeys(message: SessionKeysMessage, ownerId: string): Promise<ServerMessage>;
}

interface TextCall {
  readonly nodeId: string;
  readonly paneId: string;
  readonly text: string;
}

interface KeysCall {
  readonly nodeId: string;
  readonly paneId: string;
  readonly keys: readonly string[];
}

interface PromptCall {
  readonly nodeId: string;
  readonly paneId: string;
  readonly prompt: string;
  readonly delivery?: string;
}

class RecordingPort implements DaemonInputPort {
  public readonly textCalls: TextCall[] = [];
  public readonly keysCalls: KeysCall[] = [];
  public readonly promptCalls: PromptCall[] = [];
  public failure: Error | undefined;
  public keysFailure: Error | undefined;
  public firstSendGate: Promise<void> | undefined;
  public afterKeys: (() => void) | undefined;
  /** Holds keys before admission is asked, as the remote port does while a machine's fence is not ready. */
  public keysReady: Promise<void> | undefined;

  public sendText(
    nodeId: string,
    paneId: string,
    text: string,
    admission: InputAdmissionValidator,
  ): Promise<void> {
    const admissionVerdict = admission.admit();
    if (admissionVerdict.kind !== "ok") {
      const admissionFailure = Object.assign(
        new Error("daemon admission refused"),
        { admissionVerdict },
      );
      return Promise.reject(admissionFailure);
    }
    this.textCalls.push({ nodeId, paneId, text });
    const configuredFailure = this.failure;
    if (configuredFailure !== undefined) {
      return Promise.reject(configuredFailure);
    }
    if (this.textCalls.length + this.keysCalls.length === 1 && this.firstSendGate !== undefined) {
      return this.firstSendGate;
    }
    return Promise.resolve();
  }

  public sendKeys(
    nodeId: string,
    paneId: string,
    keys: readonly string[],
    admission: InputAdmissionValidator,
  ): Promise<void> {
    const ready = this.keysReady;
    if (ready !== undefined) {
      this.keysReady = undefined;
      return ready.then(() => this.sendKeys(nodeId, paneId, keys, admission));
    }
    const admissionVerdict = admission.admit();
    if (admissionVerdict.kind !== "ok") {
      const admissionFailure = Object.assign(
        new Error("daemon admission refused"),
        { admissionVerdict },
      );
      return Promise.reject(admissionFailure);
    }
    this.keysCalls.push({ nodeId, paneId, keys: [...keys] });
    this.afterKeys?.();
    const configuredFailure = this.keysFailure ?? this.failure;
    if (configuredFailure !== undefined) {
      return Promise.reject(configuredFailure);
    }
    if (this.textCalls.length + this.keysCalls.length === 1 && this.firstSendGate !== undefined) {
      return this.firstSendGate;
    }
    return Promise.resolve();
  }

  public submitPrompt(
    nodeId: string,
    paneId: string,
    prompt: string,
    admission: InputAdmissionValidator,
    onLateAccepted?: () => void,
    attachments?: readonly unknown[],
    options?: Readonly<{ delivery?: string }>,
  ): Promise<void> {
    void onLateAccepted;
    void attachments;
    const admissionVerdict = admission.admit();
    if (admissionVerdict.kind !== "ok") {
      const admissionFailure = Object.assign(
        new Error("daemon admission refused"),
        { admissionVerdict },
      );
      return Promise.reject(admissionFailure);
    }
    this.promptCalls.push({ nodeId, paneId, prompt, ...(options?.delivery === undefined ? {} : { delivery: options.delivery }) });
    const configuredFailure = this.failure;
    if (configuredFailure !== undefined) {
      return Promise.reject(configuredFailure);
    }
    return Promise.resolve();
  }
}

class FailingObserver implements PaneObserver {
  public readCount = 0;

  public readRecent(): Promise<string> {
    this.readCount += 1;
    return Promise.reject(new Error("keyboard delivery must not observe the pane"));
  }
}

class EchoingObserver implements PaneObserver {
  public readCount = 0;

  public readRecent(): Promise<string> {
    this.readCount += 1;
    return Promise.resolve(this.readCount === 1 ? "" : "first input");
  }
}

class SequenceObserver implements PaneObserver {
  public readCount = 0;
  private readonly outcomes: readonly (string | Error)[];
  private readonly afterRead: (readCount: number) => void;

  public constructor(
    outcomes: readonly (string | Error)[],
    afterRead: (readCount: number) => void = () => undefined,
  ) {
    this.outcomes = outcomes;
    this.afterRead = afterRead;
  }

  public readRecent(): Promise<string> {
    this.readCount += 1;
    const outcome = this.outcomes[Math.min(this.readCount - 1, this.outcomes.length - 1)];
    this.afterRead(this.readCount);
    return outcome instanceof Error
      ? Promise.reject(outcome)
      : Promise.resolve(outcome ?? "");
  }
}

function createManualClock(): {
  readonly now: () => number;
  readonly advanceTo: (timeMs: number) => void;
} {
  let currentTimeMs = 0;
  return {
    now: () => currentTimeMs,
    advanceTo: (timeMs: number): void => {
      currentTimeMs = timeMs;
    },
  };
}

class FixedLocator implements SessionLocator {
  public locate(): { paneId: string } {
    return { paneId };
  }
}

class MutableOccurrenceLocator implements OccurrenceLocator {
  public occurrence:
    | Readonly<{
        paneId: string;
        agentId: string;
        sessionId: string | null;
        agentStatus?: string;
      }>
    | undefined;

  public locateOccurrence():
    | {
        paneId: string;
        agentId: string;
        sessionId: string | null;
        agentStatus?: string;
      }
    | undefined {
    return this.occurrence === undefined ? undefined : { ...this.occurrence };
  }
}

function createRegistry(): LeaseRegistry {
  return new LeaseRegistry({ ttlMs: 10_000, schedule: noExpiryScheduler });
}

function claimLease(registry: LeaseRegistry, claimedOwnerId = ownerId): number {
  const claimResult = registry.claim(leaseKey, claimedOwnerId, `claim-${claimedOwnerId}`);
  assert.equal(claimResult.type, "lease.granted");
  return claimResult.epoch;
}

function createHandler(
  registry: LeaseRegistry,
  port: DaemonInputPort,
  observer: PaneObserver,
  overrides: Partial<SessionInputHandlerOptions> = {},
): SessionInputHandler {
  return new SessionInputHandler({
    leases: registry,
    locator: new FixedLocator(),
    port,
    observer,
    deliveryTimeoutMs: 20,
    pollIntervalMs: 1,
    observationLines: 40,
    ...overrides,
  });
}

function createKeysMessage(
  epoch: number,
  data: string,
  requestId = `keys-${String(epoch)}-${String(data.length)}`,
): SessionKeysMessage {
  return {
    type: "session.keys",
    requestId,
    nodeId: leaseKey.nodeId,
    sessionId: leaseKey.sessionId,
    epoch,
    data,
  };
}

async function deliverKeys(
  handler: SessionInputHandler,
  message: SessionKeysMessage,
  claimedOwnerId: string,
): Promise<ServerMessage> {
  const keyHandler = handler as unknown as Partial<KeyHandlerSurface>;
  if (keyHandler.deliverKeys !== undefined) {
    return await keyHandler.deliverKeys(message, claimedOwnerId);
  }
  return await handler.handleClientMessage(message as never, claimedOwnerId);
}

function assertError(response: ServerMessage, code: ErrorMessage["code"]): ErrorMessage {
  assert.equal(response.type, "error");
  if (response.type !== "error") {
    throw new Error("expected an error response");
  }
  assert.equal(response.code, code);
  return response;
}

void test("a footer-only queued question refuses every raw key, text and prompt for controllers and operators", async () => {
  const registry = createRegistry();
  const epoch = claimLease(registry);
  const port = new RecordingPort();
  const handler = createHandler(registry, port, new SequenceObserver([""]), { questionNeedsOpen: () => true });
  for (const origin of ["automation", "operator"] as const) {
    for (const data of ["a", "\r", "\u001b[D", "\u001b[1;2D", "\u001b[1;2D\r", "Open", "\u001b[200~text\u001b[201~"]) {
      assertError(await handler.deliverKeys(createKeysMessage(epoch, data), ownerId, origin), "operator-session-required");
    }
    for (const type of ["session.input", "session.prompt"] as const) {
      assertError(await handler.handleClientMessage({
        type, requestId: `refuse-${type}`, ...leaseKey, epoch,
        ...(type === "session.input" ? { data: "text" } : { prompt: "text" }),
      } as never, ownerId, undefined, undefined, undefined, origin), "operator-session-required");
    }
  }
  assert.deepEqual(port.keysCalls, []);
  assert.deepEqual(port.textCalls, []);
  assert.deepEqual(port.promptCalls, []);
});

void test("a captured Muse approval refuses automation input", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness({ nodeId: leaseKey.nodeId });
    const registry = createRegistry();
    const port = new RecordingPort();
    const handler = createHandler(registry, port, new SequenceObserver([]), {
      inputStateFor: (nodeId, sessionId) => harness.consumer.inputStateForSession(nodeId, sessionId),
    });
    const message = createKeysMessage(claimLease(registry), "y");
    try {
      harness.source.open(1);
      harness.reader.screens.set("pane-keys", readPromptFixture("muse-1.4.25-approval-plain.txt"));
      harness.source.emit(agentList([rawAgent("keys", { agent: "muse", agent_status: "blocked" })]));
      assert.equal(harness.consumer.current(leaseKey.nodeId, "terminal-keys")?.inputState, "blocked");
      assertError(await handler.deliverKeys(message, ownerId, "automation"), "operator-session-required");
      await clock.flush();
      assertError(await handler.deliverKeys(message, ownerId, "automation"), "operator-session-required");
      assert.deepEqual(port.keysCalls, []);
    } finally {
      harness.close();
    }
  });
});

void test("a captured Antigravity approval refuses automation input", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness({ nodeId: leaseKey.nodeId });
    const registry = createRegistry();
    const port = new RecordingPort();
    const handler = createHandler(registry, port, new SequenceObserver([]), {
      inputStateFor: (nodeId, sessionId) => harness.consumer.inputStateForSession(nodeId, sessionId),
    });
    const message = createKeysMessage(claimLease(registry), "1");
    try {
      harness.source.open(1);
      harness.reader.screens.set("pane-keys", readPromptFixture("agy-1.5.27-approval-plain.txt"));
      harness.source.emit(agentList([rawAgent("keys", { agent: "agy", agent_status: "blocked" })]));
      assert.equal(harness.consumer.current(leaseKey.nodeId, "terminal-keys")?.inputState, "blocked");
      assertError(await handler.deliverKeys(message, ownerId, "automation"), "operator-session-required");
      await clock.flush();
      assertError(await handler.deliverKeys(message, ownerId, "automation"), "operator-session-required");
      assert.deepEqual(port.keysCalls, []);
    } finally {
      harness.close();
    }
  });
});

function occurrenceKeysMessage(
  epoch: number,
  overrides: Partial<OccurrenceKeysMessage> = {},
): OccurrenceKeysMessage {
  return {
    type: "occurrence.keys",
    requestId: "occurrence-keys",
    nodeId: "node-keys",
    agentId: "agent-keys",
    occurrenceId: "occurrence-keys",
    epoch,
    data: "\x1b[B",
    ...overrides,
  };
}

void test("occurrence.keys routes local and remote panes through the input port", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null };
  const handler = createHandler(registry, port, new FailingObserver(), {
    occurrenceLocator: locator,
  });
  const localKey = occurrenceLeaseKey("node-keys", "occurrence-keys");
  const localClaim = registry.claim(localKey, ownerId, "local-claim");
  assert.equal(localClaim.type, "lease.granted");
  if (localClaim.type !== "lease.granted") {
    throw new Error("expected the local occurrence lease to be granted");
  }
  const localResponse = await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(localClaim.epoch, { requestId: "local-keys" }),
    ownerId,
  );
  assert.deepEqual(localResponse, {
    type: "keys.accepted",
    requestId: "local-keys",
    nodeId: "node-keys",
    occurrenceId: "occurrence-keys",
  });
  assert.deepEqual(port.keysCalls, [{ nodeId: "node-keys", paneId, keys: ["down"] }]);

  const remoteKey = occurrenceLeaseKey("remote-node", "occurrence-keys");
  const remoteClaim = registry.claim(remoteKey, ownerId, "remote-claim");
  assert.equal(remoteClaim.type, "lease.granted");
  if (remoteClaim.type !== "lease.granted") {
    throw new Error("expected the remote occurrence lease to be granted");
  }
  const remoteResponse = await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(remoteClaim.epoch, {
      requestId: "remote-keys",
      nodeId: "remote-node",
    }),
    ownerId,
  );
  assert.deepEqual(remoteResponse, {
    type: "keys.accepted",
    requestId: "remote-keys",
    nodeId: "remote-node",
    occurrenceId: "occurrence-keys",
  });
  assert.deepEqual(port.keysCalls, [
    { nodeId: "node-keys", paneId, keys: ["down"] },
    { nodeId: "remote-node", paneId, keys: ["down"] },
  ]);
});

void test("occurrence.keys submits a complete prompt through the daemon prompt primitive", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null };
  const handler = createHandler(registry, port, new FailingObserver(), {
    occurrenceLocator: locator,
  });
  const key = occurrenceLeaseKey("node-keys", "occurrence-keys");
  const claim = registry.claim(key, ownerId, "prompt-claim");
  assert.equal(claim.type, "lease.granted");
  if (claim.type !== "lease.granted") {
    throw new Error("expected the occurrence lease to be granted");
  }

  const response = await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(claim.epoch, {
      requestId: "occurrence-prompt",
      data: "Print the marker exactly.\r",
    }),
    ownerId,
  );

  assert.deepEqual(response, {
    type: "keys.accepted",
    requestId: "occurrence-prompt",
    nodeId: "node-keys",
    occurrenceId: "occurrence-keys",
  });
  assert.deepEqual(port.promptCalls, [{
    nodeId: "node-keys",
    paneId,
    prompt: "Print the marker exactly.",
  }]);
  assert.deepEqual(port.textCalls, []);
  assert.deepEqual(port.keysCalls, []);
});

void test("occurrence.keys nudges an accepted prompt that leaves the agent idle", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = {
    paneId,
    agentId: "agent-keys",
    sessionId: null,
    agentStatus: "idle",
  };
  let unconfirmed = false;
  const observer = new SequenceObserver([
    "\n› Print the marker exactly.\n  branch-name · Context 0% used\n",
  ], () => { unconfirmed = true; });
  const clock = createManualClock();
  const handler = createHandler(registry, port, observer, {
    occurrenceLocator: locator,
    inputUnconfirmedForAgent: () => unconfirmed,
    deliveryTimeoutMs: 1,
    now: clock.now,
  });
  const key = occurrenceLeaseKey("node-keys", "occurrence-keys");
  const claim = registry.claim(key, ownerId, "prompt-nudge-claim");
  assert.equal(claim.type, "lease.granted");
  if (claim.type !== "lease.granted") {
    throw new Error("expected the occurrence lease to be granted");
  }

  const response = await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(claim.epoch, {
      requestId: "occurrence-prompt-nudge",
      data: "Print the marker exactly.\r",
    }),
    ownerId,
  );

  assert.deepEqual(response, {
    type: "keys.accepted",
    requestId: "occurrence-prompt-nudge",
    nodeId: "node-keys",
    occurrenceId: "occurrence-keys",
  });
  assert.deepEqual(port.promptCalls, [{
    nodeId: "node-keys",
    paneId,
    prompt: "Print the marker exactly.",
  }]);
  assert.deepEqual(port.keysCalls, [{ nodeId: "node-keys", paneId, keys: ["enter"] }]);
  assert.equal(observer.readCount, 1);
});

void test("occurrence.keys never nudges a slash prompt while the captured model picker is open", async () => {
  const pickerPane = await readFile(
    new URL("./fixtures/cai-1805-model-picker-pane.txt", import.meta.url),
    "utf8",
  );
  const registry = createRegistry();
  const port = new RecordingPort();
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null, agentStatus: "idle" };
  const observer = new SequenceObserver([pickerPane]);
  const handler = createHandler(registry, port, observer, { occurrenceLocator: locator });
  const key = occurrenceLeaseKey("node-keys", "occurrence-keys");
  const claim = registry.claim(key, ownerId, "slash-picker-claim");
  assert.equal(claim.type, "lease.granted");
  if (claim.type !== "lease.granted") throw new Error("expected the occurrence lease to be granted");

  const response = await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(claim.epoch, { data: "/model\r" }),
    ownerId,
  );

  assert.equal(response.type, "keys.accepted");
  assert.deepEqual(port.keysCalls, []);
  assert.equal(observer.readCount, 0);
});

void test("session.keys translates terminal controls to daemon key names and skips observation", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const observer = new FailingObserver();
  const handler = createHandler(registry, port, observer);
  const epoch = claimLease(registry);
  const inputs = ["\r", "\t", " ", "\x03", "\x1b", "\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "\x04", "\x0c", "\x12", "\x15"];
  const daemonKeys = ["enter", "tab", "space", "ctrl+c", "escape", "up", "down", "right", "left", "ctrl+d", "ctrl+l", "ctrl+r", "ctrl+u"];

  const responses = await Promise.all(
    inputs.map((input, inputIndex) => deliverKeys(
      handler,
      createKeysMessage(epoch, input, `keys-control-${String(inputIndex)}`),
      ownerId,
    )),
  );

  assert.deepEqual(
    responses,
    inputs.map((inputValue, inputIndex) => ({
      type: "keys.accepted",
      requestId: `keys-control-${String(inputIndex)}`,
      nodeId: leaseKey.nodeId,
      sessionId: leaseKey.sessionId,
    })),
  );
  assert.deepEqual(port.keysCalls, daemonKeys.map((daemonKey) => ({
    nodeId: leaseKey.nodeId,
    paneId,
    keys: [daemonKey],
  })));
  assert.equal(observer.readCount, 0);
});

const functionKeyReadings: readonly (readonly [string, string, string | undefined])[] = [
  ["f1", "11", "P"], ["f2", "12", "Q"], ["f3", "13", "R"], ["f4", "14", "S"],
  ["f5", "15", undefined], ["f6", "17", undefined], ["f7", "18", undefined],
  ["f8", "19", undefined], ["f9", "20", undefined], ["f10", "21", undefined],
  ["f11", "23", undefined], ["f12", "24", undefined],
];
const modifierReadings: readonly (readonly [string, string])[] = [
  ["2", "shift+"], ["3", "alt+"], ["4", "alt+shift+"], ["5", "ctrl+"],
  ["6", "ctrl+shift+"], ["7", "ctrl+alt+"], ["8", "ctrl+alt+shift+"],
];

for (const [keyName, tildeCode, ss3Code] of functionKeyReadings) {
  void test(`session.keys sends ${keyName} encodings and every xterm modifier as one herdr key`, async () => {
    const registry = createRegistry();
    const port = new RecordingPort();
    const observer = new FailingObserver();
    const handler = createHandler(registry, port, observer);
    const epoch = claimLease(registry);
    const readings: (readonly [string, string])[] = [[`\x1b[${tildeCode}~`, keyName]];
    if (ss3Code !== undefined) {
      readings.push([`\x1bO${ss3Code}`, keyName], [`\x1b[${ss3Code}`, keyName]);
    }
    for (const [modifier, prefix] of modifierReadings) {
      readings.push([`\x1b[${tildeCode};${modifier}~`, `${prefix}${keyName}`]);
      if (ss3Code !== undefined) readings.push([`\x1b[1;${modifier}${ss3Code}`, `${prefix}${keyName}`]);
    }
    for (const [data, expectedKey] of readings) {
      port.keysCalls.length = 0;
      const response = await deliverKeys(handler, createKeysMessage(epoch, data), ownerId);
      assert.equal(response.type, "keys.accepted", JSON.stringify(data));
      assert.deepEqual(port.keysCalls.map((call) => call.keys), [[expectedKey]], JSON.stringify(data));
    }
    assert.equal(observer.readCount, 0);
  });
}

const unsupportedEscapes = [
  "\x1b[H", "\x1b[F", "\x1bOH", "\x1bOF", "\x1b[1~", "\x1b[4~", "\x1b[5~", "\x1b[6~",
  "\x1b[2~", "\x1b[3~", "\x1b[99~", "\x1b[1;9Q", "\x1b[1", "\x1b\x1b[A", "\x1b\x1bOA",
];

const namedKeyReadings: readonly (readonly [string, string])[] = [
  ["\x1b[Z", "shift+tab"],
  ["\x1b[", "alt+["], ["\x1bO", "alt+O"],
  ["\x1br", "alt+r"], ["\x1bb", "alt+b"], ["\x1bf", "alt+f"],
  ["\x1b\r", "alt+enter"], ["\x1b\t", "alt+tab"], ["\x1b\x7f", "alt+backspace"],
  ["\x1b\x1b", "alt+escape"], ["\x1b ", "alt+space"], ["\x1b+", "alt+plus"],
  ["\x1bR", "alt+R"], ["\x1b😀", "alt+😀"],
  ["\x1bOA", "up"], ["\x1bOB", "down"], ["\x1bOC", "right"], ["\x1bOD", "left"],
  ["\x1b[1;2A", "shift+up"], ["\x1b[1;2B", "shift+down"],
  ["\x1b[1;2C", "shift+right"], ["\x1b[1;2D", "shift+left"],
  ["\x1b[1;3A", "alt+up"], ["\x1b[1;3B", "alt+down"],
  ["\x1b[1;3C", "alt+right"], ["\x1b[1;3D", "alt+left"],
  ["\x1b[1;4A", "alt+shift+up"], ["\x1b[1;4B", "alt+shift+down"],
  ["\x1b[1;4C", "alt+shift+right"], ["\x1b[1;4D", "alt+shift+left"],
  ["\x1b[1;5A", "ctrl+up"], ["\x1b[1;5B", "ctrl+down"],
  ["\x1b[1;5C", "ctrl+right"], ["\x1b[1;5D", "ctrl+left"],
  ["\x1b[1;6A", "ctrl+shift+up"], ["\x1b[1;6B", "ctrl+shift+down"],
  ["\x1b[1;6C", "ctrl+shift+right"], ["\x1b[1;6D", "ctrl+shift+left"],
  ["\x1b[1;7A", "ctrl+alt+up"], ["\x1b[1;7B", "ctrl+alt+down"],
  ["\x1b[1;7C", "ctrl+alt+right"], ["\x1b[1;7D", "ctrl+alt+left"],
  ["\x1b[1;8A", "ctrl+alt+shift+up"], ["\x1b[1;8B", "ctrl+alt+shift+down"],
  ["\x1b[1;8C", "ctrl+alt+shift+right"], ["\x1b[1;8D", "ctrl+alt+shift+left"],
];

for (const [data, expectedKey] of namedKeyReadings) {
  void test(`terminal named key ${JSON.stringify(data)} reaches both routes as ${expectedKey}`, async () => {
    const registry = createRegistry();
    const port = new RecordingPort();
    const observer = new FailingObserver();
    const locator = new MutableOccurrenceLocator();
    locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null };
    const handler = createHandler(registry, port, observer, { occurrenceLocator: locator });
    const epoch = claimLease(registry);
    const claim = registry.claim(occurrenceLeaseKey("node-keys", "occurrence-keys"), ownerId, "named-key-claim");
    assert.equal(claim.type, "lease.granted");
    if (claim.type !== "lease.granted") throw new Error("expected an occurrence lease");
    const readings: (readonly [string, readonly string[]])[] = [
      [data, [expectedKey]],
      [`before${data}`, [..."before", expectedKey]],
    ];
    if (data !== "\x1b[" && data !== "\x1bO") readings.push([`before${data}after`, [..."before", expectedKey, ..."after"]]);
    for (const [frame, expectedKeys] of readings) {
      port.keysCalls.length = 0;
      assert.equal((await deliverKeys(handler, createKeysMessage(epoch, frame), ownerId)).type, "keys.accepted");
      assert.deepEqual(port.keysCalls.map((call) => call.keys), [expectedKeys]);
      port.keysCalls.length = 0;
      assert.equal((await handler.deliverOccurrenceKeys(occurrenceKeysMessage(claim.epoch, { data: frame }), ownerId)).type, "keys.accepted");
      assert.deepEqual(port.keysCalls.map((call) => call.keys), [expectedKeys]);
    }
    assert.deepEqual(port.textCalls, []);
    assert.deepEqual(port.promptCalls, []);
    assert.equal(observer.readCount, 0);
  });
}

for (const [data, expectedKeys] of [
  ["ab", ["a", "b"]], ["a+b", ["a", "plus", "b"]], ["😀x", ["😀", "x"]],
  ["up", ["up"]], ["a b", ["a", "space", "b"]], ["+", ["plus"]],
  ["a".repeat(2_000), Array.from({ length: 2_000 }, () => "a")],
] as const) {
  void test(`plain-text frame ${JSON.stringify(data.slice(0, 12))} emits complete keys on both routes`, async () => {
    const registry = createRegistry();
    const port = new RecordingPort();
    const locator = new MutableOccurrenceLocator();
    locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null };
    const handler = createHandler(registry, port, new FailingObserver(), { occurrenceLocator: locator });
    const epoch = claimLease(registry);
    const claim = registry.claim(occurrenceLeaseKey("node-keys", "occurrence-keys"), ownerId, "plain-claim");
    assert.equal((await deliverKeys(handler, createKeysMessage(epoch, data), ownerId)).type, "keys.accepted");
    assert.equal((await handler.deliverOccurrenceKeys(occurrenceKeysMessage(claim.epoch, { data }), ownerId)).type, "keys.accepted");
    assert.deepEqual(port.keysCalls.map((call) => call.keys), [expectedKeys, expectedKeys]);
    assert.deepEqual(port.textCalls, []);
    assert.deepEqual(port.promptCalls, []);
  });
}

void test("session.keys refuses unsupported and incomplete escapes before writing any part of the frame", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const handler = createHandler(registry, port, new FailingObserver());
  const epoch = claimLease(registry);
  for (const sequence of unsupportedEscapes) {
    for (const data of [sequence, `text\x1bOQ${sequence}tail\r`]) {
      const error = assertError(await deliverKeys(handler, createKeysMessage(epoch, data), ownerId), "validation-failed");
      assert.equal(error.message, "Unsupported terminal key");
      assert.deepEqual(port.keysCalls, []);
    }
  }
  assert.equal((await deliverKeys(handler, createKeysMessage(epoch, "\x1bOQ"), ownerId)).type, "keys.accepted");
  assert.deepEqual(port.keysCalls.map((call) => call.keys), [["f2"]]);
});

for (const route of ["session", "occurrence"] as const) {
  void test(`${route}.keys delivers an exact bracketed paste body as text`, async () => {
    const registry = createRegistry();
    const port = new RecordingPort();
    const observer = new FailingObserver();
    const locator = new MutableOccurrenceLocator();
    locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null };
    const handler = createHandler(registry, port, observer, { occurrenceLocator: locator });
    const epoch = route === "session" ? claimLease(registry)
      : registry.claim(occurrenceLeaseKey("node-keys", "occurrence-keys"), ownerId, "paste-claim").epoch;
    for (const [data, expectedText] of [
      ["\x1b[200~hello\x1b[201~", "hello"],
      ["\x1b[200~\x1b[201~", ""],
      ["\x1b[200~line one\n😀\t\x03\x1bOQ\r\x1b[201~", "line one\n😀\t\x03\x1bOQ\r"],
    ] as const) {
      port.textCalls.length = 0;
      const response = route === "session"
        ? await deliverKeys(handler, createKeysMessage(epoch, data), ownerId)
        : await handler.deliverOccurrenceKeys(occurrenceKeysMessage(epoch, { data }), ownerId);
      assert.equal(response.type, "keys.accepted");
      assert.deepEqual(port.textCalls, [{ nodeId: "node-keys", paneId, text: expectedText }]);
      assert.deepEqual(port.keysCalls, []);
      assert.deepEqual(port.promptCalls, []);
    }
    assert.equal(observer.readCount, 0);
  });
}

void test("session.keys retains the lease and epoch fence", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const observer = new FailingObserver();
  const handler = createHandler(registry, port, observer);
  const firstEpoch = claimLease(registry);
  const releaseResult = registry.release(leaseKey, ownerId, firstEpoch, "release-keys");
  assert.equal(releaseResult.type, "lease.released");
  const currentEpoch = claimLease(registry, "new-owner");

  const staleResponse = await deliverKeys(
    handler,
    createKeysMessage(firstEpoch, "x", "keys-stale"),
    ownerId,
  );
  const staleError = assertError(staleResponse, "stale-owner");
  assert.equal(
    staleError.message,
    `Input epoch ${String(firstEpoch)} is stale for session ${leaseKey.sessionId} on node ${leaseKey.nodeId}; current owner is new-owner and current epoch is ${String(currentEpoch)}`,
  );

  const noLeaseResponse = await deliverKeys(
    handler,
    createKeysMessage(currentEpoch, "x", "keys-no-lease"),
    "unleased-owner",
  );
  assertError(noLeaseResponse, "no-lease");
  assert.equal(port.keysCalls.length, 0);
  assert.equal(observer.readCount, 0);
});

void test("queued effort keys refuse an unknown state at dispatch", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  let known = true;
  port.afterKeys = () => { known = false; };
  const handler = createHandler(registry, port, new EchoingObserver(), { inputStateFor: () => known ? "waiting" : "unknown" });
  const epoch = claimLease(registry);
  const ordinary = handler.deliverKeys(createKeysMessage(epoch, "x", "ordinary"), ownerId, "operator");
  const queued = handler.deliverKeys({ ...createKeysMessage(epoch, "\x1b[1;2A", "effort"), effort: true }, ownerId, "operator");
  assert.equal((await ordinary).type, "keys.accepted");
  assertError(await queued, "operator-session-required");
  assert.deepEqual(port.keysCalls.map((call) => call.keys), [["x"]]);
});

void test("session.keys waits behind session.input on the same session", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  let resolveFirstSend: (() => void) | undefined;
  port.firstSendGate = new Promise<void>((resolve) => {
    resolveFirstSend = resolve;
  });
  const observer = new EchoingObserver();
  const clock = createManualClock();
  const handler = createHandler(registry, port, observer, { now: clock.now });
  const epoch = claimLease(registry);

  const firstResponsePromise = handler.handleClientMessage({
    type: "session.input",
    requestId: "input-first",
    nodeId: leaseKey.nodeId,
    sessionId: leaseKey.sessionId,
    epoch,
    data: "first input",
  }, ownerId);
  await Promise.resolve();
  const secondResponsePromise = deliverKeys(
    handler,
    createKeysMessage(epoch, "second keys", "keys-second"),
    ownerId,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(port.textCalls.map((call) => call.text), ["first input"]);

  resolveFirstSend?.();
  const [firstResponse, secondResponse] = await withTestDeadline(
    Promise.all([
      firstResponsePromise,
      secondResponsePromise,
    ]),
    "session.keys ordering behind session.input",
  );
  assert.equal(firstResponse.type, "input.accepted");
  assert.equal(secondResponse.type, "keys.accepted");
  assert.deepEqual(port.keysCalls.map((call) => call.keys), [["s", "e", "c", "o", "n", "d", "space", "k", "e", "y", "s"]]);
  assert.equal(observer.readCount, 2);
});

// The test above is the control: the same prompt and screen without the attach does send the Enter.
void test("occurrence.keys sends no nudge when a session attaches between the confirmation read and its Enter", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = {
    paneId,
    agentId: "agent-keys",
    sessionId: null,
    agentStatus: "idle",
  };
  const observer = new SequenceObserver(
    ["\n› Print the marker exactly.\n  branch-name · Context 0% used\n"],
    () => {
      // The agent's first turn reports its session while the read is in flight (CAI-2040).
      locator.occurrence = { paneId, agentId: "agent-keys", sessionId: "session-attached", agentStatus: "idle" };
    },
  );
  const clock = createManualClock();
  const handler = createHandler(registry, port, observer, {
    occurrenceLocator: locator,
    deliveryTimeoutMs: 1,
    now: clock.now,
  });
  const key = occurrenceLeaseKey("node-keys", "occurrence-keys");
  const claim = registry.claim(key, ownerId, "prompt-attach-claim");
  assert.equal(claim.type, "lease.granted");
  if (claim.type !== "lease.granted") {
    throw new Error("expected the occurrence lease to be granted");
  }

  await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(claim.epoch, {
      requestId: "occurrence-prompt-attach",
      data: "Print the marker exactly.\r",
    }),
    ownerId,
  );

  assert.equal(observer.readCount, 1);
  assert.deepEqual(port.keysCalls, [], "no Enter reaches a pane whose agent now has a session");
});

void test("an agent's input waits while an operation runs in that agent's order, by session and by occurrence, and another agent's does not", async () => {
  const registry = createRegistry();
  const port = new RecordingPort();
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null };
  const handler = createHandler(registry, port, new FailingObserver(), { occurrenceLocator: locator });
  const sessionEpoch = claimLease(registry);
  const claimOccurrence = (occurrenceId: string): number => {
    const claim = registry.claim(occurrenceLeaseKey("node-keys", occurrenceId), ownerId, `claim-${occurrenceId}`);
    assert.equal(claim.type, "lease.granted");
    return claim.type === "lease.granted" ? claim.epoch : 0;
  };
  const occurrenceEpoch = claimOccurrence("occurrence-keys");
  const otherEpoch = claimOccurrence("occurrence-other");

  let release: () => void = () => undefined;
  const held = handler.runInAgentOrder(leaseKey.nodeId, leaseKey.sessionId, "occurrence-keys", () => new Promise<string>((resolve) => {
    release = () => resolve("operation done");
  }));
  const bySession = deliverKeys(handler, createKeysMessage(sessionEpoch, "keep this draft", "keys-session"), ownerId);
  const byOccurrence = handler.deliverOccurrenceKeys(occurrenceKeysMessage(occurrenceEpoch, { requestId: "keys-occurrence" }), ownerId);
  const other = await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(otherEpoch, { requestId: "keys-other", occurrenceId: "occurrence-other" }),
    ownerId,
  );
  assert.equal(other.type, "keys.accepted", "another agent's input is not held");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(port.keysCalls.map((call) => call.keys.join("")), ["down"], "only the other agent's key went out");

  release();
  assert.equal(await held, "operation done");
  const [sessionReply, occurrenceReply] = await withTestDeadline(Promise.all([bySession, byOccurrence]), "the held input after release");
  assert.equal(sessionReply.type, "keys.accepted");
  assert.equal(occurrenceReply.type, "keys.accepted");
  assert.equal(port.keysCalls.length, 3);
});

async function pendingAfterComposerReads(screens: readonly (string | Error)[], brief = "Print the marker exactly."): Promise<{ response: ServerMessage; keys: readonly (readonly string[])[] }> {
  const registry = createRegistry();
  const port = new RecordingPort();
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null, agentStatus: "idle" };
  const clock = createManualClock();
  let elapsedMs = 0;
  const handler = createHandler(registry, port, new SequenceObserver(screens), {
    occurrenceLocator: locator,
    deliveryTimeoutMs: 3_000,
    now: clock.now,
    timer: (callback, delayMs) => {
      elapsedMs += delayMs;
      clock.advanceTo(elapsedMs);
      queueMicrotask(callback);
      return () => undefined;
    },
  });
  const claim = registry.claim(occurrenceLeaseKey("node-keys", "occurrence-keys"), ownerId, "composer-claim");
  if (claim.type !== "lease.granted") throw new Error("expected the occurrence lease to be granted");
  const response = await handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(claim.epoch, { requestId: "occurrence-composer", data: `${brief}\r` }),
    ownerId,
    () => undefined,
  );
  return { response, keys: port.keysCalls.map(call => call.keys) };
}

void test("a brief still in the composer after the Enter nudge settles pending with promptInComposer", async () => {
  const held = "\n› Print the marker exactly.\n  branch-name · Context 0% used\n";
  const { response, keys } = await pendingAfterComposerReads([held]);
  assert.partialDeepStrictEqual(response, { type: "prompt.pending", occurrenceId: "occurrence-keys", promptInComposer: true });
  assert.deepEqual(keys, [["enter"]]);
});

void test("a readable input box cleared after the Enter nudge settles pending with promptInComposer false", async () => {
  const held = "\n› Print the marker exactly.\n  branch-name · Context 0% used\n";
  const cleared = "\n› \n  branch-name · Context 0% used\n";
  const { response, keys } = await pendingAfterComposerReads([held, held, cleared]);
  assert.partialDeepStrictEqual(response, { type: "prompt.pending", promptInComposer: false });
  assert.deepEqual(keys, [["enter"]]);
});

void test("an input box the check cannot read or a failed read leaves promptInComposer off", async () => {
  const held = "\n› Print the marker exactly.\n  branch-name · Context 0% used\n";
  for (const after of ["\nWorking on the brief\n", new Error("pane read failed")]) {
    const { response } = await pendingAfterComposerReads([held, held, after]);
    assert.equal(response.type, "prompt.pending");
    assert.equal("promptInComposer" in response, false);
  }
});

const composerFooter = "  branch-name · Context 0% used\n";

void test("a held brief is read from the box with whitespace removed on both sides", async () => {
  const relayBrief = "Print the marker exactly.\nNo parent orchestrator";
  const rows: Array<[string, unknown, readonly (readonly string[])[]]> = [];
  for (const [label, screen, brief] of [
    ["two-line relay brief", `\n› Print the marker exactly.\n  No parent orchestrator\n${composerFooter}`, relayBrief],
    ["word-wrapped brief", `\n› Print the marker\n  exactly.\n${composerFooter}`, "Print the marker exactly."],
  ] as const) {
    const { response, keys } = await pendingAfterComposerReads([screen], brief);
    rows.push([label, "promptInComposer" in response ? response.promptInComposer : "absent", keys]);
  }
  assert.deepEqual(rows, [["two-line relay brief", true, [["enter"]]], ["word-wrapped brief", true, [["enter"]]]]);
});

void test("only an empty readable box reads as the brief leaving it", async () => {
  const held = `\n› Print the marker exactly.\n${composerFooter}`;
  const rows: Array<[string, unknown]> = [];
  for (const [label, after] of [["other text", `\n› [Pasted text #39 +19 lines]\n${composerFooter}`], ["empty box", `\n›   \n${composerFooter}`]] as const) {
    const { response } = await pendingAfterComposerReads([held, held, after]);
    rows.push([label, "promptInComposer" in response ? response.promptInComposer : "absent"]);
  }
  assert.deepEqual(rows, [["other text", "absent"], ["empty box", false]]);
});

void test("a brief that leaves the box during the settle wait leaves promptInComposer off", async () => {
  const held = `\n› Print the marker exactly.\n${composerFooter}`;
  const { response } = await pendingAfterComposerReads([held, held, held, held, `\n› \n${composerFooter}`]);
  assert.equal(response.type, "prompt.pending");
  assert.equal("promptInComposer" in response, false);
});

void test("an empty box before the brief is seen held is no evidence, and a brief that paints later gets its one nudge", async () => {
  const empty = `\n› \n${composerFooter}`;
  const held = `\n› Print the marker exactly.\n${composerFooter}`;
  const rows: Array<[string, unknown, readonly (readonly string[])[]]> = [];
  for (const [label, screens] of [["stays empty", [empty]], ["paints after an empty read", [empty, empty, held]]] as const) {
    const { response, keys } = await pendingAfterComposerReads(screens);
    rows.push([label, "promptInComposer" in response ? response.promptInComposer : "absent", keys]);
  }
  assert.deepEqual(rows, [["stays empty", "absent", []], ["paints after an empty read", true, [["enter"]]]]);
});

// Codex 0.174 rules its box above and below and paints no context footer.
const codexDraftScreen = readPromptFixture("codex-0.174.0-draft-ansi.txt");
const codexIdleScreen = readPromptFixture("codex-0.174.0-idle-ansi.txt");
const codexFreshScreen = readPromptFixture("codex-0.174.0-fresh-start-idle-ansi.txt");

void test("a brief held in Codex's ruled box gets one Enter nudge and then reads as held", async () => {
  // The captured idle screen with the placeholder row replaced by a brief that wraps onto a second row.
  const wrapped = codexFreshScreen.replace(/^.*Ask Codex to do anything.*$/mu, "\u203a Print the marker\n  exactly.\n  No parent orchestrator");
  const rows: Array<[string, unknown, readonly (readonly string[])[]]> = [];
  for (const [label, screen, brief] of [
    ["captured draft", codexDraftScreen, "a half typed draft"],
    ["wrapped multi-line brief", wrapped, "Print the marker exactly.\nNo parent orchestrator"],
  ] as const) {
    const { response, keys } = await pendingAfterComposerReads([screen], brief);
    rows.push([label, "promptInComposer" in response ? response.promptInComposer : "absent", keys]);
  }
  assert.deepEqual(rows, [["captured draft", true, [["enter"]]], ["wrapped multi-line brief", true, [["enter"]]]]);
});

void test("the placeholder in Codex's ruled box reads as an empty box", async () => {
  const rows: Array<[string, unknown]> = [];
  for (const [label, screen] of [["idle", codexIdleScreen], ["fresh start", codexFreshScreen]] as const) {
    const { response } = await pendingAfterComposerReads([codexDraftScreen, codexDraftScreen, screen], "a half typed draft");
    rows.push([label, "promptInComposer" in response ? response.promptInComposer : "absent"]);
  }
  assert.deepEqual(rows, [["idle", false], ["fresh start", false]]);
});

void test("a Codex question widget, a menu or an unruled screen reads as no input box", async () => {
  const brief = "a half typed draft";
  // Each refused screen holds the brief where a looser reader would find it, so a wrong Enter would show.
  const holdingBrief = (fixture: string): string => {
    const rows = stripVTControlCharacters(readPromptFixture(fixture)).split("\n");
    const promptRow = rows.findLastIndex((row) => row.includes("\u203a"));
    rows[promptRow] = `\u203a ${brief}`;
    return rows.join("\n");
  };
  const ruled = stripVTControlCharacters(codexDraftScreen).split("\n");
  const lowerRule = ruled.findLastIndex((row) => row.startsWith("\u2500"));
  const upperRule = ruled.slice(0, lowerRule).findLastIndex((row) => row.startsWith("\u2500"));
  const screens: Array<[string, string]> = [
    ...[
      "codex-0.162.1-queued-question-open-ansi.txt",
      "codex-0.162.1-queued-question-long-open-ansi.txt",
      "codex-0.162.1-windows-queued-question-open-ansi.txt",
      "codex-0.175.0-permissions-modal-ansi.txt",
      "codex-0.169.1-idle-ansi.txt",
    ].map((fixture): [string, string] => [fixture, holdingBrief(fixture)]),
    ["no upper rule", ruled.toSpliced(upperRule, 1).join("\n")],
    ["no lower rule", ruled.toSpliced(lowerRule, 1).join("\n")],
    ["no status row", ruled.slice(0, lowerRule + 1).join("\n")],
  ];
  const rows: Array<[string, unknown, readonly (readonly string[])[]]> = [];
  for (const [label, screen] of screens) {
    const first = await pendingAfterComposerReads([screen], brief);
    const after = await pendingAfterComposerReads([codexDraftScreen, codexDraftScreen, screen], brief);
    rows.push([label, "promptInComposer" in after.response ? after.response.promptInComposer : "absent", first.keys]);
  }
  assert.deepEqual(rows, screens.map(([label]) => [label, "absent", []]));
});

void test("a pasted-content marker holds the brief only when it is alone and counts the brief's characters", async () => {
  const screen = readPromptFixture("codex-0.179.0-pasted-brief-ansi.txt");
  // Codex counts characters after folding CRLF, so the emoji is one and each line break is one.
  const head = "Caf\u00e9 \u{1f9ea}\r\n\r\n- step\r\n";
  const brief = head + "x".repeat(3_617 - [...head.replaceAll("\r\n", "\n")].length);
  const marker = "[Pasted Content 3617 chars]";
  const rows: Array<[string, unknown, readonly (readonly string[])[]]> = [];
  for (const [label, shown, sent] of [
    ["matching length", screen, brief],
    ["one character more", screen, `${brief}x`],
    ["suffixed second paste", screen.replace(marker, `${marker} #2`), brief],
    ["two markers", screen.replace(marker, `${marker}${marker}`), brief],
    ["text beside it", screen.replace(marker, `${marker} and more`), brief],
  ] as const) {
    const { response, keys } = await pendingAfterComposerReads([shown], sent);
    rows.push([label, "promptInComposer" in response ? response.promptInComposer : "absent", keys]);
  }
  assert.deepEqual(rows, [
    ["matching length", true, [["enter"]]],
    ["one character more", "absent", []],
    ["suffixed second paste", "absent", []],
    ["two markers", "absent", []],
    ["text beside it", "absent", []],
  ]);
});

type Stepped = Readonly<{
  brief?: string; kickoff?: boolean; startsAtMs?: number; closesAtMs?: number;
  read?: (nowMs: number, call: number) => Promise<string> | undefined;
  keysReady?: Promise<void>;
}>;

/** A sessionless prompt on a stepped clock, with a screen chosen by the time and number of each read. */
async function confirmOnSteppedClock(
  screenAt: (nowMs: number) => string,
  { brief = "Print the marker exactly.", kickoff = true, startsAtMs, closesAtMs, read, keysReady }: Stepped = {},
) {
  const registry = createRegistry();
  const port = new RecordingPort();
  port.keysReady = keysReady;
  const locator = new MutableOccurrenceLocator();
  locator.occurrence = { paneId, agentId: "agent-keys", sessionId: null, agentStatus: "idle" };
  const clock = new SteppedClock();
  const connection = new AbortController();
  let working: (value: boolean) => void = () => undefined;
  let call = 0;
  const readRecent = (): Promise<string> => {
    call += 1;
    return read?.(clock.nowMs, call) ?? Promise.resolve(screenAt(clock.nowMs));
  };
  const handler = createHandler(registry, port, { readRecent }, {
    occurrenceLocator: locator,
    activity: {
      watchSession: () => () => undefined,
      watchAgent: (_nodeId, _agentId, listener) => { listener(false); working = listener; return () => undefined; },
    },
    deliveryTimeoutMs: 5_000,
    pollIntervalMs: 500,
    now: clock.clock,
    timer: clock.timer,
  });
  const claim = registry.claim(occurrenceLeaseKey("node-keys", "occurrence-keys"), ownerId, "stepped-claim");
  if (claim.type !== "lease.granted") throw new Error("expected the occurrence lease to be granted");
  let response: ServerMessage | undefined;
  let endedAtMs = 0;
  let checkedAtMs = 0;
  let deliveryNote: string | undefined;
  const sent = handler.deliverOccurrenceKeys(
    occurrenceKeysMessage(claim.epoch, { requestId: "occurrence-stepped", data: brief + "\r" }),
    ownerId,
    (accepted) => { checkedAtMs = clock.nowMs; deliveryNote = accepted.deliveryNote; },
    connection.signal,
    undefined, "automation", undefined, undefined, undefined,
    { kickoff },
  ).then((message) => { response = message; endedAtMs = clock.nowMs; });
  const step = async (): Promise<void> => {
    await drainMicrotasks();
    if (clock.nowMs === startsAtMs) working(true);
    if (clock.nowMs === closesAtMs) connection.abort();
    await drainMicrotasks();
    clock.advance(500);
  };
  while (response === undefined && clock.nowMs < 60_000) await step();
  await withTestDeadline(sent, "the prompt on the stepped clock");
  if (response === undefined) throw new Error("the prompt did not settle");
  // Time goes on after the answer, so an Enter from a check left running would be recorded.
  for (let later = 0; later < 6; later += 1) await step();
  return { response, keys: port.keysCalls.map(entry => entry.keys), keysNow: () => port.keysCalls.map(entry => entry.keys), checkedAtMs, endedAtMs, deliveryNote };
}

const emptyBox = "\n\u203a \n" + composerFooter;
const heldBox = "\n\u203a Print the marker exactly.\n" + composerFooter;
const pastedBox = "\n\u203a [Pasted Content 9000 chars]\n" + composerFooter;
const submitted = "\nPrint the marker exactly.\n" + emptyBox;
const longBrief = "x".repeat(9_000);
const composerOf = (response: ServerMessage): unknown => "promptInComposer" in response ? response.promptInComposer : "absent";

void test("a brief drawn after 14 s gets exactly one Enter and is reported held", async () => {
  for (const before of [emptyBox, "\n\u203a xxxx\n" + composerFooter]) {
    const { response, keys, endedAtMs } = await confirmOnSteppedClock(nowMs => nowMs < 14_000 ? before : pastedBox, { brief: longBrief });
    assert.deepEqual([response.type, composerOf(response), keys], ["prompt.pending", true, [["enter"]]]);
    assert.ok(endedAtMs <= 24_000, "ended at " + String(endedAtMs));
  }
});

void test("a browser reply of 9,000 characters with no start seen is checked and answered as before", async () => {
  const { keys, checkedAtMs, endedAtMs } = await confirmOnSteppedClock(() => emptyBox, { brief: longBrief, kickoff: false });
  assert.deepEqual([keys, checkedAtMs, endedAtMs], [[], 4_000, 9_000]);
});

void test("a first brief the feed reports starting is answered at once and gets no later Enter", async () => {
  for (const [screen, expected] of [[heldBox, [["enter"]]], [emptyBox, []]] as const) {
    const { response, keys, endedAtMs } = await confirmOnSteppedClock(() => screen, { startsAtMs: 2_500 });
    assert.deepEqual([response.type, endedAtMs, keys], ["prompt.accepted", 2_500, expected]);
  }
});

void test("a first brief seen only in the transcript is answered while the check is still waiting", async () => {
  const { response, keys, endedAtMs } = await confirmOnSteppedClock(nowMs => nowMs < 2_500 ? emptyBox : submitted);
  assert.partialDeepStrictEqual(response, { type: "prompt.accepted", startedBy: "text" });
  assert.deepEqual([endedAtMs, keys], [2_500, []]);
  // The transcript shows the start while the box still holds the brief, so only that start stops the Enter.
  const held = await confirmOnSteppedClock(nowMs => nowMs < 2_500 ? emptyBox : "\nPrint the marker exactly.\n" + heldBox);
  assert.deepEqual([held.response.type, held.keys], ["prompt.accepted", []]);
});

void test("a start seen while the Enter waits for the port presses nothing", async () => {
  let ready = (): void => undefined;
  const keysReady = new Promise<void>((resolve) => { ready = resolve; });
  const { response, keysNow } = await confirmOnSteppedClock(() => heldBox, { startsAtMs: 1_000, keysReady });
  assert.equal(response.type, "prompt.accepted");
  ready();
  await drainMicrotasks();
  assert.deepEqual(keysNow(), []);
});

void test("a transcript read open when the check ends and then failing does not end the watch", async () => {
  let failCheck: (error: Error) => void = () => undefined;
  // Read 2 is the check's first and read 3 the first look for the start.
  const { response } = await confirmOnSteppedClock(nowMs => nowMs < 500 ? emptyBox : submitted, {
    read: (_nowMs, call) => {
      if (call === 2) return new Promise<string>((_resolve, reject) => { failCheck = reject; });
      if (call !== 3) return undefined;
      return new Promise<string>((_resolve, reject) => {
        failCheck(new Error("pane read failed"));
        void drainMicrotasks().then(() => { reject(new Error("pane read failed")); });
      });
    },
  });
  assert.equal(response.type, "prompt.accepted");
});

void test("a box read still open when the start is seen presses nothing when it ends", async () => {
  for (const outcome of ["returns", "fails"] as const) {
    let finish = (): void => undefined;
    // Read 1 is the baseline and read 2 is the check's first.
    const { response, keysNow, endedAtMs } = await confirmOnSteppedClock(() => emptyBox, {
      startsAtMs: 1_000,
      read: (_nowMs, call) => call !== 2 ? undefined : new Promise<string>((resolve, reject) => {
        finish = outcome === "returns" ? () => { resolve(heldBox); } : () => { reject(new Error("pane read failed")); };
      }),
    });
    assert.deepEqual([response.type, endedAtMs], ["prompt.accepted", 1_000]);
    finish();
    await drainMicrotasks();
    assert.deepEqual(keysNow(), [], outcome);
  }
});

void test("a connection that closes while a first brief is drawn does not drop its Enter", async () => {
  const { response, keys, checkedAtMs } = await confirmOnSteppedClock(nowMs => nowMs < 3_000 ? emptyBox : heldBox, { closesAtMs: 1_500 });
  // The Enter at 3 s shortens the 20 s window to one delivery timeout.
  assert.equal(checkedAtMs, 7_000);
  assert.partialDeepStrictEqual(response, { type: "prompt.pending", promptInComposer: true, deliveryNote: "the connection closed before a start was seen" });
  assert.deepEqual(keys, [["enter"]]);
});

void test("a first brief never drawn is not confirmed after 20 s and gets no Enter", async () => {
  const { response, keys, checkedAtMs, endedAtMs, deliveryNote } = await confirmOnSteppedClock(() => emptyBox);
  assert.deepEqual([response.type, composerOf(response), keys, checkedAtMs, endedAtMs], ["prompt.pending", "absent", [], 24_000, 24_000]);
  assert.match(deliveryNote ?? "", /not visible in the active input box/u);
});

void test("a transcript read that fails while the check runs is tried again after it", async () => {
  // Read 3 is the first look for the start.
  const { response } = await confirmOnSteppedClock(nowMs => nowMs < 6_000 ? heldBox : submitted, {
    read: (_nowMs, call) => call === 3 ? Promise.reject(new Error("pane read failed")) : undefined,
  });
  assert.equal(response.type, "prompt.accepted");
});

void test("session.prompt with delivery queue returns prompt.delivered without waiting for turn start", async () => {
  const leases = createRegistry();
  const epoch = claimLease(leases);
  const port = new RecordingPort();
  const observedPrompts: string[] = [];
  const handler = createHandler(leases, port, {
    readRecent: () => {
      observedPrompts.push("readRecent");
      return Promise.resolve("");
    },
    onSessionStarted: () => () => undefined,
    onSessionWorking: () => () => undefined,
    onSessionCleared: () => () => undefined,
    onSessionEnded: () => () => undefined,
  }, {
    deliveryTimeoutMs: 5_000,
    pollIntervalMs: 50,
    observationLines: 40,
    timer: (delayMs, callback) => {
      void delayMs;
      void callback;
      return () => undefined;
    },
  });

  const reply = await handler.handleClientMessage({
    type: "session.prompt",
    requestId: "queue-req-1",
    nodeId: leaseKey.nodeId,
    sessionId: leaseKey.sessionId,
    epoch,
    prompt: "stay queued",
    delivery: "queue",
  }, ownerId, undefined, undefined, undefined, "operator");

  assert.equal(reply.type, "prompt.delivered");
  assert.equal((port.promptCalls[0] as { delivery?: string } | undefined)?.delivery, "queue");
  assert.deepEqual(observedPrompts, []);

  const commandWithDelivery = await handler.handleClientMessage({
    type: "session.prompt",
    requestId: "cmd-with-delivery",
    nodeId: leaseKey.nodeId,
    sessionId: leaseKey.sessionId,
    epoch,
    prompt: "/clear",
    sessionCommand: true,
    delivery: "queue",
  }, ownerId, undefined, undefined, undefined, "operator");
  assert.equal(commandWithDelivery.type, "error");
  assert.equal(commandWithDelivery.code, "validation-failed");
  assert.equal(port.promptCalls.length, 1);
});
