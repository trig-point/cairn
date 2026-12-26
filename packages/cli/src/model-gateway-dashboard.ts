import { get } from "node:http";
import type { AdmissionClock } from "./admission-probe.ts";
import type { DashboardSessionTransport, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

export type { DashboardSessionTransport } from "./model-gateway-runtime.ts";
type DashboardSetup = "bootstrap-required" | "configured";

// codex-lb 69f128af uses /var/lib/codex-lb/store.db (app/core/config/settings.py) and accounts (app/db/models.py).
const CODEX_ACCOUNT_PRESENCE_SCRIPT = String.raw`
import sqlite3
import sys
try:
    with sqlite3.connect("file:/var/lib/codex-lb/store.db?mode=ro", uri=True) as database:
        present = database.execute("select exists(select 1 from accounts)").fetchone()[0]
    print(present)
except Exception:
    sys.exit(1)
`;

export async function readCodexAccountPresence(adapter: ModelGatewayDockerAdapter, containerId: string,
  clock: AdmissionClock, deadline: number, signal?: AbortSignal): Promise<"present" | "missing" | "unavailable"> {
  try {
    const result = await withinGatewayReadiness(clock, deadline,
      (operationSignal) => adapter.run(["exec", containerId, "python3", "-c", CODEX_ACCOUNT_PRESENCE_SCRIPT], "capture", operationSignal), true, signal);
    if (result.exitCode !== 0) return "unavailable";
    if (["1", "1\n", "1\r\n"].includes(result.stdout)) return "present";
    if (["0", "0\n", "0\r\n"].includes(result.stdout)) return "missing";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

const sessionAddress = (port: number) => new URL(`http://127.0.0.1:${port}/api/dashboard-auth/session`);

export async function readCodexDashboardSetup(port: number, clock: AdmissionClock, deadline: number,
  transport: DashboardSessionTransport = requestSession, signal?: AbortSignal): Promise<DashboardSetup> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || clock.now() >= deadline) throw new Error("Dashboard unavailable");
  return withinGatewayReadiness(clock, deadline, async (operationSignal) => {
    const value = await transport(sessionAddress(port), operationSignal);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Dashboard unavailable");
    const state = value as Record<string, unknown>;
    if (state.bootstrapRequired === true && state.localPasswordConfigured === false) return "bootstrap-required";
    if (state.bootstrapRequired === false && state.localPasswordConfigured === true) return "configured";
    throw new Error("Dashboard unavailable");
  }, false, signal);
}

/** Any answer about the session will do, so this works before a password exists and where the owner turned passwords off. */
export async function readCodexDashboardAnswer(port: number, clock: AdmissionClock, deadline: number,
  transport: DashboardSessionTransport = requestSession, signal?: AbortSignal): Promise<void> {
  await withinGatewayReadiness(clock, deadline, async (operationSignal) => {
    const value = await transport(sessionAddress(port), operationSignal);
    if (typeof (value as Record<string, unknown> | null)?.bootstrapRequired !== "boolean") throw new Error("Dashboard unavailable");
  }, false, signal);
}

export async function withinGatewayReadiness<Result>(clock: AdmissionClock, deadline: number,
  operation: (signal: AbortSignal) => Promise<Result>, waitForSettlement = false, signal?: AbortSignal): Promise<Result> {
  signal?.throwIfAborted();
  if (clock.now() >= deadline) throw new Error("Dashboard unavailable");
  const abort = new AbortController();
  const operationSignal = signal === undefined ? abort.signal : AbortSignal.any([abort.signal, signal]);
  const cancel = clock.schedule(() => abort.abort(), deadline - clock.now());
  let onAbort: () => void = () => undefined;
  let pending: Promise<Result> | undefined;
  try {
    const expired = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error("Dashboard unavailable"));
      operationSignal.addEventListener("abort", onAbort, { once: true });
    });
    pending = operation(operationSignal);
    const value = await Promise.race([pending, expired]);
    operationSignal.throwIfAborted();
    if (clock.now() >= deadline) throw new Error("Dashboard unavailable");
    return value;
  } finally {
    cancel();
    operationSignal.removeEventListener("abort", onAbort);
    abort.abort();
    // An owned subprocess must close before its caller reports refusal.
    if (waitForSettlement) await pending?.then(() => undefined, () => undefined);
  }
}

/** Three times the minute in which the host's service looks for a missing client key. */
export const GATEWAY_KEY_WAIT_MILLISECONDS = 3 * 60_000;

/** `final` means waiting does not help. */
export type GatewayKeyReading = Readonly<{ accepted: true }> | Readonly<{ accepted: false; reason: string; final?: true }>;

/** The last reading: accepted, final, or the one at the limit. */
export async function waitForGatewayKey(clock: AdmissionClock, signal: AbortSignal, read: (signal: AbortSignal) => Promise<GatewayKeyReading>): Promise<GatewayKeyReading> {
  const limit = clock.now() + GATEWAY_KEY_WAIT_MILLISECONDS;
  for (;;) {
    const reading = await read(signal);
    signal.throwIfAborted();
    if (reading.accepted || reading.final === true || clock.now() >= limit) return reading;
    await clock.wait(2_000, signal);
  }
}

function requestSession(url: URL, signal: AbortSignal): Promise<unknown> {
  if (process.env.NODE_TEST_CONTEXT !== undefined) throw new Error("Tests must inject the dashboard transport");
  return createDashboardSessionTransport(get)(url, signal);
}

export function createDashboardSessionTransport(getRequest: typeof get): DashboardSessionTransport {
  // A new loopback request carries no browser session or provider credentials.
  return (url, signal) => new Promise((resolve, reject) => {
    const request = getRequest(url, { signal }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error("Dashboard unavailable"));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65_536) response.destroy(new Error("Dashboard unavailable"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown); }
        catch { reject(new Error("Dashboard unavailable")); }
      });
    });
    request.on("error", reject);
  });
}
