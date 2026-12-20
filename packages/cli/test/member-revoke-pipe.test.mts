import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import net, { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { mock } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { resolveSelfRevokeSocketPath } from "@cairn/contract/config";
import { CONNECTOR_PROTOCOL_VERSION, decodeSocketText } from "@cairn/contract/fleet";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";

let client: Socket | undefined;
mock.module("node:net", { namedExports: { ...net, connect: (path: string) => {
  client = connect(path);
  return client;
} } });
const { requestMemberRevoke } = await import("../src/member-revoke.ts");

void test("member keeps its pipe open until the connector flushes the reply before revoked exit", {
  timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS,
}, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "revoke-"));
  const socketPath = resolveSelfRevokeSocketPath(root);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(typeof address !== "string" && address !== null);
  const requested = Promise.withResolvers<{ peer: WebSocket; requestId: string }>();
  server.on("connection", (peer) => peer.on("message", (bytes) => {
    const frame = JSON.parse(decodeSocketText(bytes)) as { type: string; requestId: string };
    if (frame.type === "connector.hello") peer.send(JSON.stringify({
      type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      nodeId: "revoke-member", fence: 0, modelGateway: { mode: "own-logins" },
    }));
    if (frame.type === "connector.revoke.self") requested.resolve({ peer, requestId: frame.requestId });
  }));
  const child = spawn(process.execPath, [
    fileURLToPath(new URL("../../connector/test/support/self-revoke-peer.mts", import.meta.url)),
    socketPath, `ws://127.0.0.1:${address.port}/connector`,
  ], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr!.on("data", (bytes) => { stderr += String(bytes); });
  try {
    const [credential] = await once(child, "message") as [{ nodeId: string; secret: string }];
    const answer = requestMemberRevoke({ ...credential, socketPath });
    const { peer, requestId } = await requested.promise;
    assert.ok(client);
    assert.equal(client.writableEnded, false, "ending the request starts Windows pipe EOF before the host reply");
    peer.send(JSON.stringify({ type: "connector.revoke.self.reply", requestId, result: { kind: "committed", generation: 14 } }));
    peer.close(4403, "revoked");
    assert.deepEqual(await answer, { kind: "committed", generation: 14 });
    assert.equal((await exited)[0], 3, stderr);
  } finally {
    client?.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
