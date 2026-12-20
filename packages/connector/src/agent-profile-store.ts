import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  parseSidecarFrame, type AgentProfileIdentity, type AgentProfileResult,
} from "@cairn/contract/fleet";
import { nodeLockPath } from "./actions/node-lock.ts";
import { withProfilePublication } from "./agent-profile-publication.ts";
import { profileDigest } from "./agent-profile.ts";
import {
  errorText, SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably, type DurableWriteOperations,
} from "./durable-write.ts";

export type DesiredAgentProfile = Extract<AgentProfileResult, { outcome: "desired" }>;
type ProfileEntry = DesiredAgentProfile["manifest"]["entries"][number];
type StoredProfile = Readonly<{ desired: DesiredAgentProfile; contents: readonly string[] }>;
type VerifiedFile = Readonly<ProfileEntry & { content: string; handler?: string }>;
export type VerifiedAgentProfile = Readonly<{
  identity: AgentProfileIdentity;
  files: readonly VerifiedFile[];
}>;
type BundleRead = Readonly<
  { status: "verified"; profile: VerifiedAgentProfile; desired: DesiredAgentProfile }
  | { status: "absent" }
  | { status: "corrupt" | "unreadable"; reason: string }
>;
export type VerifiedAgentProfileRead = Exclude<BundleRead, { status: "verified" }>
  | Readonly<{ status: "verified"; profile: VerifiedAgentProfile }>
  | Readonly<{ status: "revoked" }>;

// A control byte can take six bytes in JSON. Leave room for the receipt and separators.
const MAX_FILE_BYTES = 64 * 1024;
const MAX_BUNDLE_BYTES = 64 * MAX_FILE_BYTES * 6 + 64 * 1024;
const CURRENT = "current.json";
const STAGE = "staging.json";
const REVOKED = "revoked";
const ABANDONED = /^\.staging\.json\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/u;
const HANDLER = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function profileDirectory(stateRoot: string, nodeId: string): string {
  return join(stateRoot, "agent-profiles", profileDigest(basename(nodeLockPath(stateRoot, nodeId))));
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function markerExists(directory: string): boolean {
  try {
    lstatSync(join(directory, REVOKED));
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

export function verifiedProfileFile(entry: ProfileEntry, content: string): VerifiedFile {
  if (Buffer.byteLength(content) > MAX_FILE_BYTES || /[\uD800-\uDFFF]/u.test(content) || profileDigest(content) !== entry.sha256) {
    throw new Error("Agent profile file digest or size is invalid");
  }
  if (!entry.path.startsWith("hooks/")) return { ...entry, content };
  let hook: unknown;
  try { hook = JSON.parse(content); } catch { throw new Error("Agent profile hook is invalid"); }
  const handler = typeof hook === "object" && hook !== null && "handler" in hook ? hook.handler : undefined;
  if (typeof handler !== "string" || handler.length > 80 || !HANDLER.test(handler)
    || content !== JSON.stringify({ handler }) + "\n") {
    throw new Error("Agent profile hook is invalid");
  }
  return { ...entry, content, handler };
}

function readBounded(path: string): Buffer | undefined {
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > MAX_BUNDLE_BYTES) return undefined;
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    return offset === info.size ? bytes.subarray(0, offset) : undefined;
  } finally {
    closeSync(descriptor);
  }
}

function parseDesiredProfile(value: unknown): DesiredAgentProfile {
  const frame = parseSidecarFrame(JSON.stringify({
    type: "connector.agent-profile.reply", requestId: "profile", operation: "desired", result: value,
  }));
  if (frame.type !== "connector.agent-profile.reply" || frame.result.outcome !== "desired") {
    throw new Error("Invalid agent profile identity or manifest");
  }
  return frame.result;
}

export function parseStoredProfileIdentity(value: unknown): AgentProfileIdentity {
  return parseDesiredProfile({ outcome: "desired", identity: value, manifest: { version: 1, entries: [] } }).identity;
}

export function readApprovedProfile(value: unknown): VerifiedAgentProfile {
  if (typeof value !== "object" || value === null || !("base" in value) || !("files" in value)
    || !Array.isArray(value.files) || value.files.length > 64) throw new Error("Invalid approved profile export.");
  const files = value.files.map((file: unknown) => {
    if (typeof file !== "object" || file === null || !("path" in file) || !("kind" in file) || typeof file.path !== "string") {
      throw new Error("Invalid approved profile file.");
    }
    if (file.kind === "markdown" && !file.path.startsWith("hooks/") && "content" in file && typeof file.content === "string") {
      return { path: file.path, content: file.content };
    }
    if (file.kind === "hook" && file.path.startsWith("hooks/") && "handler" in file && typeof file.handler === "string") {
      return { path: file.path, content: JSON.stringify({ handler: file.handler }) + "\n" };
    }
    throw new Error("Invalid approved profile file.");
  });
  const desired = parseDesiredProfile({
    outcome: "desired", identity: value.base, manifest: { version: 1, entries: files.map(({ path, content }) => ({ path, sha256: profileDigest(content) })) },
  });
  return {
    identity: desired.identity,
    files: desired.manifest.entries.map((entry, index) => verifiedProfileFile(entry, files[index]!.content)),
  };
}

function decodeBundle(bytes: Buffer): Extract<BundleRead, { status: "verified" }> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const stored: unknown = JSON.parse(text);
  if (typeof stored !== "object" || stored === null || Object.keys(stored).length !== 2
    || !("desired" in stored) || !("contents" in stored) || !Array.isArray(stored.contents)) {
    throw new Error("Invalid agent profile bundle");
  }
  const desired = parseDesiredProfile(stored.desired);
  if (desired.manifest.entries.length !== stored.contents.length) {
    throw new Error("Invalid agent profile receipt");
  }
  const { contents } = stored;
  const files = desired.manifest.entries.map((entry, index) => {
    const content: unknown = contents[index];
    if (typeof content !== "string") throw new Error("Invalid cached agent profile file");
    return verifiedProfileFile(entry, content);
  });
  return { status: "verified", desired, profile: { identity: desired.identity, files } };
}

