import type { Duplex } from "node:stream";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { MOVE_PIPE_MESSAGE_BYTES, movePlanDigest, preOpenImagePipeKey, PRE_OPEN_IMAGE_PIPE_PREFIX, readHostMove, readMoveYes, readSavedMoveView } from "@cairn/contract/host-move";
import { readRecordEntries, type HostRecordEntry } from "@cairn/contract/host-record";
import { programRunSeenAt, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, readProgramRun, readRoleMoveDecision, ROLE_MOVE_RUN, type ProgramRun } from "@cairn/contract/program-run";
import { createWebSocketStream, type WebSocket } from "ws";

/** How long the first side waits for the other one. */
export const MOVE_PIPE_WAIT_MILLISECONDS = 90_000;
/** How often a running pipe asks whether its move still allows it. */
export const MOVE_PIPE_CHECK_MILLISECONDS = 5_000;
/** Cloudflare closes a WebSocket that carries nothing for a while. */
const CHECKS_PER_PING = 6;
/** How many pings a side may leave open while it still has bytes to read: its answer comes only after them. */
const PINGS_WHILE_READING = 10;
/** Each of a direction's two buffers. With one message on top this is all that the host holds. */
const BUFFER_BYTES = 4 * MOVE_PIPE_MESSAGE_BYTES;

type Side = "sender" | "receiver";
type Standing = Readonly<{ move: string; side: Side }> | Readonly<{ refused: string }>;
/** Takes the machine's socket. `revoked` aborts when its credential is revoked or the server stops; a revocation that couldn't be confirmed only shows in `isAdmitted`. */
export type JoinMovePipe = (socket: WebSocket, revoked: AbortSignal, isAdmitted: () => boolean) => void;
/**
 * The host relays bytes between the machines of an open move or an approved pre-open image transfer.
 * Refuses machines and keys outside the current attempt.
 */
export type MovePipe = (nodeId: string, key: string | string[] | undefined) => Promise<JoinMovePipe | undefined>;

const text = (error: unknown): string => error instanceof Error ? error.message : String(error);

async function imageStanding(nodeId: string, key: string, run: ProgramRun, entries: readonly HostRecordEntry[], environment: ConfigEnvironment): Promise<Standing> {
  const number = (entries.findLast(({ role }) => role === "gateways")?.number ?? 0) + 1;
  const [view, shown, yes, decision, seenAt] = await Promise.all([
    readSavedMoveView(environment), readHostMove(environment), readMoveYes(environment),
    readRoleMoveDecision(run, environment), programRunSeenAt(ROLE_MOVE_RUN, environment),
  ]);
  if (decision === "go-back") return { refused: "stop was requested" };
  if (seenAt === undefined || Math.abs(Date.now() - seenAt) >= PROGRAM_RUN_SILENT_AFTER_MILLISECONDS) return { refused: "the move program is silent" };
  if (run.id !== `gateways-${String(number)}` || run.direction !== "forward" || view?.runId !== run.id || view.accepted !== true
    || view.plan.role !== "gateways" || view.plan.customCodexImage === undefined || view.imageReceiverKey === undefined
    || yes?.at !== view.at || Date.parse(view.at) < Date.parse(run.startedAt) || (run.recordAt !== undefined && run.recordAt !== view.at)) {
    return { refused: "no approved pre-open image attempt" };
  }
  const planDigest = movePlanDigest(view.plan);
  if (shown === undefined || yes.digest !== planDigest || movePlanDigest(shown.plan) !== planDigest
    || preOpenImagePipeKey({ planDigest, receiverKey: view.imageReceiverKey }) !== key) {
    return { refused: "the image attempt differs from the approved plan" };
  }
  const side = nodeId === view.plan.to.nodeId ? "receiver" : nodeId === view.plan.from.nodeId ? "sender" : undefined;
  if (side === undefined) return { refused: "it takes no part in the image transfer" };
  return { move: JSON.stringify([run.id, run.startedAt, view.at, planDigest]), side };
}

