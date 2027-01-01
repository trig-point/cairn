import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import test, { afterEach } from "node:test";
import fc from "fast-check";
import {
  type AgentSpawnManagedMessage, type AgentSpawnMessage,
  PROTOCOL_VERSION_MAX,
  DIRECTOR_INBOX_PROTOCOL_VERSION_MIN,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  LEASE_RENEW_CAPABILITY,
  type ServerMessage,
  type GlossaryDefinitionMessage,
  GLOSSARY_TERM_MAX_CHARS,
  parseServerMessage,
} from "@cairn/contract";
import type { InventoryPosition } from "@cairn/contract/fleet";
import { DEFAULT_INSTALL_FEED } from "@cairn/contract/install-config";
import WebSocket, { type RawData } from "ws";
import {
  PaneBaselineTimeoutError,
  PaneFrameRing,
  PaneSourceFailedError,
  paneChainBytes,
  type PaneFrameListener,
  type PaneFrame,
  type PaneFrameSource,
} from "../src/attach/index.ts";
import type {
  PaneSourceProvider,
  PaneSourceTarget,
} from "../src/attach/pane-sources.ts";
import {
  FeedConsumer,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "../src/feed/index.ts";
import { createFleetHealthReader, fleetLaneCredentials, fleetReviewCredentials } from "../src/fleet-health.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { LeaseRegistry, occurrenceLeaseKey } from "../src/lease/index.ts";
import {
  MAX_IN_FLIGHT_FRAMES_PER_SESSION,
  SessionInputHandler,
  type DaemonInputPort,
  type PaneObserver,
  type SessionLocator,
} from "../src/input/index.ts";
import {
  FeedLeaseRouterController,
  MessageRouter,
  type PaneAttachRuntimeOptions,
  type RouterDispositionTable,
  type RouterHandlerContext,
} from "../src/router/index.ts";
import type { SpawnHandler, SpawnRequester } from "../src/spawn/index.ts";
import type { SidecarConnection, SidecarHandle } from "../src/sidecar.ts";
import { TEST_OPERATOR_ACCESS,
  closeTestSidecar,
  closeWebSocket,
  openLocalPage,
  openWebSocket,
  sidecarConfig,
  startHandshakeTestSidecar,
  TEST_HANG_CEILING_MILLISECONDS,
  VALID_TOKEN,
  waitForTestCondition,
  withTestDeadline,
} from "./helpers.mts";

const discriminatorRemovedFixture: ReadonlySet<string> = {
  has: () => true,
  size: 0,
  entries: () => new Set<string>().entries(),
  forEach: () => undefined,
  keys: () => new Set<string>().keys(),
  values: () => new Set<string>().values(),
  [Symbol.iterator]: () => new Set<string>()[Symbol.iterator](),
};
// Router overflow tests use small queue bounds.
const TEST_PANE_ATTACH_OPTIONS: PaneAttachRuntimeOptions = {
  maxQueueBytes: 100,
  stalledSendTimeoutMs: 100,
  maxFrameRingBytes: 1_024,
  rebaselineTimeoutMs: 1_000,
};
const TEST_PANE_TARGET: PaneSourceTarget = {
  nodeId: "node-router",
  sessionId: "session-router",
  paneId: "pane-router",
};

const ROUTER_TEST_GEOMETRY = { width: 80, height: 24 } as const;
// Short enough that a closed socket's release lands inside a test, long enough that a test which
// reconnects deliberately still has a window to present its resume token in.
const ROUTER_FIXTURE_RESUME_WINDOW_MS = 25;



class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId = "node-router";
  public readonly heartbeatIntervalMs = 10_000;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;
  private unsubscribeCallCount = 0;

  public get listenerCount(): number {
    return this.listener === undefined ? 0 : 1;
  }

  public get unsubscribeCount(): number {
    return this.unsubscribeCallCount;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.unsubscribeCallCount += 1;
      this.listener = undefined;
      this.lifecycle = undefined;
    };
  }

  public open(): void {
    this.requireLifecycle().open();
  }

  public close(reason: string): void {
    this.requireLifecycle().closed(reason);
  }

  public emit(event: RawFeedEvent, inventory?: InventoryPosition | null): void {
    const listener = this.listener;
    if (listener === undefined) {
      throw new Error("scripted feed has no listener");
    }
    listener(event, inventory);
  }

  private requireLifecycle(): FeedSourceLifecycle {
    if (this.lifecycle === undefined) {
      throw new Error("scripted feed has no lifecycle");
    }
    return this.lifecycle;
  }
}

class DeferredValue<TValue> {
  public readonly promise: Promise<TValue>;
  private resolvePromise: ((value: TValue) => void) | undefined;
  private rejectPromise: ((error: unknown) => void) | undefined;

  public constructor() {
    this.promise = new Promise<TValue>((resolve, reject) => {
      this.resolvePromise = resolve;
      this.rejectPromise = reject;
    });
  }

  public resolve(value: TValue): void {
    this.resolvePromise?.(value);
  }

  public reject(error: unknown): void {
    this.rejectPromise?.(error);
  }
}

function concatenatePaneBytes(byteArrays: readonly Uint8Array[]): Uint8Array {
  const totalLength = byteArrays.reduce(
    (currentLength, byteArray) => currentLength + byteArray.byteLength,
    0,
  );
  const combinedBytes = new Uint8Array(totalLength);
  let writeOffset = 0;
  for (const byteArray of byteArrays) {
    combinedBytes.set(byteArray, writeOffset);
    writeOffset += byteArray.byteLength;
  }
  return combinedBytes;
}

class ScriptedPaneSource implements PaneFrameSource {
  private readonly chunks: Uint8Array[] = [];
  private readonly listeners = new Set<PaneFrameListener>();
  private readonly snapshotGates: Array<DeferredValue<void>> = [];
  private readonly snapshotFailures: unknown[] = [];
  private readonly requestedGeometries: Array<Readonly<{ width: number; height: number }> | undefined> = [];
  private totalLength = 0;
  private snapshotReadCount = 0;
  private snapshotUnsubscribeCount = 0;
  private snapshotEmitCount = 0;
  private observationEpoch = 0;
  private frameSequence = 0;
  private geometry = ROUTER_TEST_GEOMETRY;

  public get listenerCount(): number {
    return this.listeners.size;
  }

  public get readCount(): number {
    return this.snapshotReadCount;
  }

  public get unsubscribeCount(): number {
    return this.snapshotUnsubscribeCount;
  }

  public get emitCount(): number {
    return this.snapshotEmitCount;
  }

  public get observerGeometries(): readonly (Readonly<{ width: number; height: number }> | undefined)[] {
    return this.requestedGeometries;
  }

  public currentBytes(): Uint8Array {
    return concatenatePaneBytes(this.chunks);
  }

  public subscribe(listener: PaneFrameListener): () => void {
    this.listeners.add(listener);
    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.snapshotUnsubscribeCount += 1;
      this.listeners.delete(listener);
    };
  }

  public readSnapshot(geometry?: Readonly<{ width: number; height: number }>): Promise<PaneFrame> {
    this.snapshotReadCount += 1;
    this.requestedGeometries.push(geometry);
    this.geometry = geometry ?? this.geometry;
    const failure = this.snapshotFailures.shift();
    if (failure !== undefined) {
      return Promise.reject(
        failure instanceof Error
          ? failure
          : new Error(typeof failure === "string" ? failure : "Pane snapshot failed"),
      );
    }
    this.observationEpoch += 1;
    const observationEpoch = this.observationEpoch;
    const buildFrame = (): PaneFrame => ({
      observationEpoch,
      sequence: this.frameSequence,
      full: true,
      geometry: { ...this.geometry },
      bytes: concatenatePaneBytes(this.chunks),
    });
    const snapshotGate = this.snapshotGates.shift();
    if (snapshotGate === undefined) {
      return Promise.resolve(buildFrame());
    }
    return snapshotGate.promise.then(buildFrame);
  }

  public holdSnapshot(): DeferredValue<void> {
    const snapshotGate = new DeferredValue<void>();
    this.snapshotGates.push(snapshotGate);
    return snapshotGate;
  }

  public failNextSnapshot(error: unknown): void {
    this.snapshotFailures.push(error);
  }

  public emit(bytes: Uint8Array): void {
    const copiedBytes = bytes.slice();
    this.snapshotEmitCount += 1;
    this.chunks.push(copiedBytes);
    this.totalLength += copiedBytes.byteLength;
    this.frameSequence += 1;
    const frame: PaneFrame = {
      observationEpoch: Math.max(1, this.observationEpoch),
      sequence: this.frameSequence,
      full: false,
      geometry: { ...this.geometry },
      bytes: copiedBytes.slice(),
    };
    for (const listener of [...this.listeners]) {
      listener(frame);
    }
  }
}

class ScriptedPaneSourceProvider implements PaneSourceProvider {
  private readonly entries = new Map<string, {
    source: ScriptedPaneSource;
    ring: PaneFrameRing;
  }>();

  public configure(
    target: PaneSourceTarget,
    source: ScriptedPaneSource,
    ring: PaneFrameRing = new PaneFrameRing(1_024),
  ): void {
    this.entries.set(JSON.stringify([target.nodeId, target.sessionId, target.paneId]), {
      source,
      ring,
    });
  }

  public remove(target: PaneSourceTarget): void {
    this.entries.delete(JSON.stringify([target.nodeId, target.sessionId, target.paneId]));
  }

  public open(target: PaneSourceTarget, maxFrameRingBytes: number): {
    kind: "opened";
    source: PaneFrameSource;
    ring: PaneFrameRing;
  } | {
    kind: "unavailable";
    reason: string;
  } {
    void maxFrameRingBytes;
    const entry = this.entries.get(JSON.stringify([target.nodeId, target.sessionId, target.paneId]));
    if (entry === undefined) {
      return {
        kind: "unavailable",
        reason: `no pane byte source is configured for machine ${target.nodeId}; the PTY seam is pending`,
      };
    }
    return { kind: "opened", source: entry.source, ring: entry.ring };
  }
}

type PropertyOwnerIndex = 0 | 1;
type PropertyTargetIndex = 0 | 1;
type PropertySnapshotOutcome = "success" | "failure";

const PROPERTY_TARGETS: readonly PaneSourceTarget[] = [
  { nodeId: "property-node", sessionId: "property-session", paneId: "property-pane-zero" },
  { nodeId: "property-node", sessionId: "property-session", paneId: "property-pane-one" },
];

class InjectedPropertyTimers {
  private readonly tasks = new Map<number, {
    readonly taskId: number;
    readonly dueTimeMs: number;
    readonly callback: () => void;
  }>();
  private nextTaskId = 1;
  private currentTimeMs = 0;

  public get hasPendingTasks(): boolean {
    return [...this.tasks.values()].some((task) => task.dueTimeMs <= this.currentTimeMs);
  }

  /** Runs one due callback at a time, in due order, with a resolved-promise checkpoint between callbacks. */
  public schedule(task: () => void, delayMs = 0): number {
    const taskId = this.nextTaskId;
    this.nextTaskId += 1;
    this.tasks.set(taskId, {
      taskId,
      dueTimeMs: this.currentTimeMs + Math.max(0, delayMs),
      callback: task,
    });
    return taskId;
  }

  public cancel(taskId: number): void {
    this.tasks.delete(taskId);
  }

  public async runAll(): Promise<void> {
    while (this.hasPendingTasks) {
      const nextTask = [...this.tasks.values()].filter((task) => task.dueTimeMs <= this.currentTimeMs).sort(
        (firstTask, secondTask) => firstTask.dueTimeMs - secondTask.dueTimeMs
          || firstTask.taskId - secondTask.taskId,
      )[0];
      if (nextTask === undefined) {
        throw new Error("property timer queue lost its next task");
      }
      this.tasks.delete(nextTask.taskId);
      this.currentTimeMs = nextTask.dueTimeMs;
      nextTask.callback();
      await Promise.resolve();
    }
  }
}

type PropertyTimerHandle = number;

