import assert from "node:assert/strict";
import { SetupCancelled } from "../src/setup-types.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { createHash, X509Certificate } from "node:crypto";
import * as files from "node:fs/promises";
import { readFileSync } from "node:fs";
import { darwinPrivateTempDirectory, darwinSigningFiles } from "../../../test-support/darwin-file-fixtures.mts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import { signingFixtureTools } from "./helpers/signing-tools.mts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { HERDR_SIGNING_CODESIGN_PROGRAM, HERDR_SIGNING_OPENSSL_PROGRAM, HERDR_SIGNING_OSASCRIPT_PROGRAM, HERDR_SIGNING_SECURITY_PROGRAM } from "@cairn/contract/config";
import { generateSigningIdentity } from "../src/herdr-signing/create-identity.ts";
import { type ToolRequest, type ToolResult } from "../src/herdr-signing/mac-tools.ts";
import { signHerdr, runSignHerdrCommand, describeSigningOutcome, type SignHerdrOptions } from "../src/herdr-signing/sign-herdr.ts";
import { authorizeIdentity, createIdentityQueries, discoverSigningIdentities, type KeyAuthorization } from "../src/herdr-signing/discovery.ts";
import { securityToken } from "../src/herdr-signing/password.ts";
import { signingState } from "../src/herdr-signing/state.ts";
import { manualSigningSteps, RESTART_NOTICE, SigningInterrupted, SigningRefusal } from "../src/herdr-signing/refusal.ts";
import { PRODUCTION_SIGNING_ADMISSION, type SigningAdmission } from "../src/herdr-signing/admission.ts";
import { fakeLoginKeychain } from "./helpers/login-keychain.mts";

