import type {
  DaemonTerminalFrame,
  ObservationFactory,
  ObservationHandle,
} from "@cairn/connector";
import type { DaemonFeedSource, FeedSourceLifecycle } from "@cairn/contract/fleet";
import WebSocket from "ws";
import {
  ConnectorUplinkServer,
  type ConnectorUplinkServerOptions,
} from "../src/connector-uplink/server.ts";
import { TEST_HANG_CEILING_MILLISECONDS, withTestDeadline } from "./helpers.mts";

const LOOPBACK_WEBSOCKET_BASE = "ws://127.0.0.1";
const realSetTimeout = globalThis.setTimeout;
const realPerformanceNow = globalThis.performance.now.bind(globalThis.performance);

/**
 * Generous for a machine under load and still finite: the hosted runner measures about 18 times
 * slower than this one, and a dial that has not resolved by then is a failure worth seeing.
 */
const UPLINK_DIAL_TIMEOUT_MS = 10_000;

/** Built from the port the uplink actually bound, so no machine address is written in a test. */
export function uplinkUrlFor(port: number): string {
  const uplinkUrl = new URL("/connector", LOOPBACK_WEBSOCKET_BASE);
  uplinkUrl.port = String(port);
  return uplinkUrl.toString();
}

export type FakeObservation = {
  /** Identity, so a test can say which leg owned this handle rather than counting handles. */
  readonly id: number;
  readonly target: string;
  readonly geometry: Readonly<{ width: number; height: number }>;
  closed: boolean;
  emit(frame: { sequence: number; full: boolean; bytes?: Buffer }): void;
  drop(reason: string): void;
};

export type FakeObservationWorld = {
  readonly factory: ObservationFactory;
  readonly observations: FakeObservation[];
  readonly latest: () => FakeObservation;
  /** Makes this pane's daemon observation refuse every close, which is a socket that will not go. */
  refuseCloseFor: (target: string) => void;
  /** How many closes were refused, which is what the leak ledger has to agree with. */
  refusedCloseCount: () => number;
};

/** A daemon observation the test drives by hand, so the uplink can be exercised with no daemon. */
export function fakeObservations(): FakeObservationWorld {
  const observations: FakeObservation[] = [];
  const refusingTargets = new Set<string>();
  let refusedCloses = 0;
  let nextObservationId = 0;
  const factory: ObservationFactory = (options, onFrame, onClosed): ObservationHandle => {
    nextObservationId += 1;
    const observation: FakeObservation = {
      id: nextObservationId,
      target: options.target,
      geometry: options.geometry,
      closed: false,
      emit(frame) {
        const terminalFrame: DaemonTerminalFrame = {
          kind: "terminal-frame",
          sequence: frame.sequence,
          full: frame.full,
          geometry: options.geometry,
          bytes: frame.bytes ?? Buffer.from(`frame-${frame.sequence}`),
        };
        onFrame(terminalFrame);
      },
      drop(reason) {
        observation.closed = true;
        onClosed(reason);
      },
    };
    observations.push(observation);
    return {
      whenObserving: () => Promise.resolve(),
      close: () => {
        if (observation.closed) {
          return;
        }
        if (refusingTargets.has(options.target)) {
          // Refused before it is marked closed, so the handle really is still outstanding.
          refusedCloses += 1;
          throw new Error(`the observation of ${options.target} refuses to close`);
        }
        observation.closed = true;
        onClosed("closed by the connector");
      },
    };
  };
  return {
    factory,
    observations,
    latest: () => {
      const observation = observations.at(-1);
      if (observation === undefined) {
        throw new Error("no observation has been opened");
      }
      return observation;
    },
    refuseCloseFor: (target) => {
      refusingTargets.add(target);
    },
    refusedCloseCount: () => refusedCloses,
  };
}

