import type { ServerMessage, TransportDropMessage } from "@cairn/contract";
import { TRANSPORT_DROP_CLOSE_CODES, TRANSPORT_DROP_CLOSE_REASONS } from "@cairn/contract/protocol";
import { probeSidecarReachability, type SidecarHealthStatus } from "./hello.ts";
import {
  createTransportReportId, createTransportReportQueue, protectReporting, type ReportClock,
} from "./transport-report-queue.ts";

const JOIN_WINDOW_MS = 5_000;
const RECOVERY_HOLD_MS = 2_000;

type Source = TransportDropMessage["source"];
type SocketState = {
  authenticated: boolean;
  answered: number;
  outage?: Outage | undefined;
  recovery?: { at: number; timer: number; complete: () => void } | undefined;
};
type Outage = {
  id: string;
  endpoint: string;
  source: Source;
  started: number;
  startedAtMs: number;
  answerCutoff: number;
  offline: boolean;
  shared: boolean;
  members: Set<SocketState>;
  close: Pick<TransportDropMessage, "closeCode" | "closeReason">;
  status?: SidecarHealthStatus;
  probe: Promise<void>;
};

function classify(status: SidecarHealthStatus | undefined, offline: boolean): Pick<TransportDropMessage, "hop" | "cause" | "httpStatus"> {
  if (status === 502) return { hop: "origin-to-sidecar", cause: "sidecar-unreachable", httpStatus: status };
  if (status === 530) return { hop: "tunnel-to-origin", cause: "cloudflare-tunnel", httpStatus: status };
  if (typeof status === "number" && status >= 400 && status <= 599) {
    return { hop: "unknown hop", cause: "http-failure", httpStatus: status };
  }
  return offline ? { hop: "browser-to-cloudflare", cause: "browser-offline" } : { hop: "unknown hop", cause: "socket-closed" };
}

