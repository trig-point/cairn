import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";

const ASSERTION_TYPE = "webauthn.get";
const hash = (input: string | Buffer) => createHash("sha256").update(input).digest();
export function softwareKey(keyOrigin: string) {
  const clientData = (type: string, challenge: string, origin = keyOrigin) => Buffer.from(JSON.stringify({ type, challenge, origin }));
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x: xCoordinate, y: yCoordinate } = publicKey.export({ format: "jwk" });
  assert.ok(xCoordinate && yCoordinate);
  const coseKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(xCoordinate, "base64url")], [-3, Buffer.from(yCoordinate, "base64url")],
  ]));
  const credentialId = randomBytes(16);
  const id = credentialId.toString("base64url");
  const key = { id, rpId: new URL(keyOrigin).hostname, publicKey: Buffer.from(coseKey).toString("base64url"), counter: 0 };
  const headers = { id, rawId: id, type: "public-key", clientExtensionResults: {} } as const;
  function data(flags: number, counter = 0) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(counter);
    return Buffer.concat([hash(key.rpId), Buffer.from([flags]), bytes]);
  }
  return {
    key,
    assertion(challenge: string, origin = keyOrigin, verified = true, counter = 0): AuthenticationResponseJSON {
      const client = clientData(ASSERTION_TYPE, challenge, origin);
      const authenticatorData = data(verified ? 0x05 : 0x01, counter);
      const signature = sign("sha256", Buffer.concat([authenticatorData, hash(client)]), privateKey);
      return { ...headers, response: {
        authenticatorData: authenticatorData.toString("base64url"),
        clientDataJSON: client.toString("base64url"), signature: signature.toString("base64url"),
      } };
    },
    registration(challenge: string, verified = true): RegistrationResponseJSON {
      const attested = Buffer.concat([data(verified ? 0x45 : 0x41), Buffer.alloc(16), Buffer.from([0, credentialId.length]), credentialId, coseKey]);
      const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"], ["authData", attested], ["attStmt", new Map<string, never>()],
      ]));
      return { ...headers, response: {
        attestationObject: Buffer.from(attestation).toString("base64url"),
        clientDataJSON: clientData("webauthn.create", challenge).toString("base64url"),
      } };
    },
  };
}
