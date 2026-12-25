import { request } from "node:http";
import { connect } from "node:net";
import type { ModelBalancerId } from "@cairn/contract/config";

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

/** The CONNECT head read by TeamClaude's auth gate, with the key in the format it accepts. */
export function teamClaudeConnectHead(target: string, key?: string, row?: string): string {
  // TeamClaude serves a CONNECT from the account its Basic username names, and checks the password as the key.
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

/** A CONNECT through TeamClaude with the key. The tunnel is destroyed before any TLS byte, so nothing reaches an upstream. */
export const teamClaudeTunnel = (port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS,
  signal?: AbortSignal): Promise<TunnelReply> => new Promise((settle) => {
  if (signal?.aborted) return settle("aborted");
  const socket = connect({ host: "127.0.0.1", port });
  let reply = "";
  const abort = () => finish("aborted");
  const finish = (result: TunnelReply): void => {
    signal?.removeEventListener("abort", abort);
    socket.destroy();
    settle(result);
  };
  signal?.addEventListener("abort", abort, { once: true });
  socket.setTimeout(timeoutMilliseconds, () => finish("timeout"));
  socket.on("error", () => finish("closed"));
  socket.on("connect", () => {
    socket.write(teamClaudeConnectHead(TEAMCLAUDE_PROBE_TARGET, key));
  });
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

/** codex-lb's model catalog behind its key gate; it answers from its own registry, not upstream. */
export const codexLbVerdict = (port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS,
  signal?: AbortSignal): Promise<KeyVerdict> => catalogVerdict(CODEX_LB_CATALOG_PATH, port, key, timeoutMilliseconds, signal);

async function geminiVerdict(port: number, key: string, timeoutMilliseconds = PROBE_TIMEOUT_MILLISECONDS): Promise<KeyVerdict> {
  const { assertCliproxyDebugSafe } = await import("@cairn/host-service/cliproxy-management");
  try { assertCliproxyDebugSafe(); } catch { return "unknown"; }
  return await catalogVerdict("/v1beta/models", port, key, timeoutMilliseconds);
}

const catalogVerdict = (path: string, port: number, key: string, timeoutMilliseconds: number,
  signal?: AbortSignal): Promise<KeyVerdict> => new Promise((settle) => {
  const deadline = AbortSignal.timeout(Math.floor(timeoutMilliseconds));
  const probe = request({
    host: "127.0.0.1",
    port,
    path,
    method: "GET",
    agent: false,
    headers: { authorization: `Bearer ${key}` },
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  }, (response) => {
    response.resume();
    settle(verdictOf(response.statusCode?.toString(), 401));
  });
  probe.on("error", () => settle("unknown"));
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
