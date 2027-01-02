import type { ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_VOLUME_NAMES } from "@cairn/contract/fleet";
import type { CliproxyVolumeNames } from "@cairn/host-service/cliproxy-endpoints";
import type { ModelGatewayResourceRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

export const GEMINI_VOLUME = MODEL_GATEWAY_VOLUME_NAMES.gemini;

/** The image saved for the Gemini volume: its container's, else the missing container's. */
export function recordedGeminiImage(
  gateway: Readonly<{ resources: readonly ModelGatewayResourceRecord[]; missingImages?: Readonly<Partial<Record<ModelBalancerId, string>>> }> | undefined,
  volume: string = GEMINI_VOLUME,
): string | undefined {
  if (gateway === undefined) return undefined;
  const container = gateway.resources.find((resource) => resource.kind === "container" && resource.volume === volume);
  return container?.kind === "container" ? container.image : gateway.missingImages?.gemini;
}

/** The credentials and endpoints deleted along with the Gemini volume. */
export function endpointLine(names: CliproxyVolumeNames | Error): string {
  if (names instanceof Error) return "Any Grok account, endpoints and paid OpenAI keys are deleted too.";
  const line = (list: readonly string[] | Error, unread: string, read: string) => list instanceof Error ? [unread]
    : list.length === 0 ? [] : [`${read}: ${list.join(", ")}.`];
  const lines = [
    "Any Grok account is deleted too.",
    ...line(names.endpoints, "Any endpoints and their keys are deleted too.", "Endpoints and their keys are deleted too"),
    ...line(names.paidKeys, "Any paid OpenAI keys are deleted too.", "Paid OpenAI keys are deleted too"),
  ];
  return lines.join(" ");
}

/** Mounting a missing volume would create it, so uninstall lists it first. */
export async function geminiVolumeEndpointLine(adapter: ModelGatewayDockerAdapter, image: string | undefined): Promise<string | undefined> {
  const listed = await adapter.run(["volume", "ls", "--quiet", "--filter", `name=^${GEMINI_VOLUME}$`]).catch((error: unknown) => error);
  if (listed instanceof Error) return endpointLine(listed);
  const { exitCode, stdout } = listed as Awaited<ReturnType<ModelGatewayDockerAdapter["run"]>>;
  if (exitCode === 0 && stdout.trim() !== GEMINI_VOLUME) return undefined;
  if (image === undefined) return endpointLine(new Error("CLIProxyAPI image is not recorded."));
  const { readCliproxyEndpointNames } = await import("@cairn/host-service/cliproxy-endpoints");
  return endpointLine(await readCliproxyEndpointNames(adapter, { name: MODEL_GATEWAY_CONTAINER_NAMES.gemini, volume: GEMINI_VOLUME, image }));
}
