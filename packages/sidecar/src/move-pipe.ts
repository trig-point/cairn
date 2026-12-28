import type { Duplex } from "node:stream";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { MOVE_PIPE_MESSAGE_BYTES } from "@cairn/contract/host-move";
import { readRunningMove } from "@cairn/contract/host-record";
import { readProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import { createWebSocketStream, type WebSocket } from "ws";

/** How long the first side waits for the other one. */
export const MOVE_PIPE_WAIT_MILLISECONDS = 90_000;
/** How often a running pipe asks whether its move still allows it. */
export const MOVE_PIPE_CHECK_MILLISECONDS = 5_000;
/** Cloudflare closes a WebSocket that carries nothing for a while. */
const CHECKS_PER_PING = 6;
/** Each of a direction's two buffers. With one message on top this is all that the host holds. */
const BUFFER_BYTES = 4 * MOVE_PIPE_MESSAGE_BYTES;

type Side = "sender" | "receiver";
type Standing = Readonly<{ move: string; side: Side }> | Readonly<{ refused: string }>;
/** Takes the machine's socket; `revoked` aborts when its credential is revoked or the server stops. */
export type JoinMovePipe = (socket: WebSocket, revoked: AbortSignal) => void;
/**
 * The host's end of the pipe between the two machines of an open move. It keeps nothing of what passes through.
 * Undefined for a machine or key that the open move doesn't name; throws while the move or its record can't be read.
 */
export type MovePipe = (nodeId: string, key: string | null) => Promise<JoinMovePipe | undefined>;

const text = (error: unknown): string => error instanceof Error ? error.message : String(error);

async function standingOf(nodeId: string, key: string | null, environment: ConfigEnvironment): Promise<Standing> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "unreadable") throw new Error(`Can't read ${reading.path}: ${reading.cause}`);
  if (reading.kind !== "run" || reading.run.end !== null) return { refused: "no move is open" };
  const entry = await readRunningMove(environment);
  const move = entry === undefined ? undefined : `${entry.role}-${String(entry.number)}`;
  if (entry === undefined || move !== reading.run.id) return { refused: `the record has no open entry for ${reading.run.id}` };
  const side = nodeId === entry.machine ? "receiver" : nodeId === entry.previousMachine ? "sender" : undefined;
  if (side === undefined) return { refused: `it takes no part in ${move}` };
  if (entry.outcome !== "open") return { refused: `${move} is ${entry.outcome}` };
  if (entry.receiverKey === undefined || entry.receiverKey !== key) return { refused: `its key isn't the one recorded for ${move}` };
  return { move, side };
}

type Joined = Readonly<{ nodeId: string; side: Side; key: string; socket: WebSocket; stream: Duplex; passed: { bytes: number }; seen: { alive: boolean }; gone: AbortSignal }>;

