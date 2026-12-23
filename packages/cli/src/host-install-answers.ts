import { readFile } from "node:fs/promises";
import { configSchema } from "@cairn/contract/config";
import { readSavedSetupAnswers, writeSetupAnswers } from "./setup-answers.ts";
import type { HostInstallContext } from "./install-shared-types.ts";

/** Setup's saved answers name the kinds a finished install put on their gateway, so a later upgrade neither drops nor restores one. */
export async function recordInstalledGatewayKinds(context: Pick<HostInstallContext, "environment" | "platform" | "writeOperations" | "print">,
  configPath: string, nodeId: string): Promise<void> {
  try {
    const relay = configSchema.parse(JSON.parse(await readFile(configPath, "utf8"))).modelRelay;
    const saved = await readSavedSetupAnswers(context.environment, context.platform);
    if (relay?.balancers === undefined || saved?.role !== "host" || saved.nodeId !== nodeId
      || saved.destination.modelGatewayMachine !== relay.gatewayNodeId) return;
    const installed = relay.balancers;
    if (installed.length === saved.gatewayKinds.length && installed.every((kind) => saved.gatewayKinds.includes(kind))) return;
    await writeSetupAnswers({ ...saved, gatewayKinds: [...installed] }, context, true);
  } catch (error) {
    context.print?.(`Setup's saved answers were not updated: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}
