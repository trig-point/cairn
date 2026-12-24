import { posix } from "node:path";
import type { MemberInstallApplication, MemberInstallMetadata } from "./member-install-types.ts";

export function validMemberMetadata(value: unknown): value is MemberInstallMetadata {
  if (!record(value)) return false;
  return id(value.nodeId) && id(value.reviewResearchHostNodeId) && typeof value.uplinkUrl === "string"
    && typeof value.credentialPath === "string" && typeof value.adopted === "boolean"
    && (value.retainedAdmission === undefined && value.externalHerdr === undefined
      || validRetainedAdmission(value.retainedAdmission, value.credentialPath)
        && (value.externalHerdr === undefined || validExternalHerdr(value.externalHerdr)));
}

function validRetainedAdmission(value: unknown, managedPath: string): boolean {
  return record(value) && retainedPath(value.sourceCredentialPath) && value.sourceCredentialPath !== managedPath
    && record(value.legacyConnector) && id(value.legacyConnector.label) && retainedPath(value.legacyConnector.plistPath)
    && Array.isArray(value.preservedPaths) && value.preservedPaths.every(retainedPath);
}

function validExternalHerdr(value: unknown): boolean {
  return record(value) && id(value.label) && retainedPath(value.plistPath) && retainedPath(value.programPath) && typeof value.definitionDigest === "string"
    && /^[0-9a-f]{64}$/u.test(value.definitionDigest) && Array.isArray(value.sockets) && value.sockets.length === 2
    && value.sockets.every(socket => record(socket) && typeof socket.url === "string" && socket.url.startsWith("unix:")
      && URL.canParse(socket.url) && retainedPath(socketPath(socket.url))
      && unsigned(socket.device) && unsigned(socket.inode))
    && distinctSockets(value.sockets);
}

function distinctSockets(sockets: readonly { url: string; device: string; inode: string }[]): boolean {
  const [first, second] = sockets;
  return socketPath(first!.url) !== socketPath(second!.url)
    && (BigInt(first!.device) !== BigInt(second!.device) || BigInt(first!.inode) !== BigInt(second!.inode));
}

export function retainedPath(value: unknown): value is string {
  return typeof value === "string" && posix.isAbsolute(value) && value !== "/" && posix.normalize(value) === value && !value.includes("\0");
}
function unsigned(value: unknown): boolean { return typeof value === "string" && /^[0-9]+$/u.test(value); }

export function socketPath(url: string): string | undefined {
  try { return decodeURIComponent(new URL(url).pathname); } catch { return undefined; }
}
export function validMemberApplication(value: unknown): value is MemberInstallApplication {
  if (!record(value)) return false;
  return typeof value.configDigest === "string" && /^[0-9a-f]{64}$/u.test(value.configDigest)
    && typeof value.pending === "boolean" && Array.isArray(value.pendingCleanup)
    && value.pendingCleanup.every((name: unknown) => typeof name === "string" && name.length > 0);
}
function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function id(value: unknown): boolean { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value); }
