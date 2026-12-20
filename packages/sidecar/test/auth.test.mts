import assert from "node:assert/strict";
import test from "node:test";
import {
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
} from "@cairn/contract";
import WebSocket from "ws";
import {
  credentialSubprotocol,
} from "../src/auth.ts";
import {
  ALLOWED_ORIGIN,
  assertSocketStaysMute,
  closeTestSidecar,
  closeWebSocket,
  openWebSocket,
  rawUpgrade,
  sidecarConfig,
  startTestSidecar,
  UNTRUSTED_ORIGIN,
  VALID_TOKEN,
} from "./helpers.mts";

function credentialHeader(token: string): string {
  return `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(token, "utf8").toString("base64url")}`;
}

function protocolHeader(...protocols: readonly string[]): string {
  return `Sec-WebSocket-Protocol: ${protocols.join(", ")}`;
}

void test("origin rejection happens before every credential check", async () => {
  const handle = await startTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }));
  try {
    const absentOriginResponse = await rawUpgrade(handle, {
      headers: [
        "Authorization: Bearer forbidden",
        protocolHeader(SIDECAR_AUTH_SUBPROTOCOL, credentialHeader("wrong-token-value")),
      ],
    });
    assert.match(absentOriginResponse, /^HTTP\/1\.1 400 /u);
    assert.match(absentOriginResponse, /Origin header is required/u);
    assert.doesNotMatch(absentOriginResponse, /Authorization header/u);

    const badOriginResponse = await rawUpgrade(handle, {
      path: "/ws?token=forbidden",
      headers: [
        `Origin: ${UNTRUSTED_ORIGIN}`,
        protocolHeader(SIDECAR_AUTH_SUBPROTOCOL),
      ],
    });
    assert.match(badOriginResponse, /^HTTP\/1\.1 403 /u);
    assert.match(badOriginResponse, /Origin is not allowed/u);
    assert.doesNotMatch(badOriginResponse, /Query parameter/u);
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("header and query credentials are forbidden in token and tokenless modes", async () => {
  for (const authToken of [VALID_TOKEN, undefined] as const) {
    const handle = await startTestSidecar(sidecarConfig({ ...(authToken === undefined ? {} : { authToken }) }));
    try {
      const authorizationResponse = await rawUpgrade(handle, {
        headers: [
          `Origin: ${ALLOWED_ORIGIN}`,
          "Authorization: Bearer forbidden",
          protocolHeader(SIDECAR_AUTH_SUBPROTOCOL),
        ],
      });
      const queryResponse = await rawUpgrade(handle, {
        path: "/ws?token=forbidden",
        headers: [
          `Origin: ${ALLOWED_ORIGIN}`,
          protocolHeader(SIDECAR_AUTH_SUBPROTOCOL),
        ],
      });
      assert.match(authorizationResponse, /^HTTP\/1\.1 400 /u);
      assert.match(authorizationResponse, /Authorization header credentials are forbidden/u);
      assert.match(queryResponse, /^HTTP\/1\.1 400 /u);
      assert.match(queryResponse, /Query parameter credentials are forbidden/u);
    } finally {
      await closeTestSidecar(handle);
    }
  }
});

void test("token mode returns 403 for wrong, padded, and malformed base64url credentials", async () => {
  const handle = await startTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }));
  try {
    const rejectedCredentials = [
      credentialHeader("fedcba9876543210"),
      `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}YWJjZA==`,
      `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}A`,
    ];
    for (const rejectedCredential of rejectedCredentials) {
      const response = await rawUpgrade(handle, {
        headers: [
          `Origin: ${ALLOWED_ORIGIN}`,
          protocolHeader(SIDECAR_AUTH_SUBPROTOCOL, rejectedCredential),
        ],
      });
      assert.match(response, /^HTTP\/1\.1 403 /u);
      assert.doesNotMatch(response, /500/u);
    }
  } finally {
    await closeTestSidecar(handle);
  }
});

void test("authenticated sockets select only the marker and stay mute", async () => {
  const config = sidecarConfig({ authToken: VALID_TOKEN });
  const handle = await startTestSidecar(config);
  const configuredToken = config.authToken;
  const credential = credentialSubprotocol(configuredToken);
  const webSocket = await openWebSocket(handle, [
    "unrelated-v1",
    SIDECAR_AUTH_SUBPROTOCOL,
    credential,
  ]);
  try {
    assert.equal(webSocket.protocol, SIDECAR_AUTH_SUBPROTOCOL);
    assert.notEqual(webSocket.protocol, credential);
    assert.equal(webSocket.readyState, WebSocket.OPEN);
    await assertSocketStaysMute(webSocket);
  } finally {
    await closeWebSocket(webSocket);
    await closeTestSidecar(handle);
  }
});
