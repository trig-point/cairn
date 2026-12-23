import {
  DaemonObservation,
  type ObservationOptions,
  type ObservationSocketFactory,
} from "../daemon/observation.ts";
import type { DaemonTerminalFrame, ObserverGeometry } from "../daemon/client-protocol.ts";
import { ReobserveBudget } from "./reobserve-budget.ts";
import { BoundedFrameQueue, type SessionFrame } from "./queue.ts";
import { neverThrows, type UplinkTimer } from "../uplink/socket.ts";
import type { UplinkEpochReason } from "@cairn/contract/fleet";

export type ReobserveReason = "initial" | "resize" | "overflow" | "resubscribe";

/** How often an overflowed session checks whether its transport has drained. */
const SESSION_DRAIN_POLL_MILLISECONDS = 25;

/** Unref'd: the leg's socket keeps the process alive while it lives, and a stray poll never should. */
const systemDrainTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds).unref(),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export type SessionObserverStats = Readonly<{
  observationEpoch: number;
  resetCycles: number;
  fullFramesDelivered: number;
  diffFramesDelivered: number;
  overflowResets: number;
  droppedHeadlessFrames: number;
  framesDroppedWhileDraining: number;
}>;

export type SessionObserverOptions = Readonly<{
  target: string;
  daemonSocketPath: string;
  pinnedProtocolVersion: number;
  helloTimeoutMs: number;
  maxFrameBytes: number;
  baselineTimeoutMs: number;
  geometry: ObserverGeometry;
  queue: BoundedFrameQueue;
  budget: ReobserveBudget;
  onFailure: (reason: string) => void;
  /** Read before every observe and on a daemon close; a reason is what the session fails with. */
  refusal?: () => Promise<string | undefined>;
  /** Where an overflow reports the depth it actually reached, which is otherwise unobservable. */
  onDiagnostic?: (message: string) => void;
  /** Where an observation this observer could not release is reported, so a leak stays countable. */
  onLeaked?: (label: string, reason: string) => void;
  /**
   * Where this observation's epochs resume. The sidecar ring rejects an epoch it has already
   * seen, so the count outlives the leg that carried it.
   */
  initialEpoch?: number;
  observationFactory?: ObservationFactory;
  socketFactory?: ObservationSocketFactory;
  /** The scheduling seam the drain poll runs on, so a test steps it rather than waiting. */
  drainTimer?: UplinkTimer;
}>;

export type ObservationHandle = Readonly<{
  whenObserving(): Promise<void>;
  close(): void;
}>;

export type ObservationFactory = (
  options: ObservationOptions,
  onFrame: (frame: DaemonTerminalFrame) => void,
  onClosed: (reason: string) => void,
) => ObservationHandle;

export class SessionObserverFailedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SessionObserverFailedError";
  }
}

/**
 * A re-observe that a newer one replaced before its baseline arrived. The newer attempt owns the
 * baseline and its own timeout, so the caller that raised this one waits on nothing further.
 */
export class SessionObserverSupersededError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SessionObserverSupersededError";
  }
}

/**
 * One session's terminal leg: an observation, its geometry, and the epoch that names it. Every
 * transition that invalidates a baseline (resize, overflow, resubscribe) is the same act here,
 * a re-observe in a strictly greater epoch whose first delivered frame is full.
 */
export class SessionObserver {
  private readonly options: SessionObserverOptions;
  private readonly observationFactory: ObservationFactory;
  private readonly onDiagnostic: (message: string) => void;
  private readonly onLeaked: (label: string, reason: string) => void;
  private observation: ObservationHandle | undefined;
  private geometry: ObserverGeometry;
  private observationEpoch: number;
  private resetCycles = 0;
  private fullFramesDelivered = 0;
  private diffFramesDelivered = 0;
  private overflowResets = 0;
  private droppedHeadlessFrames = 0;
  private framesDroppedWhileDraining = 0;
  private readonly drainTimer: UplinkTimer;
  /** Armed from an overflow until the transport drains; every frame in between is dropped. */
  private drainPoll: unknown;
  private awaitingBaseline = true;
  private failed = false;
  private closed = false;
  private baselineTimer: ReturnType<typeof setTimeout> | undefined;
  private epochReason: UplinkEpochReason = "resubscribe";
  private baselineResolve: (() => void) | undefined;
  private baselineReject: ((error: Error) => void) | undefined;

