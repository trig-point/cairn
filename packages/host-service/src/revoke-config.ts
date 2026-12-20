import type { CairnConfigInput } from "@cairn/contract/config";
import { ConfigPublicationError, serializeConfig, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { assertRunLockHeld, type RunLock } from "./run-lock.ts";

type RevokeConfigInputs = Readonly<{
  nodeId: string;
  configPath: string;
  text: string;
  lock: RunLock;
  lockPath: string;
  readText: (path: string) => Promise<string | undefined>;
  beforeWrite: () => void;
  writeOperations?: ConfigWriteOperations | undefined;
}>;

/** The caller keeps its install lock through publication and its own verification. */
export async function removeMachineConfigRow(inputs: RevokeConfigInputs): Promise<void> {
  assertRunLockHeld(inputs.lock, inputs.lockPath);
  const raw = JSON.parse(inputs.text) as CairnConfigInput;
  raw.sidecar.fleet!.machines = raw.sidecar.fleet!.machines.filter((row) => row.nodeId !== inputs.nodeId);
  const candidate = serializeConfig(raw, inputs.configPath);
  if (await inputs.readText(inputs.configPath) !== inputs.text) throw new Error("Host config changed; rerun revocation");
  assertRunLockHeld(inputs.lock, inputs.lockPath);
  inputs.beforeWrite();
  try { await writeConfigFileAtomically(inputs.configPath, candidate, { replaceExisting: true }, inputs.writeOperations); }
  catch (error) {
    const message = `Config write failed: ${error instanceof Error ? error.message : String(error)}; restore config write access`;
    throw error instanceof ConfigPublicationError ? new ConfigPublicationError(error.outcome, message, { cause: error }) : new Error(message);
  }
}
