#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import type { AgentStateMessage, ClientMessage, ServerMessage, TranscriptPageMessage } from "@cairn/contract";
import { PlaneClient } from "./client.mts";
import type { JourneyHarness } from "./harness.mts";
import { bounded } from "./processes.mts";

export type Lane = AgentStateMessage & { nodeId: string; sessionId: string };

export class MemberSocketGate {
  private blocked = false;
  private readonly sockets = new Set<Socket>();
  private target: URL | undefined;
  private readonly server = createServer((incoming) => {
    this.track(incoming);
    if (this.blocked) { incoming.destroy(); return; }
    const target = this.target!;
    const outgoing = connect(Number(target.port), target.hostname);
    this.track(outgoing);
    outgoing.on("error", (error) => { console.log(`TRANSPORT ${error.message}`); incoming.destroy(); });
    incoming.on("close", () => outgoing.destroy());
    outgoing.on("close", () => incoming.destroy());
    incoming.pipe(outgoing).pipe(incoming);
  });
  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("error", (error) => console.log(`TRANSPORT ${error.message}`));
    socket.once("close", () => this.sockets.delete(socket));
  }
  async address(nodeId: string, direct: string, signal: AbortSignal): Promise<string> {
    if (nodeId !== "journey-b") return direct;
    assert.equal(this.target, undefined, "Gate must attach to only one member");
    this.target = new URL(direct);
    this.server.listen({ port: 0, host: "127.0.0.1" });
    await once(this.server, "listening", { signal });
    const address = this.server.address();
    assert.ok(address !== null && typeof address !== "string");
    const proxy = new URL(direct);
    proxy.port = String(address.port);
    return proxy.href;
  }
  async cut(signal: AbortSignal): Promise<void> {
    assert.ok(this.sockets.size > 0, "B must have a real connection before cutting it");
    this.blocked = true;
    await this.disconnect(signal);
    console.log("SOCKET B cut; reconnect held");
  }
  resume(): void {
    this.blocked = false;
    for (const socket of this.sockets) socket.destroy();
    console.log("SOCKET B reconnect released");
  }
  private async disconnect(signal: AbortSignal): Promise<void> {
    await Promise.all([...this.sockets].map(async (socket) => {
      const closed = once(socket, "close", { signal });
      socket.destroy();
      await closed;
    }));
  }
  async close(signal: AbortSignal): Promise<void> {
    this.blocked = true;
    try {
      await this.disconnect(signal);
    } finally {
      // A redial can arrive after disconnect snapshots the socket set.
      for (const socket of this.sockets) socket.destroy();
      if (this.server.listening) await bounded(new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve())), signal);
    }
  }
}

async function response(client: PlaneClient, message: ClientMessage): Promise<ServerMessage> {
  assert.ok("requestId" in message);
  client.send(message);
  return client.wait((reply) => "requestId" in reply && reply.requestId === message.requestId, `No reply to ${message.type} ${message.requestId}`);
}

export async function spawnLane(harness: JourneyHarness, nodeId: string): Promise<Lane> {
  const client = harness.client!;
  const workingDirectory = harness.workingDirectories.get(nodeId);
  assert.ok(workingDirectory !== undefined);
  const requestId = randomUUID();
  client.send({ type: "agent.spawn", requestId, nodeId, name: `reconnect-${nodeId}`, kind: "claude", workingDirectory, parentAgentId: null });
  const spawned = await client.wait((message) => "requestId" in message && message.requestId === requestId && message.type !== "agent.spawn.delivered", "Lane spawn did not settle");
  assert.equal(spawned.type, "agent.spawned", JSON.stringify(spawned));
  if (spawned.type !== "agent.spawned") throw new Error("Lane spawn failed");
  assert.equal(spawned.nodeId, nodeId);
  const state = await client.wait((message) => message.type === "agent.state" && message.nodeId === nodeId && message.paneId === spawned.paneId && message.sessionId !== null && message.state === "waiting", "Lane never became ready");
  assert.ok(state.type === "agent.state" && state.sessionId !== null);
  return { ...state, nodeId, sessionId: state.sessionId };
}