const admitted: SigningAdmission = { discovery: true, adoption: true, partialQuery: true, transport: true, import: true, partition: true, entitlements: true };
const completePrivateAttributes = readFileSync(new URL("./fixtures/herdr-signing/main-mac-private-key.txt", import.meta.url), "utf8").split(/^access:/m)[0]!;
const ok: ToolResult = { code: 0, stdout: "", stderr: "" };
function rendezvous() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function sandbox() {
  const root = await files.realpath(await darwinPrivateTempDirectory(join(tmpdir(), "cairn-signing-test-")));
  const uid = process.platform === "win32" ? 501 : (await import("node:os")).userInfo().uid;
  const signingFiles = { ...files, ...darwinSigningFiles };
  const target = join(root, "herdr with spaces");
  const login = join(root, "login");
  const other = join(root, "other keychain");
  await files.writeFile(target, "upgrade-one", { mode: 0o755 });
  await files.writeFile(login, "fixture");
  await files.writeFile(other, "fixture");
  const generated = await generateSigningIdentity(signingFixtureTools(), root);
  const pem = await files.readFile(join(generated.directory, "certificate.pem"), "utf8");
  generated.transferPassword.fill(0);
  await files.rm(generated.directory, { recursive: true });
  let hash = generated.hash;
  let certificate = pem;
  let label = generated.applicationLabel;
  let authorization: KeyAuthorization = "authorized";
  let partial: "empty" | "incomplete" | "unproven" = "empty";
  let hasIdentity = true;
  let team = "not set";
  let flags = "2";
  let entitlements: unknown = null;
  let partitions = ["original:"];
  let signedRequirement = false;
  let signingFailed = false;
  let verificationFailed = false;
  let partitionCode = 0;
  let partitionUnchanged = false;
  let importCode = 0;
  let discardEntitlements = false;
  let hook: ((request: ToolRequest) => Promise<ToolResult | undefined> | ToolResult | undefined) | undefined;
  const calls: ToolRequest[] = [];
  const statuses = new Map([[login, 7], [other, 7]]);
  const listing = () => `Matching identities\n${hasIdentity ? `  1) ${hash} "herdr local code signing" (CSSMERR_TP_NOT_TRUSTED)\n  1 identities found` : "  0 identities found"}\n\nValid identities only\n  0 valid identities found\n`;
  const realRun = signingFixtureTools();
  const runInteractive = async (request: ToolRequest): Promise<ToolResult> => {
    const command = String(request.input).replaceAll("\\\\", "\\");
    if (command.startsWith("import")) {
      const bundle = command.match(/^import "([^"]+)"/)?.[1];
      assert.ok(bundle);
      certificate = await files.readFile(join(bundle, "..", "certificate.pem"), "utf8");
      const cert = new X509Certificate(certificate);
      hash = cert.fingerprint.replaceAll(":", "").toUpperCase();
      label = (await import("node:crypto")).createHash("sha1").update(cert.publicKey.export({ type: "pkcs1", format: "der" })).digest("hex");
      hasIdentity = importCode === 0;
      return { code: importCode, stdout: "discarded fake echo", stderr: "discarded fake echo" };
    }
    if (partitionCode === 0 && !partitionUnchanged) partitions = ["apple-tool:", "apple:"];
    return { code: partitionCode, stdout: "discarded fake echo", stderr: "discarded fake echo" };
  };
  const runSecurity = (request: ToolRequest): Promise<ToolResult | undefined> => {
    if (request.arguments[0] === "list-keychains") return Promise.resolve({ ...ok, stdout: JSON.stringify(login) + "\n" + JSON.stringify(other) });
    if (request.arguments[0] === "login-keychain") return Promise.resolve(fakeLoginKeychain(request, JSON.stringify(login)));
    if (request.arguments[0] === "find-identity") return Promise.resolve({ ...ok, stdout: request.arguments.at(-1) === login ? listing() : "Matching identities\n  0 identities found\n" });
    if (request.arguments[0] === "verify-cert") return Promise.resolve(ok);
    if (request.arguments[0] === "dump-keychain") return Promise.resolve({ ...ok, stdout: completePrivateAttributes.replace("1234567890abcdef1234567890abcdef12345678", label).replace('<blob>="fixture"', '<blob>="herdr local code signing"') + (request.arguments.includes("-a") ? "access: 0 entries\n" : "") });
    if (request.arguments[0] === "-i") return runInteractive(request);
    return Promise.resolve(undefined);
  };
  const runCodesign = async (request: ToolRequest): Promise<ToolResult | undefined> => {
    if (request.arguments[0] === "-dv") return { ...ok, stderr: `Identifier=herdr\nCodeDirectory v=20400 size=123 flags=0x${flags}(none)\nTeamIdentifier=${team}\n` };
    if (request.arguments.includes("--entitlements")) return { ...ok, stdout: entitlements === null ? "" : "<plist>fixture</plist>" };
    if (request.arguments[0] === "-d") return { ...ok, stdout: signedRequirement ? `designated => identifier herdr and certificate leaf = H"${hash.toLowerCase()}"\n` : "designated => cdhash H\"adhoc\"\n" };
    if (request.arguments[0] === "--force") {
      if (signingFailed) return { ...ok, code: 1 };
      assert.ok(request.arguments.includes("--preserve-metadata=entitlements"));
      assert.equal(request.arguments[2], hash);
      assert.equal(request.arguments[4], login);
      await files.appendFile(request.arguments.at(-1)!, "-signed");
      signedRequirement = true;
      if (discardEntitlements) entitlements = null;
      return ok;
    }
    if (request.arguments.includes("-R")) return { ...ok, code: signedRequirement && !verificationFailed ? 0 : 1 };
    if (request.arguments[0] === "--verify") return { ...ok, code: signedRequirement && verificationFailed ? 1 : 0 };
    return undefined;
  };
  const run = async (request: ToolRequest): Promise<ToolResult> => {
    calls.push(request);
    if (request.arguments[0] === "login-keychain" && request.arguments.includes("-d")) return fakeLoginKeychain(request, JSON.stringify(login));
    const override = await hook?.(request);
    if (override !== undefined) return override;
    if (request.program === HERDR_SIGNING_OSASCRIPT_PROGRAM) return { ...ok, stdout: JSON.stringify({ status: statuses.get(request.arguments.at(-1)!) }) };
    if (request.program === HERDR_SIGNING_OPENSSL_PROGRAM) return realRun(request);
    if (request.program === "/usr/bin/plutil") return { ...ok, stdout: JSON.stringify(entitlements) };
    let result: ToolResult | undefined;
    if (request.program === HERDR_SIGNING_SECURITY_PROGRAM) result = await runSecurity(request);
    if (request.program === HERDR_SIGNING_CODESIGN_PROGRAM) result = await runCodesign(request);
    if (result !== undefined) return result;
    throw new Error(`Unexpected fake tool: ${request.program} ${request.arguments.join(" ")}`);
  };
  const options: SignHerdrOptions = {
    herdrProgram: target, platform: "darwin", account: { uid, effectiveUid: uid, home: root }, stateDirectory: join(root, "state"), admission: admitted, run, files: signingFiles,
    queries: { authorize: () => Promise.resolve(authorization), certificate: () => Promise.resolve(certificate), partial: () => Promise.resolve(partial) },
    keyRecord: () => Promise.resolve({ applicationLabel: label, partitions }), password: () => Promise.resolve(Buffer.from(["dummy", " 密码", " '\"\\"].join(""))),
  };
  return {
    root, target, login, other, calls, statuses, options, run,
    set: (values: { identity?: boolean; authorization?: KeyAuthorization; partial?: typeof partial; team?: string; flags?: string; entitlements?: unknown; signed?: boolean; signingFailed?: boolean; verificationFailed?: boolean; partitionCode?: number; partitionUnchanged?: boolean; importCode?: number; discardEntitlements?: boolean; hook?: typeof hook }) => {
      if (values.identity !== undefined) hasIdentity = values.identity;
      if (values.authorization !== undefined) authorization = values.authorization;
      if (values.partial !== undefined) partial = values.partial;
      if (values.team !== undefined) team = values.team;
      if (values.flags !== undefined) flags = values.flags;
      if ("entitlements" in values) entitlements = values.entitlements;
      if (values.signed !== undefined) signedRequirement = values.signed;
      if (values.signingFailed !== undefined) signingFailed = values.signingFailed;
      if (values.verificationFailed !== undefined) verificationFailed = values.verificationFailed;
      if (values.partitionCode !== undefined) partitionCode = values.partitionCode;
      if (values.partitionUnchanged !== undefined) partitionUnchanged = values.partitionUnchanged;
      if (values.importCode !== undefined) importCode = values.importCode;
      if (values.discardEntitlements !== undefined) discardEntitlements = values.discardEntitlements;
      if (values.hook !== undefined) hook = values.hook;
    },
    cleanup: () => files.rm(root, { recursive: true, force: true }),
  };
}

