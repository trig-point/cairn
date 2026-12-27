import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { configSchema, type CairnConfigInput } from "./config-schema.ts";
import { ConfigResolutionError, RETIRED_AGENT_CREDENTIALS_KEY } from "./config.ts";

/** Owner read and write only: the config later holds the sidecar passphrase. */
export const CONFIG_FILE_MODE = 0o600;
const CONFIG_DIRECTORY_MODE = 0o700;

export type ExistingConfigFile =
  | Readonly<{ status: "absent" }>
  | Readonly<{ status: "present"; namesRetiredAgentCredentials: boolean }>
  | Readonly<{ status: "unparseable" }>;

/**
 * Reads the file raw, because the loader strips the retired agent credential key before it
 * validates, so a check made on a loaded config could never see that key.
 */
export async function inspectExistingConfigFile(configPath: string, operations?: ConfigWriteOperations): Promise<ExistingConfigFile> {
  let fileContents: string;
  try {
    if (operations?.readSnapshot === undefined) fileContents = await readFile(configPath, "utf8");
    else {
      const { text } = await readConfigFileSnapshot(configPath, undefined, operations);
      if (text === undefined) return { status: "absent" };
      fileContents = text;
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "absent" };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContents);
  } catch {
    return { status: "unparseable" };
  }
  const namesRetiredAgentCredentials =
    typeof parsed === "object"
    && parsed !== null
    && !Array.isArray(parsed)
    && Object.hasOwn(parsed, RETIRED_AGENT_CREDENTIALS_KEY);
  return { status: "present", namesRetiredAgentCredentials };
}

/**
 * The file text for a config, refused unless the schema accepts it. The schema is strict, so a
 * retired or misspelled key is refused here too. Issues name paths only, never values.
 */
export function serializeConfig(configInput: CairnConfigInput, configPath: string): string {
  const validation = configSchema.safeParse(configInput);
  if (!validation.success) {
    const issues = validation.error.issues.map((issue) => ({
      code: issue.code,
      missing: false,
      path: issue.path.map(String).join("."),
    }));
    const summary = issues.map((issue) => `${issue.path || "(root)"} (${issue.code})`).join(", ");
    throw new ConfigResolutionError(`config for ${configPath} does not match the schema: ${summary}`, {
      configPath,
      issues,
    });
  }
  if (validation.data.notifications?.kind === "invalid") {
    throw new ConfigResolutionError(`config for ${configPath}: invalid-notification-config`, {
      configPath, issues: validation.data.notifications.paths.map((path) => ({ code: "custom", missing: false, path: `notifications.${path}` })),
    });
  }
  return `${JSON.stringify(configInput, null, 2)}\n`;
}

export type ConfigFileBaseline = Readonly<{ identity: string; digest: string }> | null;
export type ConfigFileSnapshot = Readonly<{ baseline: ConfigFileBaseline; text: string | undefined; links: number }>;

export async function readConfigFileSnapshot(path: string, decode: (bytes: Buffer) => string | undefined = bytes => bytes.toString("utf8"),
  operations?: Pick<ConfigWriteOperations, "readSnapshot">): Promise<ConfigFileSnapshot> {
  if (operations?.readSnapshot !== undefined) return operations.readSnapshot(path, decode);
  const named = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (named === undefined) return { baseline: null, text: undefined, links: 0 };
  if (!named.isFile()) throw new Error("Config target is not a regular file: " + path);
  const noFollow = constants.O_NOFOLLOW;
  if (process.platform === "win32" || noFollow === undefined) throw new Error("Config snapshot requires a native no-follow reader: " + path);
  const handle = await open(path, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || named.dev !== before.dev || named.ino !== before.ino) throw new Error("Config changed while opening: " + path);
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const namedAfter = await lstat(path, { bigint: true });
    if (!namedAfter.isFile() || before.dev !== namedAfter.dev || before.ino !== namedAfter.ino ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Config changed while reading: " + path);
    }
    const identity = [before.dev, before.ino >> 32n, before.ino & 0xffff_ffffn].join(":");
    return { baseline: { identity, digest: createHash("sha256").update(bytes).digest("hex") }, text: decode(bytes), links: Number(before.nlink) };
  } finally { await handle.close(); }
}

export class ConfigPublicationError extends Error {
  readonly outcome: "confirmed-refused" | "unconfirmed";
  readonly code: string | undefined;

  constructor(outcome: ConfigPublicationError["outcome"], message: string, options?: ErrorOptions & { code?: string }) {
    super(message, options);
    this.outcome = outcome;
    this.code = options?.code;
  }
}

export interface ConfigWriteOperations {
  /** Creates the file exclusively with owner-only permissions, writes the text and flushes it to disk. */
  writeNewFile(filePath: string, text: string): Promise<void>;
  /** Moves the file into place, failing with EEXIST when the target exists. */
  commitWithoutReplacing(temporaryPath: string, targetPath: string, baseline?: ConfigFileBaseline): Promise<void>;
  /** Moves the file into place, replacing the target in one step. */
  commitReplacing(temporaryPath: string, targetPath: string, baseline?: ConfigFileBaseline): Promise<void>;
  readSnapshot?(path: string, decode: (bytes: Buffer) => string | undefined): Promise<ConfigFileSnapshot>;
  inspectPublishedFile?(path: string, baseline?: Exclude<ConfigFileBaseline, null>): Promise<{ strict: boolean; links: number }>;
  removeFile(filePath: string): Promise<void>;
  /** Flushes a folder, so a file just moved into it is still there after a power cut. Used only when a write asks for it. */
  flushFolder?(folder: string): Promise<void>;
}

