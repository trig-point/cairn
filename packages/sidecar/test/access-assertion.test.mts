import assert from "node:assert/strict";
import test from "node:test";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
} from "@cairn/contract";
import { decodeJwt, createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWTVerifyGetKey, KeyObject } from "jose";
import WebSocket from "ws";
import {
  ACCESS_AUDIENCE_TAG,
  ACCESS_TEAM_DOMAIN,
  ALLOWED_ORIGIN,
  closeTestSidecar,
  closeWebSocket,
  sidecarConfig,
  startHandshakeTestSidecar,
  VALID_TOKEN,
  withTestDeadline,
} from "./helpers.mts";
import { credentialSubprotocol } from "../src/auth.ts";
import { createAccessAssertionVerifier, readAccessAssertion } from "../src/access/index.ts";
import { SecretValue } from "@cairn/contract/config";
import type { SidecarHandle } from "../src/sidecar.ts";

const OPERATOR_EMAIL = "operator@cairn.invalid";
const TRUSTED_KEY_ID = "cairn-access-test-trusted";
const UNTRUSTED_KEY_ID = "cairn-access-test-untrusted";
const ACCESS_ISSUER = `https://${ACCESS_TEAM_DOMAIN}`;

type AssertionKeys = Readonly<{
  trustedPrivateKey: KeyObject | CryptoKey;
  untrustedPrivateKey: KeyObject | CryptoKey;
  keySet: JWTVerifyGetKey;
}>;

async function buildAssertionKeys(): Promise<AssertionKeys> {
  const trusted = await generateKeyPair("RS256", { extractable: true });
  const untrusted = await generateKeyPair("RS256", { extractable: true });
  const trustedJwk = await exportJWK(trusted.publicKey);
  return {
    trustedPrivateKey: trusted.privateKey,
    untrustedPrivateKey: untrusted.privateKey,
    keySet: createLocalJWKSet({
      keys: [{ ...trustedJwk, kid: TRUSTED_KEY_ID, alg: "RS256", use: "sig" }],
    }),
  };
}

type AssertionOptions = Readonly<{
  audience?: string;
  type?: string;
  email?: string;
  expired?: boolean;
  keyId?: string;
  privateKey: KeyObject | CryptoKey;
}>;

async function signAssertion(options: AssertionOptions): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1_000);
  const issuedAt = options.expired === true ? nowSeconds - 7_200 : nowSeconds;
  const expiresAt = options.expired === true ? nowSeconds - 3_600 : nowSeconds + 3_600;
  const claims: Record<string, unknown> = { type: options.type ?? "app" };
  if (options.email !== undefined) {
    claims.email = options.email;
  } else {
    claims.common_name = "cairn-walkthrough-service-token";
    claims.sub = "";
  }
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: options.keyId ?? TRUSTED_KEY_ID, typ: "JWT" })
    .setIssuer(ACCESS_ISSUER)
    .setAudience(options.audience ?? ACCESS_AUDIENCE_TAG)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(options.privateKey);
}

type UpgradeAttempt = Readonly<{
  assertionHeader?: string;
  cookieHeader?: string;
  token?: string;
}>;

function openAssertionSocket(handle: SidecarHandle, attempt: UpgradeAttempt): WebSocket {
  const socketUrl = new URL("/ws", "ws://127.0.0.1");
  socketUrl.hostname = handle.address.host;
  socketUrl.port = String(handle.address.port);
  const headers: Record<string, string> = {};
  if (attempt.assertionHeader !== undefined) {
    headers["Cf-Access-Jwt-Assertion"] = attempt.assertionHeader;
  }
  if (attempt.cookieHeader !== undefined) {
    headers.Cookie = attempt.cookieHeader;
  }
  const protocols = [SIDECAR_AUTH_SUBPROTOCOL];
  if (attempt.token !== undefined) {
    protocols.push(credentialSubprotocol(new SecretValue(attempt.token)));
  }
  return new WebSocket(socketUrl, protocols, { origin: ALLOWED_ORIGIN, headers });
}

type FirstFrame = Readonly<{ text: string; closeCode: number | undefined }>;

