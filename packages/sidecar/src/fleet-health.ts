import type { FleetHealthSnapshotMessage } from "@cairn/contract";
import { GATEWAY_HEALTH_TTL_MS, LANE_LOGIN_TTL_MS, REVIEW_CREDENTIAL_SEATS, REVIEW_CREDENTIAL_TTL_MS, type ReviewCredentials, type ConnectorHelloAckFrame, type LaneCredential, type LaneCredentials, type ModelBalancerId } from "@cairn/contract/fleet";
import type { CorpusReaderPort } from "./corpus/index.ts";
import type { CorpusTraversalOwner } from "./corpus/traversal.ts";
import type { FeedConsumer } from "./feed/index.ts";

type Reading = FleetHealthSnapshotMessage["readings"][number];
type GatewayChoice = Extract<ConnectorHelloAckFrame["modelGateway"], { mode: "gateway" }>;
type GatewayRouteEvidence = { reachable: boolean; observedAt: number };
type GatewayEvidence = Partial<Record<ModelBalancerId, GatewayRouteEvidence>> | "unsupported" | "waiting" | undefined;

const CORPUS_DEADLINE_MS = 1_500;
const CORPUS_REFRESH_MS = 15_000;
const CORPUS_TTL_MS = 30_000;
const HOST_TTL_MS = 15_000;

type Sources = Readonly<{
  hostNodeId: string;
  corpusNodeId?: string | undefined;
  corpusReader?: CorpusReaderPort | undefined;
  feed: Pick<FeedConsumer, "displayFeedStatuses" | "displayFeedObservation" | "getFeedStatuses" | "latestFeedObservation">;
  members: () => Iterable<string>;
  feedTtlMs: number;
  gateway: () => ConnectorHelloAckFrame["modelGateway"];
  gatewayEvidence: (nodeId: string, gateway: GatewayChoice) => GatewayEvidence;
  hasNoAccount: (provider: "claude" | "codex") => boolean;
  now?: () => number;
}>;

function feedReadings(feed: Sources["feed"], browserDisplay: boolean) {
  return browserDisplay
    ? { statuses: feed.displayFeedStatuses(), observedAt: (nodeId: string) => feed.displayFeedObservation(nodeId) }
    : { statuses: feed.getFeedStatuses(), observedAt: (nodeId: string) => feed.latestFeedObservation(nodeId) };
}

export function createFleetHealthReader(sources: Sources): (browserDisplay?: boolean) => Promise<Reading[]> {
  const now = sources.now ?? (() => performance.now());
  const probeCorpus = corpusProbe(sources.corpusReader, sources.corpusNodeId, sources.hostNodeId, now);
  return async (browserDisplay = false) => {
    const corpus = await probeCorpus();
    const members = new Set([sources.hostNodeId, ...sources.members()]);
    const { statuses, observedAt } = feedReadings(sources.feed, browserDisplay);
    const feeds = new Map(statuses.map(({ nodeId, message }) => [nodeId, message]));
    const host: Reading = {
      kind: "host", nodeId: sources.hostNodeId, source: "host-reply",
      state: "live", ageMs: 0, expiresInMs: HOST_TTL_MS,
    };
    const rows: Reading[] = [host, corpus];
    const gateway = sources.gateway();
    const routes = gateway?.mode === "gateway" ? gateway.balancers ?? [] : [];
    if (routes.length === 0) rows.push({
      kind: "inference-gateway", nodeId: sources.hostNodeId, source: "fleet-config",
      ...(gateway?.mode === "gateway" && gateway.balancersUnavailable === true
        ? { state: "unknown", reason: "no-reading" } : { state: "disabled", reason: "not-configured" }),
      ageMs: 0, expiresInMs: HOST_TTL_MS,
    });
    for (const nodeId of members) {
      rows.push({
        kind: "member-feed", nodeId, source: "feed-authority",
        ...feedReading(feeds.get(nodeId), observedAt(nodeId), now(), sources.feedTtlMs),
      });
      const evidence = gateway?.mode === "gateway" ? sources.gatewayEvidence(nodeId, gateway) : undefined;
      for (const route of routes) {
        if (route === "gemini" && (typeof evidence !== "object" || evidence.gemini === undefined)) continue;
        const reading = gatewayReading(evidence, route, now());
        const empty = reading.state === "live" && route !== "gemini" && sources.hasNoAccount(route);
        rows.push({
          kind: "inference-gateway", nodeId, route, source: "connector-probe",
          ...reading, ...(empty ? { state: "unavailable", reason: "no-accounts" } : {}),
        });
      }
    }
    return rows;
  };
}

