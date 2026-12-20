import { parseConnectorFrame, parseSidecarFrame, type ConnectorRevokeSelfReplyFrame } from "./uplink-wire.ts";
import type { InstallLockHolder } from "./install-lock-holder.ts";

export const SELF_REVOKE_DEADLINE_MS = 30_000;
export const SELF_REVOKE_RECOVERY_MS = 60_000;
export const SELF_REVOKE_WAIT_MS = SELF_REVOKE_DEADLINE_MS + SELF_REVOKE_RECOVERY_MS;
export const SELF_REVOKE_REQUEST_HEADER = "x-cairn-self-revoke-request";
export const SELF_REVOKE_RECEIPT_HEADER = "x-cairn-self-revoke-receipt";
export type SelfRevokeLocalRequest = Readonly<{ requestId: string; deadline: number }>;
export type SelfRevokeLocalAnswer = ConnectorRevokeSelfReplyFrame & Readonly<{ source: "host" | "local" }>;
export type SelfRevokeReceipt = Omit<ConnectorRevokeSelfReplyFrame, "result"> & Readonly<{
  result: Extract<ConnectorRevokeSelfReplyFrame["result"], { kind: "committed" }>;
}>;

export function parseSelfRevokeReceipt(header: string | string[] | undefined): SelfRevokeReceipt | undefined {
  if (typeof header !== "string") return undefined;
  try {
    const frame = parseSidecarFrame(decodeURIComponent(header));
    if (frame.type === "connector.revoke.self.reply" && frame.result.kind === "committed") {
      return { ...frame, result: frame.result };
    }
  } catch { return undefined; }
  return undefined;
}

// The context and canonical fields bind the proof to this operation and its refusal source.
export function selfRevokeProofText(reply: SelfRevokeLocalAnswer, holder?: InstallLockHolder): string {
  const result = reply.result;
  const fields: (string | number)[] = result.kind === "committed" ? [result.kind, result.generation] : result.kind === "refused" ? [result.kind, result.reason] : [result.kind];
  if (holder !== undefined) fields.push(holder.pid, holder.command, holder.acquiredAt);
  return JSON.stringify(["cairn.member-self-revoke.reply.v1", reply.requestId, reply.source, fields]);
}

export function parseSelfRevokeLocalRequest(text: string, now: number): SelfRevokeLocalRequest {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid revocation request");
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || !Number.isSafeInteger(record.deadline)
    || typeof record.deadline !== "number" || record.deadline <= now || record.deadline > now + SELF_REVOKE_DEADLINE_MS) throw new Error("Invalid revocation deadline");
  const frame = parseConnectorFrame(JSON.stringify({ type: "connector.revoke.self", requestId: record.requestId }));
  if (frame.type !== "connector.revoke.self") throw new Error("Invalid revocation request");
  return { requestId: frame.requestId, deadline: record.deadline };
}
