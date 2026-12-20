import { createConnection } from "node:net";
import {
  PANE_RESIZE_CONFIRM_INTERVAL_MS,
  PANE_RESIZE_CONFIRM_WINDOW_MS,
} from "@cairn/contract/config";
import type { PaneOccupant } from "@cairn/contract/fleet";
import {
  decodeServerMessage,
  encodeControlTerminal,
  encodeHello,
  splitFrames,
  type ObserverGeometry,
} from "./client-protocol.ts";

/**
 * One transient control connection per resize, closed as soon as the daemon confirms. Control mode
 * takes the terminal's writable attach ownership, so a held connection would make every viewed pane
 * ours and refuse whoever attached next (herdr v0.9.0 headless.rs:1396, :1867).
 *
 * The attach resizes the pty, but the disconnect can undo it: with exactly one herdr shell client
 * attached, the daemon reapplies that client's size to every tab (headless.rs:1078). So the verdict
 * is read back from the daemon after the connection has closed, never taken from the first frame.
 * `applied` means every read across the confirmation window held the requested rows; `reverted`
 * means one of them disagreed. Only rows are confirmed, since herdr reports no column count.
 */
export type PaneResizeOutcomeKind = "applied" | "reverted" | "busy" | "daemon-refused";

export type PaneResizeOutcome = Readonly<{
  kind: PaneResizeOutcomeKind;
  /**
   * The geometry the pane holds after the control connection closed. The daemon reports rows only
   * (`scroll.viewport_rows`; herdr 0.9.0 and 0.9.1 expose no column count), so the columns are the
   * request's, marked by `confirmed`.
   */
  geometry?: ObserverGeometry;
  /** The requested geometry, kept beside a `reverted` geometry for comparison. */
  requested?: ObserverGeometry;
  confirmed?: "rows";
  /** The daemon's own words when it refused, kept for the refusal's message. */
  reason?: string;
}>;

/** Reads the pane's current row count from the daemon's API, after the control has closed. */
export type PaneRowsReader = (paneId: string) => Promise<number>;

/** A reader's report that the daemon itself refused the read, for example the pane is gone. */
export class PaneReadRefusedError extends Error {
  public constructor(reason: string) {
    super(reason);
    this.name = "PaneReadRefusedError";
  }
}

/** Schedules a callback and returns its cancel; injectable so tests drive the window. */
export type ResizeTimer = (callback: () => void, delayMs: number) => () => void;

export type ResizeSocket = Readonly<{
  write(chunk: Buffer): void;
  /** Half-closes our side; the daemon closes its side once it detects the disconnect. */
  end(): void;
  destroy(): void;
  onConnect(listener: () => void): void;
  onData(listener: (chunk: Buffer) => void): void;
  onError(listener: (error: Error) => void): void;
  onClose(listener: () => void): void;
}>;

export type ResizeSocketFactory = (socketPath: string) => ResizeSocket;

export type PaneResizeOptions = Readonly<{
  socketPath: string;
  paneId: string;
  geometry: ObserverGeometry;
  protocolVersion: number;
  timeoutMs: number;
  maxFrameBytes: number;
  readPaneRows: PaneRowsReader;
  socketFactory?: ResizeSocketFactory;
  timer?: ResizeTimer;
}>;

function defaultTimer(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(handle);
  };
}

/**
 * Captured from a real daemon: a contended control is refused with
 * "terminal attach failed: terminal <id> already has an attached client; retry with --takeover".
 */
const TAKEOVER_REFUSAL_MARKER = "already has an attached client";

function classifyShutdown(reason: string | undefined): PaneResizeOutcome {
  if (reason !== undefined && reason.includes(TAKEOVER_REFUSAL_MARKER)) {
    return { kind: "busy", reason };
  }
  return reason === undefined ? { kind: "daemon-refused" } : { kind: "daemon-refused", reason };
}

