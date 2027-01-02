import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MEMBER_HOST_IDENTITY_FILE_NAME, compareRoleNumber, parseHostIdentity, type HostIdentity } from "@cairn/contract/fleet";
import { createProfileStoragePrivacy, type ProfileStoragePrivacyCheck } from "@cairn/host-service";
import { errorText, type DurableWrite } from "./durable-write.ts";
import type { WindowsPrivacy } from "./model-gateway/windows-privacy.ts";

const defaultWindowsPrivacy = createProfileStoragePrivacy();
/** Separate owner-only member pin file under `state/connector`, kept outside `state/credentials`. */
export const memberHostIdentityPath = (connectorStateRoot: string): string => join(connectorStateRoot, MEMBER_HOST_IDENTITY_FILE_NAME);

export type MemberHostIdentityReading = Readonly<{ kind: "absent" }> | Readonly<{ kind: "present"; identity: HostIdentity }> | Readonly<{ kind: "unsafe" | "invalid"; reason: string }>;
export type HostIdentityReadOptions = Readonly<{ platform?: NodeJS.Platform; windowsPrivacy?: ProfileStoragePrivacyCheck }>;
export type HostIdentityWriteOptions = HostIdentityReadOptions & Readonly<{ windowsWritePrivacy?: Pick<WindowsPrivacy, "writePrivateFile"> }>;
export type HostIdentitySource = "wan" | "lan";
export type HostIdentityUpdateResult = Readonly<{ updated: true }> | Readonly<{ updated: false; reason: "non-wan-source" | "invalid-identity" | "unreadable-pin" | "unchanged" | "older" | "same-number" | "write-failed"; error?: string }>;
export type LanPeerCheckResult = Readonly<{ accepted: true; standing: "same" }> | Readonly<{ accepted: false; standing: "unnumbered" | "newer" | "older" | "same-number"; reason: "no-wan-pin" | "unreadable-pin" | "higher-host-number" | "older" | "same-number" | "unnumbered" }>;

/** Reads the member pin file only when it is a regular owner-only file (POSIX 0600/0400 or Windows owner ACL). */
export async function readMemberHostIdentity(path: string, options: HostIdentityReadOptions = {}): Promise<MemberHostIdentityReading> {
  const windows = (options.platform ?? process.platform) === "win32";
  try { if (!(await lstat(path)).isFile()) return { kind: "unsafe", reason: "Expected a regular file" }; }
  catch (error: unknown) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", reason: errorText(error) }; }
  const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let file: Awaited<ReturnType<typeof open>>;
  try { file = await open(path, flags); } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    return code === "ELOOP" ? { kind: "unsafe", reason: "Expected a regular file" } : { kind: "invalid", reason: errorText(error) };
  }
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) return { kind: "unsafe", reason: "Expected a regular file" };
    const owned = windows
      ? await (options.windowsPrivacy ?? defaultWindowsPrivacy).judge(path, "file", info)
      : process.geteuid?.() === Number(info.uid) && (info.mode & 0o477n) === 0o400n;
    if (!owned) return { kind: "unsafe", reason: "Expected an owner-only file" };
    const parsed = parseHostIdentity(JSON.parse(await file.readFile("utf8")));
    return parsed === undefined ? { kind: "invalid", reason: "Invalid host identity payload" } : { kind: "present", identity: parsed };
  } catch (error: unknown) { return { kind: "invalid", reason: errorText(error) }; }
  finally { await file.close(); }
}

async function failWithCleanup(target: string, message: string): Promise<DurableWrite> {
  try { await rm(target, { force: true }); return { written: false, error: message }; }
  catch (cleanupError: unknown) { return { written: false, error: `${message}; cleanup failed: ${errorText(cleanupError)}` }; }
}

/** Atomically persists the WAN-confirmed host identity with owner-only permissions. */
export async function writeMemberHostIdentity(path: string, identity: HostIdentity, options: HostIdentityWriteOptions = {}): Promise<DurableWrite> {
  const parsed = parseHostIdentity(identity);
  if (parsed === undefined) return { written: false, error: "Invalid host identity payload" };
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  const serialized = `${JSON.stringify(parsed)}\n`;
  if (windows && options.windowsWritePrivacy === undefined) return { written: false, error: "Windows ACL privacy helper is required" };
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (windows) {
      if (!await options.windowsWritePrivacy!.writePrivateFile(temporary, serialized)) return failWithCleanup(temporary, "Could not write private pin file on Windows");
      const check = await readMemberHostIdentity(temporary, { platform, ...(options.windowsPrivacy === undefined ? {} : { windowsPrivacy: options.windowsPrivacy }) });
      if (check.kind !== "present") return failWithCleanup(temporary, "Pin file failed Windows privacy verification");
    } else {
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(serialized, "utf8"); await file.sync(); } finally { await file.close(); }
    }
    await rename(temporary, path);
  } catch (error: unknown) { return failWithCleanup(temporary, errorText(error)); }
  return { written: true };
}