/** A feed source that opens immediately and forwards whatever the test emits. */
export function scriptedFeedSource(nodeId: string) {
  let listener: ((event: never) => void) | undefined;
  let refusingUnsubscribe = false;
  let refusedUnsubscribes = 0;
  const source: DaemonFeedSource = {
    nodeId,
    subscribe(feedListener, lifecycle: FeedSourceLifecycle) {
      listener = feedListener;
      lifecycle.open(1);
      return () => {
        if (refusingUnsubscribe) {
          // Refused before the listener is dropped, so the subscription really is still live.
          refusedUnsubscribes += 1;
          throw new Error(`the daemon feed of ${nodeId} refuses to unsubscribe`);
        }
        listener = undefined;
      };
    },
  };
  return {
    source,
    emit(event: unknown) {
      listener?.(event as never);
    },
    /** Makes every later unsubscribe throw, which is a teardown callback that will not let go. */
    refuseUnsubscribe(): void {
      refusingUnsubscribe = true;
    },
    /** How many unsubscribes actually ran and were refused, which is what coverage counts. */
    refusedUnsubscribeCount(): number {
      return refusedUnsubscribes;
    },
  };
}

export async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = realPerformanceNow() + TEST_HANG_CEILING_MILLISECONDS;
  while (realPerformanceNow() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${description}`);
}

/**
 * Every uplink dial goes through one bounded wait, and the registrar is the first argument so a
 * dial cannot be written without one. An unbounded open await holds the whole test file open when a
 * handshake stalls, which is how a loaded runner turns one slow dial into a cancelled job rather
 * than a failure.
 */
export async function openUplinkSocket(
  register: ResourceRegistrar,
  port: number,
  subprotocols: readonly string[],
  options: Readonly<{ path?: string; timeoutMs?: number }> = {},
): Promise<WebSocket> {
  const url = new URL(uplinkUrlFor(port));
  if (options.path !== undefined) {
    url.pathname = options.path;
  }
  const socket = new WebSocket(url.toString(), [...subprotocols]);
  register(() => {
    socket.close();
  });
  try {
    await withTestDeadline(
      new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      }),
      `uplink dial to ${url.pathname}`,
      options.timeoutMs ?? UPLINK_DIAL_TIMEOUT_MS,
    );
  } catch (error: unknown) {
    socket.close();
    throw error;
  }
  return socket;
}

/** Whether the uplink admitted this dial, under the same deadline an open await carries. */
export async function dialOutcome(
  port: number,
  subprotocols: readonly string[],
  options: Readonly<{ path?: string; timeoutMs?: number }> = {},
): Promise<"opened" | "refused"> {
  const url = new URL(uplinkUrlFor(port));
  if (options.path !== undefined) {
    url.pathname = options.path;
  }
  const socket = new WebSocket(url.toString(), [...subprotocols]);
  try {
    return await withTestDeadline(
      new Promise<"opened" | "refused">((resolve) => {
        socket.once("open", () => resolve("opened"));
        socket.once("error", () => resolve("refused"));
      }),
      `uplink dial outcome for ${url.pathname}`,
      options.timeoutMs ?? UPLINK_DIAL_TIMEOUT_MS,
    );
  } finally {
    socket.close();
  }
}

export type ResourceRegistrar = (release: () => void | Promise<void>) => void;

/**
 * The one way a test starts an uplink. Taking the registrar first means a server cannot be started
 * without something already responsible for closing it.
 */
export async function startUplink(
  register: ResourceRegistrar,
  options: ConnectorUplinkServerOptions,
): Promise<ConnectorUplinkServer> {
  const server = await ConnectorUplinkServer.start(options);
  register(async () => {
    await server.close();
  });
  return server;
}

export type Rigged<TValue> = Readonly<{ value: TValue; release: () => Promise<void> }>;

/**
 * A fixture and the body that uses it, with the release in the one finally both share. Every uplink
 * test is written this way, so no acquisition can sit above a try.
 */
export async function withUplinkFixture<TValue>(
  build: (register: ResourceRegistrar) => Promise<TValue>,
  run: (value: TValue) => Promise<void>,
): Promise<void> {
  const rigged = await riggedResources(build);
  try {
    await run(rigged.value);
  } finally {
    await rigged.release();
  }
}

/**
 * Builds a fixture whose every resource is registered for release the moment it is acquired, so a
 * setup that fails partway still closes the server and the sockets it already opened. A leaked
 * listener does not fail a test: it holds the test file open until the job's own cap kills it.
 */
export async function riggedResources<TValue>(
  build: (register: ResourceRegistrar) => Promise<TValue>,
): Promise<Rigged<TValue>> {
  const releases: Array<() => void | Promise<void>> = [];
  const releaseAll = async (): Promise<unknown[]> => {
    const failures: unknown[] = [];
    for (const release of [...releases].reverse()) {
      try {
        await release();
      } catch (failure: unknown) {
        failures.push(failure);
      }
    }
    releases.length = 0;
    return failures;
  };
  let value: TValue;
  try {
    value = await build((release) => releases.push(release));
  } catch (setupFailure: unknown) {
    const failures = await releaseAll();
    throw failures.length === 0
      ? setupFailure
      : new Error(`fixture setup failed and so did its release`, {
          cause: [setupFailure, ...failures],
        });
  }
  return {
    value,
    release: async () => {
      const failures = await releaseAll();
      if (failures.length > 0) {
        throw new AggregateError(failures, "a fixture resource failed to release");
      }
    },
  };
}

/** The raw HTTP answer to a refused upgrade, which is where the refusal header lives. */
export async function upgradeRefusal(
  port: number,
  subprotocols: readonly string[], path?: string,
): Promise<Readonly<{ statusCode: number; headers: Readonly<Record<string, string>> }>> {
  const url = new URL(uplinkUrlFor(port));
  if (path !== undefined) url.pathname = path;
  const socket = new WebSocket(url, [...subprotocols]);
  // Reading the refusal leaves the handshake for this side to abort, and ws reports that abort as
  // an error; unabsorbed it outlives the test as an uncaught exception.
  socket.on("error", () => undefined);
  try {
    return await withTestDeadline(
      new Promise<Readonly<{ statusCode: number; headers: Readonly<Record<string, string>> }>>(
        (resolve, reject) => {
          socket.once("unexpected-response", (_request, response) => {
            response.resume();
            const headers = Object.create(null) as Record<string, string>;
            for (const [name, value] of Object.entries(response.headers)) {
              if (typeof value === "string") {
                headers[name] = value;
              }
            }
            resolve({ statusCode: response.statusCode ?? 0, headers });
          });
          socket.once("open", () => reject(new Error("the uplink admitted a dial it should refuse")));
        },
      ),
      "the uplink refusal",
      10_000,
    );
  } finally {
    socket.terminate();
  }
}

export class JoinTestClock {
  public now = 0;
  public readonly tasks = new Map<() => void, number>();
  public readonly clock = {
    now: () => this.now,
    timer: (callback: () => void, milliseconds: number) => {
      this.tasks.set(callback, this.now + milliseconds);
      return () => { this.tasks.delete(callback); };
    },
  };
  public async advance(milliseconds: number): Promise<void> {
    const target = this.now + milliseconds;
    while (true) {
      const next = [...this.tasks].filter(([, due]) => due <= target).sort((left, right) => left[1] - right[1])[0];
      if (next === undefined) break;
      this.now = next[1];
      this.tasks.delete(next[0]);
      next[0]();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    this.now = target;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function joinExchange(port: number, secret: string, frame: unknown = {
  type: "connector.join", protocolVersion: 29, nodeId: "new-node", machineName: "New machine", os: "linux",
}, extraProtocols: readonly string[] = []): Promise<{ code: number; reason: string; messages: unknown[] }> {
  const { machineSubprotocols, decodeSocketText } = await import("@cairn/contract/fleet");
  return await withTestDeadline(new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/join`, [...machineSubprotocols(secret), ...extraProtocols]);
    const messages: unknown[] = [];
    socket.on("error", reject);
    socket.on("open", () => socket.send(JSON.stringify(frame)));
    socket.on("message", (data) => messages.push(JSON.parse(decodeSocketText(data)) as unknown));
    socket.on("close", (code, reason) => resolve({ code, reason: reason.toString(), messages }));
  }), "join exchange");
}
