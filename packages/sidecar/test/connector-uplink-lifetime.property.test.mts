import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { FleetConnector } from "@cairn/connector";
import {
  CONNECTOR_PROTOCOL_VERSION,
  serializeFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import type { PaneFrame, PaneSourceFailure } from "../src/attach/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { fakeObservations, scriptedFeedSource } from "./connector-uplink-harness.mts";
import {
  memoryUplink,
  type LinkHazard,
} from "./connector-uplink-memory-transport.mts";
import { awaitUplinkOperation } from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const SESSION_COUNT = 2;
const RING_BYTES = 65_536;

/** Deterministic runs, so a red control and its green exercise the same schedules. */
const PROPERTY_SEED = 1_418;
/**
 * Enough runs that every hazard is reached rather than merely reachable: at 40 the generator drew
 * nine session opens in total and never once drew a socket whose close throws.
 */
const PROPERTY_RUNS = 200;
const MAX_COMMANDS_PER_RUN = 10;

/** Short enough that a schedule of eight commands stays quick, long enough to be a real wait. */
const CLOSE_GRACE_MS = 20;
const SERVER_CLOSE_DEADLINE_MS = 200;
/**
 * The bound every release must land inside. It is several times the two graces and the server's own
 * deadline together, because a green run leaves it the moment the condition holds and only a real
 * failure spends it; sized tight, it measures the runner's load rather than the connector.
 */
const RELEASE_BOUND_MS = 3_000;

/** A reason the sidecar really composes, long enough to overflow once the connector prefixes it. */
const LONG_CLOSE_REASON = `machine node-a may not fail observation ${"0".repeat(36)}, which machine node-b owns`;

type Command =
  | Readonly<{ kind: "connect-control" }>
  | Readonly<{ kind: "drop-control"; longReason: boolean }>
  | Readonly<{
      kind: "open-observation";
      session: number;
      hazard: LinkHazard;
      observationRefusesClose: boolean;
    }>
  | Readonly<{ kind: "drop-session" }>
  | Readonly<{ kind: "supersede"; session: number; resizeBeforeBaseline: boolean }>
  | Readonly<{ kind: "stop"; withCommandInFlight: boolean }>
  | Readonly<{ kind: "close" }>;

const hazardArbitrary = fc.constantFrom<LinkHazard>(
  "none",
  "none",
  "close-throws",
  "ignores-close",
  "delayed-open",
  "close-before-open",
);

/**
 * What the caller's own callbacks do, drawn once per run the way a link hazard is drawn per dial.
 * These are the two boundaries a FleetConnector's caller supplies: the diagnostic sink it reports
 * through, and the unsubscribe its feed source hands back.
 */
type CallbackHazard = Readonly<{
  /** The diagnostic call this sink starts refusing at, or undefined for a sink that never throws. */
  poisonDiagnosticFrom: number | undefined;
  feedUnsubscribeThrows: boolean;
}>;

const NO_CALLBACK_HAZARD: CallbackHazard = {
  poisonDiagnosticFrom: undefined,
  feedUnsubscribeThrows: false,
};

const callbackHazardArbitrary = fc
  .tuple(
    // A sink that refuses from its first call would drown every schedule in one shape, so where the
    // refusal starts is drawn too, and most runs draw a sink that works.
    fc.oneof(
      { arbitrary: fc.constant<number | undefined>(undefined), weight: 2 },
      { arbitrary: fc.integer({ min: 1, max: 12 }), weight: 3 },
    ),
    fc.oneof(
      { arbitrary: fc.constant(false), weight: 2 },
      { arbitrary: fc.constant(true), weight: 1 },
    ),
  )
  .map<CallbackHazard>(([poisonDiagnosticFrom, feedUnsubscribeThrows]) => ({
    poisonDiagnosticFrom,
    feedUnsubscribeThrows,
  }));

/**
 * Opening a session is weighted up and the two shutdowns down, because every other command needs a
 * leg to act on and a schedule that shuts down early exercises nothing after it.
 */
const commandArbitrary = fc.oneof(
  { arbitrary: fc.constant<Command>({ kind: "connect-control" }), weight: 2 },
  {
    arbitrary: fc.boolean().map<Command>((longReason) => ({ kind: "drop-control", longReason })),
    weight: 3,
  },
  {
    arbitrary: fc
      .tuple(
        fc.integer({ min: 0, max: SESSION_COUNT - 1 }),
        hazardArbitrary,
        // A daemon observation that will not release is rarer than a socket that will not, and a
        // schedule made mostly of them would exercise little else.
        fc.oneof(
          { arbitrary: fc.constant(false), weight: 3 },
          { arbitrary: fc.constant(true), weight: 1 },
        ),
      )
      .map<Command>(([session, hazard, observationRefusesClose]) => ({
        kind: "open-observation",
        session,
        hazard,
        observationRefusesClose,
      })),
    weight: 6,
  },
  { arbitrary: fc.constant<Command>({ kind: "drop-session" }), weight: 3 },
  {
    arbitrary: fc
      .tuple(fc.integer({ min: 0, max: SESSION_COUNT - 1 }), fc.boolean())
      .map<Command>(([session, resizeBeforeBaseline]) => ({
        kind: "supersede",
        session,
        resizeBeforeBaseline,
      })),
    weight: 3,
  },
  {
    arbitrary: fc
      .boolean()
      .map<Command>((withCommandInFlight) => ({ kind: "stop", withCommandInFlight })),
    weight: 1,
  },
  { arbitrary: fc.constant<Command>({ kind: "close" }), weight: 1 },
);

type SessionRecord = {
  readonly sessionId: string;
  readonly paneId: string;
  readonly delivered: PaneFrame[];
  readonly failures: PaneSourceFailure[];
  subscribed: boolean;
  observationId: string | undefined;
  /** The highest epoch seen under `epochObservationId`; only a leg on that same id must continue it. */
  epoch: number;
  epochObservationId: string | undefined;
};

/**
 * One leg as the schedule says it exists: which observation it carries, which socket the transport
 * gave it, which observation handles its observer has held, and what its release must look like.
 */
type ModelLeg = {
  readonly observationId: string;
  readonly paneId: string;
  readonly linkId: number;
  /** True when this leg's socket cannot be closed politely, so a terminate is the correct release. */
  readonly forcingExpected: boolean;
  /** Every handle this leg's observer has held, by identity, not by count. */
  readonly observationIds: number[];
};

/** What the schedule so far says must be true, kept independently of the two implementations. */
type Model = {
  controlUp: boolean;
  stopped: boolean;
  serverClosed: boolean;
  /** Dials made by the time the connector stopped: a stopped connector may add none. */
  linksAtStop: number;
  /** Set by a schedule that made a leg that is not the binding report a failure. */
  supersededFailureInjected: boolean;
  /** Panes whose daemon observation refuses every close, so their legs leak one on every release. */
  readonly refusingObservations: Set<string>;
  /** Every leg the schedule has opened, live or retired, keyed by the observation it carries. */
  readonly legs: Map<string, ModelLeg>;
  /** Legs the schedule has opened and whose observation is no longer carried by any of them. */
  readonly retiredLegs: ModelLeg[];
};

function freshModel(): Model {
  return {
    controlUp: true,
    stopped: false,
    serverClosed: false,
    linksAtStop: 0,
    supersededFailureInjected: false,
    refusingObservations: new Set<string>(),
    legs: new Map<string, ModelLeg>(),
    retiredLegs: [],
  };
}

/**
 * What the run actually drew. A weighted generator makes a shape likely, it does not make it
 * happen, so the shapes this law needs are counted and the run fails if any was never reached.
 */
const coverage = new Map<string, number>();

function noteShape(shape: string): void {
  coverage.set(shape, (coverage.get(shape) ?? 0) + 1);
}

/** Every shape that has to be exercised, with the number of draws below which the run is not a run. */
const REQUIRED_COVERAGE: ReadonlyMap<string, number> = new Map([
  ["command:connect-control", 5],
  ["command:drop-control", 5],
  ["command:drop-control-long-reason", 5],
  ["command:open-observation", 5],
  ["command:drop-session", 5],
  ["command:supersede", 5],
  ["command:supersede-resize-before-baseline", 5],
  ["command:stop", 5],
  ["command:stop-with-command-in-flight", 3],
  ["command:close", 5],
  ["hazard:none", 5],
  ["hazard:close-throws", 3],
  ["hazard:ignores-close", 3],
  ["hazard:delayed-open", 3],
  ["hazard:close-before-open", 3],
  ["observation:refuses-close", 3],
  ["observation:closes", 5],
  ["callback:diagnostic-refuses-drawn", 5],
  ["callback:diagnostic-refused", 3],
  ["callback:feed-unsubscribe-refuses-drawn", 5],
  ["callback:feed-unsubscribe-refused", 3],
  ["callback:both-hold", 5],
]);

/**
 * A drawn callback hazard is only a hazard once the connector actually called the callback, so the
 * drawn shape and the executed one are counted apart and the law requires both.
 */
function noteCallbackHazards(hazard: CallbackHazard, world: World | undefined): void {
  if (hazard.poisonDiagnosticFrom === undefined && !hazard.feedUnsubscribeThrows) {
    noteShape("callback:both-hold");
    return;
  }
  if (hazard.poisonDiagnosticFrom !== undefined) {
    noteShape("callback:diagnostic-refuses-drawn");
    if ((world?.callbacks.diagnosticRefusals ?? 0) > 0) {
      noteShape("callback:diagnostic-refused");
    }
  }
  if (hazard.feedUnsubscribeThrows) {
    noteShape("callback:feed-unsubscribe-refuses-drawn");
    if ((world?.feed.refusedUnsubscribeCount() ?? 0) > 0) {
      noteShape("callback:feed-unsubscribe-refused");
    }
  }
}

let probeCounter = 0;

/**
 * Whether the machine has a control connection now. The probe target is fresh every time, because
 * an already-open target is handed back from the target map without consulting the connection.
 */
function controlConnected(server: ConnectorUplinkServer): boolean {
  probeCounter += 1;
  return (
    server.open(
      { nodeId: CREDENTIAL.nodeId, sessionId: "probe", paneId: `probe-${probeCounter}` },
      RING_BYTES,
    ).kind === "opened"
  );
}

async function settle(rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** A bounded wait, so an assertion about a backstop can spend the grace the backstop needs. */
async function waitUntil(condition: () => boolean, timeoutMs = RELEASE_BOUND_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return condition();
}

function buildWorld() {
  const memory = memoryUplink((secret) =>
    secret === CREDENTIAL.secret ? CREDENTIAL.nodeId : undefined,
  );
  const observations = fakeObservations();
  const feed = scriptedFeedSource(CREDENTIAL.nodeId);
  const sessions: SessionRecord[] = Array.from({ length: SESSION_COUNT }, (_unused, index) => ({
    sessionId: `session-${index}`,
    paneId: `pane-${index}`,
    delivered: [],
    failures: [],
    subscribed: false,
    observationId: undefined,
    epoch: 0,
    epochObservationId: undefined,
  }));
  return { memory, observations, feed, sessions };
}

/** What the caller's callbacks were actually asked to do, which is what proves a hazard executed. */
type CallbackLedger = { diagnosticCalls: number; diagnosticRefusals: number };

async function startWorld(hazard: CallbackHazard = NO_CALLBACK_HAZARD) {
  const world = buildWorld();
  const callbacks: CallbackLedger = { diagnosticCalls: 0, diagnosticRefusals: 0 };
  if (hazard.feedUnsubscribeThrows) {
    world.feed.refuseUnsubscribe();
  }
  const server = await awaitUplinkOperation(
    ConnectorUplinkServer.start({
      bindHost: "127.0.0.1",
      port: 0,
      verifier: new StaticMachineRegistry([CREDENTIAL]),
      helloTimeoutMs: 5_000,
      closeDeadlineMs: SERVER_CLOSE_DEADLINE_MS,
      transportFactory: world.memory.transportFactory,
    }),
    "lifetime uplink server start",
  );
  let connector: FleetConnector | undefined;
  try {
    connector = new FleetConnector({
      uplinkUrl: "memory://connector",
      credential: CREDENTIAL,
      daemon: {
        clientSocketPath: "/unused",
        protocolVersion: 20,
        forkCommit: "8504e5cf",
        helloTimeoutMs: 1_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometry: { width: 120, height: 40 },
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 32,
        reobserveWindowMs: 60_000,
        baselineTimeoutMs: 5_000,
      },
      feedSource: world.feed.source,
      reconnectInitialDelayMs: 1,
      reconnectMaxDelayMs: 1,
      closeGraceMs: CLOSE_GRACE_MS,
      socketFactory: world.memory.connectorSocketFactory,
      observationFactory: world.observations.factory,
      onDiagnostic: (): void => {
        callbacks.diagnosticCalls += 1;
        if (
          hazard.poisonDiagnosticFrom !== undefined
          && callbacks.diagnosticCalls >= hazard.poisonDiagnosticFrom
        ) {
          callbacks.diagnosticRefusals += 1;
          throw new Error(
            `the caller's diagnostic sink refuses call ${callbacks.diagnosticCalls}`,
          );
        }
      },
    });
    connector.start();
    await waitUntil(() => controlConnected(server));
  } catch (setupFailure: unknown) {
    // The server is listening and the connector may already be dialling, so a setup that fails
    // here lets go of both in the order the teardown uses rather than leaving the file held open.
    const releaseFailures = await releaseWorldParts(server, connector);
    throw releaseFailures.length === 0
      ? setupFailure
      : new AggregateError(
          [setupFailure, ...releaseFailures],
          "the property's world failed to start and then failed to release what it had acquired",
        );
  }
  assert.ok(connector !== undefined, "the world holds a connector unless its setup threw");
  return { ...world, server, connector, callbacks };
}

/** Server first, then connector, which is the order every teardown in this file uses. */
async function releaseWorldParts(
  server: ConnectorUplinkServer,
  connector: FleetConnector | undefined,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  try {
    await awaitUplinkOperation(server.close(), "lifetime uplink server cleanup");
  } catch (failure: unknown) {
    failures.push(failure);
  }
  try {
    await connector?.stop();
  } catch (failure: unknown) {
    failures.push(failure);
  }
  return failures;
}

type World = Awaited<ReturnType<typeof startWorld>>;

function linkOf(world: World, linkId: number) {
  return world.memory.links().find((link) => link.id === linkId);
}

function observationOf(world: World, observationId: number) {
  return world.observations.observations.find((observation) => observation.id === observationId);
}

function attributedLink(model: Model, linkId: number): boolean {
  return [...model.legs.values(), ...model.retiredLegs].some((leg) => leg.linkId === linkId);
}

function attributedObservation(model: Model, observationId: number): boolean {
  return [...model.legs.values(), ...model.retiredLegs].some((leg) =>
    leg.observationIds.includes(observationId),
  );
}

/**
 * The first retired leg still holding something it owned, named, or undefined when every one has
 * let go. A leg's socket must be closed or terminated, and each of its observations closed unless
 * its close was refused, in which case the ledger already accounts for it.
 */
function everyRetiredLegHasReleased(world: World, model: Model): string | undefined {
  for (const leg of model.retiredLegs) {
    const link = linkOf(world, leg.linkId);
    if (link !== undefined && !link.closed) {
      return `leg ${leg.observationId} left its socket ${link.id} live`;
    }
    // An observation whose pane refuses every close is outstanding by construction, and the leak
    // ledger accounts for it; anything else this leg held has to be closed.
    if (!model.refusingObservations.has(leg.paneId)) {
      const stillOpen = leg.observationIds.filter((id) => !observationOf(world, id)?.closed);
      if (stillOpen.length > 0) {
        return `leg ${leg.observationId} left observations ${JSON.stringify(stillOpen)} live`;
      }
    }
  }
  return undefined;
}

/** Attaches to one target and drives the daemon's answer, which is what an attach does for real. */
async function openObservation(
  world: World,
  model: Model,
  record: SessionRecord,
  hazard: LinkHazard = "none",
  emitBaseline = true,
): Promise<void> {
  const opened = world.server.open(
    { nodeId: CREDENTIAL.nodeId, sessionId: record.sessionId, paneId: record.paneId },
    RING_BYTES,
  );
  if (opened.kind !== "opened") {
    return;
  }
  if (!record.subscribed) {
    record.subscribed = true;
    opened.source.subscribe(
      (frame) => record.delivered.push(frame),
      (failure) => record.failures.push(failure),
    );
  }
  const observationsBefore = world.observations.observations.length;
  const deliveredBefore = record.delivered.length;
  world.memory.setNextConnectorHazard(hazard);
  void opened.source.readSnapshot().catch(() => undefined);
  await waitUntil(() => world.observations.observations.length > observationsBefore, 100);
  record.observationId = world.memory.observationIdFor(record.paneId);
  attributeResources(world, model);
  if (emitBaseline && world.observations.observations.length > observationsBefore) {
    world.observations.latest().emit({ sequence: 1, full: true });
  }
  await settle();
  const latestFrame = record.delivered.at(-1);
  if (record.delivered.length > deliveredBefore && latestFrame !== undefined) {
    if (record.epochObservationId === record.observationId) {
      assert.ok(
        latestFrame.observationEpoch > record.epoch,
        `the epoch this observation reached outlives its leg: ${latestFrame.observationEpoch} follows ${record.epoch}`,
      );
    } else {
      assert.ok(latestFrame.full, "a fresh observation id opens on a full baseline");
    }
    record.epoch = latestFrame.observationEpoch;
    record.epochObservationId = record.observationId;
  }
}

/**
 * Files every socket and observation the fakes have produced against the leg that owns it, by the
 * identity each carries rather than by the order they appeared. A socket names its observation on
 * its bind frame; an observation names its pane, and a pane's handles belong to whichever leg is
 * carrying it, or to the last one that did.
 */
function attributeResources(world: World, model: Model): void {
  for (const link of world.memory.links()) {
    if (link.origin !== "connector" || link.role !== "session") {
      continue;
    }
    const observationId = link.observationId;
    if (observationId === undefined || attributedLink(model, link.id)) {
      continue;
    }
    const paneId = world.sessions.find(
      (session) => session.observationId === observationId,
    )?.paneId;
    if (paneId === undefined) {
      continue;
    }
    model.legs.set(observationId, {
      observationId,
      paneId,
      linkId: link.id,
      forcingExpected: link.hazard === "close-throws" || link.hazard === "ignores-close",
      observationIds: [],
    });
  }
  for (const observation of world.observations.observations) {
    if (attributedObservation(model, observation.id)) {
      continue;
    }
    const owner = [...model.legs.values()]
      .concat([...model.retiredLegs].reverse())
      .find((leg) => leg.paneId === observation.target);
    owner?.observationIds.push(observation.id);
  }
}

/**
 * Moves every leg the implementation no longer carries into the retired list, so the invariant can
 * hold each one's resources to the release its ownership predicted.
 */
function retireDepartedLegs(world: World, model: Model): void {
  const open = new Set(world.connector.openSessionIds);
  for (const [observationId, leg] of [...model.legs]) {
    if (!open.has(observationId)) {
      model.legs.delete(observationId);
      model.retiredLegs.push(leg);
    }
  }
}

/**
 * The reconnect schedule a stale binding breaks: a second leg takes the observation over, and the
 * leg it replaced then reports a failure and sends a frame.
 */
async function supersedeBinding(world: World, record: SessionRecord): Promise<boolean> {
  const observationId = record.observationId;
  if (observationId === undefined) {
    return false;
  }
  const supersededLeg = world.memory.dialRawLeg(CREDENTIAL.secret);
  const replacementLeg = world.memory.dialRawLeg(CREDENTIAL.secret);
  if (supersededLeg === undefined || replacementLeg === undefined) {
    return false;
  }
  const hello = serializeFrame({
    type: "connector.hello",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
  });
  const bind = serializeFrame({ type: "connector.session.bind", observationId });
  await settle(1);
  supersededLeg.send(hello);
  supersededLeg.send(bind);
  replacementLeg.send(hello);
  replacementLeg.send(bind);
  await settle(1);
  supersededLeg.send(
    serializeFrame({
      type: "connector.observation.failed",
      observationId,
      reason: "a leg that no longer carries this observation says it failed",
    }),
  );
  await settle();
  return true;
}

function noteCommandShapes(command: Command): void {
  noteShape(`command:${command.kind}`);
  if (command.kind === "drop-control" && command.longReason) {
    noteShape("command:drop-control-long-reason");
  }
  if (command.kind === "supersede" && command.resizeBeforeBaseline) {
    noteShape("command:supersede-resize-before-baseline");
  }
  if (command.kind === "stop" && command.withCommandInFlight) {
    noteShape("command:stop-with-command-in-flight");
  }
  if (command.kind === "open-observation") {
    noteShape(`hazard:${command.hazard}`);
    noteShape(command.observationRefusesClose ? "observation:refuses-close" : "observation:closes");
  }
}

async function runConnectControl(world: World, model: Model): Promise<void> {
  if (!model.stopped && !model.serverClosed) {
    model.controlUp = await waitUntil(() => controlConnected(world.server), 200);
  }
}

async function runDropControl(
  world: World,
  model: Model,
  longReason: boolean,
): Promise<void> {
  const openBefore = world.connector.openSessionCount;
  if (world.memory.dropControlLink(longReason ? LONG_CLOSE_REASON : undefined)) {
    model.controlUp = false;
  }
  await settle();
  if (openBefore === 0) {
    return;
  }
  assert.equal(
    world.connector.openSessionCount,
    0,
    "a control loss ends every session leg of that machine",
  );
  for (const session of world.sessions) {
    if (session.subscribed && session.observationId !== undefined) {
      assert.ok(
        session.failures.length > 0,
        "every bridge of the machine is unbound and its subscriber told",
      );
    }
  }
}

async function runOpenObservation(
  world: World,
  model: Model,
  record: SessionRecord | undefined,
  command: Extract<Command, { kind: "open-observation" }>,
): Promise<void> {
  if (record === undefined || model.stopped || model.serverClosed || !model.controlUp) {
    return;
  }
  if (command.observationRefusesClose) {
    model.refusingObservations.add(record.paneId);
    world.observations.refuseCloseFor(record.paneId);
  }
  await openObservation(world, model, record, command.hazard);
}

async function resizeObservationBeforeBaseline(
  world: World,
  record: SessionRecord,
): Promise<void> {
  world.server.resizeObservation(
    { nodeId: CREDENTIAL.nodeId, sessionId: record.sessionId, paneId: record.paneId },
    { width: 100, height: 30 },
  );
  await settle();
  if (world.observations.observations.length > 0) {
    world.observations.latest().emit({ sequence: 1, full: true });
  }
  await settle();
}

async function runSupersede(
  world: World,
  model: Model,
  record: SessionRecord | undefined,
  command: Extract<Command, { kind: "supersede" }>,
): Promise<void> {
  if (record === undefined || model.stopped || model.serverClosed || !model.controlUp) {
    return;
  }
  if (record.observationId === undefined || command.resizeBeforeBaseline) {
    // The resize must land while the first baseline is still pending (the schedule
    // the supersession guard protects), so this open withholds that baseline.
    await openObservation(world, model, record, "none", !command.resizeBeforeBaseline);
  }
  if (command.resizeBeforeBaseline && record.observationId !== undefined) {
    await resizeObservationBeforeBaseline(world, record);
  }
  if (await supersedeBinding(world, record)) {
    model.supersededFailureInjected = true;
  }
}

async function runStop(
  world: World,
  model: Model,
  withCommandInFlight: boolean,
): Promise<void> {
  if (withCommandInFlight && model.controlUp && !model.serverClosed) {
    // A command the uplink already sent delivers after the connector stops.
    world.memory.holdConnectorInbox();
    const target = world.sessions[0];
    if (target !== undefined) {
      const opened = world.server.open(
        { nodeId: CREDENTIAL.nodeId, sessionId: target.sessionId, paneId: target.paneId },
        RING_BYTES,
      );
      if (opened.kind === "opened") {
        void opened.source.readSnapshot().catch(() => undefined);
      }
    }
    await settle(1);
    await world.connector.stop();
    model.linksAtStop = world.memory.linkCount();
    world.memory.releaseConnectorInbox();
  } else {
    await world.connector.stop();
    model.linksAtStop = world.memory.linkCount();
  }
  model.stopped = true;
  model.controlUp = false;
  await settle();
}

async function runClose(world: World, model: Model): Promise<void> {
  await awaitUplinkOperation(world.server.close(), "scheduled uplink server shutdown");
  model.serverClosed = true;
  model.controlUp = false;
  await settle();
}

async function runCommand(world: World, model: Model, command: Command): Promise<void> {
  noteCommandShapes(command);
  const record = "session" in command ? world.sessions[command.session] : undefined;
  switch (command.kind) {
    case "connect-control":
      await runConnectControl(world, model);
      return;
    case "drop-control":
      await runDropControl(world, model, command.longReason);
      return;
    case "open-observation":
      await runOpenObservation(world, model, record, command);
      return;
    case "drop-session":
      world.memory.dropNewestSessionLink();
      await settle();
      return;
    case "supersede":
      await runSupersede(world, model, record, command);
      return;
    case "stop":
      await runStop(world, model, command.withCommandInFlight);
      return;
    case "close":
      await runClose(world, model);
      return;
  }
}

/**
 * The law the leg-lifetime family kept breaking, stated as resource ownership: whatever the
 * schedule, every leg the connector no longer holds has given up both resources it owned, no leg it
 * does hold is terminal, nothing it asked to release is outstanding, a stopped connector opens no
 * further socket, and a closed uplink leaves nothing live.
 */
/**
 * The teardown holds itself to the rule it is testing: the server close comes first, so a leg whose
 * socket will not close is still in the server's set when its shutdown walks them, and it cannot
 * skip the connector stop, because a connector left running holds this file open forever.
 */
async function tearDownWorld(world: World | undefined, model: Model): Promise<void> {
  if (world === undefined) {
    return;
  }
  try {
    if (!model.serverClosed) {
      await awaitUplinkOperation(world.server.close(), "world teardown uplink shutdown");
    }
  } finally {
    await world.connector.stop();
  }
}

async function checkInvariants(world: World, model: Model): Promise<void> {
  attributeResources(world, model);
  retireDepartedLegs(world, model);
  await waitUntil(() => everyRetiredLegHasReleased(world, model) === undefined);
  assert.equal(
    everyRetiredLegHasReleased(world, model),
    undefined,
    `every retired leg gave up the resources it owned within ${RELEASE_BOUND_MS} ms`,
  );
  for (const leg of model.legs.values()) {
    const link = linkOf(world, leg.linkId);
    assert.equal(link?.closed, false, `a live leg still holds its socket: ${leg.observationId}`);
    // A leg still dialling owns no observation yet, so the law is about what it has let go rather
    // than about how many it holds: every handle but its current one is closed, unless refused.
    if (!model.refusingObservations.has(leg.paneId) && leg.observationIds.length > 1) {
      const stale = leg.observationIds.slice(0, -1).filter((id) => !observationOf(world, id)?.closed);
      assert.deepEqual(
        stale,
        [],
        `a leg releases each observation it replaces: ${leg.observationId} still holds ${JSON.stringify(stale)}`,
      );
    }
  }
  assert.deepEqual(
    [...world.connector.openSessionIds].sort(),
    [...model.legs.keys()].sort(),
    "the legs the connector holds are exactly the legs the schedule opened and has not ended",
  );
  assert.deepEqual(
    world.connector.openSessionStates.filter((state) => state === "failed" || state === "closed"),
    [],
    "a terminal leg is gone, so none can be found in the map",
  );
  // Nothing the transport or the factory produced for this connector may be unattributed: an
  // orphan is a resource no leg is answerable for, which is the failure the counts could hide.
  for (const link of world.memory.links()) {
    if (link.origin !== "connector" || link.role !== "session") {
      continue;
    }
    assert.ok(
      attributedLink(model, link.id),
      `every session socket belongs to a leg: link ${link.id} does not`,
    );
  }
  for (const observation of world.observations.observations) {
    assert.ok(
      attributedObservation(model, observation.id),
      `every observation belongs to a leg: observation ${observation.id} of ${observation.target} does not`,
    );
  }
  // A refused observation close is the one release this connector cannot complete, so the ledger
  // has to hold exactly one entry for each one, and nothing else.
  assert.equal(
    world.connector.leakedResources.length,
    world.observations.refusedCloseCount(),
    `every release the connector could not complete is counted once: `
      + `${world.connector.leakedResources.length} entries against `
      + `${world.observations.refusedCloseCount()} refusals`,
  );
  for (const leak of world.connector.leakedResources) {
    assert.match(
      leak.label,
      /observation$/u,
      `a socket is always released or terminated, so no socket may be leaked: ${leak.label}`,
    );
  }
  // Forcing is per leg, not per run: a socket is aborted only when its own close cannot succeed,
  // or when the uplink's shutdown deadline has taken the choice away from the connector.
  for (const leg of [...model.legs.values(), ...model.retiredLegs]) {
    const link = linkOf(world, leg.linkId);
    if (link?.terminated !== true || leg.forcingExpected || model.serverClosed) {
      continue;
    }
    assert.fail(
      `a socket that could have been closed politely was forced: `
        + `leg ${leg.observationId} on link ${link.id}`,
    );
  }
  if (model.stopped) {
    assert.equal(
      world.connector.openSessionCount,
      0,
      "a stopped connector holds no session leg, whatever arrived after the stop",
    );
    assert.equal(
      world.memory.linkCount(),
      model.linksAtStop,
      "a stopped connector dials nothing more, whatever arrived after the stop",
    );
  }
  if (model.serverClosed) {
    assert.ok(
      await waitUntil(() => world.memory.liveLegCount() === 0),
      "a closed uplink leaves no leg live, session legs a control flap stranded included",
    );
  }
  for (const record of world.sessions) {
    if (model.supersededFailureInjected) {
      assert.equal(
        record.failures.filter((failure) => failure.reason.includes("no longer carries")).length,
        0,
        "a failure from a leg that is not the binding must reach no subscriber",
      );
    }
  }
}

export async function runScheduleForRepro(commands: readonly Command[]): Promise<void> {
  // Acquired inside the try and torn down the way the property does it: server first, so a leg
  // whose socket will not close is still in the server's set when its shutdown walks them.
  let world: World | undefined;
  const model = freshModel();
  try {
    world = await startWorld();
    for (const command of commands) {
      await runCommand(world, model, command);
      await checkInvariants(world, model);
    }
  } finally {
    await tearDownWorld(world, model);
  }
}

void test("the uplink's leg lifetime holds under any schedule of drops, supersessions and shutdown", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(commandArbitrary, { minLength: 1, maxLength: MAX_COMMANDS_PER_RUN }),
      callbackHazardArbitrary,
      async (commands, callbackHazard) => {
        // Inside the try, and startWorld releases its own half-built world, so a setup that fails
        // after the server is listening still closes it.
        let world: World | undefined;
        const model = freshModel();
        try {
          world = await startWorld(callbackHazard);
          for (const command of commands) {
            await runCommand(world, model, command);
            await checkInvariants(world, model);
          }
        } finally {
          noteCallbackHazards(callbackHazard, world);
          await tearDownWorld(world, model);
        }
      },
    ),
    { numRuns: PROPERTY_RUNS, seed: PROPERTY_SEED },
  );
  const drawn = [...REQUIRED_COVERAGE.keys()]
    .map((shape) => `${shape}=${coverage.get(shape) ?? 0}`)
    .join(" ");
  console.log(`# coverage over ${PROPERTY_RUNS} runs at seed ${PROPERTY_SEED}: ${drawn}`);
  const missed = [...REQUIRED_COVERAGE].filter(
    ([shape, atLeast]) => (coverage.get(shape) ?? 0) < atLeast,
  );
  assert.deepEqual(
    missed,
    [],
    `a shape the law needs was drawn too rarely to have been exercised: ${drawn}`,
  );
});

