import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open, rename } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import {
  createWindowsConfigWriteOperations, inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity,
  protectInstallLock, tryTakeRunLock, windowsUserData, type NativeFileReading, type RunLock,
} from "@cairn/host-service";
import { linearVaultRowsSchema, type VAULT_DIRECTORIES } from "@cairn/contract";
import { githubAccessVaultSchema } from "@cairn/contract/config";
import { createReplacingCommit, nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";

/** Rows stored as one JSON string, in the macOS Keychain or a Windows DPAPI file; other platforms have no vault. */
export type CredentialVault = Readonly<{
  label: string;
  read(): Promise<string | undefined>;
  /** macOS only. Whether an entry exists, readable or not: git's helper can print nothing for a locked Keychain too. */
  entryExists?(): Promise<boolean>;
  takeWriteLock(): Promise<RunLock | undefined>;
  write(value: string, check?: () => void): Promise<void>;
}>;

/** Where one vault lives and the word its fixed error strings start with. `keychainName` is the Keychain host before `.invalid`. */
export type CredentialVaultSpec = Readonly<{ directory: (typeof VAULT_DIRECTORIES)[number]; fileName: string; keychainName: string; label: string }>;

/** The platform calls a vault makes, replaceable so both platforms' paths run under test on any host. */
export type CredentialVaultOperations = Readonly<{
  platform: NodeJS.Platform;
  keychain(request: string, operation: "get" | "store" | "erase", value?: string): Promise<string>;
  keychainEntryExists(host: string, account: string): Promise<boolean>;
  userData(operation: "protect" | "unprotect", value: string): Promise<string>;
  inspectFile(file: string): Promise<NativeFileReading>;
  createPrivateDirectory(directory: string): Promise<void>;
  replaceFile(file: string, value: string, options?: OwnerOnlyWriteOptions): Promise<void>;
}>;

/** Every vault there is. Uninstall erases what this list names, so a vault is only ever opened from it. */
const VAULTS = {
  githubAccess: { directory: "github-access", fileName: "tokens.dpapi", keychainName: "cairn-github-access", label: "GitHub" },
  linearConnections: { directory: "linear-connections", fileName: "connections.dpapi", keychainName: "cairn-linear-connections", label: "Linear" },
  /** A change that needs both Linear vaults takes the connections' write lock first, then this one's. */
  linearWebhooks: { directory: "linear-webhooks", fileName: "webhooks.dpapi", keychainName: "cairn-linear-webhooks", label: "Linear webhook" },
  githubApps: { directory: "github-apps", fileName: "apps.dpapi", keychainName: "cairn-github-apps", label: "GitHub app" },
  /** Holds only a throwaway value, so trying the store never touches the saved keys. */
  githubAppsProbe: { directory: "github-apps", fileName: "probe.dpapi", keychainName: "cairn-github-apps-probe", label: "GitHub app" },
  githubWorkflowApps: { directory: "github-workflow-push", fileName: "apps.dpapi", keychainName: "cairn-github-workflow-push", label: "GitHub app" },
  githubWorkflowAppsProbe: { directory: "github-workflow-push", fileName: "probe.dpapi", keychainName: "cairn-github-workflow-push-probe", label: "GitHub app" },
} satisfies Record<string, CredentialVaultSpec>;
/** The most bytes the Keychain answer may hold; Windows reads cap the file at `WINDOWS_VAULT_MAX_BYTES`. */
export const KEYCHAIN_MAX_BUFFER = 128 * 1024;
export const WINDOWS_VAULT_MAX_BYTES = 262144;

/** A vault failure whose message is a fixed string: no cause, path or native error rides along. */
export class CredentialVaultError extends Error {
  readonly kind: "unavailable" | "corrupt";

  constructor(kind: "unavailable" | "corrupt", message: string) {
    super(message);
    this.kind = kind;
  }
}

/**
 * The inspector's PowerShell process failing to start, finish or answer, which may pass next time. Any other unreadable
 * reading is about the file itself (a reparse point, the wrong kind, a swap between the inspector's two opens), so corrupt.
 */
const PROCESS_FAILURES: ReadonlySet<string> = new Set(["WINDOWS_NATIVE_FILE_FAILED:native-file", "WINDOWS_NATIVE_FILE_FAILED:native-file-helper", "WINDOWS_NATIVE_FILE_MALFORMED"]);

const unavailable = (label: string) => new CredentialVaultError("unavailable", `${label} credential store unavailable`);

function keychainCall(request: string, operation: "get" | "store" | "erase", value?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/git", ["credential-osxkeychain", operation], {
      env: { HOME: userInfo().homedir, PATH: "/usr/bin:/bin" }, cwd: "/", timeout: 5000,
      maxBuffer: KEYCHAIN_MAX_BUFFER, windowsHide: true,
    }, (error, stdout) => {
      if (error !== null) reject(new Error("Keychain call failed"));
      else resolve(stdout);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(request + (value === undefined ? "" : `password=${value}\n`) + "\n");
  });
}

