import WebSocket from "ws";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import {
  CONNECTOR_PROTOCOL_VERSION, CONNECTOR_CLOSE_REVOKED_CODE, FLEET_REFUSAL_HEADER,
  FLEET_REFUSAL_REVOKED, FLEET_REFUSAL_DENIED, FLEET_REFUSAL_UNAVAILABLE,
  machineSubprotocols, parseSidecarFrame, serializeFrame, decodeSocketText, type ConnectorHelloAckFrame,
} from "@cairn/contract/fleet";
import { MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS, MEMBER_INSTALL_POLL_MILLISECONDS } from "@cairn/contract/install-config";

/** The fleet's gateway choice from the acknowledgment; absent when the host did not say. */
export type FleetModelGateway = NonNullable<ConnectorHelloAckFrame["modelGateway"]>;
/** Fixed categories keep peer-controlled error text out of installer diagnostics. */
export type AdmissionUnconfirmedReason = "socket-construction" | "socket-error" | "timeout" | "unexpected-http-response"
  | "connection-closed" | "invalid-frame" | "acknowledgment-mismatch" | "cancelled" | "unexpected-upgrade";
/** droppedFields names each optional ack field the parser refused, as "<field>: <reason>". */
export type AdmissionResult = Readonly<{ kind: "admitted"; nodeId: string; incarnation?: string; modelGateway?: FleetModelGateway; canonicalCorpusNodeId?: string; droppedFields?: readonly string[] }>
  | Readonly<{ kind: "denied" }> | Readonly<{ kind: "revoked" }> | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "unconfirmed"; reason: AdmissionUnconfirmedReason }>;
export interface AdmissionClock {
  now(): number;
  schedule(callback: () => void, milliseconds: number): () => void;
  wait(milliseconds: number, signal: AbortSignal): Promise<void>;
}
export const admissionClock: AdmissionClock = {
  now: () => performance.now(),
  schedule(callback, milliseconds) { const timer = setTimeout(callback, milliseconds); return () => clearTimeout(timer); },
  wait(milliseconds, signal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise((settle) => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); settle(); };
      const timer = setTimeout(finish, milliseconds);
      signal.addEventListener("abort", finish, { once: true });
    });
  },
};
export type AdmissionSocketFactory = (url: string, protocols: readonly string[], timeout: number) => WebSocket;
export type AdmissionProbeInputs = Readonly<{
  url: string; nodeId: string; secret: string; forkCommit: string; daemonProtocolVersion: number;
  build?: string; clock?: AdmissionClock; socket?: AdmissionSocketFactory; signal?: AbortSignal;
  ceilingMilliseconds?: number;
  deadline?: () => number;
}>;
type PreflightInputs = Pick<AdmissionProbeInputs, "url" | "clock" | "socket" | "signal" | "ceilingMilliseconds">;
const createSocket: AdmissionSocketFactory = (url, protocols, timeout) => new WebSocket(url, [...protocols], { handshakeTimeout: timeout, followRedirects: false });

export async function probeAdmission(inputs: AdmissionProbeInputs): Promise<AdmissionResult> {
  return attempt(inputs, inputs, inputs.ceilingMilliseconds ?? 5_000);
}

export async function preflightAdmission(inputs: PreflightInputs): Promise<boolean> {
  return (await attempt(inputs, undefined, inputs.ceilingMilliseconds ?? MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS)).kind === "denied";
}

export async function checkAdmission(inputs: AdmissionProbeInputs): Promise<AdmissionResult> {
  const clock = inputs.clock ?? admissionClock;
  const ceiling = clock.now() + (inputs.ceilingMilliseconds ?? MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS);
  const deadline = inputs.deadline ?? (() => ceiling);
  let latest: AdmissionResult = { kind: "unconfirmed", reason: "timeout" };
  const abort = new AbortController();
  const cancel = () => abort.abort();
  inputs.signal?.addEventListener("abort", cancel, { once: true });
  if (inputs.signal?.aborted) abort.abort();
  try {
    while (!abort.signal.aborted && clock.now() < deadline()) {
      latest = await attempt({ ...inputs, signal: abort.signal }, inputs, Math.min(5_000, deadline() - clock.now()));
      if (latest.kind === "admitted" || latest.kind === "revoked") return latest;
      if (clock.now() >= deadline()) break;
      await clock.wait(Math.min(MEMBER_INSTALL_POLL_MILLISECONDS, deadline() - clock.now()), abort.signal);
    }
    return abort.signal.aborted ? { kind: "unconfirmed", reason: "cancelled" } : latest;
  } finally { abort.abort(); inputs.signal?.removeEventListener("abort", cancel); }
}

