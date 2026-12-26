import assert from "node:assert/strict";
import test from "node:test";
import {
  PaneFrameRing,
  PaneFrameTooLargeError,
  attachPane,
  type PaneAttachClient,
  type PaneFrame,
  type PaneFrameListener,
  type PaneFrameSource,
  type PaneSourceFailureListener,
  type PaneStreamMessage,
} from "../src/attach/index.ts";

const TEST_STALLED_SEND_TIMEOUT_MS = 100;
const TEST_REBASELINE_TIMEOUT_MS = 1_000;
const TEST_GEOMETRY = { width: 80, height: 24 } as const;

function bytesFromText(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function textFromBytes(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function decodeMessageText(message: PaneStreamMessage): string {
  if (message.type === "pane.resync-required") {
    throw new Error("a resync-required message carries no bytes");
  }
  return textFromBytes(new Uint8Array(Buffer.from(message.data, "base64")));
}

class DeferredValue<TValue> {
  public readonly promise: Promise<TValue>;
  private resolveValue: ((value: TValue) => void) | undefined;
  private rejectValue: ((error: unknown) => void) | undefined;

  public constructor() {
    this.promise = new Promise<TValue>((resolve, reject) => {
      this.resolveValue = resolve;
      this.rejectValue = reject;
    });
  }

  public resolve(value: TValue): void {
    this.resolveValue?.(value);
  }

  public reject(error: unknown): void {
    this.rejectValue?.(error);
  }
}

/**
 * Models the connector's adapter: every emitted frame advances one shared sequence, and a
 * re-observe mints a greater observation epoch whose full frame covers everything emitted so far.
 */
class ScriptedFrameSource implements PaneFrameSource {
  private readonly listeners = new Set<PaneFrameListener>();
  private readonly failureListeners = new Set<PaneSourceFailureListener>();
  private readonly screenByteLength: number;
  private readonly requestedGeometries: Array<Readonly<{ width: number; height: number }> | undefined> = [];
  private screenText = "";
  private emittedTextValue = "";
  private observationEpoch = 0;
  private sequence = 0;
  private snapshotReadCount = 0;
  private unsubscribeCount = 0;
  private readonly snapshotGates: Array<DeferredValue<void>> = [];
  private readonly snapshotFailures: Error[] = [];
  private readonly oversizedSnapshots: number[] = [];
  private staleSnapshotEpoch = false;
  private nextSnapshotGeometry: Readonly<{ width: number; height: number }> | undefined;

  public constructor(screenByteLength = 12) {
    this.screenByteLength = screenByteLength;
  }

  public get listenerCount(): number {
    return this.listeners.size;
  }

  public get readCount(): number {
    return this.snapshotReadCount;
  }

  public get releaseCount(): number {
    return this.unsubscribeCount;
  }

  public get currentObservationEpoch(): number {
    return this.observationEpoch;
  }

  public get screen(): string {
    return this.screenText;
  }

  public get emitted(): string {
    return this.emittedTextValue;
  }

  public get observerGeometries(): readonly (Readonly<{ width: number; height: number }> | undefined)[] {
    return this.requestedGeometries;
  }

  public subscribe(listener: PaneFrameListener, onFailure?: PaneSourceFailureListener): () => void {
    this.listeners.add(listener);
    if (onFailure !== undefined) {
      this.failureListeners.add(onFailure);
    }
    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.unsubscribeCount += 1;
      this.listeners.delete(listener);
    };
  }

  public readSnapshot(geometry?: Readonly<{ width: number; height: number }>): Promise<PaneFrame> {
    this.snapshotReadCount += 1;
    this.requestedGeometries.push(geometry);
    const failure = this.snapshotFailures.shift();
    if (failure !== undefined) {
      return Promise.reject(failure);
    }
    const oversizedByteLength = this.oversizedSnapshots.shift();
    const gate = this.snapshotGates.shift();
    const resized = this.nextSnapshotGeometry;
    this.nextSnapshotGeometry = undefined;
    this.observationEpoch = this.staleSnapshotEpoch
      ? this.observationEpoch
      : this.observationEpoch + 1;
    const observationEpoch = Math.max(1, this.observationEpoch);
    const buildFrame = (): PaneFrame => ({
      observationEpoch,
      sequence: this.sequence,
      full: true,
      geometry: { ...(resized ?? geometry ?? TEST_GEOMETRY) },
      bytes: bytesFromText(
        oversizedByteLength === undefined ? this.screenText : "x".repeat(oversizedByteLength),
      ),
    });
    return gate === undefined ? Promise.resolve(buildFrame()) : gate.promise.then(buildFrame);
  }

  public holdSnapshot(): DeferredValue<void> {
    const gate = new DeferredValue<void>();
    this.snapshotGates.push(gate);
    return gate;
  }

  public failNextSnapshot(error: Error): void {
    this.snapshotFailures.push(error);
  }

  public resizeNextSnapshot(geometry: Readonly<{ width: number; height: number }>): void {
    this.nextSnapshotGeometry = geometry;
  }

  public oversizeNextSnapshot(byteLength: number): void {
    this.oversizedSnapshots.push(byteLength);
  }

  public repeatObservationEpoch(): void {
    this.staleSnapshotEpoch = true;
  }

  public loseLeg(): void {
    for (const listener of [...this.failureListeners]) {
      listener({ kind: "leg-lost", reason: "the link went away" });
    }
  }

  public emitDiff(text: string): PaneFrame {
    this.emittedTextValue += text;
    this.screenText = (this.screenText + text).slice(-this.screenByteLength);
    this.sequence += 1;
    return this.emit({
      observationEpoch: Math.max(1, this.observationEpoch),
      sequence: this.sequence,
      full: false,
      geometry: { ...TEST_GEOMETRY },
      bytes: bytesFromText(text),
    });
  }

  public emitFull(text: string): PaneFrame {
    this.emittedTextValue += text;
    this.screenText = text.slice(-this.screenByteLength);
    this.sequence += 1;
    return this.emit({
      observationEpoch: Math.max(1, this.observationEpoch),
      sequence: this.sequence,
      full: true,
      geometry: { ...TEST_GEOMETRY },
      bytes: bytesFromText(text),
    });
  }

  public emit(paneFrame: PaneFrame): PaneFrame {
    for (const listener of [...this.listeners]) {
      listener(paneFrame);
    }
    return paneFrame;
  }
}

class RecordingClient implements PaneAttachClient {
  public readonly messages: PaneStreamMessage[] = [];
  public readonly closeReasons: string[] = [];
  public sendError: Error | undefined;
  private readonly sendGates: Array<DeferredValue<void>> = [];

  public send(message: PaneStreamMessage): void | Promise<void> {
    if (this.sendError !== undefined) {
      const error = this.sendError;
      this.sendError = undefined;
      throw error;
    }
    this.messages.push(message);
    const gate = this.sendGates.shift();
    return gate === undefined ? undefined : gate.promise;
  }

  public close(reason: string): void {
    this.closeReasons.push(reason);
  }

  public holdNextSend(): DeferredValue<void> {
    const gate = new DeferredValue<void>();
    this.sendGates.push(gate);
    return gate;
  }

  public get outputs(): PaneStreamMessage[] {
    return this.messages.filter((message) => message.type === "pane.output");
  }

  public reconstruct(): string {
    return this.messages
      .filter((message) => message.type !== "pane.resync-required")
      .map((message) => decodeMessageText(message))
      .join("");
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let iteration = 0; iteration < 8; iteration += 1) {
    await Promise.resolve();
  }
}

function attachOptions(
  overrides: Partial<Parameters<typeof attachPane>[3]> = {},
): Parameters<typeof attachPane>[3] {
  return {
    paneId: "pane-1",
    requestId: "attach-1",
    maxQueueBytes: 1_024,
    stalledSendTimeoutMs: TEST_STALLED_SEND_TIMEOUT_MS,
    rebaselineTimeoutMs: TEST_REBASELINE_TIMEOUT_MS,
    ...overrides,
  };
}

void test("a smaller second observer resizes every live attachment", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(1_024);
  const firstClient = new RecordingClient();
  const secondClient = new RecordingClient();
  const firstGeometry = { width: 132, height: 50 } as const;
  const secondGeometry = { width: 80, height: 24 } as const;

  const firstHandle = await attachPane(
    source,
    ring,
    firstClient,
    attachOptions({ requestId: "attach-first", geometry: firstGeometry }),
  );
  const secondHandle = await attachPane(
    source,
    ring,
    secondClient,
    attachOptions({ requestId: "attach-second", geometry: secondGeometry }),
  );

  const firstResize = firstClient.outputs.at(-1);
  const secondSnapshot = secondClient.messages.find((message) => message.type === "pane.snapshot");
  assert.equal(firstResize?.type, "pane.output");
  assert.ok(secondSnapshot !== undefined && secondSnapshot.type === "pane.snapshot");
  if (firstResize?.type === "pane.output") {
    assert.equal(firstResize.full, true);
    assert.equal(firstResize.epochReason, "resize");
    assert.deepEqual(firstResize.geometry, secondGeometry);
  }
  assert.equal(secondSnapshot.full, true);
  assert.equal(secondSnapshot.epochReason, "resize");
  assert.deepEqual(secondSnapshot.geometry, secondGeometry);
  assert.deepEqual(source.observerGeometries, [firstGeometry, secondGeometry]);

  secondHandle.detach();
  await flushMicrotasks();
  const secondResize = firstClient.outputs.at(-1);
  assert.equal(secondResize?.type, "pane.output");
  if (secondResize?.type === "pane.output") {
    assert.equal(secondResize.full, true);
    assert.equal(secondResize.epochReason, "resize");
    assert.deepEqual(secondResize.geometry, firstGeometry);
  }
  assert.deepEqual(source.observerGeometries, [firstGeometry, secondGeometry, firstGeometry]);
  firstHandle.detach();
});