/** `errSecItemNotFound` as `security` exits with it. */
const KEYCHAIN_ENTRY_NOT_FOUND = 44;

/** Reads no secret, so a locked Keychain answers too, without a window. */
function keychainEntryExists(host: string, account: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/security", ["find-internet-password", "-s", host, "-a", account], {
      env: { HOME: userInfo().homedir, PATH: "/usr/bin:/bin" }, cwd: "/", timeout: 5000, windowsHide: true,
    }, (error) => {
      if (error === null) resolve(true);
      else if (error.code === KEYCHAIN_ENTRY_NOT_FOUND) resolve(false);
      else reject(new Error("Keychain lookup failed"));
    });
  });
}

type OwnerOnlyWriteOptions = Readonly<{ replaceExisting?: boolean; check?: () => void }>;

const nativeOperations: CredentialVaultOperations = {
  platform: process.platform,
  keychain: keychainCall,
  keychainEntryExists,
  userData: windowsUserData,
  inspectFile: (file) => inspectNativeFile(file, "file"),
  createPrivateDirectory: (directory) => createWindowsConfigWriteOperations().createPrivateDirectory(directory),
  replaceFile: (file, value, options) => replaceVaultFile(file, value, createWindowsConfigWriteOperations(), options),
};

/** Stages the DPAPI file through the Windows private writer and moves it with the Node mover (CAI-5820). */
export function replaceVaultFile(file: string, value: string, writer: ConfigWriteOperations, options?: OwnerOnlyWriteOptions): Promise<void> {
  if (options?.replaceExisting === false) return writer.writeNewFile(file, value);
  return writeConfigFileAtomically(file, value, { replaceExisting: true }, {
    ...writer,
    commitReplacing: options?.check === undefined ? (source, target) => nodeConfigWriteOperations.commitReplacing(source, target)
      : createReplacingCommit({ renameFile: (source, target) => { options.check?.(); return rename(source, target); } }),
  });
}

/** Writes a file only its owner can read, on every system. */
export function writeOwnerOnlyFile(file: string, value: string, options?: OwnerOnlyWriteOptions): Promise<void> {
  if (process.platform === "win32") return nativeOperations.replaceFile(file, value, options);
  if (options?.replaceExisting === false) return nodeConfigWriteOperations.writeNewFile(file, value);
  return writeConfigFileAtomically(file, value, { replaceExisting: true }, nodeConfigWriteOperations);
}

export async function takeVaultWriteLock(directory: string, label: string, platform: NodeJS.Platform = process.platform): Promise<RunLock | undefined> {
  const file = join(directory, "write.sqlite");
  const attempt = await tryTakeRunLock(file);
  if (attempt.kind === "busy") return undefined;
  if (attempt.kind !== "held") throw new Error(`${label} credential store lock unavailable`);
  try {
    if (platform !== "win32") await protectInstallLock(file);
    return attempt.lock;
  } catch (error) {
    attempt.lock.release();
    throw error;
  }
}

/** How one Keychain entry is named and asked for; the account keeps state directories apart. */
function keychainEntry(stateDirectory: string, spec: CredentialVaultSpec): Readonly<{ account: string; host: string; request: string }> {
  const account = createHash("sha256").update(stateDirectory).digest("hex");
  const host = `${spec.keychainName}.invalid`;
  return { account, host, request: `protocol=https\nhost=${host}\nusername=${account}\n` };
}

