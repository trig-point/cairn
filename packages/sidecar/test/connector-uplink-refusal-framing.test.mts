import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import test, { } from "node:test";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import {
  FLEET_REFUSAL_HEADER,
  FLEET_REFUSAL_DENIED,
  FLEET_REFUSAL_REVOKED,
  FLEET_REFUSAL_UNAVAILABLE,
  MEMBER_QUALIFICATION_PATH,
  machineSubprotocols,
  type MachineCredential,
} from "@cairn/contract/fleet";
import {
  MemoryRevocationStore,
  RevocableMachineRegistry,
  StaticMachineRegistry,
  machineSecretHash,
  type MachineCredentialVerifier,
} from "../src/connector-uplink/registry.ts";
import { startUplink } from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const REVOKED_SECRET = "a-secret-since-revoked-here";

type RawRefusal = Readonly<{ text: string; closed: boolean }>;

/**
 * A raw socket sees the bytes the server wrote, in order, and when it closed. A proxy in front of
 * the sidecar forwards exactly this, so a client library's tolerance must not stand in for it.
 */
async function rawRefusal(port: number, subprotocols: readonly string[], path = "/connector"): Promise<RawRefusal> {
  const socket = connect(port, "127.0.0.1");
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  const closed = new Promise<RawRefusal>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("close", () => resolve({ text: Buffer.concat(chunks).toString("latin1"), closed: true }));
  });
  socket.write(
    [
      `GET ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      `Sec-WebSocket-Protocol: ${subprotocols.join(", ")}`,
      "",
      "",
    ].join("\r\n"),
  );
  try {
    return await awaitUplinkOperation(closed, "the refused socket closes");
  } finally {
    socket.destroy();
  }
}

function assertWholeRefusal(refusal: RawRefusal, statusLine: string, refusalValue: string): void {
  assert.equal(refusal.closed, true, "the server closes the refused socket");
  const [head, body] = refusal.text.split("\r\n\r\n");
  assert.notEqual(body, undefined, "the response head is terminated by a blank line");
  assert.equal(body, "", "nothing follows the response head");
  const [firstLine, ...headerLines] = (head ?? "").split("\r\n");
  assert.equal(firstLine, statusLine);
  const headers = new Map(
    headerLines.map((line) => {
      const separator = line.indexOf(":");
      return [line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim()] as const;
    }),
  );
  assert.equal(headers.get(FLEET_REFUSAL_HEADER.toLowerCase()), refusalValue);
  assert.equal(headers.get("content-length"), "0", "a proxy can tell the empty body is complete");
  assert.equal(headers.get("connection"), "close");
}

async function refusalFrom(verifier: MachineCredentialVerifier, subprotocols: readonly string[], path?: string): Promise<RawRefusal> {
  let refusal: RawRefusal | undefined;
  await withBoundedUplinkFixture(
    async (register) =>
      await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier, helloTimeoutMs: 2_000, localNodeId: "host-node",
        incarnation: "12345678-1234-4234-8234-123456789abc", modelGatewayFor: () => { throw new Error("fixture gateway state unavailable"); } }),
    async (server) => {
      refusal = await rawRefusal(server.address().port, subprotocols, path);
    },
  );
  assert.ok(refusal !== undefined);
  return refusal;
}

void test("a denied dial gets a whole 403 with Content-Length 0 and the socket closes", async () => {
  const refusal = await refusalFrom(new StaticMachineRegistry([CREDENTIAL]), [SIDECAR_AUTH_SUBPROTOCOL]);
  assertWholeRefusal(refusal, "HTTP/1.1 403 Forbidden", FLEET_REFUSAL_DENIED);
});

void test("a revoked credential gets a whole 403 with Content-Length 0 and the socket closes", async () => {
  const registry = new RevocableMachineRegistry();
  await new MemoryRevocationStore().commit(registry.snapshot);
  registry.applySnapshot({ generation: 2, admitted: [], revokedHashes: [machineSecretHash(REVOKED_SECRET)] });
  const refusal = await refusalFrom(registry, machineSubprotocols(REVOKED_SECRET));
  assertWholeRefusal(refusal, "HTTP/1.1 403 Forbidden", FLEET_REFUSAL_REVOKED);
});

void test("an unavailable verifier gets a whole 503 with Content-Length 0 and the socket closes", async () => {
  const refusal = await refusalFrom(
    { availability: () => "unavailable", resolve: () => ({ kind: "unavailable" }), resolveHash: () => ({ kind: "unavailable" }) },
    machineSubprotocols(CREDENTIAL.secret),
  );
  assertWholeRefusal(refusal, "HTTP/1.1 503 Service Unavailable", FLEET_REFUSAL_UNAVAILABLE);
});

void test("member qualification authenticates before parsing and frames every refusal", async () => {
  const registry = new RevocableMachineRegistry({ generation: 1, revokedHashes: [machineSecretHash(REVOKED_SECRET)],
    admitted: [{ nodeId: CREDENTIAL.nodeId, secretHash: machineSecretHash(CREDENTIAL.secret), credentialGeneration: 1 }] });
  const id = "12345678-1234-4234-8234-123456789abc";
  const valid = `?incarnation=${id}&launchId=${id}`;
  const malformed = `${valid}&previousLegId=invalid`;
  for (const [secret, query, status, marker] of [
    [CREDENTIAL.secret, malformed, "400 Bad Request", FLEET_REFUSAL_DENIED],
    [CREDENTIAL.secret, `${valid}&launchId=${id}`, "400 Bad Request", FLEET_REFUSAL_DENIED],
    [CREDENTIAL.secret, `${valid}&extra=1`, "400 Bad Request", FLEET_REFUSAL_DENIED],
    ["unknown-fixture-secret", malformed, "403 Forbidden", FLEET_REFUSAL_DENIED],
    [REVOKED_SECRET, malformed, "403 Forbidden", FLEET_REFUSAL_REVOKED],
    [CREDENTIAL.secret, "", "503 Service Unavailable", FLEET_REFUSAL_UNAVAILABLE],
  ] as const) {
    assertWholeRefusal(await refusalFrom(registry, machineSubprotocols(secret), MEMBER_QUALIFICATION_PATH + query), `HTTP/1.1 ${status}`, marker);
  }
});
