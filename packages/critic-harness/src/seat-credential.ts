import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { readWindowsBootIdentity } from "@cairn/host-service/windows-powershell";
import { apiStageBudgetMs, reviewSlotWaitMs } from "./review-time-limits.ts";
import { openWindowsCredentialFile, strictWindowsDescendant, windowsCredentialDirectory, windowsCredentialFile,
  windowsCredentialRoot } from "./credential-windows.ts";

export type CredentialKind = "gateway" | "direct" | "openrouter";

/** The environment variables that carry each route's base URL and private header file to a consumer. */
export const credentialRouteVariables: Readonly<Record<CredentialKind, { readonly base: string; readonly header: string }>> = {
  gateway: { base: "CAIRN_REVIEW_GATEWAY_BASE_URL", header: "CAIRN_REVIEW_GATEWAY_HEADER_FILE" },
  direct: { base: "CAIRN_REVIEW_GOOGLE_BASE_URL", header: "CAIRN_REVIEW_GOOGLE_HEADER_FILE" },
  openrouter: { base: "CAIRN_REVIEW_OPENROUTER_BASE_URL", header: "CAIRN_REVIEW_OPENROUTER_HEADER_FILE" },
};
/** Every variable the panel reads to decide whether a reviewer was set up here; the owner passes each one on. */
export const reviewSetUpVariables = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "MUSE_AUTH_PATH"] as const;
export type ReviewSetUpVariable = typeof reviewSetUpVariables[number];
export const HEADER_NAME = "authorization.header";
export const RECEIPT_NAME = "route.json";
const panelHandoffMarginMs = 2 * 60_000;
/** A panel's seat credentials are written before its wait for a slot, so they last through the wait and the run. */
export const PANEL_HANDOFF_LIFETIME_MS = reviewSlotWaitMs + apiStageBudgetMs + panelHandoffMarginMs;
export const JUDGE_HANDOFF_LIFETIME_MS = 22 * 60_000;
// SHA-256 of the existing Gemini Neon chat-completions endpoint.
const GOOGLE_ENDPOINT_PIN = "8b9c481a802b0805aa6c8ab52f8b85692ede3574b43bb1c557afb553a6245788";
const OPENROUTER_ENDPOINT_PIN = "5c1332d5f9242f304584f5dca3e53a8afe9d1e0c9ea153e0ab73f27e4f341bce";
const MAX_RECEIPT_BYTES = 2048;
export const MAX_TOKEN_BYTES = 1024;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const bootIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const windowsBootIdPattern = /^[1-9]\d*\/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u;

export class SeatRouteUnavailable extends Error {}

export interface CredentialReceipt {
  version: 1;
  kind: CredentialKind;
  endpoint: string;
  boot: string;
  issuedAt: number;
  expiresAt: number;
  header: string;
  directory: string;
  reference?: string;
}

export function readBounded(descriptor: number, limit: number): string {
  const buffer = Buffer.alloc(limit + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
    if (count === 0) return buffer.toString("utf8", 0, offset);
    offset += count;
  }
  throw new SeatRouteUnavailable("Seat credential metadata is too large");
}

let bootIdentity: string | undefined;

export function currentCredentialBoot(): string {
  if (bootIdentity !== undefined) return bootIdentity;
  if (process.platform === "win32") {
    try { return bootIdentity = readWindowsBootIdentity(); }
    catch (cause) { throw new SeatRouteUnavailable("Seat credential boot could not be verified", { cause }); }
  }
  let identity: string;
  if (process.platform === "darwin") {
    identity = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: {}, timeout: 2000, maxBuffer: 128, windowsHide: true,
    });
  } else if (process.platform === "linux") {
    const descriptor = openSync("/proc/sys/kernel/random/boot_id", fileFlags);
    try { identity = readBounded(descriptor, 128); }
    finally { closeSync(descriptor); }
  } else {
    throw new SeatRouteUnavailable("Seat credentials are unsupported on this platform");
  }
  const normalized = identity.trim().toLowerCase();
  if (!bootIdPattern.test(normalized)) throw new SeatRouteUnavailable("Seat credential boot could not be verified");
  bootIdentity = normalized;
  return normalized;
}

export function credentialEndpoint(kind: CredentialKind, baseUrl: string): URL {
  const endpoint = URL.parse(baseUrl);
  const loopback = /^(?:http:\/\/)(?:127\.0\.0\.1|\[::1\])(?=[:/]|$)/u.test(baseUrl);
  const pathname = endpoint?.pathname.replace(/\/$/u, "");
  if (!endpoint || endpoint.href !== baseUrl || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (kind === "gateway"
        ? endpoint.protocol !== "http:" || !loopback || pathname !== "/v1"
        : endpoint.protocol !== "https:" || endpoint.port !== "" ||
          pathname !== (kind === "openrouter" ? "/api/v1" : "/v1beta/openai"))) {
    throw new Error("Invalid seat provider URL");
  }
  endpoint.pathname = pathname + "/chat/completions";
  const pin = kind === "openrouter" ? OPENROUTER_ENDPOINT_PIN : GOOGLE_ENDPOINT_PIN;
  if (kind !== "gateway" && createHash("sha256").update(endpoint.href).digest("hex") !== pin) {
    throw new Error("Invalid seat provider URL");
  }
  return endpoint;
}