/** Accepts a LAN peer only on an exact `same` `(hostNodeId, hostNumber)` match; warns on higher `hostNumber` without writing `host-fault.json`. */
export function checkLanPeerIdentity(
  known: HostIdentity | undefined,
  observed: Readonly<{ hostNodeId: string; hostNumber?: number | undefined }>,
  onDiagnostic?: (message: string) => void,
): LanPeerCheckResult {
  if (known === undefined) return { accepted: false, standing: "unnumbered", reason: "no-wan-pin" };
  const standing = compareRoleNumber({ machine: known.hostNodeId, number: known.hostNumber }, { machine: observed.hostNodeId, number: observed.hostNumber });
  if (standing === "same") return { accepted: true, standing };
  if (standing === "newer") {
    onDiagnostic?.(`LAN peer ${observed.hostNodeId} reported higher host number ${String(observed.hostNumber)} than WAN-confirmed ${known.hostNodeId} (${String(known.hostNumber)}); ignoring LAN peer until WAN confirms`);
    return { accepted: false, standing, reason: "higher-host-number" };
  }
  return { accepted: false, standing, reason: standing };
}

export type MemberHostIdentityStoreOptions = HostIdentityWriteOptions & Readonly<{ path: string; onDiagnostic?: (message: string) => void }>;

/** Manages the member's WAN-only `hostIdentity` pin store and LAN peer verification. */
export class MemberHostIdentityStore {
  readonly #options: MemberHostIdentityStoreOptions;
  #queue: Promise<void> = Promise.resolve();
  public constructor(options: MemberHostIdentityStoreOptions) { this.#options = options; }
  public read(): Promise<MemberHostIdentityReading> { return readMemberHostIdentity(this.#options.path, this.#options); }

  /** Persists `hostIdentity` ONLY from authenticated WAN `hello.ack`; preserves invalid/unsafe files and skips no-op writes. */
  public recordHelloAck(source: HostIdentitySource, identity: HostIdentity): Promise<HostIdentityUpdateResult> {
    const run = async (): Promise<HostIdentityUpdateResult> => {
      if (source !== "wan") { this.#options.onDiagnostic?.("Refused hostIdentity update from non-WAN source"); return { updated: false, reason: "non-wan-source" }; }
      const parsed = parseHostIdentity(identity);
      if (parsed === undefined) return { updated: false, reason: "invalid-identity" };
      const current = await this.read();
      if (current.kind === "invalid" || current.kind === "unsafe") {
        this.#options.onDiagnostic?.(`Kept ${current.kind} hostIdentity pin file (${current.reason}); delete ${this.#options.path} to refresh on next WAN hello.ack`);
        return { updated: false, reason: "unreadable-pin" };
      }
      if (current.kind === "present") {
        const standing = compareRoleNumber({ machine: current.identity.hostNodeId, number: current.identity.hostNumber }, { machine: parsed.hostNodeId, number: parsed.hostNumber });
        if (standing === "older" || standing === "same-number") {
          this.#options.onDiagnostic?.(`Refused WAN hostIdentity update (${standing}) for ${parsed.hostNodeId} (#${String(parsed.hostNumber)})`);
          return { updated: false, reason: standing };
        }
        if (standing === "same" && isDeepStrictEqual(current.identity, parsed)) return { updated: false, reason: "unchanged" };
      }
      const wrote = await writeMemberHostIdentity(this.#options.path, parsed, this.#options);
      if (!wrote.written) { this.#options.onDiagnostic?.(`Could not persist WAN hostIdentity: ${wrote.error}`); return { updated: false, reason: "write-failed", error: wrote.error }; }
      return { updated: true };
    };
    const next = this.#queue.then(run);
    this.#queue = next.then(() => undefined, (error: unknown) => { this.#options.onDiagnostic?.(`Unexpected hostIdentity store failure: ${errorText(error)}`); });
    return next;
  }

  public async verifyLanPeer(observed: Readonly<{ hostNodeId: string; hostNumber?: number | undefined }>): Promise<LanPeerCheckResult> {
    const current = await this.read();
    return current.kind === "present"
      ? checkLanPeerIdentity(current.identity, observed, this.#options.onDiagnostic)
      : { accepted: false, standing: "unnumbered", reason: current.kind === "absent" ? "no-wan-pin" : "unreadable-pin" };
  }
}