async function withInjectedPropertyTimers<TValue>(
  timers: InjectedPropertyTimers,
  callback: () => Promise<TValue>,
): Promise<TValue> {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((
    timerCallback: Parameters<typeof setTimeout>[0],
    delayMs?: number,
  ) => {
    if (typeof timerCallback !== "function") {
      throw new Error("Property timers require a callback");
    }
    return timers.schedule(
      () => timerCallback(),
      typeof delayMs === "number" ? delayMs : 0,
    ) as unknown as ReturnType<typeof setTimeout>;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((timerHandle: ReturnType<typeof setTimeout>) => {
    timers.cancel(timerHandle as unknown as PropertyTimerHandle);
  }) as typeof globalThis.clearTimeout;
  try {
    return await callback();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

async function drainInjectedPropertyTimers(timers: InjectedPropertyTimers): Promise<void> {
  for (let turnIndex = 0; turnIndex < 128; turnIndex += 1) {
    const hadPendingTasks = timers.hasPendingTasks;
    await Promise.resolve();
    await Promise.resolve();
    if (timers.hasPendingTasks) {
      await timers.runAll();
    }
    await Promise.resolve();
    await Promise.resolve();
    if (!hadPendingTasks && !timers.hasPendingTasks) {
      return;
    }
  }
  throw new Error("property timer queue did not drain");
}

type PendingPropertySnapshot = Readonly<{
  outcome: PropertySnapshotOutcome;
  snapshot: PaneFrame;
  deferred: DeferredValue<PaneFrame>;
  generation: number;
}>;

class PropertyPaneSource implements PaneFrameSource {
  private readonly chunks: Uint8Array[] = [];
  private readonly listeners = new Set<PaneFrameListener>();
  private readonly pendingSnapshots: PendingPropertySnapshot[] = [];
  private readonly snapshotOutcomes: PropertySnapshotOutcome[] = [];
  private totalLength = 0;
  private readonly timers: InjectedPropertyTimers;
  private snapshotGeneration = 0;
  private snapshotState: "idle" | "pending" | "ready" | "failed" = "idle";
  private currentOutcome: PropertySnapshotOutcome | undefined;
  private snapshotEmitCount = 0;
  private staleSnapshotCount = 0;
  private observationEpoch = 0;
  private frameSequence = 0;

  public constructor(timers: InjectedPropertyTimers) {
    this.timers = timers;
  }

  public get listenerCount(): number {
    return this.listeners.size;
  }

  public get emitCount(): number {
    return this.snapshotEmitCount;
  }

  public get staleSnapshotResolutionCount(): number {
    return this.staleSnapshotCount;
  }

  public currentBytes(): Uint8Array {
    return concatenatePaneBytes(this.chunks);
  }

  public currentSnapshot(): PaneFrame {
    return {
      observationEpoch: Math.max(1, this.observationEpoch),
      sequence: this.frameSequence,
      full: true,
      geometry: { ...ROUTER_TEST_GEOMETRY },
      bytes: this.currentBytes(),
    };
  }

  public get snapshotOutcomeForCurrentFeed(): PropertySnapshotOutcome | undefined {
    if (this.snapshotState === "ready") {
      return "success";
    }
    if (this.snapshotState === "pending" || this.snapshotState === "failed") {
      return this.currentOutcome;
    }
    return undefined;
  }

  public get snapshotReady(): boolean {
    return this.snapshotState === "ready";
  }

  public queueSnapshotOutcome(outcome: PropertySnapshotOutcome): void {
    this.snapshotOutcomes.push(outcome);
  }

  public subscribe(listener: PaneFrameListener): () => void {
    this.listeners.add(listener);
    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.listeners.delete(listener);
      this.snapshotGeneration += 1;
      this.snapshotState = "idle";
      this.currentOutcome = undefined;
    };
  }

  public readSnapshot(): Promise<PaneFrame> {
    const generation = this.snapshotGeneration;
    const outcome = this.snapshotOutcomes.shift() ?? "success";
    this.snapshotState = "pending";
    this.currentOutcome = outcome;
    this.observationEpoch += 1;
    const deferred = new DeferredValue<PaneFrame>();
    this.pendingSnapshots.push({
      outcome,
      snapshot: {
        observationEpoch: this.observationEpoch,
        sequence: this.frameSequence,
        full: true,
        geometry: { ...ROUTER_TEST_GEOMETRY },
        bytes: concatenatePaneBytes(this.chunks),
      },
      deferred,
      generation,
    });
    return deferred.promise;
  }

  public releaseSnapshots(): void {
    const pendingSnapshots = this.pendingSnapshots.splice(0);
    for (const pendingSnapshot of pendingSnapshots) {
      this.timers.schedule(() => {
        if (this.snapshotGeneration !== pendingSnapshot.generation) {
          this.staleSnapshotCount += 1;
          pendingSnapshot.deferred.resolve(pendingSnapshot.snapshot);
          return;
        }
        if (pendingSnapshot.outcome === "failure") {
          this.snapshotState = "failed";
          pendingSnapshot.deferred.reject(new Error("property snapshot failed"));
          return;
        }
        this.snapshotState = "ready";
        pendingSnapshot.deferred.resolve(pendingSnapshot.snapshot);
      });
    }
  }

  public emit(bytes: Uint8Array): void {
    const copiedBytes = bytes.slice();
    this.snapshotEmitCount += 1;
    this.chunks.push(copiedBytes);
    this.totalLength += copiedBytes.byteLength;
    this.frameSequence += 1;
    const frame: PaneFrame = {
      observationEpoch: Math.max(1, this.observationEpoch),
      sequence: this.frameSequence,
      full: false,
      geometry: { ...ROUTER_TEST_GEOMETRY },
      bytes: copiedBytes.slice(),
    };
    for (const listener of [...this.listeners]) {
      listener(frame);
    }
  }
}

class PropertyPaneSourceProvider implements PaneSourceProvider {
  private readonly entries: Array<{
    target: PaneSourceTarget;
    source: PropertyPaneSource;
    ring: PaneFrameRing;
  }>;

  public constructor(timers: InjectedPropertyTimers) {
    this.entries = PROPERTY_TARGETS.map((target) => ({
      target,
      source: new PropertyPaneSource(timers),
      ring: new PaneFrameRing(2_048),
    }));
  }

  public open(target: PaneSourceTarget, maxFrameRingBytes: number): {
    kind: "opened";
    source: PropertyPaneSource;
    ring: PaneFrameRing;
  } | {
    kind: "unavailable";
    reason: string;
  } {
    void maxFrameRingBytes;
    const entry = this.entries.find(
      (candidate) => propertyTargetKey(candidate.target) === propertyTargetKey(target),
    );
    if (entry === undefined) {
      return {
        kind: "unavailable",
        reason: `no property source for ${target.nodeId}`,
      };
    }
    return { kind: "opened", source: entry.source, ring: entry.ring };
  }

  public sourceAt(targetIndex: PropertyTargetIndex): PropertyPaneSource {
    return this.entries[targetIndex].source;
  }

  public snapshotOutcomeAt(targetIndex: PropertyTargetIndex): PropertySnapshotOutcome | undefined {
    return this.sourceAt(targetIndex).snapshotOutcomeForCurrentFeed;
  }

  public queueSnapshotOutcome(
    targetIndex: PropertyTargetIndex,
    outcome: PropertySnapshotOutcome,
  ): void {
    this.sourceAt(targetIndex).queueSnapshotOutcome(outcome);
  }

  public releaseSnapshots(): void {
    for (const entry of this.entries) {
      entry.source.releaseSnapshots();
    }
  }

  public listenerCounts(): readonly number[] {
    return this.entries.map((entry) => entry.source.listenerCount);
  }

  public ringAt(targetIndex: PropertyTargetIndex): PaneFrameRing {
    return this.entries[targetIndex].ring;
  }

  public sourceEmitCountAt(targetIndex: PropertyTargetIndex): number {
    return this.sourceAt(targetIndex).emitCount;
  }

  public sourceListenerCountAt(targetIndex: PropertyTargetIndex): number {
    return this.sourceAt(targetIndex).listenerCount;
  }

  public snapshotReadyAt(targetIndex: PropertyTargetIndex): boolean {
    return this.sourceAt(targetIndex).snapshotReady;
  }

  public staleSnapshotCountAt(targetIndex: PropertyTargetIndex): number {
    return this.sourceAt(targetIndex).staleSnapshotResolutionCount;
  }

  public snapshotBytesAt(targetIndex: PropertyTargetIndex): Uint8Array {
    return this.sourceAt(targetIndex).currentBytes();
  }

  public sourceSnapshotAt(targetIndex: PropertyTargetIndex): PaneFrame {
    return this.sourceAt(targetIndex).currentSnapshot();
  }
}

class PropertyEventClock {
  private eventSequence = 0;

  public tick(): number {
    this.eventSequence += 1;
    return this.eventSequence;
  }
}

type PropertySendRecord = Readonly<{
  ownerIndex: PropertyOwnerIndex;
  message: ServerMessage;
  sequence: number;
  outcome: PropertySendOutcome;
}>;

type PropertySendOutcome = "resolved" | "stalled" | "rejected";

class PropertySendScheduler {
  private readonly pendingCompletions: Array<{
    deferred: DeferredValue<void>;
    outcome: PropertySendOutcome;
  }> = [];
  private readonly timers: InjectedPropertyTimers;
  private readonly clock: PropertyEventClock;
  private readonly outcomes: PropertySendOutcome[];
  public readonly records: PropertySendRecord[] = [];

  public constructor(
    timers: InjectedPropertyTimers,
    clock: PropertyEventClock,
    outcomes: readonly PropertySendOutcome[],
  ) {
    this.timers = timers;
    this.clock = clock;
    this.outcomes = [...outcomes];
  }

  public send(ownerIndex: PropertyOwnerIndex, message: ServerMessage): Promise<void> {
    const outcome = this.outcomes.shift() ?? "resolved";
    this.records.push({ ownerIndex, message, sequence: this.clock.tick(), outcome });
    const deferred = new DeferredValue<void>();
    if (outcome === "stalled") {
      this.pendingCompletions.push({ deferred, outcome });
    } else if (outcome === "rejected") {
      this.timers.schedule(() => deferred.reject(new Error("property send rejected")));
    } else {
      this.timers.schedule(() => deferred.resolve());
    }
    return deferred.promise;
  }

  public releaseStalledSends(): void {
    const pendingCompletions = this.pendingCompletions.splice(0);
    for (const pendingCompletion of pendingCompletions) {
      pendingCompletion.deferred.resolve();
    }
  }
}

type PropertyAttachmentRecord = {
  readonly ownerIndex: PropertyOwnerIndex;
  readonly targetIndex: PropertyTargetIndex;
  readonly requestId: string;
  readonly epoch: number;
  readonly snapshotOutcome: PropertySnapshotOutcome;
  readonly snapshotBytesAtAttach: Uint8Array;
  releasedAt: number | undefined;
};

class PropertyRegistryModel {
  private readonly currentByKey = new Map<string, PropertyAttachmentRecord>();
  private readonly recordsByRequestId = new Map<string, PropertyAttachmentRecord>();
  private readonly recordsByEpoch = new Map<string, PropertyAttachmentRecord>();
  private readonly nextEpochByTarget: [number, number] = [1, 1];
  private readonly clock: PropertyEventClock;

  public constructor(clock: PropertyEventClock) {
    this.clock = clock;
  }

  public current(ownerIndex: PropertyOwnerIndex, targetIndex: PropertyTargetIndex):
    PropertyAttachmentRecord | undefined {
    return this.currentByKey.get(propertyRegistryKey(ownerIndex, targetIndex));
  }

  public add(
    ownerIndex: PropertyOwnerIndex,
    targetIndex: PropertyTargetIndex,
    requestId: string,
    snapshotOutcome: PropertySnapshotOutcome,
    snapshotBytesAtAttach: Uint8Array,
  ): PropertyAttachmentRecord {
    const epoch = this.nextEpochByTarget[targetIndex];
    this.nextEpochByTarget[targetIndex] += 1;
    const record: PropertyAttachmentRecord = {
      ownerIndex,
      targetIndex,
      requestId,
      epoch,
      snapshotOutcome,
      snapshotBytesAtAttach,
      releasedAt: undefined,
    };
    this.currentByKey.set(propertyRegistryKey(ownerIndex, targetIndex), record);
    this.recordsByRequestId.set(propertyRequestKey(ownerIndex, requestId), record);
    this.recordsByEpoch.set(
      propertyEpochKey(ownerIndex, PROPERTY_TARGETS[targetIndex].paneId, epoch),
      record,
    );
    return record;
  }

  public release(record: PropertyAttachmentRecord | undefined): void {
    if (record === undefined || record.releasedAt !== undefined) {
      return;
    }
    record.releasedAt = this.clock.tick();
    const registryKey = propertyRegistryKey(record.ownerIndex, record.targetIndex);
    if (this.currentByKey.get(registryKey) === record) {
      this.currentByKey.delete(registryKey);
    }
  }

  public releaseRequest(ownerIndex: PropertyOwnerIndex, requestId: string): void {
    this.release(this.recordsByRequestId.get(propertyRequestKey(ownerIndex, requestId)));
  }

  public releaseFailedSnapshots(): void {
    for (const record of this.recordsByRequestId.values()) {
      if (record.snapshotOutcome === "failure" && record.releasedAt === undefined) {
        this.release(record);
      }
    }
  }

  public releaseOwner(ownerIndex: PropertyOwnerIndex): void {
    for (const record of this.recordsByRequestId.values()) {
      if (record.ownerIndex === ownerIndex) {
        this.release(record);
      }
    }
  }

  public assertOwnerReleased(ownerIndex: PropertyOwnerIndex): void {
    for (const targetIndex of [0, 1] as const) {
      assert.equal(this.current(ownerIndex, targetIndex), undefined);
    }
  }

  public releaseAll(): void {
    for (const record of this.recordsByRequestId.values()) {
      this.release(record);
    }
  }

  public forStreamMessage(
    ownerIndex: PropertyOwnerIndex,
    message: ServerMessage,
  ): PropertyAttachmentRecord | undefined {
    if (message.type === "pane.attached" || message.type === "pane.snapshot") {
      return this.recordsByRequestId.get(propertyRequestKey(ownerIndex, message.requestId));
    }
    if ((message.type !== "pane.output" && message.type !== "pane.resync-required") || !("paneId" in message)) {
      return undefined;
    }
    return this.recordsByEpoch.get(propertyEpochKey(ownerIndex, message.paneId, message.epoch));
  }

  public observeResync(ownerIndex: PropertyOwnerIndex, message: ServerMessage): void {
    if (message.type !== "pane.resync-required" || !("paneId" in message)) return;
    const targetIndex = PROPERTY_TARGETS.findIndex((target) => target.paneId === message.paneId) as PropertyTargetIndex;
    const record = this.current(ownerIndex, targetIndex);
    const epoch = this.nextEpochByTarget[targetIndex];
    this.nextEpochByTarget[targetIndex] += 1;
    if (record !== undefined) this.recordsByEpoch.set(propertyEpochKey(ownerIndex, message.paneId, epoch), record);
  }

  public assertSnapshotMessage(ownerIndex: PropertyOwnerIndex, message: ServerMessage): void {
    assert.ok(message.type === "pane.snapshot");
    const record = this.recordsByRequestId.get(propertyRequestKey(ownerIndex, message.requestId));
    assert.ok(record);
    assert.equal(message.epoch, record.epoch);
    assert.equal(message.sequence, 0);
    assert.deepEqual(
      Buffer.from(message.data, "base64"),
      Buffer.from(record.snapshotBytesAtAttach),
    );
  }

  public assertAttachedMessage(ownerIndex: PropertyOwnerIndex, message: ServerMessage): void {
    assert.ok(message.type === "pane.attached");
    const record = this.recordsByRequestId.get(propertyRequestKey(ownerIndex, message.requestId));
    assert.ok(record);
    assert.equal(message.epoch, record.epoch);
    assert.equal(message.sequence, 0);
  }
}

type PropertyOperation =
  | Readonly<{
      kind: "attach";
      ownerIndex: PropertyOwnerIndex;
      targetIndex: PropertyTargetIndex;
      snapshotOutcome: PropertySnapshotOutcome;
    }>
  | Readonly<{
      kind: "detach";
      ownerIndex: PropertyOwnerIndex;
      targetIndex: PropertyTargetIndex;
    }>
  | Readonly<{ kind: "close"; ownerIndex: PropertyOwnerIndex }>
  | Readonly<{
      kind: "emit";
      targetIndex: PropertyTargetIndex;
      byteLength: number;
    }>
  | Readonly<{ kind: "release-snapshots" }>
  | Readonly<{ kind: "release-sends" }>;

const propertyOperationArbitrary = fc.oneof(
  fc.record({
    kind: fc.constant("attach" as const),
    ownerIndex: fc.constantFrom<PropertyOwnerIndex>(0, 1),
    targetIndex: fc.constantFrom<PropertyTargetIndex>(0, 1),
    snapshotOutcome: fc.constantFrom<PropertySnapshotOutcome>("success", "failure"),
  }),
  fc.record({
    kind: fc.constant("detach" as const),
    ownerIndex: fc.constantFrom<PropertyOwnerIndex>(0, 1),
    targetIndex: fc.constantFrom<PropertyTargetIndex>(0, 1),
  }),
  fc.record({
    kind: fc.constant("close" as const),
    ownerIndex: fc.constantFrom<PropertyOwnerIndex>(0, 1),
  }),
  fc.record({
    kind: fc.constant("emit" as const),
    targetIndex: fc.constantFrom<PropertyTargetIndex>(0, 1),
    byteLength: fc.integer({ min: 1, max: 4 }),
  }),
  fc.constant({ kind: "release-snapshots" as const }),
  fc.constant({ kind: "release-sends" as const }),
);

const propertyScenarioArbitrary = fc.record({
  operations: fc.array(propertyOperationArbitrary, { minLength: 1, maxLength: 36 }),
  maxQueueBytes: fc.integer({ min: 1, max: 8 }),
  stalledSendTimeoutMs: fc.integer({ min: 1, max: 3 }),
  sendOutcomes: fc.array(
    fc.constantFrom<PropertySendOutcome>("resolved", "stalled", "rejected"),
    { minLength: 0, maxLength: 64 },
  ).map((additionalOutcomes) => [
    "resolved" as const,
    "stalled" as const,
    "rejected" as const,
    ...additionalOutcomes,
  ]),
});

function propertyTargetKey(target: PaneSourceTarget): string {
  return JSON.stringify([target.nodeId, target.sessionId, target.paneId]);
}

function propertyRegistryKey(
  ownerIndex: PropertyOwnerIndex,
  targetIndex: PropertyTargetIndex,
): string {
  return `${ownerIndex}:${targetIndex}`;
}

function propertyRequestKey(ownerIndex: PropertyOwnerIndex, requestId: string): string {
  return `${ownerIndex}:${requestId}`;
}

function propertyEpochKey(ownerIndex: PropertyOwnerIndex, paneId: string, epoch: number): string {
  return `${ownerIndex}:${paneId}:${epoch}`;
}

type PropertyRingObservation = Readonly<{
  bytes: Uint8Array;
  frameCount: number;
}>;

type PropertyRingEmission = Readonly<{
  bytes: Uint8Array;
  feedWasInitialized: boolean;
  targetIndex: PropertyTargetIndex;
}>;

function propertyRingObservation(
  provider: PropertyPaneSourceProvider,
  targetIndex: PropertyTargetIndex,
): PropertyRingObservation {
  const chain = provider.ringAt(targetIndex).chain;
  return {
    bytes: chain === undefined ? new Uint8Array() : paneChainBytes(chain),
    frameCount: chain?.frames.length ?? 0,
  };
}

function assertPropertyRingProgress(
  provider: PropertyPaneSourceProvider,
  previousObservations: [PropertyRingObservation, PropertyRingObservation],
  previousEmitCounts: [number, number],
  previousStaleSnapshotCounts: [number, number],
  allowSnapshotReplace: boolean,
  expectedEmission?: PropertyRingEmission,
): void {
  for (const targetIndex of [0, 1] as const) {
    const currentObservation = propertyRingObservation(provider, targetIndex);
    const previousObservation = previousObservations[targetIndex];
    const currentEmitCount = provider.sourceEmitCountAt(targetIndex);
    const currentStaleSnapshotCount = provider.staleSnapshotCountAt(targetIndex);
    if (!allowSnapshotReplace && currentEmitCount === previousEmitCounts[targetIndex]) {
      assert.equal(currentObservation.frameCount, previousObservation.frameCount);
      assert.deepEqual(currentObservation.bytes, previousObservation.bytes);
    }
    if (expectedEmission?.targetIndex === targetIndex) {
      if (expectedEmission.feedWasInitialized) {
        const expectedBytes = concatenatePaneBytes([
          previousObservation.bytes,
          expectedEmission.bytes,
        ]);
        assert.equal(
          currentObservation.frameCount,
          previousObservation.frameCount + 1,
          `the chain did not take the emitted frame for target ${targetIndex}`,
        );
        assert.deepEqual(
          currentObservation.bytes,
          expectedBytes,
          `retained chain bytes did not append the emitted frame for target ${targetIndex}`,
        );
      } else {
        assert.equal(
          currentObservation.frameCount,
          previousObservation.frameCount,
          `the chain changed without an initialized feed for target ${targetIndex}`,
        );
        assert.deepEqual(
          currentObservation.bytes,
          previousObservation.bytes,
          `chain bytes changed without an initialized feed for target ${targetIndex}`,
        );
      }
    }
    if (
      currentStaleSnapshotCount > previousStaleSnapshotCounts[targetIndex]
      && provider.sourceListenerCountAt(targetIndex) === 0
    ) {
      const currentSourceSnapshot = provider.sourceSnapshotAt(targetIndex);
      const ringStayedUnchanged = Buffer.from(currentObservation.bytes)
        .equals(Buffer.from(previousObservation.bytes));
      const ringMatchesCurrentSource = Buffer.from(currentObservation.bytes)
        .equals(Buffer.from(currentSourceSnapshot.bytes));
      assert.ok(
        ringStayedUnchanged || ringMatchesCurrentSource,
        `stale snapshot changed target ${targetIndex} without a current source snapshot`,
      );
    }
    previousObservations[targetIndex] = currentObservation;
    previousEmitCounts[targetIndex] = currentEmitCount;
    previousStaleSnapshotCounts[targetIndex] = currentStaleSnapshotCount;
  }
}

class JsonFrameQueue {
  private readonly frames: ServerMessage[] = [];
  private readonly waiters: Array<(message: ServerMessage) => void> = [];
  private receivedFrameCount = 0;

  public constructor(socket: WebSocket) {
    socket.on("message", (data, isBinary) => {
      assert.equal(isBinary, false);
      const messageText = Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString("utf8")
          : data.toString("utf8");
      const parsedMessage = JSON.parse(messageText) as ServerMessage;
      this.receivedFrameCount += 1;
      const waiter = this.waiters.shift();
      if (waiter === undefined) {
        this.frames.push(parsedMessage);
        return;
      }
      waiter(parsedMessage);
    });
  }

  public get receivedCount(): number {
    return this.receivedFrameCount;
  }

  public async next(): Promise<ServerMessage> {
    const queuedFrame = this.frames.shift();
    if (queuedFrame !== undefined) {
      return queuedFrame;
    }
    return await withTestDeadline(
      new Promise<ServerMessage>((resolve) => this.waiters.push(resolve)),
      "router frame",
    );
  }

  public async expectMute(socket: WebSocket): Promise<void> {
    send(socket, { type: "bogus", requestId: "quiet-fence" });
    assert.deepEqual(await this.next(), {
      type: "error",
      requestId: "quiet-fence",
      code: "unknown-message-type",
      message: "Unknown message type: bogus",
      fieldPath: "type",
    });
  }
}

class RouterTestSocket extends EventEmitter {
  public readyState = WebSocket.OPEN;
  public readonly sentFrames: string[] = [];
  public terminateCallCount = 0;

  public send(data: RawData, callback?: (error?: Error) => void): void {
    this.sentFrames.push(webSocketDataText(data));
    callback?.();
  }

  public close(code?: number, reason?: string): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from(reason ?? ""));
  }

  public terminate(): void {
    this.terminateCallCount += 1;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  }
}

function makeRouterTestContext(
  ownerId: string,
  messages: ServerMessage[],
  options: Readonly<{
    sendWithCompletion?: (message: ServerMessage) => Promise<void>;
    terminate?: (reason: string) => void;
  }> = {},
): RouterHandlerContext {
  return {
    ownerId,
    nodeIdDefault: "node-router",
    version: 3,
    peerCapabilities: [],
    send: (message) => messages.push(message),
    sendWithCompletion: options.sendWithCompletion ?? (() => Promise.resolve()),
    terminate: options.terminate ?? (() => undefined),
  };
}

async function flushRouterDispatch(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

type RouterFixture = Readonly<{
  leases: LeaseRegistry;
  source: ScriptedFeedSource;
  sidecar: SidecarHandle;
  close(): Promise<void>;
}>;

const openRouterFixtureClosers = new Set<() => Promise<void>>();

afterEach(async () => {
  const closeErrors: unknown[] = [];
  for (const closeFixture of [...openRouterFixtureClosers]) {
    try {
      await closeFixture();
    } catch (error: unknown) {
      closeErrors.push(error);
    }
  }
  const firstCloseError = closeErrors[0];
  if (firstCloseError !== undefined) {
    if (firstCloseError instanceof Error) {
      throw firstCloseError;
    }
    throw new Error(JSON.stringify(firstCloseError) ?? "router fixture close failed");
  }
});

async function startRouterFixture(
  transformTable?: (
    table: RouterDispositionTable,
    leases: LeaseRegistry,
  ) => RouterDispositionTable,
  diagnostics: (error: unknown) => void = () => undefined,
  options: Readonly<{
    paneSources?: PaneSourceProvider;
    paneAttachOptions?: PaneAttachRuntimeOptions;
    inputHandlerFactory?: (leases: LeaseRegistry) => SessionInputHandler;
    onConnection?: (connection: SidecarConnection) => void;
    onConnectionClose?: (context: RouterHandlerContext) => void;
    leaseResumeWindowMs?: number;
    spawnHandler?: SpawnHandler;
    lacksTeam?: (teamKey: string) => Promise<boolean>;
  }> = {},
): Promise<RouterFixture> {
  const source = new ScriptedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: diagnostics });
  const inputHandler = options.inputHandlerFactory?.(leases);
  const controller = new FeedLeaseRouterController(consumer, leases, diagnostics, {
    leaseResumeWindowMs: options.leaseResumeWindowMs ?? ROUTER_FIXTURE_RESUME_WINDOW_MS,
    paneSources: options.paneSources,
    paneAttachOptions: options.paneAttachOptions ?? TEST_PANE_ATTACH_OPTIONS,
    inputHandler,
    spawnHandler: options.spawnHandler,
    lacksTeam: options.lacksTeam,
  });
  const baseTable = controller.createDispositionTable();
  const router = new MessageRouter({
    dispositions: transformTable?.(baseTable, leases) ?? baseTable,
    nodeIdDefault: source.nodeId,
    diagnostics,
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => {
      controller.closeConnection(context);
      options.onConnectionClose?.(context);
    },
    ...(process.env.CAIRN_ROUTER_DISCRIMINATOR_RED === "1"
      ? { clientMessageTypes: discriminatorRemovedFixture }
      : {}),
  });
  const activeConnections = new Set<SidecarConnection>();
  const directory = await mkdtemp(join(tmpdir(), "cairn-router-sign-in-"));
  const sidecar = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), {
    localSignIns: { path: join(directory, "sign-ins.json") },
    resolveIdentity: (presentedResumeToken) => controller.resolveIdentity(presentedResumeToken),
    onConnection: (connection) => {
      activeConnections.add(connection);
      connection.socket.once("close", () => activeConnections.delete(connection));
      options.onConnection?.(connection);
      router.onConnection(connection);
    },
  });
  let closePromise: Promise<void> | undefined;
  const closeFixture = (): Promise<void> => {
    closePromise ??= (async () => {
      for (const connection of activeConnections) {
        connection.socket.terminate();
      }
      try {
        await closeTestSidecar(sidecar);
      } finally {
        router.close();
        controller.close();
        consumer.close();
        await rm(directory, { recursive: true, force: true });
        openRouterFixtureClosers.delete(closeFixture);
      }
    })();
    return closePromise;
  };
  openRouterFixtureClosers.add(closeFixture);
  return {
    leases,
    source,
    sidecar,
    close: closeFixture,
  };
}

