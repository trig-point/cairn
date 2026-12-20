import assert from "node:assert/strict";
import * as files from "node:fs/promises";
import { access, copyFile, chmod, readFile, writeFile } from "node:fs/promises";
import { randomBytes, X509Certificate } from "node:crypto";
import { dirname, join } from "node:path";
import { createMacToolRunner, type ToolRunner } from "../../src/herdr-signing/mac-tools.ts";
import { securityToken } from "../../src/herdr-signing/password.ts";
import { runSignHerdrCommand, signHerdr } from "../../src/herdr-signing/sign-herdr.ts";
import { discardPending } from "../../src/herdr-signing/discard.ts";
import { generateSigningIdentity, importGeneratedIdentity } from "../../src/herdr-signing/create-identity.ts";
import { signingState } from "../../src/herdr-signing/state.ts";
import { userInfo } from "node:os";
import { HERDR_SIGNING_IDENTITY_NAME } from "@cairn/contract/config";
import { createIdentityQueries, readIdentityKeyRecord } from "../../src/herdr-signing/discovery.ts";

const [root, phase, mode = String(process.pid)] = process.argv.slice(2);
assert.ok(root !== undefined && root.startsWith("/private/tmp/cairn-sign-recover-") && dirname(root) === "/private/tmp");
const login = join(root, "isolated.keychain-db");
const target = join(root, "herdr");
const trust = join(root, "trust.plist");
const partition = join(root, "partition");
const native = createMacToolRunner();
const security = (args: string[], input?: string) => native({ program: "/usr/bin/security", arguments: args, ...(input === undefined ? {} : { input, secret: true }) });
const passwordFile = join(root, "fixture-password");

async function checkpoint(name: string): Promise<void> {
  if (phase !== name) return;
  process.send?.(name);
  await new Promise(() => { process.on("message", () => undefined); });
}

if (["discard", "decoy", "ambiguous", "key-only"].every(mode => phase !== mode)) {
  const password = randomBytes(32).toString("hex");
  await writeFile(passwordFile, password, { flag: "wx", mode: 0o600 });
  assert.equal((await security(["-i"], `create-keychain -p ${securityToken(password)} ${securityToken(login)}\n`)).code, 0);
  await copyFile("/usr/bin/true", target);
  await chmod(target, 0o755);
}
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const keychainQueries = createIdentityQueries(request => run(request));
let signedHash: string | undefined;
const run: ToolRunner = async request => {
  if (request.program === "/usr/bin/openssl") return native(request);
  if (request.program === "/usr/bin/osascript") {
    if (request.arguments[3]?.includes("SecTrustSettingsCreateExternalRepresentation")) {
      if (mode === "residual-trust") return ok("0");
      return native(mode === "trust-file" ? { ...request, arguments: [...request.arguments, trust] } : request);
    }
    assert.equal(request.arguments[3]?.includes("SecItemDelete") ? request.arguments[4] : request.arguments.at(-1), login);
    if (request.arguments[3]?.includes("SecItemCopyMatching") && !request.arguments[3].includes("kSecAttrKeyClassPrivate")) return ok('{"names":[]}');
    return native(request);
  }
  if (request.program === "/usr/bin/codesign") return runCodesign(request);
  if (request.program === "/bin/ps") {
    return native({ ...request, arguments: ["-ww", "-p", /^\d+$/.test(mode) ? `${process.pid},${mode}` : String(process.pid), "-o", "uid=,pid=,comm="] });
  }
  return runKeychain(request);
};

function runCodesign(request: Parameters<ToolRunner>[0]) {
  const [verb] = request.arguments;
  if (phase === "discard") return native(request);
  if (verb === "--force") { signedHash = request.arguments[2]; return ok(); }
  if (request.arguments.includes("-R")) return { ...ok(), code: signedHash === undefined ? 1 : 0 };
  if (verb === "-d" && signedHash !== undefined) return ok(`designated => identifier herdr and certificate leaf = H"${signedHash}"\n`);
  return native(request);
}

function withPssCertificate(output: string): string {
  const fence = (word: string) => ["-----", word, " CERTIFICATE", "-----"].join("");
  const blocks = output.match(new RegExp(`${fence("BEGIN")}[\\s\\S]*?${fence("END")}`, "g"))!;
  const [first, second] = blocks.map(pem => new X509Certificate(pem));
  const [leaf, other] = first!.subject.includes("Cairn unrelated") ? [second!, first!] : [first!, second!];
  const der = Buffer.from(leaf.publicKey.export({ type: "spki", format: "der" }));
  const oid = Buffer.from("06092a864886f70d0101010500", "hex");
  const index = der.indexOf(oid);
  assert.ok(index >= 0);
  der.set(Buffer.from("06092a864886f70d01010a3000", "hex"), index);
  const offset = other.raw.indexOf(other.publicKey.export({ type: "spki", format: "der" }));
  assert.ok(offset >= 0);
  const raw = Buffer.from(other.raw);
  raw.set(der, offset);
  assert.equal(new X509Certificate(raw).publicKey.asymmetricKeyType, "rsa-pss");
  return output.replace(other.toString().trim(), new X509Certificate(raw).toString().trim());
}

