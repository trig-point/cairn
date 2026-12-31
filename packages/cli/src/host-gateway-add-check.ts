import { configSchema, DEFAULT_MODEL_BALANCER_IDS } from "@cairn/contract/config";
import type { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { admissionClock } from "./admission-probe.ts";
import { configuredCodexGatewayImage } from "./gateway-docker-endpoint.ts";
import { gatewayPortProblem } from "./gateway-client-preflight.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { installWait } from "./install-progress.ts";
import type { HostInstallContext, HostInstallRequest } from "./install-types.ts";
import { checkModelGatewayResources } from "./model-gateway-install.ts";
import { readOptionalText } from "./optional-text.ts";

type HostPaths = ReturnType<typeof resolveHostInstallPaths>;
/** A host that gains a gateway or a gateway kind checks Docker and ports first, so a conflict leaves it working. */
export async function checkAddedGatewayResources(request: HostInstallRequest, context: HostInstallContext, paths: HostPaths): Promise<string | undefined> {
  if (typeof context.keptGatewayDigest === "string" || request.modelGatewayMachine !== request.nodeId) return undefined;
  const problems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, problems);
  if (problems.length > 0) return undefined;
  const installed = record.modelGateway === undefined ? undefined : record.modelGateway.balancers ?? DEFAULT_MODEL_BALANCER_IDS;
  const addsKind = installed !== undefined && (request.modelGatewayKinds ?? []).some(kind => !installed.includes(kind));
  if (record.fleetModelGateway !== "own-logins" && !addsKind) return undefined;
  const sidecarPort = request.sidecarPort ?? await savedSidecarPort(paths.configPath);
  const codexGatewayImage = configuredCodexGatewayImage(context.environment);
  const portProblem = context.modelGatewayRuntime?.portProblem ?? gatewayPortProblem;
  return installWait(context, "checking gateway Docker resources", context.clock ?? admissionClock, () => checkModelGatewayResources({ adapter: context.docker, codexGatewayImage, askForSignIn: false, stateDirectory: paths.cairnState, record,
    ...(request.modelGatewayKinds === undefined ? {} : { balancers: request.modelGatewayKinds }),
    ...(sidecarPort === undefined ? {} : { sidecarPort }),
    portProblem,
    ...(context.modelGatewayRuntime?.plan === undefined ? {} : { planOverride: context.modelGatewayRuntime.plan }) }), result => result === undefined);
}

async function savedSidecarPort(configPath: string): Promise<number | undefined> {
  const text = await readOptionalText(configPath);
  return text === undefined ? undefined : configSchema.parse(JSON.parse(text)).sidecar.port;
}
