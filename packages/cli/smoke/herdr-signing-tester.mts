import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import * as files from "node:fs/promises";
import { userInfo, type UserInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { HERDR_SIGNING_CODESIGN_PROGRAM, HERDR_SIGNING_IDENTITY_NAME, HERDR_SIGNING_OPENSSL_PROGRAM, HERDR_SIGNING_OSASCRIPT_PROGRAM, HERDR_SIGNING_SECURITY_PROGRAM, HERDR_SIGNING_TOOL_CEILING_MS } from "@cairn/contract/config";
import { generateSigningIdentity, importGeneratedIdentity, updateSigningKeyPartitions, type GeneratedIdentity } from "../src/herdr-signing/create-identity.ts";
import { createIdentityQueries, validateIdentityCertificate } from "../src/herdr-signing/discovery.ts";
import { readPublicKeyRecord } from "../src/herdr-signing/key-record.ts";
import { readLoginKeychainPath } from "../src/herdr-signing/login-keychain.ts";
import { createMacToolRunner, preflightLoginKeychain, readKeychainStatus, type ToolRequest, type ToolResult } from "../src/herdr-signing/mac-tools.ts";
import { queryPublicCertificates } from "../src/herdr-signing/public-query.ts";
import { readHiddenPassword, securityToken } from "../src/herdr-signing/password.ts";
import { formatSigningRefusal, SigningRefusal } from "../src/herdr-signing/refusal.ts";
import { assertTesterAccount, type TesterAccount, type TesterFilesystemProbe } from "../src/herdr-signing/tester-guard.ts";

interface ProbeRecord { readonly name: string; readonly outcome: "SUCCEEDED" | "FAILED" | "SKIPPED" | "TIMED_OUT"; readonly evidence: unknown }
type ToolRunner = ReturnType<typeof createMacToolRunner>;
interface RecordedCommand { program: string; arguments: readonly string[]; code?: number; stderr?: string; stderrTruncated?: boolean }

function parseProbeArguments(args: string[]) {
  return parseArgs({ args, strict: true, allowPositionals: false, options: { output: { type: "string" }, "locked-preflight": { type: "boolean" }, "confirm-tester-login": { type: "boolean" }, "disposable-mac": { type: "boolean" }, "live-codesign": { type: "boolean" }, u8: { type: "boolean" } } });
}

function assertAbsoluteOutput(output: string | undefined): asserts output is string {
  if (output === undefined || !isAbsolute(output)) throw new Error("--output must name an absolute results file");
}

function createRecordingRunner(commands: RecordedCommand[], realRun: ToolRunner = createMacToolRunner()): ToolRunner {
  const run = async (request: ToolRequest) => {
    const index = commands.push({ program: request.program, arguments: request.arguments }) - 1;
    const result = await realRun(request);
    const failureStream = result.code !== 0 && !("input" in request)
      ? { stderr: result.stderr.slice(0, 2000), ...(result.stderr.length > 2000 ? { stderrTruncated: true } : {}) }
      : {};
    commands[index] = { program: request.program, arguments: request.arguments, code: result.code, ...failureStream };
    return result;
  };
  return run;
}

async function runLockedPreflight(records: ProbeRecord[], run: ToolRunner, login: string, commands: RecordedCommand[]): Promise<void> {
  const before = commands.length;
  try { await preflightLoginKeychain(run, login); throw new Error("fixture is not locked; manually lock your tester login in Keychain Access and rerun --locked-preflight"); }
  catch (error) {
    if (!(error instanceof SigningRefusal) || error.code !== "login-keychain-locked") throw error;
    const invoked = commands.slice(before);
    assert.equal(invoked.length, 1);
    assert.equal(invoked[0]?.program, "/usr/bin/osascript");
    records.push({ name: "U1/U2 locked explicit preflight", outcome: "SUCCEEDED", evidence: { refusal: formatSigningRefusal(error), commands: invoked } });
  }
}

async function runPartialCertificateControl(records: ProbeRecord[], run: ToolRunner, login: string, directory: string, partialName: string, generated: GeneratedIdentity[]): Promise<void> {
  try {
    const empty = await queryPublicCertificates(run, [login], partialName);
    assert.equal(empty, "empty");
    const fragment = await generateSigningIdentity(run, directory, partialName);
    generated.push(fragment);
    const added = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["add-certificates", "-k", login, join(fragment.directory, "certificate.pem")] });
    assert.equal(added.code, 0);
    const incomplete = await queryPublicCertificates(run, [login], partialName);
    assert.equal(incomplete, "incomplete");
    const identities = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-identity", "-p", "codesigning", login] });
    assert.equal(identities.code, 0);
    assert.equal(identities.stdout.includes(`"${partialName}"`), false);
    records.push({ name: "U3 partial-certificate and genuinely empty query", outcome: "SUCCEEDED", evidence: { partialName, empty, incomplete, identityOutput: identities.stdout, fragmentHash: fragment.hash } });
  } catch (error) {
    records.push({ name: "U3 partial-certificate and genuinely empty query", outcome: "FAILED", evidence: error instanceof SigningRefusal ? error.message : "Independent partial/empty control failed" });
  }
}