async function connectClient(sidecar: SidecarHandle, requestId: string, max = PROTOCOL_VERSION_MAX): Promise<WebSocket> {
  const socket = await openLocalPage(sidecar.address.port, VALID_TOKEN);
  const hello = await runClientHello(socket, {
    requestId,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max },
    capabilities: [LEASE_RENEW_CAPABILITY],
    timeoutMilliseconds: 500,
  });
  assert.equal(hello.version, max);
  return socket;
}

function send(socket: WebSocket, message: unknown): void {
  socket.send(typeof message === "string" ? message : JSON.stringify(message));
}

function webSocketDataText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}

function rawAgent(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: "terminal-router",
    agent_status: "idle",
    agent: "codex",
    name: "router-agent",
    agent_session: {
      source: "herdr:codex",
      agent: "codex",
      kind: "id",
      value: "session-router",
    },
    pane_id: "pane-router",
    workspace_id: "workspace-router",
    ...overrides,
  };
}

function paneAttachMessage(
  requestId: string,
  overrides: Partial<PaneSourceTarget> = {},
): object {
  return {
    type: "pane.attach",
    requestId,
    ...TEST_PANE_TARGET,
    ...overrides,
  };
}

function paneDetachMessage(
  requestId: string,
  overrides: Partial<PaneSourceTarget> = {},
): object {
  return {
    type: "pane.detach",
    requestId,
    ...TEST_PANE_TARGET,
    ...overrides,
  };
}

void test("message router dispatches session input, keys, and prompt through the input handler", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async () => {
  const composer = await readFile(new URL("./fixtures/prompt/claude-windows-idle.txt", import.meta.url), "utf8");
  let observedText = "shell output";
  const delivered: Array<{ kind: "input" | "keys" | "prompt"; text: string }> = [];
  const locator: SessionLocator = {
    locate: (nodeId, sessionId) => nodeId === "node-router" && sessionId === "session-router"
      ? { paneId: "pane-router" }
      : undefined,
  };
  const port: DaemonInputPort = {
    sendText: (_nodeId, _paneId, text) => {
      delivered.push({ kind: "input", text });
      observedText += ` ${text}`;
      return Promise.resolve();
    },
    sendKeys: (_nodeId, _paneId, keys) => {
      const keyData = keys.join("");
      delivered.push({ kind: "keys", text: keyData });
      observedText += ` ${keyData}`;
      return Promise.resolve();
    },
    submitPrompt: (_nodeId, _paneId, prompt) => {
      delivered.push({ kind: "prompt", text: prompt });
      observedText += ` ${prompt}`;
      return Promise.resolve();
    },
  };
  const observer: PaneObserver = {
    readRecent: () => Promise.resolve(`${observedText}\n${composer}`),
  };
  const fixture = await startRouterFixture(undefined, () => undefined, {
    inputHandlerFactory: (leases) => new SessionInputHandler({
      leases,
      locator,
      port,
      observer,
      deliveryTimeoutMs: 100,
      pollIntervalMs: 1,
      observationLines: 40,
      // Router dispatch is under test, so elapsed machine time must not expire the prompt.
      now: () => 0,
      timer: () => () => undefined,
    }),
  });
  const socket = await connectClient(fixture.sidecar, "input-router-hello");
  const frames = new JsonFrameQueue(socket);
  try {
    send(socket, {
      type: "lease.claim",
      requestId: "input-router-claim",
      nodeId: "node-router",
      sessionId: "session-router",
    });
    const leaseResponse = await frames.next();
    assert.equal(leaseResponse.type, "lease.granted");
    if (leaseResponse.type !== "lease.granted") {
      throw new Error("router input lease was not granted");
    }
    send(socket, {
      type: "session.input",
      requestId: "input-router-request",
      nodeId: "node-router",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
      data: "literal input",
    });
    assert.deepEqual(await frames.next(), {
      type: "input.accepted",
      requestId: "input-router-request",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
    });
    send(socket, {
      type: "session.keys",
      requestId: "keys-router-request",
      nodeId: "node-router",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
      data: "\x1b[B",
    });
    assert.deepEqual(await frames.next(), {
      type: "keys.accepted",
      requestId: "keys-router-request",
      nodeId: "node-router",
      sessionId: "session-router",
    });
    send(socket, {
      type: "session.prompt",
      requestId: "prompt-router-request",
      nodeId: "node-router",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
      prompt: "free-form prompt",
    });
    // Test contract corrected because: a prompt now reports delivered before it settles, and a
    // started prompt names what was seen (CAI-2038).
    assert.deepEqual(await frames.next(), {
      type: "prompt.delivered",
      requestId: "prompt-router-request",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
    });
    assert.deepEqual(await frames.next(), {
      type: "prompt.accepted",
      requestId: "prompt-router-request",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
      startedBy: "text",
    });
    send(socket, {
      type: "session.prompt",
      requestId: "prompt-router-queue-request",
      nodeId: "node-router",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
      prompt: "queued router prompt",
      delivery: "queue",
    });
    assert.deepEqual(await frames.next(), {
      type: "prompt.delivered",
      requestId: "prompt-router-queue-request",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
    });
    // Send keys after the queued prompt to prove prompt.delivered was emitted once, not twice.
    send(socket, {
      type: "session.keys",
      requestId: "after-queue-keys",
      nodeId: "node-router",
      sessionId: "session-router",
      epoch: leaseResponse.epoch,
      data: "\x1b[B",
    });
    assert.deepEqual(await frames.next(), {
      type: "keys.accepted",
      requestId: "after-queue-keys",
      nodeId: "node-router",
      sessionId: "session-router",
    });
    assert.deepEqual(delivered, [
      { kind: "input", text: "literal input" },
      { kind: "keys", text: "down" },
      { kind: "prompt", text: "free-form prompt" },
      { kind: "prompt", text: "queued router prompt" },
      { kind: "keys", text: "down" },
    ]);
  } finally {
    await closeWebSocket(socket);
    await fixture.close();
  }
});