export function resizePaneThroughControl(
  options: PaneResizeOptions,
): Promise<PaneResizeOutcome> {
  if (options.timeoutMs <= PANE_RESIZE_CONFIRM_WINDOW_MS) {
    return Promise.reject(new RangeError(
      `timeoutMs ${options.timeoutMs} leaves no room for the ${PANE_RESIZE_CONFIRM_WINDOW_MS} ms confirmation window`,
    ));
  }
  return new Promise<PaneResizeOutcome>((resolve, reject) => {
    const factory = options.socketFactory ?? defaultSocketFactory;
    const schedule = options.timer ?? defaultTimer;
    const socket = factory(options.socketPath);
    let buffered = Buffer.alloc(0);
    let settled = false;
    let echoed = false;
    let cancelTimeout: (() => void) | undefined = undefined;
    let cancelReread: (() => void) | undefined = undefined;

    const settle = (outcome: PaneResizeOutcome | undefined, error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cancelTimeout?.();
      cancelReread?.();
      socket.destroy();
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve(outcome ?? { kind: "daemon-refused" });
    };

    const confirmedGeometry = (rows: number): ObserverGeometry => ({
      width: options.geometry.width,
      height: rows,
    });

    const confirmRead = async (elapsedMs: number): Promise<void> => {
      let rows: number;
      try {
        rows = await options.readPaneRows(options.paneId);
      } catch (error: unknown) {
        if (error instanceof PaneReadRefusedError) {
          settle({ kind: "daemon-refused", reason: error.message });
          return;
        }
        settle(undefined, error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (settled) {
        return;
      }
      const base = { requested: options.geometry, confirmed: "rows" as const };
      if (rows !== options.geometry.height) {
        settle({ kind: "reverted", geometry: confirmedGeometry(rows), ...base });
        return;
      }
      if (elapsedMs >= PANE_RESIZE_CONFIRM_WINDOW_MS) {
        settle({ kind: "applied", geometry: confirmedGeometry(rows), ...base });
        return;
      }
      cancelReread = schedule(() => {
        void confirmRead(elapsedMs + PANE_RESIZE_CONFIRM_INTERVAL_MS);
      }, PANE_RESIZE_CONFIRM_INTERVAL_MS);
    };

    cancelTimeout = schedule(() => {
      settle(
        undefined,
        new Error(`Daemon did not answer the control within ${options.timeoutMs} ms`),
      );
    }, options.timeoutMs);

    socket.onConnect(() => {
      try {
        socket.write(encodeHello(options.protocolVersion, options.geometry));
        socket.write(encodeControlTerminal(options.paneId, options.protocolVersion));
      } catch (error: unknown) {
        settle(undefined, error instanceof Error ? error : new Error(String(error)));
      }
    });

    socket.onData((chunk) => {
      if (echoed) {
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      let payloads: readonly Buffer[];
      try {
        const split = splitFrames(buffered, options.maxFrameBytes);
        payloads = split.payloads;
        buffered = Buffer.from(split.remainder);
      } catch (error: unknown) {
        settle(undefined, error instanceof Error ? error : new Error(String(error)));
        return;
      }
      for (const payload of payloads) {
        let message;
        try {
          message = decodeServerMessage(payload, options.protocolVersion);
        } catch {
          // A frame this connection does not model is not a verdict on the resize; keep reading
          // until a terminal frame confirms it or a shutdown refuses it.
          continue;
        }
        if (message.kind === "welcome" && message.error !== undefined) {
          settle({ kind: "daemon-refused", reason: message.error });
          return;
        }
        if (message.kind === "shutdown") {
          settle(classifyShutdown(message.reason));
          return;
        }
        // The daemon renders the first frame at the attach geometry, which confirms the control was
        // accepted but says nothing about what survives the disconnect. Hang up and wait.
        if (message.kind === "terminal-frame") {
          echoed = true;
          socket.end();
          return;
        }
      }
    });

    socket.onError((error) => {
      settle(undefined, error);
    });

    // After the echo, the daemon's close means its reader has queued the disconnect. Before it, a
    // close with no shutdown frame is the daemon rejecting the control outright.
    socket.onClose(() => {
      if (echoed) {
        void confirmRead(0);
        return;
      }
      settle({ kind: "daemon-refused", reason: "the daemon closed the control connection" });
    });
  });
}

function defaultSocketFactory(socketPath: string): ResizeSocket {
  const socket = createConnection(socketPath);
  return {
    write: (chunk) => {
      socket.write(chunk);
    },
    end: () => {
      socket.end();
    },
    destroy: () => {
      socket.destroy();
    },
    onConnect: (listener) => {
      socket.on("connect", listener);
    },
    onData: (listener) => {
      socket.on("data", listener);
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
    onClose: (listener) => {
      socket.on("close", listener);
    },
  };
}

/** The row count a herdr `pane.get` result reports, from `pane.scroll.viewport_rows`. */
/**
 * The agent herdr lists in the pane, identified as the sidecar identifies an occurrence: terminal
 * id plus a non-blank session. A malformed listing throws, so a check that could not read refuses.
 */
export function paneOccupantFromAgentList(
  result: Readonly<Record<string, unknown>>,
  paneId: string,
): PaneOccupant | undefined {
  if (!Array.isArray(result.agents)) {
    throw new Error("agent.list agents was not an array, so the pane's occupant cannot be read");
  }
  const listed: unknown = result.agents.find((agent: unknown) => (
    typeof agent === "object" && agent !== null && (agent as Readonly<Record<string, unknown>>).pane_id === paneId
  ));
  if (listed === undefined) {
    return undefined;
  }
  const agent = listed as Readonly<Record<string, unknown>>;
  if (typeof agent.terminal_id !== "string" || agent.terminal_id.length === 0) {
    throw new Error(`agent.list named pane ${paneId} without a terminal id`);
  }
  const session = agent.agent_session;
  const sessionValue = typeof session === "object" && session !== null
    ? (session as Readonly<Record<string, unknown>>).value
    : undefined;
  return {
    terminalId: agent.terminal_id,
    sessionId: typeof sessionValue === "string" && sessionValue.trim().length > 0 ? sessionValue : null,
  };
}

export function paneRowsFromPaneGet(result: Readonly<Record<string, unknown>>): number {
  const pane = result.pane;
  const scroll = typeof pane === "object" && pane !== null
    ? (pane as Readonly<Record<string, unknown>>).scroll
    : undefined;
  const rows = typeof scroll === "object" && scroll !== null
    ? (scroll as Readonly<Record<string, unknown>>).viewport_rows
    : undefined;
  if (typeof rows !== "number" || !Number.isInteger(rows) || rows <= 0) {
    throw new Error("pane.get reported no scroll.viewport_rows, so the resize cannot be confirmed");
  }
  return rows;
}
