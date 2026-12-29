import { resolveFleetStatePath, resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import type { LaneAttemptsResult } from "@cairn/contract/fleet";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readLaneAttempts, requestLaneAttemptPage, type LaneAttempts } from "@cairn/connector";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { emitHelperRun } from "./command-telemetry.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { isInertFleetConfig } from "./member-handoff-config.ts";

export type LaneHistoryOptions = ProgressContext & Readonly<{
  environment: NodeJS.ProcessEnv;
  clock?: AdmissionClock;
  readConfig?: () => Promise<CairnConfig>;
  loadRelayIdentity?: () => Promise<{ key: Buffer }>;
}>;

type SavedLaneAttempts = (LaneAttempts & { source: "local" | "relay" }) | { error: string };

export async function loadSavedLaneAttempts(config: CairnConfig, options: LaneHistoryOptions): Promise<SavedLaneAttempts> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const attempts = await readSavedLaneAttempts(config, options);
    if (!("error" in attempts) && attempts.issue === undefined) exitCode = 0;
    return attempts;
  } finally { await emitHelperRun("lane-attempts.ts", started, exitCode, options.environment); }
}

async function laneHistorySource(config: CairnConfig, environment: NodeJS.ProcessEnv): Promise<"local" | "relay" | { error: string }> {
  const { recordPath } = resolveHostInstallPaths(environment, config.daemon.nodeId);
  const problems: string[] = [];
  const record = await readInstallRecord(recordPath, problems).catch(() => undefined);
  if (record === undefined || problems.length > 0 || (record.memberApplication !== undefined && record.member === undefined)) {
    return { error: "restore a valid Cairn install record" };
  }
  const recordedHost = record.fleetModelGateway !== undefined || Object.keys(record.services).some(name => name.endsWith(".sidecar"));
  const configuredHost = config.sidecar.webBuildDirectory !== undefined
    || !isInertFleetConfig(config.sidecar.fleet, config.daemon.nodeId, config.connector?.uplink.credentialPath)
    || (config.sidecar.fleet?.uplink !== undefined && config.connector === undefined);
  if (record.member !== undefined) {
    if (recordedHost || configuredHost || record.member.nodeId !== config.daemon.nodeId) {
      return { error: "repair conflicting host and member setup" };
    }
    return "relay";
  }
  // A connector-only config can describe either a legacy listener or a member tunnel.
  return recordedHost || configuredHost ? "local" : "relay";
}

async function readSavedLaneAttempts(config: CairnConfig, options: LaneHistoryOptions): Promise<SavedLaneAttempts> {
  const source = await laneHistorySource(config, options.environment);
  if (source === "local") {
    return { ...readLaneAttempts(`${resolveFleetStatePath(config.sidecar.fleet?.statePath, options.environment)}.lane-attempts.sqlite`), source };
  }
  if (source !== "relay") return source;
  const attempts = await readRelayedLaneAttempts(config, options);
  return "error" in attempts ? attempts : { ...attempts, source };
}

async function readRelayedLaneAttempts(config: CairnConfig, options: LaneHistoryOptions): Promise<LaneAttempts | { error: string }> {
  const connector = config.connector;
  const connectorError = { error: "check or update the connector to read lane history" };
  const loadRelayIdentity = options.loadRelayIdentity;
  if (connector === undefined || loadRelayIdentity === undefined) return connectorError;
  const progress = options.progress?.isTerminal === true ? options.progress : undefined;
  return installWait({ ...options, progress }, "reading lane history", options.clock ?? admissionClock, async () => {
    let key: Buffer | undefined;
    try {
      ({ key } = await loadRelayIdentity());
      const socketPath = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
      const attempts: LaneAttempts = { ended: [], open: [], liveSessions: new Set() };
      let after = 0;
      for (;;) {
        const deadline = AbortSignal.timeout(15_000);
        const signal = options.signal === undefined ? deadline : AbortSignal.any([deadline, options.signal]);
        const page = await requestLaneAttemptPage(socketPath, key, after, signal);
        switch (page.kind) {
          case "unsupported": return { error: "update the sidecar and connector to read lane history" };
          case "sidecar-unreachable": return { error: "reconnect the sidecar to read lane history" };
          case "store-unavailable": return { error: "check the lane attempts store on the host" };
        }
        if (!appendAttemptPage(attempts, page, after)) return connectorError;
        if (page.next === undefined) return attempts;
        if (page.next <= after) return connectorError;
        after = page.next;
      }
    } catch { return connectorError; }
    finally { key?.fill(0); }
  }, result => !("error" in result));
}

function appendAttemptPage(attempts: LaneAttempts, page: Extract<LaneAttemptsResult, { kind: "rows" }>, after: number): boolean {
  for (const row of page.rows) {
    if (row.rowid <= after || (page.next !== undefined && row.rowid > page.next)) return false;
    if ("state" in row) {
      attempts.open.push(row);
      if (row.sessionId !== undefined) attempts.liveSessions.add(row.sessionId);
    } else attempts.ended.push(row);
  }
  return true;
}
