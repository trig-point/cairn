import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";

/** A fleet connector opens one WebSocket here per forwarded TCP connection. */
export const MODEL_RELAY_STREAM_PATH = "/model-relay/v1/stream";
/** The gateway machine's connector keeps its idle pool sockets open here. */
export const MODEL_RELAY_POOL_PATH = "/model-relay/v1/pool";
/** Review streams: the one provider, the one client, no balancer or target to name. */
export const MODEL_RELAY_REVIEW_STREAM_PATH = "/model-relay/v1/review/stream";
export const MODEL_RELAY_REVIEW_POOL_PATH = "/model-relay/v1/review/pool";
/** The query parameter a stream names its balancer with. */
export const MODEL_RELAY_BALANCER_PARAMETER = "balancer";
export const MODEL_RELAY_CONNECTION_IDS_PARAMETER = "connectionIds";
/** Every refused upgrade carries one reason word in this header. */
export const MODEL_RELAY_REFUSAL_HEADER = "x-cairn-relay-refusal";
export const MODEL_RELAY_REGISTRY_V2_HEADER = "x-cairn-relay-reads-registry-v2";

/** Forwarded bytes travel in binary messages of at most this size; a larger one closes the leg. */
export const MAX_DATA_MESSAGE_BYTES = 64 * 1024;
/** Control frames are text JSON of at most this size, kept apart from forwarded bytes. */
export const MAX_CONTROL_MESSAGE_BYTES = 1024;
/** Unflushed bytes per direction above which the relay stops reading the sending leg. */
export const HIGH_WATER_BYTES = 256 * 1024;
/** Reading resumes once the unflushed bytes fall to this. */
export const LOW_WATER_BYTES = 64 * 1024;

export const MODEL_RELAY_REFUSALS = {
  "bad-request": 400,
  "unknown-balancer": 400,
  denied: 403,
  revoked: 403,
  "not-gateway": 403,
  "state-stale": 503,
  "machine-cap": 503,
  "global-cap": 503,
  "pool-cap": 503,
  "pool-empty": 503,
  "gateway-offline": 503,
  closing: 503,
  "balancer-unreachable": 502,
  "gateway-timeout": 504,
} as const;
export type ModelRelayRefusal = keyof typeof MODEL_RELAY_REFUSALS;

export const MODEL_RELAY_CLOSE_CODES = {
  "peer-closed": 4001,
  protocol: 4002,
  revoked: 4003,
  "state-stale": 4004,
  "heartbeat-missed": 4005,
  "relay-closing": 4006,
} as const;
export type ModelRelayCloseReason = keyof typeof MODEL_RELAY_CLOSE_CODES;

/** Why the gateway side could not serve an open. */
export const GATEWAY_OPEN_REFUSALS = ["balancer-unreachable", "unknown-balancer"] as const;
export type GatewayOpenRefusal = (typeof GATEWAY_OPEN_REFUSALS)[number];

/** Every frame a route can carry except its open, which each route defines for itself. */
export type SharedControlFrame =
  | Readonly<{ type: "welcome"; poolTarget: number }>
  | Readonly<{ type: "ready" }>
  | Readonly<{ type: "refused"; reason: GatewayOpenRefusal }>
  | Readonly<{ type: "heartbeat"; nonce: string }>
  | Readonly<{ type: "heartbeat-ack"; nonce: string }>
  | Readonly<{ type: "end" }>;

export type OpenFrame = Readonly<{ type: "open" }>;
export type PoolConnectionIds = Readonly<{ streamId: string; balancerConnectionId: string }>;
type OptionalPoolConnectionIds = PoolConnectionIds | Readonly<{ streamId?: never; balancerConnectionId?: never }>;
export type ModelOpenFrame = Readonly<{ type: "open"; balancer: ModelBalancerId }> & OptionalPoolConnectionIds;
type ModelReadyFrame = Readonly<{ type: "ready" }> & OptionalPoolConnectionIds;
export type ControlFrame = Exclude<SharedControlFrame, { type: "ready" }> | ModelOpenFrame | ModelReadyFrame;
export type ReviewControlFrame = SharedControlFrame | OpenFrame;

const NONCE_PATTERN = /^[0-9a-z-]{1,64}$/u;
const CONNECTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function isBalancerId(value: unknown): value is ModelBalancerId {
  return typeof value === "string" && (MODEL_BALANCER_IDS as readonly string[]).includes(value);
}

