import { hostname } from "node:os";
import WebSocket from "ws";
import { connectorJoinPendingSchema, connectorJoinSchema, defaultMachineName, decodeSocketText, JOIN_CLOSE, JOIN_LABEL_SUBPROTOCOL, JOIN_PROTOCOL_VERSIONS, JOIN_PROGRESS_SUBPROTOCOL,
  JOIN_UPGRADE_REFUSALS, JOIN_UPLINK_PATH, machineSubprotocols, type ConnectorJoinFrame, type JoinOs, type JoinAdmissionPhase } from "@cairn/contract/fleet";
import { joinComparisonValue } from "@cairn/contract/fleet-revocation";
import type { AdmissionClock, AdmissionSocketFactory } from "./admission-probe.ts";

type JoinResult = Readonly<{ kind: "pending"; comparisonValue: string; requestId: string; phase?: JoinAdmissionPhase }>
  | Readonly<{ kind: "retry" | "stopped" | "already-admitted" | "cancelled" | "timeout" }>;
type JoinInputs = Readonly<{
  url: string; nodeId: string; secret: string; os: JoinOs; machineLabel?: string;
  clock: AdmissionClock; deadline: number; signal: AbortSignal; socket?: AdmissionSocketFactory;
  approvalWindowMilliseconds?: number;
  onPending?: (comparisonValue: string, deadline: number) => void;
  onPhase?: (phase: JoinAdmissionPhase) => void;
}>;

function pendingJoinDeadline(inputs: JoinInputs, deadline: number): number {
  return inputs.approvalWindowMilliseconds === undefined ? deadline : inputs.clock.now() + inputs.approvalWindowMilliseconds;
}

function reportJoinPhase(phase: JoinAdmissionPhase | undefined, previous: JoinAdmissionPhase | undefined, notify: JoinInputs["onPhase"]): JoinAdmissionPhase | undefined {
  if (phase !== undefined && phase !== previous) notify?.(phase);
  return phase ?? previous;
}

export async function requestMemberJoin(inputs: JoinInputs): Promise<JoinResult> {
  const url = new URL(inputs.url);
  url.pathname = JOIN_UPLINK_PATH;
  url.search = "";
  url.hash = "";
  const frame = connectorJoinSchema.parse({ type: "connector.join", protocolVersion: JOIN_PROTOCOL_VERSIONS[0],
    nodeId: inputs.nodeId, machineName: defaultMachineName(hostname(), inputs.nodeId), os: inputs.os });
  const comparisonValue = joinComparisonValue(inputs.secret);
  let backoff = 2_500;
  let deadline = inputs.deadline;
  let pending: Extract<JoinResult, { kind: "pending" }> | undefined;
  let phase: JoinAdmissionPhase | undefined;
  while (!inputs.signal.aborted && inputs.clock.now() < deadline) {
    const result = await joinAttempt({ ...inputs, deadline }, url.href, frame, comparisonValue);
    if (result.kind === "pending") {
      if (pending !== undefined && pending.requestId !== result.requestId) return { kind: "stopped" };
      if (pending === undefined) {
        pending = result;
        deadline = pendingJoinDeadline(inputs, deadline);
        inputs.onPending?.(result.comparisonValue, deadline);
      }
      phase = reportJoinPhase(result.phase, phase, inputs.onPhase);
      if (inputs.approvalWindowMilliseconds === undefined) return result;
    } else if (result.kind !== "retry") return result;
    const remaining = deadline - inputs.clock.now();
    if (remaining <= 0) break;
    await inputs.clock.wait(Math.min(backoff, remaining), inputs.signal);
    backoff = Math.min(backoff * 2, 10_000);
  }
  return { kind: inputs.signal.aborted ? "cancelled" : "timeout" };
}

function joinAttempt(inputs: JoinInputs, url: string, frame: ConnectorJoinFrame, comparisonValue: string): Promise<JoinResult> {
  if (inputs.signal.aborted) return Promise.resolve({ kind: "cancelled" });
  return new Promise((settle) => {
    const timeout = Math.min(5_000, inputs.deadline - inputs.clock.now());
    let socket: WebSocket;
    try {
      const protocols = [...machineSubprotocols(inputs.secret), JOIN_PROGRESS_SUBPROTOCOL, JOIN_LABEL_SUBPROTOCOL];
      socket = inputs.socket === undefined
        ? new WebSocket(url, protocols, { handshakeTimeout: timeout, followRedirects: false, maxPayload: 4_096 })
        : inputs.socket(url, protocols, timeout);
    } catch { settle({ kind: "retry" }); return; }
    let finished = false;
    const abort = () => finish({ kind: "cancelled" });
    const cancelTimer = inputs.clock.schedule(() => finish({ kind: "retry" }), timeout);
    function finish(result: JoinResult): void {
      if (finished) return;
      finished = true;
      cancelTimer();
      inputs.signal.removeEventListener("abort", abort);
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      settle(result);
    }
    inputs.signal.addEventListener("abort", abort, { once: true });
    if (inputs.signal.aborted) { abort(); return; }
    socket.on("open", () => {
      try {
        const payload = socket.protocol === JOIN_LABEL_SUBPROTOCOL && inputs.machineLabel !== undefined
          ? { ...frame, machineLabel: inputs.machineLabel } : frame;
        socket.send(JSON.stringify(payload));
      } catch { finish({ kind: "retry" }); }
    });
    socket.on("message", (bytes, binary) => {
      try {
        const parsed = binary ? undefined : connectorJoinPendingSchema.safeParse(JSON.parse(decodeSocketText(bytes)));
        finish(parsed?.success && parsed.data.comparisonValue === comparisonValue
          ? { kind: "pending", comparisonValue, requestId: parsed.data.requestId,
            ...((socket.protocol === JOIN_LABEL_SUBPROTOCOL || socket.protocol === JOIN_PROGRESS_SUBPROTOCOL)
              && parsed.data.phase !== undefined ? { phase: parsed.data.phase } : {}) } : { kind: "stopped" });
      } catch { finish({ kind: "stopped" }); }
    });
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      finish({ kind: response.statusCode === JOIN_UPGRADE_REFUSALS.unavailable.status ? "retry" : "stopped" });
    });
    socket.on("close", (code) => {
      const refusal = Object.values(JOIN_CLOSE).find((entry) => entry.code === code);
      finish({ kind: code === JOIN_CLOSE["already-admitted"].code ? "already-admitted"
        : refusal?.retryable === true || code === 1006 || code === 1001 ? "retry" : "stopped" });
    });
    socket.on("error", () => finish({ kind: "retry" }));
  });
}
