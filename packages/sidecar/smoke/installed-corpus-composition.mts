#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import WebSocket from "ws";
import { configSchema, type CairnConfigInput } from "@cairn/contract/config";
import { serializeConfig, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX } from "@cairn/contract";
import { composeSidecar, runClientHello } from "../src/index.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "../test/helpers.mts";

const [mode, configPath, relativePath, expectedCommit, contentPath] = process.argv.slice(2);
assert.ok(configPath !== undefined && (mode === "no-corpus" || mode === "read"));
const before = JSON.parse(await readFile(configPath, "utf8")) as CairnConfigInput;
if (mode === "read") {
  assert.equal(before.corpus?.canonicalNodeId, undefined);
  const enabled = { ...before, corpus: { ...before.corpus, canonicalNodeId: before.daemon.nodeId } };
  await writeConfigFileAtomically(configPath, serializeConfig(enabled, configPath), { replaceExisting: true });
  const reread = JSON.parse(await readFile(configPath, "utf8")) as CairnConfigInput;
  assert.ok(isDeepStrictEqual(reread, enabled), "reread must equal the schema-written enablement");
  const restored = { ...reread };
  if (before.corpus === undefined) delete restored.corpus;
  else restored.corpus = before.corpus;
  assert.ok(isDeepStrictEqual(restored, before), "only corpus.canonicalNodeId and an initially absent corpus object may differ");
}
const actual = configSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
const sidecar = await composeSidecar(actual, { onDiagnostic: () => {} });
let socket: WebSocket | undefined;
try {
  socket = new WebSocket(`ws://${sidecar.address.host}:${String(sidecar.address.port)}/ws`, [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${Buffer.from(actual.sidecar.authToken.reveal()).toString("base64url")}`], { origin: actual.sidecar.allowedOrigins[0]! });
  await once(socket, "open");
  await runClientHello(socket, { requestId: "snapshot-proof-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [], timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS });
  for (const type of mode === "no-corpus" ? ["corpus.status", "corpus.read"] : ["corpus.read"]) {
    const response = once(socket, "message");
    socket.send(JSON.stringify({ type, requestId: `snapshot-proof-${type}`, nodeId: actual.daemon.nodeId, ...(type === "corpus.read" ? { relativePath } : {}) }));
    const [bytes] = await response as [unknown];
    assert.ok(Buffer.isBuffer(bytes), "WebSocket response must be a byte buffer");
    const message = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (mode === "no-corpus") { assert.equal(message.type, "error"); assert.equal(message.code, "no-corpus"); }
    else {
      // The web reader serves only the host's authoring folder (CAI-3913); a snapshot install names none.
      assert.deepEqual([message.code, message.message], ["corpus-unavailable", "corpus.authoringRoot is not configured"], JSON.stringify(message));
      assert.ok(expectedCommit !== undefined && contentPath !== undefined);
      assert.notEqual(message.content, await readFile(contentPath, "utf8"));
    }
    process.stdout.write(`${JSON.stringify({ mode, response: message.type, code: message.code, snapshotCommit: expectedCommit, installedPort: actual.sidecar.port })}\n`);
  }
} finally {
  if (socket !== undefined && socket.readyState !== WebSocket.CLOSED) { const closed = once(socket, "close"); socket.close(); await closed; }
  await sidecar.close();
}
const nativeAddons = (process.report.getReport() as { sharedObjects: string[] }).sharedObjects.filter((path) => path.endsWith(".node"));
assert.deepEqual(nativeAddons, []);
process.stdout.write(`${JSON.stringify({ externalNativeAddons: nativeAddons, platform: process.platform, node: process.version })}\n`);