export function encodeControlFrame(frame: ControlFrame | OpenFrame): string {
  return JSON.stringify(frame);
}

export function hasExactFields(record: Readonly<Record<string, unknown>>, fields: readonly string[]): boolean {
  return Object.keys(record).sort().join(",") === [...fields].sort().join(",");
}

function parseModelOpen(record: Readonly<Record<string, unknown>>): ModelOpenFrame | undefined {
  if (!isBalancerId(record.balancer)) return undefined;
  const frame = { type: "open" as const, balancer: record.balancer };
  if (hasExactFields(record, ["balancer", "type"])) return frame;
  const ids = parseConnectionIds(record, ["balancer", "type"]);
  return ids === undefined ? undefined : { ...frame, ...ids };
}

function parseConnectionIds(record: Readonly<Record<string, unknown>>, fields: readonly string[]): PoolConnectionIds | undefined {
  const { streamId, balancerConnectionId } = record;
  return hasExactFields(record, [...fields, "streamId", "balancerConnectionId"])
    && typeof streamId === "string" && CONNECTION_ID_PATTERN.test(streamId)
    && typeof balancerConnectionId === "string" && CONNECTION_ID_PATTERN.test(balancerConnectionId)
    ? { streamId, balancerConnectionId } : undefined;
}

function parseReviewOpen(record: Readonly<Record<string, unknown>>): OpenFrame | undefined {
  return hasExactFields(record, ["type"]) ? { type: "open" } : undefined;
}

/** The review route's parse: its open carries nothing, and a model open with a balancer is refused. */
export function parseReviewControlFrame(text: string): ReviewControlFrame | undefined {
  return parseControlFrameWith(text, parseReviewOpen);
}

/**
 * Strict and total: an oversized, ill-typed or unknown frame is undefined, and the caller closes the
 * leg as a protocol violation. Extra fields are refused so a frame cannot smuggle data past this check.
 */
export function parseControlFrame(text: string): ControlFrame | undefined {
  return parseControlFrameWith(text, parseModelOpen, (record) => {
    const ids = parseConnectionIds(record, ["type"]);
    return ids === undefined ? undefined : { type: "ready", ...ids };
  });
}

function parseControlFrameWith<Open extends OpenFrame>(
  text: string,
  parseOpen: (record: Readonly<Record<string, unknown>>) => Open | undefined,
  parseTaggedReady?: (record: Readonly<Record<string, unknown>>) => ModelReadyFrame | undefined,
): SharedControlFrame | Open | ModelReadyFrame | undefined {
  if (Buffer.byteLength(text, "utf8") > MAX_CONTROL_MESSAGE_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  switch (record.type) {
    case "ready":
      return keys === "type" ? { type: "ready" } : parseTaggedReady?.(record);
    case "end":
      return keys === "type" ? { type: record.type } : undefined;
    case "welcome":
      return keys === "poolTarget,type" && Number.isSafeInteger(record.poolTarget) && (record.poolTarget as number) > 0
        ? { type: "welcome", poolTarget: record.poolTarget as number } : undefined;
    case "open":
      return parseOpen(record);
    case "refused":
      return keys === "reason,type" && (GATEWAY_OPEN_REFUSALS as readonly unknown[]).includes(record.reason)
        ? { type: "refused", reason: record.reason as GatewayOpenRefusal } : undefined;
    case "heartbeat":
    case "heartbeat-ack":
      return keys === "nonce,type" && typeof record.nonce === "string" && NONCE_PATTERN.test(record.nonce)
        ? { type: record.type, nonce: record.nonce } : undefined;
    default:
      return undefined;
  }
}

export function refusalResponse(reason: ModelRelayRefusal, readsRegistryV2 = false): string {
  const status = MODEL_RELAY_REFUSALS[reason];
  const capability = readsRegistryV2 ? `${MODEL_RELAY_REGISTRY_V2_HEADER}: 1\r\n` : "";
  return `HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\n${MODEL_RELAY_REFUSAL_HEADER}: ${reason}\r\n${capability}Content-Length: 0\r\nConnection: close\r\n\r\n`;
}

const STATUS_TEXT: Readonly<Record<number, string>> = {
  400: "Bad Request",
  403: "Forbidden",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

export function isRefusal(value: unknown): value is ModelRelayRefusal {
  return typeof value === "string" && Object.hasOwn(MODEL_RELAY_REFUSALS, value);
}
