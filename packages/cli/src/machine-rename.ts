import { machineNameConfigPath, parseExistingConfig, readMachineName, resolveConfigFilePath } from "@cairn/contract/config";
import { ConfigFileExistsError, writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { machineNameSchema } from "@cairn/contract/fleet";
import { readProtectedText } from "./admission-files.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installProgressClock, installWait, type ProgressContext } from "./install-progress.ts";
import { hostPlaneCredentialPath, hostPlaneEndpoint } from "./setup-plane-client.ts";
import { openPlaneConnection } from "@cairn/host-service/plane-client";

export const MACHINE_RENAME_USAGE = "  cairn machine rename <name>\n  cairn machine rename --node <node id> <name>";
const HOST_RENAME_TIMEOUT_MS = 10_000;
type RenameContext = ProgressContext & Readonly<{ environment: NodeJS.ProcessEnv; signal?: AbortSignal; print: (line: string) => void; warn: (line: string) => void }>;

export async function saveSetupMachineName(name: string, environment: NodeJS.ProcessEnv, print: (line: string) => void): Promise<void> {
  const kept = "Use cairn machine rename to change the saved name.";
  try {
    const saved = readMachineName(environment);
    if (saved === undefined) await writeConfigFileAtomically(machineNameConfigPath(environment), JSON.stringify(name), { replaceExisting: false });
    else if (saved !== name) print(kept);
  } catch (error) {
    print(error instanceof ConfigFileExistsError ? kept : "Cannot save machine name.");
  }
}

async function renameFleetMachine(nodeId: string, name: string, context: RenameContext): Promise<number> {
  return installWait(context, "Saving machine name", installProgressClock, async endLine => {
    const configPath = resolveConfigFilePath(context.environment);
    // Route the host credential using the same bytes that passed the protected read.
    const configText = await readProtectedText(configPath);
    if (configText === undefined) throw new Error("Host configuration is unreadable.");
    const config = parseExistingConfig(configText, configPath, { environment: context.environment, onWarning: context.warn });
    const credentialPath = hostPlaneCredentialPath(config);
    const credentialText = await readProtectedText(credentialPath);
    if (credentialText === undefined) throw new Error("Host fleet credential is unreadable.");
    const endpoint = hostPlaneEndpoint(config, configPath, credentialPath, credentialText);
    const timeout = AbortSignal.timeout(HOST_RENAME_TIMEOUT_MS);
    const signal = context.signal === undefined ? timeout : AbortSignal.any([context.signal, timeout]);
    const plane = await openPlaneConnection(endpoint, signal);
    try {
      signal.throwIfAborted();
      const requestId = "machine-rename";
      plane.send({ type: "fleet.machine.name.set", requestId, nodeId, name });
      // Once sent, a lost acknowledgement leaves the save uncertain.
      const reply = await plane.waitFor(message => {
        if ((message.type === "fleet.machine.name.saved" || message.type === "error") && message.requestId === requestId) return message;
        return undefined;
      }, signal).catch(() => undefined);
      endLine();
      if (reply === undefined || (reply.type === "error" && reply.code === "delivery-unconfirmed")) {
        context.warn("Rename may have been saved. Check Fleet Settings.");
        return 1;
      }
      if (reply.type === "error") {
        context.warn(reply.message ?? "Cannot save machine name.");
        return 1;
      }
      context.print(name);
      return 0;
    } finally { plane.close(); }
  }, code => code === 0);
}

export async function runMachineRenameCommand(args: readonly string[], context: RenameContext): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const [command, option, target, fleetName] = args;
    const fleetRename = option === "--node";
    const rawName = fleetRename ? fleetName : option;
    if (command !== "rename" || args.length !== (fleetRename ? 4 : 2) || rawName === undefined
      || rawName.startsWith("-") || (fleetRename && (!target?.trim() || target.startsWith("-")))) {
      context.warn(MACHINE_RENAME_USAGE);
      return exitCode = 64;
    }
    const name = machineNameSchema.safeParse(fleetRename ? rawName.trim() : rawName);
    if (!name.success) { context.warn("Invalid machine name."); return exitCode = 64; }
    context.signal?.throwIfAborted();
    if (fleetRename && target !== undefined) return exitCode = await renameFleetMachine(target, name.data, context);
    await writeConfigFileAtomically(machineNameConfigPath(context.environment), JSON.stringify(name.data), { replaceExisting: true });
    context.print("Machine name saved.");
    return exitCode = 0;
  } catch {
    context.warn("Cannot save machine name.");
    return exitCode;
  } finally {
    await emitCommandRun("machine-rename.ts", started, exitCode, context.environment);
  }
}
