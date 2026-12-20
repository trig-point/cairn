import assert from "node:assert/strict";
import test from "node:test";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
} from "@cairn/contract";
import { SecretValue } from "@cairn/contract/config";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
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
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { CorpusInboxHandler } from "../src/corpus-inbox/index.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, MessageRouter } from "../src/router/index.ts";
import type { SidecarHandle } from "../src/sidecar.ts";

const OPERATOR_EMAIL = "operator@cairn.invalid";
const KEY_ID = "cairn-inbox-test-key";
const CANONICAL_NODE_ID = "office-mac";

async function signedAssertion(): Promise<Readonly<{ assertion: string; keySet: ReturnType<typeof createLocalJWKSet> }>> {
  const pair = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = await exportJWK(pair.publicKey);
  const nowSeconds = Math.floor(Date.now() / 1_000);
  const assertion = await new SignJWT({ type: "app", email: OPERATOR_EMAIL })
    .setProtectedHeader({ alg: "RS256", kid: KEY_ID, typ: "JWT" })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`)
    .setAudience(ACCESS_AUDIENCE_TAG)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + 3_600)
    .sign(pair.privateKey);
  return {
    assertion,
    keySet: createLocalJWKSet({ keys: [{ ...publicJwk, kid: KEY_ID, alg: "RS256", use: "sig" }] }),
  };
}

/** The composed router with only the inbox handler, over a canonical node whose connector is absent. */
function inboxRouter(): MessageRouter {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    corpusInboxHandler: new CorpusInboxHandler({
      authority: new MachineAuthorityRegistry({ sendOnControlLeg: () => false }),
      canonicalNodeId: CANONICAL_NODE_ID,
      capabilitiesFor: () => ["corpus.inbox"],
      isConnectedFor: () => false,
      callDeadlineMs: 1_000,
    }),
  });
  return new MessageRouter({
    dispositions: controller.createDispositionTable(),
    nodeIdDefault: CANONICAL_NODE_ID,
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => controller.closeConnection(context),
  });
}

function openSocket(handle: SidecarHandle, credential: Readonly<{ assertion?: string; token?: string }>): WebSocket {
  const socketUrl = new URL("/ws", "ws://127.0.0.1");
  socketUrl.hostname = handle.address.host;
  socketUrl.port = String(handle.address.port);
  const protocols = [SIDECAR_AUTH_SUBPROTOCOL];
  if (credential.token !== undefined) {
    protocols.push(credentialSubprotocol(new SecretValue(credential.token)));
  }
  return new WebSocket(socketUrl, protocols, {
    origin: ALLOWED_ORIGIN,
    headers: credential.assertion === undefined ? {} : { "Cf-Access-Jwt-Assertion": credential.assertion },
  });
}

/** Completes the hello, sends one corpus.inbox, and returns the frame that answers it. */
async function inboxReply(socket: WebSocket): Promise<Record<string, unknown>> {
  return await withTestDeadline(
    new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.once("open", () => {
        socket.send(JSON.stringify({
          type: "hello",
          requestId: "hello-1",
          protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
          capabilities: [],
        }));
      });
      socket.on("message", (data: Buffer) => {
        const frame = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (frame.type === "hello.ack") {
          socket.send(JSON.stringify({ type: "corpus.inbox", requestId: "inbox-1", nodeId: CANONICAL_NODE_ID }));
        } else if (frame.requestId === "inbox-1") {
          resolve(frame);
        }
      });
      socket.once("error", (error: Error) => reject(error));
    }),
    "corpus.inbox reply",
    2_000,
  );
}

void test("a token-authenticated socket is refused the inbox and an Access-authenticated one is routed", async () => {
  const { assertion, keySet } = await signedAssertion();
  const router = inboxRouter();
  const handle = await startHandshakeTestSidecar({
    ...sidecarConfig({ authToken: VALID_TOKEN }),
    access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: OPERATOR_EMAIL },
  }, {
    accessKeySet: keySet,
    onConnection: (connection) => router.onConnection(connection),
  });
  try {
    const tokenSocket = openSocket(handle, { token: VALID_TOKEN });
    const tokenReply = await inboxReply(tokenSocket);
    assert.equal(tokenReply.type, "error");
    assert.equal(tokenReply.code, "operator-session-required");
    await closeWebSocket(tokenSocket);

    const operatorSocket = openSocket(handle, { assertion });
    const operatorReply = await inboxReply(operatorSocket);
    // Past the session gate: the next check is whether the canonical connector is connected.
    assert.equal(operatorReply.code, "machine-not-connected");
    await closeWebSocket(operatorSocket);
  } finally {
    router.close();
    await closeTestSidecar(handle);
  }
});
