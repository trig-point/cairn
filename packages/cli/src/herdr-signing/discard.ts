import { X509Certificate, createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { HERDR_SIGNING_CODESIGN_PROGRAM, HERDR_SIGNING_IDENTITY_NAME, HERDR_SIGNING_OSASCRIPT_PROGRAM, HERDR_SIGNING_SECURITY_PROGRAM } from "@cairn/contract/config";
import { readKeychainCertificates } from "./discovery.ts";
import { readPrivateKeyInventory } from "./key-record.ts";
import { readLoginKeychainPath } from "./login-keychain.ts";
import { preflightLoginKeychain, type ToolRunner } from "./mac-tools.ts";
import { isUnsignedTarget } from "./signature.ts";
import { SigningInterrupted, SigningRefusal } from "./refusal.ts";
import { creationRecord, isMissing, readOwnedMarker, withDiscardLock, type SigningState } from "./state.ts";
import { refuseRecordedSwap, resolveSigningTarget } from "./swap.ts";

async function refuseNativeWriters(run: ToolRunner, uid: number): Promise<void> {
  const result = await run({ program: "/bin/ps", arguments: ["-ww", "-axo", "uid=,pid=,comm="] });
  if (result.code !== 0 || result.stdout.trim() === "") throw new SigningRefusal("signing-busy", "process inventory unavailable");
  for (const row of result.stdout.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(row);
    if (!match) throw new SigningRefusal("signing-busy", "process inventory incomplete");
    // A legacy signer can die before its native process is recorded or reparented.
    if (Number(match[1]) === uid && /(?:^|\/)(?:security|codesign|openssl|osascript)$/.test(match[3]!)) {
      throw new SigningRefusal("signing-busy", `possible native signer PID ${match[2]}`);
    }
  }
}

function certificateLabel(certificate: X509Certificate): string {
  return createHash("sha1").update(certificate.publicKey.export({ type: "pkcs1", format: "der" })).digest("hex");
}

async function pendingItems(run: ToolRunner, login: string, hash: string, recordedLabel: string | undefined) {
  const certificates = (await readKeychainCertificates(run, login)).map(pem => new X509Certificate(pem));
  const sameName = certificates.filter(cert => cert.toLegacyObject().subject.CN === HERDR_SIGNING_IDENTITY_NAME);
  const matching = certificates.filter(cert => cert.fingerprint.replaceAll(":", "").toUpperCase() === hash);
  const certificate = matching[0];
  if (matching.length > 1 || sameName.some(cert => cert !== certificate) || (certificate !== undefined && sameName.length !== 1)) {
    throw new SigningRefusal("identity-incomplete", "ambiguous or unrelated Herdr certificate in the recorded keychain");
  }
  const label = certificate === undefined ? recordedLabel : certificateLabel(certificate);
  if (recordedLabel !== undefined && label !== recordedLabel) throw new SigningRefusal("identity-incomplete", "recorded private-key label disagrees");
  const keys = await readPrivateKeyInventory(run, login, certificates.length > 0);
  const matches = keys.filter(key => label !== undefined && key.label === label);
  if (matches.length > 1 || matches.some(key => key.name !== HERDR_SIGNING_IDENTITY_NAME) ||
    keys.some(key => key.name === HERDR_SIGNING_IDENTITY_NAME && (label === undefined || key.label !== label)) ||
    keys.some(key => key.label === undefined || (label === undefined && key.name === undefined))) {
    throw new SigningRefusal("identity-incomplete", "ambiguous or unrelated Herdr private key in the recorded keychain");
  }
  if (matches.length === 1) {
    // Node cannot export an RSA-PSS public key, so its private-key label cannot be computed.
    const pss = certificates.find(cert => cert !== certificate && cert.publicKey.asymmetricKeyType === "rsa-pss");
    if (pss) throw new SigningRefusal("identity-key-uncomparable", `RSA-PSS certificate SHA-1=${pss.fingerprint} may share the private key of pending SHA-1=${hash}`);
    const related = certificates.find(cert => cert !== certificate && cert.publicKey.asymmetricKeyType === "rsa" && certificateLabel(cert) === label);
    if (related) throw new SigningRefusal("identity-incomplete", `certificate SHA-1=${related.fingerprint} shares the pending private key`);
  }
  return { certificate, key: matches.length === 1, label };
}

const DELETE_KEY = `ObjC.import('Security');
function object(value) { return ObjC.castRefToObject(value); }
function run(args) {
  var keychain = Ref();
  var status = Number($.SecKeychainOpen(args[0], keychain));
  if (status) return String(status);
  var bytes = $.NSData.alloc.initWithBase64EncodedStringOptions(args[1], 0);
  var query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey(object($.kSecClassKey), object($.kSecClass));
  query.setObjectForKey(object($.kSecAttrKeyClassPrivate), object($.kSecAttrKeyClass));
  query.setObjectForKey(bytes, object($.kSecAttrApplicationLabel));
  query.setObjectForKey($(args[2]), object($.kSecAttrLabel));
  query.setObjectForKey($.NSArray.arrayWithObject(object(keychain[0])), object($.kSecMatchSearchList));
  query.setObjectForKey(object($.kSecUseAuthenticationUIFail), object($.kSecUseAuthenticationUI));
  return String(Number($.SecItemDelete(query)));
}`;

const PRIVATE_KEY_COUNTS = `ObjC.import('Security');
function object(value) { return ObjC.castRefToObject(value); }
function count(keychain, attribute, value) {
  var query = $.NSMutableDictionary.alloc.init;
  query.setObjectForKey(object($.kSecClassKey), object($.kSecClass));
  query.setObjectForKey(object($.kSecAttrKeyClassPrivate), object($.kSecAttrKeyClass));
  query.setObjectForKey(value, object(attribute));
  query.setObjectForKey($.NSArray.arrayWithObject(object(keychain)), object($.kSecMatchSearchList));
  query.setObjectForKey(object($.kSecMatchLimitAll), object($.kSecMatchLimit));
  query.setObjectForKey(object($.kCFBooleanTrue), object($.kSecReturnAttributes));
  query.setObjectForKey(object($.kSecUseAuthenticationUIFail), object($.kSecUseAuthenticationUI));
  var results = Ref();
  var status = Number($.SecItemCopyMatching(query, results));
  if (status === -25300) return 0;
  if (status) return 'status ' + status;
  return Number(object(results[0]).count);
}
function run(args) {
  var keychain = Ref();
  var status = Number($.SecKeychainOpen(args[2], keychain));
  if (status) return JSON.stringify(['status ' + status]);
  var byLabel = args[0] === '' ? 0 : count(keychain[0], $.kSecAttrApplicationLabel, $.NSData.alloc.initWithBase64EncodedStringOptions(args[0], 0));
  return JSON.stringify([byLabel, count(keychain[0], $.kSecAttrLabel, $(args[1]))]);
}`;

// The dump can omit records, so key presence is also proven by a direct query on label and print name.
async function requirePrivateKeyCount(run: ToolRunner, login: string, label: string | undefined, expected: 0 | 1): Promise<void> {
  const result = await run({ program: HERDR_SIGNING_OSASCRIPT_PROGRAM, arguments: ["-l", "JavaScript", "-e", PRIVATE_KEY_COUNTS,
    label === undefined ? "" : Buffer.from(label, "hex").toString("base64"), HERDR_SIGNING_IDENTITY_NAME, login] });
  let counts: unknown;
  try { counts = JSON.parse(result.stdout); } catch { counts = undefined; }
  if (result.code !== 0 || !Array.isArray(counts) || counts.length !== 2 || !counts.every(count => typeof count === "number")) {
    throw new SigningRefusal("identity-incomplete", `private key query unavailable in ${login}: ${result.stdout.trim() || `exit ${result.code}`}`);
  }
  if (counts[0] !== expected || counts[1] !== expected) {
    throw new SigningRefusal("identity-incomplete", `private key query found ${counts[0]} by label and ${counts[1]} by name, inventory expected ${expected}`);
  }
}

const READ_TRUST = `ObjC.import('Security');
function run(args) {
  var data;
  // A second argument reads a settings file in the format add-trusted-cert -o writes, without the user domain.
  if (args.length > 1) {
    data = $.NSData.dataWithContentsOfFile(args[1]);
    if (data.isNil()) return 'unavailable';
  } else {
    var external = Ref();
    var status = Number($.SecTrustSettingsCreateExternalRepresentation(0, external));
    if (status) return String(status);
    data = ObjC.castRefToObject(external[0]);
  }
  var root = $.NSPropertyListSerialization.propertyListWithDataOptionsFormatError(data, 0, null, null);
  if (root.isNil() || !root.isKindOfClass($.NSDictionary)) return 'unavailable';
  var trust = root.objectForKey('trustList');
  if (ObjC.unwrap(root.objectForKey('trustVersion')) !== 1 || !trust.isKindOfClass($.NSDictionary)) return 'unavailable';
  return trust.objectForKey(args[0]).isNil() ? '-25300' : '0';
}`;

async function hasUserTrust(run: ToolRunner, hash: string): Promise<boolean> {
  const result = await run({ program: HERDR_SIGNING_OSASCRIPT_PROGRAM, arguments: ["-l", "JavaScript", "-e", READ_TRUST, hash] });
  const status = result.stdout.trim();
  if (result.code === 0 && (status === "-25300" || status === "-25263")) return false;
  if (result.code === 0 && status === "0") return true;
  throw new SigningRefusal("identity-incomplete", `could not read user trust for SHA-1=${hash}`);
}

function deletionRequest(login: string, hash: string, item: Awaited<ReturnType<typeof pendingItems>>, trust: boolean) {
  if (item.certificate === undefined) {
    return { program: HERDR_SIGNING_OSASCRIPT_PROGRAM, arguments: ["-l", "JavaScript", "-e", DELETE_KEY, login,
      Buffer.from(item.label!, "hex").toString("base64"), HERDR_SIGNING_IDENTITY_NAME] };
  }
  return { program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: [item.key ? "delete-identity" : "delete-certificate", "-Z", hash, ...(trust ? ["-t"] : []), login] };
}

async function deleteAndConfirm(run: ToolRunner, login: string, hash: string, before: Awaited<ReturnType<typeof pendingItems>>, removeTrust: boolean): Promise<void> {
  const hasCertificate = before.certificate !== undefined;
  const result = await run(deletionRequest(login, hash, before, removeTrust));
  const after = await pendingItems(run, login, hash, before.label);
  if (result.code !== 0 || (!hasCertificate && result.stdout.trim() !== "0") || after.certificate !== undefined || after.key) {
    throw new SigningRefusal("identity-incomplete", `identity deletion read-back: certificate=${after.certificate !== undefined}, private key=${after.key}; tool exit=${result.code}`);
  }
  await requirePrivateKeyCount(run, login, before.label, 0);
  if (await hasUserTrust(run, hash)) throw new SigningRefusal("identity-trust-remains", `user trust remains for SHA-1=${hash}`);
}

function deletionFailure(error: unknown, hash: string, login: string): SigningRefusal {
  const code = error instanceof SigningInterrupted ? "signing-interrupted" : error instanceof SigningRefusal ? error.code : "identity-incomplete";
  const detail = error instanceof SigningInterrupted ? `discarding pending signing: ${error.signal}` :
    error instanceof SigningRefusal ? error.detail : "identity deletion failed";
  return new SigningRefusal(code, detail, undefined, false, `Deletion may have changed SHA-1=${hash} in ${login}; pending marker retained.`);
}

async function removeIdentity(run: ToolRunner, login: string, hash: string, applicationLabel: string | undefined, print: (line: string) => void): Promise<boolean> {
  const before = await unchanged("identity-incomplete", `unreadable identity inventory in ${login}`, () => pendingItems(run, login, hash, applicationLabel));
  const hasCertificate = before.certificate !== undefined;
  await requirePrivateKeyCount(run, login, before.label, before.key ? 1 : 0);
  const removeTrust = await hasUserTrust(run, hash);
  if (removeTrust && !hasCertificate) throw new SigningRefusal("identity-trust-remains", `user trust remains for absent certificate SHA-1=${hash}`);
  if (!hasCertificate && !before.key) { print(`No certificate or private key found for SHA-1=${hash} in ${login}.`); return false; }
  if (removeTrust) print("A macOS dialog may appear to remove trust for the pending Herdr certificate.");
  try { await deleteAndConfirm(run, login, hash, before, removeTrust); }
  catch (error) { throw deletionFailure(error, hash, login); }
  const removed = hasCertificate ? before.key ? "certificate and private key" : "certificate" : "private key";
  print(`Removed ${removed}${removeTrust ? " and user trust settings" : ""} for SHA-1=${hash} from ${login}.`);
  return true;
}

async function pendingKeyLabel(path: string, hash: string): Promise<string> {
  const pem = await readFile(path, "utf8");
  const cert = new X509Certificate(pem);
  if (cert.fingerprint.replaceAll(":", "").toUpperCase() !== hash) throw new SigningRefusal("identity-incomplete", "staged certificate fingerprint disagrees");
  return certificateLabel(cert);
}

async function inspectStaging(path: string, uid: number) {
  const directory = await lstat(path).catch(error => { if (isMissing(error)) return undefined; throw error; });
  if (!directory) return undefined;
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 || await realpath(path) !== path) {
    throw new SigningRefusal("identity-incomplete", `unproven staging directory=${path}`);
  }
  const names = await readdir(path);
  for (const name of names) {
    const item = await lstat(join(path, name));
    if (!["pending", "certificate.pem", "key.pem", "transfer.p12", "openssl.cnf"].includes(name) ||
      !item.isFile() || item.uid !== uid || (item.mode & 0o077) !== 0) {
      throw new SigningRefusal("identity-incomplete", `unproven staging entry in ${path}`);
    }
  }
  return { directory, names };
}