void test("attach serves the chain as its snapshot and then streams frames in order", async () => {
  const source = new ScriptedFrameSource(64);
  const ring = new PaneFrameRing(1_024);
  const client = new RecordingClient();
  source.emitDiff("before attach\n");

  const handle = await attachPane(source, ring, client, attachOptions());
  source.emitDiff("first\n");
  source.emitDiff("second\n");
  await flushMicrotasks();

  const snapshot = client.messages[0];
  assert.equal(snapshot?.type, "pane.snapshot");
  assert.equal(snapshot.truncated, false);
  assert.equal(snapshot.full, true);
  assert.equal(snapshot.epochReason, "resubscribe");
  assert.deepEqual(snapshot.geometry, { width: 80, height: 24 });
  assert.equal(decodeMessageText(snapshot), "before attach\n");
  assert.deepEqual(
    client.outputs.map((message) => decodeMessageText(message)),
    ["first\n", "second\n"],
  );
  assert.deepEqual(
    client.outputs.map((message) => message.type === "pane.output" && message.full),
    [false, false],
  );
  assert.equal(client.reconstruct(), source.emitted);
  handle.detach();
});

/** Position of each output in its client's stream, which is what decides reset or no reset. */
function outputPlaces(client: RecordingClient): readonly (readonly [number, number, boolean])[] {
  return client.outputs.map((message) => message.type === "pane.output"
    ? [message.epoch, message.sequence, message.full] as const
    : [0, 0, false] as const);
}