export function createMovePipe(environment: ConfigEnvironment, log: (line: string) => void, clock: RetryClock = systemRetryClock): MovePipe {
  let waiting: Readonly<{ joined: Joined; release(): void }> | undefined;
  let endPair: ((reason: string) => void) | undefined;

  function stopWaiting(reason: string): void {
    if (waiting === undefined) return;
    const { joined, release } = waiting;
    release();
    log(`move pipe: ${joined.nodeId} stopped waiting: ${reason}; ${String(joined.passed.bytes)} bytes read`);
    joined.stream.destroy();
  }

  function wait(joined: Joined): void {
    const over = new AbortController();
    waiting = { joined, release: () => { over.abort(); waiting = undefined; } };
    joined.gone.addEventListener("abort", () => { stopWaiting("its connection ended"); }, { signal: over.signal });
    void clock.wait(MOVE_PIPE_WAIT_MILLISECONDS, over.signal).then(() => { if (!over.signal.aborted) stopWaiting("the other machine didn't come"); });
  }

  /** Why the move no longer allows the pair, or undefined. */
  async function whyNot(pair: readonly Joined[]): Promise<string | undefined> {
    try {
      for (const { nodeId, side, key } of pair) {
        const standing = await standingOf(nodeId, key, environment);
        if ("refused" in standing) return `closed for ${nodeId}: ${standing.refused}`;
        if (standing.side !== side) return `closed for ${nodeId}: it is the ${standing.side} now`;
      }
      return undefined;
    } catch (error) { return `couldn't read the move: ${text(error)}`; }
  }

  async function connect(first: Joined, second: Joined): Promise<void> {
    const over = new AbortController();
    const pair = [first, second];
    const started = clock.now();
    const end = (reason: string): void => {
      if (over.signal.aborted) return;
      over.abort();
      endPair = undefined;
      // Both go without a farewell, so neither can take a cut for an end.
      for (const { stream } of pair) stream.destroy();
      const sent = pair.map(({ nodeId, passed }) => `${nodeId} sent ${String(passed.bytes)} bytes`).join(", ");
      log(`move pipe ended after ${((clock.now() - started) / 1_000).toFixed(1)} seconds: ${reason}; ${sent}`);
    };
    endPair = end;
    for (const { nodeId, gone } of pair) {
      if (gone.aborted) { end(`the connection of ${nodeId} ended`); return; }
      gone.addEventListener("abort", () => { end(`the connection of ${nodeId} ended`); }, { signal: over.signal });
    }
    for (let round = 0; !over.signal.aborted; round += 1) {
      const reason = await whyNot(pair) ?? (round % CHECKS_PER_PING === 0 ? findSilent(pair) : undefined);
      if (reason !== undefined) { end(reason); return; }
      if (over.signal.aborted) return;
      if (round === 0) {
        log(`move pipe: ${first.nodeId} and ${second.nodeId} are connected`);
        first.stream.pipe(second.stream, { end: false });
        second.stream.pipe(first.stream, { end: false });
      }
      if (round % CHECKS_PER_PING === 0) for (const { socket, seen } of pair) { seen.alive = false; socket.ping(); }
      await clock.wait(MOVE_PIPE_CHECK_MILLISECONDS, over.signal);
    }
  }

  function join(joined: Joined): void {
    // The old peer already holds bytes of the connection this one replaces.
    endPair?.(`${joined.nodeId} dialed again`);
    const other = waiting?.joined;
    if (other !== undefined && other.side !== joined.side && other.key === joined.key) {
      waiting?.release();
      void connect(other, joined).catch((error: unknown) => { endPair?.(`it failed: ${text(error)}`); });
      return;
    }
    stopWaiting(other?.side === joined.side ? "it dialed again" : "its key is an old one");
    wait(joined);
  }

  return async (nodeId, key) => {
    const standing = await standingOf(nodeId, key, environment);
    if ("refused" in standing || key === null) {
      log(`move pipe: refused ${nodeId}: ${"refused" in standing ? standing.refused : "it named no key"}`);
      return undefined;
    }
    return (socket, revoked) => {
      // Until the other side is there, nothing is read, so a side that waits holds nothing here.
      socket.pause();
      const gone = new AbortController();
      const stream = createWebSocketStream(socket, { readableHighWaterMark: BUFFER_BYTES, writableHighWaterMark: BUFFER_BYTES });
      const passed = { bytes: 0 }, seen = { alive: true };
      stream.on("error", () => undefined);
      socket.once("close", () => { gone.abort(); });
      socket.on("message", (data: Buffer) => { passed.bytes += data.length; seen.alive = true; });
      socket.on("pong", () => { seen.alive = true; });
      join({ nodeId, side: standing.side, key, socket, stream, passed, seen, gone: AbortSignal.any([gone.signal, revoked]) });
    };
  };
}

/** A side that gave no sign since the last ping. One that is held up by the other side can't give one. */
function findSilent(pair: readonly Joined[]): string | undefined {
  const silent = pair.find(({ seen, socket, stream }) => !seen.alive && !socket.isPaused && stream.writableLength === 0);
  return silent === undefined ? undefined : `${silent.nodeId} gives no sign of life`;
}
