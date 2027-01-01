import { GEMINI_GATEWAY_ROUTE_LABEL } from "./launch-route.ts";
import { z as schema } from "zod";
import { directorForLegacyPeer } from "../agent-role.ts";
import { agentSpawnSchema, agentSpawnedSchema, agentSpawnManagedSchema, agentSpawnPlacementSchema } from "../generated/validators.ts";
import { agentProfileIdentitySchema, type AgentProfileIdentity } from "./agent-profile-wire.ts";
import { isLaneTicketKey } from "./lane-ticket.ts";

export const MAX_SPAWN_RELAY_BYTES = 512 * 1024;
export const SPAWN_RELAY_TIMEOUT_MS = 180_000;
export const PROFILE_SPAWN_REFUSALS = ["profile-missing", "profile-malformed", "profile-unsupported", "profile-unverified"] as const;
export type ProfileSpawnRefusal = typeof PROFILE_SPAWN_REFUSALS[number];
export function isProfileSpawnRefusal(value: unknown): value is ProfileSpawnRefusal {
  return PROFILE_SPAWN_REFUSALS.some(code => code === value);
}

export type SpawnProfile = Readonly<{ identity?: AgentProfileIdentity | "malformed" | undefined }>;
const spawnProfileSchema = schema.strictObject({
  identity: schema.union([agentProfileIdentitySchema, schema.literal("malformed")]).catch("malformed").optional(),
}).catch({ identity: "malformed" });

export function parseSpawnProfile(value: unknown): SpawnProfile {
  return spawnProfileSchema.parse(value);
}

export function spawnProfileRefusal(profile: SpawnProfile): "profile-missing" | "profile-malformed" | undefined {
  if (profile.identity === undefined) return "profile-missing";
  return profile.identity === "malformed" ? "profile-malformed" : undefined;
}