void test("full command refuses locked login before signature inspection or identity discovery", async () => {
  const fixture = await sandbox();
  fixture.statuses.set(fixture.login, 2);
  try {
    for (const admission of [PRODUCTION_SIGNING_ADMISSION, { ...PRODUCTION_SIGNING_ADMISSION, discovery: false }]) {
      fixture.calls.length = 0;
      const lines: string[] = [];
      const code = await runSignHerdrCommand(["--herdr", fixture.target], line => lines.push(line),
        options => signHerdr({ ...fixture.options, ...options, admission }));
      assert.deepEqual(fixture.calls.map(request => [request.program, request.arguments[0]]), [
        [HERDR_SIGNING_SECURITY_PROGRAM, "login-keychain"],
        [HERDR_SIGNING_OSASCRIPT_PROGRAM, "-l"],
      ]);
      assert.equal(code, 1);
      assert.equal(lines[0]?.split("\n")[0], `login-keychain-locked ${fixture.login}`);
      assert.match(lines.join("\n"), /Open Keychain Access and manually unlock/);
      assert.equal(await files.readFile(fixture.target, "utf8"), "upgrade-one");
      assert.deepEqual(await files.readdir(fixture.options.stateDirectory!), ["acquire.db"]);
    }
  } finally { await fixture.cleanup(); }
});

void test("T3/T4/T5 adoption signs the explicit resolved path, repeats after upgrade and preserves one rollback", { skip: fileSymlinkSkip }, async () => {
  const fixture = await sandbox();
  try {
    const link = join(fixture.root, "service-link");
    await files.symlink(fixture.target, link);
    const first = await signHerdr({ ...fixture.options, herdrProgram: link });
    assert.equal(first.status, "signed");
    assert.equal(first.target, fixture.target);
    assert.equal(await files.readFile(fixture.target, "utf8"), "upgrade-one-signed");
    assert.equal(await files.readFile(fixture.target + ".pre-sign", "utf8"), "upgrade-one");
    assert.equal((await darwinSigningFiles.stat(fixture.target)).mode & 0o777, 0o755);
    assert.ok(describeSigningOutcome(first).endsWith(RESTART_NOTICE));
    await files.writeFile(fixture.target, "upgrade-two");
    fixture.set({ signed: false });
    assert.equal((await signHerdr(fixture.options)).status, "signed");
    assert.equal(await files.readFile(fixture.target + ".pre-sign", "utf8"), "upgrade-two");
    const callsBefore = fixture.calls.length;
    assert.equal((await signHerdr(fixture.options)).status, "already-signed");
    assert.equal(fixture.calls.slice(callsBefore).some((call) => call.arguments[0] === "--force"), false);
    assert.equal(fixture.calls.some((call) => call.arguments[0] === "-i"), false);
    const statusIndices = fixture.calls.map((call, index) => call.program === HERDR_SIGNING_OSASCRIPT_PROGRAM ? index : -1).filter((index) => index >= 0);
    const firstEnumeration = fixture.calls.findIndex((call) => call.arguments[0] === "find-identity");
    assert.ok(statusIndices[0]! < firstEnumeration && statusIndices[1]! < firstEnumeration);
  } finally { await fixture.cleanup(); }
});