/** A 24 byte ring holds three of these; the fourth overflows it and the host re-observes. */
function overflowHistory(source: ScriptedFrameSource): void {
  for (const text of ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd"]) {
    source.emitDiff(text);
  }
}

void test("a history overflow gives an in-step page the new full frame as its next output", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(24);
  const client = new RecordingClient();

  const handle = await attachPane(source, ring, client, attachOptions());
  const snapshotEpoch = client.messages[0]!.epoch;
  overflowHistory(source);
  await flushMicrotasks();
  const redraw = client.outputs.at(-1)!;
  assert.equal(decodeMessageText(redraw), source.screen);
  source.emitDiff("eeee");
  await flushMicrotasks();

  assert.deepEqual(outputPlaces(client), [1, 2, 3, 4, 5].map((sequence) => [snapshotEpoch, sequence, false]));
  assert.equal(source.readCount, 2);

  const later = new RecordingClient();
  const laterHandle = await attachPane(source, ring, later, attachOptions({ requestId: "attach-2" }));
  const snapshot = later.messages[0]!;
  assert.equal(snapshot.type === "pane.snapshot" && snapshot.full, true);
  assert.equal(decodeMessageText(snapshot), `${decodeMessageText(redraw)}eeee`);
  assert.equal(source.readCount, 2);
  handle.detach();
  laterHandle.detach();
});

