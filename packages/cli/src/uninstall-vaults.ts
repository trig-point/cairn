import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY, VAULT_DIRECTORIES } from "@cairn/contract";
import type { VaultErasure } from "@cairn/sidecar/credential-vault";
import { entryAt } from "./uninstall-files.ts";
import type { StatePlan } from "./uninstall-state.ts";

const APP_VAULTS: readonly string[] = [GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY];

/** Every key is saved beside a lock file, so an empty folder never had one. */
export async function holdsKeys(folder: string): Promise<boolean> {
  const entry = await entryAt(folder);
  return entry !== undefined && (!entry.isDirectory() || (await readdir(folder)).length > 0);
}

const goingFolders = (state: StatePlan, cairnState: string, directories: readonly string[] = VAULT_DIRECTORIES) =>
  directories.map((directory) => join(cairnState, directory)).filter((folder) => state.remove.includes(folder));

/** The kinds of keys that go with their folders. The Keychain is not asked. */
export async function lostKeys(state: StatePlan, cairnState: string): Promise<string[]> {
  const goes = async (directories: readonly string[]) => (await Promise.all(goingFolders(state, cairnState, directories).map(holdsKeys))).includes(true);
  return [...await goes(VAULT_DIRECTORIES.filter((directory) => !APP_VAULTS.includes(directory))) ? ["Saved GitHub and Linear keys"] : [],
    ...await goes(APP_VAULTS) ? ["GitHub app keys"] : []];
}

/** A Mac keeps the keys in the Keychain, outside the folders; a folder, even an empty one, shows there may be an entry to erase. */
async function mayHoldEntries(state: StatePlan, cairnState: string): Promise<boolean> {
  return (await Promise.all(goingFolders(state, cairnState).map(entryAt))).some((entry) => entry !== undefined);
}

/** Runs before the folders go, so a failed erase leaves what a rerun needs to find it. */
export async function eraseVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform,
  erase: ((stateDirectory: string) => Promise<VaultErasure>) | undefined, print: (line: string) => void): Promise<void> {
  if (platform !== "darwin" || !await mayHoldEntries(state, cairnState)) return;
  if (erase === undefined) throw new Error("cannot reach the Keychain to erase the saved keys");
  const { erased, kept } = await erase(cairnState);
  for (const { label, command, found } of kept) print(found ? `Kept a saved ${label} key in the Keychain. Remove it with: ${command}`
    : `Could not check for a saved ${label} key in the Keychain. If there is one, remove it with: ${command}`);
  if (kept.length > 0) throw new Error(`${kept.some(({ found }) => found) ? "saved keys are still in the Keychain" : "the Keychain could not be checked"}; unlock the login Keychain and run uninstall again`);
  if (erased > 0) print("Erased Cairn's saved keys from the Keychain.");
}
