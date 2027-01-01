import { readFileSync } from "node:fs";
import { configSchema, gatewayDockerEndpointSchema, resolveConfigFilePath, type ConfigEnvironment } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readInstallRecord } from "./host-install-record.ts";
import { createModelGatewayDockerAdapter, type DockerProgramRunner } from "./model-gateway-install.ts";

/**
 * The gateway's configured Docker endpoint (connector.modelGateway.dockerHost) from the config file
 * this environment names. No config file yet means none is set; an unreadable or malformed one throws,
 * so a broken config never silently sends gateway Docker calls to a local engine.
 */
export function configuredGatewayDockerEndpoint(environment: NodeJS.ProcessEnv): string | undefined {
  const text = readConfigText(environment, "the gateway Docker endpoint");
  if (text === undefined) return undefined;
  const gateway = (JSON.parse(text) as { connector?: { modelGateway?: { mode?: unknown; dockerHost?: unknown } } }).connector?.modelGateway;
  if (gateway?.mode !== "gateway" || gateway.dockerHost === undefined) return undefined;
  const parsed = gatewayDockerEndpointSchema.safeParse(gateway.dockerHost);
  if (!parsed.success) throw new Error("connector.modelGateway.dockerHost must be an ssh://user@host URL.");
  return parsed.data;
}

/** Where this machine's gateway key lives (connector.modelGateway.clientKeyPath), when the config names a place. */
export function configuredGatewayClientKeyPath(environment: ConfigEnvironment): string | undefined {
  const text = readConfigText(environment, "the gateway key path");
  if (text === undefined) return undefined;
  const path = (JSON.parse(text) as { connector?: { modelGateway?: { clientKeyPath?: unknown } } }).connector?.modelGateway?.clientKeyPath;
  return typeof path === "string" ? path : undefined;
}

/** The gateways this machine runs itself, as its connector reads them; undefined on any other machine. */
export function configuredLocalGateway(environment: ConfigEnvironment) {
  const text = readConfigText(environment, "the gateway ports");
  const gateway = text === undefined ? undefined : configSchema.parse(JSON.parse(text)).connector?.modelGateway;
  return gateway?.mode === "gateway" ? gateway : undefined;
}

export class GatewayImageUnreadable extends Error {}

/** The codex-lb image this gateway's owner named (connector.codexGatewayImage). A config that does not parse throws, so it never counts as none named. */
export function configuredCodexGatewayImage(environment: ConfigEnvironment): string | undefined {
  try {
    const text = readConfigText(environment, "the codex-lb image");
    return text === undefined ? undefined : configSchema.parse(JSON.parse(text)).connector?.codexGatewayImage;
  } catch (error) {
    throw new GatewayImageUnreadable("Cannot read connector.codexGatewayImage from the Cairn config. Fix the config, then retry.", { cause: error });
  }
}

function readConfigText(environment: ConfigEnvironment, purpose: string): string | undefined {
  try { return readFileSync(resolveConfigFilePath(environment), "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw new Error(`Cannot read the Cairn config for ${purpose}.`, { cause: error });
  }
}

export async function readGatewayDockerRecord(environment: ConfigEnvironment) {
  const problems: string[] = [];
  try {
    const record = await readInstallRecord(resolveHostInstallPaths(environment, "").recordPath, problems);
    return { gateway: problems.length === 0 ? record.modelGateway : undefined };
  } catch (error) { return { error }; }
}

/** The gateway Docker adapter for a CLI command, aimed at the configured endpoint when one is set. */
export function createConfiguredGatewayDockerAdapter(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv, runner?: DockerProgramRunner) {
  return createModelGatewayDockerAdapter(platform, runner, undefined, undefined, undefined, () => configuredGatewayDockerEndpoint(environment),
    () => readGatewayDockerRecord(environment));
}
