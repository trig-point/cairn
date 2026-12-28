import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY } from "@cairn/contract";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import { githubAccessVault, linearConnectionsVault, linearWebhooksVault, type CredentialVaultOperations } from "@cairn/sidecar/credential-vault";
import { entryAt } from "./uninstall-files.ts";
import type { StatePlan } from "./uninstall-state.ts";

const VAULT_DIRECTORIES = [GITHUB_APPS_VAULT_DIRECTORY, GITHUB_WORKFLOW_PUSH_VAULT_DIRECTORY];

/** Every key is saved beside a lock file, so an empty folder never had one. */
async function holdsKeys(folder: string): Promise<boolean> {
  const entry = await entryAt(folder);
  return entry !== undefined && (!entry.isDirectory() || (await readdir(folder)).length > 0);
}

const goingFolders = (state: StatePlan, cairnState: string) => VAULT_DIRECTORIES.map((directory) => join(cairnState, directory)).filter((folder) => state.remove.includes(folder));

export async function appKeysGo(state: StatePlan, cairnState: string): Promise<boolean> {
  return (await Promise.all(goingFolders(state, cairnState).map(holdsKeys))).includes(true);
}

/** A Mac keeps the keys in the Keychain, outside the folders; a folder, even an empty one, shows there may be an entry to erase. */
async function mayHoldEntries(state: StatePlan, cairnState: string): Promise<boolean> {
  return (await Promise.all(goingFolders(state, cairnState).map(entryAt))).some((entry) => entry !== undefined);
}

/** Runs before the folder goes, so a failed erase leaves what a rerun needs to find it. */
export async function eraseVaults(state: StatePlan, cairnState: string, platform: NodeJS.Platform,
  erase: ((stateDirectory: string) => Promise<void>) | undefined, print: (line: string) => void): Promise<void> {
  if (platform !== "darwin" || !await mayHoldEntries(state, cairnState)) return;
  if (erase === undefined) throw new Error("cannot reach the Keychain to erase the GitHub app keys");
  await erase(cairnState);
  print("Erased the GitHub app keys from the Keychain.");
}

type KeychainEntry = Readonly<{ host: string; account: string }>;
/** A key saved in Settings that uninstall leaves (CAI-7516). */
export type SavedKey = Readonly<{ name: string; path: string; keychain: KeychainEntry }>;
const KEPT_VAULTS = { "github-access": githubAccessVault, "linear-connections": linearConnectionsVault, "linear-webhooks": linearWebhooksVault } as const;

/** The saved keys whose folder is there. Each vault names its own Keychain entry; the Keychain is never asked. */
export async function savedKeys(cairnState: string): Promise<SavedKey[]> {
  const found: SavedKey[] = [];
  for (const [name, open] of Object.entries(KEPT_VAULTS)) {
    const path = join(cairnState, HOST_STATE.find((entry) => entry.name === name)!.path);
    if (!await holdsKeys(path)) continue;
    let keychain: KeychainEntry | undefined;
    const unused = () => Promise.reject(new Error("only the entry's name is asked for"));
    const operations: CredentialVaultOperations = { platform: "darwin", keychain: unused, userData: unused, inspectFile: unused, createPrivateDirectory: unused, replaceFile: unused,
      keychainEntryExists: (host, account) => { keychain = { host, account }; return Promise.resolve(false); } };
    const vault = open(cairnState, operations);
    await vault?.entryExists?.();
    if (vault === undefined || keychain === undefined) throw new Error(`cannot name the Keychain entry of ${name}`);
    found.push({ name: `${vault.label} keys`, path, keychain });
  }
  return found;
}