function feedReading(
  feed: ReturnType<FeedConsumer["displayFeedStatuses"]>[number]["message"] | undefined,
  observedAt: number | undefined,
  now: number,
  ttl: number,
): Pick<Reading, "state" | "reason" | "ageMs" | "expiresInMs"> {
  const empty = { ageMs: 0, expiresInMs: ttl };
  if (feed?.status === "feed-unavailable") {
    return feed.unavailable === "version-mismatch" ? { ...empty, state: "unsupported", reason: "upgrade-needed" }
      : { ...empty, state: "unavailable", reason: "feed-unavailable" };
  }
  if (feed === undefined || observedAt === undefined) return { ...empty, state: "unknown", reason: "no-reading" };
  const ageMs = Math.min(2_147_483_647, Math.max(0, Math.floor(now - observedAt)));
  const expiresInMs = Math.max(0, ttl - ageMs);
  return expiresInMs === 0 ? { state: "stale", reason: "expired", ageMs, expiresInMs } : { state: "live", ageMs, expiresInMs };
}

function gatewayReading(evidence: GatewayEvidence, route: ModelBalancerId, now: number):
  Pick<Reading, "state" | "reason" | "ageMs" | "expiresInMs"> {
  if (evidence === undefined) return { state: "unavailable", reason: "member-offline", ageMs: 0, expiresInMs: HOST_TTL_MS };
  if (evidence === "waiting") return { state: "unknown", reason: "no-reading", ageMs: 0, expiresInMs: HOST_TTL_MS };
  if (evidence === "unsupported") {
    return { state: "unsupported", reason: "upgrade-needed", ageMs: 0, expiresInMs: HOST_TTL_MS };
  }
  const reading = evidence[route];
  if (reading === undefined) {
    return { state: "unknown", reason: "no-reading", ageMs: 0, expiresInMs: HOST_TTL_MS };
  }
  const ageMs = Math.min(2_147_483_647, Math.max(0, Math.floor(now - reading.observedAt)));
  const expiresInMs = Math.max(0, GATEWAY_HEALTH_TTL_MS - ageMs);
  if (expiresInMs === 0) return { state: "stale", reason: "expired", ageMs, expiresInMs };
  return reading.reachable ? { state: "live", ageMs, expiresInMs }
    : { state: "unavailable", reason: "probe-failed", ageMs, expiresInMs };
}

function corpusProbe(reader: CorpusReaderPort | undefined, nodeId: string | undefined, hostNodeId: string, now: () => number) {
  let sample: { startedAt: number; state: "live" | "unavailable"; reason?: Reading["reason"] } | undefined;
  let pending: Promise<void> | undefined;
  let activeRead = false;
  return async (): Promise<Reading> => {
    if (reader === undefined || nodeId === undefined) {
      return { kind: "corpus", nodeId: nodeId ?? hostNodeId, source: "fleet-config",
        state: "disabled", reason: "not-configured", ageMs: 0, expiresInMs: HOST_TTL_MS };
    }
    if (!activeRead && pending === undefined && (sample === undefined || now() - sample.startedAt >= CORPUS_REFRESH_MS)) {
      const startedAt = now();
      activeRead = true;
      const owner = reader.createTraversalOwner?.();
      const release = async () => {
        if (owner !== undefined) await reader.releaseTraversalOwner?.(owner);
      };
      const check = readCorpusPage(reader, nodeId, owner).finally(release)
        .catch(() => "probe-failed" as const).finally(() => { activeRead = false; });
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<"probe-timeout">(resolve => {
        timer = setTimeout(() => {
          resolve("probe-timeout");
          void release().catch(() => undefined);
        }, CORPUS_DEADLINE_MS).unref();
      });
      pending = Promise.race([check, deadline]).then(reason => {
        sample = reason === undefined ? { startedAt, state: "live" } : { startedAt, state: "unavailable", reason };
      }).finally(() => {
        clearTimeout(timer);
        pending = undefined;
      });
    }
    await pending;
    const base = { kind: "corpus", nodeId, source: "corpus-reader" };
    if (sample === undefined) return { ...base, state: "unknown", reason: "no-reading", ageMs: 0, expiresInMs: HOST_TTL_MS };
    const ageMs = Math.min(2_147_483_647, Math.floor(now() - sample.startedAt));
    const expiresInMs = Math.max(0, CORPUS_TTL_MS - ageMs);
    return expiresInMs === 0 ? { ...base, state: "stale", reason: "expired", ageMs, expiresInMs }
      : { ...base, state: sample.state, ...(sample.reason === undefined ? {} : { reason: sample.reason }), ageMs, expiresInMs };
  };
}

