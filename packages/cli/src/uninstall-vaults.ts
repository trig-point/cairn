import { join } from "node:path";
import { GITHUB_APPS_VAULT_DIRECTORY } from "@cairn/contract";
import { UNINSTALL_ERASED_VAULTS, type CredentialVaultOperations } from "@cairn/sidecar/credential-vault";
import { entryAt } from "./uninstall-files.ts";
import type { StatePlan } from "./uninstall-state.ts";

const vaultFolder = (cairnState: string) => join(cairnState, GITHUB_APPS_VAULT_DIRECTORY);

/** A Mac keeps the keys in the Keychain, outside the folder; the folder shows there is an entry to erase. */
async function holdsEntries(state: StatePlan, cairnState: string, platform: NodeJS.Platform): Promise<boolean> {
  const folder = vaultFolder(cairnState);
  return platform === "darwin" && state.remove.includes(folder) && await entryAt(folder) !== undefined;
}

export async function previewVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform): Promise<string[]> {
  return await holdsEntries(state, cairnState, platform) ? ["Would erase the GitHub app keys from the Keychain."] : [];
}

/** Runs before the folder goes, so a failed erase leaves what a rerun needs to find it. */
export async function eraseVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform,
  operations: CredentialVaultOperations | undefined, print: (line: string) => void): Promise<void> {
  if (!await holdsEntries(state, cairnState, platform)) return;
  if (operations === undefined) throw new Error("cannot reach the Keychain to erase the GitHub app keys");
  for (const open of UNINSTALL_ERASED_VAULTS) await open(cairnState, operations)!.write("[]");
  print("Erased the GitHub app keys from the Keychain.");
}
