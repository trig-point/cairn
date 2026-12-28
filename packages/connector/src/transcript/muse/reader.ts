/**
 * The Muse transcript reader: pages a conversation through `view/page` on one shared `muse serve`
 * child, which starts on the first read and stops when idle. Reading takes no lease and leaves the
 * conversation's log alone; Muse itself writes `session.head-currency.json`, its own note about that
 * log, which is accepted.
 */
import { createHash } from "node:crypto";
import { MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import type { UplinkTimer } from "../../uplink/socket.ts";
import {
  describeDrops, evictIdleSessions, isRecord, itemRoom, makeCursorCodec, pageAfter, pageBefore,
  SessionLocks, touchLruSession,
} from "../indexed-paging.ts";
import type { OpenMask } from "../mask.ts";
import { TranscriptReadRefusal, type TranscriptReader, type TranscriptReaderPage, type TranscriptReadRequest } from "../registry.ts";
import { MuseSessionIndex, toMuseTranscriptItem } from "./mapping.ts";
import { MuseServeError, type MuseServeClient } from "./serve-client.ts";

const CALL_MILLISECONDS = 15_000;
const PAGE_EVENTS = 1_000;
const MAX_SESSIONS = 8;
const SESSION_IDLE_MILLISECONDS = 10 * 60_000;
// view/page's refusals by JSON-RPC code.
const BAD_CURSOR_CODE = -32011;
const UNKNOWN_SESSION_CODE = -32020;
const CURSOR_CODEC = makeCursorCodec("m1", "Muse");

type SessionState = { index: MuseSessionIndex; device: string; inode: string; lastReadAt: number };

export type MuseTranscriptReaderOptions = Readonly<{
  startClient: () => MuseServeClient;
  idleStopMilliseconds: number;
  timer: UplinkTimer;
  inlineClipBytes: number;
  replyFrameBytes?: number;
  onDiagnostic: (message: string) => void;
  openMask: OpenMask;
}>;

export class MuseTranscriptReader implements TranscriptReader {
  private readonly options: MuseTranscriptReaderOptions;
  private readonly sessions = new Map<string, SessionState>();
  private readonly locks = new SessionLocks();
  private client: MuseServeClient | undefined;
  private active = 0;
  private idle: unknown;
  private stopped = false;

  public constructor(options: MuseTranscriptReaderOptions) { this.options = options; }

  public async read(request: TranscriptReadRequest): Promise<TranscriptReaderPage> {
    const cursor = CURSOR_CODEC.decode(request.cursor);
    return await this.locks.run(request.sessionId, async () => {
      evictIdleSessions(this.sessions, Date.now(), SESSION_IDLE_MILLISECONDS);
      const state = await this.refresh(request.sessionId);
      request.signal.throwIfAborted();
      if (state === undefined) {
        if (cursor?.kind === "position") throw new TranscriptReadRefusal("cursor-stale", "Muse no longer holds the conversation");
        return { entries: [], cursor: CURSOR_CODEC.emptyCursor, reachedEnd: true };
      }
      if (request.direction === "before") return pageBefore(state, cursor, request.limit, CURSOR_CODEC, toMuseTranscriptItem);
      const room = itemRoom(this.options.replyFrameBytes ?? MAX_TRANSCRIPT_REPLY_FRAME_BYTES, request.envelopeBytes);
      const { page, skipped } = pageAfter(state, cursor, request.limit, room, CURSOR_CODEC, toMuseTranscriptItem);
      if (skipped > 0) this.options.onDiagnostic(`muse transcript: skipped ${String(skipped)} repeated item(s) too large for the reply frame`);
      return page;
    });
  }

  /** Ends the child and refuses later reads. */
  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearIdle();
    await this.drop(this.client);
  }

  private async refresh(sessionId: string): Promise<SessionState | undefined> {
    let held = this.sessions.get(sessionId);
    const mask = this.options.openMask();
    // A second pass rebuilds a conversation whose held cursor Muse no longer accepts.
    for (let attempt = 1; ; attempt += 1) {
      const state = held ?? {
        index: new MuseSessionIndex(), device: "0",
        inode: BigInt(`0x${createHash("sha256").update(sessionId).digest("hex").slice(0, 16)}`).toString(), lastReadAt: 0,
      };
      const dropsBefore = state.index.drops.size;
      try {
        await this.follow(sessionId, state.index, mask);
      } catch (error: unknown) {
        const rpcCode = error instanceof MuseServeError ? error.rpcCode : undefined;
        if (rpcCode === BAD_CURSOR_CODE && held !== undefined && attempt === 1) {
          held = undefined;
          this.sessions.delete(sessionId);
          continue;
        }
        if (rpcCode === UNKNOWN_SESSION_CODE) {
          this.sessions.delete(sessionId);
          return undefined;
        }
        if (error instanceof MuseServeError) throw new TranscriptReadRefusal("reader-unavailable", error.message);
        throw error;
      }
      if (state.index.drops.size > dropsBefore) {
        this.options.onDiagnostic(`muse transcript: ${describeDrops(state.index.drops)}`);
      }
      touchLruSession(this.sessions, sessionId, state, Date.now(), MAX_SESSIONS);
      return state;
    }
  }

  private async follow(sessionId: string, index: MuseSessionIndex, mask: ReturnType<OpenMask>): Promise<void> {
    for (;;) {
      const from = index.viewCursor;
      const reply = await this.call("view/page", { sessionId, limit: PAGE_EVENTS, ...(from === undefined ? {} : { cursor: from }) });
      if (!isRecord(reply) || !Array.isArray(reply.events)) {
        throw new TranscriptReadRefusal("reader-unavailable", "muse serve answered view/page without events");
      }
      for (const event of reply.events) index.append(event, this.options.inlineClipBytes, mask);
      // A page that moves no cursor would repeat forever.
      if (typeof reply.nextCursor !== "string" || index.viewCursor === from) return;
    }
  }

  private async call(method: string, params: unknown): Promise<unknown> {
    if (this.stopped) throw new MuseServeError("stopped", "muse serve is stopped");
    this.clearIdle();
    this.active += 1;
    try {
      for (let attempt = 1; ; attempt += 1) {
        const client = this.client ??= this.options.startClient();
        const deadline = Date.now() + CALL_MILLISECONDS;
        try {
          // The child is shared, so one chat's cancelled read must not end another's call.
          return await client.call({ method, params, remainingMs: () => deadline - Date.now(), signal: new AbortController().signal });
        } catch (error: unknown) {
          if (!(error instanceof MuseServeError) || error.reason === "rpc-error") throw error;
          await this.drop(client);
          if (error.reason !== "eof" || attempt > 1 || this.stopped) throw error;
        }
      }
    } finally {
      this.active -= 1;
      this.scheduleIdle();
    }
  }

  private async drop(client: MuseServeClient | undefined): Promise<void> {
    if (client === undefined) return;
    if (this.client === client) this.client = undefined;
    if (!await client.stopAndWaitForExit()) this.options.onDiagnostic("muse serve did not exit in time and was killed");
  }

  private scheduleIdle(): void {
    if (this.active > 0 || this.client === undefined || this.stopped) return;
    this.clearIdle();
    this.idle = this.options.timer.setTimeout(() => {
      this.idle = undefined;
      if (this.active === 0) void this.drop(this.client);
    }, this.options.idleStopMilliseconds);
  }

  private clearIdle(): void {
    if (this.idle !== undefined) this.options.timer.clearTimeout(this.idle);
    this.idle = undefined;
  }
}