void test("T1 creation imports once into discovered login using secret stdin and independently reads back", async () => {
  const fixture = await sandbox();
  fixture.set({ identity: false });
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const input = rendezvous();
  const password = Promise.withResolvers<Buffer>();
  const machine = rendezvous();
  const resume = rendezvous();
  let pending: ReturnType<typeof signHerdr> | undefined;
  fixture.set({ hook: async request => {
    if (request.arguments[0] === "login-keychain") clock.step(2_100);
    if (request.program === HERDR_SIGNING_OPENSSL_PROGRAM && request.arguments[0] === "req") {
      machine.resolve(); await resume.promise;
    }
    return undefined;
  } });
  try {
    pending = signHerdr({ ...fixture.options, clock, progress: { isTerminal: true, write: text => progress.push(text) },
      password: () => { input.resolve(); return password.promise; } });
    await input.promise;
    assert.match(progress.join(""), /checking herdr signing \(2s\)/u);
    assert.match(progress.join(""), /checking signing identity \(2s\)/u);
    assert.equal(clock.pendingTimers(), 0);
    const quiet = progress.join("");
    clock.step(2_100);
    assert.equal(progress.join(""), quiet);
    const secret = await fixture.options.password!();
    password.resolve(secret);
    await machine.promise;
    clock.step(2_100);
    assert.match(progress.join(""), /creating signing identity \(2s\)/u);
    resume.resolve();
    const outcome = await pending;
    assert.equal(clock.pendingTimers(), 0);
    assert.ok(secret.every(byte => byte === 0));
    assert.equal(outcome.origin, "created-login");
    assert.deepEqual(fixture.calls.find((call) => call.arguments[0] === "login-keychain")?.arguments, ["login-keychain"]);
    const writes = fixture.calls.filter((call) => call.arguments[0] === "-i");
    assert.equal(writes.length, 2);
    assert.ok(String(writes[0]?.input).startsWith("import"));
    assert.ok(String(writes[1]?.input).startsWith("set-key-partition-list -l"));
    assert.ok(String(writes[1]?.input).includes('-t private -s -S apple-tool:,apple:'));
    assert.ok(writes.every((call) => call.secret === true && String(call.input).includes(securityToken(fixture.login))));
    const noInputs = fixture.calls.map((call) => ({ program: call.program, arguments: call.arguments, secret: call.secret }));
    assert.equal(JSON.stringify(noInputs).includes("密码"), false);
    assert.equal(JSON.stringify(outcome).includes("密码"), false);
    assert.equal((await signHerdr(fixture.options)).origin, "adopted-existing");
    assert.equal(fixture.calls.filter((call) => call.arguments[0] === "-i").length, 2);
  } finally { password.resolve(Buffer.alloc(0)); resume.resolve(); await pending?.catch(() => undefined); await fixture.cleanup(); }
});

void test("creation uses the production selected-key reader when no reader is injected", async () => {
  const fixture = await sandbox();
  fixture.set({ identity: false, hook: async request => {
    if (request.arguments[0] !== "dump-keychain") return undefined;
    const certificate = new X509Certificate(await fixture.options.queries!.certificate({ hash: "fixture", keychain: fixture.login }));
    const label = createHash("sha1").update(certificate.publicKey.export({ type: "pkcs1", format: "der" })).digest("hex");
    const attributes = completePrivateAttributes.replace("1234567890abcdef1234567890abcdef12345678", label).replace('<blob>="fixture"', '<blob>="herdr local code signing"');
    const updated = fixture.calls.some(call => String(call.input).startsWith("set-key-partition-list"));
    return { ...ok, stdout: attributes + (request.arguments.includes("-a") ? `access: 1 entries\n    entry 0:\n        authorizations (1): partition_id\n        don't-require-password\n        description: ${updated ? "apple-tool:,apple:" : "apple-tool:"}\n        applications: <null>\n` : "") };
  } });
  try {
    const { keyRecord: injected, ...options } = fixture.options;
    assert.ok(injected);
    assert.equal((await signHerdr(options)).origin, "created-login");
    assert.equal(fixture.calls.filter(request => request.arguments[0] === "-i").length, 2);
    assert.equal((await signHerdr(options)).origin, "adopted-existing");
    assert.equal(fixture.calls.filter(request => request.arguments[0] === "-i").length, 2);
  } finally { await fixture.cleanup(); }
});