/**
 * The reattach after a control flap, stated as its own schedule because a generated run reaches it
 * rarely and it is the one the first three fix rounds each broke a different way.
 */
void test("a target reattached after a control flap opens exactly one observation and gets a baseline", async () => {
  const world = await startWorld();
  const model = freshModel();
  try {
    const record = world.sessions[0];
    assert.ok(record !== undefined);
    await openObservation(world, model, record);
    assert.equal(record.delivered.length, 1, "the first attach delivers its baseline");

    assert.equal(world.memory.dropControlLink(), true);
    await settle();
    assert.equal(world.connector.openSessionCount, 0, "a control loss leaves no session leg behind");
    assert.ok(
      await waitUntil(() => controlConnected(world.server)),
      "the connector redials its control connection",
    );

    const lostObservationId = record.observationId;
    const observationsBefore = world.observations.observations.length;
    await openObservation(world, model, record);
    assert.equal(
      world.observations.observations.length - observationsBefore,
      1,
      "the reattach opens exactly one daemon observation",
    );
    assert.equal(record.delivered.length, 2, "the reattach delivers a baseline of its own");
    assert.notEqual(record.observationId, lostObservationId, "under a fresh observation id");
    assert.equal(record.delivered.at(-1)?.full, true, "whose first frame is a full baseline");
    assert.equal(record.epoch, 1, "numbered from one, which the target's ring accepts");
  } finally {
    await tearDownWorld(world, freshModel());
  }
});