async function standingOf(nodeId: string, key: string | undefined, environment: ConfigEnvironment): Promise<Standing> {
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "unreadable") throw new Error(`Can't read ${reading.path}: ${reading.cause}`);
  if (reading.kind !== "run" || reading.run.end !== null) return { refused: "no move is open" };
  const entries = await readRecordEntries(environment);
  const entry = entries.find(({ outcome }) => outcome === "open" || outcome === "started");
  if (entry === undefined && key?.startsWith(PRE_OPEN_IMAGE_PIPE_PREFIX)) return imageStanding(nodeId, key, reading.run, entries, environment);
  const move = entry === undefined ? undefined : `${entry.role}-${String(entry.number)}`;
  if (entry === undefined || move !== reading.run.id) return { refused: `the record has no open entry for ${reading.run.id}` };
  const side = nodeId === entry.machine ? "receiver" : nodeId === entry.previousMachine ? "sender" : undefined;
  if (side === undefined) return { refused: `it takes no part in ${move}` };
  if (entry.outcome !== "open") return { refused: `${move} is ${entry.outcome}` };
  if (entry.receiverKey === undefined || entry.receiverKey !== key) return { refused: `its key isn't the one recorded for ${move}` };
  return { move, side };
}

/** `alive`: a sign since the last ping. `read` and `asked`: the other side's byte count that the last answered and the last sent ping stand for. */
type Signs = { alive: boolean; missed: number; asked: number; read: number };
type Joined = Readonly<{ nodeId: string; move: string; side: Side; key: string; socket: WebSocket; stream: Duplex; passed: { bytes: number }; seen: Signs; gone: AbortSignal; isAdmitted: () => boolean }>;

/** The program touches the journal while it works, and a read at that moment fails, so only a second failure counts. */
const readStanding = (nodeId: string, key: string | undefined, environment: ConfigEnvironment): Promise<Standing> =>
  standingOf(nodeId, key, environment).catch(() => standingOf(nodeId, key, environment));