for (const code of [51, 1]) {
  void test(`T1 rejected/failed partition ${code} retains the marker and requires discard`, async () => {
    const fixture = await sandbox();
    fixture.set({ identity: false, partitionCode: code });
    const marker = signingState(fixture.options.stateDirectory!).creationMarker;
    const clock = new SteppedAdmissionClock();
    const progress: string[] = [];
    try {
      await assert.rejects(signHerdr({ ...fixture.options, clock, progress: { isTerminal: true, write: text => progress.push(text) } }), (error: unknown) => {
        assert.ok(error instanceof SigningRefusal);
        assert.equal(error.code, code === 51 ? "keychain-password-rejected" : "identity-access-setup-failed");
        assert.ok(error.changes?.includes(marker));
        assert.equal(error.message.includes("密码"), false);
        assert.match(error.changes!, /Imported SHA-1=.*Key access may have changed/);
        return true;
      });
      assert.equal(clock.pendingTimers(), 0);
      const stopped = progress.join("");
      clock.step(2_100);
      assert.equal(progress.join(""), stopped);
      const pending = await files.readFile(marker, "utf8");
      assert.equal(pending.includes("密码"), false);
      const writes = fixture.calls.filter((call) => call.arguments[0] === "-i").length;
      const lines: string[] = [];
      assert.equal(await runSignHerdrCommand(["--herdr", fixture.target], line => lines.push(line),
        options => signHerdr({ ...fixture.options, ...options })), 1);
      assert.match(lines.join("\n"), /--discard-pending/);
      assert.equal(fixture.calls.filter((call) => call.arguments[0] === "-i").length, writes);
    } finally { await fixture.cleanup(); }
  });
}

void test("signing reports cancellation phase and committed state", async () => {
  for (const [phase, exit, expected] of [
    ["password", 130, /password prompt: SIGINT[\s\S]*keychains unchanged/],
    ["import", 143, /PKCS12 import: SIGTERM[\s\S]*Import may have changed/],
    ["early", 143, /checking herdr signing: SIGTERM/],
    ["authorize", 143, /signing herdr: SIGTERM/],
    ["prepared", 143, /signing herdr: SIGTERM[\s\S]*Published rollback=.*Wrote ownership record=/],
    ["committed", 143, /^signed .*\n[\s\S]*rollback=.*[\s\S]*completion: SIGTERM/m],
    ["access", 1, /identity-key-authorization-required access read-back[\s\S]*--discard-pending[\s\S]*Imported SHA-1=.*Code-signing trust verified/],
    ["cleanup", 1, /signed-cleanup-failed creation cleanup[\s\S]*--discard-pending[\s\S]*Imported SHA-1=/],
  ] as const) {
    const fixture = await sandbox();
    const output: string[] = [];
    let trusted = false;
    let terminal = "";
    const caller = new AbortController();
    try {
      fixture.set({ identity: phase === "authorize", authorization: phase === "access" ? "required" : "authorized",
        hook: request => {
          if (phase === "early" && request.arguments[0] === "login-keychain") process.emit("SIGTERM");
          if (phase === "authorize" && request.arguments[0] === "find-certificate") {
            caller.abort(new SigningInterrupted("SIGTERM"));
            return ok;
          }
          if (String(request.input).startsWith("import")) {
            assert.match(output.join("\n"), /macOS dialog may appear while importing/);
            if (phase === "import") process.emit("SIGTERM");
          }
          if (request.arguments[0] === "verify-cert") return { ...ok, code: trusted ? 0 : 1 };
          if (request.arguments[0] === "add-trusted-cert") {
            assert.match(output.join("\n"), /macOS dialog may appear to approve trust/);
            trusted = true;
            return ok;
          }
          return undefined;
        },
      });
      const port = fixture.options.files!;
      const marker = signingState(fixture.options.stateDirectory!).creationMarker;
      const code = await runSignHerdrCommand(["--herdr", fixture.target], line => {
        if (/macOS/.test(line)) assert.ok(terminal.endsWith("\n"));
        output.push(line);
      }, options => signHerdr({
        ...fixture.options, ...options,
        queries: phase === "authorize" ? createIdentityQueries(async request => {
          const result = await fixture.run(request);
          caller.signal.throwIfAborted();
          return result;
        }) : phase !== "cleanup" ? fixture.options.queries! : { ...fixture.options.queries!, authorize: async () => {
          await files.unlink(marker);
          await files.mkdir(marker);
          return "authorized";
        } },
        password: phase === "password" ? () => Promise.reject(new SetupCancelled()) : fixture.options.password!,
        files: { ...port, rename: async (source, destination) => {
          await port.rename(source, destination);
          if (phase === "prepared" && destination === signingState(fixture.options.stateDirectory!).swapMarker) process.emit("SIGTERM");
          if (phase === "committed" && destination === fixture.target) process.emit("SIGTERM");
        } },
      }), { signal: caller.signal, progress: { isTerminal: true, write: text => { terminal += text; } } });
      assert.equal(code, exit, output.join("\n"));
      assert.match(output.join("\n"), expected);
      assert.equal(await files.readFile(fixture.target, "utf8"), phase === "committed" ? "upgrade-one-signed" : "upgrade-one");
      if (phase === "prepared") assert.equal(await files.readFile(fixture.target + ".pre-sign", "utf8"), "upgrade-one");
    } finally { await fixture.cleanup(); }
  }
});

