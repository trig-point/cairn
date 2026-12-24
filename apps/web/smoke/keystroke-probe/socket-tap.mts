import { createConnection, createServer, type Server, type Socket } from "node:net";
import { rm } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import { daemonCallText, type ProbeEvent } from "./model.mts";

export type SocketTap = Readonly<{
  events: () => ProbeEvent[];
  close: () => Promise<void>;
}>;

type TapMode = "api" | "frames";

type CallRecord = { at: number; repliedAt: number | null; method: string; paneId?: string; text?: string };

/**
 * A byte-transparent unix socket relay in front of a herdr socket. The api mode times each
 * one-request connection the herdr client opens; the frames mode times every chunk the daemon
 * sends an observer, which is where a typed key's echo first exists outside the pane.
 */
export async function startSocketTap(listenPath: string, targetPath: string, mode: TapMode): Promise<SocketTap> {
  const calls: CallRecord[] = [];
  const frames: ProbeEvent[] = [];
  const sockets = new Set<Socket>();
  await rm(listenPath, { force: true });

  const server: Server = createServer((downstream) => {
    const upstream = createConnection({ path: targetPath });
    sockets.add(downstream);
    sockets.add(upstream);
    let pendingRequest = "";
    let call: CallRecord | undefined;

    downstream.on("data", (chunk: Buffer) => {
      if (mode === "api" && call === undefined) {
        pendingRequest += chunk.toString("utf8");
        const lineEnd = pendingRequest.indexOf("\n");
        if (lineEnd >= 0) {
          call = describeCall(pendingRequest.slice(0, lineEnd), performance.now());
          calls.push(call);
        }
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      const receivedAt = performance.now();
      if (mode === "frames") {
        frames.push({ kind: "daemon-frame", at: receivedAt, text: chunk.toString("latin1") });
      } else if (call !== undefined) {
        call.repliedAt ??= receivedAt;
      }
    });
    // pipe carries the half-close, so a reply the daemon ends with is flushed before the relay closes.
    downstream.pipe(upstream);
    upstream.pipe(downstream);
    const forget = (): void => {
      sockets.delete(downstream);
      sockets.delete(upstream);
    };
    downstream.on("close", forget);
    upstream.on("close", forget);
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(listenPath, () => resolveListen());
  });

  return {
    events: () => [
      ...calls.map((call): ProbeEvent => ({ kind: "daemon-call", ...call })),
      ...frames,
    ],
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await rm(listenPath, { force: true });
    },
  };
}

function describeCall(requestLine: string, at: number): CallRecord {
  try {
    const parsed = JSON.parse(requestLine) as { method?: unknown; params?: unknown };
    const method = typeof parsed.method === "string" ? parsed.method : "unparsed";
    const record: CallRecord = { at, repliedAt: null, method };
    const paneId = (parsed.params as { pane_id?: unknown } | undefined)?.pane_id;
    if (typeof paneId === "string") {
      record.paneId = paneId;
    }
    const text = daemonCallText(method, parsed.params);
    if (text !== undefined) {
      record.text = text;
    }
    return record;
  } catch {
    return { at, repliedAt: null, method: "unparsed" };
  }
}
