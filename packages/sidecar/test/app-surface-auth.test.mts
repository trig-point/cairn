import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withSharedPowerShell } from "@cairn/host-service";
import { appUserIdHeader, carriesSecret, createAppAuth, createStreamSecretRedactor, mintAppKey } from "../src/app-surface/auth.ts";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";

void test("app credentials share an app budget while revocation stays scoped and durable", (context) => withSharedPowerShell(async () => {
  const directory = await mkdtemp(join(tmpdir(), "app-auth-"));
  const state = join(directory, "private", "fleet");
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
  const client = (lastOctet: number) => ({
    socketIp: [127, 0, 0, 1].join("."), verifiedAppAccess: { connectingIp: [192, 0, 2, lastOctet].join(".") },
  });
  let reads = 0;
  const auth = createAppAuth({ ...store, getKey: (id) => { reads += 1; return store.getKey(id); } }, limits);
  const invalid = { ok: false, status: 401, code: "invalid_api_key" };
  const header = `Bearer ${first.key}`;
  const forged = header.slice(0, -2) + (header.endsWith("AA") ? "BB" : "AA");
  assert.deepEqual(auth.verify(forged, client(1), now), invalid);
  assert.deepEqual(auth.verify(`Bearer ${second.key}`, client(1), now), invalid);
  assert.equal(reads, 1);
  assert.deepEqual(auth.verify(header, client(2), now), invalid);
  for (let index = 0; index <= 4096; index += 1) {
    auth.verify(forged.replace(first.keyId, index.toString(16).padStart(32, "0")), { socketIp: [10, 0, index >> 8, index & 255].join(".") }, now);
  }
  assert.deepEqual(auth.verify(`Bearer ${second.key}`, client(3), now), { ok: true, appId, keyId: second.keyId });
  assert.deepEqual(auth.verify(`Bearer ${expired.key}`, client(4), now), invalid);
  const fresh = new Date(now.getTime() + limits.failures.milliseconds);
  assert.deepEqual(auth.verify(header, client(2), fresh), { ok: true, appId, keyId: first.keyId });
  assert.deepEqual(auth.verify(`Bearer ${second.key}`, client(5), fresh), { ok: false, status: 429, code: "rate_limited" });
  assert.equal(store.revokeKey("other", first.keyId, at), false);
  assert.equal(store.revokeKey(appId, first.keyId, at), true);
  store.close();
  assert.equal((await readFile(state + ".app-surface.sqlite")).includes(first.key), false);
  store = await openAppSurfaceStore(state);
  assert.equal(store.listKeys(appId).find(key => key.keyId === first.keyId)?.revokedAt, at);
  assert.deepEqual(createAppAuth(store, limits).verify(header, client(2), now), invalid);
  assert.equal(appUserIdHeader("a!"), "a!");
  for (const header of [undefined, [], "", "has space", "ends\n", "a".repeat(129)]) assert.equal(appUserIdHeader(header), null);
}));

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
