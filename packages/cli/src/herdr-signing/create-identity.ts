import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HERDR_SIGNING_IDENTITY_NAME, HERDR_SIGNING_OPENSSL_PROGRAM, HERDR_SIGNING_SECURITY_PROGRAM, HERDR_SIGNING_CODESIGN_PROGRAM } from "@cairn/contract/config";
import { missingCreationProofs, type SigningAdmission } from "./admission.ts";
import type { SigningIdentity } from "./discovery.ts";
import type { ToolRunner } from "./mac-tools.ts";
import { readPublicKeyRecord, type KeyRecord } from "./key-record.ts";
import { securityToken } from "./password.ts";
import { SigningInterrupted, SigningRefusal } from "./refusal.ts";
import { writePendingMarker } from "./state.ts";

export interface GeneratedIdentity {
  readonly hash: string;
  readonly applicationLabel: string;
  readonly bundle: string;
  readonly directory: string;
  readonly transferPassword: Buffer;
}
export type KeyRecordReader = (identity: SigningIdentity) => Promise<KeyRecord>;
const CODE_SIGNING_EXTENDED_KEY_USAGE = [1, 3, 6, 1, 5, 5, 7, 3, 3].join(".");

export async function generateSigningIdentity(run: ToolRunner, parent: string, name = HERDR_SIGNING_IDENTITY_NAME): Promise<GeneratedIdentity> {
  if (!/^[a-zA-Z0-9 -]+$/.test(name)) throw new SigningRefusal("identity-metadata-unusable", "invalid certificate name");
  const directory = await mkdtemp(join(parent, "identity-"));
  await chmod(directory, 0o700);
  const key = join(directory, "key.pem");
  const certificate = join(directory, "certificate.pem");
  const bundle = join(directory, "transfer.p12");
  const config = join(directory, "openssl.cnf");
  const transferPassword = Buffer.from(randomBytes(32).toString("hex"));
  try {
    await writeFile(config, `[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\nCN=${name}\n[extensions]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=codeSigning\n`, { mode: 0o600, flag: "wx" });
    await writeFile(key, "", { mode: 0o600, flag: "wx" });
    await writeFile(certificate, "", { mode: 0o600, flag: "wx" });
    await writeFile(bundle, "", { mode: 0o600, flag: "wx" });
    const generated = await run({ program: HERDR_SIGNING_OPENSSL_PROGRAM, arguments: ["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-config", config, "-keyout", key, "-out", certificate], secret: true });
    if (generated.code !== 0) throw new SigningRefusal("identity-import-failed", `certificate generation exited ${generated.code}`);
    const transferInput = Buffer.concat([transferPassword, Buffer.from("\n")]);
    let wrapped: Awaited<ReturnType<ToolRunner>>;
    try {
      wrapped = await run({ program: HERDR_SIGNING_OPENSSL_PROGRAM, arguments: ["pkcs12", "-export", "-inkey", key, "-in", certificate, "-name", name, "-out", bundle, "-passout", "stdin"], input: transferInput, secret: true });
    } finally { transferInput.fill(0); }
    if (wrapped.code !== 0) throw new SigningRefusal("identity-import-failed", `PKCS12 generation exited ${wrapped.code}`);
    const parsed = new X509Certificate(await readFile(certificate));
    const applicationLabel = createHash("sha1").update(parsed.publicKey.export({ type: "pkcs1", format: "der" })).digest("hex");
    return { hash: parsed.fingerprint.replaceAll(":", "").toUpperCase(), applicationLabel, bundle, directory, transferPassword };
  } catch (error) {
    transferPassword.fill(0);
    try { await rm(directory, { recursive: true }); }
    catch { throw new SigningRefusal("signed-cleanup-failed", `private temporary material=${directory}`); }
    if (error instanceof SigningRefusal || error instanceof SigningInterrupted) throw error;
    throw new SigningRefusal("identity-import-failed", "certificate generation failed");
  }
}