  public constructor(options: SessionObserverOptions) {
    this.options = options;
    // This class is exported, so these two callbacks are a public boundary: a direct caller's
    // reporting failure must not skip the handle close that follows it.
    this.onDiagnostic = neverThrows(options.onDiagnostic ?? ((): undefined => undefined));
    this.onLeaked = neverThrows(options.onLeaked ?? ((): undefined => undefined));
    this.geometry = options.geometry;
    this.observationEpoch = options.initialEpoch ?? 0;
    this.observationFactory = options.observationFactory ?? defaultObservationFactory;
    this.drainTimer = options.drainTimer ?? systemDrainTimer;
  }

  public get stats(): SessionObserverStats {
    return {
      observationEpoch: this.observationEpoch,
      resetCycles: this.resetCycles,
      fullFramesDelivered: this.fullFramesDelivered,
      diffFramesDelivered: this.diffFramesDelivered,
      overflowResets: this.overflowResets,
      droppedHeadlessFrames: this.droppedHeadlessFrames,
      framesDroppedWhileDraining: this.framesDroppedWhileDraining,
    };
  }

  public get currentGeometry(): ObserverGeometry {
    return this.geometry;
  }

  public async start(): Promise<void> {
    await this.reobserve("initial");
  }

  public async resize(geometry: ObserverGeometry): Promise<void> {
    this.geometry = geometry;
    await this.reobserve("resize");
  }

  /** Obtains a fresh full frame in a greater epoch, which is what `readSnapshot` asks the source for. */
  public async refresh(reason: ReobserveReason = "resubscribe"): Promise<void> {
    await this.reobserve(reason);
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    // Whatever reporting the close does, the handle release below still runs: a second close()
    // returns on the closed flag, so a step skipped here is a handle nobody will ever release.
    try {
      this.clearBaselineTimer();
      this.cancelDrainWait();
      this.settleBaseline(new SessionObserverFailedError("session observer closed"));
      const highWater = this.options.queue.highWater;
      this.onDiagnostic(
        `session ${this.options.target} closing at highWaterFrames=${highWater.frames} highWaterBytes=${highWater.bytes}`,
      );
    } finally {
      // Last, and deliberately propagating: the leg that owns this observer is the one that records
      // a release it could not complete, and the handle stays attached until this call returns, so a
      // refused close never reads as released.
      this.observation?.close();
      this.observation = undefined;
    }
  }

  /**
   * A handle this observer is releasing rather than handing back to its leg. It is accounted for
   * here because no leg transition is running, and detached only once that account is settled.
   */
  private releaseObservation(observation: ObservationHandle | undefined, what: string): void {
    if (observation === undefined) {
      return;
    }
    try {
      observation.close();
    } catch (error: unknown) {
      const failure = error instanceof Error ? error.message : String(error);
      this.onLeaked(`session ${this.options.target} observation`, failure);
      this.onDiagnostic(
        `session ${this.options.target} could not release the observation ${what}: ${failure}`,
      );
    }
  }

