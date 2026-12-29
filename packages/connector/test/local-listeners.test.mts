import assert from "node:assert/strict";
import test from "node:test";
import { chmod, lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCorpusRelaySocketPath, resolveSelfRevokeSocketPath, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { prepareConnectorLocalListeners } from "../src/local-listeners.ts";
import { makePrivateFixtureDirectory, privateFixtureTest, setFixturePrivacy } from "./support/native-private-fixture.mts";

void privateFixtureTest("spawn startup diagnostics retain the credential failure", async () => {
  const root = await makePrivateFixtureDirectory("c2833-");
  const credentialPath = join(root, "key.json");
  const failures: unknown[] = [];
  await writeFile(credentialPath, "invalid-json", { mode: 0o600 });
  await setFixturePrivacy(credentialPath, "file", true);
  const startListeners = await prepareConnectorLocalListeners({
    stateRoot: root, credentialPath, secret: "private-test-secret",
    connector: { resumeInPane: () => Promise.reject(new Error("not-used")), resumeReady: () => false, gatewaysMoving: () => false, hostSaysMoving: () => false, relayCorpusRead: () => Promise.reject(new Error("not-used")), relayCorpusWrite: () => Promise.reject(new Error("not-used")), revokeSelf: () => Promise.reject(new Error("not-used")), relaySpawn: () => Promise.reject(new Error("not-used")), requestGitHubToken: () => Promise.reject(new Error("not-used")),
      readLaneAttempts: () => Promise.reject(new Error("not-used")) },
    onDiagnostic(_message, error) { failures.push(error); },
  });
  const listeners = await startListeners();
  try {
    assert.equal(failures.length, 1);
    assert.ok(failures[0] instanceof Error);
    assert.equal(failures[0].message, "spawn-relay-credential-invalid");
  } finally {
    await Promise.all([listeners.corpusRelayListener?.close(), listeners.selfRevokeListener?.close(), listeners.spawnRelayListener?.close()]);
    await rm(root, { recursive: true });
  }
});

void test("an unsafe original root disables spawn before other listeners normalize it", {
  skip: process.platform === "win32" ? "Named pipe listeners do not normalize POSIX directory modes" : false,
}, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const credentialPath = `${root}/key.json`;
  const diagnostics: { message: string; error: unknown }[] = [];
  await writeFile(credentialPath, JSON.stringify({ nodeId: "machine", secret: "private-test-secret" }), { mode: 0o600 });
  await chmod(root, 0o755);
  const startListeners = await prepareConnectorLocalListeners({
    stateRoot: root, credentialPath, secret: "private-test-secret",
    connector: {
      resumeInPane: () => Promise.reject(new Error("not-used")), resumeReady: () => false, gatewaysMoving: () => false, hostSaysMoving: () => false,
      relayCorpusRead: () => Promise.reject(new Error("not-used")),
      relayCorpusWrite: () => Promise.reject(new Error("not-used")),
      revokeSelf: () => Promise.reject(new Error("not-used")),
      relaySpawn: () => Promise.reject(new Error("not-used")), requestGitHubToken: () => Promise.reject(new Error("not-used")),
      readLaneAttempts: () => Promise.reject(new Error("not-used")),
    },
    onDiagnostic(message, error) { diagnostics.push({ message, error }); },
  });
  const listeners = await startListeners();
  try {
    assert.equal(listeners.spawnRelayListener, undefined);
    assert.ok(listeners.corpusRelayListener);
    assert.ok(listeners.selfRevokeListener);
    assert.equal((await lstat(root)).mode & 0o777, 0o700);
    assert.equal((await lstat(resolveCorpusRelaySocketPath(root))).isSocket(), true);
    assert.equal((await lstat(resolveSelfRevokeSocketPath(root))).isSocket(), true);
    await assert.rejects(lstat(resolveSpawnRelaySocketPath(root)), { code: "ENOENT" });
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]!.message, "Spawn relay unavailable");
    assert.ok(diagnostics[0]!.error instanceof Error);
    assert.equal(diagnostics[0]!.error.message, "spawn-relay-private-path-required");
  } finally {
    await Promise.all([listeners.corpusRelayListener?.close(), listeners.selfRevokeListener?.close(), listeners.spawnRelayListener?.close()]);
    await rm(root, { recursive: true });
  }
});
