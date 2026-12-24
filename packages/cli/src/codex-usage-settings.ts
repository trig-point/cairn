import { DEFAULT_MODEL_BALANCER_IDS, type CairnConfigInput } from "@cairn/contract/config";
import { CODEX_LB_VOLUME, codexLoginPaths } from "./codex-lb-logins.ts";
import type { HostPaths } from "./host-install-config.ts";
import type { HostInstallContext, HostInstallRequest } from "./install-types.ts";
import { inspectVolume } from "./model-gateway-install.ts";
import { entryAt } from "./uninstall-files.ts";

export const CODEX_USAGE_PATHS = "connector.providerUsage.codex and sidecar.providerUsage.codex";

function isCodexGateway(config: CairnConfigInput | undefined, nodeId: string): boolean {
  const relay = config?.modelRelay;
  return relay?.gatewayNodeId === nodeId && (relay.balancers ?? DEFAULT_MODEL_BALANCER_IDS).includes("codex");
}

/**
 * Lets Settings show and add codex-lb's accounts. Only the run that makes this host the Codex gateway adds the two
 * settings, so on any later run a missing one was removed by a person, or predates this, and stays missing.
 */
export async function addCodexUsageSettings(config: CairnConfigInput, existing: CairnConfigInput | undefined, request: HostInstallRequest,
  context: Pick<HostInstallContext, "docker" | "modelGatewayRuntime">, paths: HostPaths, problems: string[]): Promise<boolean> {
  const { connector, sidecar } = config;
  const gateway = connector?.modelGateway;
  // Only a run that installs the gateway here has Docker to ask.
  if (request.modelGateway !== true || connector == null || gateway?.codex === undefined
    || !isCodexGateway(config, request.nodeId) || isCodexGateway(existing, request.nodeId)
    || connector.providerUsage?.codex !== undefined || sidecar.providerUsage?.codex !== undefined) return false;
  const files = codexLoginPaths(paths.cairnState);
  if (!await cairnHasLogins(files, connector.codexGatewayImage !== undefined, context, problems)) return false;
  connector.providerUsage = { ...connector.providerUsage, codex: { port: gateway.codex.port, guestPasswordPath: files.guest, adminLoginPath: files.operator } };
  sidecar.providerUsage = { ...sidecar.providerUsage, codex: { mode: "managed" } };
  return true;
}

/** Whether codex-lb has, or this install will give it, Cairn's own logins. One a person set up has neither. */
async function cairnHasLogins(files: ReturnType<typeof codexLoginPaths>, ownersImage: boolean, { docker, modelGatewayRuntime }: Pick<HostInstallContext, "docker" | "modelGatewayRuntime">,
  problems: string[]): Promise<boolean> {
  if (await entryAt(files.operator) !== undefined) return true;
  if (ownersImage) return false;
  // The install makes the Operator's file again from the saved logins.
  if (await entryAt(files.saved) !== undefined) return true;
  const volume = await inspectVolume(docker, modelGatewayRuntime?.plan?.codexLbVolume ?? CODEX_LB_VOLUME);
  if (!("reason" in volume)) return !volume.exists;
  problems.push(volume.reason);
  return false;
}