async function readKeyRecords(run: ToolRunner, login: string, decoy: GeneratedIdentity, selected: GeneratedIdentity, denied: GeneratedIdentity): Promise<{ decoyBefore: Awaited<ReturnType<typeof readPublicKeyRecord>>; selectedBefore: Awaited<ReturnType<typeof readPublicKeyRecord>>; deniedBefore: Awaited<ReturnType<typeof readPublicKeyRecord>> }> {
  const decoyBefore = await readPublicKeyRecord(run, login, decoy.applicationLabel);
  const selectedBefore = await readPublicKeyRecord(run, login, selected.applicationLabel);
  const deniedBefore = await readPublicKeyRecord(run, login, denied.applicationLabel);
  return { decoyBefore, selectedBefore, deniedBefore };
}

async function verifySelectedKeyPartitions(records: ProbeRecord[], run: ToolRunner, login: string, decoy: GeneratedIdentity, selected: GeneratedIdentity, denied: GeneratedIdentity, decoyBefore: Awaited<ReturnType<typeof readPublicKeyRecord>>, selectedBefore: Awaited<ReturnType<typeof readPublicKeyRecord>>, deniedBefore: Awaited<ReturnType<typeof readPublicKeyRecord>>, names: string[], password: Buffer): Promise<void> {
  await updateSigningKeyPartitions(run, { hash: selected.hash, keychain: login }, selectedBefore.applicationLabel, names[1]!, password);
  const decoyAfter = await readPublicKeyRecord(run, login, decoy.applicationLabel);
  const selectedAfter = await readPublicKeyRecord(run, login, selected.applicationLabel);
  const deniedAfter = await readPublicKeyRecord(run, login, denied.applicationLabel);
  assert.deepEqual(decoyAfter, decoyBefore);
  assert.deepEqual(deniedAfter, deniedBefore);
  assert.deepEqual([...selectedAfter.partitions].sort(), ["apple-tool:", "apple:"].sort());
  records.push({ name: "U7 narrow selector/unchanged decoy and denied key", outcome: "SUCCEEDED", evidence: { decoyBefore, decoyAfter, selectedBefore, selectedAfter, deniedBefore, deniedAfter } });
}

interface CodesignObservation {
  readonly execution: "EXITED" | "TIMED_OUT";
  readonly code: number | null;
  readonly stderr: string;
  readonly elapsedMs: number;
}

async function observeCodesign(run: ToolRunner, argumentsList: readonly string[]): Promise<CodesignObservation> {
  const startedAt = process.hrtime.bigint();
  let stderr = "";
  const elapsedMs = (): number => Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  try {
    const result = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: argumentsList, ceilingMs: HERDR_SIGNING_TOOL_CEILING_MS, onStderr: (chunk) => { stderr += chunk; } });
    return { execution: "EXITED", code: result.code, stderr: result.stderr, elapsedMs: elapsedMs() };
  } catch (error) {
    if (!(error instanceof SigningRefusal) || error.code !== "tool-hung") throw error;
    return { execution: "TIMED_OUT", code: null, stderr, elapsedMs: elapsedMs() };
  }
}

function liveKeyOutcome(kind: "selected" | "denied", signing: CodesignObservation, verification?: CodesignObservation): ProbeRecord["outcome"] {
  if (signing.execution === "TIMED_OUT" || verification?.execution === "TIMED_OUT") return "TIMED_OUT";
  if (kind === "selected") return signing.code === 0 && verification?.code === 0 ? "SUCCEEDED" : "FAILED";
  return signing.code !== null && signing.code !== 0 ? "SUCCEEDED" : "FAILED";
}

async function runLiveKeyControl(records: ProbeRecord[], run: ToolRunner, directory: string, login: string, identity: GeneratedIdentity, kind: "selected" | "denied"): Promise<void> {
  const copy = join(directory, `binary-copy-${kind}`);
  await files.copyFile("/usr/bin/true", copy);
  const keyBefore = await readPublicKeyRecord(run, login, identity.applicationLabel);
  process.stderr.write(kind === "selected" ? "Selected key: expecting success.\n" : "Denied key: expecting failure or timeout.\n");
  const signing = await observeCodesign(run, ["--force", "--sign", identity.hash, "--keychain", login, "--identifier", "herdr", "--timestamp=none", "--preserve-metadata=entitlements", copy]);
  const verification = kind === "selected" ? await observeCodesign(run, ["--verify", "--strict", copy]) : undefined;
  records.push({ name: `U2 live ${kind}-key codesign`, outcome: liveKeyOutcome(kind, signing, verification), evidence: { ...signing, keyBefore, ...(verification === undefined ? {} : { verification }) } });
}

