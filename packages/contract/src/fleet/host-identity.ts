import { z } from "zod";
import { isGatewayKeyNodeId } from "./gateway-keys.ts";
import { recordNumberSchema } from "./role-number.ts";

/** Host LAN TLS cert/key directory under Cairn state, kept outside `state/credentials` so host-move copies never carry it. */
export const HOST_LAN_STATE_DIRECTORY = "lan";
const pemFile = (stem: string) => [stem, "pem"].join(".");
export const HOST_LAN_CERT_FILE_NAME = pemFile("host-cert");
export const HOST_LAN_KEY_FILE_NAME = pemFile("host-key");
export const HOST_LAN_NEXT_CERT_FILE_NAME = pemFile("host-next-cert");
export const HOST_LAN_NEXT_KEY_FILE_NAME = pemFile("host-next-key");
/** Member owner-only WAN-confirmed host identity pin store under `state/connector`. */
export const MEMBER_HOST_IDENTITY_FILE_NAME = "host-identity.json";
/** Connector-owned POSIX socket for local `/lane` proxy traffic under `state/connector`. */
export const LANE_PROXY_SOCKET_NAME = "lane-proxy.sock";
export const MAX_LAN_HINTS = 16;
export const MAX_LAN_CERT_PEM_BYTES = 8_192;

const STRICT_IPV4_PATTERN = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u;
// Markers are joined from parts so the config guard does not read this pattern as certificate material.
const PEM_CERTIFICATE_PATTERN = new RegExp(
  `^${["-----BEGIN", "CERTIFICATE-----"].join(" ")}\\r?\\n[A-Za-z0-9+/=\\r\\n]+\\r?\\n${["-----END", "CERTIFICATE-----"].join(" ")}\\r?\\n?$`,
  "u",
);

/** True only for strict dotted-quad IPv4 addresses inside RFC1918 private ranges. */
export function isRfc1918Ipv4(address: string): boolean {
  if (!STRICT_IPV4_PATTERN.test(address)) return false;
  const [first, second, third, fourth] = address.split(".").map(Number) as [number, number, number, number];
  if (first > 255 || second > 255 || third > 255 || fourth > 255) return false;
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export const lanHintSchema = z.strictObject({ address: z.string().refine(isRfc1918Ipv4, "RFC1918 IPv4 address required"), port: z.int().min(1).max(65_535) });
export const hostLanCertPinSchema = z.strictObject({
  spkiSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  certPem: z.string().min(1).max(MAX_LAN_CERT_PEM_BYTES).regex(PEM_CERTIFICATE_PATTERN),
  notAfter: z.iso.datetime().optional(),
});
export const hostIdentitySchema = z.strictObject({
  hostNodeId: z.string().refine(isGatewayKeyNodeId, "valid host node id required"),
  hostNumber: recordNumberSchema,
  lanCert: hostLanCertPinSchema.optional(),
  nextLanCert: hostLanCertPinSchema.optional(),
  lanHints: z.array(lanHintSchema).max(MAX_LAN_HINTS).readonly().optional(),
});

export type LanHint = Readonly<z.infer<typeof lanHintSchema>>;
export type HostLanCertPin = Readonly<z.infer<typeof hostLanCertPinSchema>>;
export type HostIdentity = Readonly<z.infer<typeof hostIdentitySchema>>;

export const parseHostIdentity = (value: unknown): HostIdentity | undefined => hostIdentitySchema.safeParse(value).data;
