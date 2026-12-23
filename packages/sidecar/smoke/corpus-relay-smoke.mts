#!/usr/bin/env node
/*
 * A member's relayed corpus write over the real uplink (CAI-2603): the sidecar's WebSocket server on
 * loopback, the canonical connector's real ActionExecutor on one real socket, and the member in its
 * own process sending connector.corpus.write and printing the reply it reads back. The publisher is
 * a counter.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ActionExecutor, type ActionControlLink } from "@cairn/connector";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  parseSidecarFrame,
  type CorpusWriteActionPayload,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { WebSocket } from "ws";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort } from "../src/connector-uplink/machine-authority.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { CorpusWriteHandler } from "../src/corpus-write/index.ts";

const MEMBER: MachineCredential = { nodeId: "relay-member", secret: "relay-member-smoke-secret" };
const CANONICAL: MachineCredential = { nodeId: "relay-canonical", secret: "relay-canonical-smoke-secret" };
const SIDECAR_PACKAGE = dirname(dirname(fileURLToPath(import.meta.url)));

function emit(step: string, fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), step, ...fields })}\n`);
}

function hello(capabilities: readonly string[]): string {
  return JSON.stringify({
    type: "connector.hello",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
    capabilities,
  });
}

const server = await ConnectorUplinkServer.start({
  bindHost: "127.0.0.1",
  port: 0,
  verifier: new StaticMachineRegistry([MEMBER, CANONICAL]),
  helloTimeoutMs: 5_000,
  onDiagnostic: (message) => emit("sidecar-diagnostic", { message }),
});
const authority = new MachineAuthorityRegistry({ sendOnControlLeg: (nodeId, frame) => server.sendOnControlLeg(nodeId, frame) });
server.useAuthority(authority);
authority.bindDispatcher(server.actionDispatcher as unknown as AuthorityDispatcherPort);
server.useCorpusRelay(new CorpusWriteHandler({
  authority,
  canonicalNodeId: CANONICAL.nodeId,
  capabilitiesFor: (nodeId) => server.actionCapabilitiesFor(nodeId),
  isConnectedFor: (nodeId) => server.hasControlLeg(nodeId),
  callDeadlineMs: 10_000,
}));
const uplinkUrl = `ws://127.0.0.1:${String(server.address().port)}/connector`;
emit("sidecar-listening", { uplinkUrl });

const published: CorpusWriteActionPayload[] = [];
const canonicalSocket = new WebSocket(uplinkUrl, [...machineSubprotocols(CANONICAL.secret)]);
const link: ActionControlLink = { send: (text) => canonicalSocket.send(text) };
const executor = new ActionExecutor({
  nodeId: CANONICAL.nodeId,
  client: { request: () => Promise.reject(new Error("a corpus write never reaches the daemon")) },
  maxBudgetMilliseconds: 10_000,
  maxOutstandingActions: 4,
  isCurrentLink: (candidate) => candidate === link,
  corpusPublisher: {
    publish: (payload) => {
      if (payload.kind === "knowledge-record") throw new Error("Expected a document write");
      published.push(payload);
      return Promise.resolve({
        outcome: "written",
        written: {
          kind: payload.kind,
          stagedRelativePath: "_inbox/_global/personal/cairn/2026-10-12-relay-smoke.md",
          promotesTo: "_global/personal/cairn/2026-10-12-relay-smoke.md",
          bytesWritten: 32,
          contentSha256: "e".repeat(64),
          writeResult: {},
          updateResult: null,
          handoffResult: null,
        },
      });
    },
  },
});
const canonicalReady = Promise.withResolvers<void>();
canonicalSocket.on("message", (data: Buffer) => {
  const frame = parseSidecarFrame(data.toString("utf8"));
  if (frame.type === "connector.fence") {
    canonicalSocket.send(JSON.stringify({ type: "connector.fence.ack", fence: frame.fence, legId: "smoke", daemonGeneration: 1 }));
    canonicalReady.resolve();
  }
  if (frame.type === "connector.action.request") {
    executor.receive(frame, link);
  }
});
canonicalSocket.on("open", () => {
  canonicalSocket.send(hello(["corpus.write"]));
  canonicalSocket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
});
await canonicalReady.promise;
emit("canonical-admitted", { nodeId: CANONICAL.nodeId });

// The member runs in its own process, so the frame crosses a real socket from a separate client.
const request = {
  type: "connector.corpus.write",
  requestId: "smoke-relay-1",
  operationId: "smoke:relay-operation-1",
  canonicalNodeId: CANONICAL.nodeId,
  payload: { kind: "write", relativePath: "_global/personal/cairn/2026-10-12-relay-smoke.md", content: "# Relay smoke\n" },
};
const member = spawn(process.execPath, [
  join(SIDECAR_PACKAGE, "smoke", "corpus-relay-member.mts"),
  uplinkUrl,
  JSON.stringify(machineSubprotocols(MEMBER.secret)),
  hello([]),
  JSON.stringify(request),
], { cwd: SIDECAR_PACKAGE, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
let memberOutput = "";
member.stdout.on("data", (chunk: Buffer) => {
  memberOutput += chunk.toString("utf8");
});
const exitCode = await new Promise<number | null>((resolve) => member.on("exit", resolve));
emit("member-exited", { exitCode, pid: member.pid });
assert.equal(exitCode, 0, `the member exited with code ${String(exitCode)}`);
const reply = JSON.parse(memberOutput) as Readonly<{ operationId: string; result: Readonly<{ outcome: string }> }>;
emit("member-reply", { reply });

assert.equal(reply.operationId, request.operationId);
assert.equal(reply.result.outcome, "written");
assert.equal(published.length, 1);
assert.equal(published[0]?.source, `cairn-plane:node:${MEMBER.nodeId}`);
emit("published", { source: published[0]?.source, count: published.length });

canonicalSocket.close();
await server.close();
emit("done", { ok: true });