async function runAuthorizationControl(records: ProbeRecord[], run: ToolRunner, directory: string, login: string, selected: GeneratedIdentity, denied: GeneratedIdentity, liveCodesign: boolean): Promise<{ allowed: string; blocked: string }> {
  const queries = createIdentityQueries(run);
  const allowed = await queries.authorize({ hash: selected.hash, keychain: login });
  const blocked = await queries.authorize({ hash: denied.hash, keychain: login });
  records.push({ name: "U2 selected authorized/unauthorized keys", outcome: "SUCCEEDED", evidence: { status: allowed === "authorized" && blocked === "required" ? "PROVEN" : "UNPROVEN", allowed, blocked, reason: liveCodesign ? "Production authorization remains unchanged; live codesign observations are separate records." : "Current production no-dialog selected-key mechanism is not admitted. Never test denial by launching a possible codesign dialog." } });
  if (allowed === "authorized" && blocked === "required") {
    const copy = join(directory, "binary-copy");
    await files.copyFile("/usr/bin/true", copy);
    const signed = await run({ program: HERDR_SIGNING_CODESIGN_PROGRAM, arguments: ["--force", "--sign", selected.hash, "--keychain", login, "--identifier", "herdr", "--timestamp=none", "--preserve-metadata=entitlements", copy] });
    records.push({ name: "U7 no-dialog selected-key use", outcome: signed.code === 0 ? "SUCCEEDED" : "FAILED", evidence: { code: signed.code } });
  } else records.push({ name: "U7 no-dialog selected-key use", outcome: "SKIPPED", evidence: "U2 does not admit private-key use" });
  if (liveCodesign) {
    await runLiveKeyControl(records, run, directory, login, selected, "selected");
    await runLiveKeyControl(records, run, directory, login, denied, "denied");
  }
  return { allowed, blocked };
}

async function verifyKeychainLists(records: ProbeRecord[], run: ToolRunner, searchBefore: Awaited<ReturnType<ToolRunner>>, defaultBefore: Awaited<ReturnType<ToolRunner>>): Promise<void> {
  const searchAfter = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["list-keychains", "-d", "user"] });
  const defaultAfter = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["default-keychain", "-d", "user"] });
  assert.equal(searchAfter.code, 0);
  assert.equal(defaultAfter.code, 0);
  assert.equal(searchAfter.stdout, searchBefore.stdout);
  assert.equal(defaultAfter.stdout, defaultBefore.stdout);
  records.push({ name: "search-list/default unchanged", outcome: "SUCCEEDED", evidence: { searchBefore: searchBefore.stdout, searchAfter: searchAfter.stdout, defaultBefore: defaultBefore.stdout, defaultAfter: defaultAfter.stdout } });
}

interface U8Keychain {
  readonly directory: string;
  readonly path: string;
  readonly password: Buffer;
  readonly searchListBeforeCreate: string;
  readonly searchListAfterCreate: string;
}

interface U8SearchSnapshots {
  readonly beforeCreate: string;
  readonly afterCreate: string;
  readonly beforeDelete: string;
  readonly afterDelete: string;
}

interface U8CaseResult {
  readonly outcome: "SUCCEEDED" | "FAILED";
  readonly evidence: unknown;
}

type U8PasswordFactory = () => Buffer;

const defaultU8PasswordFactory: U8PasswordFactory = () => Buffer.from(randomBytes(32).toString("hex"), "utf8");

function u8Password(factory: U8PasswordFactory): Buffer {
  return factory();
}

async function runSecurityInput(run: ToolRunner, argumentsList: readonly string[], secret = false): Promise<ToolResult> {
  const command = argumentsList.map((argument) => securityToken(argument)).join(" ") + "\n";
  return run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["-i"], input: command, ...(secret ? { secret: true } : {}) });
}

async function assertU8KeychainAbsent(run: ToolRunner, keychain: string): Promise<string> {
  const result = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["list-keychains", "-d", "user"] });
  if (result.code !== 0) throw new SigningRefusal("identity-query-failed", `U8 search-list check exit code ${result.code}`);
  const present = result.stdout.split("\n").some((line) => line.trim() === JSON.stringify(keychain));
  if (present) throw new SigningRefusal("identity-query-failed", `U8 throwaway keychain appeared in the search list: ${keychain}`);
  return result.stdout;
}

function opensslDate(daysFromNow: number): string {
  const date = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  const year = String(date.getUTCFullYear()).slice(-2);
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  return `${year}${month}${day}${hours}${minutes}${seconds}Z`;
}

