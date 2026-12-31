import { randomUUID } from "node:crypto";
import type { GatewayMoveAgentsResultMessage, ServerMessage } from "@cairn/contract";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { sendAndWait, type PlaneConnection } from "@cairn/host-service/plane-client";

type Busy = Extract<GatewayMoveAgentsResultMessage["result"], { kind: "busy" }>;
type Stopped = Extract<GatewayMoveAgentsResultMessage["result"], { kind: "stopped" }>;
const PAUSE_POLL_MILLISECONDS = 1_000;

type PauseOptions = Readonly<{
  clock?: RetryClock;
  onWaiting?: (waitingOn: string[]) => void;
}>;

function checkReply(reply: ServerMessage, signal: AbortSignal, plane: PlaneConnection): void {
  signal.throwIfAborted();
  const closed = plane.closedError();
  if (closed !== undefined) throw closed;
  if (reply.type === "error") throw new Error(`Host refused the request: ${reply.code}: ${reply.message}`);
}

/** Waits for the host's pause. A reached pause does not prove the gateways have stopped. */
export async function waitForGatewayPause(plane: PlaneConnection, signal: AbortSignal, options: PauseOptions = {}): Promise<void> {
  const clock = options.clock ?? systemRetryClock;
  for (;;) {
    signal.throwIfAborted();
    const reply = await sendAndWait(plane, { type: "gateway.pause.request", requestId: randomUUID() }, signal);
    checkReply(reply, signal, plane);
    if (reply.type !== "gateway.pause.result") throw new Error(`Unexpected host reply: ${reply.type}`);
    if (reply.state === "reached") return;
    if (reply.state === "none") throw new Error("The host has no open gateway move");
    options.onWaiting?.(reply.waitingOn);
    await clock.wait(PAUSE_POLL_MILLISECONDS, signal);
  }
}

/** Reads the host's complete account of agents before the gateway stop. */
export async function readGatewayMoveAgents(plane: PlaneConnection, signal: AbortSignal): Promise<Busy> {
  signal.throwIfAborted();
  const reply = await sendAndWait(plane, { type: "gateway.move.agents.request", requestId: randomUUID() }, signal);
  checkReply(reply, signal, plane);
  if (reply.type !== "gateway.move.agents.result") throw new Error(`Unexpected host reply: ${reply.type}`);
  if (reply.result.kind !== "busy") throw new Error(`Cannot read busy agents: ${reply.result.kind}`);
  return reply.result;
}

/** Reads the host's account of what happened to the earlier agents. */
export async function readGatewayMoveStoppedAgents(plane: PlaneConnection, earlier: Busy, signal: AbortSignal): Promise<Stopped> {
  signal.throwIfAborted();
  const reply = await sendAndWait(plane, {
    type: "gateway.move.agents.request", requestId: randomUUID(), busy: [...earlier.busy, ...earlier.notKnown],
  }, signal);
  checkReply(reply, signal, plane);
  if (reply.type !== "gateway.move.agents.result") throw new Error(`Unexpected host reply: ${reply.type}`);
  if (reply.result.kind !== "stopped") throw new Error(`Cannot read stopped agents: ${reply.result.kind}`);
  return reply.result;
}
