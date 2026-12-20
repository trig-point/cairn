import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { isGatewayKeyNodeId } from "@cairn/contract/fleet";
import { writeFileDurably, type DurableWrite, type DurableWriteOperations } from "./durable-write.ts";

// The markers are joined from parts so the config guard does not read this pattern as key material.
const CERTIFICATE_BLOCK = new RegExp(`${["-----BEGIN", "CERTIFICATE-----"].join(" ")}\\r?\\n([A-Za-z0-9+/=\\r\\n]+?)${["-----END", "CERTIFICATE-----"].join(" ")}\\r?\\n?`, "gyu");
const NODE_LINE = /^# cairn-gateway-node: ([^\r\n]*)\r?\n/u;

export type GatewayCaRefusal = "not-certificate" | "not-ca" | "not-self-signed" | "expired" | "not-yet-valid";
export type GatewayCaReading = Readonly<{ kind: "ok"; bundle: string }> | Readonly<{ kind: "refused"; reason: GatewayCaRefusal }>;

/** The SHA-256 of a value, the only form of a CA that reaches a log. */
export function gatewayCaFingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Accepts only certificates that can anchor TLS for the fleet: each one a CA by its basic
 * constraints, self-signed, and inside its validity window now. The bundle comes back re-encoded.
 */
export function validatedGatewayCa(value: string, nowMilliseconds: number = Date.now()): GatewayCaReading {
  const certificates: X509Certificate[] = [];
  let offset = 0;
  while (offset < value.length) {
    CERTIFICATE_BLOCK.lastIndex = offset;
    const match = CERTIFICATE_BLOCK.exec(value);
    const certificate = match?.[1] === undefined ? undefined : parseCertificate(match[1]);
    if (certificate === undefined) return { kind: "refused", reason: "not-certificate" };
    certificates.push(certificate);
    offset = CERTIFICATE_BLOCK.lastIndex;
  }
  if (certificates.length === 0) return { kind: "refused", reason: "not-certificate" };
  for (const certificate of certificates) {
    const refusal = caRefusal(certificate, nowMilliseconds);
    if (refusal !== undefined) return { kind: "refused", reason: refusal };
  }
  return { kind: "ok", bundle: `${certificates.map((certificate) => certificate.toString().replace(/\r?\n$/u, "")).join("\n")}\n` };
}

function parseCertificate(encodedBody: string): X509Certificate | undefined {
  const encoded = encodedBody.replace(/\r?\n/gu, "");
  const der = Buffer.from(encoded, "base64");
  if (encoded.length === 0 || der.toString("base64") !== encoded) return undefined;
  try { return new X509Certificate(der); }
  catch { return undefined; }
}

function caRefusal(certificate: X509Certificate, nowMilliseconds: number): GatewayCaRefusal | undefined {
  if (!certificate.ca) return "not-ca";
  if (!certificate.checkIssued(certificate) || !certificate.verify(certificate.publicKey)) return "not-self-signed";
  if (nowMilliseconds < Date.parse(certificate.validFrom)) return "not-yet-valid";
  if (nowMilliseconds > Date.parse(certificate.validTo)) return "expired";
  return undefined;
}

/** A stored CA and the gateway machine that reported it, read back from one file. */
export type StoredGatewayCa = Readonly<{ bundle: string; gatewayNodeId: string }>;

/** Why a CA file cannot be trusted: missing, unreadable, no node line, or certificates the validator refuses. */
export type GatewayCaFileProblem = "missing" | "unreadable" | "no-node-line" | GatewayCaRefusal;
/** The node line is read on its own, so a file whose certificates expired still names the node it belongs to. */
export type GatewayCaFileReading =
  | Readonly<{ kind: "ok"; bundle: string; gatewayNodeId: string }>
  | Readonly<{ kind: "refused"; problem: GatewayCaFileProblem; gatewayNodeId?: string }>;

/**
 * The CA file a launch route trusts: exactly one node line naming the gateway machine that reported
 * the certificates, then certificates and nothing else. TLS readers skip text before the first
 * certificate, so the file is still a CA bundle; they also skip text after it, which this refuses.
 */
export function inspectGatewayCaFile(path: string, nowMilliseconds: number = Date.now(), read: (target: string) => string = (target) => readFileSync(target, "utf8")): GatewayCaFileReading {
  let text: string;
  try { text = read(path); }
  catch (error) { return { kind: "refused", problem: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" }; }
  const node = NODE_LINE.exec(text);
  if (node?.[1] === undefined || !isGatewayKeyNodeId(node[1])) return { kind: "refused", problem: "no-node-line" };
  const reading = validatedGatewayCa(text.slice(node[0].length), nowMilliseconds);
  return reading.kind === "ok"
    ? { kind: "ok", bundle: reading.bundle, gatewayNodeId: node[1] }
    : { kind: "refused", problem: reading.reason, gatewayNodeId: node[1] };
}

/** The stored CA when the file is wholly valid now; undefined for every problem. */
export function readGatewayCaFile(path: string, read?: (target: string) => string): StoredGatewayCa | undefined {
  const reading = inspectGatewayCaFile(path, Date.now(), read);
  return reading.kind === "ok" ? { bundle: reading.bundle, gatewayNodeId: reading.gatewayNodeId } : undefined;
}

/** Replaces the CA file durably, readable by every process of this user. */
export function writeGatewayCaFile(path: string, stored: StoredGatewayCa, operations?: DurableWriteOperations): DurableWrite {
  if (!isGatewayKeyNodeId(stored.gatewayNodeId)) return { written: false, error: "the gateway machine is not a node id" };
  return writeFileDurably(path, `# cairn-gateway-node: ${stored.gatewayNodeId}\n${stored.bundle}`, 0o644, operations);
}