async function generateExpiredSigningIdentity(run: ToolRunner, parent: string, name: string, passwordFactory: U8PasswordFactory): Promise<GeneratedIdentity> {
  const directory = await files.mkdtemp(join(parent, "expired-identity-"));
  await files.chmod(directory, 0o700);
  const key = join(directory, "key.pem");
  const certificate = join(directory, "certificate.pem");
  const request = join(directory, "request.csr");
  const bundle = join(directory, "transfer.p12");
  const config = join(directory, "ca.cnf");
  const transferPassword = u8Password(passwordFactory);
  try {
    await files.writeFile(config, `[ca]\ndefault_ca = CA_default\n[CA_default]\ndatabase = ${join(directory, "index.txt")}\nnew_certs_dir = ${directory}\nserial = ${join(directory, "serial")}\ndefault_md = sha256\npolicy = policy_any\nunique_subject = no\nx509_extensions = ext\n[policy_any]\ncommonName = supplied\n[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = ${name}\n[ext]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature\nextendedKeyUsage = codeSigning\n`, { mode: 0o600, flag: "wx" });
    await files.writeFile(join(directory, "index.txt"), "", { mode: 0o600, flag: "wx" });
    await files.writeFile(join(directory, "serial"), "01\n", { mode: 0o600, flag: "wx" });
    const requested = await run({ program: HERDR_SIGNING_OPENSSL_PROGRAM, arguments: ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-config", config, "-keyout", key, "-out", request], secret: true });
    if (requested.code !== 0) throw new SigningRefusal("identity-import-failed", `expired certificate request exit code ${requested.code}`);
    const signed = await run({ program: HERDR_SIGNING_OPENSSL_PROGRAM, arguments: ["ca", "-selfsign", "-batch", "-notext", "-config", config, "-keyfile", key, "-in", request, "-out", certificate, "-startdate", opensslDate(-3), "-enddate", opensslDate(-1)], secret: true });
    if (signed.code !== 0) throw new SigningRefusal("identity-import-failed", `expired certificate signing exit code ${signed.code}`);
    const transferInput = Buffer.concat([transferPassword, Buffer.from("\n")]);
    let wrapped: Awaited<ReturnType<ToolRunner>>;
    try {
      wrapped = await run({ program: HERDR_SIGNING_OPENSSL_PROGRAM, arguments: ["pkcs12", "-export", "-inkey", key, "-in", certificate, "-name", name, "-out", bundle, "-passout", "stdin"], input: transferInput, secret: true });
    } finally { transferInput.fill(0); }
    if (wrapped.code !== 0) throw new SigningRefusal("identity-import-failed", `expired PKCS12 exit code ${wrapped.code}`);
    const parsed = new X509Certificate(await files.readFile(certificate));
    const applicationLabel = createHash("sha1").update(parsed.publicKey.export({ type: "pkcs1", format: "der" })).digest("hex");
    return { hash: parsed.fingerprint.replaceAll(":", "").toUpperCase(), applicationLabel, bundle, directory, transferPassword };
  } catch (error) {
    transferPassword.fill(0);
    await files.rm(directory, { recursive: true, force: true });
    if (error instanceof SigningRefusal) throw error;
    throw new SigningRefusal("identity-import-failed", "expired certificate generation failed");
  }
}

async function withGeneratedIdentity<T>(generate: () => Promise<GeneratedIdentity>, callback: (generated: GeneratedIdentity) => Promise<T>): Promise<T> {
  const generated = await generate();
  try { return await callback(generated); }
  finally { generated.transferPassword.fill(0); }
}

async function withU8Keychain(run: ToolRunner, account: UserInfo<string>, observed: Record<string, unknown>, callback: (keychain: U8Keychain) => Promise<U8CaseResult>, passwordFactory: U8PasswordFactory): Promise<U8CaseResult> {
  const directory = await files.mkdtemp(join(account.homedir, "cairn-u8-"));
  const keychain = join(directory, "cairn-u8.keychain-db");
  const password = u8Password(passwordFactory);
  let callbackError: unknown;
  let result: U8CaseResult | undefined;
  let created = false;
  let searchListBeforeCreate = "";
  let searchListAfterCreate = "";
  try {
    await files.chmod(directory, 0o700);
    searchListBeforeCreate = await assertU8KeychainAbsent(run, keychain);
    const createResult = await runSecurityInput(run, ["create-keychain", "-p", password.toString("utf8"), keychain], true);
    if (createResult.code !== 0) throw new SigningRefusal("identity-import-failed", `U8 create-keychain exit code ${createResult.code}`);
    created = true;
    searchListAfterCreate = await assertU8KeychainAbsent(run, keychain);
    result = await callback({ directory, path: keychain, password, searchListBeforeCreate, searchListAfterCreate });
  } catch (error) { callbackError = error; }
  const cleanup = await cleanupU8Keychain(run, keychain, directory, password, created, { beforeCreate: searchListBeforeCreate, afterCreate: searchListAfterCreate });
  observed.searchList = cleanup.snapshots;
  if (cleanup.error !== undefined && result !== undefined) {
    return { outcome: "FAILED", evidence: { ...(result.evidence !== null && typeof result.evidence === "object" ? result.evidence : { observation: result.evidence }), cleanupFailure: u8CaseFailure(cleanup.error), searchList: cleanup.snapshots } };
  }
  throwU8Failure(callbackError, cleanup.error);
  if (result === undefined) throw new Error("U8 keychain callback returned no result");
  return { ...result, evidence: { ...(result.evidence !== null && typeof result.evidence === "object" ? result.evidence : { observation: result.evidence }), searchList: cleanup.snapshots } };
}

async function cleanupU8Keychain(run: ToolRunner, keychain: string, directory: string, password: Buffer, created: boolean, initial: Pick<U8SearchSnapshots, "beforeCreate" | "afterCreate">): Promise<{ readonly error?: unknown; readonly snapshots: U8SearchSnapshots }> {
  const errors: unknown[] = [];
  let beforeDelete = "";
  let afterDelete = "";
  if (created) {
    try { beforeDelete = await assertU8KeychainAbsent(run, keychain); }
    catch (caught) { errors.push(caught); }
    try {
      const deleted = await runSecurityInput(run, ["delete-keychain", keychain]);
      if (deleted.code !== 0) throw new SigningRefusal("signed-cleanup-failed", `U8 delete-keychain exit code ${deleted.code}`);
    } catch (caught) { errors.push(caught); }
    try { afterDelete = await assertU8KeychainAbsent(run, keychain); }
    catch (caught) { errors.push(caught); }
    if (initial.beforeCreate !== initial.afterCreate || initial.beforeCreate !== beforeDelete || initial.beforeCreate !== afterDelete) errors.push(new SigningRefusal("identity-query-failed", "U8 search-list changed around throwaway keychain"));
  }
  password.fill(0);
  try { await files.rm(directory, { recursive: true, force: true }); }
  catch (caught) { errors.push(caught); }
  const error = errors.length === 0 ? undefined : new Error(errors.map(u8CaseFailure).join("; "));
  return { ...(error === undefined ? {} : { error }), snapshots: { ...initial, beforeDelete, afterDelete } };
}

function throwU8Failure(callbackError: unknown, cleanupError: unknown): void {
  if (callbackError !== undefined && cleanupError !== undefined) throw new Error(`${u8CaseFailure(callbackError)}; cleanup failure: ${u8CaseFailure(cleanupError)}`);
  const failure = callbackError ?? cleanupError;
  if (failure === undefined) return;
  if (failure instanceof Error) throw failure;
  throw new Error(u8CaseFailure(failure));
}

function u8CaseFailure(error: unknown): string {
  return error instanceof SigningRefusal ? error.message : error instanceof Error ? error.message : "U8 case failed its independent check";
}

async function runU8Case(run: ToolRunner, account: UserInfo<string>, passwordFactory: U8PasswordFactory, callback: (keychain: U8Keychain, observed: Record<string, unknown>) => Promise<U8CaseResult>): Promise<U8CaseResult> {
  const observed: Record<string, unknown> = {};
  try {
    return await withU8Keychain(run, account, observed, async (keychain) => {
      try { return await callback(keychain, observed); }
      catch (error) { return { outcome: "FAILED", evidence: { ...observed, failure: u8CaseFailure(error) } }; }
    }, passwordFactory);
  } catch (error) {
    return { outcome: "FAILED", evidence: { ...observed, failure: u8CaseFailure(error) } };
  }
}

async function runU8PasswordCase(run: ToolRunner, account: UserInfo<string>, passwordFactory: U8PasswordFactory = defaultU8PasswordFactory): Promise<U8CaseResult> {
  return runU8Case(run, account, passwordFactory, async (keychain, observed) => {
      const name = `cairn u8 password ${randomUUID().replaceAll("-", "")}`;
      return withGeneratedIdentity(
        () => generateSigningIdentity(run, keychain.directory, name),
        async (generated) => {
          observed.importAttempt = generated.bundle;
          const observedImportRun: ToolRunner = async (request) => {
            const result = await run(request);
            if (request.program === HERDR_SIGNING_SECURITY_PROGRAM && request.arguments[0] === "-i") observed.importCode = result.code;
            return result;
          };
          await importGeneratedIdentity(observedImportRun, generated, keychain.path);
          const wrongPassword = u8Password(passwordFactory);
          let wrongCode: number | undefined;
          let refusal: SigningRefusal | undefined;
          let refusalStep = "set-key-partition-list";
          observed.controlAttempt = "correct-password set-key-partition-list";
          observed.control = "not-run";
          const observedRun: ToolRunner = async (request) => {
            const result = await run(request);
            if (request.program === HERDR_SIGNING_SECURITY_PROGRAM && request.arguments[0] === "-i" && String(request.input ?? "").includes("set-key-partition-list")) {
              if (wrongCode === undefined) wrongCode = result.code;
              else observed.controlResult = { code: result.code };
            }
            return result;
          };
          observed.wrongPasswordAttempt = "set-key-partition-list";
          try { await updateSigningKeyPartitions(observedRun, { hash: generated.hash, keychain: keychain.path }, generated.applicationLabel, name, wrongPassword); }
          catch (error) { if (error instanceof SigningRefusal) { refusal = error; refusalStep = wrongCode === undefined ? "read-back" : "set-key-partition-list"; } else throw error; }
          finally { wrongPassword.fill(0); }
          observed.wrongCode = wrongCode ?? null;
          observed.refusalStep = refusalStep;
          observed.refusal = refusal?.code ?? null;
          await updateSigningKeyPartitions(observedRun, { hash: generated.hash, keychain: keychain.path }, generated.applicationLabel, name, keychain.password);
          observed.control = "correct password succeeded";
          if (refusal === undefined) return { outcome: "FAILED", evidence: { wrongCode, refusal: null, refusalStep, control: observed.control, controlResult: observed.controlResult } };
          return { outcome: "SUCCEEDED", evidence: { wrongCode, refusal: refusal.code, refusalStep, control: observed.control, controlResult: observed.controlResult } };
        },
      );
    });
}

async function runU8LockedCase(run: ToolRunner, account: UserInfo<string>, passwordFactory: U8PasswordFactory = defaultU8PasswordFactory): Promise<U8CaseResult> {
  return runU8Case(run, account, passwordFactory, async (keychain, observed) => {
    const generated = await withGeneratedIdentity(
      () => generateSigningIdentity(run, keychain.directory, `cairn u8 locked ${randomUUID().replaceAll("-", "")}`),
      async (identity) => {
        await importGeneratedIdentity(run, identity, keychain.path);
        const statusReadCodes: number[] = [];
        observed.statusReadCodes = statusReadCodes;
        const observedStatusRun: ToolRunner = async (request) => {
          const result = await run(request);
          if (request.program === HERDR_SIGNING_OSASCRIPT_PROGRAM) statusReadCodes.push(result.code);
          return result;
        };
        const status = await readKeychainStatus(observedStatusRun, keychain.path);
        observed.unlockedBefore = status.unlocked;
        if (!status.unlocked) throw new Error("throwaway keychain was not unlocked before the race");
        observed.lockAttempt = keychain.path;
        const locked = await runSecurityInput(run, ["lock-keychain", keychain.path]);
        observed.lockCode = locked.code;
        if (locked.code !== 0) throw new Error(`lock-keychain exit code ${locked.code}`);
        const after = await readKeychainStatus(observedStatusRun, keychain.path);
        observed.unlockedAfter = after.unlocked;
        if (after.unlocked) throw new Error("locked status read still reported unlocked");
        return { outcome: "SUCCEEDED" as const, evidence: { unlockedBefore: status.unlocked, unlockedAfter: after.unlocked, statusReadCodes, lockCode: locked.code, refusal: null, note: "production requireOwnerUsable refuses a locked identity from this status" } };
      },
    );
    return generated;
  });
}

async function runU8MissingKeyCase(run: ToolRunner, account: UserInfo<string>, passwordFactory: U8PasswordFactory = defaultU8PasswordFactory): Promise<U8CaseResult> {
  return runU8Case(run, account, passwordFactory, async (keychain, observed) => withGeneratedIdentity(
    () => generateSigningIdentity(run, keychain.directory, `cairn u8 missing ${randomUUID().replaceAll("-", "")}`),
    async (generated) => {
      const certificate = join(generated.directory, "certificate.pem");
      observed.importAttempt = certificate;
      const imported = await runSecurityInput(run, ["import", certificate, "-k", keychain.path]);
      observed.importCode = imported.code;
      if (imported.code !== 0) throw new Error(`certificate-only import exit code ${imported.code}`);
      const listed = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-identity", "-p", "codesigning", keychain.path] });
      if (listed.code !== 0) throw new Error(`find-identity exit code ${listed.code}`);
      const listedRows = Number(listed.stdout.match(/^\s*(\d+) identities? found\s*$/m)?.[1] ?? -1);
      observed.listedRows = listedRows;
      const certificatePem = await createIdentityQueries(run).certificate({ hash: generated.hash, keychain: keychain.path });
      observed.certificateVisible = certificatePem.length > 0;
      if (listedRows !== 0) throw new Error("certificate-only import appeared as a signing identity");
      return { outcome: "SUCCEEDED", evidence: { listedRows, certificateVisible: certificatePem.length > 0, refusal: null, note: "discovery finds no identity; production refuses only by absence", identityOutput: listed.stdout } };
    },
  ));
}

async function runU8ExpiredCase(run: ToolRunner, account: UserInfo<string>, passwordFactory: U8PasswordFactory = defaultU8PasswordFactory): Promise<U8CaseResult> {
  return runU8Case(run, account, passwordFactory, async (keychain, observed) => withGeneratedIdentity(
    () => generateExpiredSigningIdentity(run, keychain.directory, `cairn u8 expired ${randomUUID().replaceAll("-", "")}`, passwordFactory),
    async (generated) => {
      await importGeneratedIdentity(run, generated, keychain.path);
      const listed = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["find-identity", "-p", "codesigning", keychain.path] });
      if (listed.code !== 0) throw new Error(`find-identity exit code ${listed.code}`);
      const listedRows = Number(listed.stdout.match(/^\s*(\d+) identities? found\s*$/m)?.[1] ?? -1);
      const status = listed.stdout.match(/\((CSSMERR_[A-Z0-9_]+)\)/)?.[1] ?? "none";
      observed.listedRows = listedRows;
      observed.status = status;
      let refusal: string | undefined;
      try { await validateIdentityCertificate({ hash: generated.hash, keychain: keychain.path }, createIdentityQueries(run), Date.now()); }
      catch (error) { if (error instanceof SigningRefusal) refusal = error.code; else throw error; }
      observed.refusal = refusal ?? null;
      if (refusal !== "identity-expired") throw new Error(`certificate validity produced ${refusal ?? "no refusal"}`);
      return { outcome: "SUCCEEDED", evidence: { listedRows, identityOutput: listed.stdout, status, refusal } };
    },
  ));
}

