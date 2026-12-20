import { randomUUID } from "node:crypto";
import { isLoopbackBind, serverMessageSchema } from "@cairn/contract";
import { LANE_PROFILE_SUBPROTOCOL, LANE_UPLINK_PATH, MAX_PROFILE_FRAME_BYTES, decodeSocketText, machineSubprotocols, type AgentProfileIdentity } from "@cairn/contract/fleet";
import WebSocket from "ws";

export async function readClaudeResumeApproval(
  uplink: string, secret: string, identity: AgentProfileIdentity, lifetime: AbortSignal,
): Promise<unknown> {
  const url = new URL(LANE_UPLINK_PATH, uplink);
  if (url.protocol !== "wss:" && (url.protocol !== "ws:" || !isLoopbackBind(url.hostname.replace(/^\[|\]$/gu, "")))) {
    throw new Error("Profile lane connections require TLS.");
  }
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
  signal.throwIfAborted();
  const requestId = randomUUID();
  const socket = new WebSocket(url, [...machineSubprotocols(secret), LANE_PROFILE_SUBPROTOCOL], {
    signal, maxPayload: MAX_PROFILE_FRAME_BYTES,
  });
  const aborted = () => socket.terminate();
  signal.addEventListener("abort", aborted, { once: true });
  try {
    return await new Promise<unknown>((resolve, reject) => {
      socket.on("error", reject);
      socket.once("close", () => {
        const reason: unknown = signal.reason;
        reject(signal.aborted && reason instanceof Error ? reason : new Error("Profile host closed the connection."));
      });
      socket.once("open", () => {
        if (socket.protocol !== LANE_PROFILE_SUBPROTOCOL) {
          reject(new Error("Profile commands are unavailable on this host."));
          return;
        }
        socket.send(JSON.stringify({ type: "profile.read", requestId, epoch: identity.epoch, revision: identity.revision }),
          error => { if (error != null) reject(error); });
      });
      socket.once("message", (data) => {
        try {
          signal.throwIfAborted();
          const reply = serverMessageSchema.parse(JSON.parse(decodeSocketText(data)));
          if (reply.type !== "profile.result" || reply.requestId !== requestId) throw new Error("Profile approval is unavailable.");
          resolve(JSON.parse(reply.data));
        } catch (error) { reject(error instanceof Error ? error : new Error("Profile reply could not be verified.")); }
      });
    });
  } finally {
    signal.removeEventListener("abort", aborted);
    socket.close();
  }
}