async function removeStaging(path: string, uid: number, staging: Awaited<ReturnType<typeof inspectStaging>>, print: (line: string) => void): Promise<void> {
  if (!staging) return;
  await cleanup(path, async () => {
    const current = await inspectStaging(path, uid);
    if (current?.directory.dev !== staging.directory.dev || current.directory.ino !== staging.directory.ino ||
      current.names.join("\0") !== staging.names.join("\0")) throw new Error("staging changed");
    for (const name of current.names) await unlink(join(path, name));
    await rmdir(path);
  });
  print(`Removed staging ${path}.`);
}

async function recordedTargetExists(target: string, uid: number): Promise<boolean> {
  const parentPath = dirname(target);
  const parent = await lstat(parentPath);
  if (await realpath(parentPath) !== parentPath || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0) {
    throw new SigningRefusal("identity-incomplete", `unproven target parent=${parentPath}`);
  }
  const exists = await lstat(target).then(() => true, error => { if (isMissing(error)) return false; throw error; });
  const current = await lstat(parentPath);
  if (current.ino !== parent.ino || current.dev !== parent.dev) throw new SigningRefusal("identity-incomplete", `target parent changed=${parentPath}`);
  return exists;
}

async function requireUnusedIdentity(run: ToolRunner, target: string, hash: string): Promise<void> {
  const result = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--verify", "--strict", "-R", `=certificate leaf = H"${hash}"`, target] });
  if (result.code === 0) throw new SigningRefusal("identity-incomplete", "the recorded identity signs the installed binary");
  if (result.code === 3 && result.stderr.trim().endsWith("code failed to satisfy specified code requirement(s)")) return;
  const displayed = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["-dv", target] });
  if (displayed.code !== 0 && await isUnsignedTarget(displayed.stderr, target)) return;
  throw new SigningRefusal("identity-incomplete", `could not prove the installed binary uses a different identity: ${target}`);
}