async function runU8Step(records: ProbeRecord[], run: ToolRunner, account: UserInfo<string>, passwordFactory: U8PasswordFactory): Promise<void> {
  const cases: Array<[string, () => Promise<U8CaseResult>]> = [
    ["U8 password rejection", () => runU8PasswordCase(run, account, passwordFactory)],
    ["U8 keychain locked between status read and use", () => runU8LockedCase(run, account, passwordFactory)],
    ["U8 missing private key", () => runU8MissingKeyCase(run, account, passwordFactory)],
    ["U8 expired certificate", () => runU8ExpiredCase(run, account, passwordFactory)],
  ];
  for (const [name, runCase] of cases) {
    const result = await runCase();
    records.push({ name, outcome: result.outcome, evidence: result.evidence });
  }
  records.push({ name: "U8 unexpected dialog", outcome: "SKIPPED", evidence: "No documented security or codesign switch prevents a child-process dialog; the kit does not provoke one." });
}

async function runTesterProbe(parsed: ReturnType<typeof parseProbeArguments>, account: UserInfo<string>, records: ProbeRecord[], run: ToolRunner, login: string, generated: GeneratedIdentity[], setPassword: (value: Buffer) => void, setDirectory: (value: string) => void, passwordFactory: U8PasswordFactory): Promise<number> {
  if (parsed.values["confirm-tester-login"] !== true) throw new Error("Pass --confirm-tester-login only while logged into the tester account. This probe imports three narrowly named keys into its existing login; keys remain for manual inspection. It never creates a keychain or changes trust/preferences.");
  await preflightLoginKeychain(run, login);
  if (await queryPublicCertificates(run, [login]) !== "empty") throw new SigningRefusal("tester-first-run-required", `${HERDR_SIGNING_IDENTITY_NAME} certificate already exists in ${login}`);
  const searchBefore = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["list-keychains", "-d", "user"] });
  const defaultBefore = await run({ program: HERDR_SIGNING_SECURITY_PROGRAM, arguments: ["default-keychain", "-d", "user"] });
  assert.equal(searchBefore.code, 0);
  assert.equal(defaultBefore.code, 0);
  const version = await run({ program: HERDR_SIGNING_OPENSSL_PROGRAM, arguments: ["version"] });
  records.push({ name: "U6 openssl version", outcome: version.code === 0 ? "SUCCEEDED" : "FAILED", evidence: version.stdout });
  const password = await readHiddenPassword();
  setPassword(password);
  const directory = await files.mkdtemp(join(account.homedir, "cairn-signing-probe-"));
  setDirectory(directory);
  await files.chmod(directory, 0o700);
  const suffix = randomUUID().replaceAll("-", "");
  const names = [`cairn probe decoy ${suffix}`, `cairn probe selected ${suffix}`, `cairn probe denied ${suffix}`];
  const partialName = `cairn probe partial ${suffix}`;
  await runPartialCertificateControl(records, run, login, directory, partialName, generated);
  for (const name of names) generated.push(await generateSigningIdentity(run, directory, name));
  const [decoy, selected, denied] = generated.slice(-3);
  assert.ok(decoy && selected && denied);
  await importGeneratedIdentity(run, decoy, login);
  await importGeneratedIdentity(run, selected, login);
  await importGeneratedIdentity(run, denied, login, "/usr/bin/false");
  const { decoyBefore, selectedBefore, deniedBefore } = await readKeyRecords(run, login, decoy, selected, denied);
  records.push({ name: "U4/U6 exact stdin imports and read-back", outcome: "SUCCEEDED", evidence: { decoyBefore, selectedBefore, deniedBefore } });
  await verifySelectedKeyPartitions(records, run, login, decoy, selected, denied, decoyBefore, selectedBefore, deniedBefore, names, password);
  const { allowed, blocked } = await runAuthorizationControl(records, run, directory, login, selected, denied, parsed.values["live-codesign"] === true);
  if (parsed.values.u8 === true) await runU8Step(records, run, account, passwordFactory);
  await verifyKeychainLists(records, run, searchBefore, defaultBefore);
  return allowed === "authorized" && blocked === "required" && records.every((record) => record.outcome === "SUCCEEDED") ? 0 : 1;
}

