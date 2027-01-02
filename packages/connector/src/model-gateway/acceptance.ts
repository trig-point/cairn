import { request } from "node:http";
import { connect } from "node:net";
import type { ModelBalancerId } from "@cairn/contract/config";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { transportDebugEnabled } from "@cairn/host-service";

/** "rejected" only for the balancer's own auth refusal; a probe that could not tell is "unknown". */
export type KeyVerdict = "accepted" | "rejected" | "unknown";
export type KeyVerdictProbes = Readonly<Record<ModelBalancerId, (port: number, key: string, timeoutMilliseconds: number) => Promise<KeyVerdict>>>;

/** Whether a balancer accepts a key right now, giving up after `timeoutMilliseconds`; never a model request. */
type KeyAcceptanceProbe = (port: number, key: string, timeoutMilliseconds: number) => Promise<boolean>;

export type KeyAcceptanceProbes = Readonly<{ claude: KeyAcceptanceProbe; codex: KeyAcceptanceProbe }>;

const PROBE_TIMEOUT_MILLISECONDS = 5_000;
const TEAMCLAUDE_PROBE_TARGET = "api.anthropic.com:443";
const CODEX_LB_CATALOG_PATH = "/v1/models";
export const GEMINI_CATALOG_PATH = "/v1beta/models";
export const MUSE_CATALOG_PATH = "/muse-code/models";

/** The CONNECT head read by TeamClaude's auth gate, with the key in the format it accepts. */
export function teamClaudeConnectHead(target: string, key?: string, row?: string): string {
  const credential = row === undefined ? `Bearer ${key ?? ""}` : `Basic ${Buffer.from(`${row}:${key ?? ""}`).toString("base64")}`;
  const auth = key === undefined ? "" : `Proxy-Authorization: ${credential}\r\n`;
  return `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`;
}

/** A keyless request each balancer answers from its own auth gate (TeamClaude 407, codex-lb 401), never upstream. */
export function keylessBalancerHead(balancer: ModelBalancerId): string {
  if (balancer === "claude") return teamClaudeConnectHead(TEAMCLAUDE_PROBE_TARGET);
  const path = balancer === "gemini" ? GEMINI_CATALOG_PATH : CODEX_LB_CATALOG_PATH;
  return `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`;
}

/** The HTTP status a CONNECT got, or why it got none. */
export type TunnelReply = number | "timeout" | "closed" | "aborted";

/** The HTTP status a catalog GET got, or why it got none. */
export type CatalogReply = TunnelReply | "unreachable" | "transport-debug";

/** A CONNECT through TeamClaude with the key. The tunnel is destroyed before any TLS byte, so nothing reaches an upstream. */
export const teamClaudeTunnel = (port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS,
  signal?: AbortSignal, clock: RetryClock = systemRetryClock): Promise<TunnelReply> => new Promise((settle) => {
  if (signal?.aborted) return settle("aborted");
  const socket = connect({ host: "127.0.0.1", port });
  const waiting = new AbortController();
  let reply = "";
  let settled = false;
  const finish = (result: TunnelReply): void => {
    if (settled) return;
    settled = true;
    waiting.abort();
    signal?.removeEventListener("abort", abort);
    socket.destroy();
    settle(result);
  };
  const abort = (): void => finish("aborted");
  signal?.addEventListener("abort", abort, { once: true });
  // Timeouts run through RetryClock so stepped-clock tests exercise silent ports without real waits.
  void clock.wait(Math.floor(timeoutMilliseconds), waiting.signal).then(() => { if (!waiting.signal.aborted) finish("timeout"); });
  socket.on("error", () => finish("closed"));
  socket.on("connect", () => { socket.write(teamClaudeConnectHead(TEAMCLAUDE_PROBE_TARGET, key)); });
  socket.on("data", (chunk: Buffer) => {
    reply += chunk.toString("latin1");
    const lineEnd = reply.indexOf("\r\n");
    if (lineEnd >= 0) finish(Number(/^HTTP\/1\.[01] (\d{3}) /u.exec(reply.slice(0, lineEnd + 1))?.[1] ?? 0));
  });
  socket.on("close", () => finish("closed"));
});

