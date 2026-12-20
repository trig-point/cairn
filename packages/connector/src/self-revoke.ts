import { createServer, type Socket } from "node:net";
import { createHmac } from "node:crypto";
import { SELF_REVOKE_DEADLINE_MS, SELF_REVOKE_RECOVERY_MS, parseSelfRevokeLocalRequest, selfRevokeProofText, serializeFrame, type ConnectorRevokeSelfReplyFrame, type SelfRevokeLocalRequest, type SelfRevokeLocalAnswer, type SelfRevokeReceipt } from "@cairn/contract/fleet";
import { closeServer, listenOwnerOnly, prepareOwnerOnlySocket } from "./local-socket.ts";
import type { UplinkTimer } from "./uplink/socket.ts";

type Link = Readonly<{ sendChecked(text: string): boolean }>;
const systemTimer: UplinkTimer = {
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};
type Result = ConnectorRevokeSelfReplyFrame["result"];

export class SelfRevokeRequester {
  private pending: { requestId: string; deadline: number; advertisedBudgetMs: number; link: Link | undefined; settle: (result: Result, source?: "host" | "local") => void } | undefined;
  private readonly ready: () => Link | undefined;
  private readonly timer: UplinkTimer;
  private readonly now: () => number;
  public constructor(ready: () => Link | undefined, timer: UplinkTimer = systemTimer, now: () => number = Date.now) {
    this.ready = ready; this.timer = timer; this.now = now;
  }

  public request(request: SelfRevokeLocalRequest): Promise<SelfRevokeLocalAnswer> {
    const answer = (result: Result, source: "host" | "local" = "local"): SelfRevokeLocalAnswer => ({ type: "connector.revoke.self.reply", requestId: request.requestId, result, source });
    if (this.pending !== undefined) return Promise.resolve(answer({ kind: "refused", reason: "duplicate-request" }));
    const link = this.ready();
    const remaining = request.deadline - this.now();
    if (link === undefined || remaining <= 0 || remaining > SELF_REVOKE_DEADLINE_MS) return Promise.resolve(answer({ kind: "unconfirmed" }));
    return new Promise((resolveReply) => {
      let settled = false;
      const handle = this.timer.setTimeout(() => settle({ kind: "unconfirmed" }), remaining + SELF_REVOKE_RECOVERY_MS);
      const settle = (result: Result, source: "host" | "local" = "local") => {
        if (settled) return;
        settled = true;
        this.pending = undefined;
        this.timer.clearTimeout(handle);
        resolveReply(answer(result, source));
      };
      this.pending = { requestId: request.requestId, deadline: request.deadline, advertisedBudgetMs: remaining, link, settle };
      try {
        if (!link.sendChecked(serializeFrame({ type: "connector.revoke.self", requestId: request.requestId, budgetMs: remaining }))) settle({ kind: "unconfirmed" });
      } catch { settle({ kind: "unconfirmed" }); }
    });
  }

  public reply(frame: ConnectorRevokeSelfReplyFrame, link: Link): void {
    const pending = this.pending;
    if (pending?.link !== link || pending.requestId !== frame.requestId) return;
    const deadline = pending.deadline + (frame.result.kind === "committed" ? SELF_REVOKE_RECOVERY_MS : 0);
    pending.settle(this.now() < deadline ? frame.result : { kind: "unconfirmed" }, "host");
  }

  public linkGone(link: Link): void {
    if (this.pending?.link === link) this.pending.link = undefined;
  }

  public get pendingRequestId(): string | undefined {
    return this.remainingBudgetMs === undefined ? undefined : this.pending?.requestId;
  }

  public get remainingBudgetMs(): number | undefined {
    if (this.pending === undefined) return undefined;
    const remaining = this.pending.deadline - this.now();
    if (remaining > 0) return remaining;
    const recoveryRemaining = remaining + SELF_REVOKE_RECOVERY_MS;
    return recoveryRemaining > 0 ? Math.min(recoveryRemaining, this.pending.advertisedBudgetMs) : undefined;
  }

  public receipt(receipt: SelfRevokeReceipt): void {
    const pending = this.pending;
    if (pending !== undefined && pending.link === undefined && this.now() < pending.deadline + SELF_REVOKE_RECOVERY_MS && pending.requestId === receipt.requestId) {
      pending.settle(receipt.result, "host");
    }
  }

  public stop(): void {
    this.pending?.settle({ kind: "unconfirmed" });
  }
}

export async function startSelfRevokeListener(socketPath: string, secret: string, relay: (request: SelfRevokeLocalRequest) => Promise<SelfRevokeLocalAnswer>) {
  await prepareOwnerOnlySocket(socketPath, "self-revoke");
  const clients = new Set<Socket>();
  const idle = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (clients.size > 0) { socket.destroy(); return; }
    clients.add(socket);
    idle.add(socket);
    let bytes = Buffer.alloc(0);
    let requested = false;
    let deadline = setTimeout(() => socket.destroy(), SELF_REVOKE_DEADLINE_MS);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { clearTimeout(deadline); clients.delete(socket); idle.delete(socket); });
    socket.on("end", () => { if (!requested) socket.destroy(); });
    socket.on("data", (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 1024) { socket.destroy(); return; }
      const newline = bytes.indexOf(10);
      if (newline < 0) return;
      socket.pause();
      try {
        if (bytes.subarray(newline + 1).toString().trim() !== "") throw new Error("Multiple requests");
        const request = parseSelfRevokeLocalRequest(bytes.subarray(0, newline).toString(), Date.now());
        requested = true;
        idle.delete(socket);
        clearTimeout(deadline);
        deadline = setTimeout(() => socket.destroy(), request.deadline + SELF_REVOKE_RECOVERY_MS - Date.now());
        void relay(request).then((reply) => {
          const proof = createHmac("sha256", secret).update(selfRevokeProofText(reply)).digest("hex");
          const holder = reply.result.kind === "refused" ? reply.result.holder : undefined;
          // Older CLIs still verify the base proof.
          const holderProof = holder === undefined ? undefined : createHmac("sha256", secret).update(selfRevokeProofText(reply, holder)).digest("hex");
          socket.end(`${JSON.stringify({ ...reply, proof, holderProof })}\n`, () => socket.destroy());
        }, () => socket.destroy());
      } catch { socket.destroy(); }
    });
  });
  await listenOwnerOnly(server, socketPath);
  return { close: () => {
    for (const socket of idle) socket.destroy();
    return closeServer(server);
  } };
}