export async function inventory(harness: JourneyHarness) {
  const client = new PlaneClient(harness.plane!.address, harness.signal);
  try {
    await client.connect();
    for (const nodeId of harness.plane!.members) {
      await socketRead(client, nodeId);
    }
    const lanes = new Map<string, object>();
    for (const message of client.messages) {
      if (message.type === "agent.state") lanes.set(`${message.nodeId}/${message.paneId}`, {
        nodeId: message.nodeId, paneId: message.paneId, sessionId: message.sessionId, agentId: message.agentId,
        name: message.name, parentAgentId: message.parentAgentId,
      });
      if (message.type === "agent.gone") lanes.delete(`${message.nodeId}/${message.paneId}`);
    }
    return [...lanes].sort(([left], [right]) => left.localeCompare(right)).map(([, lane]) => lane);
  } finally { client.close(); }
}

export async function claim(client: PlaneClient, lane: Lane): Promise<number> {
  const reply = await response(client, { type: "lease.claim", requestId: randomUUID(), nodeId: lane.nodeId, sessionId: lane.sessionId });
  assert.equal(reply.type, "lease.granted", JSON.stringify(reply));
  assert.ok(reply.type === "lease.granted");
  return reply.epoch;
}

/** Sends a prompt and returns the wait for its result, so a caller can act while the prompt is held. */
export function sendPrompt(client: PlaneClient, lane: Pick<Lane, "nodeId" | "sessionId"> & { occurrenceId?: string }, epoch: number, text: string): () => Promise<void> {
  const requestId = randomUUID();
  client.send({ type: "session.prompt", requestId, nodeId: lane.nodeId, sessionId: lane.sessionId,
    ...(lane.occurrenceId === undefined ? {} : { occurrenceId: lane.occurrenceId }), epoch, prompt: text, takeover: true });
  return () => promptAccepted(client, requestId);
}

async function promptAccepted(client: PlaneClient, requestId: string): Promise<void> {
  const reply = await client.wait((message) => "requestId" in message && message.requestId === requestId
    && message.type !== "prompt.delivered", "Prompt never settled");
  assert.equal(reply.type, "prompt.accepted", JSON.stringify(reply));
}

export async function prompt(client: PlaneClient, lane: Lane, epoch: number, text: string): Promise<void> {
  await sendPrompt(client, lane, epoch, text)();
}

/** Frames on one socket are read in order, so this reply proves the plane already took every earlier one. */
export async function socketRead(client: PlaneClient, nodeId: string): Promise<void> {
  const reply = await response(client, { type: "directory.resolve", requestId: randomUUID(), nodeId, path: "." });
  assert.equal(reply.type, "directory.resolved", JSON.stringify(reply));
}

export function currentLane(client: PlaneClient, previous: Lane): Lane {
  const state = client.messages.findLast((message) => message.type === "agent.state" && message.nodeId === previous.nodeId
    && message.paneId === previous.paneId && message.sessionId === previous.sessionId);
  assert.ok(state?.type === "agent.state" && state.sessionId !== null, "Reconnected lane must have a current wire identity");
  return { ...state, nodeId: previous.nodeId, sessionId: state.sessionId };
}

export async function transcriptAfter(client: PlaneClient, lane: Lane, marker: string): Promise<TranscriptPageMessage> {
  while (true) {
    const reply = await response(client, { type: "transcript.read", requestId: randomUUID(), nodeId: lane.nodeId,
      sessionId: lane.sessionId, vendor: "claude", direction: "before", limit: 100 });
    assert.equal(reply.type, "transcript.page", JSON.stringify(reply));
    assert.ok(reply.type === "transcript.page");
    assert.equal(reply.items.some((item) => item.kind === "agent" && item.text === "Journey prompted reply"), false,
      "Echo stand-in must include the prompt in its reply");
    if (reply.items.some((item) => item.kind === "agent" && item.text === `RECEIVED ${marker}`)) return reply;
  }
}