  /** A caller's callback run from a teardown: its own failure must not become the teardown's. */
  private isolate(what: string, notify: () => void): void {
    try {
      notify();
    } catch (error: unknown) {
      this.onDiagnostic(
        `session ${this.options.target} ${what} threw: `
          + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async reobserve(reason: ReobserveReason): Promise<void> {
    if (this.closed) {
      throw new SessionObserverFailedError("session observer is closed");
    }
    // A resize or resubscribe has a caller waiting on its baseline, so it ends a drain wait rather
    // than queueing behind it; a congested leg overflows it again and waits afresh.
    this.cancelDrainWait();
    if (reason !== "initial") {
      const verdict = this.options.budget.request();
      if (verdict.kind === "exhausted") {
        this.failLoudly(
          `re-observe budget of ${verdict.maxReobserves} per ${verdict.windowMs} ms is exhausted for ${this.options.target}`,
        );
        throw new SessionObserverFailedError(
          `Re-observe budget exhausted for ${this.options.target}`,
        );
      }
    }
    // An earlier attempt still waiting for its baseline is settled here, before anything of the new
    // one exists: an unsettled waiter hangs its caller and its timer would fail a healthy session.
    this.clearBaselineTimer();
    this.settleBaseline(
      new SessionObserverSupersededError(
        `re-observe of ${this.options.target} superseded by a ${reason} re-observe`,
      ),
    );
    // The epoch advances BEFORE the old observation is closed, so its close callback lands on a
    // stale epoch and is ignored. Closing first made a re-observe look like a dropped leg.
    const abandonedObservation = this.observation;
    this.observationEpoch += 1;
    this.resetCycles += 1;
    // A re-observe that cannot release the observation it is replacing still has to open the new
    // one, so the abandoned handle is accounted for rather than failing the session.
    this.releaseObservation(abandonedObservation, `its ${reason} re-observe replaced`);
    this.observation = undefined;
    this.options.queue.reset();
    this.epochReason = reason === "initial" ? "resubscribe" : reason;
    this.awaitingBaseline = true;
    const epochAtOpen = this.observationEpoch;
    const baseline = new Promise<void>((resolve, reject) => {
      this.baselineResolve = resolve;
      this.baselineReject = reject;
    });
    void baseline.catch(() => undefined);
    this.baselineTimer = setTimeout(() => {
      if (epochAtOpen !== this.observationEpoch) {
        return;
      }
      this.failLoudly(
        `no full frame for ${this.options.target} within ${this.options.baselineTimeoutMs} ms after a ${reason} re-observe`,
      );
    }, this.options.baselineTimeoutMs);
    if (this.options.refusal !== undefined) {
      // A check that cannot be made refuses the observe: the pane may hold another terminal.
      const refused = await this.options.refusal()
        .catch((error: unknown) => error instanceof Error ? error.message : String(error));
      if (refused !== undefined && epochAtOpen === this.observationEpoch) this.failLoudly(refused);
      // A newer re-observe, a close or a failure has already settled this attempt's baseline.
      if (epochAtOpen !== this.observationEpoch || this.closed || this.failed) return await baseline;
    }
    this.observation = this.observationFactory(
      {
        socketPath: this.options.daemonSocketPath,
        target: this.options.target,
        geometry: this.geometry,
        pinnedProtocolVersion: this.options.pinnedProtocolVersion,
        helloTimeoutMs: this.options.helloTimeoutMs,
        maxFrameBytes: this.options.maxFrameBytes,
        ...(this.options.socketFactory === undefined
          ? {}
          : { socketFactory: this.options.socketFactory }),
      },
      (frame) => this.acceptFrame(epochAtOpen, frame),
      (closeReason) => this.acceptClose(epochAtOpen, closeReason),
    );
    await baseline;
  }

  private acceptFrame(epochAtOpen: number, frame: DaemonTerminalFrame): void {
    if (this.closed || epochAtOpen !== this.observationEpoch) {
      return;
    }
    if (this.drainPoll !== undefined) {
      this.framesDroppedWhileDraining += 1;
      return;
    }
    if (this.awaitingBaseline && !frame.full) {
      // A diff cannot open an epoch: the subscriber has nothing to apply it to.
      this.droppedHeadlessFrames += 1;
      return;
    }
    const sessionFrame: SessionFrame = {
      observationEpoch: this.observationEpoch,
      sequence: frame.sequence,
      full: frame.full,
      geometry: frame.geometry,
      bytes: frame.bytes,
      // Only this side knows why the epoch turned over, so the frame that opens it says so.
      ...(this.awaitingBaseline ? { epochReason: this.epochReason } : {}),
    };
    const offer = this.options.queue.offer(sessionFrame);
    if (offer.kind === "overflow") {
      this.overflowResets += 1;
      this.onDiagnostic(
        `session ${this.options.target} overflowed its ${offer.bound} bound at ` +
          `pendingFrames=${offer.pendingFrames} pendingBytes=${offer.pendingBytes}`,
      );
      this.rebaselineOnceDrained();
      return;
    }
    if (frame.full) {
      this.fullFramesDelivered += 1;
      if (this.awaitingBaseline) {
        this.awaitingBaseline = false;
        this.clearBaselineTimer();
        const resolveBaseline = this.baselineResolve;
        this.settleBaseline(undefined);
        resolveBaseline?.();
      }
      return;
    }
    this.diffFramesDelivered += 1;
  }

  /**
   * Re-observing into a backlog re-trips the same bound, so the overflow re-baseline waits for the
   * transport to empty first; the wait spends no re-observe budget.
   */
  private rebaselineOnceDrained(): void {
    if (this.options.queue.backlogDrained) {
      void this.reobserve("overflow").catch(() => undefined);
      return;
    }
    // A resize or refresh whose own baseline overflowed is still waiting on it. Its deadline cannot
    // outlast a drain, so it stops here; the re-observe after the drain supersedes that waiter.
    this.clearBaselineTimer();
    const waitStartedAtMs = performance.now();
    const droppedBefore = this.framesDroppedWhileDraining;
    const poll = (): void => {
      if (!this.options.queue.backlogDrained) {
        this.drainPoll = this.drainTimer.setTimeout(poll, SESSION_DRAIN_POLL_MILLISECONDS);
        return;
      }
      this.drainPoll = undefined;
      this.onDiagnostic(
        `session ${this.options.target} backlog drained after ${Math.round(performance.now() - waitStartedAtMs)} ms `
          + `with ${this.framesDroppedWhileDraining - droppedBefore} frames dropped; re-baselining`,
      );
      void this.reobserve("overflow").catch(() => undefined);
    };
    this.drainPoll = this.drainTimer.setTimeout(poll, SESSION_DRAIN_POLL_MILLISECONDS);
  }

  private cancelDrainWait(): void {
    if (this.drainPoll !== undefined) {
      this.drainTimer.clearTimeout(this.drainPoll);
      this.drainPoll = undefined;
    }
  }

  private acceptClose(epochAtOpen: number, closeReason: string): void {
    if (this.closed || epochAtOpen !== this.observationEpoch) {
      return;
    }
    const closed = `observation of ${this.options.target} closed: ${closeReason}`;
    const { refusal } = this.options;
    if (refusal === undefined) {
      this.failLoudly(closed);
      return;
    }
    // A shell that exits closes its observation, and only the check can say the pane is gone.
    // A check that cannot be made says nothing, so the close keeps its own reason.
    void refusal().catch((error: unknown) => {
      this.onDiagnostic(`terminal check after a close failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }).then((refused) => {
      if (epochAtOpen === this.observationEpoch) this.failLoudly(refused ?? closed);
    });
  }

  private failLoudly(reason: string): void {
    if (this.failed || this.closed) {
      return;
    }
    this.failed = true;
    this.clearBaselineTimer();
    this.cancelDrainWait();
    this.settleBaseline(new SessionObserverFailedError(reason));
    // No leg transition is running here, so this observer accounts for its own handle: a refused
    // close used to escape and leave the owner never told its session had failed at all.
    this.releaseObservation(this.observation, "of a session that failed");
    this.observation = undefined;
    this.isolate("failure callback", () => {
      this.options.onFailure(reason);
    });
  }

  private settleBaseline(error: Error | undefined): void {
    const reject = this.baselineReject;
    this.baselineResolve = undefined;
    this.baselineReject = undefined;
    if (error !== undefined) {
      reject?.(error);
    }
  }

  private clearBaselineTimer(): void {
    if (this.baselineTimer !== undefined) {
      clearTimeout(this.baselineTimer);
      this.baselineTimer = undefined;
    }
  }
}

function defaultObservationFactory(
  options: ObservationOptions,
  onFrame: (frame: DaemonTerminalFrame) => void,
  onClosed: (reason: string) => void,
): ObservationHandle {
  return new DaemonObservation(options, onFrame, onClosed);
}