function privateMode(info: BigIntStats, mode: bigint): boolean {
  const owner = process.geteuid?.();
  return owner !== undefined && info.uid === BigInt(owner) && (info.mode & 0o7777n) === mode;
}

export function verifyPrivateAccess(path: string, trustedAncestor = false): void {
  if (process.platform !== "darwin") return;
  const listing = execFileSync("/bin/ls", ["-blde", path], {
    env: { LC_ALL: "C" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    timeout: 2000, maxBuffer: 4096, windowsHide: true,
  });
  const acl = listing.trimEnd().split("\n").slice(1);
  if (acl.length && !(trustedAncestor && acl.length === 1 && /^\s*0: group:everyone deny delete$/u.test(acl[0]!))) {
    throw new SeatRouteUnavailable("Seat credential ACL is unsupported");
  }
}

export function privateCredentialDirectory(path: string): BigIntStats {
  if (process.platform === "win32") return windowsCredentialDirectory(path).info;
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || info.nlink < 1n || !privateMode(info, 0o700n) || realpathSync.native(path) !== path) {
    throw new SeatRouteUnavailable("Seat credential directory is inaccessible");
  }
  verifyPrivateAccess(path);
  return info;
}

export function verifyCredentialAncestors(path: string): void {
  const owner = process.geteuid?.();
  let ancestor = path;
  for (;;) {
    const info = lstatSync(ancestor);
    if (!info.isDirectory() || (info.uid !== owner && info.uid !== 0) ||
        ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) {
      throw new SeatRouteUnavailable("Seat credential temp directory is inaccessible");
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) return;
    ancestor = parent;
  }
}

export function credentialTempLocation(): string {
  currentCredentialBoot();
  const temp = realpathSync.native(tmpdir());
  verifyCredentialAncestors(temp);
  return temp;
}

export function directoryStamp(info: BigIntStats): string {
  return [info.dev, info.ino].join(":");
}

export function fileStamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export function privateCredentialFile(descriptor: number, byteLimit: number, allowEmpty = false): BigIntStats {
  const info = fstatSync(descriptor, { bigint: true });
  if (!info.isFile() || !privateMode(info, 0o600n) || info.nlink !== 1n ||
      (!allowEmpty && info.size === 0n) || info.size > BigInt(byteLimit)) {
    throw new SeatRouteUnavailable("Seat credential is missing or inaccessible");
  }
  return info;
}

export function readCredentialReceipt(directory: string): CredentialReceipt {
  const path = join(directory, RECEIPT_NAME);
  const windows = process.platform === "win32";
  const descriptor = windows ? openWindowsCredentialFile(path, MAX_RECEIPT_BYTES).descriptor : openSync(path, fileFlags);
  try {
    if (!windows) {
      privateCredentialFile(descriptor, MAX_RECEIPT_BYTES);
      verifyPrivateAccess(path);
    }
    const receipt = JSON.parse(readBounded(descriptor, MAX_RECEIPT_BYTES)) as Partial<CredentialReceipt> | null;
    if (!receipt || receipt.version !== 1 || Object.keys(receipt).length !== (receipt.reference === undefined ? 8 : 9) ||
        (receipt.reference !== undefined && typeof receipt.reference !== "string") ||
        (receipt.kind !== "gateway" && receipt.kind !== "direct" && receipt.kind !== "openrouter") ||
        typeof receipt.endpoint !== "string" || typeof receipt.header !== "string" ||
        typeof receipt.directory !== "string" || typeof receipt.boot !== "string" ||
        !(windows ? windowsBootIdPattern : bootIdPattern).test(receipt.boot) ||
        typeof receipt.issuedAt !== "number" || !Number.isSafeInteger(receipt.issuedAt) ||
        typeof receipt.expiresAt !== "number" || !Number.isSafeInteger(receipt.expiresAt) ||
        receipt.expiresAt <= receipt.issuedAt || receipt.expiresAt - receipt.issuedAt > PANEL_HANDOFF_LIFETIME_MS) {
      throw new SeatRouteUnavailable("Seat credential metadata is invalid");
    }
    return receipt as CredentialReceipt;
  } finally {
    closeSync(descriptor);
  }
}

type CredentialHeader = { identity: string } & (
  { kind: "descriptor"; descriptor: number } | { kind: "path"; path: string }
);