/**
 * Windows refuses a rename over a file that a scanner or indexer holds for a moment, with no process
 * holding it by the time anyone looks (CAI-3045 measured about half a second). Same schedule as the
 * revocation store: six retries, doubling from 50 ms, about 3 s.
 */
const WINDOWS_RENAME_RETRIES = 6;
const WINDOWS_RENAME_FIRST_DELAY_MILLISECONDS = 50;
const WINDOWS_TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

export type ReplacingCommitOptions = Pick<ConfigWriteOperations, "readSnapshot"> & Readonly<{
  platform?: NodeJS.Platform;
  renameFile?: (fromPath: string, toPath: string) => Promise<void>;
  /** A test steps this instead of sleeping. */
  wait?: (milliseconds: number) => Promise<void>;
}>;

export async function retryWindowsFileReplace(
  operation: () => Promise<void>,
  options: Pick<ReplacingCommitOptions, "platform" | "wait"> = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const wait = options.wait ?? ((milliseconds: number) => delay(milliseconds));
  for (let retry = 0; ; retry += 1) {
    try {
      await operation();
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      const transient = platform === "win32" && code !== undefined && WINDOWS_TRANSIENT_RENAME_CODES.has(code);
      if (!transient || retry >= WINDOWS_RENAME_RETRIES) throw error;
      await wait(WINDOWS_RENAME_FIRST_DELAY_MILLISECONDS * 2 ** retry);
    }
  }
}

export function createReplacingCommit(options: ReplacingCommitOptions = {}): ConfigWriteOperations["commitReplacing"] {
  const {renameFile = rename, platform = process.platform} = options;
  return (temporaryPath, targetPath, baseline) => retryWindowsFileReplace(async () => {
    if (baseline !== undefined) {
      if (platform === "win32" && options.readSnapshot === undefined) {
        throw new ConfigPublicationError("confirmed-refused", "Windows config baseline requires a native no-follow snapshot reader at " + targetPath);
      }
      const current = await readConfigFileSnapshot(targetPath, undefined, options).catch((cause: unknown) => {
        throw new ConfigPublicationError("confirmed-refused", "Could not verify config baseline at " + targetPath, { cause });
      });
      if (baseline === null || current.baseline?.identity !== baseline.identity || current.baseline.digest !== baseline.digest) {
        throw new ConfigPublicationError("confirmed-refused", "Config baseline changed at " + targetPath);
      }
    }
    await renameFile(temporaryPath, targetPath);
  }, {...options, platform});
}

/** A folder that can't be opened for reading, or a file system that can't flush one. The write itself stands. */
const FOLDER_FLUSH_UNSUPPORTED_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EINVAL", "ENOTSUP"]);

async function flushFolder(folder: string): Promise<void> {
  // Node can't flush a folder on Windows, where NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const handle = await open(folder, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

export const nodeConfigWriteOperations: ConfigWriteOperations = {
  async writeNewFile(filePath, text) {
    const handle = await open(filePath, "wx", CONFIG_FILE_MODE);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  async commitWithoutReplacing(temporaryPath, targetPath) {
    // A hard link fails when the target exists, which rename would silently replace.
    await link(temporaryPath, targetPath);
    await unlink(temporaryPath);
  },
  commitReplacing: createReplacingCommit(),
  async removeFile(filePath) {
    await unlink(filePath);
  },
  flushFolder,
};

export class ConfigFileExistsError extends Error {
  readonly configPath: string;

  public constructor(configPath: string) {
    super(`a config already exists at ${configPath}`);
    this.name = "ConfigFileExistsError";
    this.configPath = configPath;
  }
}

/**
 * Writes the text to a temporary file beside the target, then moves it into place, so the target
 * is either absent, the old file or the whole new file. An unconfirmed move leaves staging for recovery.
 * With `flushFolder` a failed flush is "unconfirmed" too, with the new file in place; the caller must not read it as "not written".
 */
export async function writeConfigFileAtomically(
  configPath: string,
  text: string,
  options: Readonly<{ replaceExisting: boolean; baseline?: ConfigFileBaseline; flushFolder?: true }>,
  operations: ConfigWriteOperations = nodeConfigWriteOperations,
): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true, mode: CONFIG_DIRECTORY_MODE });
  const temporaryPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  const replaceExisting = options.replaceExisting && options.baseline !== null;
  try {
    await operations.writeNewFile(temporaryPath, text);
    if (replaceExisting) await operations.commitReplacing(temporaryPath, configPath, options.baseline);
    else await operations.commitWithoutReplacing(temporaryPath, configPath, options.baseline);
  } catch (error: unknown) {
    if (!(error instanceof ConfigPublicationError) || error.outcome !== "unconfirmed") await discardStage(temporaryPath, operations, error);
    if (!(error instanceof ConfigPublicationError) && (error as NodeJS.ErrnoException).code === "EEXIST" && !replaceExisting) {
      throw new ConfigFileExistsError(configPath);
    }
    throw error;
  }
  if (options.flushFolder === true) await confirmConfigFileSurvives(configPath, operations);
}

/** Flushes the folder of a file that is already in place; also for a retry after an "unconfirmed" write. */
export async function confirmConfigFileSurvives(configPath: string, operations: ConfigWriteOperations = nodeConfigWriteOperations): Promise<void> {
  try { await (operations.flushFolder ?? flushFolder)(dirname(configPath)); } catch (error: unknown) {
    if (FOLDER_FLUSH_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return;
    throw new ConfigPublicationError("unconfirmed", `${configPath} is written, but may not survive a power cut`, { cause: error });
  }
}

async function discardStage(filePath: string, operations: ConfigWriteOperations, original: unknown): Promise<void> {
  try {
    await operations.removeFile(filePath);
  } catch (error) {
    if (original instanceof ConfigPublicationError && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      original.message += ". Staging cleanup failed at " + filePath;
    }
  }
}
