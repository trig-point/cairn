/**
 * The host's uplink address serves its join destination at this path. Reading it admits nothing:
 * the member still files a join request that the operator approves in the browser.
 */
export const JOIN_DETAILS_PATH = "/.well-known/cairn-join";
/** Small enough that the destination still fits the 4096-byte join line once base64-encoded. */
export const MAX_JOIN_DETAILS_BYTES = 2048;
const JOIN_DETAILS_TIMEOUT_MS = 15_000;
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const DESTINATION_KEYS = ["hostNodeId", "browserOrigin", "uplinkUrl", "reviewResearchHost", "modelGatewayMachine"];

export type HostJoinDestination = Readonly<{
  hostNodeId: string;
  browserOrigin: string;
  uplinkUrl: string;
  reviewResearchHost: string;
  modelGatewayMachine: string | null;
  reviewDataHost?: string;
}>;
type HostJoinConfig = Readonly<{
  daemon: Readonly<{ nodeId: string }>;
  sidecar: Readonly<{ fleet?: unknown }>;
  tunnel: Readonly<{ browserHostname?: string | undefined; uplinkHostname?: string | undefined }>;
  fleet: Readonly<{ reviewResearchHostNodeId?: string | undefined }>;
  modelRelay?: Readonly<{ gatewayNodeId: string }> | undefined;
  reviewHistory?: Readonly<{ dataHostNodeId: string }> | undefined;
}>;

/** Undefined until this machine hosts a fleet with both public hostnames and a review host. */
export function hostJoinDestination(config: HostJoinConfig): HostJoinDestination | undefined {
  const { browserHostname, uplinkHostname } = config.tunnel;
  const reviewResearchHost = config.fleet.reviewResearchHostNodeId;
  if (config.sidecar.fleet === undefined || browserHostname === undefined || uplinkHostname === undefined || reviewResearchHost === undefined) return undefined;
  return {
    hostNodeId: config.daemon.nodeId, browserOrigin: `https://${browserHostname}`, uplinkUrl: `wss://${uplinkHostname}/connector`, reviewResearchHost,
    modelGatewayMachine: config.modelRelay === undefined ? null : config.modelRelay.gatewayNodeId,
    ...(config.reviewHistory === undefined ? {} : { reviewDataHost: config.reviewHistory.dataHostNodeId }),
  };
}

/** `number` is the host record's number for this machine. The page names no person. */
export function joinDetailsBody(destination: HostJoinDestination, number?: number): string {
  return JSON.stringify({ version: 1, ...(number === undefined ? {} : { number }), destination });
}

/** A bare DNS name, optionally written as https://name, names a host; an IP address or anything else does not. */
function joinAddress(value: string): string | undefined {
  const name = value.trim().replace(/^https:\/\//iu, "").replace(/\/$/u, "").toLowerCase();
  const labels = name.split(".");
  return name.length <= 253 && labels.length > 1 && !/^\d+$/u.test(labels.at(-1)!)
    && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ? name : undefined;
}

class JoinDetailsError extends Error {}

async function readCapped(response: Response, host: string): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = reader === undefined ? { done: true as const } : await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_JOIN_DETAILS_BYTES) { await reader!.cancel(); throw new JoinDetailsError(`Join details from ${host} are too large.`); }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function servedDestination(value: unknown): value is HostJoinDestination {
  if (!plainObject(value)) return false;
  // A host with no review data host serves only the original keys, so older members can still read it.
  const dataHost = Object.hasOwn(value, "reviewDataHost");
  const keys = dataHost ? [...DESTINATION_KEYS, "reviewDataHost"] : DESTINATION_KEYS;
  if (Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) return false;
  if (dataHost && (typeof value.reviewDataHost !== "string" || !NODE_ID.test(value.reviewDataHost))) return false;
  const origin = value.browserOrigin;
  return typeof value.uplinkUrl === "string" && typeof value.hostNodeId === "string" && NODE_ID.test(value.hostNodeId)
    && typeof value.reviewResearchHost === "string" && NODE_ID.test(value.reviewResearchHost)
    && (value.modelGatewayMachine === null || (typeof value.modelGatewayMachine === "string" && NODE_ID.test(value.modelGatewayMachine)))
    && typeof origin === "string" && origin.startsWith("https://") && joinAddress(origin.slice("https://".length)) === origin.slice("https://".length);
}

function servedNumber(value: unknown): value is number | undefined {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) > 0);
}

export type JoinDetails = Readonly<{ destination: HostJoinDestination; number: number | undefined }>;
export type JoinDetailsFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Fetches what a host serves about itself, or returns undefined when the value is not a host address.
 * The served uplink must be exactly the typed host's, so a reply cannot send the member's join request elsewhere.
 */
export async function fetchJoinDetails(value: string, options: Readonly<{ fetch?: JoinDetailsFetch; signal?: AbortSignal }> = {}): Promise<JoinDetails | undefined> {
  const host = joinAddress(value);
  if (host === undefined) return undefined;
  const timeout = AbortSignal.timeout(JOIN_DETAILS_TIMEOUT_MS);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  let body: Uint8Array;
  try {
    // A redirect (the browser address's sign-in page, for one) is an answer without join details, not a place to follow.
    const response = await (options.fetch ?? fetch)(`https://${host}${JOIN_DETAILS_PATH}`, { redirect: "manual", headers: { accept: "application/json" }, signal });
    if (response.status !== 200) { await response.body?.cancel(); throw new JoinDetailsError(`No join details at ${host}; use the uplink hostname.`); }
    body = await readCapped(response, host);
  } catch (error) {
    if (error instanceof JoinDetailsError || options.signal?.aborted === true) throw error;
    throw new JoinDetailsError(`Cannot reach ${host}.`);
  }
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); } catch { raw = undefined; }
  if (!plainObject(raw) || Object.keys(raw).some((key) => key !== "version" && key !== "destination" && key !== "number") || raw.version !== 1
    || !servedNumber(raw.number) || !servedDestination(raw.destination)) throw new JoinDetailsError(`${host} sent unreadable join details.`);
  if (raw.destination.uplinkUrl !== `wss://${host}/connector`) throw new JoinDetailsError(`Join details from ${host} name another uplink address.`);
  return { destination: raw.destination, number: raw.number };
}

export async function fetchJoinDestination(...request: Parameters<typeof fetchJoinDetails>): Promise<HostJoinDestination | undefined> {
  return (await fetchJoinDetails(...request))?.destination;
}

/** The reader setup and the bootstrap pass around: a host address in, its destination (or undefined) out. */
export function readJoinDestination(value: string, signal: AbortSignal): Promise<HostJoinDestination | undefined> {
  return fetchJoinDestination(value, { signal });
}
