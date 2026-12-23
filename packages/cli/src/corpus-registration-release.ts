import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { SESSION_ENVIRONMENT } from "./corpus-launch.ts";
import { readRegistrationRecord, type RegistrationRecord } from "./mcp-registration-record.ts";

/** The corpus server a saved Claude registration launches, when it is not the one the config names. */
export function staleRegisteredServer(record: RegistrationRecord, serverPath: string | undefined): string | undefined {
  return [record.owned, record.pending?.proposed].map((definition) => definition?.registration.args.at(-1))
    .find((registered) => registered !== undefined && registered !== serverPath);
}

/** Why install must rerun `cairn mcp install`: the saved registration names another corpus server, does not pass on the session's variables, or cannot be read. */
export async function claudeRegistrationDrift(environment: NodeJS.ProcessEnv, nodeId: string, configPath: string,
  read: (path: string) => Promise<RegistrationRecord | undefined> = readRegistrationRecord): Promise<string | undefined> {
  let record: RegistrationRecord | undefined;
  try { record = await read(join(resolveHostInstallPaths(environment, nodeId).cairnState, "mcp-registration.json")); }
  catch { return "Claude corpus registration is unreadable"; }
  if (record === undefined) return undefined;
  const config = JSON.parse(await readFile(configPath, "utf8")) as { connector?: { corpusMcpHost?: { serverPath?: string } } };
  const registered = staleRegisteredServer(record, config.connector?.corpusMcpHost?.serverPath);
  if (registered !== undefined) return `Claude corpus registration names ${registered}`;
  const missing = Object.entries(SESSION_ENVIRONMENT).map(([name, value]) => `${name}=${value}`)
    .find((word) => [record.owned, record.pending?.proposed].some((definition) => definition !== undefined && !definition.registration.args.includes(word)));
  return missing === undefined ? undefined : `Claude corpus registration does not pass on ${missing.slice(0, missing.indexOf("="))}`;
}
