import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { GATEWAY_KEY_PLACEHOLDER_PREFIX, gatewayKeyName } from "@cairn/contract/fleet";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { createCliproxyClientKeys } from "../src/cliproxy-client-keys.ts";
import { CLIPROXY_CLIENT_KEYS_PATH, CLIPROXY_HELPER_FAILURE, CliproxyInvalidWriteReceipt, type CliproxyManagement } from "../src/cliproxy-management.ts";

const secret = () => randomBytes(32).toString("base64url");
const etag = (revision: number) => `"${revision.toString(16).padStart(64, "0")}"`;
type Owner = Readonly<{ nodeId: string; fingerprint: string }>;
type WriteFault = "conflict" | "409" | "conflict-unreadable" | "lost-before" | "lost-after" | "lost-unreadable" | "late" | "late-drop"
  | "failed-readback" | "dropped-foreign" | "false-success" | "invalid" | "invalid-unreadable" | "invalid-etag";
const signal = () => AbortSignal.timeout(10_000);

function proxy(faults: WriteFault[] = []) {
  const placeholder = GATEWAY_KEY_PLACEHOLDER_PREFIX + secret();
  const foreign = secret();
  const concurrent = secret();
  let stored = [placeholder, foreign];
  let revision = 1;
  let missingEtag = false;
  let failNextRead = false;
  let late: string[] | undefined;
  const calls: string[] = [];
  const owned: Owner[] = [];
  const manage: CliproxyManagement = (request, deadline) => {
    assert.ok(deadline instanceof AbortSignal);
    assert.equal(request.path, CLIPROXY_CLIENT_KEYS_PATH);
    calls.push(request.method);
    if (request.method === "GET") {
      if (failNextRead) return Promise.reject(new Error(stored.join(" ")));
      return Promise.resolve({ status: 200, body: JSON.stringify(stored), ...(missingEtag ? {} : { etag: etag(revision) }) });
    }
    if (late !== undefined) { stored = late; late = undefined; revision += 1; }
    if (request.ifMatch !== etag(revision)) return Promise.resolve({ status: 412, body: "" });
    const fault = faults.shift();
    if (fault === "conflict" || fault === "409" || fault === "conflict-unreadable") {
      failNextRead = fault === "conflict-unreadable";
      stored = [...new Set([...stored, concurrent])];
      revision += 1;
      return Promise.resolve({ status: fault === "409" ? 409 : 412, body: "" });
    }
    if (fault === "late" || fault === "late-drop") {
      late = (request.body as string[]).filter(key => fault !== "late-drop" || key !== foreign);
      return Promise.reject(new Error(CLIPROXY_HELPER_FAILURE));
    }
    if (fault === "lost-before") return Promise.reject(new Error(CLIPROXY_HELPER_FAILURE));
    if (fault !== "false-success") stored = [...request.body as string[]];
    if (fault === "failed-readback" || fault === "invalid-unreadable" || fault === "lost-unreadable") failNextRead = true;
    if (fault === "dropped-foreign") stored = stored.filter(key => key !== foreign);
    revision += 1;
    if (fault === "lost-after" || fault === "lost-unreadable") return Promise.reject(new Error(CLIPROXY_HELPER_FAILURE));
    if (fault === "invalid-etag") return Promise.reject(new CliproxyInvalidWriteReceipt());
    const body = fault === "invalid" || fault === "invalid-unreadable" ? "{}" : '{"status":"ok"}';
    return Promise.resolve({ status: 200, etag: etag(revision), body });
  };
  return { admin: createCliproxyClientKeys(manage), other: createCliproxyClientKeys(manage), owned, calls, placeholder, foreign, concurrent,
    remember: (entry: Owner) => { calls.push("RECORD"); owned.push(entry); return Promise.resolve(); },
    fingerprints: () => stored.map(machineSecretHash),
    noEtag: () => { missingEtag = true; },
  };
}

