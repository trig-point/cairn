import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import WebSocket from "ws";
import {
  isMissingOperatorEmailHealth, parseServerMessage, PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX,
  SETUP_AGENT_KINDS, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  SIDECAR_HEALTHZ_PATH, SIDECAR_WEBSOCKET_PATH, SPAWN_ACTION_CAPABILITIES,
  type ServerMessage, type AgentFeedStatusMessage,
} from "@cairn/contract";
import { SOURCE_REVISION_FILE_NAME, SOURCE_REVISION_URL_PATH } from "@cairn/contract/config";
import { expectedHostCompletion, HOST_INSTALL_READINESS_CEILING_MILLISECONDS, hostInstallMode, type HostCompletion } from "@cairn/contract/install-config";
import type { CairnConfig } from "@cairn/contract/config";
import { serviceName, windowsTaskAssetHealthy, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { requiredAgentKinds, type SetupAgent } from "./setup-agent-types.ts";
import { isNotificationService } from "./notification-service.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { unresolvedRelayHostname, type RelayLookup } from "./relay-hostname-readiness.ts";

type FeedStatus = AgentFeedStatusMessage;
type FeedReadiness = Readonly<{ ready: true }> | Readonly<{ ready: false; reason: string }>;
export function evaluateHostFeed(status: FeedStatus | undefined, nodeId: string, requireSpawnCapabilities = true, agentKinds: readonly SetupAgent[]): FeedReadiness {
  if (status === undefined || status.nodeId !== nodeId) return { ready: false, reason: "host feed unavailable (no host status)" };
  if (status.status !== "feed-available") return { ready: false, reason: `host feed unavailable (${status.status})` };
  const missing = requireSpawnCapabilities ? SPAWN_ACTION_CAPABILITIES.filter((capability) => !status.actionCapabilities?.includes(capability)) : [];
  if (missing.length > 0) return { ready: false, reason: `connector not ready; missing spawn capabilities: ${missing.join(", ")}` };
  if (status.agentCliPresence === undefined) return { ready: false, reason: "connector agentCliPresence unreported for the service account; CLI status is present only, never logged in" };
  const presence = status.agentCliPresence;
  const required = requiredAgentKinds(agentKinds);
  const missingKinds = SETUP_AGENT_KINDS.filter((kind) => kind !== "gemini" && presence[kind] === "missing" || required.includes(kind) && presence[kind] !== "present");
  if (missingKinds.length > 0) return { ready: false, reason: agentKinds.length === 0
    ? `connector agent CLI reported missing: ${missingKinds.join(", ")}`
    : `connector did not report recorded agent CLI present: ${missingKinds.join(", ")}` };
  return SETUP_AGENT_KINDS.some((kind) => presence[kind] === "present")
    ? { ready: true } : { ready: false,
      reason: "Claude Code, Codex or Gemini is required for the service account; no CLI is present" };
}

export type ReadinessInputs = Readonly<{
  config: CairnConfig;
  agentKinds: readonly SetupAgent[];
  manager: ServiceManager;
  services: readonly ServiceSpec[];
  logDirectory: string;
  print: (line: string) => void;
  onFeedStatus?: (status: FeedStatus) => void;
  waitForRetry?: (signal: AbortSignal) => Promise<void>;
  clock?: AdmissionClock;
  relayLookup?: RelayLookup;
  /** Guided setup creates the relay record beforehand, so a relay hostname that does not resolve fails readiness. */
  relayMustResolve?: boolean;
  /** The sidecar answers over HTTP again, whatever the later checks find. */
  onHttpReady?: () => void;
  /** The sidecar starts held for an update: check its hold and source revision, not the web build or feed. */
  updateHold?: boolean;
}>;

/** Why a held /healthz body does not prove the hold, or undefined when it does. */
export function heldHealthProblem(body: unknown, expected: HostCompletion["expectedAccessVerification"]): string | undefined {
  if (typeof body !== "object" || body === null) return "sidecar is not held for an update";
  const health = body as { updateHold?: unknown; accessVerification?: unknown; status?: unknown };
  if (health.updateHold !== true) return "sidecar is not held for an update";
  if (health.accessVerification !== expected) return `sidecar access verification must be ${expected}`;
  return health.status === "ok" ? undefined : "sidecar is not ready";
}

/** Why a held answer does not prove this release, or undefined when it does. */
function heldHttpProblem(healthStatus: number, revisionStatus: number, revisionText: string, expected: string, problem: string | undefined): string | undefined {
  if (problem !== undefined) return problem;
  if (revisionStatus !== 200) return `source revision ${revisionStatus}`;
  if (revisionText !== expected) return `source revision mismatch (expected ${expected}, got ${revisionText})`;
  return healthStatus === 200 ? undefined : `health ${healthStatus}`;
}
export type HostReadiness = (inputs: ReadinessInputs) => Promise<FeedReadiness>;

export const checkHostReadiness: HostReadiness = async (inputs) => {
  inputs = { ...inputs, services: inputs.services.filter((spec) => !isNotificationService(spec)) };
  const abort = new AbortController();
  const clock = inputs.clock ?? admissionClock;
  const ceiling = clock.schedule(() => abort.abort(), HOST_INSTALL_READINESS_CEILING_MILLISECONDS);
  let firstFailure: FeedReadiness | undefined;
  const withLogs = (reason: string): FeedReadiness => ({ ready: false, reason: `${reason}; connector log ${join(inputs.logDirectory, "connector.log")}; herdr log ${join(inputs.logDirectory, "herdr.log")}` });
  function cancelOnFailure(result: FeedReadiness): void {
    if (!result.ready && firstFailure === undefined) {
      firstFailure = result;
      abort.abort();
    }
  }
  try {
    const [, { result }] = await Promise.all([
      waitServices(inputs, abort.signal).then((failure) => {
        if (failure !== undefined) cancelOnFailure(withLogs(failure));
      }),
      waitSidecar(inputs, abort.signal).then((sidecar) => {
        if (!sidecar.result.ready) cancelOnFailure(sidecar.httpFailure === undefined ? withLogs(sidecar.result.reason) : sidecar.result);
        return sidecar;
      }),
    ]);
    if (firstFailure !== undefined) return firstFailure;
    const continuous = inputs.services.filter((spec) => spec.run.kind === "always" && !serviceName(spec.target).endsWith(".tunnel")).map((spec) => serviceName(spec.target));
    inputs.print(`readiness: running continuous services: ${continuous.join(", ")}`);
    const scheduled = inputs.services.filter((spec) => spec.run.kind === "every").map((spec) => serviceName(spec.target));
    if (scheduled.length > 0) inputs.print(`readiness: loaded scheduled services: ${scheduled.join(", ")}`);
    inputs.print(inputs.updateHold === true ? "readiness: sidecar is held for an update and serves this release" : "readiness: sidecar serves the web build");
    if (!result.ready) return result;
    if (inputs.updateHold !== true) inputs.print("readiness: host feed is available with every spawn capability");
    const relay = await unresolvedRelayHostname(inputs.config, inputs.relayLookup);
    if (relay !== undefined && inputs.relayMustResolve === true) return { ready: false, reason: relay };
    if (relay !== undefined) inputs.print(`readiness: ${relay}`);
    return result;
  } finally {
    // Rejections must stop sibling polling before the ceiling is cleared.
    abort.abort();
    ceiling();
  }
};

async function waitSidecar(inputs: ReadinessInputs, signal: AbortSignal): Promise<Readonly<{ httpFailure: string | undefined; result: FeedReadiness }>> {
  if (inputs.updateHold === true) {
    const httpFailure = await waitHeldHttp(inputs, signal);
    if (httpFailure === undefined) inputs.onHttpReady?.();
    return { httpFailure, result: httpFailure === undefined ? { ready: true } : { ready: false, reason: httpFailure } };
  }
  const httpFailure = await waitHttp(inputs, signal);
  if (httpFailure === undefined) inputs.onHttpReady?.();
  return { httpFailure, result: httpFailure === undefined ? await waitFeed(inputs, signal) : { ready: false, reason: httpFailure } };
}

/** The held sidecar answers only /healthz and /source-sha.txt; the web build and feed stay held back. */
async function waitHeldHttp(inputs: ReadinessInputs, signal: AbortSignal): Promise<string | undefined> {
  const { config } = inputs;
  if (config.sidecar.webBuildDirectory === undefined) return "sidecar web build path is missing";
  const revisionPath = join(config.sidecar.webBuildDirectory, SOURCE_REVISION_FILE_NAME);
  let expected: string;
  try { expected = (await readFile(revisionPath, "utf8")).trim(); }
  catch (error) { return `sidecar source revision is missing or unreadable at ${revisionPath} (${(error as Error).name})`; }
  if (expected === "") return `sidecar source revision is empty at ${revisionPath}`;
  const origin = sidecarLoopbackOrigin(config.sidecar);
  let lastProblem = "no answer yet";
  while (!signal.aborted) {
    try {
      const [health, revision] = await Promise.all([
        fetch(`${origin}${SIDECAR_HEALTHZ_PATH}`, { signal }),
        fetch(`${origin}${SOURCE_REVISION_URL_PATH}`, { signal }),
      ]);
      let body: unknown;
      try { body = await health.json(); }
      catch (error) { body = { unreadable: (error as Error).name }; }
      const revisionText = revision.status === 200 ? (await revision.text()).trim() : "";
      const problem = heldHttpProblem(health.status, revision.status, revisionText, expected, heldHealthProblem(body, expectedHostCompletion(hostInstallMode(config)).expectedAccessVerification));
      if (problem === undefined) return undefined;
      lastProblem = problem;
    } catch (error) { if (signal.aborted) break; lastProblem = (error as Error).name; }
    await (inputs.waitForRetry ?? ((retrySignal) => (inputs.clock ?? admissionClock).wait(100, retrySignal)))(signal);
  }
  return `sidecar not answering held with this release (${lastProblem})`;
}

async function waitServices(inputs: ReadinessInputs, signal: AbortSignal): Promise<string | undefined> {
  let failure = "required services not running";
  while (!signal.aborted) {
    const missing: string[] = [];
    for (const spec of inputs.services) {
      if (signal.aborted) return failure;
      const state = await inputs.manager.inspect(spec.target);
      if (state.status !== "present" || !state.loaded || (spec.run.kind === "always" && !state.running) || !windowsTaskAssetHealthy(state.definitions, state.assetHealth)) missing.push(serviceName(spec.target));
    }
    if (missing.length === 0) return undefined;
    failure = `required services not running: ${missing.join(", ")}`;
    await (inputs.waitForRetry ?? ((retrySignal) => (inputs.clock ?? admissionClock).wait(100, retrySignal)))(signal);
  }
  return failure;
}

function sidecarLoopbackOrigin({ bindHost, port }: CairnConfig["sidecar"]): string {
  return `http://${bindHost === "::1" ? "[::1]" : bindHost}:${port}`;
}

async function waitHttp(inputs: ReadinessInputs, signal: AbortSignal): Promise<string | undefined> {
  const { config } = inputs;
  if (config.sidecar.webBuildDirectory === undefined) return "sidecar web build path is missing";
  const indexPath = join(config.sidecar.webBuildDirectory, "index.html");
  let index: string;
  try { index = await readFile(indexPath, "utf8"); }
  catch { return `sidecar web build is missing or unreadable at ${indexPath}`; }
  const origin = sidecarLoopbackOrigin(config.sidecar);
  const expected = expectedHostCompletion(hostInstallMode(config)).expectedAccessVerification;
  while (!signal.aborted) {
    try {
      const [site, health] = await Promise.all([fetch(`${origin}/`, { signal }), fetch(`${origin}${SIDECAR_HEALTHZ_PATH}`, { signal })]);
      if (site.status === 200 && await site.text() === index) {
        if (health.status === 200) {
          const body = await health.json() as { accessVerification?: unknown } | null;
          if (body?.accessVerification === expected) return undefined;
        } else if (config.sidecar.access !== undefined && config.sidecar.access.operatorEmail === undefined
          && await isMissingOperatorEmailHealth(health)) {
          inputs.print("Set sidecar.access.operatorEmail in config.json, then restart the host sidecar.");
          return undefined;
        }
      }
    } catch { if (signal.aborted) break; }
    await (inputs.waitForRetry ?? ((retrySignal) => (inputs.clock ?? admissionClock).wait(100, retrySignal)))(signal);
  }
  return "sidecar not answering with the web build and healthy status";
}

async function waitFeed(inputs: ReadinessInputs, signal: AbortSignal): Promise<FeedReadiness> {
  return waitSubscribedFeed(inputs.config, inputs.config.daemon.nodeId, signal, (status, nodeId) => evaluateHostFeed(status, nodeId, true, inputs.agentKinds), inputs.onFeedStatus);
}

export function observeMemberRoster(config: CairnConfig, nodeId: string, signal: AbortSignal,
  print: (line: string) => void = (line) => { process.stdout.write(`${line}\n`); }): Promise<FeedReadiness> {
  let lastCheck: FeedReadiness | undefined;
  return waitSubscribedFeed(config, nodeId, signal, (status, expected) => {
    if (status?.nodeId !== expected) return { ready: false, reason: "member roster observation missing" };
    if (status.status === "feed-available") {
      lastCheck = evaluateHostFeed(status, expected, false, []);
      return lastCheck;
    }
    if (lastCheck !== undefined) return { ready: false,
      reason: `member feed dropped after CLI presence was checked: ${lastCheck.ready ? "connector reported an agent CLI present" : lastCheck.reason}` };
    print("Agent CLIs on the member: not reported");
    return { ready: true };
  });
}

export async function observeGatewayFeed(config: CairnConfig, nodeId: string, signal: AbortSignal): Promise<FeedStatus | undefined> {
  signal.throwIfAborted();
  const ceiling = new AbortController();
  const cancel = admissionClock.schedule(() => ceiling.abort(), 5_000);
  let feed: FeedStatus | undefined;
  try {
    const result = await waitSubscribedFeed(config, nodeId, AbortSignal.any([ceiling.signal, signal]), (status) => {
      feed = status;
      return status === undefined ? { ready: false, reason: "No gateway status." } : { ready: true };
    });
    signal.throwIfAborted();
    if (!result.ready && !ceiling.signal.aborted) throw new Error("Cannot read gateway status.");
    return feed;
  } finally { cancel(); }
}

async function waitSubscribedFeed(config: CairnConfig, nodeId: string, signal: AbortSignal, evaluate: (status: FeedStatus | undefined, nodeId: string) => FeedReadiness, onFeedStatus?: (status: FeedStatus) => void): Promise<FeedReadiness> {
  if (signal.aborted) return { ready: false, reason: "host feed unavailable (readiness ceiling reached)" };
  const origin = config.sidecar.allowedOrigins[0];
  if (origin === undefined) return { ready: false, reason: "sidecar allowed origin missing" };
  const helloId = randomUUID();
  const token = Buffer.from(config.sidecar.authToken.reveal(), "utf8").toString("base64url");
  return new Promise((settle) => {
    const url = new URL(SIDECAR_WEBSOCKET_PATH, sidecarLoopbackOrigin(config.sidecar));
    url.protocol = "ws:";
    const socket = new WebSocket(url, [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${token}`], { origin });
    let last: FeedStatus | undefined;
    let settled = false;
    let subscribed = false;
    const deadline = () => finish(evaluate(last, nodeId));
    function finish(result: FeedReadiness): void {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", deadline);
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      settle(result);
    }
    signal.addEventListener("abort", deadline, { once: true });
    socket.on("open", () => socket.send(JSON.stringify({ type: "hello", requestId: helloId, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] })));
    socket.on("error", () => finish({ ready: false, reason: "sidecar readiness WebSocket failed" }));
    socket.on("close", () => finish({ ready: false, reason: "sidecar readiness WebSocket closed" }));
    socket.on("unexpected-response", () => finish({ ready: false, reason: "sidecar readiness WebSocket refused" }));
    socket.on("message", (bytes) => {
      let message: ServerMessage;
      const text = Array.isArray(bytes) ? Buffer.concat(bytes).toString("utf8") : bytes instanceof ArrayBuffer ? Buffer.from(bytes).toString("utf8") : bytes.toString("utf8");
      try { message = parseServerMessage(JSON.parse(text)); }
      catch { finish({ ready: false, reason: "sidecar readiness frame invalid" }); return; }
      if (message.type === "hello.ack" && message.requestId === helloId) {
        subscribed = true;
        socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: randomUUID() }));
      } else if (subscribed && message.type === "agent.feed.status" && message.nodeId === nodeId) {
        last = message;
        onFeedStatus?.(message);
        const result = evaluate(message, nodeId);
        if (result.ready) finish(result);
      } else if (message.type === "error") finish({ ready: false, reason: "sidecar readiness request refused" });
    });
  });
}