/** The vault for this platform, or undefined where there is none. */
function credentialVault(stateDirectory: string, spec: CredentialVaultSpec, operations: CredentialVaultOperations = nativeOperations): CredentialVault | undefined {
  const { label } = spec;
  const directory = join(stateDirectory, spec.directory);
  if (operations.platform === "darwin") {
    const { account, host, request } = keychainEntry(stateDirectory, spec);
    const call = async (operation: "get" | "store" | "erase", value?: string) => {
      try {
        return await operations.keychain(request, operation, value);
      } catch {
        throw new CredentialVaultError("unavailable", `${label} Keychain store unavailable`);
      }
    };
    const read = async () => (await call("get")).split("\n").find(line => line.startsWith("password="))?.slice(9);
    const replace = async (value: string | undefined) => {
      await call(value === undefined ? "erase" : "store", value);
      if (await read() !== value) throw new Error(`${label} Keychain readback failed`);
    };
    return {
      label,
      read,
      entryExists: () => operations.keychainEntryExists(host, account),
      takeWriteLock: () => takeVaultWriteLock(directory, label, operations.platform),
      async write(value, check) {
        const before = await read();
        check?.();
        try {
          await replace(value === "[]" ? undefined : value);
        } catch (error) {
          await replace(before);
          throw error;
        }
      },
    };
  }
  if (operations.platform !== "win32") return undefined;

  const file = join(directory, spec.fileName);
  return {
    label,
    async takeWriteLock() {
      await operations.createPrivateDirectory(directory);
      return takeVaultWriteLock(directory, label, operations.platform);
    },
    async read() {
      let handle;
      try {
        handle = await open(file, "r");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw unavailable(label);
      }
      try {
        const info = await handle.stat({ bigint: true });
        const invalid = new CredentialVaultError("corrupt", `Invalid ${label} credential store`);
        if (!info.isFile() || info.size > BigInt(WINDOWS_VAULT_MAX_BYTES) || info.nlink !== 1n) throw invalid;
        const reading = await operations.inspectFile(file).catch(() => { throw unavailable(label); });
        if (reading.kind === "unreadable" && PROCESS_FAILURES.has(reading.reason)) throw unavailable(label);
        if (!isPrivateNativeReading(reading, file, nativeHandleIdentity(info))) throw invalid;
        const ciphertext = await handle.readFile("utf8");
        return await operations.userData("unprotect", ciphertext).catch(() => { throw unavailable(label); });
      } finally {
        await handle.close();
      }
    },
    async write(value, check) {
      const ciphertext = await operations.userData("protect", value);
      if (await operations.userData("unprotect", ciphertext) !== value) throw new Error(`${label} DPAPI readback failed`);
      await operations.replaceFile(file, ciphertext, check === undefined ? undefined : { check });
    },
  };
}

export const githubAccessVault = (stateDirectory: string, operations?: CredentialVaultOperations) => credentialVault(stateDirectory, VAULTS.githubAccess, operations);
export const linearConnectionsVault = (stateDirectory: string, operations?: CredentialVaultOperations) => credentialVault(stateDirectory, VAULTS.linearConnections, operations);
export const linearWebhooksVault = (stateDirectory: string, operations?: CredentialVaultOperations) => credentialVault(stateDirectory, VAULTS.linearWebhooks, operations);

const SHARED_READ_JOIN_WINDOW_MS = 3_000;

/**
 * Shares one running vault read among callers arriving within 3 s, without keeping anything after it settles.
 * A held write lock or finished write drops the running read, and reads during an active write bypass sharing.
 */
export function shareVaultReads(vault: CredentialVault, now?: () => number): CredentialVault;
export function shareVaultReads(vault: CredentialVault | undefined, now?: () => number): CredentialVault | undefined;
export function shareVaultReads(
  vault: CredentialVault | undefined,
  now: () => number = () => performance.now(),
): CredentialVault | undefined {
  if (vault === undefined) return undefined;
  let current: Readonly<{ startedAt: number; result: Promise<string | undefined> }> | undefined;
  let activeWrites = 0;
  return {
    ...vault,
    read() {
      if (activeWrites > 0) return vault.read();
      const startedAt = now();
      if (current !== undefined && startedAt - current.startedAt < SHARED_READ_JOIN_WINDOW_MS) {
        return current.result;
      }
      const result = vault.read();
      const entry = { startedAt, result };
      current = entry;
      const clear = () => {
        if (current === entry) current = undefined;
      };
      void result.then(clear, clear);
      return result;
    },
    async takeWriteLock() {
      const lock = await vault.takeWriteLock();
      if (lock !== undefined) current = undefined;
      return lock;
    },
    async write(value, check) {
      activeWrites += 1;
      try {
        await vault.write(value, check);
      } finally {
        activeWrites -= 1;
        current = undefined;
      }
    },
  };
}