void test("directory resolve strips the target absolute path before sending to the browser", async () => {
  const source = new ScriptedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    directoryResolverPort: {
      resolve: () => Promise.resolve({
        type: "directory.resolved",
        requestId: "directory-resolve-browser",
        nodeId: "node-router",
        relativePath: "projects",
        absolutePath: "/private/workspace/projects",
      }),
    },
  });
  const messages: ServerMessage[] = [];
  const context = makeRouterTestContext("directory-resolve-owner", messages);
  controller.openConnection(context);
  const disposition = controller.createDispositionTable()["directory.resolve"];
  if (disposition.kind !== "handler") {
    throw new Error("directory.resolve must route to the configured resolver port");
  }
  try {
    await disposition.handle({
      type: "directory.resolve",
      requestId: "directory-resolve-browser",
      nodeId: "node-router",
      path: "projects",
    }, context);
    assert.deepEqual(messages, [{
      type: "directory.resolved",
      requestId: "directory-resolve-browser",
      nodeId: "node-router",
      relativePath: "projects",
    }]);
  } finally {
    controller.close();
    consumer.close();
  }
});

void test("directory listing strips target absolute paths before sending root and child entries to the browser", async () => {
  const source = new ScriptedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    directoryListingPort: {
      list: () => Promise.resolve({
        type: "directory.listing",
        requestId: "directory-list-browser",
        nodeId: "node-router",
        relativePath: "projects",
        absolutePath: "/private/workspace/projects",
        directories: [{ name: "child", relativePath: "projects/child" }],
        truncated: false,
      }),
    },
  });
  const messages: ServerMessage[] = [];
  const context = makeRouterTestContext("directory-list-owner", messages);
  controller.openConnection(context);
  const disposition = controller.createDispositionTable()["directory.list"];
  if (disposition.kind !== "handler") {
    throw new Error("directory.list must route to the configured listing port");
  }
  try {
    await disposition.handle({
      type: "directory.list",
      requestId: "directory-list-browser",
      nodeId: "node-router",
      relativePath: "projects",
    }, context);
    assert.deepEqual(messages, [{
      type: "directory.listing",
      requestId: "directory-list-browser",
      nodeId: "node-router",
      relativePath: "projects",
      displayName: "projects",
      directories: [{ name: "child", relativePath: "projects/child" }],
      truncated: false,
    }]);
    const listing = messages[0];
    assert.equal(listing?.type === "directory.listing" && "absolutePath" in listing, false);
  } finally {
    controller.close();
    consumer.close();
  }
});

/**
 * A waiting pane.attach whose stream died must hear the same typed code a streaming attachment
 * hears. It used to hear "internal", which says the sidecar broke and is the operator-visible
 * defect this ticket is about, while a genuine internal error must still say so (CAI-1893).
 */
void test("a pane attach whose stream died is answered resync-required, not internal", async () => {
  const source = new ScriptedPaneSource();
  const provider = new ScriptedPaneSourceProvider();
  provider.configure(TEST_PANE_TARGET, source);
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(
    consumer,
    leases,
    () => undefined,
    {
      paneSources: provider,
      paneAttachOptions: TEST_PANE_ATTACH_OPTIONS,
    },
  );
  const messages: ServerMessage[] = [];
  const context = makeRouterTestContext("pane-resync-owner", messages);
  controller.openConnection(context);
  const paneAttachDisposition = controller.createDispositionTable()["pane.attach"];
  if (paneAttachDisposition.kind !== "handler") {
    throw new Error("the pane.attach disposition must be a handler");
  }

  try {
    for (const [failure, requestId] of [
      [new PaneSourceFailedError("session connection closed"), "stream-died-attach"],
      [new PaneBaselineTimeoutError(5_000), "baseline-timeout-attach"],
    ] as const) {
      messages.length = 0;
      source.failNextSnapshot(failure);
      await paneAttachDisposition.handle({ type: "pane.attach", requestId, ...TEST_PANE_TARGET }, context);
      await flushRouterDispatch();
      assert.deepEqual(messages, [{
        type: "error",
        requestId,
        code: "resync-required",
        message: "The pane stream reset before the attach completed. Attach again.",
      }]);
    }
    messages.length = 0;
    source.failNextSnapshot(new Error("the sidecar itself threw"));
    await paneAttachDisposition.handle({
      type: "pane.attach",
      requestId: "internal-attach",
      ...TEST_PANE_TARGET,
    }, context);
    await flushRouterDispatch();
    assert.equal(
      messages.at(0)?.type === "error" ? messages.at(0)?.code : undefined,
      "internal",
      "while an error that is not the stream's still says the sidecar broke",
    );
  } finally {
    controller.closeConnection(context);
    consumer.close();
  }
});

function paneControllerFixture(
  diagnostics: (message: unknown) => void = () => undefined,
  monotonicNow: (() => number) | undefined = undefined,
): Readonly<{
  source: ScriptedPaneSource;
  controller: FeedLeaseRouterController;
  attach: Extract<RouterDispositionTable["pane.attach"], { kind: "handler" }>;
  detach: Extract<RouterDispositionTable["pane.detach"], { kind: "handler" }>;
  close(): void;
}> {
  const source = new ScriptedPaneSource();
  const provider = new ScriptedPaneSourceProvider();
  provider.configure(TEST_PANE_TARGET, source);
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(consumer, leases, diagnostics, {
    monotonicNow,
    paneSources: provider,
    paneAttachOptions: TEST_PANE_ATTACH_OPTIONS,
  });
  const table = controller.createDispositionTable();
  const attach = table["pane.attach"];
  const detach = table["pane.detach"];
  if (attach.kind !== "handler" || detach.kind !== "handler") {
    throw new Error("pane dispositions must be handlers");
  }
  return { source, controller, attach, detach, close: () => { controller.close(); consumer.close(); } };
}

function streamedContext(ownerId: string, messages: ServerMessage[]): RouterHandlerContext {
  return makeRouterTestContext(ownerId, messages, {
    sendWithCompletion: (message) => {
      messages.push(message);
      return Promise.resolve();
    },
  });
}

function outputTexts(messages: readonly ServerMessage[]): string[] {
  return messages.flatMap((message) => message.type === "pane.output"
    ? [Buffer.from(message.data, "base64").toString("utf8")]
    : []);
}

void test("two sockets of one owner each keep their own pane stream", async () => {
  const fixture = paneControllerFixture();
  const firstMessages: ServerMessage[] = [];
  const secondMessages: ServerMessage[] = [];
  const first = streamedContext("same-owner", firstMessages);
  const second = streamedContext("same-owner", secondMessages);
  fixture.controller.openConnection(first);
  fixture.controller.openConnection(second);
  try {
    await fixture.attach.handle({ type: "pane.attach", requestId: "first-tab", ...TEST_PANE_TARGET }, first);
    await flushRouterDispatch();
    await fixture.attach.handle({ type: "pane.attach", requestId: "second-tab", ...TEST_PANE_TARGET }, second);
    await flushRouterDispatch();
    fixture.source.emit(new TextEncoder().encode("both-tabs"));
    await flushRouterDispatch();
    assert.deepEqual(outputTexts(firstMessages), ["both-tabs"], "the first tab is not evicted by the second");
    assert.deepEqual(outputTexts(secondMessages), ["both-tabs"]);

    fixture.controller.closeConnection(second);
    fixture.source.emit(new TextEncoder().encode("after-close"));
    await flushRouterDispatch();
    assert.deepEqual(outputTexts(firstMessages), ["both-tabs", "after-close"], "closing one socket leaves the other streaming");
    firstMessages.length = 0;
    await fixture.detach.handle({ type: "pane.detach", requestId: "first-detach", ...TEST_PANE_TARGET }, first);
    assert.equal(firstMessages.at(0)?.type, "pane.detached");
    assert.equal(fixture.source.listenerCount, 0);
  } finally {
    fixture.controller.closeConnection(first);
    fixture.close();
  }
});

void test("a sole viewer's reattach at a new size resizes the observation instead of closing it", async () => {
  const fixture = paneControllerFixture();
  const messages: ServerMessage[] = [];
  const context = streamedContext("sole-viewer", messages);
  fixture.controller.openConnection(context);
  try {
    await fixture.attach.handle({
      type: "pane.attach", requestId: "narrow", ...TEST_PANE_TARGET, geometry: { width: 80, height: 24 },
    }, context);
    await flushRouterDispatch();
    await fixture.attach.handle({
      type: "pane.attach", requestId: "wide", ...TEST_PANE_TARGET, geometry: { width: 120, height: 40 },
    }, context);
    await flushRouterDispatch();
    assert.equal(fixture.source.unsubscribeCount, 0, "the observation stays open across the replacement");
    assert.equal(fixture.source.listenerCount, 1);
    assert.deepEqual(fixture.source.observerGeometries.at(-1), { width: 120, height: 40 });
    fixture.source.emit(new TextEncoder().encode("wide-live"));
    await flushRouterDispatch();
    assert.equal(outputTexts(messages).at(-1), "wide-live");
    assert.ok(messages.some((message) => message.type === "pane.output" && message.full && message.geometry.width === 120));
    assert.ok(messages.some((message) => message.type === "pane.attached" && message.requestId === "wide"));
  } finally {
    fixture.controller.closeConnection(context);
    fixture.close();
  }
});

void test("a replaced attach still waiting on its snapshot cannot remove its successor", async () => {
  const fixture = paneControllerFixture();
  const messages: ServerMessage[] = [];
  const context = streamedContext("cancelled-viewer", messages);
  fixture.controller.openConnection(context);
  try {
    const held = fixture.source.holdSnapshot();
    await fixture.attach.handle({ type: "pane.attach", requestId: "cancelled", ...TEST_PANE_TARGET }, context);
    await fixture.attach.handle({ type: "pane.attach", requestId: "successor", ...TEST_PANE_TARGET }, context);
    held.resolve();
    await flushRouterDispatch();
    assert.deepEqual(
      messages.filter((message) => message.type === "pane.attached").map((message) => message.requestId),
      ["successor"],
    );
    assert.equal(fixture.source.unsubscribeCount, 0);
    fixture.source.emit(new TextEncoder().encode("successor-live"));
    await flushRouterDispatch();
    assert.deepEqual(outputTexts(messages), ["successor-live"]);
    messages.length = 0;
    await fixture.detach.handle({ type: "pane.detach", requestId: "successor-detach", ...TEST_PANE_TARGET }, context);
    assert.equal(messages.at(0)?.type, "pane.detached");
  } finally {
    fixture.controller.closeConnection(context);
    fixture.close();
  }
});

void test("a browser start asks for a one-shot lane only when marked, and one that could never close is refused", async () => {
  const asked: (boolean | undefined)[] = [];
  const spawnHandler = { handleClientMessage: ({ requestId }: AgentSpawnMessage, requester: SpawnRequester) => {
    asked.push(requester.oneShot);
    return Promise.resolve({ type: "error", requestId, code: "spawn-failed", message: "stub" } as const);
  } } as unknown as SpawnHandler;
  const fixture = await startRouterFixture(undefined, () => undefined, { spawnHandler });
  fixture.source.open();
  const socket = await connectClient(fixture.sidecar, "one-shot", PROTOCOL_VERSION_MIN);
  const reader = new JsonFrameQueue(socket);
  const start = async (fields: object) => {
    send(socket, { type: "agent.spawn", requestId: "one-shot-start", nodeId: "node-router", kind: "claude", name: "agent",
      parentAgentId: "parent", workingDirectory: "repo", ...fields });
    const reply = parseServerMessage(await reader.next());
    assert.equal(reply.type, "error");
    return [reply.message, reply.fieldPath];
  };
  await start({ oneShot: true });
  await start({});
  assert.deepEqual(await start({ oneShot: true, parentAgentId: null }), ["One-shot needs a parent", "parentAgentId"]);
  assert.deepEqual(await start({ oneShot: true, kind: "muse" }), ["Muse lanes cannot be one-shot", "oneShot"]);
  assert.deepEqual(await start({ oneShot: true, name: "review-orch" }), ["Orchestrators cannot be one-shot", "name"]);
  assert.deepEqual(asked, [true, undefined]);
});

void test("a browser start hands its ticket to the start in both message types, and a host without Linear refuses no team", async () => {
  const asked: (readonly [string | undefined, string | undefined])[] = [];
  const stub = async ({ requestId }: AgentSpawnMessage | AgentSpawnManagedMessage, requester: SpawnRequester) => {
    asked.push([requester.ticket, await requester.ticketRefusal?.()]);
    return { type: "error", requestId, code: "spawn-failed", message: "stub" } as const;
  };
  const spawnHandler = { handleClientMessage: stub, handleManagedMessage: stub } as unknown as SpawnHandler;
  const fixture = await startRouterFixture(undefined, () => undefined, { spawnHandler, lacksTeam: () => Promise.resolve(false) });
  fixture.source.open();
  const socket = await connectClient(fixture.sidecar, "web-ticket");
  const reader = new JsonFrameQueue(socket);
  const shared = { requestId: "web-ticket-start", kind: "claude", name: "agent", parentAgentId: null, workingDirectory: "repo" };
  const managed = { ...shared, type: "agent.spawn.managed", placement: { mode: "explicit", version: "1", nodeId: "node-router", startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } };
  for (const message of [{ ...shared, type: "agent.spawn", nodeId: "node-router" }, managed]) {
    for (const fields of [{ ticket: "CAI-1" }, {}]) {
      send(socket, { ...message, ...fields });
      assert.equal(parseServerMessage(await reader.next()).type, "error");
    }
    send(socket, { ...message, ticket: "cai-1" });
    assert.equal(parseServerMessage(await reader.next()).type, "error");
  }
  assert.deepEqual(asked, [["CAI-1", undefined], [undefined, undefined], [undefined, undefined], ["CAI-1", undefined], [undefined, undefined], [undefined, undefined]]);
});

void test("a browser start says it is from the web and names its ticket beside the message, never in it", async () => {
  const seen: unknown[] = [];
  const spawnHandler = { handleClientMessage: (message: AgentSpawnMessage, requester: SpawnRequester) => {
    seen.push(["ticket" in message, requester.ticket, requester.source]);
    return Promise.resolve({ type: "error", requestId: message.requestId, code: "spawn-failed", message: "stub" } as const);
  } } as unknown as SpawnHandler;
  const fixture = await startRouterFixture(undefined, () => undefined, { spawnHandler });
  fixture.source.open();
  const socket = await connectClient(fixture.sidecar, "web-ticket", PROTOCOL_VERSION_MIN);
  const reader = new JsonFrameQueue(socket);
  for (const ticket of ["CAI-1", "not a ticket"]) {
    send(socket, { type: "agent.spawn", requestId: "web-start", nodeId: "node-router", kind: "claude", name: "agent",
      parentAgentId: null, workingDirectory: "repo", ticket });
    assert.equal(parseServerMessage(await reader.next()).type, "error");
  }
  assert.deepEqual(seen, [[false, "CAI-1", { via: "web", ticket: "CAI-1" }], [false, undefined, { via: "web", ticket: undefined }]]);
});