async function injectedInventory(request: Parameters<ToolRunner>[0]) {
  const [verb] = request.arguments;
  if (verb === "dump-keychain" && mode === "blank") return ok();
  if (verb === "dump-keychain" && mode === "partial") {
    const records = (await native(request)).stdout.split(/(?=^keychain:)/m);
    return ok(records.filter(record => !record.includes(HERDR_SIGNING_IDENTITY_NAME)).join(""));
  }
  if (verb === "find-certificate" && mode === "pss") return ok(withPssCertificate((await native(request)).stdout));
  return undefined;
}

async function runKeychain(request: Parameters<ToolRunner>[0]) {
  const [verb] = request.arguments;
  assert.equal(request.program, "/usr/bin/security");
  if (verb === "list-keychains" || verb === "login-keychain") return ok(JSON.stringify(login));
  if (verb === "add-trusted-cert") {
    const result = await native({ ...request, arguments: [...request.arguments.slice(0, -1), "-o", trust, request.arguments.at(-1)!] });
    await checkpoint("trust");
    return result;
  }
  if (verb === "verify-cert") {
    assert.ok(request.arguments.includes(login));
    const installed = await access(trust).then(() => true, () => false);
    return installed ? native({ ...request, arguments: [...request.arguments, "-r", request.arguments.at(-1)!] }) : { ...ok(), code: 1 };
  }
  const injected = await injectedInventory(request);
  if (injected !== undefined) return injected;
  if (verb === "delete-identity" || verb === "delete-certificate") {
    assert.equal(request.arguments.at(-1), login);
    // The fixture's trust lives in trust.plist, so -t must never reach the user trust domain.
    assert.equal(request.arguments.includes("-t"), mode === "trust-file");
    return native({ ...request, arguments: request.arguments.filter(argument => argument !== "-t") });
  }
  assert.ok(["-i", "dump-keychain", "find-identity", "find-certificate"].includes(verb!));
  const operation = String(request.input).split(" ", 1)[0];
  if (verb === "-i") {
    assert.ok(String(request.input).includes(securityToken(login)));
    assert.ok(operation === "import" || operation === "set-key-partition-list");
    if (operation === "import") await checkpoint("before-import");
  } else assert.equal(request.arguments.at(-1), login);
  const result = await native(request);
  if (verb === "-i" && operation === "set-key-partition-list" && result.code === 0) {
    await writeFile(partition, "apple-tool:, apple:", { mode: 0o600 });
  }
  if (verb === "-i") await checkpoint(operation === "import" ? "after-import" : "partition");
  return result;
}

const state = signingState(join(root, "state"));
if (phase === "discard") {
  process.exitCode = await runSignHerdrCommand(["--discard-pending"], console.log, undefined, {},
    (print, signal) => discardPending(state, run, userInfo().uid, line => {
      print(line);
      if (mode === "interrupt" && line.startsWith("Removed certificate")) process.emit("SIGINT");
    }, signal));
} else if (phase === "decoy" || phase === "ambiguous") {
  const decoy = await generateSigningIdentity(native, root, phase === "decoy" ? "Cairn unrelated fixture" : undefined);
  if (phase === "decoy") await importGeneratedIdentity(native, decoy, login);
  else assert.equal((await security(["add-certificates", "-k", login, join(decoy.directory, "certificate.pem")])).code, 0);
  decoy.transferPassword.fill(0);
  console.log(decoy.hash);
} else if (phase === "key-only") {
  const marker = JSON.parse(await readFile(state.creationMarker, "utf8")) as { hash: string };
  assert.equal((await security(["delete-certificate", "-Z", marker.hash, login])).code, 0);
} else {
  process.exitCode = await runSignHerdrCommand(["--herdr", target], console.log, options => signHerdr({
    ...options, stateDirectory: state.directory, run, password: () => readFile(passwordFile),
    queries: { ...keychainQueries, authorize: () => Promise.resolve("authorized") },
    keyRecord: async identity => ({
      ...await readIdentityKeyRecord(run, identity, selected => keychainQueries.certificate(selected)),
      partitions: await access(partition).then(() => ["apple-tool:", "apple:"], () => []),
    }),
    files: { ...files,
      rename: async (source, destination) => {
        await files.rename(source, destination);
        if (destination === target) await checkpoint("swap-installed");
      },
    },
  }));
}
process.disconnect?.();
