import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import { JOIN_CLOSE, JOIN_LABEL_SUBPROTOCOL, JOIN_PROGRESS_SUBPROTOCOL, MACHINE_TOKEN_SUBPROTOCOL_PREFIX, connectorJoinSchema, decodeSocketText, type JoinCloseName } from "@cairn/contract/fleet";
import { machineSecretHash, type MachineCredentialVerifier } from "./registry.ts";
import { PendingJoinStore, type JoinClock } from "./pending-joins.ts";

export class JoinTokenBucket {
  private tokens = 10;
  private last: number;
  private readonly clock: JoinClock;
  public constructor(clock: JoinClock) { this.clock = clock; this.last = clock.now(); }
  public take(): boolean {
    const now = this.clock.now();
    this.tokens = Math.min(10, this.tokens + Math.max(0, now - this.last) / 500);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

type JoinServerOptions = Readonly<{
  verifier: MachineCredentialVerifier;
  store: PendingJoinStore;
  bucket?: Pick<JoinTokenBucket, "take">;
  responses: Readonly<{ denied: string; revoked: string; unavailable: string }>;
}>;

export class JoinServer {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 4_096,
    handleProtocols: (protocols) => protocols.has(SIDECAR_AUTH_SUBPROTOCOL)
      ? [JOIN_LABEL_SUBPROTOCOL, JOIN_PROGRESS_SUBPROTOCOL].find(protocol => protocols.has(protocol)) ?? SIDECAR_AUTH_SUBPROTOCOL
      : false });
  private readonly rawPeers = new Map<Duplex, () => void>();
  private readonly accepted = new Set<Duplex>();
  private readonly peersGone = new Set<Promise<void>>();
  private readonly bucket: Pick<JoinTokenBucket, "take">;
  private readonly stopExpiry: () => void;
  private admitting = true;
  private closed: Promise<void> | undefined;
  private readonly options: JoinServerOptions;

  public constructor(options: JoinServerOptions) {
    this.options = options;
    this.bucket = options.bucket ?? new JoinTokenBucket(options.store.clock);
    this.stopExpiry = options.store.startExpiry();
  }

  public upgrade(request: IncomingMessage, raw: Duplex, head: Buffer): void {
    const gone = new Promise<void>((resolve) => raw.once("close", resolve));
    this.peersGone.add(gone);
    void gone.then(() => this.peersGone.delete(gone));
    const cancel = this.options.store.clock.timer(() => raw.destroy(), 2_000);
    this.rawPeers.set(raw, cancel);
    raw.once("close", () => { cancel(); this.rawPeers.delete(raw); });
    raw.on("error", () => raw.destroy());
    const refuse = (reason: keyof JoinServerOptions["responses"]): void => {
      this.options.store.refuse(reason);
      raw.end(this.options.responses[reason]);
    };
    try {
      if (!this.admitting || this.options.verifier.availability() !== "available") { refuse("unavailable"); return; }
      if (this.accepted.size >= 16) { refuse("unavailable"); return; }
      if (!this.bucket.take()) { refuse("unavailable"); return; }
      const secret = joinCredential(request);
      if (secret === undefined) { refuse("denied"); return; }
      const hash = machineSecretHash(secret);
      const admission = this.options.verifier.resolveHash(hash);
      if (admission.kind === "revoked") { refuse("revoked"); return; }
      if (admission.kind === "unavailable") { refuse("unavailable"); return; }
      this.server.handleUpgrade(request, raw, head, (socket) => {
        if (!this.admitting || this.accepted.size >= 16) { raw.destroy(); return; }
        this.accepted.add(raw);
        raw.once("close", () => this.accepted.delete(raw));
        this.accept(socket, raw, hash, admission.kind === "admitted", secret);
        cancel();
        this.rawPeers.delete(raw);
      });
    } catch {
      this.options.store.refuse("upgrade-error");
      refuse("unavailable");
    }
  }