void test("the readiness socket sees loss while a signed-in page holds and reconciles rows", async () => {
  const { source, sidecar } = await startRouterFixture();
  const page = await connectClient(sidecar, "page");
  const cli = await openWebSocket(sidecar, [SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(VALID_TOKEN).toString("base64url")]);
  await runClientHello(cli, { requestId: "cli", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [], timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS });
  const ended = rawAgent({ terminal_id: "ended", pane_id: "ended-pane", agent_session: null });
  const changed = rawAgent({ agent_status: "working" });
  const joined = rawAgent({ terminal_id: "joined", pane_id: "joined-pane", agent_session: null });
  source.open();
  source.emit({ event: "agent.list", agents: [ended, changed] });
  source.close("feed lost");
  const pageFrames = new JsonFrameQueue(page);
  const cliFrames = new JsonFrameQueue(cli);
  send(page, { type: "agent.feed.subscribe", requestId: "page-feed" });
  send(cli, { type: "agent.feed.subscribe", requestId: "cli-feed" });
  assert.partialDeepStrictEqual(await cliFrames.next(), { type: "agent.feed.status", status: "feed-unavailable" });
  for (const agent of [ended, changed]) assert.partialDeepStrictEqual(await pageFrames.next(), { type: "agent.state", agentId: agent.terminal_id });
  assert.partialDeepStrictEqual(await pageFrames.next(), { type: "agent.feed.status", status: "feed-available" });
  source.open();
  source.emit({ event: "agent.list", agents: [{ ...changed, agent_status: "blocked" }, joined] });
  assert.partialDeepStrictEqual(await pageFrames.next(), { type: "agent.gone", agentId: ended.terminal_id });
  for (const agent of [changed, joined]) assert.partialDeepStrictEqual(await pageFrames.next(), { type: "agent.state", agentId: agent.terminal_id,
    ...(agent === changed ? { state: "blocked" } : {}) });
  assert.partialDeepStrictEqual(await pageFrames.next(), { type: "agent.feed.status", rosterComplete: true });
});

void test("director roles and parents cross the browser socket", async () => {
  const spawnResult = Object.freeze({
    nodeId: "node-router", agentId: "agent", name: "agent", sessionId: "session-router", paneId: "pane-router",
    parentAgentId: "parent", parentRef: { kind: "name", node: "node-router", value: "parent" },
    role: "director", occurrenceId: "occurrence",
  } as const);
  const fixture = await startRouterFixture(table => ({
    ...table,
    "agent.spawn": { kind: "handler", handle: ({ requestId }, context) => {
      context.send({ ...spawnResult, type: "agent.spawned", requestId });
      context.send({ type: "agent.spawn.placement", status: "replay", requestId, result: spawnResult });
    } },
  }));
  fixture.source.open();
  const director = rawAgent({ role: "director", parent_name: "parent", parent_node: "node-router", parent_label: "parent" });
  fixture.source.emit({ event: "agent.list", agents: [director] });
  const socket = await connectClient(fixture.sidecar, "current-role", PROTOCOL_VERSION_MIN);
  const reader = new JsonFrameQueue(socket);
  send(socket, { type: "agent.feed.subscribe", requestId: "role-feed" });
  const expectRole = async () => {
    const frame = parseServerMessage(await reader.next());
    assert.equal(frame.type, "agent.state");
    assert.equal(frame.role, "director");
    assert.deepEqual([frame.parentAgentId, frame.parentRef, frame.parentLabel], [null, spawnResult.parentRef, "parent"]);
  };
  await expectRole();
  assert.equal((await reader.next()).type, "agent.feed.status");
  fixture.source.emit({ event: "agent.list", agents: [{ ...director, agent_status: "working" }] });
  await expectRole();
  send(socket, { type: "agent.spawn", requestId: "spawn-role", nodeId: "node-router", kind: "claude", name: "agent", parentAgentId: null, workingDirectory: "repo" });
  const spawned = parseServerMessage(await reader.next());
  const replayed = parseServerMessage(await reader.next());
  assert.equal(spawned.type, "agent.spawned");
  assert.equal(replayed.type, "agent.spawn.placement");
  for (const reply of [spawned, replayed.result]) {
    assert.deepEqual([reply?.role, reply?.parentAgentId, reply?.parentRef], ["director", "parent", spawnResult.parentRef]);
  }
});

void test("occurrence attach validates the live roster and streams the starting pane", async () => {
  const paneSource = new ScriptedPaneSource();
  paneSource.emit(new TextEncoder().encode("starting output"));
  const provider = new ScriptedPaneSourceProvider();
  const fixture = await startRouterFixture(undefined, () => undefined, {
    paneSources: provider,
    paneAttachOptions: TEST_PANE_ATTACH_OPTIONS,
  });
  fixture.source.open();
  fixture.source.emit({
    event: "agent.list",
    agents: [rawAgent({ agent_session: null })],
  });
  const socket = await connectClient(fixture.sidecar, "hello-occurrence-attach");
  const frames = new JsonFrameQueue(socket);
  try {
    send(socket, { type: "agent.feed.subscribe", requestId: "occurrence-feed" });
    const roster = await frames.next();
    const feedStatus = await frames.next();
    assert.equal(feedStatus.type, "agent.feed.status");
    assert.equal(roster.type, "agent.state");
    if (roster.type !== "agent.state") {
      throw new Error("expected the starting agent in the roster");
    }
    assert.equal(roster.sessionId, null);
    const occurrenceTarget = {
      nodeId: "node-router",
      sessionId: occurrenceLeaseKey("node-router", roster.occurrenceId).sessionId,
      paneId: roster.paneId,
    };
    provider.configure(occurrenceTarget, paneSource);

    send(socket, {
      type: "pane.attach",
      requestId: "occurrence-attach",
      nodeId: "node-router",
      paneId: roster.paneId,
      occurrenceId: roster.occurrenceId,
    });
    const attached = await frames.next();
    const snapshot = await frames.next();
    assert.deepEqual(attached, {
      type: "pane.attached",
      requestId: "occurrence-attach",
      occurrenceId: roster.occurrenceId,
      paneId: roster.paneId,
      epoch: 1,
      sequence: 0,
    });
    assert.equal(snapshot.type, "pane.snapshot");
    if (snapshot.type === "pane.snapshot") {
      assert.equal(Buffer.from(snapshot.data, "base64").toString("utf8"), "starting output");
    }
    assert.equal(paneSource.listenerCount, 1);

    send(socket, {
      type: "pane.detach",
      requestId: "occurrence-detach",
      nodeId: "node-router",
      paneId: roster.paneId,
      occurrenceId: roster.occurrenceId,
    });
    assert.deepEqual(await frames.next(), {
      type: "pane.detached",
      requestId: "occurrence-detach",
      occurrenceId: roster.occurrenceId,
      paneId: roster.paneId,
    });
    assert.equal(paneSource.listenerCount, 0);
  } finally {
    await closeWebSocket(socket);
    await fixture.close();
  }
});

void test("input follows the moved lease to the session key while the occurrence key refuses", async () => {
  const deliveredKeys: string[] = [];
  const fixture = await startRouterFixture(undefined, () => undefined, {
    inputHandlerFactory: (leases) => new SessionInputHandler({
      leases,
      locator: { locate: () => ({ paneId: "pane-router" }) },
      // Deliberately stale: it still reports the occurrence as session-less, so a refusal on that
      // key means the lease moved, not that the route vanished.
      occurrenceLocator: {
        locateOccurrence: () => ({
          paneId: "pane-router",
          agentId: "terminal-router",
          sessionId: null,
        }),
      },
      port: {
        sendKeys: (_nodeId, _paneId, keys) => {
          deliveredKeys.push(...keys);
          return Promise.resolve();
        },
        sendText: () => Promise.resolve(),
        submitPrompt: () => Promise.resolve(),
      },
      observer: { readRecent: () => Promise.resolve("") },
      deliveryTimeoutMs: 100,
      pollIntervalMs: 1,
      observationLines: 10,
    }),
  });
  fixture.source.open();
  fixture.source.emit({
    event: "agent.list",
    agents: [rawAgent({ agent_session: null })],
  });
  const socket = await connectClient(fixture.sidecar, "hello-transfer-input");
  const frames = new JsonFrameQueue(socket);
  try {
    send(socket, { type: "agent.feed.subscribe", requestId: "transfer-input-feed" });
    const startingState = await frames.next();
    await frames.next();
    if (startingState.type !== "agent.state") {
      throw new Error("expected a starting agent state");
    }

    send(socket, {
      type: "lease.claim",
      requestId: "transfer-input-claim",
      nodeId: "node-router",
      occurrenceId: startingState.occurrenceId,
    });
    const occurrenceGrant = await frames.next();
    if (occurrenceGrant.type !== "lease.granted") {
      throw new Error("expected an occurrence lease grant");
    }
    send(socket, {
      type: "occurrence.keys",
      requestId: "keys-before-transfer",
      nodeId: "node-router",
      agentId: startingState.agentId,
      occurrenceId: startingState.occurrenceId,
      epoch: occurrenceGrant.epoch,
      data: "a",
    });
    assert.equal((await frames.next()).type, "keys.accepted");

    fixture.source.emit({ event: "agent.list", agents: [rawAgent()] });
    const transfer = await frames.next();
    if (transfer.type !== "lease.transferred") {
      throw new Error("expected the lease to move in one frame");
    }
    assert.equal((await frames.next()).type, "agent.state");

    send(socket, {
      type: "session.keys",
      requestId: "keys-after-transfer",
      nodeId: "node-router",
      sessionId: "session-router",
      epoch: transfer.epoch,
      data: "b",
    });
    assert.deepEqual(await frames.next(), {
      type: "keys.accepted",
      requestId: "keys-after-transfer",
      nodeId: "node-router",
      sessionId: "session-router",
    });

    send(socket, {
      type: "occurrence.keys",
      requestId: "keys-on-the-vacated-key",
      nodeId: "node-router",
      agentId: startingState.agentId,
      occurrenceId: startingState.occurrenceId,
      epoch: occurrenceGrant.epoch,
      data: "c",
    });
    const refusal = await frames.next();
    assert.equal(refusal.type, "error");
    if (refusal.type === "error") {
      assert.equal(refusal.code, "no-lease");
      assert.equal(refusal.requestId, "keys-on-the-vacated-key");
    }
    assert.deepEqual(deliveredKeys, ["a", "b"]);
  } finally {
    await closeWebSocket(socket);
    await fixture.close();
  }
});

void test("two connections share one target feed and the surviving client keeps streaming", async () => {
  const source = new ScriptedPaneSource();
  const provider = new ScriptedPaneSourceProvider();
  provider.configure(TEST_PANE_TARGET, source);
  const fixture = await startRouterFixture(undefined, undefined, {
    paneSources: provider,
    paneAttachOptions: TEST_PANE_ATTACH_OPTIONS,
  });
  const firstSocket = await connectClient(fixture.sidecar, "hello-pane-shared-first");
  const secondSocket = await connectClient(fixture.sidecar, "hello-pane-shared-second");
  const firstFrames = new JsonFrameQueue(firstSocket);
  const secondFrames = new JsonFrameQueue(secondSocket);
  try {
    send(firstSocket, paneAttachMessage("shared-first-attach"));
    send(secondSocket, paneAttachMessage("shared-second-attach"));
    await firstFrames.next();
    await firstFrames.next();
    await secondFrames.next();
    await secondFrames.next();
    assert.equal(source.listenerCount, 1);

    source.emit(new TextEncoder().encode("shared-live"));
    const firstOutput = await firstFrames.next();
    const secondOutput = await secondFrames.next();
    for (const outputMessage of [firstOutput, secondOutput]) {
      assert.equal(outputMessage.type, "pane.output");
      if (outputMessage.type === "pane.output") {
        assert.equal(Buffer.from(outputMessage.data, "base64").toString("utf8"), "shared-live");
      }
    }

    send(firstSocket, paneDetachMessage("shared-first-detach"));
    assert.deepEqual(await firstFrames.next(), {
      type: "pane.detached",
      requestId: "shared-first-detach",
      sessionId: TEST_PANE_TARGET.sessionId,
      paneId: TEST_PANE_TARGET.paneId,
    });
    assert.equal(source.listenerCount, 1);

    source.emit(new TextEncoder().encode("surviving-live"));
    const survivingOutput = await secondFrames.next();
    assert.equal(survivingOutput.type, "pane.output");
    if (survivingOutput.type === "pane.output") {
      assert.equal(
        Buffer.from(survivingOutput.data, "base64").toString("utf8"),
        "surviving-live",
      );
    }
    await firstFrames.expectMute(firstSocket);

    send(secondSocket, paneDetachMessage("shared-second-detach"));
    assert.equal((await secondFrames.next()).type, "pane.detached");
    assert.equal(source.listenerCount, 0);
  } finally {
    await Promise.all([closeWebSocket(firstSocket), closeWebSocket(secondSocket)]);
    await fixture.close();
  }
});

type PropertyRunOptions = Readonly<{
  seed?: number;
  numRuns: number;
}>;

const PROPERTY_EXPLORATORY_SEED = 1_509_2026;

type RouterPropertyContext = {
  timers: InjectedPropertyTimers;
  provider: PropertyPaneSourceProvider;
  model: PropertyRegistryModel;
  scheduler: PropertySendScheduler;
  ringObservations: [PropertyRingObservation, PropertyRingObservation];
  sourceEmitCounts: [number, number];
  staleSnapshotCounts: [number, number];
  contextMessages: ServerMessage[][];
  consumer: FeedConsumer;
  controller: FeedLeaseRouterController;
  contexts: RouterHandlerContext[];
  openOwners: [boolean, boolean];
  attachDisposition: Extract<RouterDispositionTable["pane.attach"], { kind: "handler" }>;
  detachDisposition: Extract<RouterDispositionTable["pane.detach"], { kind: "handler" }>;
};

function closePropertyOwner(context: RouterPropertyContext, ownerIndex: PropertyOwnerIndex): void {
  if (!context.openOwners[ownerIndex]) {
    return;
  }
  context.model.releaseOwner(ownerIndex);
  context.controller.closeConnection(context.contexts[ownerIndex]);
  context.model.assertOwnerReleased(ownerIndex);
  context.openOwners[ownerIndex] = false;
}

async function applyAttachPropertyOperation(
  context: RouterPropertyContext,
  operation: Extract<PropertyOperation, { kind: "attach" }>,
  operationIndex: number,
): Promise<void> {
  const target = PROPERTY_TARGETS[operation.targetIndex];
  const requestId = `property-attach-${operationIndex}`;
  const snapshotBytesAtAttach = context.provider.snapshotBytesAt(operation.targetIndex);
  context.model.release(context.model.current(operation.ownerIndex, operation.targetIndex));
  context.provider.queueSnapshotOutcome(operation.targetIndex, operation.snapshotOutcome);
  await context.attachDisposition.handle({
    type: "pane.attach",
    requestId,
    ...target,
  }, context.contexts[operation.ownerIndex]);
  const actualSnapshotOutcome =
    context.provider.snapshotOutcomeAt(operation.targetIndex) ?? "success";
  context.model.add(
    operation.ownerIndex,
    operation.targetIndex,
    requestId,
    actualSnapshotOutcome,
    snapshotBytesAtAttach,
  );
}

async function applyDetachPropertyOperation(
  context: RouterPropertyContext,
  operation: Extract<PropertyOperation, { kind: "detach" }>,
  operationIndex: number,
): Promise<void> {
  const expectedAttachment = context.model.current(
    operation.ownerIndex,
    operation.targetIndex,
  );
  context.model.release(expectedAttachment);
  const previousMessageCount = context.contextMessages[operation.ownerIndex].length;
  await context.detachDisposition.handle({
    type: "pane.detach",
    requestId: `property-detach-${operationIndex}`,
    ...PROPERTY_TARGETS[operation.targetIndex],
  }, context.contexts[operation.ownerIndex]);
  const newMessages = context.contextMessages[operation.ownerIndex].slice(previousMessageCount);
  assert.equal(newMessages.length, 1);
  const response = newMessages[0];
  if (expectedAttachment === undefined) {
    assert.equal(response?.type, "error");
    if (response?.type === "error") {
      assert.equal(response.code, "not-found");
    }
  } else {
    assert.deepEqual(response, {
      type: "pane.detached",
      requestId: `property-detach-${operationIndex}`,
      sessionId: PROPERTY_TARGETS[operation.targetIndex].sessionId,
      paneId: PROPERTY_TARGETS[operation.targetIndex].paneId,
    });
  }
}