const identifier = schema.string().min(1).max(1024);
const STARTUP_REASON_CODES = ["claude-auto-default", "folder-trust", "custom-api-key", "hooks-review", "claude-onboarding", "claude-theme-selection", "claude-login", "claude-welcome", "agent-command-not-found", "shell-prompt", "codex-sign-in", "startup-unrecognized", "pane-read-unavailable"] as const;
const DELIVERY_REASON_CODES = ["brief-in-composer", "start-not-observed"] as const;
export type SpawnStartupReason = typeof STARTUP_REASON_CODES[number];
/** Startup screens only a person can answer. A new pane shows a shell prompt before the agent draws, so shell-prompt is not one. */
export const SPAWN_PERSON_GATE_REASONS = ["claude-auto-default", "hooks-review", "folder-trust", "custom-api-key", "codex-sign-in", "claude-login", "claude-theme-selection", "claude-onboarding", "claude-welcome"] as const satisfies readonly SpawnStartupReason[];
const payloadSchema = agentSpawnSchema.omit({ type: true, requestId: true, parentNodeId: true, parentAgentId: true, setupCheck: true, paidKey: true }).extend({
  startOnly: schema.never().optional(),
  kind: schema.enum(["claude", "codex"]),
  parentName: identifier.optional(),
  parentNode: identifier.refine(value => value.trim().length > 0).optional(),
  ticket: schema.string().refine(isLaneTicketKey).optional(),
  oneShot: schema.boolean(),
  /** The director starts an orchestrator. The host takes it only from the named director's pane. */
  orchestrator: schema.literal(true).optional(),
  profile: spawnProfileSchema.optional(),
  /** The pane the start was run in, on the requesting machine. An unusable value is dropped, never refused. */
  senderPane: identifier.optional().catch(undefined),
  firstPrompt: schema.string().refine(value => value.trim().length > 0 && Buffer.byteLength(value) < 64 * 1024),
}).strict();
const musePayloadSchema = payloadSchema.extend({ kind: schema.literal("muse"), profile: schema.null() });
const geminiPayloadSchema = payloadSchema.extend({ kind: schema.literal("gemini"), profile: schema.null() });
export const managedRouteSchema = agentSpawnPlacementSchema.shape.offer.unwrap().shape.route.strict();
export type ManagedRoute = schema.infer<typeof managedRouteSchema>;
const nativeGeminiRouteSchema = managedRouteSchema.extend({ label: schema.literal("Own login"), native: schema.literal("gemini") });
const profiledRouteSchema = managedRouteSchema.omit({ native: true });
const geminiGatewayRouteSchema = profiledRouteSchema.extend({ label: schema.literal(GEMINI_GATEWAY_ROUTE_LABEL) });
const museGatewayRouteSchema = profiledRouteSchema.extend({ label: schema.literal("Muse gateway") });
export const managedRoutesSchema = schema.strictObject({
  claude: profiledRouteSchema.optional(), codex: profiledRouteSchema.optional(),
  muse: museGatewayRouteSchema.optional(), gemini: schema.union([nativeGeminiRouteSchema, geminiGatewayRouteSchema]).optional(),
});
export type ManagedRoutes = schema.infer<typeof managedRoutesSchema>;
export type NativeGeminiRoute = schema.infer<typeof nativeGeminiRouteSchema>;
export function isNativeGeminiRoute(route: ManagedRoute | undefined): route is NativeGeminiRoute {
  return route?.native === "gemini" && route.label === "Own login";
}
export function sameManagedRoute(first: ManagedRoute | undefined, second: ManagedRoute): boolean {
  return first?.revision === second.revision && first.label === second.label && first.native === second.native;
}
const resumeOfferProof = schema.string().regex(/^[0-9a-f]{64}$/u);
type ManagedOffer = NonNullable<schema.infer<typeof agentSpawnPlacementSchema>["offer"]>;
function matchesRoute(kind: string, offer: ManagedOffer): boolean {
  if (kind === "muse") return offer.kind === "muse" && museGatewayRouteSchema.safeParse(offer.route).success;
  if (kind === "gemini") return offer.kind === "gemini"
    && (isNativeGeminiRoute(offer.route) || geminiGatewayRouteSchema.safeParse(offer.route).success);
  return offer.kind !== "muse" && offer.kind !== "gemini" && offer.route.native === undefined;
}
function validLaunch(value: {
  kind: string;
  resumeSessionId?: string | undefined;
  parentName?: string | undefined;
  parentNode?: string | undefined;
  profile?: SpawnProfile | null | undefined;
  placement?: { mode: string; confirmation?: ManagedOffer | undefined };
  resumeOfferProof?: string | undefined;
}): boolean {
  const { placement } = value;
  if (value.parentNode !== undefined && (value.resumeSessionId === undefined || value.parentName === undefined)) return false;
  if (placement?.confirmation !== undefined && !matchesRoute(value.kind, placement.confirmation)) return false;
  if (value.resumeSessionId === undefined) return value.resumeOfferProof === undefined;
  const validResumeKind = (value.kind === "codex" || value.kind === "claude") && value.profile === undefined
    || value.kind === "gemini" && value.profile === null;
  if (!validResumeKind) return false;
  if (placement === undefined) return true;
  if (placement.mode !== "explicit") return false;
  return (placement.confirmation === undefined) === (value.resumeOfferProof === undefined);
}
const managedFields = {
  placement: agentSpawnManagedSchema.shape.placement,
  resumeOfferProof: resumeOfferProof.optional(),
  // An unusable ticket is dropped, never refused: the lane then reads Ticket unknown.
  ticket: schema.string().refine(isLaneTicketKey).optional().catch(undefined),
};
const managedPayloadSchema = payloadSchema.omit({ nodeId: true }).extend(managedFields);
const managedMusePayloadSchema = musePayloadSchema.omit({ nodeId: true }).extend(managedFields);
const managedGeminiPayloadSchema = geminiPayloadSchema.omit({ nodeId: true }).extend(managedFields);
const relayFields = { relay: schema.literal(1) };
const startOnlyPayloadSchema = schema.strictObject({
  ...agentSpawnSchema.pick({ nodeId: true, name: true, workingDirectory: true }).shape,
  startOnly: schema.literal(true),
  kind: payloadSchema.shape.kind,
  oneShot: schema.literal(false),
  deadlineAt: schema.number().int().positive().optional(),
});
const startOnlyRelaySchema = startOnlyPayloadSchema.extend({ ...relayFields, requestId: identifier });
const promptRelaySchema = schema.union([
  payloadSchema.extend(relayFields).strict(), musePayloadSchema.extend(relayFields).strict(),
  geminiPayloadSchema.extend(relayFields).strict(),
  managedPayloadSchema.extend(relayFields).strict(), managedMusePayloadSchema.extend(relayFields).strict(),
  managedGeminiPayloadSchema.extend(relayFields).strict(),
]).refine(validLaunch);
const requestSchema = schema.union([startOnlyRelaySchema, promptRelaySchema]);
const startedFacts = schema.object({ nodeId: identifier, agentId: identifier, occurrenceId: identifier, paneId: identifier, trustSeeded: agentSpawnedSchema.shape.trustSeeded, route: agentSpawnedSchema.shape.route,
  ownCopy: agentSpawnedSchema.shape.ownCopy, ownCopyLine: agentSpawnedSchema.shape.ownCopyLine,
  modelUnchecked: agentSpawnedSchema.shape.modelUnchecked,
  groupingStatus: schema.enum(["grouped", "ungrouped"]).optional(), groupingReason: schema.string().min(1).max(4096).optional(),
  model: identifier.optional(), effort: identifier.optional(), orchestratorRole: schema.enum(["set", "not-set"]).optional() }).strict();
