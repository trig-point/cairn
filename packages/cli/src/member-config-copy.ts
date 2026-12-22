import { randomUUID } from "node:crypto";
import { lstat, readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { nodeConfigWriteOperations, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";

export class MemberConfigCopyError extends Error {}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The text of the bytes, or undefined when they are not valid UTF-8. A leading byte-order mark stays in the text. */
export function decodeConfigBytes(bytes: Uint8Array): string | undefined {
  try { return strictUtf8.decode(bytes); } catch { return undefined; }
}

export async function readOptionalBytes(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read ${path}`, { cause: error });
  }
}

/** `<config>.<UTC time>.<uuid>.member-backup`: the time uses digits, T and Z only, so Windows accepts it. */
function memberConfigCopyPath(configPath: string, now: Date, uuid: string): string {
  return `${configPath}.${now.toISOString().replace(/[-:]|\.\d+/gu, "")}.${uuid}.member-backup`;
}

/** Matches the file names of copies beside this config, and nothing else. */
export function memberConfigCopyPattern(configPath: string): RegExp {
  return new RegExp(`^${basename(configPath).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\.\\d{8}T\\d{6}Z\\.${UUID_PATTERN}\\.member-backup$`, "u");
}

/**
 * Saves a private copy of the config a pass is about to replace and returns its path, only after reading the
 * copy back byte for byte and finding it is a different file from the config. `expectedText` is what the
 * plan read; a config that changed since then is refused.
 */
export async function saveMemberConfigCopy(configPath: string, expectedText: string, operations: ConfigWriteOperations = nodeConfigWriteOperations): Promise<string> {
  const sourceBytes = await readOptionalBytes(configPath);
  if (sourceBytes === undefined || decodeConfigBytes(sourceBytes) !== expectedText) throw new MemberConfigCopyError("the config changed after it was read");
  const copyPath = memberConfigCopyPath(configPath, new Date(), randomUUID());
  await writeConfigFileAtomically(copyPath, expectedText, { replaceExisting: false }, operations);
  const written = await lstat(copyPath, { bigint: true });
  try {
    if (!written.isFile()) throw new MemberConfigCopyError("the copy is not a regular file");
    if (!(await readFile(copyPath)).equals(sourceBytes)) throw new MemberConfigCopyError("the copy does not match the config byte for byte");
    const source = await stat(configPath, { bigint: true });
    if (written.dev === source.dev && written.ino === source.ino) throw new MemberConfigCopyError("the copy is the same file as the config");
  } catch (error) {
    await discardQuietly(copyPath, operations);
    throw error;
  }
  return copyPath;
}

/** The writer removes only the file it created, on Windows by the identity it recorded; a failed removal never hides why the copy failed. */
async function discardQuietly(copyPath: string, operations: ConfigWriteOperations): Promise<void> {
  try { await operations.removeFile(copyPath); } catch { return; }
}
