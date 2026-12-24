import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";

import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN } from "@cairn/contract";

import type { InputRoute, ProbeEvent } from "./model.mts";

type ProbeSocket = {
  readonly readyState: number;
  on(event: "message", listener: (data: Buffer) => void): void;
  once(event: "open" | "close", listener: () => void): void;
  once(event: "error", listener: (error: Error) => void): void;
  send(data: string): void;
  close(): void;
};

type SocketConstructor = new (
  url: string,
  protocols: string[],
  options: { headers: Record<string, string> },
) => ProbeSocket;

// The web app does not depend on ws; the sidecar package does, so load it from there.
const sidecarRequire = createRequire(resolve(import.meta.dirname, "../../../../packages/sidecar/package.json"));
const WebSocketClass = sidecarRequire("ws") as SocketConstructor;

const AUTH_SUBPROTOCOL = "cairn-auth-v1";
const TOKEN_SUBPROTOCOL_PREFIX = "cairn-token.";

export type PlaneConnection = Readonly<{
  url: string;
  origin: string;
  token: string | undefined;
  headers: Readonly<Record<string, string>>;
}>;

export type AgentTarget = Readonly<{ nodeId: string; sessionId: string; paneId: string }>;

type ServerMessage = Record<string, unknown> & { type?: unknown; requestId?: unknown };

export function helloFrame(requestId: string) {
  return { type: "hello", requestId, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] as string[] } as const;
}

type Waiter = Readonly<{
  matches: (message: ServerMessage) => boolean;
  settle: (message: ServerMessage) => void;
}>;

class MessageStream {
  readonly #waiters = new Set<Waiter>();

  public deliver(message: ServerMessage): void {
    for (const waiter of [...this.#waiters]) {
      if (waiter.matches(message)) {
        this.#waiters.delete(waiter);
        waiter.settle(message);
      }
    }
  }

  public next(description: string, matches: (message: ServerMessage) => boolean, timeoutMs: number): Promise<ServerMessage> {
    return new Promise<ServerMessage>((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        rejectMessage(new Error(`timed out after ${String(timeoutMs)} ms waiting for ${description}`));
      }, timeoutMs);
      const waiter: Waiter = {
        matches,
        settle: (message) => {
          clearTimeout(timer);
          resolveMessage(message);
        },
      };
      this.#waiters.add(waiter);
    });
  }
}

async function openSocket(connection: PlaneConnection, stream: MessageStream, onMessage: (message: ServerMessage, at: number) => void): Promise<ProbeSocket> {
  const protocols = [AUTH_SUBPROTOCOL];
  if (connection.token !== undefined) {
    protocols.push(`${TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(connection.token, "utf8").toString("base64url")}`);
  }
  const socket = new WebSocketClass(connection.url, protocols, {
    headers: { ...connection.headers, Origin: connection.origin },
  });
  socket.on("message", (data) => {
    const at = performance.now();
    const message = JSON.parse(data.toString("utf8")) as ServerMessage;
    onMessage(message, at);
    stream.deliver(message);
  });
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.once("open", () => resolveOpen());
    socket.once("error", (error) => rejectOpen(new Error(`socket to ${connection.url} failed: ${error.message}`)));
  });
  const requestId = `probe-hello-${randomUUID()}`;
  const ack = stream.next("hello.ack", (message) => message.requestId === requestId, 10_000);
  socket.send(JSON.stringify(helloFrame(requestId)));
  const reply = await ack;
  if (reply.type !== "hello.ack") {
    throw new Error(`hello refused: ${JSON.stringify(reply)}`);
  }
  return socket;
}

function decodePaneData(message: ServerMessage): string {
  return typeof message.data === "string" ? Buffer.from(message.data, "base64").toString("utf8") : "";
}

/**
 * A browser's two sockets to a sidecar: the feed socket that claims the lease and sends input,
 * and the pane socket that receives frames. It records when each send left and when each ack and
 * frame arrived, on the same clock as the socket taps.
 */
export class PlaneClient {
  readonly #events: ProbeEvent[] = [];
  readonly #feedStream = new MessageStream();
  readonly #paneStream = new MessageStream();
  readonly #agents = new Map<string, ServerMessage>();
  #feed: ProbeSocket | undefined;
  #pane: ProbeSocket | undefined;

  public async open(connection: PlaneConnection): Promise<void> {
    this.#feed = await openSocket(connection, this.#feedStream, (message, at) => this.#onFeedMessage(message, at));
    this.#pane = await openSocket(connection, this.#paneStream, (message, at) => this.#onPaneMessage(message, at));
    const requestId = `probe-feed-${randomUUID()}`;
    this.#feed.send(JSON.stringify({ type: "agent.feed.subscribe", requestId }));
  }

