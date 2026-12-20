import { z } from "zod";

const nodeId = z.string().min(1);
const member = z.strictObject({
  nodeId,
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  controlIncarnation: z.uuid(),
});

const requestSchema = z.strictObject({ version: z.literal(1), peerNodeId: nodeId });
const replySchema = z.discriminatedUnion("status", [
  z.strictObject({ version: z.literal(1), status: z.literal("unavailable") }),
  z.strictObject({ version: z.literal(1), status: z.literal("current"), members: z.tuple([member, member]) }),
]);
type SignInPairMember = Readonly<z.infer<typeof member>>;
export type SignInPairRequest = Readonly<z.infer<typeof requestSchema>>;
export type CurrentSignInPair = Readonly<{
  version: 1;
  status: "current";
  members: readonly [SignInPairMember, SignInPairMember];
}>;
export type SignInPairReply = CurrentSignInPair | Readonly<{
  version: 1;
  status: "unavailable";
}>;
export const SIGN_IN_PAIR_MAX_AGE_MS = 4_000;

export function parseSignInPairRequest(value: unknown): SignInPairRequest | undefined {
  const result = requestSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

export function parseSignInPairReply(value: unknown): SignInPairReply | undefined {
  const result = replySchema.safeParse(value);
  if (!result.success) return undefined;
  const reply = result.data;
  return reply.status === "current" && reply.members[0].nodeId === reply.members[1].nodeId ? undefined : reply;
}
