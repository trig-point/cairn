import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PERSON_CHECK_FILE_NAME } from "@cairn/contract";
import type { AccessAssertionVerifier } from "../src/access/index.ts";
import { openPersonChecks } from "../src/person-check.ts";
import { requirePersonFor } from "../src/person-check-http.ts";
import { savePersonSetupPermit, type PersonState } from "../src/person-check-store.ts";

const HOUR = 60 * 60_000;
const ORIGIN = "http://localhost:8319";
const ACTION = "save-key";
const CONTENT = JSON.stringify({ slot: "operator" });
const key = { id: "test-key", rpId: "localhost", publicKey: "dGVzdA", counter: 0 };

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "person-check-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, PERSON_CHECK_FILE_NAME);
  const time = { value: Date.now() };
  const open = () => openPersonChecks(path, () => time.value);
  const request = new IncomingMessage(new Socket());
  request.headers.origin = ORIGIN;
  const access = { email: "local", localOwnerId: "first-browser", expiresAt: Date.now() + 48 * HOUR };
  const verifier = (): AccessAssertionVerifier => ({
    localSignIn: true, ownOrigin: () => ORIGIN, personChecks: open(),
    verify: () => Promise.resolve({ kind: "identity", email: access.email, operatorAccess: access }),
  });
  const caller = { origin: ORIGIN, signIn: access.localOwnerId, live: () => true };
  const seed = (state: Omit<PersonState, "version">) => writeFile(path, JSON.stringify({ version: 1, ...state }));
  return { path, time, open, request, verifier, caller, seed };
}

void test("a program is refused and a live browser gets no-key on an unconfigured host", async context => {
  const host = await fixture(context);
  const write = context.mock.fn(() => Promise.resolve());
  host.request.headers.authorization = "Bearer program";
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, write), { outcome: "refused" });
  assert.equal(write.mock.callCount(), 0);
  delete host.request.headers.authorization;
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, write), { outcome: "no-key" });
  assert.equal(write.mock.callCount(), 1);
});

void test("a damaged check file refuses writes and names the file", async context => {
  const host = await fixture(context);
  const verifier = host.verifier();
  for (const contents of ["", "{}", '{"version":1,"everActive":false,"keys":[null],"events":[]}']) {
    await writeFile(host.path, contents);
    assert.deepEqual(await requirePersonFor(host.request, verifier, ACTION, CONTENT, undefined, assert.fail), {
      outcome: "damaged", message: `Restore the latest valid copy of ${PERSON_CHECK_FILE_NAME}.`,
    });
  }
});

void test("an unreadable check file asks to restore access", async context => {
  const host = await fixture(context);
  await mkdir(host.path);
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, assert.fail), {
    outcome: "unavailable", message: `Restore access to ${PERSON_CHECK_FILE_NAME}, then try again.`,
  });
});

void test("a live sign-in can cancel a pending replacement without ending recovery", async context => {
  const host = await fixture(context);
  const recoveryAt = host.time.value;
  await host.seed({
    everActive: true, keys: [key], recoveryAt, pending: { key: { ...key, id: "replacement" }, activatesAt: recoveryAt + 24 * HOUR },
    events: [{ kind: "recovery", at: recoveryAt }, { kind: "registered", at: recoveryAt }],
  });
  const other = { ...host.caller, signIn: "other-browser" };
  const checks = host.open();
  assert.deepEqual(await checks.cancel(other), { outcome: "verified" });
  host.time.value += 24 * HOUR;
  const status = await checks.status(other);
  assert.ok("notices" in status);
  assert.equal(status.recoveryAt, recoveryAt);
  assert.equal(status.activatesAt, undefined);
  assert.equal(status.notices.at(-1)?.kind, "cancelled");
  assert.deepEqual(await checks.write(other, ACTION, CONTENT, undefined, assert.fail), { outcome: "closed" });
});

void test("pending first key keeps no-key until its saved deadline even after a restart and a clock setback", async context => {
  const host = await fixture(context);
  const registeredAt = host.time.value;
  const activatesAt = registeredAt + 24 * HOUR;
  await host.seed({ everActive: false, keys: [], pending: { key, activatesAt }, events: [{ kind: "registered", at: registeredAt }] });
  const write = context.mock.fn(() => Promise.resolve());
  host.time.value = activatesAt - 1;
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, write), { outcome: "no-key" });
  host.time.value = registeredAt - 1;
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, write), { outcome: "no-key" });
  host.time.value = activatesAt;
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, assert.fail), { outcome: "required" });
  assert.equal(write.mock.callCount(), 2);
});

void test("a different live sign-in can cancel first enrollment and the notice lasts seven days", async context => {
  const host = await fixture(context);
  const cancelledAt = host.time.value;
  await host.seed({
    everActive: false, keys: [], pending: { key, activatesAt: cancelledAt + 24 * HOUR },
    events: [{ kind: "registered", at: cancelledAt }],
  });
  const other = { ...host.caller, signIn: "other-browser" };
  assert.deepEqual(await host.open().cancel(other), { outcome: "verified" });
  host.time.value = cancelledAt + 7 * 24 * HOUR - 1;
  const during = await host.open().status(other);
  assert.ok("notices" in during);
  assert.equal(during.notices.at(-1)?.kind, "cancelled");
  assert.equal(during.notices.at(-1)?.at, cancelledAt);
  assert.equal(during.activatesAt, undefined);
  host.time.value += 1;
  const after = await host.open().status(other);
  assert.ok("notices" in after);
  assert.deepEqual(after.notices, []);
});

void test("starting recovery closes writes immediately and a key of another name cannot cancel it", async context => {
  const host = await fixture(context);
  await host.seed({ everActive: true, keys: [{ ...key, rpId: "foreign-host" }], events: [{ kind: "activated", at: host.time.value }] });
  assert.deepEqual(await host.open().recover(host.caller), { outcome: "verified" });
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, assert.fail), { outcome: "closed" });
  assert.deepEqual(await host.open().cancellationQuestion(host.caller), { outcome: "closed" });
  const status = await host.open().status(host.caller);
  assert.ok("notices" in status);
  assert.deepEqual(status.notices.at(-1), { kind: "recovery", at: host.time.value });
});

void test("first setup writes a private permit hash once and never replaces the existing state", async context => {
  const host = await fixture(context);
  const permit = await savePersonSetupPermit(host.path, host.time.value);
  const prior = await readFile(host.path, "utf8");
  assert.ok(permit.length > 0);
  assert.ok(!prior.includes(permit));
  if (process.platform !== "win32") assert.equal((await stat(host.path)).mode & 0o777, 0o600);
  await assert.rejects(savePersonSetupPermit(host.path, host.time.value + HOUR));
  assert.equal(await readFile(host.path, "utf8"), prior);
});