/**
 * The last detach and immediate reattach, written out as its own schedule: both legs exist at once,
 * the retired one still owing a rejection while the replacement opens under the fresh id the
 * reattach mints.
 */
void test("a retired leg's outstanding rejection does not fail the leg that replaced it", async () => {
  const world = await startWorld();
  const model = freshModel();
  try {
    const record = world.sessions[0];
    assert.ok(record !== undefined);
    const target = { nodeId: CREDENTIAL.nodeId, sessionId: record.sessionId, paneId: record.paneId };
    const opened = world.server.open(target, RING_BYTES);
    assert.equal(opened.kind, "opened");
    if (opened.kind !== "opened") {
      return;
    }
    const failures: PaneSourceFailure[] = [];
    const detach = opened.source.subscribe(
      () => undefined,
      (failure) => failures.push(failure),
    );
    void opened.source.readSnapshot().catch(() => undefined);
    await waitUntil(() => world.observations.observations.length > 0, 200);
    world.observations.latest().emit({ sequence: 1, full: true });
    await settle();
    const observationId = world.memory.observationIdFor(record.paneId);
    assert.ok(observationId !== undefined);
    assert.deepEqual(world.connector.openSessionIds, [observationId], "one leg carries the target");

    // A fresh baseline nothing will answer, so the retired leg's rejection is still outstanding
    // when the detach below retires it.
    void opened.source.readSnapshot().catch(() => undefined);
    await settle(1);
    // That re-observe opened a handle of its own, so the replacement's is the one after this count.
    const observationsBeforeReattach = world.observations.observations.length;

    // The detach sends observe.close and the reattach sends observe.open, both in this turn, which
    // is the delivery the sidecar makes when a last subscriber leaves and another arrives at once.
    detach();
    const reopened = world.server.open(target, RING_BYTES);
    assert.equal(reopened.kind, "opened");
    if (reopened.kind !== "opened") {
      return;
    }
    reopened.source.subscribe(
      (frame) => record.delivered.push(frame),
      (failure) => failures.push(failure),
    );
    void reopened.source.readSnapshot().catch(() => undefined);
    assert.ok(
      await waitUntil(
        () => world.observations.observations.length > observationsBeforeReattach,
        1_000,
      ),
      "the replacement opened a daemon observation of its own",
    );
    world.observations.latest().emit({ sequence: 1, full: true });
    await settle();

    assert.deepEqual(
      failures.filter((failure) => failure.reason.includes("session observer closed")),
      [],
      "the retired leg's rejection never reached the replacement's subscriber",
    );
    const reopenedId = world.memory.observationIdFor(record.paneId);
    assert.notEqual(reopenedId, observationId, "the reattach opened a fresh observation id");
    assert.deepEqual(
      world.connector.openSessionIds,
      [reopenedId],
      "and the connector carries exactly the replacement's leg for that target",
    );
    assert.ok(
      await waitUntil(() => record.delivered.length > 0, 1_000),
      "which delivered the replacement's own baseline",
    );
    assert.deepEqual(
      world.connector.openSessionStates,
      ["bound"],
      "and the replacement is bound rather than failed by the leg it replaced",
    );
  } finally {
    await tearDownWorld(world, model);
  }
});
