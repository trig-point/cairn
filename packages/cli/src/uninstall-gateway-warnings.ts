import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_VOLUME_NAMES } from "@cairn/contract/fleet";
import type { CliproxyVolumeNames } from "@cairn/host-service/cliproxy-endpoints";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

export const GEMINI_VOLUME = MODEL_GATEWAY_VOLUME_NAMES.gemini;

/** What a removal says about the endpoints and paid keys that go with the Gemini volume; neither, no line. */
export function endpointLine(names: CliproxyVolumeNames | Error): string | undefined {
  if (names instanceof Error) return "Any endpoints and paid OpenAI keys are deleted too.";
  const line = (list: readonly string[] | Error, unread: string, read: string) => list instanceof Error ? [unread]
    : list.length === 0 ? [] : [`${read}: ${list.join(", ")}.`];
  const lines = [
    ...line(names.endpoints, "Any endpoints and their keys are deleted too.", "Endpoints and their keys are deleted too"),
    ...line(names.paidKeys, "Any paid OpenAI keys are deleted too.", "Paid OpenAI keys are deleted too"),
  ];
  return lines.length === 0 ? undefined : lines.join(" ");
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