void test("at a history overflow a page one frame behind starts a new epoch and an in-step page does not", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(24);
  const current = new RecordingClient();
  const behind = new RecordingClient();

  const currentHandle = await attachPane(source, ring, current, attachOptions());
  const behindHandle = await attachPane(source, ring, behind, attachOptions({ requestId: "attach-2" }));
  const behindEpoch = behind.messages[0]!.epoch;
  // The first diff stays in flight, so the two after it wait in this page's queue.
  const gate = behind.holdNextSend();
  overflowHistory(source);
  await flushMicrotasks();
  gate.resolve();
  await flushMicrotasks();

  assert.equal(current.outputs.at(-1)!.epoch, current.messages[0]!.epoch);
  assert.deepEqual(outputPlaces(current).map(([, , full]) => full), [false, false, false, false]);
  const redraw = behind.outputs.at(-1)!;
  assert.equal(redraw.type === "pane.output" && redraw.full, true);
  assert.ok(redraw.epoch > behindEpoch);
  assert.equal(decodeMessageText(redraw), source.screen);
  currentHandle.detach();
  behindHandle.detach();
});

void test("a history overflow that comes back at another size starts a new epoch", async () => {
  const source = new ScriptedFrameSource();
  const client = new RecordingClient();

  const handle = await attachPane(source, new PaneFrameRing(24), client, attachOptions());
  source.resizeNextSnapshot({ width: 100, height: 30 });
  overflowHistory(source);
  await flushMicrotasks();

  const redraw = client.outputs.at(-1)!;
  assert.equal(redraw.type === "pane.output" && redraw.full, true);
  assert.ok(redraw.epoch > client.messages[0]!.epoch);
  handle.detach();
});

void test("a full frame of another size inside one observation still reaches the page as full", async () => {
  const source = new ScriptedFrameSource();
  const client = new RecordingClient();

  const handle = await attachPane(source, new PaneFrameRing(1_024), client, attachOptions());
  source.emitDiff("aaaaaaaa");
  source.emit({
    observationEpoch: 1,
    sequence: 2,
    full: true,
    geometry: { width: 100, height: 30 },
    bytes: bytesFromText("resized screen"),
  });
  await flushMicrotasks();

  const resized = client.outputs.at(-1)!;
  assert.equal(resized.type === "pane.output" && resized.full, true);
  assert.deepEqual(resized.type === "pane.output" && resized.geometry, { width: 100, height: 30 });
  assert.equal(resized.epoch, client.messages[0]!.epoch);
  handle.detach();
});

void test("a repaint in the middle of a stream reaches an in-step page as its next output", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(1_024);
  const client = new RecordingClient();

  const handle = await attachPane(source, ring, client, attachOptions());
  source.emitDiff("aaaaaaaa");
  await flushMicrotasks();
  source.emitFull("repainted");
  await flushMicrotasks();
  source.emitDiff("bbbb");
  await flushMicrotasks();

  const epoch = client.messages[0]!.epoch;
  assert.deepEqual(outputPlaces(client), [[epoch, 1, false], [epoch, 2, false], [epoch, 3, false]]);
  assert.deepEqual(client.outputs.map((message) => message.type === "pane.output" && message.redraw), [undefined, true, undefined]);
  assert.equal(source.readCount, 1);

  const later = new RecordingClient();
  const laterHandle = await attachPane(source, ring, later, attachOptions({ requestId: "attach-2" }));
  assert.equal(decodeMessageText(later.messages[0]!), "repaintedbbbb", "the history starts at the repaint");
  handle.detach();
  laterHandle.detach();
});

void test("a repaint reaches a page with a frame still waiting as full", async () => {
  const source = new ScriptedFrameSource();
  const client = new RecordingClient();

  const handle = await attachPane(source, new PaneFrameRing(1_024), client, attachOptions());
  const gate = client.holdNextSend();
  source.emitDiff("aaaaaaaa");
  source.emitDiff("bbbbbbbb");
  source.emitFull("repainted");
  gate.resolve();
  await flushMicrotasks();

  assert.deepEqual(outputPlaces(client).map(([, , full]) => full), [false, false, true]);
  handle.detach();
});

