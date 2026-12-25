import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { takePrivateRunLock } from "@cairn/host-service";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { ConfigPublicationError, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { ALLOWED_ORIGIN, UNTRUSTED_ORIGIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, VALID_TOKEN } from "./helpers.mts";
import { assertOwnerOnly, privateTempDirectory } from "./private-file-fixtures.mts";
import { readGeminiMode } from "../src/provider-settings.ts";

void test("the authenticated settings API saves and reloads one provider mode", async (context) => {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-providers-"));
  const configPath = join(root, "config.json");
  const settingsPath = join(root, "provider-modes.json");
  const lockPath = join(root, "install-lock.db");
  context.after(() => rm(root, { recursive: true, force: true }));
  const input = buildInstallConfig({ role: "host", nodeId: "fixture", browserOrigin: ALLOWED_ORIGIN, tunnelName: "fixture", environment: { HOME: root } });
  const admittedBytes = Buffer.from(JSON.stringify(input));
  await writeFile(configPath, admittedBytes, { mode: 0o600 });
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { providerSettingsPaths: { settingsPath, lockPath } });
  context.after(() => closeTestSidecar(handle));

  const url = `http://${handle.address.host}:${handle.address.port}/settings/providers`;
  const headers = { authorization: `Bearer ${VALID_TOKEN}` };
  const defaults = { claude: "cli", codex: "cli", muse: "cli", antigravity: "cli" };
  const read = async () => {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    return await response.json() as unknown;
  };
  const save = (mode: string, origin = ALLOWED_ORIGIN) => fetch(url, {
    method: "POST", headers: { ...headers, origin, "content-type": "application/json" },
    body: JSON.stringify({ provider: "codex", mode }),
  });

  assert.deepEqual(await read(), defaults);
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await save("api", UNTRUSTED_ORIGIN)).status, 403);
  assert.equal((await save("subscription")).status, 400);
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")), input);
  const saved = await save("api");
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ...defaults, codex: "api" });
  const savedBytes = await readFile(configPath);
  await context.test("a provider save preserves the bytes used by admission recovery", () => {
    assert.ok(savedBytes.equals(admittedBytes), "Provider saves must leave the deployed config byte-identical");
  });
  await context.test("the shared install lock refuses a provider save and preserves the stored mode", async () => {
    const attempt = await takePrivateRunLock(lockPath);
    assert.equal(attempt.kind, "held");
    try {
      const response = await save("cli");
      const status = response.status;
      await response.json();
      assert.deepEqual({ status, modes: await read(), config: await readFile(configPath) },
        { status: 409, modes: { ...defaults, codex: "api" }, config: savedBytes });
    } finally {
      attempt.lock.release();
    }
  });
  await assertOwnerOnly(settingsPath);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), { ...defaults, codex: "api" });
  assert.deepEqual(await read(), { ...defaults, codex: "api" });
  assert.equal((await save("cli")).status, 200);
  assert.deepEqual(await read(), defaults);
  await writeFile(settingsPath, '{"muse":"api"}');
  assert.deepEqual(await read(), { ...defaults, muse: "api" });
  await writeFile(settingsPath, '{"muse":"invalid"}');
  assert.equal((await fetch(url, { headers })).status, 503);
});

void test("a refused provider save keeps the prior modes and an unconfirmed one is reported as unconfirmed", async (context) => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const root = await privateTempDirectory(join(tmpdir(), "cairn-providers-publication-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const settingsPath = join(root, "provider-modes.json");
    await writeFile(settingsPath, '{"codex":"api"}', { mode: 0o600 });
    const writeOperations = { ...nodeConfigWriteOperations, async commitReplacing(source: string, target: string) {
      if (outcome === "unconfirmed") await nodeConfigWriteOperations.commitReplacing(source, target);
      throw new ConfigPublicationError(outcome, `${outcome}: move at ${target}`);
    } };
    const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { providerSettingsPaths: { settingsPath, lockPath: join(root, "install-lock.db"), writeOperations } });
    context.after(() => closeTestSidecar(handle));
    const response = await fetch(`http://${handle.address.host}:${handle.address.port}/settings/providers`, {
      method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}`, origin: ALLOWED_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ provider: "codex", mode: "cli" }),
    });
    assert.deepEqual([response.status, await response.json()],
      [503, { error: outcome === "confirmed-refused" ? "Provider settings not saved" : "Provider settings save unconfirmed" }]);
    if (outcome === "confirmed-refused") assert.equal(await readFile(settingsPath, "utf8"), '{"codex":"api"}');
  }
});

void test("each publication attempt is announced and the Gemini mode is read back from the file", async (context) => {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-providers-gemini-"));
  const settingsPath = join(root, "provider-modes.json");
  context.after(() => rm(root, { recursive: true, force: true }));
  const unreadable: unknown[] = [];
  const read = () => readGeminiMode(settingsPath, error => unreadable.push(error));
  const announced: string[] = [];
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), { providerSettingsPaths: {
    settingsPath, lockPath: join(root, "install-lock.db"), writeOperations: nodeConfigWriteOperations, onSaved: () => announced.push(read()) } });
  context.after(() => closeTestSidecar(handle));
  assert.equal(read(), "cli");
  const saved = await fetch(`http://${handle.address.host}:${handle.address.port}/settings/providers`, {
    method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}`, origin: ALLOWED_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ provider: "antigravity", mode: "api" }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(announced, ["api"]);
  assert.equal(unreadable.length, 0);
  await writeFile(settingsPath, '{"antigravity":"gateway"}');
  assert.equal(read(), "unreadable");
  assert.equal(unreadable.length, 1);
});