void test("client key mint records ownership first and remove preserves foreign keys and the placeholder", async () => {
  const { admin, owned, calls, remember, placeholder, foreign, fingerprints } = proxy();
  const minted = await admin.mint("alpha", remember, signal());
  assert.equal(minted.fingerprint, machineSecretHash(minted.key));
  assert.deepEqual(calls, ["GET", "RECORD", "PUT", "GET"]);
  await admin.ensure({ nodeId: "alpha", fingerprint: minted.fingerprint }, minted.key, signal());
  assert.deepEqual(calls, ["GET", "RECORD", "PUT", "GET", "GET"]);
  const listing = await admin.list(owned, signal());
  assert.equal(JSON.stringify(listing).includes(minted.key), false);
  assert.deepEqual(listing, {
    keys: [{ nodeId: "alpha", fingerprint: minted.fingerprint, name: gatewayKeyName("alpha", minted.fingerprint) }],
    foreign: [machineSecretHash(foreign)],
  });
  const retainedKey = "cairn-gw-" + randomBytes(24).toString("hex");
  const retained = { nodeId: "bravo", fingerprint: machineSecretHash(retainedKey) };
  await admin.ensure(retained, retainedKey, signal());
  assert.equal(fingerprints().includes(retained.fingerprint), true);
  await admin.remove([...owned, retained], signal());
  assert.deepEqual(fingerprints(), [placeholder, foreign].map(machineSecretHash));
  assert.deepEqual(await admin.list(owned, signal()), { keys: [], foreign: [machineSecretHash(foreign)] });
});

void test("client list retries a stale If-Match once with a fresh list", async () => {
  const { admin, calls, remember, fingerprints, concurrent } = proxy(["conflict"]);
  const minted = await admin.mint("alpha", remember, signal());
  assert.deepEqual(calls, ["GET", "RECORD", "PUT", "GET", "PUT", "GET"]);
  assert.ok(fingerprints().includes(machineSecretHash(concurrent)));
  assert.ok(fingerprints().includes(minted.fingerprint));
  const busy = proxy(["conflict", "conflict", "conflict"]);
  await assert.rejects(busy.admin.mint("alpha", busy.remember, signal()), /HTTP 412/u);
  assert.equal(busy.calls.filter(call => call === "PUT").length, 2);
});

void test("client list reads back a lost reply before deciding whether to retry", async () => {
  for (const fault of ["lost-before", "lost-after"] as const) {
    const { admin, calls, remember, fingerprints } = proxy([fault]);
    const minted = await admin.mint("alpha", remember, signal());
    assert.deepEqual(calls, fault === "lost-before"
      ? ["GET", "RECORD", "PUT", "GET", "PUT", "GET"] : ["GET", "RECORD", "PUT", "GET"]);
    assert.ok(fingerprints().includes(minted.fingerprint));
  }
});

void test("client list refuses missing ETags or an unconfirmed write without leaking a key", async () => {
  const missing = proxy();
  missing.noEtag();
  await assert.rejects(missing.admin.mint("alpha", missing.remember, signal()), /has no ETag/u);
  assert.deepEqual(missing.calls, ["GET"]);
  for (const fault of ["failed-readback", "dropped-foreign", "false-success"] as const) {
    const { admin, calls, remember } = proxy([fault]);
    let canary = "";
    const safeFailure = await admin.mint("alpha", (entry, key) => { canary = key; return remember(entry); }, signal()).then(
      () => false, (error: unknown) => canary.length > 0 && error instanceof Error && !String(error.stack).includes(canary));
    assert.equal(safeFailure, true);
    assert.deepEqual(calls, ["GET", "RECORD", "PUT", "GET"]);
  }
});

void test("client list cannot delete the placeholder or mint before ownership is saved", async () => {
  const { admin, calls, placeholder } = proxy();
  await assert.rejects(admin.remove([], signal()), /ownership is missing/u);
  await assert.rejects(admin.remove([{ nodeId: "alpha", fingerprint: machineSecretHash(placeholder) }], signal()), /placeholder cannot be removed/u);
  const safeFailure = await admin.mint("alpha", (_, key) => Promise.reject(new Error(key)), signal()).then(
    () => false, (error: unknown) => error instanceof Error && error.message === "CLIProxyAPI client key ownership could not be saved.");
  assert.equal(safeFailure, true);
  assert.deepEqual(calls, ["GET", "GET"]);
});

void test("client list confirms a late write after the retry returns 412", async () => {
  const { admin, calls, remember, fingerprints, placeholder, foreign } = proxy(["late"]);
  const { fingerprint } = await admin.mint("alpha", remember, signal());
  assert.deepEqual(calls, ["GET", "RECORD", "PUT", "GET", "PUT", "GET"]);
  assert.deepEqual(fingerprints(), [machineSecretHash(placeholder), machineSecretHash(foreign), fingerprint]);

  const dropped = proxy(["late-drop"]);
  await assert.rejects(dropped.admin.mint("alpha", dropped.remember, signal()), /did not preserve/u);
});