export function createMovePipe(environment: ConfigEnvironment, log: (line: string) => void, clock: RetryClock = systemRetryClock): MovePipe {
  let waiting: Readonly<{ joined: Joined; release(): void }> | undefined;
  let active: Readonly<{ first: Joined; end(reason: string): void }> | undefined;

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
    void (async () => {
      while (!over.signal.aborted) {
        await clock.wait(MOVE_PIPE_CHECK_MILLISECONDS, over.signal);
        const reason = over.signal.aborted ? undefined : await whyNot([joined]);
        if (reason !== undefined && !over.signal.aborted) stopWaiting(reason);
      }
    })();
  }

  /** Why the move no longer allows the pair, or undefined. */
  async function whyNot(pair: readonly Joined[]): Promise<string | undefined> {
    try {
      for (const { nodeId, move, side, key, isAdmitted } of pair) {
        if (!isAdmitted()) return `closed for ${nodeId}: its credential is no longer accepted`;
        const standing = await readStanding(nodeId, key, environment);
        if ("refused" in standing) return `closed for ${nodeId}: ${standing.refused}`;
        if (standing.move !== move) return `closed for ${nodeId}: its move changed`;
        if (standing.side !== side) return `closed for ${nodeId}: it is the ${standing.side} now`;
      }
      return undefined;
    } catch (error) { return `couldn't read the move: ${text(error)}`; }
  }

  async function connect(first: Joined, second: Joined): Promise<void> {
    const over = new AbortController();
    const pair = [first, second] as const;
    const started = clock.now();
    const end = (reason: string): void => {
      if (over.signal.aborted) return;
      over.abort();
      if (active?.end === end) active = undefined;
      // Both go without a farewell, so neither can take a cut for an end.
      for (const { stream } of pair) stream.destroy();
      const sent = pair.map(({ nodeId, passed }) => `${nodeId} sent ${String(passed.bytes)} bytes`).join(", ");
      log(`move pipe ended after ${((clock.now() - started) / 1_000).toFixed(1)} seconds: ${reason}; ${sent}`);
    };
    active = { first, end };
    for (const { nodeId, gone } of pair) {
      if (gone.aborted) { end(`the connection of ${nodeId} ended`); return; }
      gone.addEventListener("abort", () => { end(`the connection of ${nodeId} ended`); }, { signal: over.signal });
    }
    for (let round = 0; !over.signal.aborted; round += 1) {
      const reason = await whyNot(pair) ?? (round % CHECKS_PER_PING === 0 ? askForSigns(first, second) ?? askForSigns(second, first) : undefined);
      if (reason !== undefined) { end(reason); return; }
      if (over.signal.aborted) return;
      if (round === 0) {
        log(`move pipe: ${first.nodeId} and ${second.nodeId} are connected`);
        first.stream.pipe(second.stream, { end: false });
        second.stream.pipe(first.stream, { end: false });
      }
      await clock.wait(MOVE_PIPE_CHECK_MILLISECONDS, over.signal);
    }
  }

  async function join(joined: Joined): Promise<void> {
    if (joined.key.startsWith(PRE_OPEN_IMAGE_PIPE_PREFIX)) {
      const reason = await whyNot([joined]);
      const current = active?.first ?? waiting?.joined;
      if (joined.gone.aborted || reason !== undefined || (current !== undefined && !current.key.startsWith(PRE_OPEN_IMAGE_PIPE_PREFIX))) {
        joined.stream.destroy();
        return;
      }
    }
    // The old peer already holds bytes of the connection this one replaces.
    active?.end(`${joined.nodeId} dialed again`);
    const other = waiting?.joined;
    if (other !== undefined && other.side !== joined.side && other.key === joined.key && other.move === joined.move) {
      waiting?.release();
      void connect(other, joined).catch((error: unknown) => {
        if (active?.first === other) active.end(`it failed: ${text(error)}`);
        else log(`move pipe failed: ${text(error)}`);
      });
      return;
    }
    stopWaiting(other?.side === joined.side ? "it dialed again" : "its key is an old one");
    wait(joined);
  }

  return async (nodeId, named) => {
    const key = typeof named === "string" ? named : undefined;
    const standing = await readStanding(nodeId, key, environment);
    if ("refused" in standing || key === undefined) {
      log(`move pipe: refused ${nodeId}: ${"refused" in standing ? standing.refused : "it named no key"}`);
      return undefined;
    }
    return (socket, revoked, isAdmitted) => {
      // Until the other side is there, nothing is read, so a side that waits holds nothing here.
      socket.pause();
      const gone = new AbortController();
      const stream = createWebSocketStream(socket, { readableHighWaterMark: BUFFER_BYTES, writableHighWaterMark: BUFFER_BYTES });
      const passed = { bytes: 0 }, seen: Signs = { alive: true, missed: 0, asked: 0, read: 0 };
      stream.on("error", () => undefined);
      socket.once("close", () => { gone.abort(); });
      socket.on("message", (data: Buffer) => { passed.bytes += data.length; seen.alive = true; });
      socket.on("pong", () => { seen.alive = true; seen.read = seen.asked; });
      void join({ nodeId, move: standing.move, side: standing.side, key, socket, stream, passed, seen, gone: AbortSignal.any([gone.signal, revoked]), isAdmitted }).catch((error: unknown) => {
        log(`move pipe could not join ${nodeId}: ${text(error)}`);
        stream.destroy();
      });
    };
  };
}

/** Pings a side that gave a sign since the last ping, and says why one that didn't is given up. */
function askForSigns({ nodeId, socket, stream, seen }: Joined, other: Joined): string | undefined {
  if (seen.alive) {
    // A ping overtakes what still lies in the two buffers here, so its answer says nothing about those bytes.
    Object.assign(seen, { alive: false, missed: 0, asked: other.passed.bytes - other.stream.readableLength - stream.writableLength });
    socket.ping();
    return undefined;
  }
  // Nothing is read from a side that the other one holds up, so its answer can't be seen.
  if (socket.isPaused) return undefined;
  seen.missed += 1;
  return seen.missed < (other.passed.bytes > seen.read ? PINGS_WHILE_READING : 1) ? undefined : `${nodeId} gives no sign of life`;
}