/** The refusal arrives as a frame on an accepted socket: a rejected upgrade tells a browser nothing. */
async function readRefusalFrame(socket: WebSocket): Promise<FirstFrame> {
  return await withTestDeadline(
    new Promise<FirstFrame>((resolve, reject) => {
      let frameText: string | undefined;
      socket.once("message", (data: Buffer) => {
        frameText = data.toString("utf8");
      });
      socket.once("close", (closeCode: number) => {
        if (frameText === undefined) {
          reject(new Error(`socket closed with ${String(closeCode)} before sending a frame`));
          return;
        }
        resolve({ text: frameText, closeCode });
      });
      socket.once("error", (error: Error) => reject(error));
    }),
    "access refusal frame",
    1_000,
  );
}

async function completeHello(socket: WebSocket): Promise<Record<string, unknown>> {
  return await withTestDeadline(
    new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.once("open", () => {
        socket.send(
          JSON.stringify({
            type: "hello",
            requestId: "hello-1",
            protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
            capabilities: [],
          }),
        );
      });
      socket.once("message", (data: Buffer) => {
        try {
          resolve(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
        } catch (error: unknown) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      socket.once("error", (error: Error) => reject(error));
    }),
    "hello acknowledgement",
    1_000,
  );
}

async function upgradeStatusLine(handle: SidecarHandle, attempt: UpgradeAttempt): Promise<string> {
  const socket = openAssertionSocket(handle, attempt);
  return await withTestDeadline(
    new Promise<string>((resolve, reject) => {
      socket.once("open", () => {
        socket.close();
        resolve("101 accepted");
      });
      socket.once("unexpected-response", (_request: unknown, response: { statusCode?: number }) => {
        resolve(`${String(response.statusCode)} refused`);
      });
      socket.once("error", (error: Error) => {
        if (/Unexpected server response: (\d+)/u.test(error.message)) {
          resolve(`${/Unexpected server response: (\d+)/u.exec(error.message)?.[1] ?? "?"} refused`);
          return;
        }
        reject(error);
      });
    }),
    "upgrade status",
    1_000,
  );
}

function assertNamedRefusal(frame: FirstFrame): void {
  const parsedFrame = JSON.parse(frame.text) as Record<string, unknown>;
  assert.equal(parsedFrame.type, "error");
  assert.equal(parsedFrame.code, "access-assertion-invalid");
  assert.equal(frame.closeCode, 1008);
}

void test("an assertion signed outside the team key set is refused with the named error", async () => {
  const keys = await buildAssertionKeys();
  const handle = await startHandshakeTestSidecar(sidecarConfig({ access: true }), {
    accessKeySet: keys.keySet,
  });
  try {
    const assertionToken = await signAssertion({
      privateKey: keys.untrustedPrivateKey,
      email: OPERATOR_EMAIL,
      keyId: UNTRUSTED_KEY_ID,
    });
    const socket = openAssertionSocket(handle, { assertionHeader: assertionToken });
    assertNamedRefusal(await readRefusalFrame(socket));
    await closeWebSocket(socket);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("a valid assertion authenticates the session and names the email as the owner", async () => {
  const keys = await buildAssertionKeys();
  const handle = await startHandshakeTestSidecar(sidecarConfig({ access: true }), {
    accessKeySet: keys.keySet,
  });
  try {
    const assertionToken = await signAssertion({
      privateKey: keys.trustedPrivateKey,
      email: OPERATOR_EMAIL,
    });
    const socket = openAssertionSocket(handle, { assertionHeader: assertionToken });
    const acknowledgement = await completeHello(socket);
    assert.equal(acknowledgement.type, "hello.ack");
    assert.equal(acknowledgement.ownerId, OPERATOR_EMAIL);
    assert.equal(acknowledgement.resumeToken, undefined);
    await closeWebSocket(socket);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("a refused assertion is never retried as a passphrase, even with the right passphrase", async () => {
  const keys = await buildAssertionKeys();
  const handle = await startHandshakeTestSidecar(
    sidecarConfig({ access: true, authToken: VALID_TOKEN }),
    { accessKeySet: keys.keySet },
  );
  try {
    const assertionToken = await signAssertion({
      privateKey: keys.trustedPrivateKey,
      email: OPERATOR_EMAIL,
      expired: true,
    });
    const socket = openAssertionSocket(handle, {
      assertionHeader: assertionToken,
      token: VALID_TOKEN,
    });
    assertNamedRefusal(await readRefusalFrame(socket));
    await closeWebSocket(socket);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("a verified service-token assertion carries no identity, so the passphrase still applies", async () => {
  const keys = await buildAssertionKeys();
  const handle = await startHandshakeTestSidecar(
    sidecarConfig({ access: true, authToken: VALID_TOKEN }),
    { accessKeySet: keys.keySet },
  );
  try {
    const assertionToken = await signAssertion({ privateKey: keys.trustedPrivateKey });
    assert.equal(
      await upgradeStatusLine(handle, { assertionHeader: assertionToken }),
      "403 refused",
    );
    const socket = openAssertionSocket(handle, {
      assertionHeader: assertionToken,
      token: VALID_TOKEN,
    });
    const acknowledgement = await completeHello(socket);
    assert.equal(acknowledgement.type, "hello.ack");
    assert.notEqual(acknowledgement.ownerId, OPERATOR_EMAIL);
    await closeWebSocket(socket);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("a key set Cairn cannot fetch refuses the assertion rather than falling back", async () => {
  const keys = await buildAssertionKeys();
  // A failure to reach Cloudflare's certs endpoint must fail closed: the alternative hands an
  // unverifiable assertion to the passphrase check and treats an outage as a local session.
  const unreachableKeySet: JWTVerifyGetKey = () =>
    Promise.reject(new Error("jwks fetch failed"));
  const handle = await startHandshakeTestSidecar(
    sidecarConfig({ access: true, authToken: VALID_TOKEN }),
    { accessKeySet: unreachableKeySet },
  );
  try {
    const assertionToken = await signAssertion({
      privateKey: keys.trustedPrivateKey,
      email: OPERATOR_EMAIL,
    });
    assert.equal(
      await upgradeStatusLine(handle, { assertionHeader: assertionToken }),
      "101 accepted",
    );
    const socket = openAssertionSocket(handle, {
      assertionHeader: assertionToken,
      token: VALID_TOKEN,
    });
    assertNamedRefusal(await readRefusalFrame(socket));
    await closeWebSocket(socket);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("the assertion is read from the header first, then the cookie", () => {
  assert.equal(readAccessAssertion({ "cf-access-jwt-assertion": "from-header" }), "from-header");
  assert.equal(
    readAccessAssertion({ "cf-access-jwt-assertion": "from-header", cookie: "CF_Authorization=from-cookie" }),
    "from-header",
  );
  assert.equal(
    readAccessAssertion({ cookie: "other=1; CF_Authorization=from-cookie; trailing=2" }),
    "from-cookie",
  );
  // A cookie whose name merely ends in the one we want must not be mistaken for it.
  assert.equal(readAccessAssertion({ cookie: "NOT_CF_Authorization=decoy" }), undefined);
  assert.equal(readAccessAssertion({ cookie: "CF_Authorization=" }), undefined);
  assert.equal(readAccessAssertion({ "cf-access-jwt-assertion": "   " }), undefined);
  assert.equal(readAccessAssertion({}), undefined);
});

void test("only a verified operator assertion is retained for the connector", async () => {
  const keys = await buildAssertionKeys();
  const verifier = createAccessAssertionVerifier({ teamDomain: new URL(ACCESS_ISSUER).host, audienceTag: ACCESS_AUDIENCE_TAG, keySet: keys.keySet, operatorEmail: OPERATOR_EMAIL });
  for (const type of ["app", "non-app"]) {
    const assertion = await signAssertion({ privateKey: keys.trustedPrivateKey, email: OPERATOR_EMAIL, type });
    const result = await verifier.verify({ "cf-access-jwt-assertion": assertion });
    assert.deepEqual(result, { kind: "identity", email: OPERATOR_EMAIL, ...(type === "app" ? { operatorAccess: { email: OPERATOR_EMAIL, assertion, expiresAt: decodeJwt(assertion).exp! * 1_000 } } : {}) });
  }
});
