import { dirname } from "node:path";
import { gatewayCleanupPaths, parseGatewayCleanupStatus, parseGatewayInstance, type GatewayCleanupPass, type GatewayCleanupStatus } from "@cairn/contract/fleet";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { qualifyDirectory, readProtectedDocument } from "../connector-uplink/registry-reload-report.ts";

export async function composeGatewayCleanupStatus(statePath: string, gatewayNodeId: string | undefined, incarnation: string, readable: boolean, onDiagnostic: (message: string) => void): Promise<{ onPass?: (pass: GatewayCleanupPass) => Promise<void> }> {
  if (gatewayNodeId === undefined || !readable) return {};
  return { onPass: await createGatewayCleanupPublisher(statePath, gatewayNodeId, incarnation, onDiagnostic) };
}

export async function createGatewayCleanupPublisher(statePath: string, gatewayNodeId: string, incarnation: string, onDiagnostic: (message: string) => void): Promise<(pass: GatewayCleanupPass) => Promise<void>> {
  const paths = gatewayCleanupPaths(statePath);
  const identity = parseGatewayInstance(JSON.stringify({ pid: process.pid, incarnation }));
  const publish = async (path: string, value: unknown): Promise<void> => {
    await qualifyDirectory(dirname(path), {});
    const text = `${JSON.stringify(value)}\n`;
    await writeConfigFileAtomically(path, text, { replaceExisting: true });
    const reading = await readProtectedDocument(path, {});
    if (reading.kind !== "present" || reading.text !== text) throw new Error("Gateway cleanup status publication unconfirmed");
  };
  let identityPublished = false;
  try { await publish(paths.instance, identity); identityPublished = true; }
  catch (error) { onDiagnostic(`Gateway cleanup identity unavailable: ${String(error)}; restore ${dirname(paths.instance)} access`); }
  return async (pass) => {
    try {
      const status: GatewayCleanupStatus = parseGatewayCleanupStatus(JSON.stringify({ version: 1, ...identity, gatewayNodeId, ...pass }));
      if (!identityPublished) { await publish(paths.instance, identity); identityPublished = true; }
      await publish(paths.status, status);
    } catch (error) { onDiagnostic(`Gateway cleanup status unavailable: ${String(error)}; restore ${dirname(paths.status)} access`); }
  };
}