async function writeProbeResults(output: string, account: UserInfo<string>, records: ProbeRecord[], commands: RecordedCommand[], generated: GeneratedIdentity[], exitCode: number): Promise<void> {
  await files.writeFile(output, JSON.stringify({ username: account.username, productionAdmission: "unchanged; this file never enables operations", records, commands, importedKeys: generated.map((identity) => ({ hash: identity.hash, applicationLabel: identity.applicationLabel })), exitCode }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
}

export interface TesterProbeDependencies {
  readonly account: () => UserInfo<string> & TesterAccount;
  readonly probe: TesterFilesystemProbe;
  readonly createRunner: typeof createRecordingRunner;
  readonly passwordFactory?: U8PasswordFactory;
}

function describeTesterFailure(records: readonly ProbeRecord[]): string {
  const failed = records.find((record) => record.outcome === "FAILED");
  if (failed !== undefined) {
    const evidence = typeof failed.evidence === "string" ? failed.evidence : "see results file";
    return `FAILED ${failed.name}: ${evidence}`;
  }
  const unproven = records.find((record) => record.outcome !== "SUCCEEDED");
  return unproven === undefined ? "NOT PROVEN: authorization checks did not pass" : `NOT PROVEN: ${unproven.name} ${unproven.outcome}`;
}

export async function reportHerdrSigningTesterOutcome(args: string[], exitCode: number): Promise<void> {
  const parsed = parseProbeArguments(args);
  const output = parsed.values.output;
  assertAbsoluteOutput(output);
  const results = JSON.parse(await files.readFile(output, "utf8")) as { records: ProbeRecord[] };
  const description = exitCode === 0
    ? `${parsed.values["locked-preflight"] === true ? "locked preflight " : ""}SUCCEEDED`
    : describeTesterFailure(results.records);
  const stream = exitCode === 0 ? process.stdout : process.stderr;
  stream.write(`herdr-signing-tester: ${description}; results in ${output}\n`);
}

export async function runHerdrSigningTester(args: string[], dependencies: TesterProbeDependencies = {
  account: () => ({ ...userInfo(), platform: process.platform, euid: process.geteuid?.() }),
  probe: files.lstat,
  createRunner: createRecordingRunner,
}): Promise<number> {
  const parsed = parseProbeArguments(args);
  const output = parsed.values.output;
  const account = dependencies.account();
  // A refused account must never reach a child process or the login keychain.
  await assertTesterAccount(account, parsed.values, dependencies.probe);
  if (parsed.values.u8 === true && parsed.values["confirm-tester-login"] !== true) {
    throw new SigningRefusal("u8-flags-required", "--u8 requires --confirm-tester-login and --disposable-mac");
  }
  assertAbsoluteOutput(output);
  const records: ProbeRecord[] = [];
  const commands: RecordedCommand[] = [];
  const run = dependencies.createRunner(commands);
  const generated: GeneratedIdentity[] = [];
  let password: Buffer | undefined;
  let directory: string | undefined;
  let exitCode = 1;
  try {
    const login = await readLoginKeychainPath(run);
    if (!login.startsWith(join(account.homedir, "Library", "Keychains") + "/")) throw new Error("refusing a login keychain outside this tester account");
    records.push({ name: "account/login", outcome: "SUCCEEDED", evidence: { username: account.username, uid: account.uid, login, status: await readKeychainStatus(run, login) } });
    if (parsed.values["locked-preflight"] === true) {
      await runLockedPreflight(records, run, login, commands);
      exitCode = 0;
    } else {
      exitCode = await runTesterProbe(parsed, account, records, run, login, generated, (value) => { password = value; }, (value) => { directory = value; }, dependencies.passwordFactory ?? defaultU8PasswordFactory);
    }
  } catch (error) {
    const message = error instanceof SigningRefusal ? error.message : "Probe failed its independent check; inspect public records and command exit codes. No input or input-bearing tool stream is included.";
    records.push({ name: "probe", outcome: "FAILED", evidence: message });
  } finally {
    password?.fill(0);
    for (const identity of generated) identity.transferPassword.fill(0);
    if (directory !== undefined) {
      try { await files.rm(directory, { recursive: true }); }
      catch { records.push({ name: "private material cleanup", outcome: "FAILED", evidence: { directory } }); exitCode = 1; }
    }
    await writeProbeResults(output, account, records, commands, generated, exitCode);
  }
  return exitCode;
}
