import { hostSaysGatewaysMove } from "@cairn/connector";
import { ConfigResolutionError, parseExistingConfig, resolveConfigFilePath, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { readInstallMoveRefusal } from "@cairn/contract/program-run";
import { readOptionalText } from "./host-install-config.ts";

/** Why an install or update must not begin here, in one line, or undefined. A machine outside the move goes by the host's word. */
export async function installMoveRefusal(environment: ConfigEnvironment): Promise<string | undefined> {
  const own = await readInstallMoveRefusal(environment);
  if (own !== undefined) return own;
  const connector = await installedConnector(environment);
  return connector !== undefined && await hostSaysGatewaysMove(connector)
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
