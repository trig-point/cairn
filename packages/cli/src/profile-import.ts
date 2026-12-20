import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AgentProfileDraft, AgentProfileHead } from "@cairn/corpus-core/agent-profile";
import { MAX_PROFILE_FRAME_BYTES } from "@cairn/contract/fleet";
import {
  CLAUDE_HOME_DIRECTORY, firstProfileInventory, readInventoryText, type ProfileImportInventory, type ProfileSource,
} from "./profile-inventory.ts";

const MAX_SOURCE_BYTES = 128 * 1024;
const RESERVED_PROFILE_HEADER_BYTES = 1024;
type ProfileFiles = AgentProfileDraft["files"];
type ReadHistory = () => Promise<{ head?: AgentProfileHead }>;
type SubmitProposal<TResult> = (bytes: Buffer) => Promise<TResult>;

async function readSource(path: string, signal: AbortSignal): Promise<Buffer> {
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_SOURCE_BYTES) throw new Error("Invalid source file.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(path, { signal, end: MAX_SOURCE_BYTES }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_SOURCE_BYTES) throw new Error("Source exceeds the size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sourcePath(root: string, path: string): string {
  if (!path.endsWith(".md") || path.split("/").some(segment => !/^[a-z0-9._-]+$/iu.test(segment)
    || segment === "." || segment === "..")) {
    throw new Error("Invalid inventory source path.");
  }
  return join(root, path);
}

async function collectSource(
  checkout: string, claude: string, entry: ProfileSource, signal: AbortSignal,
): Promise<ProfileFiles[number]> {
  const { destination } = entry;
  try {
    const checkoutPath = sourcePath(checkout, entry.checkout);
    const installedPath = sourcePath(claude, entry.installed);
    if (await realpath(checkoutPath) !== checkoutPath) throw new Error("Unexpected checkout source.");
    const path = await realpath(installedPath);
    if (path !== checkoutPath && path !== installedPath) throw new Error("Unexpected installed source.");
    const bytes = await readSource(checkoutPath, signal);
    if (sha256(bytes) !== entry.sourceDigest
      || (path !== checkoutPath && !bytes.equals(await readSource(path, signal)))) throw new Error("Source changed.");
    const content = readInventoryText(entry, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (content.length === 0 || sha256(content) !== entry.outputDigest) throw new Error("Inventory output changed.");
    return { kind: "markdown", path: destination, content };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw new Error(`Profile import source refused for ${destination}.`, { cause: error });
  }
}

function encodeProposal(base: AgentProfileHead, files: ProfileFiles): Buffer {
  const bytes = Buffer.from(JSON.stringify({ base, files }));
  if (bytes.length > MAX_PROFILE_FRAME_BYTES) throw new Error("Profile proposal exceeds the size limit.");
  return bytes;
}

export async function importInitialProfile<TResult>(
  environment: NodeJS.ProcessEnv, readHistory: ReadHistory, submitProposal: SubmitProposal<TResult>,
  signal: AbortSignal, inventory: ProfileImportInventory = firstProfileInventory,
): Promise<TResult> {
  const home = environment.HOME || homedir();
  if (!isAbsolute(home)) throw new Error("Profile import requires an absolute home directory.");
  const canonicalHome = await realpath(home).catch(() => undefined);
  if (canonicalHome === undefined) throw new Error("Profile import home is unavailable.");
  const checkout = join(canonicalHome, "Developer", "agent-config");
  const claude = join(canonicalHome, CLAUDE_HOME_DIRECTORY);
  if (await realpath(checkout).catch(() => undefined) !== checkout
    || await realpath(claude).catch(() => undefined) !== claude) {
    throw new Error("Profile import source roots are unavailable.");
  }
  if (inventory.sources.length === 0) throw new Error("Profile import inventory is empty.");
  const files: ProfileFiles[number][] = [];
  for (const entry of inventory.sources) files.push(await collectSource(checkout, claude, entry, signal));
  for (const entry of inventory.generated) files.push({ kind: "markdown", ...entry });
  if (Buffer.byteLength(JSON.stringify(files)) > MAX_PROFILE_FRAME_BYTES - RESERVED_PROFILE_HEADER_BYTES) {
    throw new Error("Profile proposal exceeds the size limit.");
  }
  signal.throwIfAborted();
  const { head } = await readHistory();
  if (head === undefined || head === null || head.revision === undefined) throw new Error("Profile history has no head.");
  if (head.revision !== null) throw new Error("Profile import requires an empty approved profile.");
  return submitProposal(encodeProposal(head, files));
}