for (const scenario of ["unauthorized", "missing-key", "unproven-key", "partial-certificate", "partial-unknown", "expired", "future", "metadata", "team", "flags", "entitlement-error", "signature-error", "locking-race", "no-terminal", "malformed-identities", "ambiguous", "absent-login", "offlist-login", "readonly-login"]) {
  void test(`decision-table refusal ${scenario} preserves binary and has manual recovery`, async () => {
    const fixture = await sandbox();
    let options = fixture.options;
    let expected = "";
    switch (scenario) {
      case "unauthorized": fixture.set({ authorization: "required" }); expected = "identity-key-authorization-required"; break;
      case "missing-key": fixture.set({ authorization: "missing" }); expected = "identity-key-missing"; break;
      case "unproven-key": fixture.set({ authorization: "unproven" }); expected = "identity-adoption-not-admitted"; break;
      case "partial-certificate": fixture.set({ identity: false, partial: "incomplete" }); expected = "identity-fragment"; break;
      case "partial-unknown": fixture.set({ identity: false, partial: "unproven" }); expected = "identity-creation-not-admitted"; break;
      case "expired": options = { ...options, now: () => Date.UTC(2100, 0, 1) }; expected = "identity-expired"; break;
      case "future": options = { ...options, now: () => Date.UTC(2000, 0, 1) }; expected = "identity-not-yet-valid"; break;
      case "metadata": options = { ...options, queries: { ...options.queries!, certificate: () => Promise.resolve("malformed") } }; expected = "identity-metadata-unusable"; break;
      case "team": fixture.set({ team: "VENDOR" }); expected = "herdr-has-developer-signature"; break;
      case "flags": fixture.set({ flags: "10000" }); expected = "herdr-signature-unsupported"; break;
      case "entitlement-error": fixture.set({ hook: (request) => request.arguments.includes("--entitlements") ? { ...ok, code: 1 } : undefined }); expected = "herdr-signature-unsupported"; break;
      case "signature-error": fixture.set({ verificationFailed: true }); expected = "signature-check-failed"; break;
      case "locking-race": fixture.set({ hook: (request) => request.arguments[0] === "--force" ? { ...ok, code: 1 } : undefined }); expected = "identity-signing-unusable"; break;
      case "no-terminal": fixture.set({ identity: false }); options = { ...options, password: () => Promise.reject(new SigningRefusal("keychain-password-required")) }; expected = "keychain-password-required"; break;
      case "malformed-identities": fixture.set({ hook: (request) => request.arguments[0] === "find-identity" ? ok : undefined }); expected = "identity-query-failed"; break;
      case "ambiguous": fixture.set({ hook: (request) => request.arguments[0] === "find-identity" && request.arguments.at(-1) === fixture.other ? { ...ok, stdout: 'Matching identities\n  1) ' + 'a'.repeat(40) + ' "herdr local code signing"\n  1 identities found\n' } : undefined }); expected = "identity-ambiguous"; break;
      case "absent-login": fixture.set({ identity: false, hook: (request) => request.arguments[0] === "login-keychain" ? fakeLoginKeychain(request, "") : undefined }); expected = "login-keychain-unusable"; break;
      case "offlist-login": fixture.set({ identity: false, hook: (request) => request.arguments[0] === "login-keychain" ? fakeLoginKeychain(request, '"/off/list"') : undefined }); expected = "login-keychain-unusable"; break;
      case "readonly-login": fixture.set({ identity: false, hook: (request) => request.program === HERDR_SIGNING_OSASCRIPT_PROGRAM && fixture.calls.some((call) => call.arguments[0] === "login-keychain") ? { ...ok, stdout: '{"status":3}' } : undefined }); expected = "login-keychain-unusable"; break;
    }
    try {
      await assert.rejects(signHerdr(options), (error: unknown) => { assert.ok(error instanceof SigningRefusal); assert.equal(error.code, expected); assert.ok(manualSigningSteps(error.code).length > 20); return true; });
      assert.equal(await files.readFile(fixture.target, "utf8"), "upgrade-one");
      assert.equal(fixture.calls.some((call) => call.arguments[0] === "-i"), false);
      if (!["signature-error", "locking-race"].includes(scenario)) assert.equal(fixture.calls.some((call) => call.arguments[0] === "--force"), false);
    } finally { await fixture.cleanup(); }
  });
}

