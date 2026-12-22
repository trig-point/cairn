import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BincodeReader,
  PaneResizeDebouncer,
  PaneResizeNotAdmittedError,
  getDaemonProtocolLayout,
  PaneReadRefusedError,
  paneOccupantFromAgentList,
  paneRowsFromPaneGet,
  resizePaneThroughControl,
  type PaneResizeOutcome,
  type PaneResizeRequest,
  type ResizeSocket,
  type ResizeTimer,
} from "../src/index.ts";
import {
  PANE_RESIZE_CONFIRM_INTERVAL_MS,
} from "@cairn/contract/config";

const PROTOCOL_VERSION = 22;
const RESIZE_TEST_DEADLINE_MS = 1_000;

type CapturedFrames = Readonly<{
  applied: Readonly<{ requested: { width: number; height: number }; frames: readonly string[] }>;
  busyContendedController: Readonly<{
    requested: { width: number; height: number };
    frames: readonly string[];
  }>;
  paneGetAfterResize: Readonly<{ reply: { result: Readonly<Record<string, unknown>> } }>;
}>;

const captured = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/pane-resize-daemon-frames.json", import.meta.url)),
    "utf8",
  ),
) as CapturedFrames;

type FakeSocket = ResizeSocket & {
  readonly written: Buffer[];
  destroyed: boolean;
  ended: boolean;
  connect(): void;
  deliver(payload: Buffer): void;
  drop(): void;
};

function fakeSocket(): FakeSocket {
  let onConnect = (): void => undefined;
  let onData: (chunk: Buffer) => void = () => undefined;
  let onError: (error: Error) => void = () => undefined;
  let onClose = (): void => undefined;
  const socket: FakeSocket = {
    written: [],
    destroyed: false,
    ended: false,
    write: (chunk) => {
      socket.written.push(chunk);
    },
    end: () => {
      socket.ended = true;
    },
    destroy: () => {
      socket.destroyed = true;
    },
    onConnect: (listener) => {
      onConnect = listener;
    },
    onData: (listener) => {
      onData = listener;
    },
    onError: (listener) => {
      onError = listener;
    },
    onClose: (listener) => {
      onClose = listener;
    },
    connect: () => onConnect(),
    deliver: (payload) => {
      const framed = Buffer.alloc(4 + payload.byteLength);
      framed.writeUInt32LE(payload.byteLength, 0);
      payload.copy(framed, 4);
      onData(framed);
    },
    drop: () => onClose(),
  };
  void onError;
  return socket;
}

function deliverCaptured(socket: FakeSocket, frames: readonly string[]): void {
  for (const hex of frames) {
    socket.deliver(Buffer.from(hex, "hex"));
  }
}

/**
 * The daemon's API side: each read answers with the captured pane.get reply carrying the next row
 * count in `rowsPerRead` (the last one repeats), and records the pane id of every read.
 */
type FakePaneReads = Readonly<{
  read: (paneId: string) => Promise<number>;
  readonly paneIds: string[];
}>;

function capturedPaneGet(rows: number): number {
  const reply = structuredClone(captured.paneGetAfterResize.reply.result) as {
    pane: { scroll: { viewport_rows: number } };
  };
  reply.pane.scroll.viewport_rows = rows;
  return paneRowsFromPaneGet(reply);
}

function fakePaneReads(rowsPerRead: readonly number[]): FakePaneReads {
  const paneIds: string[] = [];
  return {
    paneIds,
    read: (paneId) => {
      paneIds.push(paneId);
      const rows = rowsPerRead[Math.min(paneIds.length, rowsPerRead.length) - 1]!;
      return Promise.resolve(capturedPaneGet(rows));
    },
  };
}

type ScheduledCallback = { readonly callback: () => void; readonly delayMs: number; cancelled: boolean };

/** A timer the test fires by hand, so the confirmation window runs without wall-clock waits. */
type ManualTimer = Readonly<{
  timer: ResizeTimer;
  readonly scheduled: ScheduledCallback[];
  fire: (delayMs: number) => boolean;
}>;