  public events(): ProbeEvent[] {
    return [...this.#events];
  }

  public agentNames(): string[] {
    return [...this.#agents.keys()];
  }

  public async waitForAgent(name: string, timeoutMs: number): Promise<AgentTarget> {
    const ready = (message: ServerMessage): boolean => (
      message.type === "agent.state"
      && (message.name === name || message.agentName === name)
      && typeof message.sessionId === "string"
      && typeof message.nodeId === "string"
      && (message.state === "waiting" || message.state === "question")
    );
    const known = [...this.#agents.values()].find(ready);
    const state = known ?? await this.#feedStream.next(`agent ${name} at a prompt with a session`, ready, timeoutMs);
    return { nodeId: String(state.nodeId), sessionId: String(state.sessionId), paneId: String(state.paneId) };
  }

  public async claimLease(target: AgentTarget): Promise<number> {
    const requestId = `probe-lease-${randomUUID()}`;
    const reply = this.#feedStream.next("lease reply", (message) => message.requestId === requestId, 10_000);
    this.#requireFeed().send(JSON.stringify({ type: "lease.claim", requestId, nodeId: target.nodeId, sessionId: target.sessionId }));
    const granted = await reply;
    if (granted.type !== "lease.granted" || typeof granted.epoch !== "number") {
      throw new Error(`lease refused: ${JSON.stringify(granted)}`);
    }
    return granted.epoch;
  }

  public async attach(target: AgentTarget): Promise<void> {
    const requestId = `probe-attach-${randomUUID()}`;
    const snapshot = this.#paneStream.next(
      "pane.snapshot",
      (message) => message.type === "pane.snapshot" || (message.type === "error" && message.requestId === requestId),
      15_000,
    );
    this.#requirePane().send(JSON.stringify({
      type: "pane.attach",
      requestId,
      nodeId: target.nodeId,
      paneId: target.paneId,
      sessionId: target.sessionId,
    }));
    const reply = await snapshot;
    if (reply.type !== "pane.snapshot") {
      throw new Error(`attach refused: ${JSON.stringify(reply)}`);
    }
  }

  /** Sends one key and returns its request id; the send time is taken just before the write. */
  public send(target: AgentTarget, epoch: number, route: InputRoute, trial: number, text: string): string {
    const requestId = `probe-${route}-${String(trial)}-${randomUUID()}`;
    const type = route === "keys" ? "session.keys" : "session.input";
    const flag = route === "keystroke" ? { terminalKeystroke: true } : {};
    const payload = JSON.stringify({ type, requestId, nodeId: target.nodeId, sessionId: target.sessionId, epoch, data: text, ...flag });
    this.#events.push({ kind: "client-send", at: performance.now(), trial, route, text, requestId });
    this.#requireFeed().send(payload);
    return requestId;
  }

  public sendUnrecorded(target: AgentTarget, epoch: number, data: string): void {
    this.#requireFeed().send(JSON.stringify({
      type: "session.keys",
      requestId: `probe-clear-${randomUUID()}`,
      nodeId: target.nodeId,
      sessionId: target.sessionId,
      epoch,
      data,
    }));
  }

  public async waitForAck(requestId: string, timeoutMs: number): Promise<ServerMessage> {
    const recorded = this.#events.find((event) => event.kind === "client-ack" && event.requestId === requestId);
    if (recorded !== undefined) {
      return { requestId };
    }
    return this.#feedStream.next(`ack for ${requestId}`, (message) => message.requestId === requestId, timeoutMs);
  }

  public async waitForEcho(text: string, sentAt: number, timeoutMs: number): Promise<void> {
    const seen = this.#events.some((event) => event.kind === "client-frame" && event.at >= sentAt && event.text.includes(text));
    if (seen) {
      return;
    }
    await this.#paneStream.next(
      `echo of ${JSON.stringify(text)}`,
      (message) => message.type === "pane.output" && decodePaneData(message).includes(text),
      timeoutMs,
    );
  }

  public close(): void {
    this.#feed?.close();
    this.#pane?.close();
  }

  #onFeedMessage(message: ServerMessage, at: number): void {
    if (message.type === "agent.state" && typeof message.name === "string") {
      this.#agents.set(message.name, message);
    }
    const requestId = message.requestId;
    if (typeof requestId !== "string" || !requestId.startsWith("probe-")) {
      return;
    }
    if (message.type === "input.accepted" || message.type === "keys.accepted") {
      this.#events.push({ kind: "client-ack", at, requestId, outcome: "accepted" });
    } else if (message.type === "error") {
      this.#events.push({ kind: "client-ack", at, requestId, outcome: "error", code: String(message.code), detail: String(message.message) });
    }
  }

  #onPaneMessage(message: ServerMessage, at: number): void {
    if (message.type === "pane.output" && typeof message.sequence === "number") {
      this.#events.push({ kind: "client-frame", at, sequence: message.sequence, text: decodePaneData(message) });
    }
  }

  #requireFeed(): ProbeSocket {
    if (this.#feed === undefined) {
      throw new Error("feed socket is not open");
    }
    return this.#feed;
  }

  #requirePane(): ProbeSocket {
    if (this.#pane === undefined) {
      throw new Error("pane socket is not open");
    }
    return this.#pane;
  }
}
