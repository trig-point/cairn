import { join } from "node:path";
import { GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY } from "@cairn/contract";
import { entryAt } from "./uninstall-files.ts";
import type { StatePlan } from "./uninstall-state.ts";

const VAULT_DIRECTORIES = [GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY];

/** A Mac keeps the keys in the Keychain, outside the folders; a folder shows there is an entry to erase. */
async function holdsEntries(state: StatePlan, cairnState: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== "darwin") return false;
  for (const folder of VAULT_DIRECTORIES.map(directory => join(cairnState, directory))) {
    if (state.remove.includes(folder) && await entryAt(folder) !== undefined) return true;
  }
  return false;
}

export async function previewVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform): Promise<string[]> {
  return await holdsEntries(state, cairnState, platform) ? ["Would erase the GitHub app keys from the Keychain."] : [];
}

/** Runs before the folder goes, so a failed erase leaves what a rerun needs to find it. */
export async function eraseVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform,
  erase: ((stateDirectory: string) => Promise<void>) | undefined, print: (line: string) => void): Promise<void> {
  if (!await holdsEntries(state, cairnState, platform)) return;
  if (erase === undefined) throw new Error("cannot reach the Keychain to erase the GitHub app keys");
  await erase(cairnState);
  print("Erased the GitHub app keys from the Keychain.");
}