function applyEmitPropertyOperation(
  context: RouterPropertyContext,
  operation: Extract<PropertyOperation, { kind: "emit" }>,
): PropertyRingEmission {
  const emittedBytes = new Uint8Array(operation.byteLength).fill(operation.targetIndex + 1);
  const feedWasInitialized = context.provider.sourceListenerCountAt(operation.targetIndex) > 0
    && context.provider.snapshotReadyAt(operation.targetIndex);
  context.provider.sourceAt(operation.targetIndex).emit(emittedBytes);
  return {
    targetIndex: operation.targetIndex,
    bytes: emittedBytes,
    feedWasInitialized,
  };
}

function releasePropertyErrorRequests(
  context: RouterPropertyContext,
  previousMessageCounts: readonly number[],
): void {
  for (const [ownerIndex, messages] of context.contextMessages.entries()) {
    for (const message of messages.slice(previousMessageCounts[ownerIndex])) {
      if (message.type === "error" && message.requestId !== undefined) {
        context.model.releaseRequest(ownerIndex as PropertyOwnerIndex, message.requestId);
      }
    }
  }
}

async function applyRouterPropertyOperation(
  context: RouterPropertyContext,
  operation: PropertyOperation,
  operationIndex: number,
): Promise<void> {
  const previousMessageCounts = context.contextMessages.map((messages) => messages.length);
  let expectedEmission: PropertyRingEmission | undefined;
  switch (operation.kind) {
    case "attach":
      if (!context.openOwners[operation.ownerIndex]) {
        return;
      }
      await applyAttachPropertyOperation(context, operation, operationIndex);
      break;
    case "detach":
      if (!context.openOwners[operation.ownerIndex]) {
        return;
      }
      await applyDetachPropertyOperation(context, operation, operationIndex);
      break;
    case "close":
      closePropertyOwner(context, operation.ownerIndex);
      break;
    case "emit":
      expectedEmission = applyEmitPropertyOperation(context, operation);
      break;
    case "release-snapshots":
      context.provider.releaseSnapshots();
      break;
    case "release-sends":
      context.scheduler.releaseStalledSends();
      break;
  }
  await drainInjectedPropertyTimers(context.timers);
  assertPropertyRingProgress(
    context.provider,
    context.ringObservations,
    context.sourceEmitCounts,
    context.staleSnapshotCounts,
    operation.kind === "attach" || operation.kind === "release-snapshots",
    expectedEmission,
  );
  if (operation.kind === "release-snapshots") {
    context.model.releaseFailedSnapshots();
  }
  releasePropertyErrorRequests(context, previousMessageCounts);
}

function assertRouterStreamMessages(context: RouterPropertyContext): void {
  assert.deepEqual(context.provider.listenerCounts(), [0, 0]);
  for (const sendRecord of context.scheduler.records) {
    if (
      sendRecord.message.type !== "pane.attached"
      && sendRecord.message.type !== "pane.snapshot"
      && sendRecord.message.type !== "pane.output"
      && sendRecord.message.type !== "pane.resync-required"
    ) {
      continue;
    }
    if (sendRecord.message.type === "pane.attached") {
      context.model.assertAttachedMessage(sendRecord.ownerIndex, sendRecord.message);
    } else if (sendRecord.message.type === "pane.snapshot") {
      context.model.assertSnapshotMessage(sendRecord.ownerIndex, sendRecord.message);
    }
    const attachment = context.model.forStreamMessage(sendRecord.ownerIndex, sendRecord.message);
    assert.notEqual(attachment, undefined, JSON.stringify(sendRecord));
    if (attachment !== undefined) {
      assert.ok(
        attachment.releasedAt === undefined || sendRecord.sequence < attachment.releasedAt,
        `stream frame ${sendRecord.message.type} was sent after release`,
      );
    }
  }
}

async function runRegistryProperty(options: PropertyRunOptions): Promise<void> {
  await fc.assert(
      fc.asyncProperty(
        propertyScenarioArbitrary,
        async (scenario) => {
          const timers = new InjectedPropertyTimers();
          await withInjectedPropertyTimers(timers, async () => {
          const provider = new PropertyPaneSourceProvider(timers);
          const clock = new PropertyEventClock();
          const model = new PropertyRegistryModel(clock);
          const scheduler = new PropertySendScheduler(timers, clock, scenario.sendOutcomes);
          const ringObservations: [PropertyRingObservation, PropertyRingObservation] = [
            propertyRingObservation(provider, 0),
            propertyRingObservation(provider, 1),
          ];
          const sourceEmitCounts: [number, number] = [
            provider.sourceEmitCountAt(0),
            provider.sourceEmitCountAt(1),
          ];
          const staleSnapshotCounts: [number, number] = [
            provider.staleSnapshotCountAt(0),
            provider.staleSnapshotCountAt(1),
          ];
          const contextMessages: ServerMessage[][] = [[], []];
          const diagnostics: unknown[] = [];
          const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
          const leases = new LeaseRegistry({
            ttlMs: 20_000,
            clock: () => 0,
            schedule: () => () => undefined,
            onListenerError: (error) => diagnostics.push(error),
          });
          const controller = new FeedLeaseRouterController(consumer, leases, (error) => {
            diagnostics.push(error);
          }, {
            paneSources: provider,
            paneAttachOptions: {
              maxQueueBytes: scenario.maxQueueBytes,
              stalledSendTimeoutMs: scenario.stalledSendTimeoutMs,
              maxFrameRingBytes: 2_048,
              rebaselineTimeoutMs: 1_000,
            },
          });
          const contexts: RouterHandlerContext[] = [];
          const openOwners: [boolean, boolean] = [true, true];
          const closePropertyOwner = (ownerIndex: PropertyOwnerIndex): void => {
            if (!openOwners[ownerIndex]) {
              return;
            }
            model.releaseOwner(ownerIndex);
            controller.closeConnection(contexts[ownerIndex]);
            model.assertOwnerReleased(ownerIndex);
            openOwners[ownerIndex] = false;
          };
          for (const ownerIndex of [0, 1] as const) {
            const context: RouterHandlerContext = {
              ownerId: `property-owner-${ownerIndex}`,
              nodeIdDefault: "property-node-zero",
              version: 3,
              peerCapabilities: [],
              send: (message) => {
                contextMessages[ownerIndex].push(message);
                clock.tick();
              },
              sendWithCompletion: (message) => {
                model.observeResync(ownerIndex, message);
                return scheduler.send(ownerIndex, message);
              },
              terminate: () => closePropertyOwner(ownerIndex),
            };
            contexts.push(context);
            controller.openConnection(context);
          }
          const dispositions = controller.createDispositionTable();
          const attachDisposition = dispositions["pane.attach"];
          const detachDisposition = dispositions["pane.detach"];
          if (attachDisposition.kind !== "handler" || detachDisposition.kind !== "handler") {
            throw new Error("pane dispositions must be handlers");
          }
          const propertyContext: RouterPropertyContext = {
            timers,
            provider,
            model,
            scheduler,
            ringObservations,
            sourceEmitCounts,
            staleSnapshotCounts,
            contextMessages,
            consumer,
            controller,
            contexts,
            openOwners,
            attachDisposition,
            detachDisposition,
          };

          const setupOperations: readonly PropertyOperation[] = [
            {
              kind: "attach",
              ownerIndex: 0,
              targetIndex: 0,
              snapshotOutcome: "success",
            },
            { kind: "release-snapshots" },
            { kind: "release-sends" },
            {
              kind: "attach",
              ownerIndex: 0,
              targetIndex: 0,
              snapshotOutcome: "success",
            },
            {
              kind: "attach",
              ownerIndex: 1,
              targetIndex: 0,
              snapshotOutcome: "success",
            },
            { kind: "detach", ownerIndex: 1, targetIndex: 1 },
            { kind: "detach", ownerIndex: 0, targetIndex: 0 },
            { kind: "detach", ownerIndex: 1, targetIndex: 0 },
            {
              kind: "attach",
              ownerIndex: 0,
              targetIndex: 1,
              snapshotOutcome: "failure",
            },
            { kind: "release-snapshots" },
          ];

          for (const [operationIndex, operation] of [
            ...setupOperations,
            ...scenario.operations,
          ].entries()) {
            await applyRouterPropertyOperation(propertyContext, operation, operationIndex);
          }

          model.releaseAll();
          controller.close();
          provider.releaseSnapshots();
          await drainInjectedPropertyTimers(timers);
          assertPropertyRingProgress(
            provider,
            ringObservations,
            sourceEmitCounts,
            staleSnapshotCounts,
            true,
          );
          await Promise.resolve();
          consumer.close();

          assertRouterStreamMessages(propertyContext);
          void diagnostics;
          });
        },
      ),
      {
        numRuns: options.numRuns,
        endOnFailure: true,
        ...(options.seed === undefined ? {} : { seed: options.seed }),
      },
    );
}

// Set CAIRN_PROPERTY_UNSEEDED=1 to explore with fast-check's random seed locally.
void test(
  "Properties: registry law: no delivery after release, no cross-owner release, no leaked listener, under interleaved attach/detach/close/replacement with delayed snapshots",
  async () => {
    await runRegistryProperty({
      numRuns: 40,
      ...(process.env.CAIRN_PROPERTY_UNSEEDED === "1"
        ? {}
        : { seed: PROPERTY_EXPLORATORY_SEED }),
    });
  },
);

void test("another member directory request completes while a prompt waits for reconnect", async () => {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000 });
  const listening = Promise.withResolvers<void>();
  const steps: string[] = [];
  let expire: (() => void) | undefined;
  const inputHandler = new SessionInputHandler({
    leases, locator: consumer, isConnectedFor: () => false,
    onReconnect: () => { listening.resolve(); return () => undefined; },
    port: {
      sendText: () => Promise.reject(new Error("no disconnected write")),
      sendKeys: () => Promise.reject(new Error("no disconnected write")),
      submitPrompt: () => Promise.reject(new Error("no disconnected write")),
    },
    observer: { readRecent: () => Promise.reject(new Error("no disconnected read")) },
    deliveryTimeoutMs: 100, pollIntervalMs: 1, observationLines: 40, now: () => 0,
    timer: (callback) => { expire = callback; return () => undefined; },
  });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    inputHandler,
    directoryResolverPort: {
      resolve: (message) => {
        steps.push("directory");
        return Promise.resolve({ type: "directory.resolved", requestId: message.requestId, nodeId: message.nodeId, relativePath: ".", absolutePath: "/member-a" });
      },
    },
  });
  const router = new MessageRouter({
    dispositions: controller.createDispositionTable(), nodeIdDefault: "member-b", ownerIdFactory: () => "gap-owner",
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => controller.closeConnection(context),
  });
  const socket = new RouterTestSocket();
  router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], operatorAccess: TEST_OPERATOR_ACCESS });
  const lease = leases.claim({ nodeId: "member-b", sessionId: "gap-session" }, "gap-owner", "gap-claim");
  assert.equal(lease.type, "lease.granted");
  if (lease.type !== "lease.granted") throw new Error("gap lease must be granted");
  const emitInput = (requestId: string): void => {
    socket.emit("message", Buffer.from(JSON.stringify({ type: "session.input", requestId, nodeId: "member-b", sessionId: "gap-session", epoch: lease.epoch, data: "queued" })), false);
  };
  const replyFor = (requestId: string): ServerMessage | undefined => socket.sentFrames
    .map((frame) => JSON.parse(frame) as ServerMessage).find((reply) => reply.requestId === requestId);
  try {
    socket.emit("message", Buffer.from(JSON.stringify({ type: "session.prompt", requestId: "gap-prompt", nodeId: "member-b", sessionId: "gap-session", epoch: lease.epoch, prompt: "hello" })), false);
    await withTestDeadline(listening.promise, "prompt reconnect subscription");
    socket.emit("message", Buffer.from(JSON.stringify({ type: "directory.resolve", requestId: "other-member", nodeId: "member-a", path: "." })), false);
    await flushRouterDispatch();
    for (let requestIndex = 1; requestIndex < MAX_IN_FLIGHT_FRAMES_PER_SESSION; requestIndex += 1) emitInput(`queued-${requestIndex}`);
    emitInput("overflow");
    steps.push("deadline");
    assert.ok(expire, "the existing input deadline must bound the held prompt");
    expire();
    await waitForTestCondition(() => replyFor(`queued-${MAX_IN_FLIGHT_FRAMES_PER_SESSION - 1}`) !== undefined, "queued input settlements");
    assert.deepEqual(steps, ["directory", "deadline"]);
    assert.equal((replyFor("gap-prompt") as { code: string }).code, "machine-not-connected");
    assert.deepEqual(replyFor("other-member"), { type: "directory.resolved", requestId: "other-member", nodeId: "member-a", relativePath: "." });
    assert.deepEqual(replyFor("overflow"), { type: "error", requestId: "overflow", code: "input-overloaded", message: `Input target already has ${MAX_IN_FLIGHT_FRAMES_PER_SESSION} in-flight frames` });
    emitInput("after-settlement");
    await waitForTestCondition(() => replyFor("after-settlement") !== undefined, "released ingress slot");
    assert.equal((replyFor("after-settlement") as { code: string }).code, "machine-not-connected");
  } finally {
    socket.close(); router.close(); controller.close(); consumer.close(); leases.disconnect("gap-owner");
  }
});

void test("a throwing handler returns a generic internal error and keeps the socket open", async () => {
  const diagnostics: unknown[] = [];
  const fixture = await startRouterFixture((baseTable) => ({
    ...baseTable,
    "session.input": {
      kind: "handler",
      handle: () => {
        throw new Error("private diagnostic text");
      },
    },
  }), (error) => diagnostics.push(error));
  const socket = await connectClient(fixture.sidecar, "hello-throw");
  const frames = new JsonFrameQueue(socket);
  try {
    send(socket, {
      type: "session.input",
      requestId: "throw-request",
      nodeId: "node-router",
      sessionId: "session-router",
      epoch: 1,
      data: "input",
    });
    assert.deepEqual(await frames.next(), {
      type: "error",
      requestId: "throw-request",
      code: "internal",
      message: "The sidecar could not process the message.",
    });
    assert.equal(socket.readyState, WebSocket.OPEN);
    assert.equal(diagnostics.length, 1);
    assert.match(String(diagnostics[0]), /private diagnostic text/u);
    send(socket, { type: "bogus" });
    const followup = await frames.next();
    assert.equal(followup.type, "error");
    assert.equal(followup.code, "unknown-message-type");
  } finally {
    await closeWebSocket(socket);
    await fixture.close();
  }
});