function attempt(inputs: PreflightInputs, credential: AdmissionProbeInputs | undefined, timeout: number): Promise<AdmissionResult> {
  if (inputs.signal?.aborted) return Promise.resolve({ kind: "unconfirmed", reason: "cancelled" });
  if (timeout <= 0) return Promise.resolve({ kind: "unconfirmed", reason: "timeout" });
  return new Promise((settle) => {
    const clock = inputs.clock ?? admissionClock;
    let socket: WebSocket;
    try { socket = (inputs.socket ?? createSocket)(inputs.url, credential === undefined ? [SIDECAR_AUTH_SUBPROTOCOL] : machineSubprotocols(credential.secret), timeout); }
    catch { settle({ kind: "unconfirmed", reason: "socket-construction" }); return; }
    let finished = false;
    const abort = () => finish({ kind: "unconfirmed", reason: "cancelled" });
    const cancelTimer = clock.schedule(() => finish({ kind: "unconfirmed", reason: "timeout" }), timeout);
    function finish(result: AdmissionResult): void {
      if (finished) return;
      finished = true;
      cancelTimer();
      inputs.signal?.removeEventListener("abort", abort);
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      settle(result);
    }
    inputs.signal?.addEventListener("abort", abort, { once: true });
    socket.on("open", () => {
      if (credential === undefined) { finish({ kind: "unconfirmed", reason: "unexpected-upgrade" }); return; }
      socket.send(serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        forkCommit: credential.forkCommit, daemonProtocolVersion: credential.daemonProtocolVersion,
        ...(credential.build === undefined ? {} : { build: credential.build }),
      }));
    });
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      const marker = response.headers[FLEET_REFUSAL_HEADER];
      if (response.statusCode === 403 && marker === FLEET_REFUSAL_DENIED) finish({ kind: "denied" });
      else if (response.statusCode === 403 && marker === FLEET_REFUSAL_REVOKED) finish({ kind: "revoked" });
      else if (response.statusCode === 503 && marker === FLEET_REFUSAL_UNAVAILABLE) finish({ kind: "unavailable" });
      else finish({ kind: "unconfirmed", reason: "unexpected-http-response" });
    });
    socket.on("error", () => finish({ kind: "unconfirmed", reason: "socket-error" }));
    socket.on("close", (code) => finish(code === CONNECTOR_CLOSE_REVOKED_CODE ? { kind: "revoked" } : { kind: "unconfirmed", reason: "connection-closed" }));
    socket.on("message", (bytes) => {
      try {
        const dropped: string[] = [];
        const frame = parseSidecarFrame(decodeSocketText(bytes), { onFieldDropped: (reasons) => dropped.push(...reasons) });
        if (credential !== undefined && frame.type === "connector.hello.ack" && frame.nodeId === credential.nodeId && frame.protocolVersion === CONNECTOR_PROTOCOL_VERSION) {
          finish({ kind: "admitted", nodeId: frame.nodeId, ...(frame.incarnation === undefined ? {} : { incarnation: frame.incarnation }),
            ...(frame.modelGateway === undefined ? {} : { modelGateway: frame.modelGateway }),
            ...(frame.canonicalCorpusNodeId === undefined ? {} : { canonicalCorpusNodeId: frame.canonicalCorpusNodeId }),
            ...(dropped.length === 0 ? {} : { droppedFields: dropped }) });
        } else finish({ kind: "unconfirmed", reason: "acknowledgment-mismatch" });
      } catch { finish({ kind: "unconfirmed", reason: "invalid-frame" }); }
    });
  });
}
