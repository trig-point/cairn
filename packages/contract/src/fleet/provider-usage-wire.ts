import { z as zod } from "zod";
import { MAX_PROVIDER_USAGE_BYTES, PROVIDER_USAGE_VERSION } from "./provider-account-usage.ts";

export const USAGE_PROVIDERS = ["claude", "codex"] as const;
export const PROVIDER_USAGE_FRAME = "connector.provider-usage";
export const MAX_PROVIDER_USAGE_FRAME_BYTES = 512 * 1024;
const framePrefix = `{"type":"${PROVIDER_USAGE_FRAME}"`;

const encoder = new TextEncoder();
const provider = zod.enum(USAGE_PROVIDERS);
const port = zod.int().min(1).max(65535);
const version = zod.literal(PROVIDER_USAGE_VERSION);
const sequence = zod.int().positive();
const pollNonce = zod.string().regex(/^[1-9][0-9]{0,15}$/u);
const grant = zod.strictObject({ port, generation: sequence, receivedRevision: sequence.optional() });
const probeSchema = zod.strictObject({ version, ports: zod.partialRecord(provider, port) });
const echoSchema = zod.strictObject({ version, grants: zod.partialRecord(provider, grant) });
const headerSchema = zod.object({
  type: zod.literal(PROVIDER_USAGE_FRAME),
  provider,
  generation: sequence,
  revision: sequence,
});
const frameSchema = headerSchema.extend({
  pollNonce,
  body: zod.string().refine((text) => fitsBytes(text, MAX_PROVIDER_USAGE_BYTES)),
}).strict();
const frameFieldCount = Object.keys(frameSchema.shape).length;

export type ProviderUsageProbe = zod.infer<typeof probeSchema>;
export type ProviderUsageEcho = zod.infer<typeof echoSchema>;
export type ProviderUsageFrame = zod.infer<typeof frameSchema>;
export type ProviderUsageEnvelope = Omit<ProviderUsageFrame, "body" | "pollNonce"> & {
  body: unknown;
  pollNonce: string | undefined;
};
export type ProviderUsageInboundFrame = {
  type: typeof PROVIDER_USAGE_FRAME;
  envelope: ProviderUsageEnvelope | undefined;
};

function fitsBytes(text: string, limit: number): boolean {
  return text.length <= limit && encoder.encode(text).byteLength <= limit;
}

export function parseProviderUsageProbe(value: unknown): ProviderUsageProbe | undefined {
  return probeSchema.safeParse(value).data;
}

export function parseProviderUsageEcho(value: unknown): ProviderUsageEcho | undefined {
  return echoSchema.safeParse(value).data;
}

export function encodeProviderUsageFrame(frame: ProviderUsageFrame): string | undefined {
  const { data } = frameSchema.safeParse(frame);
  if (data === undefined) return undefined;
  const text = JSON.stringify(data);
  return fitsBytes(text, MAX_PROVIDER_USAGE_FRAME_BYTES) ? text : undefined;
}

export function isProviderUsageFrame(text: string): boolean {
  return text.startsWith(framePrefix);
}

export function isProviderUsageNonce(value: string): boolean {
  return pollNonce.safeParse(value).success;
}

function readFrameJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function parseProviderUsageEnvelope(text: string, value?: unknown): ProviderUsageEnvelope | undefined {
  if (!fitsBytes(text, MAX_PROVIDER_USAGE_FRAME_BYTES)) return undefined;
  const raw = value ?? readFrameJson(text);
  if (typeof raw !== "object" || raw === null) return undefined;
  const header = headerSchema.safeParse(raw).data;
  if (header === undefined) return undefined;
  return {
    ...header,
    pollNonce: "pollNonce" in raw ? pollNonce.safeParse(raw.pollNonce).data : undefined,
    body: Object.keys(raw).length === frameFieldCount && "body" in raw ? raw.body : undefined,
  };
}

export function decodeProviderUsageFrame(text: string): ProviderUsageFrame | undefined {
  if (!fitsBytes(text, MAX_PROVIDER_USAGE_FRAME_BYTES)) return undefined;
  return frameSchema.safeParse(readFrameJson(text)).data;
}
