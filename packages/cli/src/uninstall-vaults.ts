import { join } from "node:path";
import { VAULT_DIRECTORIES } from "@cairn/contract";
import type { KeptVaultEntry } from "@cairn/sidecar/credential-vault";
import { entryAt } from "./uninstall-files.ts";
import type { StatePlan } from "./uninstall-state.ts";

/** A Mac keeps the keys in the Keychain, outside the folders; a folder shows there is an entry to erase. */
async function holdsEntries(state: StatePlan, cairnState: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== "darwin") return false;
  for (const folder of VAULT_DIRECTORIES.map(directory => join(cairnState, directory))) {
    if (state.remove.includes(folder) && await entryAt(folder) !== undefined) return true;
  }
  return false;
}

export async function previewVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform): Promise<string[]> {
  return await holdsEntries(state, cairnState, platform) ? ["Would erase the saved GitHub and Linear keys from the Keychain."] : [];
}

/** Runs before the folders go, so a failed erase leaves what a rerun needs to find it. */
export async function eraseVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform,
  erase: ((stateDirectory: string) => Promise<readonly KeptVaultEntry[]>) | undefined, print: (line: string) => void): Promise<void> {
  if (!await holdsEntries(state, cairnState, platform)) return;
  if (erase === undefined) throw new Error("cannot reach the Keychain to erase the saved keys");
  const kept = await erase(cairnState);
  for (const { label, command } of kept) print(`Kept a saved ${label} key in the Keychain. Remove it with: ${command}`);
  if (kept.length > 0) throw new Error("saved keys are still in the Keychain; unlock the login Keychain and run uninstall again");
  print("Erased the saved GitHub and Linear keys from the Keychain.");
}
