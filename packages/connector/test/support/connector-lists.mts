import { readFile, writeFile } from "node:fs/promises";

import { CONNECTOR_PROTOCOL_VERSION, serializeFrame, type FeedEventListener, type RawAgentSnapshot } from "@cairn/contract/fleet";
import type { ListedPane } from "@cairn/herdr-client";

import { rewriteIdentityHints } from "../../src/agent-identities.ts";
import { createAgentIdentities, IdentityHintWriter } from "../../src/agent-identity-runtime.ts";
import { AgentProcessReader } from "../../src/agent-process-reader.ts";
import type { FleetConnectorOptions } from "../../src/connector.ts";
import { fakeSockets } from "./fake-socket.mts";
import { ManualTimer } from "./manual-timer.mts";
import { shutdownFixture } from "./shutdown-fixture.mts";

/**
 * A connector over a real identity store, fed lists as Herdr sends them, so a list's change counts only if the
 * connector writes it. The checked process is pid 11 started at 100; `state.startedAtMs` changes what a read finds.
 */
export function connectorLists(path: string, overrides: Partial<FleetConnectorOptions> = {}) {
  const state = { now: 0, startedAtMs: 100 as number | undefined, reads: [] as number[], failWrites: false, unreadable: false };
  const info = { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, argv: ["claude"] }] };
  const reader = new AgentProcessReader({ readProcessInfo: () => Promise.resolve(info), readStartedAtMs: (pid) => { if (pid === process.pid) state.reads.push(state.now); return Promise.resolve(state.startedAtMs); } });
  const identities = createAgentIdentities({ path, herdrSession: "default", timer: new ManualTimer(), processReader: reader,
    onDiagnostic: () => undefined,
    startCodexThreadServer: () => { throw new Error("no Codex"); }, startMuseSessionServer: () => { throw new Error("no Muse"); } });
  const hintWriter = new IdentityHintWriter(async (updates) => {
    if (state.failWrites) throw new Error("disk full");
    if (!state.unreadable) return await rewriteIdentityHints(path, updates);
    // Unreadable for this one write, as the lock's holder finds it.
    const kept = await readFile(path);
    await writeFile(path, "{");
    try { await rewriteIdentityHints(path, updates); }
    finally { await writeFile(path, kept); }
  }, () => undefined);
  const sockets = fakeSockets();
  let feed: FeedEventListener | undefined;
  const connector = shutdownFixture({
    socketFactory: sockets.factory, reconnectDelayTimer: new ManualTimer(), actionClock: () => state.now,
    feedSource: { nodeId: "gateway", subscribe: (listener) => { feed = listener; return () => { feed = undefined; }; } },
    agentIdentities: { ...identities, hintWriter },
    daemonClient: { request: () => Promise.reject(new Error("no daemon")) },
    ...overrides,
  });
  connector.start();
  sockets.latest().open();
  sockets.latest().receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "gateway", fence: 0 }));
  connector.daemonGenerationChanged(1);
  const list = async (agents: readonly RawAgentSnapshot[], panes: readonly ListedPane[]) => {
    connector.panesListed(panes);
    feed?.({ event: "agent.list", agents: [...agents] });
    await hintWriter.idle();
    await identities.processes?.rotations.idle();
  };
  return { connector, sockets, identities, state, list, feed: (agents: readonly RawAgentSnapshot[]) => feed?.({ event: "agent.list", agents: [...agents] }) };
}
