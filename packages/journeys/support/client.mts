#!/usr/bin/env node
import WebSocket from "ws";
import { LEASE_RENEW_CAPABILITY, LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX, PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SIDECAR_WEBSOCKET_PATH, parseServerMessage, type ClientMessage, type ServerMessage } from "@cairn/contract";
import { decodeSocketText, LANE_UPLINK_PATH, machineSubprotocols } from "@cairn/contract/fleet";

function tokenSubprotocol(token: string): string {
  return SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(token, "utf8").toString("base64url");
}

export function redactCredentials(value: string, token: string): string {
  return value.replaceAll(token, "[REDACTED]").replaceAll(Buffer.from(token).toString("base64url"), "[REDACTED]")
    .replace(/^.*(?:\badmit\b|authorization|password|secret|token|credential|(?:private|public|api)[-_ ]?key|ssh-(?:rsa|ed25519)|ecdsa-sha2).*$/gimu, "[REDACTED credential line]")
    .replace(/[A-Za-z0-9+/_=-]{32,}/gu, "[REDACTED]");
}

export class PlaneClient {
  readonly messages: ServerMessage[] = [];
  readonly socket: WebSocket;
  private failure: Error | undefined;
  private readonly listeners = new Set<() => void>();
  checkProcesses: (() => void) | undefined;
  readonly signal: AbortSignal;
  private readonly laneSecret: string | undefined;
  private readonly capabilities: string[];
  constructor(address: string, signal: AbortSignal, assertion?: string, options: { laneSecret?: string; origin?: string; token?: string; signIn?: string; capabilities?: string[]; browser?: boolean } = {}) {
    this.signal = signal;
    const { laneSecret } = options;
    this.laneSecret = laneSecret;
    this.capabilities = options.capabilities ?? (laneSecret === undefined ? [LEASE_RENEW_CAPABILITY] : []);
    const endpoint = new URL(laneSecret === undefined ? SIDECAR_WEBSOCKET_PATH : LANE_UPLINK_PATH,
      options.signIn === undefined ? address : options.origin);
    const credential = options.signIn !== undefined ? LOCAL_SIGN_IN_SUBPROTOCOL_PREFIX + options.signIn
      : options.token === undefined ? undefined : tokenSubprotocol(options.token);
    const protocols = laneSecret === undefined ? [SIDECAR_AUTH_SUBPROTOCOL, ...(credential === undefined ? [] : [credential])] : [...machineSubprotocols(laneSecret)];
    this.socket = new WebSocket(endpoint, protocols, { origin: options.origin ?? "http://127.0.0.1", headers: { ...(assertion === undefined ? {} : { "Cf-Access-Jwt-Assertion": assertion }), ...(options.browser === true ? { "Sec-Fetch-Mode": "websocket" } : {}) } });
    this.socket.on("open", () => this.wake());
    this.socket.on("message", (data) => {
      try { this.messages.push(parseServerMessage(JSON.parse(decodeSocketText(data)))); }
      catch (error) { this.failure = error instanceof Error ? error : new Error(String(error)); }
      this.wake();
    });
    this.socket.on("error", (error) => { this.failure = error; this.wake(); });
    this.socket.on("close", (code, reason) => { this.failure ??= new Error(`Plane socket closed: code=${code} reason=${reason.toString("utf8")}`); this.wake(); });
  }
  wake(): void { for (const listener of this.listeners) listener(); }
  private async observe<Value>(read: () => Value | undefined, description: string, signal = this.signal): Promise<Value> {
    return new Promise<Value>((resolve, reject) => {
      const finish = (): void => {
        try {
          signal.throwIfAborted();
          this.check();
          const value = read();
          if (value === undefined) return;
          cleanup();
          resolve(value);
        } catch (error) { cleanup(); reject(new Error(`${description}; ${error instanceof Error ? error.message : String(error)}`, { cause: error })); }
      };
      const cleanup = (): void => { this.listeners.delete(finish); signal.removeEventListener("abort", finish); };
      this.listeners.add(finish);
      signal.addEventListener("abort", finish, { once: true });
      finish();
    });
  }
  async connect(): Promise<void> {
    await this.observe(() => this.socket.readyState === WebSocket.OPEN ? true : undefined, "Sidecar socket never opened");
    this.send({ type: "hello", requestId: "hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: this.capabilities });
    await this.wait((message) => message.type === "hello.ack", "Sidecar hello missing");
    if (this.laneSecret === undefined) this.send({ type: "agent.feed.subscribe", requestId: "feed" });
  }
  send(message: ClientMessage, signal = this.signal): void { this.check(); signal.throwIfAborted(); this.socket.send(JSON.stringify(message)); }
  check(): void { this.checkProcesses?.(); if (this.failure !== undefined) throw this.failure; }
  async wait(predicate: (message: ServerMessage) => boolean, description: string, signal = this.signal): Promise<ServerMessage> {
    return this.observe(() => this.messages.find(predicate), description, signal);
  }
  close(): void { this.socket.terminate(); }
}
