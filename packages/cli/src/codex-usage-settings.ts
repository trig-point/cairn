import { DEFAULT_MODEL_BALANCER_IDS, type CairnConfigInput } from "@cairn/contract/config";
import { CODEX_LB_VOLUME, codexLoginPaths } from "./codex-lb-logins.ts";
import type { HostInstallContext, HostInstallRequest } from "./install-types.ts";
import { admissionClock } from "./admission-probe.ts";
import type { InstallRecord } from "./host-install-record.ts";
import { installWait } from "./install-progress.ts";
import { inspectVolume, volumeLabelState } from "./model-gateway-install.ts";
import { entryAt } from "./uninstall-files.ts";

const CODEX_USAGE = "providerUsage.codex";
const READER_PATH = `connector.${CODEX_USAGE}`;
const SOURCE_PATH = `sidecar.${CODEX_USAGE}`;

type UsageContext = Pick<HostInstallContext, "docker" | "modelGatewayRuntime" | "clock" | "progress" | "phases">;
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
  if (!here) return SOURCE_PATH;
  return usage === undefined ? `${READER_PATH} and ${SOURCE_PATH}` : READER_PATH;
}

/**
 * The member's half: the host names it as the source, by the same rule. A member saves its config only after its gateway
 * install, so `record` tells a rerun whose codex-lb an install that stopped has left.
 */
export async function addMemberCodexReader({ connector }: MemberConfig, before: MemberConfig, context: UsageContext, cairnState: string, problems: string[], record: InstallRecord): Promise<void> {
  const saved = before.connector?.modelGateway;
  if (connector == null || saved?.mode === "gateway" && saved.codex !== undefined) return;
  await addCodexReader(connector, context, cairnState, problems, record);
}

async function addCodexReader(connector: Connector, context: UsageContext, cairnState: string, problems: string[], record?: InstallRecord): Promise<boolean> {
  const { modelGateway: gateway, providerUsage } = connector, files = codexLoginPaths(cairnState);
  if (gateway?.mode !== "gateway" || gateway.codex === undefined || providerUsage?.codex !== undefined
    || !await cairnHasLogins(files, connector.codexGatewayImage !== undefined, context, problems, record)) return false;
  connector.providerUsage = { ...providerUsage, codex: { port: gateway.codex.port, guestPasswordPath: files.guest, adminLoginPath: files.operator } };
  return true;
}

/** Whether codex-lb has, or this install will give it, Cairn's own logins. One a person set up has neither. */
async function cairnHasLogins(files: ReturnType<typeof codexLoginPaths>, ownersImage: boolean, context: UsageContext,
  problems: string[], record?: InstallRecord): Promise<boolean> {
  if (await entryAt(files.operator) !== undefined) return true;
  if (ownersImage) return false;
  // The install makes the Operator's file again from the saved logins.
  if (await entryAt(files.saved) !== undefined) return true;
  const name = context.modelGatewayRuntime?.plan?.codexLbVolume ?? CODEX_LB_VOLUME, gateway = record?.modelGateway;
  const recorded = gateway?.resources.find((entry) => entry.kind === "volume" && entry.name === name);
  const volume = await installWait(context, "checking codex-lb volume", context.clock ?? admissionClock, async () => {
    // Cairn made this one and never finished it, by the installer's own rule, so the install makes the logins now.
    if (gateway?.unfinished?.includes("codex") && (recorded?.created ?? await volumeLabelState(context.docker, name) === "cairn")) return { exists: false };
    return await inspectVolume(context.docker, name);
  }, (result) => !("reason" in result));
  if (!("reason" in volume)) return !volume.exists;
  problems.push(volume.reason);
  return false;
}