void test("locked/unknown keychains are not enumerated; zero plus hidden state never creates; one visible identity adopts with warning", async () => {
  const fixture = await sandbox();
  fixture.statuses.set(fixture.other, 2);
  try {
    const result = await signHerdr(fixture.options);
    assert.match(result.warning!, /duplicate identity may be hidden/);
    assert.equal(fixture.calls.some((call) => call.arguments[0] === "find-identity" && call.arguments.at(-1) === fixture.other), false);
    fixture.set({ identity: false });
    await assert.rejects(signHerdr(fixture.options), /identity-discovery-incomplete/);
    fixture.statuses.delete(fixture.other);
    await assert.rejects(signHerdr(fixture.options), /identity-discovery-incomplete/);
    assert.equal(fixture.calls.some((call) => call.arguments[0] === "-i"), false);
    await assert.rejects(authorizeIdentity({ hash: "a".repeat(40), keychain: fixture.login }, { ...fixture.options.queries!, authorize: () => Promise.resolve("required") }, admitted), /identity-key-authorization-required/);
    await assert.rejects(discoverSigningIdentities(fixture.run, { ...admitted, discovery: false }), /identity-discovery-not-admitted/);
  } finally { await fixture.cleanup(); }
});

void test("overlapping signers refuse busy at a controlled sign event without touching active files", async () => {
  const fixture = await sandbox();
  const reached = rendezvous();
  const resume = rendezvous();
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const abort = new AbortController();
  let first: ReturnType<typeof signHerdr> | undefined;
  fixture.set({ hook: async (request) => { if (request.arguments[0] === "--force") { reached.resolve(); await resume.promise; } return undefined; } });
  try {
    first = signHerdr({ ...fixture.options, clock, signal: abort.signal, progress: { isTerminal: true, write: text => progress.push(text) } });
    await reached.promise;
    clock.step(2_100);
    assert.match(progress.join(""), /signing herdr \(2s\)/u);
    abort.abort(new SigningInterrupted("SIGTERM"));
    assert.equal(clock.pendingTimers(), 0);
    const stopped = progress.join("");
    clock.step(2_100);
    assert.equal(progress.join(""), stopped);
    const marker = signingState(fixture.options.stateDirectory!).swapMarker;
    const recorded = await files.readFile(marker, "utf8");
    const calls = fixture.calls.length;
    await assert.rejects(signHerdr(fixture.options), /signing-busy/);
    assert.equal(await files.readFile(marker, "utf8"), recorded);
    assert.equal(fixture.calls.length, calls);
    resume.resolve();
    await assert.rejects(first, /signing-interrupted signing herdr: SIGTERM/);
    assert.equal(await files.readFile(fixture.target, "utf8"), "upgrade-one");
  } finally { resume.resolve(); await first?.catch(() => undefined); await fixture.cleanup(); }
});

