import { closeSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isJudgeCredentialReference } from "@cairn/contract/review-history-tools";
import type { CredentialProviderRoute } from "./seat-transport.ts";
import {
  credentialEndpoint, directoryStamp, HEADER_NAME, openCredentialHeader, privateCredentialDirectory, readCredentialReceipt,
  SeatRouteUnavailable, verifyCredentialAncestors,
} from "./seat-credential.ts";

export function judgeCredentialRoot(stateRoot: string): string {
  verifyCredentialAncestors(stateRoot);
  privateCredentialDirectory(stateRoot);
  return join(stateRoot, "judge-handoff");
}

/** Verifies the owner's handoff for one judge round and returns the route it carries, header opened from the handoff root. */
export function verifyJudgeCredentialHandoff(stateRoot: string, reference: string): CredentialProviderRoute {
  if (process.platform === "win32") throw new SeatRouteUnavailable("Judge credentials are unavailable on Windows");
  if (!isJudgeCredentialReference(reference)) throw new SeatRouteUnavailable("Invalid judge credential reference");
  const root = judgeCredentialRoot(stateRoot);
  const rootInfo = privateCredentialDirectory(root);
  if (rootInfo.dev !== lstatSync(stateRoot, { bigint: true }).dev) {
    throw new SeatRouteUnavailable("Judge credential root is on another filesystem");
  }
  const directory = join(root, reference);
  privateCredentialDirectory(directory);
  const receipt = readCredentialReceipt(directory);
  if (receipt.reference !== reference) {
    throw new SeatRouteUnavailable("Judge credential reference changed");
  }
  const { kind, endpoint } = receipt;
  const base = endpoint.replace(/\/chat\/completions$/u, "");
  let pinned: string;
  try { pinned = credentialEndpoint(kind, base).href; }
  catch { throw new SeatRouteUnavailable("Invalid judge credential route"); }
  if (pinned !== endpoint) throw new SeatRouteUnavailable("Invalid judge credential route");
  const header = openCredentialHeader(join(directory, HEADER_NAME), kind, endpoint, JSON.stringify(receipt), root);
  if (header.kind !== "descriptor") throw new SeatRouteUnavailable("Judge credentials require a descriptor");
  const { descriptor } = header;
  try {
    if (directoryStamp(privateCredentialDirectory(root)) !== directoryStamp(rootInfo)) {
      throw new SeatRouteUnavailable("Judge credential root changed");
    }
  } finally { closeSync(descriptor); }
  return { kind, baseUrl: base, credentialHeaderFile: join(directory, HEADER_NAME), credentialRoot: root };
}