/** 200 means the auth gate let the key through, 407 that it did not. */
export const teamClaudeVerdict = async (port: number, key: string, timeoutMilliseconds?: number): Promise<KeyVerdict> => {
  const reply = await teamClaudeTunnel(port, key, timeoutMilliseconds);
  return typeof reply === "number" ? verdictOf(String(reply), 407) : "unknown";
};

/** codex-lb and Gemini catalog probes preserving HTTP status vs no-answer causes for start retries. */
export const codexLbProbe = (port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS,
  signal?: AbortSignal, clock?: RetryClock): Promise<CatalogReply> => catalogProbe(CODEX_LB_CATALOG_PATH, port, key, timeoutMilliseconds, signal, clock);
export const geminiProbe = (port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS,
  signal?: AbortSignal, clock?: RetryClock): Promise<CatalogReply> => catalogProbe(GEMINI_CATALOG_PATH, port, key, timeoutMilliseconds, signal, clock);

const catalogVerdict = async (probe: Promise<CatalogReply>): Promise<KeyVerdict> => {
  const reply = await probe;
  return typeof reply === "number" ? verdictOf(String(reply), 401) : "unknown";
};
/** codex-lb's model catalog behind its key gate; it answers from its own registry, not upstream. */
export const codexLbVerdict = (port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS, signal?: AbortSignal): Promise<KeyVerdict> =>
  catalogVerdict(codexLbProbe(port, key, timeoutMilliseconds, signal));
export const geminiVerdict = (port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS, signal?: AbortSignal): Promise<KeyVerdict> =>
  catalogVerdict(geminiProbe(port, key, timeoutMilliseconds, signal));

const catalogProbe = (path: string, port: number, key: string, timeoutMilliseconds: number,
  signal?: AbortSignal, clock: RetryClock = systemRetryClock): Promise<CatalogReply> => new Promise((settle) => {
  if (signal?.aborted) { settle("aborted"); return; }
  if (transportDebugEnabled()) { settle("transport-debug"); return; }
  const waiting = new AbortController();
  let settled = false;
  let timedOut = false;
  const finish = (result: CatalogReply): void => {
    if (settled) return;
    settled = true;
    waiting.abort();
    signal?.removeEventListener("abort", abort);
    settle(result);
  };
  const abort = (): void => { probe.destroy(); finish("aborted"); };
  const probe = request({ host: "127.0.0.1", port, path, method: "GET", agent: false, headers: { authorization: `Bearer ${key}` } }, (response) => {
    response.resume();
    finish(response.statusCode ?? 0);
  });
  signal?.addEventListener("abort", abort, { once: true });
  void clock.wait(Math.floor(timeoutMilliseconds), waiting.signal).then(() => {
    if (waiting.signal.aborted) return;
    timedOut = true;
    probe.destroy();
    finish("timeout");
  });
  probe.on("error", (error: NodeJS.ErrnoException) => {
    finish(signal?.aborted ? "aborted" : timedOut ? "timeout" : error.code === "ECONNREFUSED" ? "unreachable" : "closed");
  });
  probe.end();
});

function verdictOf(status: string | undefined, refusal: number): KeyVerdict {
  const code = Number(status);
  if (code >= 200 && code < 300) return "accepted";
  return code === refusal ? "rejected" : "unknown";
}

export const systemKeyAcceptanceProbes: KeyAcceptanceProbes = {
  claude: async (port, key, timeoutMilliseconds) => await teamClaudeVerdict(port, key, timeoutMilliseconds) === "accepted",
  codex: async (port, key, timeoutMilliseconds) => await codexLbVerdict(port, key, timeoutMilliseconds) === "accepted",
};

export const systemKeyVerdictProbes: KeyVerdictProbes = {
  claude: teamClaudeVerdict,
  codex: codexLbVerdict,
  gemini: geminiVerdict,
};
