import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adoptMode, memberResults, windowsPairEvidence } from "../../../ci/installed-product.mts";
import { adoptedUninstallProblems, launchdServicePath, legacyHerdrArguments, legacyMemberConfig, requireCredentialIdentity } from "../support/install-macos-adopt.mts";
import { admissionRetained } from "../support/install-revoke-evidence.mts";
import { requireAdoptionGatewayFixture } from "../support/install-windows.mts";

void test("member-adopt none keeps the default path", () => {
  assert.equal(adoptMode("none"), undefined);
});

void test("member-adopt running and stopped select adoption", () => {
  assert.equal(adoptMode("running"), "running");
  assert.equal(adoptMode("stopped"), "stopped");
});

void test("adoption pair requires a current retained admission receipt in the selected mode", () => {
  const build = "a".repeat(40);
  const machine = { platform: "macos", run: "17", attempt: "1", build, image: "mac-image", instance: "guest" };
  const env: NodeJS.ProcessEnv = { GITHUB_RUN_ID: machine.run, GITHUB_RUN_ATTEMPT: machine.attempt, CAIRN_INSTALL_BUILD: build,
    PAIR_WINDOWS_HOST_MEMBER_MACHINE: JSON.stringify(machine), PAIR_WINDOWS_HOST_MEMBER_RECEIPT: JSON.stringify({ ...machine, stage: "pair-windows-host", role: "member", outcome: "passed" }),
    PAIR_WINDOWS_HOST_CLEANUP: "true", PAIR_WINDOWS_HOST_PRODUCERS_PASSED: "true" };
  for (const mode of ["running", "stopped"] as const) {
    const selected = { ...env, CAIRN_MEMBER_ADOPT: mode };
    for (const [detail, expected] of [[`retained-${mode}`, "passed"], ["passed", "not tested"], ["failed", "failed"]] as const) {
      const evidence = windowsPairEvidence(detail, selected);
      assert.equal(memberResults({ ...selected, PAIR_WINDOWS_HOST_REVOKE: JSON.stringify(evidence) }).pairs[0]?.outcome, expected);
      assert.equal(memberResults({ ...selected, PAIR_WINDOWS_HOST_REVOKE: JSON.stringify({ ...evidence, run: "18" }) }).pairs[0]?.outcome, "not tested");
    }
  }
});

void test("retention rejects a replacement admission for the same member", () => {
  const secretHash = "b".repeat(64);
  const original = { nodeId: "member", secretHash, credentialGeneration: 1 };
  const registry = { version: 1, generation: 2, admitted: [original], revokedHashes: [] };
  assert.equal(admissionRetained(JSON.stringify(registry), "member", original), true);
  assert.equal(admissionRetained(JSON.stringify(registry), "another-member", original), false);
  assert.equal(admissionRetained(JSON.stringify({ ...registry, admitted: [], revokedHashes: [secretHash] }), "member", original), false);
  const replacement = { ...original, secretHash: "c".repeat(64), credentialGeneration: 2 };
  assert.equal(admissionRetained(JSON.stringify({ ...registry, admitted: [replacement], revokedHashes: [secretHash] }), "member", original), false);
  assert.equal(admissionRetained(JSON.stringify({ ...registry, admitted: [{ ...original, credentialGeneration: 2 }] }), "member", original), false);
  assert.equal(admissionRetained(JSON.stringify(registry), "member", undefined), false);
  assert.throws(() => admissionRetained("{}", "member", original));
});

void test("adoption uninstall reports altered plists and a truncated config backup", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-adopt-retained-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const plist = join(folder, "legacy.plist"), backup = join(folder, "config.backup"), legacyCredential = join(folder, "credential.json");
  const credential = { nodeId: "member", secret: "a".repeat(16) };
  const originals = [[plist, "<plist/>"], [backup, '{"daemon":{}}']] as const;
  for (const [path, text] of [...originals, [legacyCredential, JSON.stringify(credential)]]) await writeFile(path, text);
  const retained = new Map(originals.map(([path, text]) => [path, createHash("sha256").update(text).digest("hex")]));
  const member = { mode: "stopped" as const, domain: "gui/501", credential, legacyCredential, retained, herdrPid: undefined };
  const problems = () => adoptedUninstallProblems(member, "", credential.nodeId, () => Promise.resolve(undefined));
  assert.deepEqual(await problems(), []);
  await writeFile(plist, "<plist><dict/></plist>");
  await writeFile(backup, "");
  assert.deepEqual(await problems(), [`Retained file changed: ${plist}`, `Retained file changed: ${backup}`]);
});

void test("Windows adoption fixture runs its own model gateway", () => {
  const host = { nodeId: "host", gatewayKinds: ["claude"] };
  assert.doesNotThrow(() => requireAdoptionGatewayFixture(host, { modelGatewayMachine: "host" }));
  for (const modelGatewayMachine of [null, "another-host"]) assert.throws(() => requireAdoptionGatewayFixture(host, { modelGatewayMachine }), /Windows model gateway/u);
});

void test("legacy fixture drops host corpus paths and uses the direct Herdr server", () => {
  const installed = { daemon: { nodeId: "member" }, connector: { uplink: {} }, sidecar: {}, corpus: { authoringRoot: "/authoring", databasePath: "/corpus.db", canonicalNodeId: "host" } };
  const legacy = JSON.parse(legacyMemberConfig(JSON.stringify(installed), "/credential", "connector")) as { corpus?: unknown };
  assert.deepEqual(legacy.corpus, { canonicalNodeId: "host" });
  assert.deepEqual(legacyHerdrArguments(["/bin/herdr", "--session", "member", "server"], "member"), ["/bin/herdr", "--session", "member", "server"]);
});

void test("credential identity tolerates JSON reformatting and refuses a changed secret", () => {
  const identity = { nodeId: "member", secret: "a".repeat(16) };
  assert.doesNotThrow(() => requireCredentialIdentity(JSON.stringify({ secret: identity.secret, nodeId: identity.nodeId }, null, 2), identity));
  assert.throws(() => requireCredentialIdentity(JSON.stringify({ ...identity, secret: "b".repeat(16) }), identity), /identity changed/u);
});

void test("managed PATH comes from the service environment", async () => {
  const captured = await readFile(new URL("../../host-service/test/fixtures/launchd/connector-qualification.txt", import.meta.url), "utf8");
  const managedPath = "<NODE_BIN>:<ROOT>/shim:/usr/bin:/bin:/usr/sbin:/sbin";
  assert.equal(launchdServicePath(captured), managedPath);
  assert.equal(launchdServicePath(captured.replace(/\r?\n\t\tPATH => <NODE_BIN>:[^\r\n]*/u, "")), undefined);
});