void test("the first full frame of a new observation reaches an up-to-date page as full", async () => {
  const source = new ScriptedFrameSource();
  const client = new RecordingClient();

  const handle = await attachPane(source, new PaneFrameRing(1_024), client, attachOptions());
  source.emitDiff("aaaaaaaa");
  await flushMicrotasks();
  source.emit({ observationEpoch: 2, sequence: 2, full: true, geometry: { ...TEST_GEOMETRY }, bytes: bytesFromText("new") });
  await flushMicrotasks();

  const epoch = client.messages[0]!.epoch;
  assert.deepEqual(outputPlaces(client), [[epoch, 1, false], [epoch + 1, 2, true]]);
  handle.detach();
});

void test("a full frame after a skipped one reaches the page as full", async () => {
  const source = new ScriptedFrameSource();
  const client = new RecordingClient();

  const handle = await attachPane(source, new PaneFrameRing(1_024), client, attachOptions());
  source.emitDiff("aaaaaaaa");
  await flushMicrotasks();
  // The host reads the screen again; that screen's number happens to be the next this page expects.
  const gate = source.holdSnapshot();
  source.emit({ observationEpoch: 1, sequence: 3, full: true, geometry: { ...TEST_GEOMETRY }, bytes: bytesFromText("gap") });
  source.emitDiff("lost");
  gate.resolve();
  await flushMicrotasks();

  const epoch = client.messages[0]!.epoch;
  assert.deepEqual(outputPlaces(client), [[epoch, 1, false], [epoch + 1, 2, true]]);
  assert.equal(source.readCount, 2);
  handle.detach();
});

void test("the full frame after a lost link reaches the page as full, though its numbers continue", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(1_024);
  const client = new RecordingClient();

  const handle = await attachPane(source, ring, client, attachOptions());
  source.emitDiff("aaaaaaaa");
  await flushMicrotasks();
  // The replacement counts its observations from one, and its sequence happens to be the next.
  source.repeatObservationEpoch();
  const gate = source.holdSnapshot();
  source.loseLeg();
  ring.forgetObservationEpochs();
  source.emitDiff("lost");
  gate.resolve();
  await flushMicrotasks();

  const epoch = client.messages[0]!.epoch;
  assert.deepEqual(outputPlaces(client), [[epoch, 1, false], [epoch + 1, 2, true]]);
  handle.detach();
});

void test("a late frame from the abandoned observation is never delivered", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(24);
  const client = new RecordingClient();

  const handle = await attachPane(source, ring, client, attachOptions());
  source.emitDiff("aaaaaaaa");
  source.emitDiff("bbbbbbbb");
  source.emitDiff("cccccccc");
  source.emitDiff("dddddddd");
  await flushMicrotasks();
  const messageCountAfterRecovery = client.messages.length;

  source.emit({
    observationEpoch: 1,
    sequence: 99,
    full: false,
    geometry: { ...TEST_GEOMETRY },
    bytes: bytesFromText("from the abandoned observation"),
  });
  await flushMicrotasks();

  assert.equal(client.messages.length, messageCountAfterRecovery);
  assert.equal(
    client.reconstruct().includes("from the abandoned observation"),
    false,
  );
  handle.detach();
});

void test("a slow consumer is resynced while a fast one keeps every frame", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(1_024);
  const fastClient = new RecordingClient();
  const slowClient = new RecordingClient();

  const fastHandle = await attachPane(source, ring, fastClient, attachOptions());
  const slowHandle = await attachPane(
    source,
    ring,
    slowClient,
    attachOptions({ requestId: "attach-2", maxQueueBytes: 8 }),
  );
  slowClient.holdNextSend();
  source.emitDiff("0123456789");
  await flushMicrotasks();

  const slowFailure = slowClient.messages.at(-1);
  if (slowFailure?.type !== "pane.resync-required") {
    throw new Error("the slow consumer must be resynced");
  }
  assert.equal(slowFailure.reason, "slow-consumer");
  assert.deepEqual(
    fastClient.outputs.map((message) => decodeMessageText(message)),
    ["0123456789"],
  );
  fastHandle.detach();
  slowHandle.detach();
});