const replySchema = schema.union([
  schema.strictObject({
    relay: schema.literal(1), outcome: schema.literal("start-only"), ok: schema.boolean(), closed: schema.boolean(),
    stage: identifier, dispatch: identifier, code: identifier.optional(), message: schema.string().max(4096).optional(),
    nodeId: identifier.optional(), paneId: identifier.optional(), occurrenceId: identifier.optional(),
    closeCode: identifier.optional(), closeDispatch: identifier.optional(),
    reasonCode: schema.enum(STARTUP_REASON_CODES).optional(),
  }).refine(result => result.ok
    ? result.closed && result.paneId !== undefined && result.occurrenceId !== undefined && result.code === undefined
    : result.code !== undefined),
  // Only the page's start sets this field; the relay reports a director's orchestrator in its own reply.
  // Keeping it here would also break how TypeScript tells this union apart.
  agentSpawnPlacementSchema.omit({ type: true, requestId: true, orchestratorRole: true }).extend({
    relay: schema.literal(1), outcome: schema.literal("placement"),
    resumeOfferProof: resumeOfferProof.optional(),
  }).strict().refine(reply => (reply.offer === undefined || matchesRoute(reply.offer.kind, reply.offer))
    && (reply.resumeOfferProof === undefined || (reply.status === "confirm" && reply.offer !== undefined))),
  startedFacts.extend({ relay: schema.literal(1), outcome: schema.literal("started") }).strict(),
  startedFacts.extend({ relay: schema.literal(1), outcome: schema.literal("started-not-delivered"), reasonCode: schema.enum(STARTUP_REASON_CODES).optional() }).strict(),
  startedFacts.extend({ relay: schema.literal(1), outcome: schema.literal("delivery-unconfirmed"),
    reasonCode: schema.enum([...STARTUP_REASON_CODES, ...DELIVERY_REASON_CODES]).optional() }).strict(),
  schema.object({ relay: schema.literal(1), outcome: schema.literal("refused"), code: identifier, message: schema.string().min(1).max(4096).optional(), ticket: schema.string().refine(isLaneTicketKey).optional() }).strict(),
  schema.object({ relay: schema.literal(1), outcome: schema.literal("delivery-unconfirmed"), nodeId: identifier.optional(), paneId: identifier.optional(),
    code: identifier.optional(), message: schema.string().min(1).max(4096).optional() }).strict(),
]);
const frameFields = { type: schema.literal("connector.agent.spawn"), requestId: identifier };
const startOnlyFrameSchema = startOnlyPayloadSchema.extend(frameFields);
const promptFrameSchema = schema.union([
  payloadSchema.extend(frameFields).strict(), musePayloadSchema.extend(frameFields).strict(),
  geminiPayloadSchema.extend(frameFields).strict(),
  managedPayloadSchema.extend(frameFields).strict(), managedMusePayloadSchema.extend(frameFields).strict(),
  managedGeminiPayloadSchema.extend(frameFields).strict(),
]).refine(validLaunch);
const frameSchema = schema.union([startOnlyFrameSchema, promptFrameSchema]);
const replyFrameSchema = schema.object({ type: schema.literal("connector.agent.spawn.reply"), requestId: identifier, result: replySchema }).strict();
type StartOnlyFields<StartOnly, Prompt> = StartOnly & { [Field in Exclude<KeysOfUnion<Prompt>, keyof StartOnly | "placement">]?: never };
type KeysOfUnion<Value> = Value extends unknown ? keyof Value : never;
export type SpawnRelayRequest = StartOnlyFields<schema.infer<typeof startOnlyRelaySchema>, schema.infer<typeof promptRelaySchema>>
  | schema.infer<typeof promptRelaySchema>;
export type SpawnRelayReply = schema.infer<typeof replySchema>;
export type ConnectorAgentSpawnFrame = StartOnlyFields<schema.infer<typeof startOnlyFrameSchema>, schema.infer<typeof promptFrameSchema>>
  | schema.infer<typeof promptFrameSchema>;
export type ConnectorAgentSpawnReplyFrame = schema.infer<typeof replyFrameSchema>;
export function spawnRelayReplyForLegacyPeer(reply: SpawnRelayReply): SpawnRelayReply {
  if (reply.outcome !== "placement" || reply.result?.role !== "director") return reply;
  return { ...reply, result: directorForLegacyPeer(reply.result) };
}

function decode(text: string): unknown {
  if (Buffer.byteLength(text) > MAX_SPAWN_RELAY_BYTES) throw new Error("spawn-relay-too-large");
  try { return JSON.parse(text) as unknown; } catch { throw new Error("spawn-relay-invalid-json"); }
}
function parse<Parsed>(schema: schema.ZodType<Parsed>, text: string): Parsed {
  const result = schema.safeParse(decode(text));
  if (!result.success) throw new Error("spawn-relay-invalid-fields");
  return result.data;
}
export const parseSpawnRelayRequest = Object.assign(
  (text: string): SpawnRelayRequest => parse(requestSchema, text),
  { startOnlyArguments: startOnlyRelaySchema.pick({ kind: true, requestId: true }) },
);
export const parseSpawnRelayReply = (text: string): SpawnRelayReply => parse(replySchema, text);
export const parseConnectorAgentSpawn = (text: string): ConnectorAgentSpawnFrame => parse(frameSchema, text);
export const parseConnectorAgentSpawnReply = (text: string): ConnectorAgentSpawnReplyFrame => parse(replyFrameSchema, text);
