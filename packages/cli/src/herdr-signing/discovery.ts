import { isAbsolute } from "node:path";
import { createHash, X509Certificate } from "node:crypto";
import { HERDR_SIGNING_IDENTITY_NAME, HERDR_SIGNING_SECURITY_PROGRAM } from "@cairn/contract/config";
import type { SigningAdmission } from "./admission.ts";
import { readKeychainStatus, type KeychainStatus, type ToolRunner } from "./mac-tools.ts";
import { SigningInterrupted, SigningRefusal } from "./refusal.ts";
import { queryPublicCertificates } from "./public-query.ts";
import { MissingKeyRecord, readPublicKeyRecord, type PublicKeyRecord } from "./key-record.ts";

export interface SigningIdentity { readonly hash: string; readonly keychain: string }
export interface Discovery { readonly keychains: readonly string[]; readonly identities: readonly SigningIdentity[]; readonly unresolved: readonly string[] }

export function parseKeychainList(output: string): string[] {
  const lines = output.trim().split("\n");
  const paths: string[] = [];
  for (const line of lines) {
    let path: unknown;
    try { path = JSON.parse(line.trim()); } catch { throw new SigningRefusal("identity-query-failed", "malformed keychain list"); }
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || paths.includes(path)) {
      throw new SigningRefusal("identity-query-failed", "unusable keychain list");
    }
    paths.push(path);
  }
  return paths;
}

export function parseMatchingIdentities(output: string, keychain: string): SigningIdentity[] {
  const matching = output.match(/^\s*Matching identities\s*\n([\s\S]*?)^\s*(\d+) identities? found\s*$/m);
  if (matching === null) throw new SigningRefusal("identity-query-failed", keychain);
  const body = matching[1];
  if (body === undefined) throw new SigningRefusal("identity-query-failed", keychain);
  const rows = body.trim().length === 0 ? [] : body.trim().split("\n");
  if (rows.length !== Number(matching[2])) throw new SigningRefusal("identity-query-failed", keychain);
  const identities: SigningIdentity[] = [];
  for (const row of rows) {
    const entry = row.match(/^\s*\d+\) ([a-fA-F0-9]{40}) "([^"\n]+)"(?: \([A-Z0-9_]+\))?\s*$/);
    if (entry === null || entry[1] === undefined) throw new SigningRefusal("identity-query-failed", keychain);
    if (entry[2] === HERDR_SIGNING_IDENTITY_NAME) identities.push({ hash: entry[1].toUpperCase(), keychain });
  }
  return identities;
}

async function readDiscoveryStatuses(run: ToolRunner, keychains: readonly string[]) {
  const statuses: { keychain: string; status?: KeychainStatus }[] = [];
  const unresolved: string[] = [];
  for (const keychain of keychains) {
    try { statuses.push({ keychain, status: await readKeychainStatus(run, keychain) }); }
    catch (error) {
      if (!(error instanceof SigningRefusal) || error.code === "tool-hung") throw error;
      statuses.push({ keychain });
      unresolved.push(`${keychain} status-unknown`);
    }
  }
  return { statuses, unresolved };
}

export async function discoverSigningIdentities(run: ToolRunner, admission: SigningAdmission): Promise<Discovery> {
  if (!admission.discovery) throw new SigningRefusal("identity-discovery-not-admitted", "U1/U2 tester-owned locked-keychain zero-child and prompt-free enumeration proof missing");
  const listing = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["list-keychains", "-d", "user"] });
  if (listing.code !== 0) throw new SigningRefusal("identity-query-failed", "search list");
  const keychains = parseKeychainList(listing.stdout);
  const { statuses, unresolved } = await readDiscoveryStatuses(run, keychains);
  const identities: SigningIdentity[] = [];
  for (const { keychain, status } of statuses) {
    if (status === undefined) continue;
    if (!status.unlocked || !status.readable) {
      unresolved.push(`${keychain} ${status.unlocked ? "unreadable" : "locked"}`);
      continue;
    }
    const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-identity", "-p", "codesigning", keychain] });
    if (result.code !== 0) throw new SigningRefusal("identity-query-failed", keychain);
    identities.push(...parseMatchingIdentities(result.stdout, keychain));
  }
  if (identities.length > 1) throw new SigningRefusal("identity-ambiguous", `${identities.length}: ${identities.map((identity) => `${identity.hash} ${identity.keychain}`).join("; ")}`);
  if (identities.length === 0 && unresolved.length > 0) throw new SigningRefusal("identity-discovery-incomplete", unresolved.join("; "));
  return { keychains, identities, unresolved };
}

export type KeyAuthorization = "authorized" | "required" | "missing" | "unproven";
export interface IdentityQueries {
  authorize(identity: SigningIdentity): Promise<KeyAuthorization>;
  certificate(identity: SigningIdentity): Promise<string>;
  partial(keychains: readonly string[]): Promise<"empty" | "incomplete" | "unproven">;
}