function manualTimer(): ManualTimer {
  const scheduled: ScheduledCallback[] = [];
  return {
    scheduled,
    timer: (callback, delayMs) => {
      const entry: ScheduledCallback = { callback, delayMs, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    fire: (delayMs) => {
      const due = scheduled.find((entry) => !entry.cancelled && entry.delayMs === delayMs);
      if (due === undefined) {
        return false;
      }
      due.cancelled = true;
      due.callback();
      return true;
    },
  };
}

const flushReads = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Fires each pending re-read as it is scheduled, until the window schedules no more. */
async function runConfirmationWindow(clock: ManualTimer): Promise<void> {
  await flushReads();
  while (clock.fire(PANE_RESIZE_CONFIRM_INTERVAL_MS)) {
    await flushReads();
  }
}

function startResize(
  socket: FakeSocket,
  geometry: Readonly<{ width: number; height: number }>,
  reads: FakePaneReads = fakePaneReads([geometry.height]),
  clock: ManualTimer = manualTimer(),
): Promise<PaneResizeOutcome> {
  return resizePaneThroughControl({
    socketPath: "/tmp/cai1878.sock",
    paneId: "w1D:p1",
    geometry,
    protocolVersion: PROTOCOL_VERSION,
    timeoutMs: RESIZE_TEST_DEADLINE_MS,
    maxFrameBytes: 4_194_304,
    readPaneRows: reads.read,
    socketFactory: () => socket,
    timer: clock.timer,
  });
}

void test("the control connection carries the asked-for geometry and a takeover of false", async () => {
  const socket = fakeSocket();
  const clock = manualTimer();
  const outcome = startResize(socket, captured.applied.requested, undefined, clock);
  socket.connect();
  deliverCaptured(socket, captured.applied.frames);
  socket.drop();
  await runConfirmationWindow(clock);
  assert.deepEqual(await outcome, {
    kind: "applied",
    geometry: captured.applied.requested,
    requested: captured.applied.requested,
    confirmed: "rows",
  });

  assert.equal(socket.written.length, 2, "one hello and one control terminal");
  const hello = new BincodeReader(socket.written[0]!.subarray(4));
  assert.equal(hello.varNumber(), 0, "the hello variant");
  assert.equal(hello.varNumber(), PROTOCOL_VERSION);
  assert.equal(hello.varNumber(), captured.applied.requested.width, "hello columns");
  assert.equal(hello.varNumber(), captured.applied.requested.height, "hello rows");

  const control = new BincodeReader(socket.written[1]!.subarray(4));
  assert.equal(
    control.varNumber(),
    getDaemonProtocolLayout(PROTOCOL_VERSION).controlTerminalVariant,
    "the control terminal variant",
  );
  assert.equal(control.string(), "w1D:p1");
  assert.equal(control.bool(), false, "takeover is never asked for");
  assert.equal(socket.destroyed, true, "the control connection is not held open");
});

void test("a pty the daemon reverts on disconnect settles reverted with both geometries", async () => {
  const socket = fakeSocket();
  const clock = manualTimer();
  // The first read can predate the daemon handling the disconnect, so it still shows the attach's
  // rows; a later one shows the shell client's restored size.
  const reads = fakePaneReads([captured.applied.requested.height, 44]);
  const outcome = startResize(socket, captured.applied.requested, reads, clock);
  socket.connect();
  deliverCaptured(socket, captured.applied.frames);
  await flushReads();
  assert.equal(socket.ended, true, "the first frame hangs up rather than settling");
  assert.deepEqual(reads.paneIds, [], "nothing is read back before the daemon closes its side");

  socket.drop();
  await runConfirmationWindow(clock);
  assert.deepEqual(await outcome, {
    kind: "reverted",
    geometry: { width: captured.applied.requested.width, height: 44 },
    requested: captured.applied.requested,
    confirmed: "rows",
  });
  assert.deepEqual(reads.paneIds, ["w1D:p1", "w1D:p1"]);
});

void test("a pane the daemon refuses to read settles daemon-refused with its reason", async () => {
  const socket = fakeSocket();
  const reads: FakePaneReads = {
    paneIds: [],
    read: () => Promise.reject(new PaneReadRefusedError("pane_not_found: pane w1D:p1 not found")),
  };
  const outcome = startResize(socket, captured.applied.requested, reads);
  socket.connect();
  deliverCaptured(socket, captured.applied.frames);
  socket.drop();
  assert.deepEqual(await outcome, {
    kind: "daemon-refused",
    reason: "pane_not_found: pane w1D:p1 not found",
  });
});

void test("a contended controller is a busy refusal carrying the daemon's own words", async () => {
  const socket = fakeSocket();
  const outcome = startResize(socket, captured.busyContendedController.requested);
  socket.connect();
  deliverCaptured(socket, captured.busyContendedController.frames);
  const settled = await outcome;
  assert.equal(settled.kind, "busy");
  assert.match(settled.reason ?? "", /already has an attached client/);
});

void test("a close with no frame is a refusal rather than a quiet success", async () => {
  const socket = fakeSocket();
  const outcome = startResize(socket, { width: 120, height: 40 });
  socket.connect();
  socket.drop();
  const settled = await outcome;
  assert.equal(settled.kind, "daemon-refused");
});

void test("a burst inside the debounce window opens one connection at the last size", async () => {
  const applied: PaneResizeRequest[] = [];
  let fire: (() => void) | undefined = undefined;
  const debouncer = new PaneResizeDebouncer({
    apply: (request) => {
      applied.push(request);
      return Promise.resolve({ kind: "applied" } as const);
    },
    timer: (callback) => {
      fire = callback;
      return () => {
        fire = undefined;
      };
    },
  });

  const first = debouncer.resize({ paneId: "w1D:p1", columns: 100, rows: 30 });
  const second = debouncer.resize({ paneId: "w1D:p1", columns: 140, rows: 40 });
  const third = debouncer.resize({ paneId: "w1D:p1", columns: 180, rows: 50 });
  assert.deepEqual(applied, [], "nothing leaves before the window settles");

  fire!();
  await Promise.all([first, second, third]);
  assert.deepEqual(applied, [{ paneId: "w1D:p1", columns: 180, rows: 50 }]);
});

void test("two panes resizing at once are not collapsed into one another", async () => {
  const applied: PaneResizeRequest[] = [];
  const fires: (() => void)[] = [];
  const debouncer = new PaneResizeDebouncer({
    apply: (request) => {
      applied.push(request);
      return Promise.resolve({ kind: "applied" } as const);
    },
    timer: (callback) => {
      fires.push(callback);
      return () => undefined;
    },
  });
  const left = debouncer.resize({ paneId: "w1:p1", columns: 100, rows: 30 });
  const right = debouncer.resize({ paneId: "w2:p1", columns: 180, rows: 50 });
  for (const fire of fires) {
    fire();
  }
  await Promise.all([left, right]);
  assert.deepEqual(applied.map((request) => request.paneId).sort(), ["w1:p1", "w2:p1"]);
});

void test("a refused newest waiter does not put its size on an earlier waiter's connection", async () => {
  const applied: PaneResizeRequest[] = [];
  const timerState: { fire: (() => void) | undefined } = { fire: undefined };
  const debouncer = new PaneResizeDebouncer({
    apply: (request) => {
      applied.push(request);
      return Promise.resolve({
        kind: "applied" as const,
        geometry: { columns: request.columns, rows: request.rows },
      });
    },
    timer: (callback) => {
      timerState.fire = callback;
      return () => {
        timerState.fire = undefined;
      };
    },
  });

  const admitted = debouncer.resize(
    { paneId: "w1D:p1", columns: 100, rows: 30 },
    { admit: () => ({ kind: "ok" }) },
  );
  const refused = debouncer.resize(
    { paneId: "w1D:p1", columns: 180, rows: 50 },
    { admit: () => ({ kind: "stale-leg" }) },
  );
  const refusedSettled = refused.then(
    () => undefined,
    (error: unknown) => error,
  );

  timerState.fire?.();
  const outcome = await admitted;
  const refusal = await refusedSettled;

  assert.deepEqual(
    applied,
    [{ paneId: "w1D:p1", columns: 100, rows: 30 }],
    "the connection carries the admitted waiter's size, never the refused waiter's",
  );
  assert.deepEqual(outcome.geometry, { columns: 100, rows: 30 });
  if (!(refusal instanceof PaneResizeNotAdmittedError)) {
    throw new Error("the refused waiter must be told, not dropped");
  }
  assert.equal(refusal.kind, "stale-leg");
});

void test("the newest admitted waiter wins when an earlier one is refused", async () => {
  const applied: PaneResizeRequest[] = [];
  const timerState: { fire: (() => void) | undefined } = { fire: undefined };
  const debouncer = new PaneResizeDebouncer({
    apply: (request) => {
      applied.push(request);
      return Promise.resolve({
        kind: "applied" as const,
        geometry: { columns: request.columns, rows: request.rows },
      });
    },
    timer: (callback) => {
      timerState.fire = callback;
      return () => {
        timerState.fire = undefined;
      };
    },
  });

  const refused = debouncer.resize(
    { paneId: "w1D:p1", columns: 100, rows: 30 },
    { admit: () => ({ kind: "cancelled" }) },
  );
  const refusedSettled = refused.then(() => undefined, () => "refused");
  const admitted = debouncer.resize(
    { paneId: "w1D:p1", columns: 180, rows: 50 },
    { admit: () => ({ kind: "ok" }) },
  );

  timerState.fire?.();
  await admitted;
  await refusedSettled;
  assert.deepEqual(applied, [{ paneId: "w1D:p1", columns: 180, rows: 50 }]);
});

void test("the pane's occupant is read from agent.list as terminal id plus a usable session", () => {
  const session = (value: string) => ({ source: "herdr:claude", agent: "claude", kind: "id", value });
  const listing = {
    agents: [
      { pane_id: "w1:p2", terminal_id: "term-other", agent_session: session("session-other") },
      { pane_id: "w1:p1", terminal_id: "term-1", agent_session: session("session-1") },
    ],
  };
  assert.deepEqual(paneOccupantFromAgentList(listing, "w1:p1"), { terminalId: "term-1", sessionId: "session-1" });
  assert.equal(paneOccupantFromAgentList(listing, "w1:p9"), undefined, "a pane with no agent has no occupant");
  for (const agentSession of [undefined, null, session("   ")]) {
    assert.deepEqual(
      paneOccupantFromAgentList({ agents: [{ pane_id: "w1:p1", terminal_id: "term-1", agent_session: agentSession }] }, "w1:p1"),
      { terminalId: "term-1", sessionId: null },
      `a blank or absent session reads as none: ${JSON.stringify(agentSession)}`,
    );
  }
  assert.throws(() => paneOccupantFromAgentList({ agents: "none" }, "w1:p1"), /not an array/u);
  assert.throws(() => paneOccupantFromAgentList({ agents: [{ pane_id: "w1:p1" }] }, "w1:p1"), /without a terminal id/u);
});

void test("a resize that arrives while the identity check runs is applied after the one being checked", async () => {
  const applied: number[] = [];
  const fires: (() => void)[] = [];
  const checks: (() => void)[] = [];
  const debouncer = new PaneResizeDebouncer({
    apply: (request) => {
      applied.push(request.columns);
      return Promise.resolve({ kind: "applied" } as const);
    },
    readTerminalId: () => new Promise((resolve) => { checks.push(() => resolve("term-a")); }),
    timer: (callback) => {
      fires.push(callback);
      return () => undefined;
    },
  });
  const request = { paneId: "w1:p1", rows: 30, expectedTerminalId: "term-a" };
  const first = debouncer.resize({ ...request, columns: 100 });
  fires[0]!();
  await new Promise((resolve) => setImmediate(resolve));
  const second = debouncer.resize({ ...request, columns: 180 });
  fires[1]!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks.length, 1, "the second waits for the first");
  checks[0]!();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  checks[1]!();
  await second;
  assert.deepEqual(applied, [100, 180]);
});
