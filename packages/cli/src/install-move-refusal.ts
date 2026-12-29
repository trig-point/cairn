import { hostSaysGatewaysMove } from "@cairn/connector";
import { ConfigResolutionError, parseExistingConfig, resolveConfigFilePath, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { readInstallMoveRefusal } from "@cairn/contract/program-run";
import { assertRunLockHeld, type RunLock } from "@cairn/host-service";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { readOptionalText } from "./host-install-config.ts";

/**
 * Why nothing may be written on this machine now, in one line, or undefined. Every writer asks under its own lock: a move
 * writes its entry first and looks at the locks after that, so one of the two sees the other.
 */
export async function installMoveRefusal(environment: ConfigEnvironment, lock: RunLock, lockPath: string): Promise<string | undefined> {
  assertRunLockHeld(lock, lockPath);
  return checkMoveRefusal(environment);
}

/** The same answer for a check, which takes no lock and writes nothing. A machine outside the move goes by the host's word. */
export async function checkMoveRefusal(environment: ConfigEnvironment): Promise<string | undefined> {
  const own = await readInstallMoveRefusal(environment);
  if (own !== undefined) return own;
  const connector = await installedConnector(environment);
  if (connector === undefined) return undefined;
  const answer = hostSaysGatewaysMove(connector);
  const moving = await installWait({ progress: bindInstallProgress(), elapsed: true, heartbeat: true },
    "checking whether the gateways are moving", admissionClock, () => answer);
  if (moving === "move-unknown") return "The host can't tell whether a move is running. On the host, see: cairn role-move status";
  return moving
    ? "The host says the gateways are moving. On the host, see: cairn role-move status" : undefined;
}

async function installedConnector(environment: ConfigEnvironment): Promise<CairnConfig["connector"]> {
  const path = resolveConfigFilePath(environment);
  try {
    const text = await readOptionalText(path);
    return text === undefined ? undefined : parseExistingConfig(text, path).connector;
  } catch (error) {
    // The install itself names what is wrong with a config that doesn't parse.
    if (!(error instanceof ConfigResolutionError)) throw error;
    return undefined;
  }
}
