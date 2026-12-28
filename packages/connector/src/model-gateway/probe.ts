import { request, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { debuglog } from "node:util";
import type { ModelBalancerId } from "@cairn/contract/config";
import { GEMINI_GATEWAY_MODELS } from "@cairn/contract/fleet";
import { MODEL_RELAY_BALANCER_PARAMETER, MODEL_RELAY_REFUSALS, MODEL_RELAY_REGISTRY_V2_HEADER, MODEL_RELAY_STREAM_PATH, refusalOf, systemClock, type ModelRelayRefusal, type RelayClock } from "@cairn/model-relay";
import { GEMINI_CATALOG_PATH, MUSE_CATALOG_PATH, keylessBalancerHead } from "./acceptance.ts";
import { relayWebSocket, RELAY_HANDSHAKE_MILLISECONDS } from "./bridge.ts";
import { RELAY_REFUSAL_HEADER } from "./gemini-relay.ts";

/** The hop a probe found down, and the relay's reason word or the socket error behind it. */
export type GatewayReach =
  | Readonly<{ reachable: true }>
  | Readonly<{ reachable: false; hop: "relay" | "gateway" | "balancer"; detail: string; refusal?: ModelRelayRefusal }>;

type RelayReach = GatewayReach & Readonly<{ readsRegistryV2: boolean }>;

const GATEWAY_HOP_REASONS: ReadonlySet<ModelRelayRefusal | "unreadable"> = new Set(["gateway-offline", "pool-empty", "gateway-timeout"]);

function hopOf(reason: ModelRelayRefusal | "unreadable"): "relay" | "gateway" | "balancer" {
  if (reason === "balancer-unreachable") return "balancer";
  return GATEWAY_HOP_REASONS.has(reason) ? "gateway" : "relay";
}

export type RelayProbeOptions = Readonly<{
  relayUrl: string;
  secret: string;
  balancer: ModelBalancerId;
  clock: RelayClock;
  /** The spawn's remaining budget; the probe gives up first so its refusal is the answer. */
  waitMs: number;
  signal?: AbortSignal;
}>;

/** Settles once, clearing the deadline and running `release` so no timer or socket outlives the probe. */
function settleOnce(clock: RelayClock, waitMs: number, release: () => void, resolve: (reach: GatewayReach) => void) {
  let settled = false;
  const settle = (reach: GatewayReach): void => {
    if (settled) return;
    settled = true;
    clock.clearTimeout(deadline);
    release();
    resolve(reach);
  };
  const deadline = clock.setTimeout(() => {
    settle({ reachable: false, hop: "relay", detail: `no answer within ${String(waitMs)} ms` });
  }, Math.min(waitMs, RELAY_HANDSHAKE_MILLISECONDS));
  return settle;
}

/**
 * Opens one relay stream and closes it on the upgrade. A 101 means the relay paired it with a
 * gateway-machine stream that already reached the balancer, so no model request is sent.
 */
export async function probeRelayStream(options: RelayProbeOptions): Promise<RelayReach> {
  const cancelled = { reachable: false, hop: "relay", detail: "cancelled", readsRegistryV2: false } as const;
  if (options.signal?.aborted) return cancelled;
  const url = new URL(MODEL_RELAY_STREAM_PATH, options.relayUrl);
  url.searchParams.set(MODEL_RELAY_BALANCER_PARAMETER, options.balancer);
  const socket = relayWebSocket(url, options.secret, options.clock);
  return await new Promise<RelayReach>((resolve) => {
    let detail = "no answer";
    let readsRegistryV2 = false;
    let upgradeReportsV2 = false;
    const settle = settleOnce(options.clock, options.waitMs, () => {
      options.signal?.removeEventListener("abort", abort);
      socket.terminate();
    }, (reach) => resolve({ ...reach, readsRegistryV2: options.signal?.aborted !== true && readsRegistryV2 }));
    const abort = () => settle(cancelled);
    options.signal?.addEventListener("abort", abort, { once: true });
    socket.once("upgrade", (response: IncomingMessage) => { upgradeReportsV2 = response.headers[MODEL_RELAY_REGISTRY_V2_HEADER] === "1"; });
    socket.once("open", () => {
      readsRegistryV2 = upgradeReportsV2;
      settle(options.signal?.aborted ? cancelled : { reachable: true });
    });
    socket.once("unexpected-response", (_request, response: IncomingMessage) => {
      const refusal = refusalOf(response);
      const reason = refusal.reason !== "unreadable" && refusal.status === MODEL_RELAY_REFUSALS[refusal.reason] ? refusal.reason : undefined;
      readsRegistryV2 = reason !== undefined && response.headers[MODEL_RELAY_REGISTRY_V2_HEADER] === "1";
      response.resume();
      settle({ reachable: false, hop: hopOf(refusal.reason), detail: `${refusal.reason} (${String(refusal.status)})`,
        ...(reason === "unknown-balancer" ? { refusal: reason } : {}) });
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      detail = error.code ?? error.message;
    });
    socket.once("close", () => settle({ reachable: false, hop: "relay", detail }));
    if (options.signal?.aborted) abort();
  });
}

/** Whether the gateway's end refuses management on a relay stream itself. A balancer's own refusal reads as "unfiltered". */
export async function probeGeminiFilter({ relayUrl, secret, waitMs, signal, clock = systemClock }: Omit<RelayProbeOptions, "balancer" | "clock"> & Readonly<{ clock?: RelayClock }>):
  Promise<"filtered" | "unfiltered" | "unanswered"> {
  const url = new URL(MODEL_RELAY_STREAM_PATH, relayUrl);
  url.searchParams.set(MODEL_RELAY_BALANCER_PARAMETER, "gemini");
  const socket = relayWebSocket(url, secret, clock);
  const deadline = clock.setTimeout(() => { socket.terminate(); }, waitMs);
  const abort = (): void => { socket.terminate(); };
  signal?.addEventListener("abort", abort, { once: true });
  let head = "";
  try {
    return await new Promise((resolve) => {
      socket.once("open", () => { socket.send(Buffer.from("GET /v8/management/config HTTP/1.1\r\nHost: cairn\r\nConnection: close\r\n\r\n")); });
      socket.on("message", (data: Buffer, isBinary: boolean) => {
        if (!isBinary) return;
        head += data.toString("latin1");
        if (head.includes("\r\n\r\n")) resolve(head.split("\r\n\r\n", 1)[0]!.toLowerCase().includes(`\r\n${RELAY_REFUSAL_HEADER}:`) ? "filtered" : "unfiltered");
      });
      socket.once("unexpected-response", (_request, response: IncomingMessage) => { response.resume(); socket.terminate(); });
      socket.on("error", () => undefined);
      socket.once("close", () => { resolve("unanswered"); });
    });
  } finally {
    clock.clearTimeout(deadline);
    signal?.removeEventListener("abort", abort);
    socket.terminate();
  }
}

/** On the gateway machine its agents reach the balancer on loopback directly, so that is the one hop. */
export async function probeBalancerPort(balancer: ModelBalancerId, port: number, clock: RelayClock, waitMs: number,
  name: "Gemini" | "Muse" = "Gemini"): Promise<GatewayReach> {
  const connection = connect({ host: "127.0.0.1", port });
  return await new Promise<GatewayReach>((resolve) => {
    let detail = "closed without an HTTP status";
    let head = "";
    const settle = settleOnce(clock, waitMs, () => connection.destroy(), (reach) => {
      resolve(reach.reachable ? reach : { ...reach, hop: "balancer" });
    });
    // A forward in front of the balancer accepts TCP even when the balancer is gone, so only its reply counts.
    connection.once("connect", () => connection.write(keylessBalancerHead(balancer)));
    connection.on("data", (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n")) return;
      const status = Number(/^HTTP\/1\.[01] (\d{3}) /u.exec(head)?.[1]);
      const reachable = balancer === "gemini" ? status === 401 : status > 0 && status < 500;
      const detail = balancer !== "gemini" ? `answered ${head.slice(0, 12)}`
        : status > 0 ? `${name} answered HTTP ${status}` : `invalid ${name} HTTP status`;
      settle(reachable ? { reachable: true } : { reachable: false, hop: "balancer", detail });
    });
    connection.once("error", (error: NodeJS.ErrnoException) => { detail = error.code ?? error.message; });
    connection.once("close", () => settle({ reachable: false, hop: "balancer", detail }));
  });
}

const MAX_GEMINI_CATALOG_BYTES = 1024 * 1024;
const GEMINI_CATALOG_NAMES = new Set<string>(GEMINI_GATEWAY_MODELS.map(model => `models/${model}`));

export const GEMINI_KEY_REJECTED = "Gemini client key rejected";
export const MUSE_KEY_REJECTED = "Muse client key rejected";
export const GEMINI_NO_UPSTREAM = "Gemini has no upstream credential";
export const MUSE_NO_UPSTREAM = "Muse has no upstream credential";

/** The list under `field`, or why the body is not JSON. */
function catalogList(body: string, field: "models" | "data", name: "Gemini" | "Muse"): { models: unknown } | { failure: GatewayReach } {
  try { return { models: (JSON.parse(body) as Partial<Record<string, unknown>> | null)?.[field] }; }
  catch (error) { return { failure: geminiProbeFailure(`invalid ${name} model catalog: ${String(error)}`) }; }
}

function geminiCatalogReading(body: string): GatewayReach {
  const list = catalogList(body, "models", "Gemini");
  if ("failure" in list) return list.failure;
  const { models } = list;
  if (!Array.isArray(models) || !models.every((model: unknown) =>
    typeof model === "object" && model !== null && "name" in model
    && typeof model.name === "string" && model.name.startsWith("models/"))) {
    return geminiProbeFailure("invalid Gemini model catalog");
  }
  // The catalog also lists endpoint models, which say nothing about Gemini's keys.
  const gemini = (models as readonly Readonly<{ name: string }>[]).some(model => GEMINI_CATALOG_NAMES.has(model.name));
  return gemini ? { reachable: true } : geminiProbeFailure(GEMINI_NO_UPSTREAM);
}

function geminiProbeFailure(detail: string): GatewayReach {
  return { reachable: false, hop: "balancer", detail };
}

function museCatalog(body: string): { ids: readonly string[] } | { failure: GatewayReach } {
  const list = catalogList(body, "data", "Muse");
  if ("failure" in list) return list;
  const { models } = list;
  if (!Array.isArray(models) || !models.every((model: unknown) =>
    typeof model === "object" && model !== null && "id" in model && typeof model.id === "string")) {
    return { failure: geminiProbeFailure("invalid Muse model catalog") };
  }
  return { ids: (models as readonly Readonly<{ id: string }>[]).map(model => model.id).filter(id => id.startsWith("muse-")) };
}

/** The Muse models a catalog body lists, an empty list included; undefined when the body cannot be read. */
export function museModelIds(body: string): readonly string[] | undefined {
  const catalog = museCatalog(body);
  return "ids" in catalog ? catalog.ids : undefined;
}

// Without a Meta sign-in the balancer still answers 200, with other providers' models, so only a Muse name counts.
function museCatalogReading(body: string): GatewayReach {
  const catalog = museCatalog(body);
  if ("failure" in catalog) return catalog.failure;
  return catalog.ids.length > 0 ? { reachable: true } : geminiProbeFailure(MUSE_NO_UPSTREAM);
}

export type ModelCatalog = Readonly<{ name: "Gemini" | "Muse"; path: string; read: (body: string) => GatewayReach }>;
export const GEMINI_CATALOG: ModelCatalog = { name: "Gemini", path: GEMINI_CATALOG_PATH, read: geminiCatalogReading };
export const MUSE_CATALOG: ModelCatalog = { name: "Muse", path: MUSE_CATALOG_PATH, read: museCatalogReading };

/** The pinned server lists its local model registry without calling an upstream provider. */
export async function probeModelCatalog(catalog: ModelCatalog, port: number, key: string, clock: RelayClock, waitMs: number): Promise<GatewayReach> {
  const { name } = catalog;
  if (!Number.isFinite(waitMs) || waitMs <= 0) return geminiProbeFailure(`${name} probe timed out`);
  if (!/^[\x21-\x7e]{1,1024}$/u.test(key)) return geminiProbeFailure(`${name} client key is unsafe`);
  if (["HTTP", "NET", "STREAM"].some(section => debuglog(section).enabled)) {
    return geminiProbeFailure(`Disable NODE_DEBUG for ${name} readiness.`);
  }
  return await new Promise(resolve => {
    const probe = request({
      host: "127.0.0.1", port, path: catalog.path, method: "GET", agent: false,
      headers: { authorization: `Bearer ${key}` },
    }, response => {
      response.on("error", () => settle(geminiProbeFailure(`${name} is unreachable`)));
      if (response.statusCode === 401) return settle(geminiProbeFailure(catalog.name === "Muse" ? MUSE_KEY_REJECTED : GEMINI_KEY_REJECTED));
      if (response.statusCode !== 200) return settle(geminiProbeFailure(`${name} catalog request failed`));
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_GEMINI_CATALOG_BYTES) {
          settle(geminiProbeFailure(`${name} model catalog is too large`));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => settle(catalog.read(Buffer.concat(chunks).toString("utf8"))));
    });
    const settle = settleOnce(clock, waitMs, () => probe.destroy(), reach =>
      resolve(reach.reachable ? reach : { ...reach, hop: "balancer" }));
    probe.on("error", () => settle(geminiProbeFailure(`${name} is unreachable`)));
    probe.end();
  });
}
