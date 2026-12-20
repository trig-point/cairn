import assert from "node:assert/strict";
import test from "node:test";
import { parseServerMessage, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, type ServerMessage } from "@cairn/contract";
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
import type { CorpusInboxHandler, CorpusInboxRequest } from "../src/corpus-inbox/index.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, MessageRouter } from "../src/router/index.ts";

const OPERATOR_EMAIL = "operator@cairn.invalid";
const KEY_ID = "cairn-secret-refusal-key";
const CANONICAL_NODE_ID = "office-mac";
const DISPLAY = "_global/personal/cairn/‹redacted:GitHub personal access token›.md";

function secretDetected(requestId: string): ServerMessage {
  return {
    type: "error",
    requestId,
    code: "corpus-inbox-refused",
    corpusInboxRefusal: "secret-detected",
    message: "not promoted: this entry contains token-like content (GitHub personal access token at line 7)",
    secretScan: {
      findings: [
        { kind: "GitHub personal access token", where: "text", line: 7, column: null },
        { kind: "credential assignment", where: "frontmatter", line: 3, column: 1 },
        { kind: "GitHub personal access token", where: "path", line: null, column: null },
      ],
      topicProposal: false,
      destinationSha256: "d".repeat(64),
      destinationDisplay: DISPLAY,
    },
  };
}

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

/** The composed router, with an inbox handler that answers every promote the way the canonical machine refuses. */
function refusingRouter(reply: (message: CorpusInboxRequest) => ServerMessage): MessageRouter {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const handler = { handle: (message: CorpusInboxRequest) => Promise.resolve(reply(message)) } as unknown as CorpusInboxHandler;
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, { corpusInboxHandler: handler });
  return new MessageRouter({
    dispositions: controller.createDispositionTable(),
    nodeIdDefault: CANONICAL_NODE_ID,
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => controller.closeConnection(context),
  });
}

/** Negotiates at most `maxVersion`, sends one promote, and returns the frame that answers it. */
async function promoteReply(port: number, host: string, assertion: string, maxVersion: number): Promise<Record<string, unknown>> {
  const socketUrl = new URL("/ws", "ws://127.0.0.1");
  socketUrl.hostname = host;
  socketUrl.port = String(port);
  const socket = new WebSocket(socketUrl, [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: ALLOWED_ORIGIN,
    headers: { "Cf-Access-Jwt-Assertion": assertion },
  });
  try {
    return await withTestDeadline(
      new Promise<Record<string, unknown>>((resolve, reject) => {
        socket.once("open", () => {
          socket.send(JSON.stringify({
            type: "hello",
            requestId: "hello-1",
            protocolVersions: { min: PROTOCOL_VERSION_MIN, max: maxVersion },
            capabilities: [],
          }));
        });
        socket.on("message", (data: Buffer) => {
          const frame = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
          if (frame.type === "hello.ack") {
            assert.equal(frame.protocolVersion, maxVersion);
            socket.send(JSON.stringify({
              type: "corpus.promote",
              requestId: "promote-1",
              nodeId: CANONICAL_NODE_ID,
              stagedRelativePath: "_inbox/_global/personal/cairn/notes.md",
              researchOverride: null,
            }));
          } else if (frame.requestId === "promote-1") {
            resolve(frame);
          }
        });
        socket.once("error", (error: Error) => reject(error));
      }),
      "corpus.promote reply",
      2_000,
    );
  } finally {
    await closeWebSocket(socket);
  }
}

void test("a browser receives the typed secret refusal (CAI-2067)", async () => {
  const { assertion, keySet } = await signedAssertion();
  const router = refusingRouter((message) => secretDetected(message.requestId));
  const handle = await startHandshakeTestSidecar(sidecarConfig({ access: true, authToken: VALID_TOKEN }), {
    accessKeySet: keySet,
    onConnection: (connection) => router.onConnection(connection),
  });
  try {
    const current = await promoteReply(handle.address.port, handle.address.host, assertion, PROTOCOL_VERSION_MIN);
    assert.deepEqual(parseServerMessage(current), secretDetected("promote-1"));

  } finally {
    router.close();
    await closeTestSidecar(handle);
  }
});
