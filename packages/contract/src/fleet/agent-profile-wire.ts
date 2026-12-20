import { z } from "zod";

export const CLAUDE_PROFILE_BLOCKING_HANDLER = "deny-webfetch";

const MAX_AGENT_PROFILE_REQUEST_BYTES = 4 * 1024;
const MAX_AGENT_PROFILE_REPLY_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 64 * 1024;

const utf8 = new TextEncoder();
const epoch = z.string().uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const hostId = z.string().min(1).max(128);
const path = z.string().max(180).regex(/^(?:AGENTS\.md|skills\/[a-z0-9-]+\/(?:SKILL\.md|references\/[a-z0-9-]+\.md)|workflows\/[a-z0-9-]+\.md|hooks\/[a-z0-9-]+\.json)$/u)
  .refine((value) => value.split("/").every((part) => {
    const name = part.split(".")[0]?.toLowerCase() ?? "";
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/u.test(name);
  }));
const identity = z.strictObject({ hostId, epoch, revision: digest });
export const agentProfileIdentitySchema = identity;
const entry = z.strictObject({ path, sha256: digest });
const harness = z.enum(["claude", "codex"]);
const entries = z.array(entry).max(64).refine((items) => new Set(items.map((item) => item.path.toLowerCase())).size === items.length);
const manifest = z.strictObject({ version: z.literal(1), entries });

export type AgentProfileIdentity = z.infer<typeof identity>;

export function sameAgentProfileIdentity(left: AgentProfileIdentity, right: AgentProfileIdentity): boolean {
  return left.hostId === right.hostId && left.epoch === right.epoch && left.revision === right.revision;
}

const receipt = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), desired: identity, active: identity, harness }),
  z.strictObject({
    status: z.literal("not-ready"), desired: identity, active: identity.optional(), harness,
    reason: z.string().min(1).max(128),
  }),
]).refine((report) => report.status !== "ready" || sameAgentProfileIdentity(report.desired, report.active));

const request = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("desired") }),
  z.strictObject({ operation: z.literal("file"), identity, entry }),
  z.strictObject({ operation: z.literal("receipt"), receipt }),
  z.strictObject({ operation: z.literal("authorize-workspace"), identity }),
]);

const refusal = z.enum(["unavailable", "stale", "not-found", "busy", "invalid-request"]);
const result = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("desired"), identity, manifest }),
  z.strictObject({ outcome: z.literal("no-profile"), hostId, epoch: epoch.nullable() }),
  z.strictObject({
    outcome: z.literal("file"), identity, entry,
    content: z.string().max(MAX_FILE_BYTES)
      .refine((value) => !/[\uD800-\uDFFF]/u.test(value) && utf8.encode(value).byteLength <= MAX_FILE_BYTES),
  }),
  z.strictObject({ outcome: z.literal("receipt"), identity, harness }),
  z.strictObject({ outcome: z.literal("authorize-workspace"), identity }),
  z.strictObject({ outcome: z.literal("refused"), reason: refusal }),
]);

export const agentProfileRequestFrame = z.strictObject({
  type: z.literal("connector.agent-profile.request"), requestId: z.string().min(1).max(128), request,
});
export const agentProfileReplyFrame = z.strictObject({
  type: z.literal("connector.agent-profile.reply"), requestId: z.string().min(1).max(128),
  operation: z.enum(["desired", "file", "receipt", "authorize-workspace"]), result,
}).refine((frame) => {
  const outcome = frame.result.outcome;
  return outcome === "refused" || frame.operation === outcome
    || (frame.operation === "desired" && outcome === "no-profile");
});

export type AgentProfileRequestFrame = z.infer<typeof agentProfileRequestFrame>;
export type AgentProfileReplyFrame = z.infer<typeof agentProfileReplyFrame>;
export type AgentProfileRequest = AgentProfileRequestFrame["request"];
export type AgentProfileResult = AgentProfileReplyFrame["result"];
export type AgentProfileReceipt = z.infer<typeof receipt>;
export type AgentProfileHarness = z.infer<typeof harness>;

export function agentProfileFrameFits(type: AgentProfileRequestFrame["type"] | AgentProfileReplyFrame["type"], text: string): boolean {
  const limit = type === "connector.agent-profile.request" ? MAX_AGENT_PROFILE_REQUEST_BYTES : MAX_AGENT_PROFILE_REPLY_BYTES;
  return utf8.encode(text).byteLength <= limit;
}
