import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { markReceipt, recordReceipt, type AgentTrustItem } from "@cairn/contract/install-receipt";

/** Records one trust field in the install receipt before it is written; a rejection stops the write (CAI-3250). */
export type TrustRecorder = (item: AgentTrustItem) => Promise<void>;

type ReceiptEnvironment = Parameters<typeof recordReceipt>[0];

/**
 * One receipt run per trust write, so a write that fails after its record leaves that run without an end marker instead of
 * borrowing the end of a later write in the same long-lived connector.
 */
export function trustReceiptRun(environment: ReceiptEnvironment, platform: NodeJS.Platform): Readonly<{ record: TrustRecorder; end: () => Promise<void> }> {
  const run = randomUUID();
  return {
    record: (item) => recordReceipt(environment, platform, "connector", item, "shared", new Date(), run),
    end: () => markReceipt(environment, platform, "connector", "end", new Date(), run),
  };
}

export type TrustSeedOutcome =
  | "seeded"
  | "already-trusted"
  | "outside-spawn-root"
  | "not-applicable"
  | "failed";

// Concurrent spawns in one connector process would otherwise read the same base and the last
// rename would win, dropping a key. Each write waits for the previous one before reading.
const writeChains = new Map<string, Promise<unknown>>();

export function serializeByPath<TValue>(
  configurationPath: string,
  operation: () => Promise<TValue>,
): Promise<TValue> {
  const previous = writeChains.get(configurationPath) ?? Promise.resolve();
  const turn = previous.then(operation, operation);
  writeChains.set(configurationPath, turn.then(() => undefined, () => undefined));
  return turn;
}

export async function writeAtomically(
  configurationPath: string,
  contents: string,
): Promise<void> {
  await mkdir(dirname(configurationPath), { recursive: true });
  const stagingPath = `${configurationPath}.cairn-${process.pid}-${randomUUID()}.tmp`;
  await writeFile(stagingPath, contents, { encoding: "utf8", mode: 0o600 });
  await rename(stagingPath, configurationPath);
}

/**
 * Only a missing file may read as empty. Any other error means an unreadable file is present, and
 * treating that as empty would overwrite it with a truncated config and report success (CAI-1874).
 */
export function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export function isSameDirectory(left: string, right: string): boolean {
  const normalize = (path: string): string => {
    const resolved = resolve(path.replaceAll("/", sep));
    const trimmed = resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved;
    return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  return normalize(left) === normalize(right);
}