function credentialIdentity(receipt: CredentialReceipt, kind: CredentialKind, endpoint: string): string {
  if (receipt.kind !== kind || receipt.endpoint !== endpoint) {
    throw new SeatRouteUnavailable("Seat credential belongs to another route");
  }
  const now = Date.now();
  if (receipt.boot !== currentCredentialBoot() || now < receipt.issuedAt || now >= receipt.expiresAt) {
    throw new SeatRouteUnavailable("Seat credential expired");
  }
  return JSON.stringify(receipt);
}

function openWindowsCredentialHeader(path: string, kind: CredentialKind, endpoint: string, expected?: string): CredentialHeader {
  if (!isAbsolute(path) || basename(path).toLowerCase() !== HEADER_NAME) throw new SeatRouteUnavailable("Seat credential is inaccessible");
  const root = windowsCredentialRoot();
  const directory = windowsCredentialDirectory(dirname(path));
  if (!strictWindowsDescendant(root, directory.path)) {
    throw new SeatRouteUnavailable("Seat credential directory is outside the verified credential root");
  }
  const canonical = join(directory.path, HEADER_NAME);
  const limit = MAX_TOKEN_BYTES + 32;
  const { descriptor, info } = openWindowsCredentialFile(canonical, limit);
  try {
    const receipt = readCredentialReceipt(directory.path);
    const identity = JSON.stringify(receipt);
    const directoryId = directoryStamp(directory.info);
    if (receipt.directory !== directoryId || directoryStamp(windowsCredentialDirectory(directory.path).info) !== directoryId ||
        receipt.header !== fileStamp(info) || fileStamp(windowsCredentialFile(canonical, descriptor, limit)) !== receipt.header ||
        (expected !== undefined && expected !== identity)) {
      throw new SeatRouteUnavailable("Seat credential changed during the run");
    }
    return { kind: "path", path: canonical, identity: credentialIdentity(receipt, kind, endpoint) };
  } finally { closeSync(descriptor); }
}

export function openCredentialHeader(
  path: string, kind: CredentialKind, endpoint: string, expected?: string, root?: string,
): CredentialHeader {
  let descriptor: number | undefined;
  let directoryDescriptor: number | undefined;
  try {
    if (process.platform === "win32") return openWindowsCredentialHeader(path, kind, endpoint, expected);
    if (!isAbsolute(path) || basename(path) !== HEADER_NAME) throw new SeatRouteUnavailable("Seat credential is missing or inaccessible");
    const directory = dirname(path);
    const temp = root ?? credentialTempLocation();
    if (root !== undefined) privateCredentialDirectory(root);
    const fromTemp = relative(temp, directory);
    if (!fromTemp || fromTemp === ".." || fromTemp.startsWith("../") || isAbsolute(fromTemp)) {
      throw new SeatRouteUnavailable("Seat credential directory is outside the verified temp location");
    }
    verifyCredentialAncestors(dirname(directory));
    const directoryInfo = privateCredentialDirectory(directory);
    if (directoryInfo.dev !== lstatSync(temp, { bigint: true }).dev) {
      throw new SeatRouteUnavailable("Seat credential filesystem differs from the verified temp location");
    }
    const directoryId = directoryStamp(directoryInfo);
    directoryDescriptor = openSync(directory, fileFlags | constants.O_DIRECTORY);
    if (directoryStamp(fstatSync(directoryDescriptor, { bigint: true })) !== directoryId) {
      throw new SeatRouteUnavailable("Seat credential directory changed during the run");
    }
    descriptor = openSync(path, fileFlags);
    const info = privateCredentialFile(descriptor, MAX_TOKEN_BYTES + 32);
    verifyPrivateAccess(path);
    const descriptorPath = "/dev/fd/" + descriptor;
    const inherited = openSync(descriptorPath, constants.O_RDONLY);
    try {
      if (fileStamp(fstatSync(inherited, { bigint: true })) !== fileStamp(info)) {
        throw new SeatRouteUnavailable("Seat credential descriptors are unsupported");
      }
    } finally { closeSync(inherited); }
    const receipt = readCredentialReceipt(directory);
    const identity = JSON.stringify(receipt);
    if (receipt.directory !== directoryId || directoryStamp(privateCredentialDirectory(directory)) !== directoryId ||
        receipt.header !== fileStamp(info) || (expected !== undefined && expected !== identity)) {
      throw new SeatRouteUnavailable("Seat credential changed during the run");
    }
    return { kind: "descriptor", descriptor, identity: credentialIdentity(receipt, kind, endpoint) };
  } catch (error: unknown) {
    if (descriptor !== undefined) closeSync(descriptor);
    if (error instanceof SeatRouteUnavailable) throw error;
    throw new SeatRouteUnavailable("Seat credential is missing or inaccessible");
  } finally {
    if (directoryDescriptor !== undefined) closeSync(directoryDescriptor);
  }
}
