import { isDeepStrictEqual } from "node:util";
import { HERDR_SIGNING_CODESIGN_PROGRAM, HERDR_SIGNING_IDENTIFIER, HERDR_SIGNING_PLUTIL_PROGRAM } from "@cairn/contract/config";
import type { SigningAdmission } from "./admission.ts";
import type { SigningIdentity } from "./discovery.ts";
import type { ToolRunner } from "./mac-tools.ts";
import { SigningRefusal } from "./refusal.ts";
import { isMachOTarget } from "./macho.ts";

export interface SignatureMetadata { readonly entitlements: unknown; readonly requirement: string; readonly unsigned: boolean }

export function certificateRequirement(hash: string): string {
  if (!/^[a-fA-F0-9]{40}$/.test(hash)) throw new SigningRefusal("identity-metadata-unusable", "invalid certificate hash");
  return `identifier ${HERDR_SIGNING_IDENTIFIER} and certificate leaf = H"${hash.toLowerCase()}"`;
}

export function requirementMatches(displayed: string, hash: string): boolean {
  const value = displayed.match(/^\s*designated => identifier herdr and certificate leaf = H"([a-fA-F0-9]{40})"\s*$/m);
  return value?.[1]?.toLowerCase() === hash.toLowerCase();
}

async function readEntitlements(run: ToolRunner, path: string): Promise<unknown> {
  const result = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--display", "--entitlements", ":-", path] });
  if (result.code !== 0) throw new SigningRefusal("herdr-signature-unsupported", "entitlement extraction failed");
  if (result.stdout.trim().length === 0) return null;
  const parsed = await run({ program: HERDR_SIGNING_PLUTIL_PROGRAM, arguments: ["-convert", "json", "-o", "-", "-"], input: result.stdout });
  if (parsed.code !== 0) throw new SigningRefusal("herdr-signature-unsupported", "malformed entitlements");
  let value: unknown;
  try { value = JSON.parse(parsed.stdout); } catch { throw new SigningRefusal("herdr-signature-unsupported", "malformed entitlement JSON"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new SigningRefusal("herdr-signature-unsupported", "entitlements must be a dictionary");
  return value;
}

export async function isUnsignedTarget(stderr: string, path: string): Promise<boolean> {
  return stderr.trim().endsWith("code object is not signed at all") && await isMachOTarget(path);
}

export async function inspectSignature(run: ToolRunner, path: string, admission: SigningAdmission): Promise<SignatureMetadata> {
  const displayed = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["-dv", path] });
  if (displayed.code !== 0) {
    if (!await isUnsignedTarget(displayed.stderr, path)) throw new SigningRefusal("herdr-signature-unsupported", path);
    return { entitlements: null, requirement: "", unsigned: true };
  }
  // Verify the installed bytes before allowing discovery or a replacement signature.
  const verified = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--verify", "--strict", path] });
  if (verified.code !== 0) throw new SigningRefusal("herdr-signature-invalid", path);
  const team = displayed.stderr.match(/^TeamIdentifier=(.*)$/m)?.[1]?.trim();
  if (team === undefined) throw new SigningRefusal("herdr-signature-unsupported", "missing team metadata");
  if (team !== "" && team !== "not set") throw new SigningRefusal("herdr-has-developer-signature", team);
  const flags = displayed.stderr.match(/^CodeDirectory .*flags=0x([a-fA-F0-9]+)\(/m)?.[1];
  if (flags === undefined || (Number.parseInt(flags, 16) & ~(0x20000 | 0x2)) !== 0) throw new SigningRefusal("herdr-signature-unsupported", "unsupported signing flags");
  const entitlements = await readEntitlements(run, path);
  if (entitlements !== null && !admission.entitlements) throw new SigningRefusal("herdr-signature-unsupported", "D4 B entitlement-bearing preservation proof missing");
  const requirement = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["-d", "-r-", path] });
  // codesign writes the requirement to stdout and executable diagnostics to stderr.
  if (requirement.code !== 0 || !/^(?:# )?designated => .+$/m.test(requirement.stdout)) throw new SigningRefusal("herdr-signature-unsupported", "requirement extraction failed");
  return { entitlements, requirement: requirement.stdout, unsigned: false };
}

export async function checkSignature(run: ToolRunner, path: string, identity: SigningIdentity): Promise<boolean> {
  const strict = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--verify", "--strict", path] });
  if (strict.code !== 0) return false;
  // codesign reads an unprefixed -R argument as a file path.
  const evaluation = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--verify", "--strict", "-R", `=${certificateRequirement(identity.hash)}`, path] });
  if (evaluation.code !== 0) return false;
  const displayed = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["-d", "-r-", path] });
  return displayed.code === 0 && requirementMatches(displayed.stdout, identity.hash);
}

export async function signCopy(run: ToolRunner, copy: string, identity: SigningIdentity, before: SignatureMetadata, admission: SigningAdmission): Promise<void> {
  const signed = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--force", "--sign", identity.hash, "--keychain", identity.keychain, "--identifier", HERDR_SIGNING_IDENTIFIER, "--timestamp=none", "--preserve-metadata=entitlements", copy] });
  if (signed.code !== 0) throw new SigningRefusal("identity-signing-unusable", `codesign exited ${signed.code}; keychain=${identity.keychain}`);
  if (!await checkSignature(run, copy, identity)) throw new SigningRefusal("signature-check-failed", copy);
  const after = await inspectSignature(run, copy, admission);
  if (!isDeepStrictEqual(before.entitlements, after.entitlements)) throw new SigningRefusal("signature-check-failed", "entitlements changed");
}