export async function discardPending(state: SigningState, run: ToolRunner, uid: number, print: (line: string) => void, signal?: AbortSignal): Promise<void> {
  if (process.platform !== "darwin") throw new SigningRefusal("unsupported-platform");
  await withDiscardLock(state, uid, async removeLock => {
    await refuseRecordedSwap(state.swapMarker, uid);
    const marker = await readOwnedMarker(state.creationMarker, uid);
    if (marker === undefined) {
      print("No pending signing marker.");
      const lock = await cleanup(state.lock, removeLock, "no pending marker");
      if (lock !== undefined) print(`Removed signer lock ${lock}.`);
      return;
    }
    const { record, status } = marker;
    await refuseNativeWriters(run, uid);
    if (typeof record.target !== "string" || !isAbsolute(record.target) || normalize(record.target) !== record.target) throw new SigningRefusal("identity-incomplete", "invalid recorded target");
    const target = record.target;
    const login = await readLoginKeychainPath(run);
    const pending = creationRecord(state, record, login, target);
    const staging = await unchanged("identity-incomplete", `unreadable staging ${pending.temporary}`, () => inspectStaging(pending.temporary, uid));
    await unchanged("login-keychain-unusable", login, async () => {
      const keychain = await lstat(login);
      if (!keychain.isFile() || keychain.uid !== uid || await realpath(login) !== login) throw new SigningRefusal("login-keychain-unusable", login);
    });
    await preflightLoginKeychain(run, login);
    if (await unchanged("identity-incomplete", `unreadable target ${target}`, () => recordedTargetExists(target, uid))) {
      if ((await resolveSigningTarget(target, uid)).path !== target) throw new SigningRefusal("identity-incomplete", `target is an alias: ${target}`);
      await requireUnusedIdentity(run, target, pending.hash);
    }
    const stagedLabel = staging?.names.includes("certificate.pem") ? await unchanged("identity-incomplete", "unreadable staged certificate",
      () => pendingKeyLabel(join(pending.temporary, "certificate.pem"), pending.hash)) : undefined;
    if (stagedLabel && pending.applicationLabel && stagedLabel !== pending.applicationLabel) {
      throw new SigningRefusal("identity-incomplete", "staged private-key label disagrees");
    }
    const removed = await removeIdentity(run, login, pending.hash, pending.applicationLabel ?? stagedLabel, print);
    if (signal?.aborted && signal.reason instanceof SigningInterrupted) {
      throw new SigningRefusal("signing-interrupted", `discarding pending signing: ${signal.reason.signal}`, undefined, false,
        removed ? "Keychain removal completed. The creation marker remains." : "The creation marker remains.");
    }
    await removeStaging(pending.temporary, uid, staging, print);
    const lock = await cleanup(state.lock, removeLock);
    if (lock !== undefined) print(`Removed signer lock ${lock}.`);
    await cleanup(state.creationMarker, async () => {
      const current = await lstat(state.creationMarker);
      if (current.dev !== status.dev || current.ino !== status.ino) throw new Error("creation marker changed");
      await unlink(state.creationMarker);
    });
    print(`Removed pending marker ${state.creationMarker}.`);
  });
}

/** Turns a raw read or parse failure before any deletion into a refusal that reports nothing changed. */
async function unchanged<TResult>(code: string, detail: string, operation: () => Promise<TResult>): Promise<TResult> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof SigningRefusal || error instanceof SigningInterrupted) throw error;
    throw new SigningRefusal(code, `${detail}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function cleanup<TResult>(path: string, operation: () => Promise<TResult>, markerState = "pending marker retained"): Promise<TResult> {
  try { return await operation(); }
  catch { throw new SigningRefusal("signed-cleanup-failed", `discard cleanup failed at ${path}; ${markerState}`, undefined, false,
    "Earlier removal messages list completed changes."); }
}