export function createIdentityQueries(run: ToolRunner): IdentityQueries {
  const queries: IdentityQueries = {
    authorize: async (identity) => {
      try {
        const record = await readIdentityKeyRecord(run, identity, selected => queries.certificate(selected));
        if (record.codesignTrusted === undefined) return "unproven";
        return record.partitions.includes("apple:") && record.codesignTrusted ? "authorized" : "required";
      } catch (error) {
        if (error instanceof SigningInterrupted) throw error;
        if (error instanceof MissingKeyRecord || (error instanceof SigningRefusal && error.code === "identity-key-missing")) return "missing";
        return "unproven";
      }
    },
    partial: (keychains) => queryPublicCertificates(run, keychains),
    certificate: async (identity) => {
      const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-certificate", "-a", "-p", identity.keychain] });
      if (result.code !== 0) throw new SigningRefusal("identity-metadata-unusable", identity.keychain);
      const begin = ["-----", "BEGIN", " CERTIFICATE", "-----"].join("");
      const end = ["-----", "END", " CERTIFICATE", "-----"].join("");
      const blockPattern = new RegExp(begin + "\\r?\\n(?:[A-Za-z0-9+/=]+\\r?\\n)+" + end, "g");
      const blocks = result.stdout.match(blockPattern) ?? [];
      if (blocks.length > 0 && result.stdout.replace(blockPattern, "").trim().length > 0) throw new SigningRefusal("identity-metadata-unusable", identity.hash);
      if (blocks.length === 0) throw new SigningRefusal(result.stdout.trim().length === 0 ? "identity-key-missing" : "identity-metadata-unusable", identity.hash);
      const matches = blocks.filter((pem) => new X509Certificate(pem).fingerprint.replaceAll(":", "").toUpperCase() === identity.hash.toUpperCase());
      if (matches.length !== 1 || matches[0] === undefined) throw new SigningRefusal("identity-metadata-unusable", identity.hash);
      return matches[0];
    },
  };
  return queries;
}

export async function readKeychainCertificates(run: ToolRunner, keychain: string): Promise<string[]> {
  const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-certificate", "-a", "-p", keychain] });
  if (result.code !== 0) throw new SigningRefusal("identity-metadata-unusable", keychain);
  const begin = ["-----", "BEGIN", " CERTIFICATE", "-----"].join("");
  const end = ["-----", "END", " CERTIFICATE", "-----"].join("");
  const blockPattern = new RegExp(begin + "\\r?\\n(?:[A-Za-z0-9+/=]+\\r?\\n)+" + end, "g");
  const blocks = result.stdout.match(blockPattern) ?? [];
  if (result.stdout.replace(blockPattern, "").trim().length > 0) throw new SigningRefusal("identity-metadata-unusable", keychain);
  return blocks;
}

export async function readIdentityKeyRecord(run: ToolRunner, identity: SigningIdentity, readCertificate: IdentityQueries["certificate"]): Promise<PublicKeyRecord> {
  const certificate = new X509Certificate(await readCertificate(identity));
  if (certificate.fingerprint.replaceAll(":", "").toUpperCase() !== identity.hash.toUpperCase()) throw new SigningRefusal("identity-metadata-unusable", identity.hash);
  const applicationLabel = createHash("sha1").update(certificate.publicKey.export({ type: "pkcs1", format: "der" })).digest("hex");
  return readPublicKeyRecord(run, identity.keychain, applicationLabel);
}

export async function authorizeIdentity(identity: SigningIdentity, queries: IdentityQueries, admission: SigningAdmission): Promise<void> {
  if (!admission.adoption) throw new SigningRefusal("identity-adoption-not-admitted", "U2 authorized/unauthorized codesign-key proof missing");
  const authorization = await queries.authorize(identity);
  if (authorization === "required") throw new SigningRefusal("identity-key-authorization-required", identity.keychain);
  if (authorization === "missing") throw new SigningRefusal("identity-key-missing", identity.hash);
  if (authorization !== "authorized") throw new SigningRefusal("identity-adoption-not-admitted", "selected-key mechanism unavailable");
}

export async function validateIdentityCertificate(identity: SigningIdentity, queries: IdentityQueries, now: number): Promise<void> {
  let certificate: X509Certificate;
  try { certificate = new X509Certificate(await queries.certificate(identity)); }
  catch (error) {
    if (error instanceof SigningRefusal || error instanceof SigningInterrupted) throw error;
    throw new SigningRefusal("identity-metadata-unusable", identity.hash);
  }
  const before = Date.parse(certificate.validFrom);
  const after = Date.parse(certificate.validTo);
  if (!Number.isFinite(before) || !Number.isFinite(after) || before >= after || certificate.fingerprint.replaceAll(":", "").toUpperCase() !== identity.hash.toUpperCase()) throw new SigningRefusal("identity-metadata-unusable", identity.hash);
  if (now < before) throw new SigningRefusal("identity-not-yet-valid", identity.hash);
  if (now > after) throw new SigningRefusal("identity-expired", identity.hash);
}