async function assertLateInputResponseIsSilent(
  messageType: "session.input" | "session.keys",
): Promise<void> {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const responseGate = new DeferredValue<void>();
  const handlerStartedGate = new DeferredValue<void>();
  let observedText = "";
  const inputHandler = new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: "pane-router" }) },
    port: {
      sendText: async () => { handlerStartedGate.resolve(); await responseGate.promise; observedText = "late input"; },
      sendKeys: () => { handlerStartedGate.resolve(); return responseGate.promise; },
      submitPrompt: () => Promise.resolve(),
    },
    observer: { readRecent: () => Promise.resolve(observedText) },
    deliveryTimeoutMs: 100,
    pollIntervalMs: 1,
    observationLines: 10,
    now: () => 0,
    timer: () => () => undefined,
  });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    inputHandler,
  });
  const closedMessages: ServerMessage[] = [];
  const siblingMessages: ServerMessage[] = [];
  const closedContext = { ...makeRouterTestContext("late-input-owner", closedMessages), operatorAccess: TEST_OPERATOR_ACCESS };
  const siblingContext = makeRouterTestContext("late-input-owner", siblingMessages);
  const inputDisposition = controller.createDispositionTable()[messageType];
  if (inputDisposition.kind !== "handler") {
    throw new Error(`${messageType} disposition must be a handler`);
  }
  controller.openConnection(closedContext);
  controller.openConnection(siblingContext);
  const lease = leases.claim({ nodeId: "node-router", sessionId: "session-router" }, "late-input-owner", "late-input-claim");
  assert.equal(lease.type, "lease.granted");
  try {
    const message = messageType === "session.input"
      ? {
          type: "session.input" as const,
          requestId: "late-input-request",
          nodeId: "node-router",
          sessionId: "session-router",
          epoch: 1,
          data: "late input",
        }
      : {
          type: "session.keys" as const,
          requestId: "late-keys-request",
          nodeId: "node-router",
          sessionId: "session-router",
          epoch: 1,
          data: "late keys",
        };
    const operation = inputDisposition.handle(message, closedContext);
    await withTestDeadline(handlerStartedGate.promise, `${messageType} handler start`);
    controller.closeConnection(closedContext);
    responseGate.resolve();
    await operation;
    assert.deepEqual(closedMessages, []);
    // The sibling shares the owner id and never asked, so the reply is not rerouted to it.
    assert.deepEqual(siblingMessages, []);
  } finally {
    leases.disconnect("late-input-owner");
    controller.close();
    consumer.close();
  }
}

// Test contract corrected because: a second connection on one owner id no longer ends the first,
// so replacement is not an invalidation any more. What still has to hold is that a reply never
// reaches a closed connection, and never reaches a sibling that did not ask for it.
void test("input and keys drop replies after their connection context closes, and never reroute to a sibling", async () => {
  await assertLateInputResponseIsSilent("session.input");
  await assertLateInputResponseIsSilent("session.keys");
});






for (const failedBaseline of [false, true]) {
void test(failedBaseline ? "a failed occurrence baseline still writes once and reaches the browser callback" : "a starting agent's prompt reaches the browser as keys.accepted, then its started stage", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  let writes = 0;
  const workingListeners = new Set<(working: boolean) => void>();
  const fixture = await startRouterFixture(undefined, () => undefined, {
    inputHandlerFactory: (leases) => new SessionInputHandler({
      leases,
      locator: { locate: () => undefined },
      occurrenceLocator: {
        locateOccurrence: () => ({ paneId: "pane-router", agentId: "terminal-router", sessionId: null }),
      },
      port: {
        sendKeys: () => Promise.resolve(),
        sendText: () => Promise.resolve(),
        submitPrompt: () => {
          writes++;
          for (const listener of workingListeners) {
            listener(true);
          }
          return Promise.resolve();
        },
      },
      observer: { readRecent: () => failedBaseline ? Promise.reject(new Error("pane read failed")) : Promise.resolve("") },
      deliveryTimeoutMs: 100,
      pollIntervalMs: 1,
      observationLines: 10,
      activity: {
        watchSession: () => () => undefined,
        watchAgent: (_nodeId, _agentId, listener) => {
          workingListeners.add(listener);
          listener(false);
          return () => workingListeners.delete(listener);
        },
      },
    }),
  });
  fixture.source.open();
  fixture.source.emit({ event: "agent.list", agents: [rawAgent({ agent_session: null })] });
  const socket = await connectClient(fixture.sidecar, "hello-occurrence-prompt-stage");
  const frames = new JsonFrameQueue(socket);
  try {
    send(socket, { type: "agent.feed.subscribe", requestId: "occurrence-prompt-feed" });
    const startingState = await frames.next();
    await frames.next();
    if (startingState.type !== "agent.state") {
      throw new Error("expected a starting agent state");
    }
    send(socket, {
      type: "lease.claim",
      requestId: "occurrence-prompt-claim",
      nodeId: "node-router",
      occurrenceId: startingState.occurrenceId,
    });
    const grant = await frames.next();
    if (grant.type !== "lease.granted") {
      throw new Error("expected an occurrence lease grant");
    }
    send(socket, {
      type: "occurrence.keys",
      requestId: "occurrence-prompt-request",
      nodeId: "node-router",
      agentId: startingState.agentId,
      occurrenceId: startingState.occurrenceId,
      epoch: grant.epoch,
      data: failedBaseline ? "inspect the task\r" : "/status\r",
    });

    const delivered = await frames.next();
    assert.equal(writes, 1);
    assert.deepEqual(delivered, {
      type: "keys.accepted",
      requestId: "occurrence-prompt-request",
      nodeId: "node-router",
      occurrenceId: startingState.occurrenceId,
    });
    assert.deepEqual(await frames.next(), {
      type: "prompt.accepted",
      requestId: "occurrence-prompt-request",
      nodeId: "node-router",
      occurrenceId: startingState.occurrenceId,
      epoch: grant.epoch,
      startedBy: "working",
    });
    assert.equal(workingListeners.size, 0);
  } finally {
    await closeWebSocket(socket);
    await fixture.close();
  }
});

}

void test("the router table explicitly refuses operator ruling requests before a handler exists", () => {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: 20_000 }), () => undefined, {});
  const table = controller.createDispositionTable();
  assert.deepEqual(table["operator.ruling.request"], { kind: "unsupported" });
});

void test("a glossary lookup answers only a live operator, never holds the socket's next request, and skips a closed socket", async () => {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000 });
  assert.deepEqual(new FeedLeaseRouterController(consumer, leases, () => undefined, {}).createDispositionTable()["glossary.define"],
    { kind: "unsupported" }, "a host with no connector has no glossary route");
  const held = new Map<string, (reply: GlossaryDefinitionMessage) => void>();
  const asked: string[] = [];
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, { glossary: {
    define: (message) => {
      asked.push(message.term);
      const reply: GlossaryDefinitionMessage = { type: "glossary.definition", requestId: message.requestId, definition: message.term,
        learnMoreUrl: "https://example.com/", learnMoreLabel: "Learn more at example.com" };
      return message.term === "slow" ? new Promise((resolve) => held.set(message.requestId, resolve)) : Promise.resolve(reply);
    },
  } });
  const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: "test-host",
    onConnectionOpen: (context) => controller.openConnection(context), onConnectionClose: (context) => controller.closeConnection(context) });
  const connect = (operator: boolean) => {
    const socket = new RouterTestSocket();
    router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [],
      inputOrigin: operator ? "operator" : "automation", ...(operator ? { operatorAccess: TEST_OPERATOR_ACCESS } : {}) });
    return socket;
  };
  const define = (socket: RouterTestSocket, requestId: string, term: string) => socket.emit("message",
    Buffer.from(JSON.stringify({ type: "glossary.define", requestId, version: "1", term, context: "" })), false);
  const replies = (socket: RouterTestSocket) => socket.sentFrames.map((frame) => parseServerMessage(JSON.parse(frame)));
  try {
    const automation = connect(false);
    define(automation, "denied", "EBUSY");
    const operator = connect(true);
    define(operator, "slow-request", "slow");
    define(operator, "fast-request", "fast");
    define(operator, "oversized", "x".repeat(GLOSSARY_TERM_MAX_CHARS + 1));
    await flushRouterDispatch();
    assert.deepEqual(replies(automation).map((reply) => reply.type === "error" && reply.code), ["unauthorized"]);
    assert.deepEqual(replies(operator).map((reply) => reply.type === "glossary.definition" ? reply.requestId : reply.type === "error" && reply.code), ["fast-request", "validation-failed"]);
    assert.deepEqual(asked, ["slow", "fast"]);
    operator.close();
    held.get("slow-request")?.({ type: "glossary.definition", requestId: "slow-request", learnMoreUrl: "https://example.com/", learnMoreLabel: "Search the web" });
    await flushRouterDispatch();
    assert.equal(operator.sentFrames.length, 2, "no reply reaches a closed socket");
  } finally {
    router.close();
    controller.close();
    consumer.close();
  }
});

void test("the router table refuses director inbox requests before a handler exists", () => {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: 20_000 }), () => undefined, {});
  assert.deepEqual(controller.createDispositionTable()["director.inbox.request"], { kind: "unsupported" });
});

void test("an older peer cannot dispatch a director inbox request", {
  timeout: TEST_HANG_CEILING_MILLISECONDS,
}, async () => {
  const fixture = await startRouterFixture(table => ({
    ...table,
    "director.inbox.request": {
      kind: "handler",
      handle: (message, context) => context.send({
        type: "director.inbox.result", requestId: message.requestId,
        result: { kind: "unread", entries: [], hasMore: false },
      }),
    },
  }));
  const requestAt = async (version: number) => {
    const socket = await connectClient(fixture.sidecar, "hello", version);
    const frames = new JsonFrameQueue(socket);
    send(socket, {
      type: "director.inbox.request", requestId: "request", paneId: "pane-1", operation: { action: "read" },
    });
    return parseServerMessage(await frames.next());
  };
  try {
    assert.deepEqual(await requestAt(DIRECTOR_INBOX_PROTOCOL_VERSION_MIN), {
      type: "director.inbox.result", requestId: "request",
      result: { kind: "unread", entries: [], hasMore: false },
    });
    assert.deepEqual(await requestAt(DIRECTOR_INBOX_PROTOCOL_VERSION_MIN - 1), {
      type: "error", requestId: "request", code: "unknown-message-type", message: "Director inbox requires an updated peer",
    });
  } finally {
    await fixture.close();
  }
});

void test("agent inbox refuses peers below protocol 60 before dispatch", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const fixture = await startRouterFixture(table => ({
    ...table,
    "agent.inbox.request": { kind: "handler", handle: () => assert.fail("old peer reached agent inbox") },
  }));
  try {
    const socket = await connectClient(fixture.sidecar, "hello", 59);
    const frames = new JsonFrameQueue(socket);
    send(socket, { type: "agent.inbox.request", requestId: "inbox", paneId: "pane-1", operation: { action: "read" } });
    assert.deepEqual(parseServerMessage(await frames.next()), {
      type: "error", requestId: "inbox", code: "unknown-message-type", message: "Agent inbox requires an updated peer",
    });
  } finally {
    await fixture.close();
  }
});

const emptyHealthFeed = {
  getFeedStatuses: () => [], latestFeedObservation: () => undefined,
  displayFeedStatuses: () => [], displayFeedObservation: () => undefined,
};

void test("Fleet Health separates failed corpus and member feed readings on the operator socket", async () => {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: 20_000 }), () => undefined, {});
  let reads = 0;
  const unavailable: ServerMessage = { type: "error", code: "corpus-unavailable", message: "private diagnostic" };
  const readFleetHealth = createFleetHealthReader({ hasNoAccount: () => false,
    hostNodeId: "test-host", corpusNodeId: "test-host",
    corpusReader: {
      list: request => { reads += 1; assert.equal(request.limit, 1); return Promise.resolve(unavailable); },
      read: () => Promise.resolve(unavailable), prefixes: () => Promise.resolve(unavailable), status: () => Promise.resolve(unavailable),
    },
    feed: { ...emptyHealthFeed, getFeedStatuses: () => [{ nodeId: "test-member", message: {
      type: "agent.feed.status", status: "feed-unavailable", unavailable: "never-connected",
    } }] },
    members: () => ["test-member"], feedTtlMs: 20_000, gateway: () => ({ mode: "own-logins" }),
    gatewayEvidence: () => assert.fail("own-login reading consulted gateway evidence"),
  });
  let failHealth = false;
  const unreadDisk = { nodeId: "test-member", name: "desk", use: "state", ageMs: 0, expiresInMs: 0 } as const;
  const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: "test-host",
    readFleetHealth: () => failHealth ? Promise.reject(new Error("private diagnostic")) : readFleetHealth(),
    readGatewayKeyFailures: () => [{ nodeId: "test-host", balancer: "codex", reason: "key-left", removedNodeIds: ["test-member"], withoutKeyNodeIds: [] }],
    readDisks: () => [unreadDisk],
    readReviewCredentials: () => fleetReviewCredentials(["test-member"], () => ({
      receivedAt: 100, readings: [{ seat: "sonnet", platform: "process-containment-unavailable",
        login: "unknown", version: "unknown", policy: "unknown", ageMs: 0 }],
    }), 110),
    readLaneCredentials: () => fleetLaneCredentials(["test-member"], () => ({
      receivedAt: 100, readings: { codex: { setup: "present", qualification: "allowed", authMode: "own-login", cliVersion: "1.2.3",
        login: { state: "signed-in", source: "local-status", ageMs: 10 } } },
    }), 110),
  });
  const request = Buffer.from(JSON.stringify({ type: "fleet.health.get", requestId: "health-request", version: "1" }));
  const send = (operator: boolean, version: number) => {
    const socket = new RouterTestSocket();
    router.onConnection({ socket: socket as unknown as WebSocket, version, peerCapabilities: [],
      inputOrigin: operator ? "operator" : "automation", ...(operator ? { operatorAccess: TEST_OPERATOR_ACCESS } : {}) });
    socket.emit("message", request, false);
    return socket;
  };
  try {
    const current = PROTOCOL_VERSION_MAX;
    const anonymous = send(false, current);
    await flushRouterDispatch();
    const denied = parseServerMessage(JSON.parse(anonymous.sentFrames[0]!));
    assert.equal(denied.type === "error" && denied.code, "unauthorized");
    assert.equal(reads, 0);
    const operator = send(true, current);
    const secondOperator = send(true, current);
    await flushRouterDispatch();
    const reply = parseServerMessage(JSON.parse(operator.sentFrames[0]!));
    assert.equal(reply.type, "fleet.health.snapshot");
    assert.equal(reply.requestId, "health-request");
    assert.deepEqual(reply.disks, [unreadDisk]);
    assert.deepEqual(reply.gatewayKeyFailures, [{ nodeId: "test-host", balancer: "codex", reason: "key-left", removedNodeIds: ["test-member"], withoutKeyNodeIds: [] }]);
    assert.deepEqual(reply.reviewCredentials, [{ nodeId: "test-member", seat: "sonnet",
      platform: "process-containment-unavailable", login: "unknown", version: "unknown", policy: "unknown",
      ageMs: 10, expiresInMs: 89_990, providerAcceptance: "unverified", requiredAuthMode: "claude-first-party" }]);
    assert.deepEqual(reply.laneCredentials, [{ nodeId: "test-member", agent: "codex",
      setup: "present", qualification: "allowed", authMode: "own-login", cliVersion: "1.2.3",
      ageMs: 10, expiresInMs: 74_990, providerAcceptance: "unverified",
      localSignIn: { state: "signed-in", source: "local-status", ageMs: 20, expiresInMs: 74_990 } }]);
    assert.deepEqual(reply.readings.map(({ kind, nodeId, state }) => [kind, nodeId, state]), [
      ["host", "test-host", "live"], ["corpus", "test-host", "unavailable"], ["inference-gateway", "test-host", "disabled"],
      ["member-feed", "test-host", "unknown"], ["member-feed", "test-member", "unavailable"],
    ]);
    assert.equal(parseServerMessage(JSON.parse(secondOperator.sentFrames[0]!)).type, reply.type);
    assert.equal(reads, 1);
    assert.doesNotMatch(operator.sentFrames[0]!, /private diagnostic/u);
    failHealth = true;
    const failed = send(true, current);
    await flushRouterDispatch();
    assert.deepEqual(parseServerMessage(JSON.parse(failed.sentFrames[0]!)), {
      type: "error", requestId: "health-request", code: "internal", message: "Fleet Health unavailable",
    });
  } finally {
    router.close();
    controller.close();
    consumer.close();
  }
});