void test("a chain longer than the attach queue is re-baselined, so the attach gets a snapshot", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(1_024);
  const watchingClient = new RecordingClient();
  const attachingClient = new RecordingClient();
  const watchingHandle = await attachPane(source, ring, watchingClient, attachOptions());
  for (let frameIndex = 0; frameIndex < 10; frameIndex += 1) {
    source.emitDiff(`diff-${String(frameIndex).padStart(4, "0")}`);
  }
  await flushMicrotasks();

  const attachingHandle = await attachPane(
    source,
    ring,
    attachingClient,
    attachOptions({ requestId: "attach-2", maxQueueBytes: 64 }),
  );

  const snapshot = attachingClient.messages[0];
  if (snapshot?.type !== "pane.snapshot") {
    throw new Error(`the attach must get a snapshot, got ${snapshot?.type ?? "nothing"}`);
  }
  assert.equal(decodeMessageText(snapshot), source.screen);
  assert.equal(snapshot.epochReason, "resubscribe");
  assert.equal(source.readCount, 2);
  const watchingBaseline = watchingClient.outputs.at(-1);
  assert.equal(watchingBaseline?.type === "pane.output" && watchingBaseline.full, true);
  assert.equal(decodeMessageText(watchingBaseline!), source.screen);
  watchingHandle.detach();
  attachingHandle.detach();
});

void test("a full frame larger than the attach queue is not re-observed on every attach", async () => {
  const source = new ScriptedFrameSource(128);
  const ring = new PaneFrameRing(1_024);
  const watchingClient = new RecordingClient();
  const attachingClient = new RecordingClient();
  const watchingHandle = await attachPane(source, ring, watchingClient, attachOptions());
  source.emitFull("x".repeat(100));
  source.emitDiff("tail");
  await flushMicrotasks();

  const attachingHandle = await attachPane(
    source,
    ring,
    attachingClient,
    attachOptions({ requestId: "attach-2", maxQueueBytes: 64 }),
  );

  const refusal = attachingClient.messages[0];
  assert.equal(refusal?.type === "pane.resync-required" && refusal.reason, "slow-consumer");
  assert.equal(source.readCount, 1);
  watchingHandle.detach();
  attachingHandle.detach();
});

void test("aborting one attachment leaves the shared feed serving the other", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(1_024);
  const firstClient = new RecordingClient();
  const secondClient = new RecordingClient();
  const controller = new AbortController();

  const firstHandle = await attachPane(
    source,
    ring,
    firstClient,
    attachOptions({ signal: controller.signal }),
  );
  const secondHandle = await attachPane(
    source,
    ring,
    secondClient,
    attachOptions({ requestId: "attach-2" }),
  );
  assert.equal(source.listenerCount, 1);
  controller.abort();
  source.emitDiff("after abort\n");
  await flushMicrotasks();

  assert.equal(firstClient.outputs.length, 0);
  assert.deepEqual(
    secondClient.outputs.map((message) => decodeMessageText(message)),
    ["after abort\n"],
  );
  void firstHandle;
  secondHandle.detach();
  assert.equal(source.listenerCount, 0);
});

void test("an oversized first full frame fails the attach loudly", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(8);
  const client = new RecordingClient();
  source.oversizeNextSnapshot(64);

  await assert.rejects(
    attachPane(source, ring, client, attachOptions()),
    PaneFrameTooLargeError,
  );
  assert.equal(client.messages.length, 0);
  assert.equal(source.listenerCount, 0);
});

void test("two attachments share one source subscription and each frame is indexed once", async () => {
  const source = new ScriptedFrameSource();
  const ring = new PaneFrameRing(1_024);
  const firstClient = new RecordingClient();
  const secondClient = new RecordingClient();

  const firstHandle = await attachPane(source, ring, firstClient, attachOptions());
  const secondHandle = await attachPane(
    source,
    ring,
    secondClient,
    attachOptions({ requestId: "attach-2" }),
  );
  assert.equal(source.listenerCount, 1);
  assert.equal(source.readCount, 1);
  source.emitDiff("shared\n");
  await flushMicrotasks();

  assert.deepEqual(
    firstClient.outputs.map((message) => decodeMessageText(message)),
    ["shared\n"],
  );
  assert.deepEqual(
    secondClient.outputs.map((message) => decodeMessageText(message)),
    ["shared\n"],
  );
  assert.notEqual(firstClient.messages[0]?.epoch, secondClient.messages[0]?.epoch);
  firstHandle.detach();
  secondHandle.detach();
  assert.equal(source.releaseCount, 1);
});
