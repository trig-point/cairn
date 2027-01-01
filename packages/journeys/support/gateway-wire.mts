import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { CHECK_AGENT_MODELS, checkAgentModelAvailability, SIDECAR_AUTH_SUBPROTOCOL, type ClientMessage, type ServerMessage as Message } from "@cairn/contract";
import WebSocket from "ws";
import type { PlaneClient } from "./client.mts";
import { gatewayPrompt, gatewayReply, type GatewayKind } from "./gateway-request.mts";
import { poll } from "./gateway-services.mts";
import { bounded } from "./processes.mts";

export async function relayResponse(url: string, kind: GatewayKind, role: "pool" | "stream", signal: AbortSignal, secret?: string) {
  const endpoint = new URL(`/model-relay/v1/${role}`, url);
  if (role === "stream") endpoint.searchParams.set("balancer", kind);
  const socket = new WebSocket(endpoint, secret === undefined ? [SIDECAR_AUTH_SUBPROTOCOL] : [...machineSubprotocols(secret)]);
  try {
    return await bounded(new Promise<{ status: number; reason?: string | string[] }>((resolve, reject) => {
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve({ status: response.statusCode ?? 0, reason: response.headers["x-cairn-relay-refusal"] ?? "" });
      });
      socket.once("open", () => resolve({ status: 101 }));
      socket.on("error", reject);
    }), signal);
  } finally { socket.terminate(); }
}

export async function probeRefusals(url: string, kind: GatewayKind, memberSecret: string, signal: AbortSignal): Promise<void> {
  const replies = await Promise.all([
    relayResponse(url, kind, "pool", signal, memberSecret),
    relayResponse(url, kind, "stream", signal),
    relayResponse(url, kind, "stream", signal, randomUUID()),
  ]);
  assert.deepEqual(replies, [{ status: 403, reason: "not-gateway" }, { status: 403, reason: "denied" }, { status: 403, reason: "denied" }],
    "Relay must refuse the member pool and both unauthenticated streams");
}

export const gatewayLaneName = (marker: string) => `journey-gateway-${marker}`;
export function gatewayLane(client: Pick<PlaneClient, "send" | "wait" | "signal" | "messages">, nodeId: string, kind: GatewayKind, workingDirectory: string, marker: string) {
  const answer = (id: string) => (message: Message) => "requestId" in message && message.requestId === id
    && message.type !== "agent.spawn.delivered" && message.type !== "prompt.delivered";
  const call = (request: ClientMessage & { requestId: string }, description: string, signal = client.signal) => {
    client.send(request, signal);
    return client.wait(answer(request.requestId), description, signal);
  };
  const requestId = marker + "-spawn";
  let spawnSent = false;
  return {
    async request() {
      const status = client.messages.findLast(message => message.type === "agent.feed.status" && message.nodeId === nodeId);
      const availability = checkAgentModelAvailability(kind, status?.type === "agent.feed.status" ? status.launchModels : undefined);
      if (availability !== "available") throw new Error(`check-model-${availability}: ${CHECK_AGENT_MODELS[kind].model} ${availability === "unreported" ? "was not reported" : "is not available"}.`);
      client.send({ type: "agent.spawn", requestId, nodeId, name: gatewayLaneName(marker), kind, workingDirectory, parentAgentId: null, ...CHECK_AGENT_MODELS[kind] });
      spawnSent = true;
      const spawned = await client.wait(answer(requestId), "Gateway member lane did not start");
      assert.ok(spawned.type === "agent.spawned", "Gateway member lane refused");
      const { paneId, occurrenceId } = spawned;
      const state = await client.wait((message) => message.type === "agent.state" && message.nodeId === nodeId
        && message.paneId === paneId && message.occurrenceId === occurrenceId && message.state === "waiting" && message.sessionId !== null,
      "Gateway lane did not become ready");
      assert.ok(state.type === "agent.state" && state.sessionId !== null, "Gateway lane session is missing");
      const { sessionId } = state;
      const lease = await call({ type: "lease.claim", requestId: marker + "-lease", nodeId, sessionId }, "Gateway lane lease is missing");
      assert.ok(lease.type === "lease.granted", "Gateway lane lease was refused");
      const reply = await call({ type: "session.prompt", requestId: marker + "-model", nodeId, sessionId, occurrenceId,
        epoch: lease.epoch, prompt: gatewayPrompt + " " + marker }, "Gateway prompt was not accepted");
      assert.equal(reply.type, "prompt.accepted", `Gateway prompt was not accepted: ${JSON.stringify(reply)}`);
      return await poll("member gateway reply", client.signal, async () => {
        const recent = await call({ type: "pane.recent.read", requestId: randomUUID(), nodeId, paneId }, "Gateway pane could not be read");
        if (recent.type !== "pane.recent" || !recent.text.includes(gatewayReply)) return undefined;
        const port = recent.text.match(/GATEWAY client_listener=http:\/\/127\.0\.0\.1:(\d+)/u)?.[1];
        return port === undefined ? undefined : Number(port);
      });
    },
    async close(signal: AbortSignal) {
      if (!spawnSent) return;
      const spawned = await client.wait(answer(requestId), "Gateway spawn outcome is unknown", signal);
      if (spawned.type === "error" && !["delivery-unconfirmed", "spawn-failed"].includes(spawned.code)) return;
      assert.ok(spawned.type === "agent.spawned" && spawned.nodeId === nodeId, "Gateway spawn ownership is unconfirmed");
      const { paneId, agentId, occurrenceId } = spawned;
      const occurrence = (message: Message) => (message.type === "agent.state" || message.type === "agent.gone")
        && message.nodeId === nodeId && message.paneId === paneId && message.occurrenceId === occurrenceId;
      // A closed pane ends the lane; snapshot-absent and a kill ack are not deaths, so only a kill report then proves it.
      const departed = () => client.messages.some((message) => occurrence(message) && message.type === "agent.gone" && message.reason === "pane-closed");
      const kill = async (attempt: number) => {
        const known = client.messages.findLast((message) => occurrence(message) && message.type === "agent.state" && message.sessionId !== null);
        const sessionId = (known?.type === "agent.state" ? known.sessionId : spawned.sessionId) ?? `occurrence/${occurrenceId}`;
        const id = `${marker}-close-${attempt}`, earlier = new Set(client.messages);
        client.send({ type: "agent.kill", requestId: id, nodeId, sessionId, occurrenceId, epoch: 1, agentId, paneId, takeover: true }, signal);
        const result = await client.wait((message) => "requestId" in message && message.requestId === id
          && ["agent.kill.report", "agent.kill.stalled", "error"].includes(message.type), "Gateway lane close was not confirmed", signal);
        return { result, earlier };
      };
      if (departed()) return;
      const first = await kill(1);
      let { result } = first;
      // The sidecar can learn the session before this client does; retry once after its next report.
      if (result.type === "error" && ["target-not-found", "target-has-no-session"].includes(result.code)) {
        await client.wait((message) => !first.earlier.has(message) && occurrence(message), "Gateway lane target was not found", signal);
        if (departed()) return;
        ({ result } = await kill(2));
      }
      assert.ok(result.type === "agent.kill.report" && result.fullyRemoved, `Gateway lane close failed: ${JSON.stringify(result)}`);
    },
  };
}