export const githubAppsVault = (stateDirectory: string, operations?: CredentialVaultOperations) => credentialVault(stateDirectory, VAULTS.githubApps, operations);
export const githubAppsProbeVault = (stateDirectory: string, operations?: CredentialVaultOperations) => credentialVault(stateDirectory, VAULTS.githubAppsProbe, operations);
export const githubWorkflowAppsVault = (stateDirectory: string, operations?: CredentialVaultOperations) => credentialVault(stateDirectory, VAULTS.githubWorkflowApps, operations);
export const githubWorkflowAppsProbeVault = (stateDirectory: string, operations?: CredentialVaultOperations) => credentialVault(stateDirectory, VAULTS.githubWorkflowAppsProbe, operations);
/** A Keychain entry that may still be there, and the command that removes it by hand. `found`: the last look saw it. */
export type KeptVaultEntry = Readonly<{ label: string; command: string; found: boolean; cause?: unknown }>;
export type VaultErasure = Readonly<{ erased: number; kept: readonly KeptVaultEntry[] }>;

/**
 * Erases every vault's Keychain entry for this state folder and returns those that may stay; the vaults' files go with their
 * folder. No value is read, because over ssh macOS refuses to read an entry but lets it be erased.
 */
export async function eraseUninstallVaults(stateDirectory: string, operations: CredentialVaultOperations = nativeOperations): Promise<VaultErasure> {
  const kept: KeptVaultEntry[] = [];
  let erased = 0;
  for (const spec of Object.values(VAULTS)) {
    const { account, host, request } = keychainEntry(stateDirectory, spec);
    const entry = { label: spec.label, command: `security delete-internet-password -s ${host} -a ${account}` };
    let found = false;
    try {
      found = await operations.keychainEntryExists(host, account);
      if (!found) continue;
      await operations.keychain(request, "erase");
      // Git's helper can stay silent about a locked Keychain, so only the entry's absence counts.
      found = false;
      if (await operations.keychainEntryExists(host, account)) kept.push({ ...entry, found: true });
      else erased += 1;
    } catch (error) {
      kept.push({ ...entry, found, cause: error });
    }
  }
  return { erased, kept };
}

/** The part of a zod schema the reader uses. */
export type VaultRowsSchema<Rows> = Readonly<{ safeParse(value: unknown): Readonly<{ success: true; data: Rows }> | Readonly<{ success: false }> }>;

/** What a vault read found. `corrupt` and `unavailable` carry only a fixed labelled string. */
export type VaultReading<Rows> =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "rows"; rows: Rows }>
  | Readonly<{ kind: "corrupt" | "unavailable"; reason: string }>;

/**
 * Never throws: every native, Keychain, DPAPI, JSON and schema failure becomes a fixed string with no cause attached.
 * A corrupt reading never claims the key is damaged: a Windows sharing conflict also reads as corrupt, for one attempt.
 */
export async function readCredentialVault<Rows>(vault: CredentialVault, schema: VaultRowsSchema<Rows>): Promise<VaultReading<Rows>> {
  const corrupt = { kind: "corrupt", reason: `${vault.label} credential store unreadable` } as const;
  let data: string | undefined;
  try {
    data = await vault.read();
  } catch (error) {
    if (!(error instanceof CredentialVaultError)) return { kind: "unavailable", reason: unavailable(vault.label).message };
    return error.kind === "corrupt" ? corrupt : { kind: error.kind, reason: error.message };
  }
  if (data === undefined) return { kind: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return corrupt;
  }
  const rows = schema.safeParse(parsed);
  return rows.success ? { kind: "rows", rows: rows.data } : corrupt;
}

/** Git's helper prints nothing for a locked Keychain, as for no entry. Whether a "missing" reading may hide an entry. */
export async function mayHoldEntry(vault: CredentialVault): Promise<boolean> {
  const [entry] = await Promise.allSettled([vault.entryExists?.() ?? false]);
  return entry.status === "rejected" || entry.value;
}

type KeyPresence = "saved" | "missing" | "unreadable";
/** Whether the host at this state folder has a GitHub token and a Linear key saved in Settings, without handing one out. */
export async function readSettingsKeyPresence(stateDirectory: string, operations?: CredentialVaultOperations): Promise<Readonly<{ github: KeyPresence; linear: KeyPresence }>> {
  const presence = async (vault: CredentialVault | undefined, schema: VaultRowsSchema<readonly unknown[]>): Promise<KeyPresence> => {
    const reading = vault === undefined ? { kind: "missing" } as const : await readCredentialVault(vault, schema);
    if (reading.kind === "missing") return vault !== undefined && await mayHoldEntry(vault) ? "unreadable" : "missing";
    return reading.kind !== "rows" ? "unreadable" : reading.rows.length === 0 ? "missing" : "saved";
  };
  const [github, linear] = await Promise.all([presence(githubAccessVault(stateDirectory, operations), githubAccessVaultSchema),
    presence(linearConnectionsVault(stateDirectory, operations), linearVaultRowsSchema)]);
  return { github, linear };
}
