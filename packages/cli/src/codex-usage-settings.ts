import { DEFAULT_MODEL_BALANCER_IDS, type CairnConfigInput } from "@cairn/contract/config";
import { CODEX_LB_VOLUME, codexLoginPaths } from "./codex-lb-logins.ts";
import type { HostInstallContext, HostInstallRequest } from "./install-types.ts";
import { inspectVolume } from "./model-gateway-install.ts";
import { entryAt } from "./uninstall-files.ts";

const CODEX_USAGE = "providerUsage.codex";
export const HOST_CODEX_USAGE_PATH = `sidecar.${CODEX_USAGE}`;
export const CODEX_USAGE_PATHS = `connector.${CODEX_USAGE} and ${HOST_CODEX_USAGE_PATH}`;

type UsageContext = Pick<HostInstallContext, "docker" | "modelGatewayRuntime">;
type Connector = NonNullable<CairnConfigInput["connector"]>;
type MemberConfig = Pick<CairnConfigInput, "connector">;

function isCodexGateway(config: CairnConfigInput | undefined, nodeId: string): boolean {
  const relay = config?.modelRelay;
  return relay?.gatewayNodeId === nodeId && (relay.balancers ?? DEFAULT_MODEL_BALANCER_IDS).includes("codex");
}

/**
 * Lets Settings show and add codex-lb's accounts, and returns the names of the settings it added. Only the run that makes
 * a machine the Codex gateway adds them, so on any later run a missing one was removed by a person, or predates this, and stays missing.
 */
export async function addCodexUsageSettings(config: CairnConfigInput, existing: CairnConfigInput | undefined, request: HostInstallRequest,
  context: UsageContext, cairnState: string, problems: string[]): Promise<string | undefined> {
  const { connector, sidecar, modelRelay } = config, usage = sidecar.providerUsage?.codex;
  if (modelRelay === undefined || !isCodexGateway(config, modelRelay.gatewayNodeId) || isCodexGateway(existing, modelRelay.gatewayNodeId)) return undefined;
  const here = modelRelay.gatewayNodeId === request.nodeId;
  // "managed" follows the gateway, so it is right as it is when the gateway moves to this host.
  if (usage !== undefined && !(here && usage.mode === "managed")) return undefined;
  // Only a run that installs the gateway here has Docker to ask.
  if (here && (request.modelGateway !== true || connector == null || !await addCodexReader(connector, context, cairnState, problems))) return undefined;
  sidecar.providerUsage = { ...sidecar.providerUsage, codex: { mode: "managed" } };
  return here ? CODEX_USAGE_PATHS : HOST_CODEX_USAGE_PATH;
}

/** The member's half: the host names it as the source, by the same rule. */
export async function addMemberCodexReader({ connector }: MemberConfig, before: MemberConfig, context: UsageContext, cairnState: string, problems: string[]): Promise<void> {
  const saved = before.connector?.modelGateway;
  if (connector == null || saved?.mode === "gateway" && saved.codex !== undefined) return;
  await addCodexReader(connector, context, cairnState, problems);
}

async function addCodexReader(connector: Connector, context: UsageContext, cairnState: string, problems: string[]): Promise<boolean> {
  const { modelGateway: gateway, providerUsage } = connector, files = codexLoginPaths(cairnState);
  if (gateway?.mode !== "gateway" || gateway.codex === undefined || providerUsage?.codex !== undefined
    || !await cairnHasLogins(files, connector.codexGatewayImage !== undefined, context, problems)) return false;
  connector.providerUsage = { ...providerUsage, codex: { port: gateway.codex.port, guestPasswordPath: files.guest, adminLoginPath: files.operator } };
  return true;
}

/** Whether codex-lb has, or this install will give it, Cairn's own logins. One a person set up has neither. */
async function cairnHasLogins(files: ReturnType<typeof codexLoginPaths>, ownersImage: boolean, { docker, modelGatewayRuntime }: UsageContext,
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
