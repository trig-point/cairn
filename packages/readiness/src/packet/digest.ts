import { createHash } from "node:crypto";

export const DIGEST_ALGORITHM = "sha256";

export function sha256(message: Uint8Array): Uint8Array {
  return new Uint8Array(createHash(DIGEST_ALGORITHM).update(message).digest());
}

export function sha256Hex(message: Uint8Array): string {
  return createHash(DIGEST_ALGORITHM).update(message).digest("hex");
}

export function digestRef(message: Uint8Array): string {
  return `${DIGEST_ALGORITHM}:${sha256Hex(message)}`;
}

export function isDigestRef(candidate: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(candidate);
}
