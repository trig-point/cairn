import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

export const GEMINI_VOLUME = "cliproxyapi-data";

/** What a removal says about the endpoints that go with the Gemini volume; no endpoint, no line. */
export function endpointLine(names: readonly string[] | Error): string | undefined {
  if (names instanceof Error) return "Any endpoints and their keys are deleted too.";
  return names.length === 0 ? undefined : `Endpoints and their keys are deleted too: ${names.join(", ")}.`;
}

/** Mounting a missing volume would create it, so uninstall lists it first. */
export async function geminiVolumeEndpointLine(adapter: ModelGatewayDockerAdapter, image: string = MODEL_GATEWAY_IMAGES.gemini.repoDigest): Promise<string | undefined> {
  const listed = await adapter.run(["volume", "ls", "--quiet", "--filter", `name=^${GEMINI_VOLUME}$`]).catch((error: unknown) => error);
  if (listed instanceof Error) return endpointLine(listed);
  const { exitCode, stdout } = listed as Awaited<ReturnType<ModelGatewayDockerAdapter["run"]>>;
  if (exitCode === 0 && stdout.trim() !== GEMINI_VOLUME) return undefined;
  const { readCliproxyEndpointNames } = await import("@cairn/host-service/cliproxy-endpoints");
  return endpointLine(await readCliproxyEndpointNames(adapter, { name: MODEL_GATEWAY_CONTAINER_NAMES.gemini, volume: GEMINI_VOLUME, image }));
}
