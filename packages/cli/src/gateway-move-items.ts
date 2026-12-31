/** The one list of what a gateway move takes to the new machine, and of what stays. */
import { join } from "node:path";
import type { CairnConfigInput, ModelBalancerId } from "@cairn/contract/config";
import { MUSE_LIMITS_FILE } from "@cairn/contract/fleet";
import { codexLoginPaths } from "./codex-lb-logins.ts";

/** The stores each gateway itself opens, by their place in its volume. Only these are checked; every other file just moves. */
export const GATEWAY_STORES: Readonly<Record<ModelBalancerId, readonly string[]>> = {
  claude: ["teamclaude.usage.db"],
  codex: ["store.db"],
  gemini: [],
};

export type GatewayMoveFileName = "keys" | "codexLogins" | "codexOperator" | "codexGuest";
export type GatewayMoveFile = Readonly<{ name: GatewayMoveFileName; path: string; required: boolean }>;

type FilePlaces = Readonly<{ stateDirectory: string; connectorStateRoot: string }>;
export const museLimitsPath = ({ connectorStateRoot }: FilePlaces): string => join(connectorStateRoot, MUSE_LIMITS_FILE);

/**
 * Every gateway container's volume moves whole, once. Beside the volumes, these files move; on the new machine they are
 * at these paths, which is where the role change points.
 */
export function gatewayMoveFiles({ stateDirectory, connectorStateRoot }: FilePlaces): readonly GatewayMoveFile[] {
  const logins = codexLoginPaths(stateDirectory);
  return [
    { name: "keys", path: join(connectorStateRoot, "gateway-keys", "keys.json"), required: false },
    { name: "codexLogins", path: logins.saved, required: false },
    { name: "codexOperator", path: logins.operator, required: false },
    { name: "codexGuest", path: logins.guest, required: false },
  ];
}

/** Where the old machine reads them: its config can name its own login files, and a named one has to be there. */
export function gatewayMoveSourceFiles(places: FilePlaces, connector: CairnConfigInput["connector"]): readonly GatewayMoveFile[] {
  const reader = connector?.providerUsage?.codex;
  const port = connector?.modelGateway?.mode === "gateway" ? connector.modelGateway.codex?.port : undefined;
  if (reader === undefined || reader.port !== port) return gatewayMoveFiles(places);
  const named: Partial<Record<GatewayMoveFileName, string | undefined>> = { codexOperator: reader.adminLoginPath, codexGuest: reader.guestPasswordPath };
  return gatewayMoveFiles(places).map((file) => {
    const path = named[file.name];
    return path === undefined ? file : { ...file, path, required: true };
  });
}

/** Settings that are not packed as files: the role change writes them from these values. */
export type GatewayMoveValues = Readonly<{
  /** TeamClaude's exported CA. */
  claudeCa?: string;
  codexGatewayImage?: string;
  /** Stands for the usage settings: Claude's reader follows from the gateway itself. */
  codexReader: boolean;
  museCooldownUntil?: number;
}>;

/** Files a gateway machine writes that do not move, under Cairn's state folder and the connector's. */
export const GATEWAY_MOVE_STAYING: Readonly<Record<"state" | "connector", Readonly<Record<string, string>>>> = {
  state: {
    "model-gateway/teamclaude-ca.pem": "goes as a value",
    "model-gateway/client-key": "this machine's own key as a client",
    "model-gateway/fleet-claude-ca.pem": "the host's copy, which the role change writes",
  },
  connector: {
    "fleet-mode.json": "the role change writes it",
    "gateway-routes": "routes of agents running on this machine",
    "codex-ingress-port": "this machine's own port",
    "paid-codex-ingress-port": "this machine's own port",
    "gemini-ingress-port": "this machine's own port",
    [MUSE_LIMITS_FILE]: "only the validated cooldown moves, as a value",
  },
};