export async function importGeneratedIdentity(run: ToolRunner, generated: GeneratedIdentity, login: string, allowedProgram = HERDR_SIGNING_CODESIGN_PROGRAM): Promise<void> {
  const command = ["import", securityToken(generated.bundle), "-k", securityToken(login), "-x", "-T", securityToken(allowedProgram), "-P", securityToken(generated.transferPassword.toString("utf8"))].join(" ") + "\n";
  const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["-i"], input: command, secret: true });
  if (result.code !== 0) throw new SigningRefusal("identity-import-failed", `PKCS12 import exited ${result.code}; keychain=${login}`);
}

export async function updateSigningKeyPartitions(run: ToolRunner, identity: SigningIdentity, label: string, name: string, password: Buffer): Promise<void> {
  if (!/^[a-fA-F0-9]{40}$/.test(label)) throw new SigningRefusal("identity-access-setup-failed", "unproven application label");
  // A name-only selector can widen access to another private key unless the dump proves uniqueness.
  await readPublicKeyRecord(run, identity.keychain, label, name);
  const command = ["set-key-partition-list", "-l", securityToken(name), "-t", "private", "-s", "-S", "apple-tool:,apple:", "-k", securityToken(password.toString("utf8")), securityToken(identity.keychain)].join(" ") + "\n";
  const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["-i"], input: command, secret: true });
  if (result.code !== 0) {
    const code = result.code === 51 ? "keychain-password-rejected" : "identity-access-setup-failed";
    throw new SigningRefusal(code, `key partition setup exited ${result.code}; keychain=${identity.keychain}`);
  }
}

function validateLocalCertificate(identity: SigningIdentity, certificate: X509Certificate): void {
  if (certificate.fingerprint.replaceAll(":", "").toUpperCase() !== identity.hash ||
    certificate.toLegacyObject().subject.CN !== HERDR_SIGNING_IDENTITY_NAME || certificate.ca ||
    !certificate.verify(certificate.publicKey) || !certificate.keyUsage?.includes(CODE_SIGNING_EXTENDED_KEY_USAGE)) {
    throw new SigningRefusal("identity-metadata-unusable", identity.hash);
  }
}

async function finishCertificateTrust(run: ToolRunner, identity: SigningIdentity, path: string, announce: (message: string) => void): Promise<void> {
  const verify = () => run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["verify-cert", "-q", "-p", "codeSign", "-L", "-k", identity.keychain, "-c", path] });
  if ((await verify()).code === 0) return;
  announce("A macOS dialog may appear to approve trust for the Herdr signing certificate.");
  const trust = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["add-trusted-cert", "-r", "trustRoot", "-p", "codeSign", path] });
  if (trust.code !== 0) throw new SigningRefusal("identity-trust-failed", `certificate trust setup exited ${trust.code}`);
  const verified = await verify();
  if (verified.code !== 0) throw new SigningRefusal("identity-trust-failed", `certificate trust read-back exited ${verified.code}`);
}

interface IdentityCreation {
  readonly run: ToolRunner;
  readonly admission: SigningAdmission;
  readonly login: string;
  readonly stateDirectory: string;
  readonly marker: string;
  readonly target: string;
  readonly password: () => Promise<Buffer>;
  readonly announce: (message: string) => void;
  readonly stage: (phase: string) => void;
  readonly machineWork?: (operation: (endLine: () => void) => Promise<SigningIdentity>) => Promise<SigningIdentity>;
  readonly readBack: (identity: SigningIdentity) => Promise<void>;
  readonly keyRecord: KeyRecordReader;
  readonly verifyAccess: (identity: SigningIdentity) => Promise<void>;
}

