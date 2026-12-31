import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appUserIdHeader, carriesSecret, createAppAuth, createStreamSecretRedactor, mintAppKey } from "../src/app-surface/auth.ts";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";

void test("app credentials share an app budget while revocation stays scoped and durable", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "app-auth-"));
  const state = join(directory, "fleet");
  let store = await openAppSurfaceStore(state);
  context.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const now = new Date("2026-12-30T12:00:00Z");
  const at = now.toISOString();
  const appId = "app";
  store.addDefinition({ appId, definitionVersion: 1, grantVersion: 1, definitionJson: "{}", createdAt: at, updatedAt: at });
  const first = mintAppKey(store, appId, "first", now);
  const second = mintAppKey(store, appId, "second", now);
  const expired = mintAppKey(store, appId, "expired", now, now);
  assert(first && second && expired);
  const limits = { failures: { max: 1, milliseconds: 60_000 }, requests: { max: 1, milliseconds: 60_000 } };
  const client = (ip: string) => ({ socketIp: "127.0.0.1", verifiedAppAccess: { connectingIp: ip } });
  const auth = createAppAuth(store, limits);
  const invalid = { ok: false, status: 401, code: "invalid_api_key" };
  const header = `Bearer ${first.key}`;
  assert.deepEqual(auth.verify(undefined, client("192.0.2.1"), now), invalid);
  assert.deepEqual(auth.verify(`Bearer ${expired.key}`, client("192.0.2.1"), now), invalid);
  const forged = header.slice(0, -2) + (header.endsWith("AA") ? "BB" : "AA");
  assert.deepEqual(auth.verify(forged, client("192.0.2.1"), now), invalid);
  assert.deepEqual(auth.verify(header, client("192.0.2.1"), now), invalid);
  assert.deepEqual(auth.verify(header, client("192.0.2.2"), now), { ok: true, appId, keyId: first.keyId });
  assert.deepEqual(auth.verify(`Bearer ${second.key}`, client("192.0.2.2"), now), { ok: false, status: 429, code: "rate_limited" });
  assert.equal(store.revokeKey("other", first.keyId, at), false);
  assert.equal(store.revokeKey(appId, first.keyId, at), true);
  store.close();
  assert.equal((await readFile(state + ".app-surface.sqlite")).includes(first.key), false);
  store = await openAppSurfaceStore(state);
  assert.equal(store.listKeys(appId).find(key => key.keyId === first.keyId)?.revokedAt, at);
  assert.deepEqual(createAppAuth(store, limits).verify(header, client("192.0.2.2"), now), invalid);
  assert.equal(appUserIdHeader("a!"), "a!");
  for (const header of [undefined, [], "", "has space", "ends\n", "a".repeat(129)]) assert.equal(appUserIdHeader(header), null);
});

void test("stream redaction covers every split in scoped and worker secrets and flushes plain text", () => {
  const prefix = ["hwapp", "v1", ""].join("_");
  const workerSecret = "worker secret/with punctuation";
  const extraSecrets = ["", workerSecret];
  for (const token of [prefix + "abc", workerSecret]) {
    assert.equal(carriesSecret(token, extraSecrets), true);
    for (let split = 1; split < token.length; split += 1) {
      const redactor = createStreamSecretRedactor(extraSecrets);
      const output = redactor.push("start " + token.slice(0, split)) + redactor.push(token.slice(split)) +
        redactor.push(" end " + prefix) + redactor.flush();
      assert.equal(output, "start [REDACTED] end " + prefix);
    }
  }
  const redactor = createStreamSecretRedactor(["abc", "cde"]);
  assert.equal(redactor.push("ab") + redactor.push("cde!") + redactor.flush(), "[REDACTED]!");
  assert.equal(carriesSecret(prefix, extraSecrets), false);
});