void test("client list accepts intact readback after an invalid 200 receipt", async () => {
  for (const fault of ["invalid", "invalid-etag"] as const) {
    const { admin, calls, remember, fingerprints } = proxy([fault]);
    const { fingerprint } = await admin.mint("alpha", remember, signal());
    assert.deepEqual(calls, ["GET", "RECORD", "PUT", "GET"]);
    assert.ok(fingerprints().includes(fingerprint));
  }
});

void test("client list retains the write error when its confirmation read fails", async () => {
  const conflict = proxy(["conflict", "conflict-unreadable"]);
  await assert.rejects(conflict.admin.mint("alpha", conflict.remember, signal()), /HTTP 412/u);
  assert.deepEqual(conflict.calls, ["GET", "RECORD", "PUT", "GET", "PUT", "GET"]);

  const invalid = proxy(["invalid-unreadable"]);
  await assert.rejects(invalid.admin.mint("alpha", invalid.remember, signal()), /receipt is invalid/u);
  assert.deepEqual(invalid.calls, ["GET", "RECORD", "PUT", "GET"]);

  const lost = proxy(["lost-unreadable"]);
  await assert.rejects(lost.admin.mint("alpha", lost.remember, signal()), /write outcome is unknown/u);
  assert.deepEqual(lost.calls, ["GET", "RECORD", "PUT", "GET"]);
});

void test("client list retries HTTP 409 once from the latest snapshot", async () => {
  const recovered = proxy(["409"]);
  await recovered.admin.mint("alpha", recovered.remember, signal());
  assert.ok(recovered.fingerprints().includes(machineSecretHash(recovered.concurrent)));
  assert.deepEqual(recovered.calls, ["GET", "RECORD", "PUT", "GET", "PUT", "GET"]);

  const busy = proxy(["409", "409", "409"]);
  await assert.rejects(busy.admin.mint("alpha", busy.remember, signal()), /HTTP 409/u);
  assert.deepEqual(busy.calls, ["GET", "RECORD", "PUT", "GET", "PUT", "GET"]);
});

void test("a removal answers with the list it verified, classified against every owner", async () => {
  const { admin, calls, placeholder, foreign } = proxy();
  const keptKey = secret();
  const removedKey = secret();
  const kept = { nodeId: "alpha", fingerprint: machineSecretHash(keptKey) };
  const removed = { nodeId: "bravo", fingerprint: machineSecretHash(removedKey) };
  await admin.ensure(kept, keptKey, signal());
  await admin.ensure(removed, removedKey, signal());
  await admin.list([kept, removed], signal());
  calls.length = 0;
  const after = await admin.remove([removed], signal(), [kept, removed]);
  assert.deepEqual(after, {
    keys: [{ ...kept, name: gatewayKeyName("alpha", kept.fingerprint) }],
    foreign: [machineSecretHash(foreign)],
  });
  assert.equal(JSON.stringify(after).includes(keptKey), false);
  let probed = "";
  assert.equal(await admin.checkPlaceholder(key => { probed = key; return Promise.resolve(true); }, signal()), true);
  assert.equal(probed, placeholder);
  assert.deepEqual(calls, ["PUT", "GET"]);
});

void test("a removal reads the list again when the last one holds no key to delete", async () => {
  const { admin, other, owned, calls, remember, fingerprints } = proxy();
  await admin.list([], signal());
  const { fingerprint } = await other.mint("alpha", remember, signal());
  calls.length = 0;
  await admin.remove(owned, signal());
  assert.deepEqual(calls, ["GET", "PUT", "GET"]);
  assert.equal(fingerprints().includes(fingerprint), false);
});

void test("generated keys are read back raw by their form, never the placeholder or another key", async () => {
  const { admin, foreign, placeholder } = proxy();
  assert.deepEqual(await admin.generated(/.*/u, signal()), [foreign]);
  assert.deepEqual(await admin.generated(new RegExp(`^${placeholder.slice(0, 8)}`), signal()), []);
  assert.deepEqual(await admin.generated(/^cairn-gw-/u, signal()), []);
});