function readBundle(directory: string): BundleRead {
  let bytes: Buffer | undefined;
  try {
    bytes = readBounded(join(directory, CURRENT));
  } catch (error) {
    return missing(error) ? { status: "absent" } : { status: "unreadable", reason: errorText(error) };
  }
  if (bytes === undefined) return { status: "corrupt", reason: "Invalid agent profile bundle size" };
  try {
    return decodeBundle(bytes);
  } catch {
    return { status: "corrupt", reason: "Invalid agent profile bundle or file digest" };
  }
}

export function readVerifiedAgentProfile(stateRoot: string, nodeId: string): VerifiedAgentProfileRead {
  const directory = profileDirectory(stateRoot, nodeId);
  try {
    if (markerExists(directory)) return { status: "revoked" };
    const result = readBundle(directory);
    if (markerExists(directory)) return { status: "revoked" };
    if (result.status !== "verified") return result;
    // A valid manifest may list no files; a lane started on it would run with no rules at all.
    return result.profile.files.length === 0 ? { status: "corrupt", reason: "Agent profile has no files" }
      : { status: "verified", profile: result.profile };
  } catch (error) {
    return { status: "unreadable", reason: errorText(error) };
  }
}

export { withVerifiedAgentProfile as withVerifiedCodexProfile };

export function withVerifiedAgentProfile<TResult>(
  stateRoot: string, nodeId: string, operation: (read: VerifiedAgentProfileRead) => TResult, busyTimeoutMilliseconds?: number,
): TResult {
  return withProfilePublication(profileDirectory(stateRoot, nodeId), () => operation(readVerifiedAgentProfile(stateRoot, nodeId)), busyTimeoutMilliseconds);
}

export class AgentProfileStore {
  readonly #directory: string;
  readonly #operations: DurableWriteOperations;

  constructor(stateRoot: string, nodeId: string, operations = SYSTEM_DURABLE_WRITE_OPERATIONS) {
    this.#directory = profileDirectory(stateRoot, nodeId);
    this.#operations = operations;
  }

  commit<TResult>(operation: () => TResult): TResult {
    return withProfilePublication(this.#directory, operation);
  }

  read(): BundleRead { return readBundle(this.#directory); }
  revoked(): boolean { return markerExists(this.#directory); }

  cleanStaging(): void {
    let names: string[];
    try { names = readdirSync(this.#directory); }
    catch (error) { if (missing(error)) return; throw error; }
    for (const name of names) {
      if (name === STAGE || ABANDONED.test(name)) this.#operations.remove(join(this.#directory, name));
    }
  }

  stage(bundle: StoredProfile): void {
    this.#write(STAGE, JSON.stringify(bundle) + "\n");
  }

  discard(): void { this.#operations.remove(join(this.#directory, STAGE)); }

  publish(): void {
    this.#operations.rename(join(this.#directory, STAGE), join(this.#directory, CURRENT));
  }

  sync(): void {
    const parent = dirname(this.#directory);
    this.#operations.syncDirectory(this.#directory);
    this.#operations.syncDirectory(parent);
    this.#operations.syncDirectory(dirname(parent));
  }

  revoke(): void {
    this.#operations.mkdir(this.#directory);
    if (!this.revoked()) {
      const descriptor = this.#operations.open(join(this.#directory, REVOKED), 0o600);
      try { this.#operations.fsync(descriptor); } finally { this.#operations.close(descriptor); }
    }
    this.sync();
  }

  clearRevocation(): void {
    this.#operations.remove(join(this.#directory, REVOKED));
  }

  #write(name: string, content: string): void {
    const result = writeFileDurably(join(this.#directory, name), content, 0o600, this.#operations);
    if (!result.written) throw new Error(result.error);
  }
}
