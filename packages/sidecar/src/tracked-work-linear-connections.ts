import { readFile } from "node:fs/promises";
import { isLinearKey, linearVaultRowsSchema, type LinearVaultRows } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { readCredentialVault, type CredentialVault } from "./credential-vault.ts";
import { TrackerDriverRegistry } from "./tracked-work-drivers.ts";
import { LinearDriver, type LinearDriverConnection, type LinearDriverOptions, type LinearKeySource } from "./tracked-work-linear.ts";
import { SWEEP_TICKS_PER_INTERVAL } from "./tracked-work-limits.ts";
import type { LinearQuota } from "./tracked-work-linear-quota.ts";
import type { ConnectionPolicy } from "./tracked-work-page.ts";
import type { TrackedWorkAccess } from "./tracked-work-read.ts";

type ConfigConnections = NonNullable<CairnConfig["sidecar"]["linear"]>["connections"];

/** The GitHub connection a Settings connection's PR links name; config connections name their own. */
const SETTINGS_PULL_REQUEST_CONNECTION_ID = "github";
export const SETTINGS_REFRESH_INTERVAL_SECONDS = 3600;
export const LOCAL_SETTINGS_REFRESH_INTERVAL_SECONDS = 300;
/** Settings connections have no review states; one that needs them stays in config. */
const SETTINGS_REVIEW_STATES: Readonly<Record<string, string[]>> = {};

export function settingsPolling(localHost: boolean, config: ConfigConnections): Readonly<{ settingsRefreshIntervalSeconds: number; githubBudgetFloorMs: number }> {
  if (!localHost) return { settingsRefreshIntervalSeconds: SETTINGS_REFRESH_INTERVAL_SECONDS, githubBudgetFloorMs: 0 };
  const configuredIntervals = Object.values(config).map(({ refreshIntervalSeconds }) => refreshIntervalSeconds);
  return {
    settingsRefreshIntervalSeconds: LOCAL_SETTINGS_REFRESH_INTERVAL_SECONDS,
    githubBudgetFloorMs: Math.min(SETTINGS_REFRESH_INTERVAL_SECONDS, ...configuredIntervals) * 1000,
  };
}

/** Everything the runtime reads about its Linear connections. It holds no key: each driver reads its key when it reads. */
export type LinearSnapshot = Readonly<{
  registry: TrackerDriverRegistry;
  connections: TrackedWorkAccess["connections"];
  policies: ReadonlyMap<string, ConnectionPolicy>;
  /** The organization of each Settings connection; a config connection names only its workspace. */
  organizations: ReadonlyMap<string, string>;
}>;

export type DriverTuning = Omit<LinearDriverOptions, "connectionId" | "connection" | "keySource" | "quota">;

const UNREADABLE = { kind: "failed", reason: "credential-unreadable" } as const;

/** A config connection's key: its file, trimmed. */
export function keyFileSource(path: string): LinearKeySource {
  return async () => {
    let key: string;
    try {
      key = (await readFile(path, "utf8")).trim();
    } catch {
      return UNREADABLE;
    }
    return isLinearKey(key) ? { kind: "key", key } : UNREADABLE;
  };
}

/** A Settings connection's key, from its vault row as the vault holds it now. */
export function vaultKeySource(vault: CredentialVault, name: string): LinearKeySource {
  return async () => {
    const reading = await readCredentialVault(vault, linearVaultRowsSchema);
    if (reading.kind === "unavailable") return { kind: "failed", reason: "credential-store-unavailable" };
    const row = reading.kind === "rows" ? reading.rows.find((candidate) => candidate.name === name) : undefined;
    return row === undefined ? UNREADABLE : { kind: "key", key: row.key };
  };
}

function settingsConnection(workspace: string, refreshIntervalSeconds: number): LinearDriverConnection {
  return { reviewStates: SETTINGS_REVIEW_STATES, refreshIntervalSeconds, pullRequestConnectionId: SETTINGS_PULL_REQUEST_CONNECTION_ID, workspace };
}

/** A read is stale once its accepted age passes its schedule: the poll interval and one sweep tick for the project and membership, plus the link sweep for links. */
export function connectionPolicy(connection: Pick<LinearDriverConnection, "refreshIntervalSeconds" | "reviewStates">): ConnectionPolicy {
  const intervalMs = connection.refreshIntervalSeconds * 1000;
  const reviewStates = new Map(Object.entries(connection.reviewStates).map(([teamId, states]) => [teamId, new Set(states)]));
  return { derive: { refreshIntervalMs: { project: intervalMs, membership: intervalMs }, reviewStates }, staleAfterMs: intervalMs + intervalMs / SWEEP_TICKS_PER_INTERVAL };
}

/**
 * Builds the connections from config and the Settings vault rows in hand, with no I/O. Config wins a name or workspace
 * both hold. Returns the fixed diagnostics to log, which name connections and config keys and nothing else.
 */
export function reconcileLinearConnections(input: Readonly<{
  config: ConfigConnections;
  settings: Readonly<{ vault: CredentialVault; rows: LinearVaultRows }> | undefined;
  settingsRefreshIntervalSeconds?: number;
  quota: LinearQuota;
  tuning?: DriverTuning;
}>): Readonly<{ snapshot: LinearSnapshot; diagnostics: readonly string[] }> {
  const entries: (readonly [string, LinearDriverConnection, LinearKeySource])[] = Object.entries(input.config)
    .map(([name, { tokenPath, ...connection }]) => [name, connection, keyFileSource(tokenPath)]);
  const organizations = new Map<string, string>();
  const diagnostics: string[] = [];
  const settings = input.settings;
  if (settings !== undefined && settings.rows.length > 0) {
    for (const [name, connection] of entries) {
      if (connection.workspace === undefined) diagnostics.push(`Set sidecar.linear.connections.${name}.workspace to choose between it and Linear connections from Settings.`);
    }
    const configWorkspaces = new Set(entries.map(([, connection]) => connection.workspace));
    for (const row of settings.rows) {
      if (Object.hasOwn(input.config, row.name) || configWorkspaces.has(row.workspace)) {
        diagnostics.push(`Linear connection ${row.name} from Settings is also in the host config, which is used instead.`);
      } else {
        entries.push([row.name, settingsConnection(row.workspace, input.settingsRefreshIntervalSeconds ?? SETTINGS_REFRESH_INTERVAL_SECONDS), vaultKeySource(settings.vault, row.name)]);
        organizations.set(row.name, row.organizationId);
      }
    }
  }
  const drivers = new Map(entries.map(([connectionId, connection, keySource]) =>
    [connectionId, new LinearDriver({ ...input.tuning, connectionId, connection, keySource, quota: input.quota })]));
  return {
    snapshot: {
      registry: new TrackerDriverRegistry(drivers),
      connections: entries.map(([connectionId, { workspace }]) => (workspace === undefined ? { connectionId } : { connectionId, workspace })),
      policies: new Map(entries.map(([connectionId, connection]) => [connectionId, connectionPolicy(connection)])),
      organizations,
    },
    diagnostics,
  };
}