export async function createLoginIdentity(options: IdentityCreation): Promise<SigningIdentity> {
  const missing = missingCreationProofs(options.admission);
  if (missing.length > 0) throw new SigningRefusal("identity-creation-not-admitted", missing.join("; "));
  const password = await options.password();
  const machineWork = async (endLine: () => void): Promise<SigningIdentity> => {
    let generated: GeneratedIdentity | undefined;
    let phase = "";
    const stage = (label: string) => { phase = label; options.stage(label); };
    let changes = "Installed binary and keychains unchanged.";
    let pending = false;
    const announce = (line: string) => { endLine(); options.announce(line); };
    try {
      stage("certificate generation");
      securityToken(password.toString("utf8"));
      generated = await generateSigningIdentity(options.run, options.stateDirectory);
      const identity = { hash: generated.hash, keychain: options.login };
      try {
        await writePendingMarker(options.marker, { ...identity, temporary: generated.directory, applicationLabel: generated.applicationLabel,
          target: options.target, phase: "import/access-pending" }, join(generated.directory, "pending"));
        pending = true;
        stage("PKCS12 import");
        announce("A macOS dialog may appear while importing the Herdr signing identity.");
        changes = `Import may have changed SHA-1=${identity.hash} in ${identity.keychain}. Pending marker=${options.marker}.`;
        await importGeneratedIdentity(options.run, generated, options.login);
      } finally { generated.transferPassword.fill(0); }
      stage("import read-back");
      await options.readBack(identity);
      changes = `Imported SHA-1=${identity.hash} in ${identity.keychain}. Pending marker=${options.marker}.`;
      await unlink(join(generated.directory, "key.pem"));
      await unlink(generated.bundle);
      const certificatePath = join(generated.directory, "certificate.pem");
      validateLocalCertificate(identity, new X509Certificate(await readFile(certificatePath)));
      stage("key access setup");
      announce("macOS may ask you to allow access to the Herdr signing key.");
      changes += " Key access may have changed.";
      await finishKeyAccess(options, identity, generated.applicationLabel, password);
      stage("certificate trust");
      changes = changes.replace("Key access may have changed.", "Key access verified.") + " Trust may have changed.";
      await finishCertificateTrust(options.run, identity, certificatePath, announce);
      changes = changes.replace("Trust may have changed.", "Code-signing trust verified.");
      stage("access read-back");
      await options.verifyAccess(identity);
      stage("creation cleanup");
      const staging = generated.directory;
      await rm(staging, { recursive: true }).catch(() => { throw new SigningRefusal("signed-cleanup-failed", `staging=${staging}`); });
      await unlink(options.marker).catch(() => { throw new SigningRefusal("signed-cleanup-failed", `marker=${options.marker}`); });
      return identity;
    } catch (error) {
      try { if (generated !== undefined) await rm(generated.directory, { recursive: true, force: true }); }
      catch { changes += ` Staging cleanup failed at ${generated?.directory}.`; }
      const refusal = error instanceof SigningRefusal ? error : undefined;
      const code = error instanceof SigningInterrupted ? "signing-interrupted" : refusal?.code ?? "identity-import-failed";
      const detail = refusal?.detail ?? (error instanceof SigningInterrupted ? error.signal : "unexpected failure");
      throw new SigningRefusal(code, `${phase}: ${detail}`, undefined, false, changes, pending);
    }
  };
  try { return await (options.machineWork === undefined ? machineWork(() => undefined) : options.machineWork(machineWork)); }
  finally { password.fill(0); }
}

async function finishKeyAccess(options: IdentityCreation, identity: SigningIdentity, label: string, password: Buffer): Promise<void> {
  const before = await options.keyRecord(identity);
  if (before.applicationLabel.toLowerCase() !== label) throw new SigningRefusal("identity-access-setup-failed", "selected key read-back disagrees");
  const hasPartitions = (record: KeyRecord) => record.partitions.length === 2 && record.partitions.includes("apple:") && record.partitions.includes("apple-tool:");
  if (!hasPartitions(before)) {
    await updateSigningKeyPartitions(options.run, identity, before.applicationLabel, HERDR_SIGNING_IDENTITY_NAME, password);
    const after = await options.keyRecord(identity);
    if (after.applicationLabel !== before.applicationLabel || !hasPartitions(after)) throw new SigningRefusal("identity-access-setup-failed", "partition read-back disagrees");
  }
}
