import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { readOptionalText } from "./optional-text.ts";

/** Beside a snapshot key pair Cairn made: the digests of both halves, so uninstall can prove the pair is still Cairn's. */
export function snapshotKeyMarkerPath(keyPath: string): string { return `${keyPath}.cairn.json`; }

async function digests(keyPath: string): Promise<{ privateKey: string; publicKey: string } | undefined> {
  try {
    const [privateBytes, publicBytes] = await Promise.all([readFile(keyPath), readFile(`${keyPath}.pub`)]);
    return { privateKey: createHash("sha256").update(privateBytes).digest("hex"), publicKey: createHash("sha256").update(publicBytes).digest("hex") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Records the key pair at `keyPath` as Cairn's; call only right after Cairn made it. */
export async function markSnapshotKey(keyPath: string): Promise<void> {
  const current = await digests(keyPath);
  if (current === undefined) throw new Error(`snapshot key pair is incomplete: ${keyPath}`);
  await writeFile(snapshotKeyMarkerPath(keyPath), JSON.stringify(current), { mode: 0o600 });
}

/** True only when the marker names exactly the bytes of both halves now at `keyPath`. */
export async function snapshotKeyMarked(keyPath: string): Promise<boolean> {
  const text = await readOptionalText(snapshotKeyMarkerPath(keyPath));
  if (text === undefined) return false;
  let marker: unknown;
  try { marker = JSON.parse(text); } catch { return false; }
  const current = await digests(keyPath);
  return current !== undefined && typeof marker === "object" && marker !== null
    && (marker as Record<string, unknown>).privateKey === current.privateKey && (marker as Record<string, unknown>).publicKey === current.publicKey;
}
