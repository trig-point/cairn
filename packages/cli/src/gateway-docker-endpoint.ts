import { readFileSync } from "node:fs";
import { gatewayDockerEndpointSchema, resolveConfigFilePath } from "@cairn/contract/config";
import { createModelGatewayDockerAdapter } from "./model-gateway-install.ts";

/**
 * The gateway's configured Docker endpoint (connector.modelGateway.dockerHost) from the config file
 * this environment names. No config file yet means none is set; an unreadable or malformed one throws,
 * so a broken config never silently sends gateway Docker calls to a local engine.
 */
export function configuredGatewayDockerEndpoint(environment: NodeJS.ProcessEnv): string | undefined {
  let text: string;
  try { text = readFileSync(resolveConfigFilePath(environment), "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw new Error("Cannot read the Cairn config for the gateway Docker endpoint.", { cause: error });
  }
  const gateway = (JSON.parse(text) as { connector?: { modelGateway?: { mode?: unknown; dockerHost?: unknown } } }).connector?.modelGateway;
  if (gateway?.mode !== "gateway" || gateway.dockerHost === undefined) return undefined;
  const parsed = gatewayDockerEndpointSchema.safeParse(gateway.dockerHost);
  if (!parsed.success) throw new Error("connector.modelGateway.dockerHost must be an ssh://user@host URL.");
  return parsed.data;
}

/** The gateway Docker adapter for a CLI command, aimed at the configured endpoint when one is set. */
export function createConfiguredGatewayDockerAdapter(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) {
  return createModelGatewayDockerAdapter(platform, undefined, undefined, undefined, undefined, () => configuredGatewayDockerEndpoint(environment));
}