for (const scenario of ["target", "rollback", "entitlements"]) {
  void test(`target update and foreign rollback symlink prevent swap; entitlement changes fail verification (${scenario})`, { skip: scenario === "rollback" ? fileSymlinkSkip : false }, async () => {
    const fixture = await sandbox();
    try {
      if (scenario === "rollback") await files.symlink(fixture.login, fixture.target + ".pre-sign");
      if (scenario === "target") fixture.set({ hook: async (request) => { if (request.arguments[0] === "--force") await files.writeFile(fixture.target, "external-update"); return undefined; } });
      if (scenario === "entitlements") fixture.set({ entitlements: { allow: true }, discardEntitlements: true });
      await assert.rejects(signHerdr(fixture.options), new RegExp(scenario === "target" ? "binary-changed-during-signing" : scenario === "rollback" ? "rollback-preparation-failed" : "signature-check-failed"));
      assert.equal(await files.readFile(fixture.target, "utf8"), scenario === "target" ? "external-update" : "upgrade-one");
    } finally { await fixture.cleanup(); }
  });
}

void test("unsupported platform, relative/missing paths, root and foreign ownership refuse before tools", async () => {
  const fixture = await sandbox();
  try {
    await assert.rejects(signHerdr({ ...fixture.options, platform: "linux" }), /unsupported-platform/);
    await assert.rejects(signHerdr({ ...fixture.options, herdrProgram: "relative" }), /herdr-path-required/);
    await assert.rejects(signHerdr({ ...fixture.options, herdrProgram: join(fixture.root, "absent") }), /herdr-path-unusable/);
    await assert.rejects(signHerdr({ ...fixture.options, account: { uid: 0, effectiveUid: 0, home: fixture.root } }), /signing-account-unusable/);
    await assert.rejects(signHerdr({ ...fixture.options, account: { uid: fixture.options.account!.uid + 1, effectiveUid: fixture.options.account!.uid + 1, home: fixture.root } }), /signing-account-unusable/);
    assert.equal(fixture.calls.length, 0);
  } finally { await fixture.cleanup(); }
});

for (const failure of ["swap-cleanup", "lock-release", "lock-release-signal"] as const) {
  void test(`a newly created identity is kept when signed bytes are installed before ${failure} fails`, async () => {
    const fixture = await sandbox();
    fixture.set({ identity: false });
    const state = signingState(fixture.options.stateDirectory!);
    const lines: string[] = [];
    let injected = false;
    try {
      const port = {
        ...fixture.options.files!,
        unlink: async (path: Parameters<typeof files.unlink>[0]) => {
          if (failure === "swap-cleanup" && path === state.swapMarker) {
            injected = true;
            throw new Error("controlled swap-marker cleanup failure");
          }
          await files.unlink(path);
        },
        rename: async (...argumentsList: Parameters<typeof files.rename>) => {
          await files.rename(...argumentsList);
          if (failure !== "swap-cleanup" && argumentsList[1] === fixture.target) {
            await files.writeFile(join(state.lock, "controlled-leftover"), "fixture");
            injected = true;
            if (failure === "lock-release-signal") process.emit("SIGTERM");
          }
        },
      };
      const code = await runSignHerdrCommand(["--herdr", fixture.target], line => lines.push(line),
        options => signHerdr({ ...fixture.options, ...options, files: port }));
      assert.equal(injected, true);
      assert.equal(code, failure === "lock-release-signal" ? 143 : 1);
      assert.equal(await files.readFile(fixture.target, "utf8"), "upgrade-one-signed");
      const listed = await discoverSigningIdentities(fixture.run, admitted);
      assert.equal(listed.identities.length, 1);
      const identity = listed.identities[0]!;
      const output = lines.join("\n");
      assert.match(output, /signed-cleanup-failed.*signed file installed/);
      assert.ok(output.includes(`target=${fixture.target}`) && output.includes(`rollback=${fixture.target}.pre-sign`));
      assert.ok(output.includes(`Identity now signs herdr: SHA-1=${identity.hash} keychain=${identity.keychain}`));
      assert.match(output, /Keep this certificate and its matching private key/);
      assert.doesNotMatch(output, /To remove it|Delete that certificate|unchanged/);
    } finally { await fixture.cleanup(); }
  });
}

void test("T1 zero-exit partition update with unchanged read-back refuses and retains its marker", async () => {
  const fixture = await sandbox();
  fixture.set({ identity: false, partitionUnchanged: true });
  try {
    await assert.rejects(signHerdr(fixture.options), /identity-access-setup-failed.*partition read-back disagrees/);
    assert.equal(fixture.calls.filter(call => call.arguments[0] === "-i").length, 2);
    const pending: unknown = JSON.parse(await files.readFile(signingState(fixture.options.stateDirectory!).creationMarker, "utf8"));
    assert.ok(pending !== null && typeof pending === "object" && "phase" in pending);
    assert.equal(pending.phase, "import/access-pending");
  } finally { await fixture.cleanup(); }
});