void test("Fleet Health shows the page the held reading and the lane the immediate loss", async (context) => {
  const source = new ScriptedFeedSource();
  const feed = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(feed, new LeaseRegistry({ ttlMs: 20_000 }), () => undefined, {});
  const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: source.nodeId,
    readFleetHealth: createFleetHealthReader({ feed, hostNodeId: source.nodeId, members: () => [], feedTtlMs: 20_000,
      gateway: () => undefined, gatewayEvidence: () => undefined, hasNoAccount: () => false }),
  });
  context.after(() => { router.close(); controller.close(); feed.close(); });
  source.open();
  source.emit({ event: "agent.list", agents: [] });
  source.close("feed lost");
  for (const [identity, state] of [
    [{ laneNodeId: source.nodeId, laneCredentialCurrent: () => true }, "unavailable"],
    [{ browserSocket: true, operatorAccess: TEST_OPERATOR_ACCESS }, "live"],
  ] as const) {
    const socket = new RouterTestSocket();
    router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ...identity });
    socket.emit("message", Buffer.from(JSON.stringify({ type: "fleet.health.get", requestId: "health", version: "1" })), false);
    await flushRouterDispatch();
    const reply = parseServerMessage(JSON.parse(socket.sentFrames[0]!));
    assert.equal(reply.type, "fleet.health.snapshot");
    assert.equal(reply.readings.find(row => row.kind === "member-feed")?.state, state);
  }
});

void test("Fleet Health reports a stale observation while the page holds the feed at 11 seconds", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const source = new ScriptedFeedSource();
  const feed = new FeedConsumer([{ nodeId: source.nodeId, heartbeatIntervalMs: DEFAULT_INSTALL_FEED.heartbeatIntervalMilliseconds,
    subscribe: source.subscribe.bind(source) }], { heartbeatSilenceMs: DEFAULT_INSTALL_FEED.heartbeatSilenceMilliseconds });
  const controller = new FeedLeaseRouterController(feed, new LeaseRegistry({ ttlMs: 20_000 }), () => undefined, {});
  let elapsed = 0;
  const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: source.nodeId,
    readFleetHealth: createFleetHealthReader({ feed, hostNodeId: source.nodeId, members: () => [], feedTtlMs: DEFAULT_INSTALL_FEED.heartbeatSilenceMilliseconds,
      gateway: () => undefined, gatewayEvidence: () => undefined, hasNoAccount: () => false, now: () => performance.now() + elapsed }),
  });
  context.after(() => { router.close(); controller.close(); feed.close(); });
  source.open();
  source.emit({ event: "agent.list", agents: [] });
  source.close("feed lost");
  elapsed = 11_000;
  context.mock.timers.tick(elapsed);
  for (const [identity, state] of [
    [{ laneNodeId: source.nodeId, laneCredentialCurrent: () => true }, "unavailable"],
    [{ browserSocket: true, operatorAccess: TEST_OPERATOR_ACCESS }, "stale"],
  ] as const) {
    const socket = new RouterTestSocket();
    router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ...identity });
    socket.emit("message", Buffer.from(JSON.stringify({ type: "fleet.health.get", requestId: "health", version: "1" })), false);
    await flushRouterDispatch();
    const reply = parseServerMessage(JSON.parse(socket.sentFrames[0]!));
    assert.equal(reply.type, "fleet.health.snapshot");
    assert.equal(reply.readings.find(row => row.kind === "member-feed")?.state, state);
  }
  assert.equal(feed.displayFeedStatuses()[0]?.message.status, "feed-available");
  const recoveryWindow = DEFAULT_INSTALL_FEED.heartbeatIntervalMilliseconds
    + 2 * (DEFAULT_INSTALL_FEED.heartbeatSilenceMilliseconds - DEFAULT_INSTALL_FEED.heartbeatIntervalMilliseconds);
  context.mock.timers.tick(recoveryWindow - elapsed);
  assert.equal(feed.displayFeedStatuses()[0]?.message.status, "feed-unavailable");
});

void test("browser-marked lane, service and setup connections receive the immediate feed loss", () => {
  const source = new ScriptedFeedSource();
  const feed = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const controller = new FeedLeaseRouterController(feed, new LeaseRegistry({ ttlMs: 20_000 }), () => undefined, {});
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [rawAgent()] });
    source.close("feed lost");
    const subscribe = controller.createDispositionTable()["agent.feed.subscribe"];
    assert.equal(subscribe.kind, "handler");
    for (const [identityName, identity] of [
      ["lane", { laneNodeId: source.nodeId }],
      ["service", { automationExpiresAt: Date.now() + 60_000 }],
      ["setup", { setupHostCurrent: () => true }],
    ] as const) {
      const messages: ServerMessage[] = [];
      const connection = { ...makeRouterTestContext("test-owner", messages), browserSocket: true, ...identity };
      controller.openConnection(connection);
      subscribe.handle({ type: "agent.feed.subscribe", requestId: "feed" }, connection);
      assert.ok(messages.some(message => message.type === "agent.feed.status" && message.status === "feed-unavailable"), identityName);
      assert.equal(messages.some(message => message.type === "agent.state"), false, identityName);
      controller.closeConnection(connection);
    }
  } finally {
    controller.close();
    feed.close();
  }
});

void test("Gemini in a gateway acknowledgment leaves Fleet Health routes unchanged", async () => {
  let balancers: readonly ("claude" | "codex" | "gemini")[] = ["codex", "claude"];
  const read = createFleetHealthReader({ hasNoAccount: () => false,
    hostNodeId: "test-host", feed: emptyHealthFeed,
    members: () => [], feedTtlMs: 20_000,
    gateway: () => ({ mode: "gateway", gatewayNodeId: "test-host", relayUrl: "wss://localhost", balancers }),
    gatewayEvidence: () => "waiting", now: () => 110,
  });
  const routes = async () => (await read()).filter(({ kind }) => kind === "inference-gateway").map(({ route }) => route);
  assert.deepEqual(await routes(), ["codex", "claude"]);
  balancers = ["codex", "gemini", "claude"];
  assert.deepEqual(await routes(), ["codex", "claude"]);
});

void test("Fleet Health expires gateway evidence and discards it on leg replacement", async () => {
  let now = 110;
  let evidence: ReturnType<Parameters<typeof createFleetHealthReader>[0]["gatewayEvidence"]> = {
    claude: { reachable: true, observedAt: 95 },
  };
  const read = createFleetHealthReader({ hasNoAccount: () => false,
    hostNodeId: "test-host", feed: emptyHealthFeed,
    members: () => ["test-member"], feedTtlMs: 20_000, gateway: () => ({ mode: "gateway", gatewayNodeId: "test-gateway", relayUrl: "wss://localhost", balancers: ["claude"] }),
    gatewayEvidence: nodeId => nodeId === "test-member" ? evidence : undefined,
    now: () => now,
  });
  const memberRoute = async () => (await read()).find(row => row.nodeId === "test-member" && row.route === "claude");
  assert.deepEqual(await memberRoute(), { kind: "inference-gateway", nodeId: "test-member", route: "claude",
    source: "connector-probe", state: "live", ageMs: 15, expiresInMs: 74_985 });
  now += 75_000;
  assert.equal((await memberRoute())?.state, "stale");
  evidence = "waiting";
  assert.equal((await memberRoute())?.state, "unknown");
  evidence = "unsupported";
  assert.equal((await memberRoute())?.reason, "upgrade-needed");
});

void test("drain closes idle connections with 1012, keeps a busy one open until its frame settles, and refuses new ones", async () => {
  const running = Promise.withResolvers<void>();
  let started = false;
  const router = new MessageRouter({
    dispositions: { "session.input": { kind: "handler", handle: () => { started = true; return running.promise; } } } as unknown as RouterDispositionTable,
    nodeIdDefault: "node-router",
  });
  const connect = (sendFrame: boolean): number[] => {
    const socket = new RouterTestSocket();
    const closeCodes: number[] = [];
    socket.on("close", (code: number) => closeCodes.push(code));
    router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "drain-owner" });
    if (sendFrame) socket.emit("message", Buffer.from(JSON.stringify({ type: "session.input", requestId: "in-flight", nodeId: "node-router", sessionId: "drain-session", epoch: 1, data: "x" })), false);
    return closeCodes;
  };
  try {
    const busyCloses = connect(true);
    const idleCloses = connect(false);
    await waitForTestCondition(() => started, "the in-flight handler to start");
    let drained = false;
    const draining = router.drain().then(() => { drained = true; });
    await flushRouterDispatch();
    assert.deepEqual(idleCloses, [1012], "an idle connection is told to reconnect at once");
    assert.deepEqual(busyCloses, [], "a busy connection stays open so its frame can answer");
    assert.equal(drained, false, "drain must wait for the running frame");
    assert.deepEqual(connect(false), [1012], "a connection opened during the drain is refused");
    running.resolve();
    await withTestDeadline(draining, "router drain");
    assert.equal(drained, true);
    router.closeConnections();
    assert.deepEqual(busyCloses, [1012]);
  } finally {
    running.resolve();
    router.close();
  }
});

void test("Fleet Health says a reachable gateway has no account, and only then", async () => {
  let reachable = true;
  const read = createFleetHealthReader({
    hostNodeId: "test-host", feed: emptyHealthFeed,
    members: () => [], feedTtlMs: 20_000, now: () => 100,
    gateway: () => ({ mode: "gateway", gatewayNodeId: "test-gateway", relayUrl: "wss://localhost", balancers: ["claude", "codex"] }),
    gatewayEvidence: () => ({ claude: { reachable, observedAt: 100 }, codex: { reachable, observedAt: 100 } }),
    hasNoAccount: provider => provider === "claude",
  });
  const states = async () => (await read()).filter(row => row.kind === "inference-gateway").map(row => [row.route, row.state, row.reason]);
  assert.deepEqual(await states(), [["claude", "unavailable", "no-accounts"], ["codex", "live", undefined]]);
  reachable = false;
  assert.deepEqual(await states(), [["claude", "unavailable", "probe-failed"], ["codex", "unavailable", "probe-failed"]]);
});

void test("Fleet Health only refreshes feed age on an accepted inventory", async () => {
  const source = new ScriptedFeedSource();
  const feed = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  const hostNodeId = source.nodeId;
  let now = performance.now();
  const read = createFleetHealthReader({ hasNoAccount: () => false,
    hostNodeId, feed, members: () => [], feedTtlMs: 20_000,
    gateway: () => ({ mode: "own-logins" }), gatewayEvidence: () => undefined, now: () => now,
  });
  const reading = async () => (await read()).find(row => row.kind === "member-feed");
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [], fresh: false }, null);
    assert.equal((await reading())?.state, "unknown");
    source.emit({ event: "agent.list", agents: [] });
    now = performance.now();
    assert.equal((await reading())?.state, "live");
    now += 20_001;
    source.emit({ event: "agent.list", agents: [], fresh: false }, null);
    assert.equal((await reading())?.state, "stale");
  } finally {
    feed.close();
  }
});

void test("an agent pane stream logs its start, its end and a repeat attach without terminal text", async () => {
  const lines: string[] = [];
  let now = 0;
  const fixture = paneControllerFixture((line) => { lines.push(String(line)); }, () => now);
  const context = streamedContext("log-owner", []);
  fixture.controller.openConnection(context);
  try {
    await fixture.attach.handle({ type: "pane.attach", requestId: "first", ...TEST_PANE_TARGET }, context);
    await flushRouterDispatch();
    now += 10_000;
    fixture.source.emit(new TextEncoder().encode("private-terminal-text"));
    await flushRouterDispatch();
    now += 42_000;
    await fixture.detach.handle({ type: "pane.detach", requestId: "gone", ...TEST_PANE_TARGET }, context);
    await fixture.attach.handle({ type: "pane.attach", requestId: "again", ...TEST_PANE_TARGET }, context);
    await flushRouterDispatch();
    await fixture.attach.handle({ type: "pane.attach", requestId: "over", ...TEST_PANE_TARGET }, context);
    await flushRouterDispatch();
    fixture.controller.closeConnection(context);
    const { nodeId: machine, paneId: pane } = TEST_PANE_TARGET;
    assert.deepEqual(lines.map((line) => line.slice(line.indexOf(" ") + 1)), [
      `pane stream start ${JSON.stringify({ machine, pane })}`,
      `pane stream end ${JSON.stringify({ machine, pane, reason: "detached" })}`,
      `pane stream attached again on this connection ${JSON.stringify({ machine, pane, secondsSinceOutput: 42 })}`,
      `pane stream end ${JSON.stringify({ machine, pane, reason: "replaced by a new attach" })}`,
      `pane stream attached again on this connection ${JSON.stringify({ machine, pane, secondsSinceOutput: 0 })}`,
      `pane stream end ${JSON.stringify({ machine, pane, reason: "page disconnected" })}`,
    ]);
    assert.equal(lines.join("").includes("private-terminal-text") || lines.join("").includes("log-owner"), false);
  } finally {
    fixture.close();
  }
});

void test("a Cancel holds no other frame on its socket", async () => {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000 });
  const answer = Promise.withResolvers<ServerMessage>();
  const inputHandler = new SessionInputHandler({
    leases, locator: consumer,
    port: {
      sendText: () => Promise.reject(new Error("no write")),
      sendKeys: () => Promise.reject(new Error("no write")),
      submitPrompt: () => Promise.reject(new Error("no write")),
    },
    observer: { readRecent: () => Promise.reject(new Error("no read")) },
    deliveryTimeoutMs: 100, pollIntervalMs: 1, observationLines: 40,
  });
  inputHandler.deliverKeys = () => answer.promise;
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    inputHandler,
    directoryResolverPort: {
      resolve: (message) => Promise.resolve({ type: "directory.resolved", requestId: message.requestId, nodeId: message.nodeId, relativePath: ".", absolutePath: "/member-a" }),
    },
  });
  const router = new MessageRouter({
    dispositions: controller.createDispositionTable(), nodeIdDefault: "member-b", ownerIdFactory: () => "cancel-owner",
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => controller.closeConnection(context),
  });
  const socket = new RouterTestSocket();
  router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], operatorAccess: TEST_OPERATOR_ACCESS });
  const lease = leases.claim({ nodeId: "member-b", sessionId: "cancel-session" }, "cancel-owner", "cancel-claim");
  if (lease.type !== "lease.granted") throw new Error("cancel lease must be granted");
  const emit = (frame: object): void => { socket.emit("message", Buffer.from(JSON.stringify(frame)), false); };
  emit({ type: "session.keys", requestId: "cancel", nodeId: "member-b", sessionId: "cancel-session", epoch: lease.epoch, data: "\u001b[A", cancelWaiting: { sendIds: ["waiting-send"] } });
  emit({ type: "directory.resolve", requestId: "other", nodeId: "member-a", path: "." });
  try {
    await waitForTestCondition(() => socket.sentFrames.some((frame) => frame.includes('"directory.resolved"')), "the other frame's answer");
    assert.equal(socket.sentFrames.some((frame) => frame.includes('"requestId":"cancel"')), false);
  } finally {
    answer.resolve({ type: "error", requestId: "cancel", code: "internal", message: "Not sent" });
  }
});