  public stopAdmitting(): void {
    this.admitting = false;
    this.stopExpiry();
    for (const peer of this.rawPeers.keys()) peer.destroy();
    for (const peer of this.accepted) peer.destroy();
    this.closed ??= new Promise((resolve) => this.server.close(() => resolve()));
  }
  public async whenQuiet(): Promise<void> { await this.closed; await Promise.all(this.peersGone); }
  public terminate(): void {
    this.stopAdmitting();
    for (const client of this.server.clients) client.terminate();
  }

  private accept(socket: WebSocket, raw: Duplex, hash: string, admitted: boolean, secret: string): void {
    const clock = this.options.store.clock;
    const cancelLifetime = clock.timer(() => raw.destroy(), 3_000);
    let cancelClose: (() => void) | undefined;
    let frames = 0;
    let failed = false;
    let settled = false;
    const originalClose = socket.close.bind(socket);
    // ws calls this method for a received CLOSE and receiver errors too, before its close event.
    socket.close = (code, reason): void => {
      cancelClose ??= clock.timer(() => raw.destroy(), 1_000);
      originalClose(code, reason);
    };
    const close = (name: JoinCloseName): void => {
      if (settled || failed) return;
      settled = true;
      this.options.store.refuse(name);
      const outcome = JOIN_CLOSE[name];
      socket.close(outcome.code, outcome.reason);
      socket.resume();
    };
    const cancelFirst = clock.timer(() => close("join-refused"), 2_000);
    raw.once("close", () => { failed = true; cancelFirst(); cancelLifetime(); cancelClose?.(); });
    socket.on("error", () => { failed = true; this.options.store.refuse("transport-error"); });
    socket.on("message", (data, binary) => {
      if (settled || failed) return;
      frames += 1;
      if (frames > 1) return;
      cancelFirst();
      let frame;
      try { frame = binary ? undefined : connectorJoinSchema.safeParse(JSON.parse(decodeSocketText(data))); }
      catch { close("join-refused"); return; }
      if (frame === undefined || !frame.success) { close("join-refused"); return; }
      socket.pause();
      void this.options.store.submit(hash, frame.data, () => !settled && !failed && frames === 1 && socket.readyState === socket.OPEN)
        .then((outcome) => {
          if (outcome.kind === "approved") void this.options.store.admit(outcome.request.requestId, secret)
            .catch(() => this.options.store.refuse("admission-error"));
          if (settled || failed || socket.readyState !== socket.OPEN) return;
          if (outcome.kind !== "pending" && outcome.kind !== "approved") { close(outcome.kind); return; }
          settled = true;
          // Old members parse this response strictly; only negotiated peers receive phases.
          socket.send(JSON.stringify({ type: "connector.join.pending", requestId: outcome.request.requestId,
            comparisonValue: outcome.request.comparisonValue,
            ...(socket.protocol !== SIDECAR_AUTH_SUBPROTOCOL && outcome.phase !== undefined ? { phase: outcome.phase } : {}) }));
          socket.close(1000);
          socket.resume();
        }).catch(() => { this.options.store.refuse("submit-error"); close("join-refused"); });
    });
    if (admitted) close("already-admitted");
  }
}

function joinCredential(request: IncomingMessage): string | undefined {
  const header = request.headers["sec-websocket-protocol"];
  if (request.headers.authorization !== undefined || typeof header !== "string" || Buffer.byteLength(header) > 1_024) return undefined;
  const protocols = header.split(",").map((protocol) => protocol.trim());
  if (protocols.filter((protocol) => protocol === SIDECAR_AUTH_SUBPROTOCOL).length !== 1) return undefined;
  const tokens = protocols.filter((protocol) => protocol.startsWith(MACHINE_TOKEN_SUBPROTOCOL_PREFIX));
  const token = tokens[0];
  if (tokens.length !== 1 || token === undefined) return undefined;
  const encoded = token.slice(MACHINE_TOKEN_SUBPROTOCOL_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded || bytes.byteLength < 16) return undefined;
  try {
    const secret = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u.test(secret) ? undefined : secret;
  } catch { return undefined; }
}