export function createTransportReporter(env: ReportClock & {
  wallNow: () => number;
  offline: () => boolean;
  probe: (endpoint: string, accessSession: boolean, signal: AbortSignal) => Promise<SidecarHealthStatus>;
  warn: () => void;
}) {
  let queue: ReturnType<typeof createTransportReportQueue> | undefined;
  const open = new Set<Outage>();
  const sockets = new Set<SocketState>();
  let lifetime = new AbortController();
  let answerNumber = 0;
  let carrier: SocketState | undefined;
  const cancelRecovery = (state: SocketState): void => {
    if (state.recovery !== undefined) env.clearTimeout(state.recovery.timer);
    state.recovery = undefined;
  };
  const clear = (): void => {
    carrier = undefined;
    lifetime.abort();
    lifetime = new AbortController();
    for (const state of sockets) {
      cancelRecovery(state);
      state.outage = undefined;
    }
    open.clear();
    queue?.clear();
    queue = undefined;
  };
  return {
    socket(endpoint: string, source: Source, accessSession = false) {
      const state: SocketState = { authenticated: false, answered: 0 };
      sockets.add(state);
      const run = (action: () => void): void => {
        if (sockets.has(state)) protectReporting(action);
      };
      const disconnect = (): void => {
        cancelRecovery(state);
        if (carrier === state) {
          carrier = undefined;
          queue?.setCarrier();
        }
      };
      const authenticated = (): void => {
        state.authenticated = true;
        state.answered = ++answerNumber;
        const outage = state.outage;
        if (outage === undefined) return;
        cancelRecovery(state);
        const recovered = env.now();
        const signal = lifetime.signal;
        const complete = (): void => {
          cancelRecovery(state);
          state.outage = undefined;
          outage.members.delete(state);
          if (!open.delete(outage)) return;
          const completedAt = recovered + RECOVERY_HOLD_MS;
          // performance.now() can leave out time spent asleep on systems other than Windows.
          const durationMs = Math.max(0, Math.floor(recovered - outage.started));
          void outage.probe.then(() => protectReporting(() => {
            if (!signal.aborted) queue?.enqueue({
              type: "transport.drop", requestId: outage.id, source: outage.source,
              startedAtMs: outage.startedAtMs, durationMs, ...outage.close, ...classify(outage.status, outage.offline),
            }, completedAt);
          }));
        };
        state.recovery = { at: recovered, complete, timer: env.setTimeout(() => run(complete), RECOVERY_HOLD_MS) };
      };
      return {
        authenticated: () => run(authenticated),
        subscribed: (capable: boolean, send: (payload: string) => void) => run(() => {
          if (!capable) {
            clear();
            return;
          }
          queue ??= createTransportReportQueue(env, env.warn);
          carrier = state;
          queue.setCarrier(send);
          authenticated();
        }),
        answered: () => run(() => { if (state.authenticated) state.answered = ++answerNumber; }),
        lost: (event?: Pick<CloseEvent, "code" | "reason">) => run(() => {
          const started = env.now();
          const due = [...sockets].flatMap(({ recovery }) => recovery !== undefined
            && started - recovery.at >= RECOVERY_HOLD_MS ? [recovery] : []);
          due.sort((left, right) => left.at - right.at).forEach(({ complete }) => complete());
          disconnect();
          const wasAuthenticated = state.authenticated;
          state.authenticated = false;
          if (queue === undefined) return;
          if (state.outage !== undefined) {
            if (open.has(state.outage)) {
              state.outage.offline ||= env.offline();
              state.outage.shared ||= state.outage.offline || event?.code === 1012;
            }
            return;
          }
          if (!wasAuthenticated) return;
          const offline = env.offline();
          let outage = [...open].reverse().find((candidate) => candidate.endpoint === endpoint
            && state.answered <= candidate.answerCutoff
            && (started - candidate.started <= JOIN_WINDOW_MS || candidate.shared
              || candidate.status === 502 || candidate.status === 530 || candidate.status === "no-answer"));
          if (outage === undefined) {
            const signal = lifetime.signal;
            const close = event === undefined ? {} : {
              closeCode: TRANSPORT_DROP_CLOSE_CODES.find((code) => code === event.code),
              closeReason: TRANSPORT_DROP_CLOSE_REASONS.find((reason) => reason === event.reason) ?? "redacted" as const,
            };
            const record: Outage = {
              id: createTransportReportId(), endpoint, source, started, startedAtMs: env.wallNow(), answerCutoff: answerNumber,
              offline, shared: offline || event?.code === 1012, members: new Set(), close,
              probe: Promise.resolve().then(async () => {
                if (!signal.aborted) record.status = await env.probe(endpoint, accessSession, signal);
              }).catch((error: unknown) => console.debug("Connection probe failed.", error)),
            };
            outage = record;
            open.add(outage);
          }
          outage.offline ||= offline;
          outage.shared ||= offline || event?.code === 1012;
          if (source === "fleet") outage.source = source;
          outage.members.add(state);
          state.outage = outage;
        }),
        discard: () => run(() => {
          disconnect();
          sockets.delete(state);
          const outage = state.outage;
          if (outage?.members.delete(state) && outage.members.size === 0) open.delete(outage);
        }),
      };
    },
    receive: (message: ServerMessage) => protectReporting(() => queue?.receive(message)),
    signOut: () => protectReporting(() => {
      clear();
      sockets.clear();
    }),
  };
}

export const transportReporter = createTransportReporter({
  now: () => performance.now(),
  wallNow: Date.now,
  offline: () => globalThis.navigator?.onLine === false,
  setTimeout: (callback, delay) => window.setTimeout(callback, delay),
  clearTimeout: (timer) => window.clearTimeout(timer),
  probe: async (endpoint, accessSession, signal) =>
    (await probeSidecarReachability(endpoint, undefined, undefined, accessSession, signal)).status,
  warn: () => console.warn("Connection report dropped."),
});