async function readCorpusPage(reader: CorpusReaderPort, nodeId: string, owner: CorpusTraversalOwner | undefined):
  Promise<"probe-failed" | undefined> {
  const result = await reader.list({ type: "corpus.list", requestId: "fleet-health-corpus", nodeId, limit: 1 }, owner);
  return result.type === "corpus.listing" ? undefined : "probe-failed";
}

type LaneReading = NonNullable<FleetHealthSnapshotMessage["laneCredentials"]>[number];
type LaneEvidence = { readings: LaneCredentials; receivedAt: number };
const LANE_REPORT_TTL_MS = 75_000;

export function fleetLaneCredentials(
  members: Iterable<string>,
  evidenceFor: (nodeId: string) => LaneEvidence | undefined,
  now = performance.now(),
): LaneReading[] {
  const rows: LaneReading[] = [];
  for (const nodeId of members) {
    const evidence = evidenceFor(nodeId);
    const ageMs = evidence === undefined ? 0 : boundedAge(now - evidence.receivedAt);
    const expiresInMs = Math.max(0, LANE_REPORT_TTL_MS - ageMs);
    for (const agent of ["claude", "codex"] as const) {
      const reading = evidence?.readings[agent];
      if (reading === undefined && evidence !== undefined) continue;
      const login = reading?.login;
      rows.push({
        nodeId, agent, ageMs, expiresInMs, providerAcceptance: "unverified",
        setup: reading?.setup ?? "unknown",
        qualification: reading?.qualification ?? "unknown",
        authMode: reading?.authMode ?? "unknown",
        ...(reading?.cliVersion === undefined ? {} : { cliVersion: reading.cliVersion }),
        ...(login === undefined ? {} : { localSignIn: laneLoginReading(login, ageMs, expiresInMs) }),
      });
    }
  }
  return rows;
}

function laneLoginReading(
  login: NonNullable<LaneCredential["login"]>,
  reportAge: number,
  reportExpiry: number,
): NonNullable<LaneReading["localSignIn"]> {
  const ageMs = boundedAge(reportAge + login.ageMs);
  const expiresInMs = Math.max(0, Math.min(reportExpiry, LANE_LOGIN_TTL_MS - ageMs));
  return { state: expiresInMs === 0 ? "stale" : login.state, source: login.source, ageMs, expiresInMs };
}

function boundedAge(value: number): number {
  return Math.min(2_147_483_647, Math.max(0, Math.floor(value)));
}

export function fleetReviewCredentials(
  members: Iterable<string>,
  evidenceFor: (nodeId: string) => { readings: ReviewCredentials; receivedAt: number } | undefined,
  now = performance.now(),
): NonNullable<FleetHealthSnapshotMessage["reviewCredentials"]> {
  const rows: NonNullable<FleetHealthSnapshotMessage["reviewCredentials"]> = [];
  for (const nodeId of members) {
    const evidence = evidenceFor(nodeId);
    const readings = evidence?.readings ?? REVIEW_CREDENTIAL_SEATS.map(seat => ({
      seat, platform: "unknown", policy: "unknown", version: "unknown", login: "unknown", ageMs: 0,
    } as const));
    for (const reading of readings) {
      const seat = REVIEW_CREDENTIAL_SEATS.find(id => id === reading.seat);
      if (seat === undefined) continue;
      const ageMs = boundedAge(now - (evidence?.receivedAt ?? now) + reading.ageMs);
      const expiresInMs = Math.max(0, REVIEW_CREDENTIAL_TTL_MS - ageMs);
      const requiredAuthMode = seat === "codex-gpt-6.2-sol" ? "codex-chatgpt-file"
        : seat === "musewonder-1.0" ? "unknown" : "claude-first-party";
      rows.push({ ...reading, seat, nodeId, ageMs, expiresInMs, providerAcceptance: "unverified", requiredAuthMode,
        login: expiresInMs === 0 && reading.login !== "unknown" ? "stale" : reading.login });
    }
  }
  return rows;
}
