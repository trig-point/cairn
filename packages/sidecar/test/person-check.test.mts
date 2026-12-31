import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { LOCAL_SIGN_IN_FILE_NAME, LOCAL_SIGN_IN_HEADER, PERSON_CHECK_CHALLENGE_MS, PERSON_CHECK_FILE_NAME, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_RECOVERY_FILE_NAME, PERSON_CHECK_SETUP_MS, PERSON_CHECK_WAIT_MS } from "@cairn/contract";
import type { AccessAssertionVerifier } from "../src/access/index.ts";
import { openPersonChecks, type LocalCaller } from "../src/person-check.ts";
import { localPersonCaller, requirePersonFor } from "../src/person-check-http.ts";
import { openLocalSignIns } from "../src/local-sign-in.ts";
import { ALLOWED_ORIGIN, UNTRUSTED_ORIGIN } from "./helpers.mts";
import { softwareKey } from "./support/person-check-key.mts";
import { readTestTimeout } from "../../../scripts/run-package-tests.mts";
import { openPersonCheckStore, personCheckLatchName, savePersonRecoveryPermit, savePersonSetupPermit, usePersonRecoveryPermit, type PersonState } from "../src/person-check-store.ts";

const HOUR = 60 * 60_000;
const ORIGIN = "http://localhost:8319";
const ACTION = "save-key";
const CONTENT = JSON.stringify({ slot: "operator" });
const hash = (input: string | Buffer) => createHash("sha256").update(input).digest();
const key = softwareKey(ORIGIN).key;

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "person-check-test-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, PERSON_CHECK_FILE_NAME);
  const time = { value: Date.now() };
  const open = (withoutAuthenticator = false) => openPersonChecks(path, () => time.value, undefined, withoutAuthenticator);
  const request = new IncomingMessage(new Socket());
  request.headers.origin = ORIGIN;
  const access = { email: "local", localOwnerId: "first-browser", expiresAt: Date.now() + 48 * HOUR };
  const verifier = (withoutAuthenticator = false): AccessAssertionVerifier => ({
    localSignIn: true, localPersonCheck: true, ownOrigin: () => ORIGIN, personChecks: open(withoutAuthenticator),
    verify: () => Promise.resolve({ kind: "identity", email: access.email, operatorAccess: access }),
  });
  const caller: LocalCaller = {
    origin: ORIGIN, signIn: access.localOwnerId, live: () => true,
    row: { ownerId: access.localOwnerId, browser: "Chrome on macOS", createdAt: time.value, usedAt: time.value },
  };
  const seed = (state: Omit<PersonState, "version">) => writeFile(path, JSON.stringify({ version: 1, ...state }));
  return { path, latch: join(directory, PERSON_CHECK_LATCH_FILE_NAME), time, open, request, verifier, caller, seed };
}

void test("an unchecked write requires a host opt-in and a signed-in page", async context => {
  const host = await fixture(context);
  const write = context.mock.fn(() => Promise.resolve());
  host.request.headers.authorization = "Bearer program";
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, write), { outcome: "refused" });
  assert.equal(write.mock.callCount(), 0);
  delete host.request.headers.authorization;
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, write), { outcome: "no-key" });
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(true), ACTION, CONTENT, undefined, write), { outcome: "written-unchecked" });
  assert.equal(write.mock.callCount(), 1);
});

void test("a damaged check file refuses writes and names the file", async context => {
  const host = await fixture(context);
  const verifier = host.verifier();
  for (const contents of ["", "{}", '{"version":1,"everActive":false,"keys":[null],"events":[]}']) {
    await writeFile(host.path, contents);
    assert.deepEqual(await requirePersonFor(host.request, verifier, ACTION, CONTENT, undefined, assert.fail), {
      outcome: "damaged", message: `Move damaged ${PERSON_CHECK_FILE_NAME} aside, then run cairn host-state restore <saved folder>.`,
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
  const authenticator = softwareKey(ORIGIN);
  await host.seed({
    everActive: true, keys: [authenticator.key], recoveryAt, pending: { key: { ...key, id: "replacement" }, activatesAt: recoveryAt + 24 * HOUR },
    events: [{ kind: "recovery", at: recoveryAt }, { kind: "registered", at: recoveryAt }],
  });
  const other = { ...host.caller, signIn: "other-browser" };
  const checks = host.open();
  const question = await checks.cancellationQuestion(host.caller);
  assert.equal(question.outcome, "challenge");
  assert.deepEqual(await checks.cancel(other), { outcome: "verified" });
  const status = await checks.status(other);
  assert.ok("notices" in status);
  assert.equal(status.recoveryAt, recoveryAt);
  assert.equal(status.activatesAt, undefined);
  assert.equal(status.notices.at(-1)?.kind, "cancelled");
  assert.deepEqual(await checks.write(other, ACTION, CONTENT, undefined, assert.fail), { outcome: "closed" });
  const proof = { id: question.id, response: authenticator.assertion(question.options.challenge) };
  assert.deepEqual(await checks.cancel(host.caller, proof), { outcome: "verified" });
});

void test("pending first key writes unchecked until its saved deadline even after a restart and a clock setback", async context => {
  const host = await fixture(context);
  const registeredAt = host.time.value;
  const activatesAt = registeredAt + 24 * HOUR;
  await host.seed({ everActive: false, keys: [], pending: { key, activatesAt }, events: [{ kind: "registered", at: registeredAt }] });
  const write = context.mock.fn(() => Promise.resolve());
  host.time.value = activatesAt - 1;
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(true), ACTION, CONTENT, undefined, write), { outcome: "written-unchecked" });
  host.time.value = registeredAt - 1;
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(true), ACTION, CONTENT, undefined, write), { outcome: "written-unchecked" });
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
  assert.deepEqual(await host.open().cancel(other, {
    id: "no-recovery-question", response: softwareKey(ORIGIN).assertion("no-recovery-challenge"),
  }), { outcome: "refused" });
  const pending = await host.open().status(other);
  assert.ok("activatesAt" in pending);
  assert.equal(pending.activatesAt, cancelledAt + 24 * HOUR);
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
  assert.match(await readFile(host.path, "utf8"), /"kind":"cancelled"/u);
});

void test("starting recovery closes writes immediately and keeps the old key for cancellation", async context => {
  const host = await fixture(context);
  await host.seed({ everActive: true, keys: [key], events: [{ kind: "activated", at: host.time.value }] });
  assert.deepEqual(await host.open().recover(host.caller), { outcome: "verified" });
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, assert.fail), { outcome: "closed" });
  assert.equal((await host.open().cancellationQuestion(host.caller)).outcome, "challenge");
  const status = await host.open().status(host.caller);
  assert.ok("notices" in status);
  assert.deepEqual(status.notices.at(-1), { kind: "recovery", at: host.time.value, signIn: host.caller.row });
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

void test("real assertions authorize one live write for the bound action, content and address", async context => {
  const host = await fixture(context);
  const authenticator = softwareKey(ORIGIN);
  await host.seed({ everActive: true, keys: [authenticator.key], events: [] });
  const checks = host.open();
  const write = context.mock.fn(() => Promise.resolve());
  const cases = [
    { name: "right answer", expected: "verified" },
    { name: "other action", action: "lift-stop" },
    { name: "other content", content: "different" },
    { name: "other signed address", origin: "http://localhost:8320" },
    { name: "other caller address", caller: { ...host.caller, origin: "http://localhost:8320" } },
    { name: "other sign-in", caller: { ...host.caller, signIn: "other" } },
    { name: "too late", late: true },
    { name: "ended sign-in", caller: { ...host.caller, live: () => false } },
    { name: "no person verification", verified: false },
  ] as const;
  for (const scenario of cases) {
    const question = await checks.question(host.caller, ACTION, CONTENT);
    assert.equal(question.outcome, "challenge");
    const proof = { id: question.id, response: authenticator.assertion(question.options.challenge,
      "origin" in scenario ? scenario.origin : ORIGIN, !("verified" in scenario)) };
    if ("late" in scenario) host.time.value += HOUR;
    const result = await checks.write("caller" in scenario ? scenario.caller : host.caller,
      "action" in scenario ? scenario.action : ACTION, "content" in scenario ? scenario.content : CONTENT, proof, write);
    assert.equal(result.outcome, "expected" in scenario ? scenario.expected : "refused", scenario.name);
    assert.deepEqual(await checks.write(host.caller, ACTION, CONTENT, proof, write), { outcome: "refused" }, "used twice");
  }
  assert.equal(write.mock.callCount(), 1);
});

void test("a first key waits without a permit and a refused registration preserves the permit", async context => {
  const host = await fixture(context);
  const permit = await savePersonSetupPermit(host.path, host.time.value);
  const checks = host.open();
  assert.ok(host.caller.row);
  const caller = { ...host.caller, row: { ...host.caller.row, createdAt: host.time.value + 0.5 } };
  async function register(setupPermit?: string, verified = true) {
    const question = await checks.registration(caller);
    assert.equal(question.outcome, "challenge");
    return checks.register(caller, {
      id: question.id, response: softwareKey(ORIGIN).registration(question.options.challenge, verified),
    }, setupPermit);
  }
  assert.deepEqual(await register(), { outcome: "verified" });
  const pending = await checks.status(caller);
  assert.ok("activatesAt" in pending);
  assert.equal(pending.activatesAt, host.time.value + 24 * HOUR);
  assert.deepEqual(pending.notices[0]?.signIn, caller.row);
  assert.deepEqual(await register(permit, false), { outcome: "refused" });
  assert.deepEqual(await register(permit), { outcome: "verified" });
  assert.equal(await readFile(host.latch, "utf8"), "");
  const activated = await checks.status(caller);
  assert.ok("keyCount" in activated);
  assert.equal(activated.keyCount, 1);
  assert.equal(activated.activatesAt, undefined);
  assert.deepEqual(activated.notices.map(event => event.kind), ["registered", "cancelled", "activated"]);
  assert.deepEqual(activated.notices.at(-1)?.signIn, caller.row);
  assert.deepEqual(await register(permit), { outcome: "required" }, "second key requires approval");
});

void test("setup-only registration refuses a wrong or expired permit without saving a key", async context => {
  const host = await fixture(context);
  const permit = await savePersonSetupPermit(host.path, host.time.value);
  host.time.value += PERSON_CHECK_SETUP_MS - 1;
  const checks = host.open();
  for (const submitted of ["wrong", permit]) {
    const question = await checks.setupRegistration(host.caller, permit);
    assert.equal(question.outcome, "challenge");
    if (submitted === permit) host.time.value += 1;
    const before = await readFile(host.path, "utf8");
    assert.deepEqual(await checks.register(host.caller, {
      id: question.id, response: softwareKey(ORIGIN).registration(question.options.challenge),
    }, submitted, undefined, true), { outcome: "refused" });
    assert.equal(await readFile(host.path, "utf8"), before);
  }
});

void test("a saved key recreates the latch and missing person state is refused", async context => {
  const host = await fixture(context);
  const signInPath = join(host.path, "..", LOCAL_SIGN_IN_FILE_NAME);
  const token = randomBytes(32).toString("base64url");
  await writeFile(signInPath, JSON.stringify({ version: 1, signIns: [{
    ownerId: host.caller.signIn, browser: "Chrome on macOS", tokenHash: hash(token).toString("hex"),
    createdAt: host.time.value, usedAt: host.time.value,
  }] }));
  const open = () => openLocalSignIns({
    path: signInPath, personCheckPath: host.path, authToken: undefined, hostMode: "local", requirePersonAtSignIn: true,
    origin: () => ORIGIN, address: () => ORIGIN, claim: () => Promise.resolve(undefined),
  });
  const signIns = await open();
  host.request.headers[LOCAL_SIGN_IN_HEADER] = token;
  const caller = await localPersonCaller(host.request, signIns.verifier);
  assert.ok(caller);
  assert.deepEqual(await signIns.verifier.personChecks?.question(caller, ACTION, CONTENT), { outcome: "no-key" });
  await host.seed({ everActive: true, keys: [key], events: [] });
  assert.equal((await signIns.verifier.personChecks?.question(caller, ACTION, CONTENT))?.outcome, "challenge");
  assert.equal(await readFile(host.latch, "utf8"), "");
  if (process.platform !== "win32") assert.equal((await stat(host.latch)).mode & 0o777, 0o600);
  await signIns.close();
  await rm(host.path);
  const restarted = await open();
  context.after(() => restarted.close());
  const result = await requirePersonFor(host.request, restarted.verifier, ACTION, CONTENT, undefined, assert.fail);
  assert.equal(result.outcome, "damaged");
  assert.ok("message" in result && result.message.includes(PERSON_CHECK_LATCH_FILE_NAME));
  assert.ok("message" in result && result.message.includes("backup made after key activation"));
});

void test("an activation latch refuses writes after restoring pre-activation state", async context => {
  const host = await fixture(context);
  await writeFile(host.latch, "");
  await host.seed({ everActive: false, keys: [], events: [] });
  const result = await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, assert.fail);
  assert.equal(result.outcome, "damaged");
  assert.ok("message" in result && result.message.includes(PERSON_CHECK_LATCH_FILE_NAME));
  assert.ok("message" in result && result.message.includes("backup made after key activation"));
});

void test("an unreadable activation latch asks to restore access to the latch", async context => {
  const host = await fixture(context);
  await mkdir(host.latch);
  assert.deepEqual(await requirePersonFor(host.request, host.verifier(), ACTION, CONTENT, undefined, assert.fail), {
    outcome: "unavailable", message: `Restore access to ${PERSON_CHECK_LATCH_FILE_NAME}, then try again.`,
  });
});

void test("a hanging guarded write leaves the person-check queue free for questions and recovery", { timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
  const host = await fixture(context);
  const authenticator = softwareKey(ORIGIN);
  await host.seed({ everActive: true, keys: [authenticator.key], events: [] });
  const checks = host.open();
  const question = await checks.question(host.caller, ACTION, CONTENT);
  assert.equal(question.outcome, "challenge");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const writing = checks.write(host.caller, ACTION, CONTENT,
    { id: question.id, response: authenticator.assertion(question.options.challenge) }, () => {
      started.resolve();
      return finish.promise;
    });
  context.signal.addEventListener("abort", () => finish.resolve(), { once: true });
  await started.promise;
  try {
    assert.equal((await checks.question(host.caller, ACTION, CONTENT)).outcome, "challenge");
    assert.deepEqual(await checks.recover(host.caller), { outcome: "verified" });
  } finally { finish.resolve(); }
  assert.deepEqual(await writing, { outcome: "verified" });
});

void test("queued writes lose authorization on expiry, recovery, or first activation", { timeout: readTestTimeout(undefined, "hangCeilingMs") }, async context => {
  for (const transition of ["expiry", "recovery", "first activation", "pending activation deadline"]) {
    const host = await fixture(context);
    const authenticator = softwareKey(ORIGIN);
    const first = transition === "first activation";
    const pending = transition === "pending activation deadline";
    const activatesAt = host.time.value + HOUR;
    if (pending) await host.seed({ everActive: false, keys: [], events: [], pending: { key: authenticator.key, activatesAt } });
    const checks = host.open(first || pending);
    let proof: Parameters<typeof checks.write>[3];
    if (!first && !pending) {
      await host.seed({ everActive: true, keys: [authenticator.key], events: [] });
      const challenge = await checks.question(host.caller, ACTION, CONTENT);
      assert.equal(challenge.outcome, "challenge");
      proof = { id: challenge.id, response: authenticator.assertion(challenge.options.challenge) };
    }
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let dispatched = false;
    const writing = checks.write(host.caller, ACTION, CONTENT, proof, async (live = host.caller.live) => {
      started.resolve();
      await release.promise;
      dispatched = live();
    });
    await started.promise;
    try {
      if (pending) host.time.value = activatesAt;
      else if (transition === "expiry") host.time.value += PERSON_CHECK_CHALLENGE_MS;
      else if (transition === "recovery") assert.equal((await checks.recover(host.caller)).outcome, "verified");
      else {
        const permit = await savePersonSetupPermit(host.path, host.time.value);
        const question = await checks.setupRegistration(host.caller, permit);
        assert.equal(question.outcome, "challenge");
        assert.equal((await checks.register(host.caller, {
          id: question.id, response: authenticator.registration(question.options.challenge),
        }, permit)).outcome, "verified");
      }
    } finally {
      release.resolve();
    }
    await writing;
    assert.equal(dispatched, false, transition);
  }
});

void test("Access requires the configured page and a live signed-in operator", async context => {
  const host = await fixture(context);
  const origin = ORIGIN.replace("http:", "https:");
  const access = { email: "operator", assertion: "access", expiresAt: Date.now() + HOUR };
  const verifier: AccessAssertionVerifier = {
    verify: () => Promise.resolve({ kind: "identity", email: access.email, operatorAccess: access }),
  };
  const write = context.mock.fn(() => Promise.resolve());
  assert.deepEqual(await requirePersonFor(host.request, verifier, ACTION, CONTENT, undefined, write, [ORIGIN, origin]), { outcome: "refused" });
  host.request.headers.origin = origin;
  assert.deepEqual(await requirePersonFor(host.request, verifier, ACTION, CONTENT, undefined, write, [origin]), { outcome: "verified" });
  access.expiresAt = 0;
  assert.deepEqual(await requirePersonFor(host.request, verifier, ACTION, CONTENT, undefined, write, [origin]), { outcome: "refused" });
  assert.equal(write.mock.callCount(), 1);
});

void test("an answer is consumed if the sign-in ends or its deadline passes after the counter save", async context => {
  const host = await fixture(context);
  const authenticator = softwareKey(ORIGIN);
  await host.seed({ everActive: true, keys: [authenticator.key], events: [] });
  const checks = host.open();
  for (const reason of ["ended", "expired"]) {
    const question = await checks.question(host.caller, ACTION, CONTENT);
    assert.equal(question.outcome, "challenge");
    const counter = reason === "ended" ? 1 : 2;
    const caller = { ...host.caller, live: () => {
      const state = JSON.parse(readFileSync(host.path, "utf8")) as PersonState;
      if (state.keys[0]?.counter !== counter) return true;
      if (reason === "ended") return false;
      host.time.value += HOUR;
      return true;
    } };
    const proof = { id: question.id, response: authenticator.assertion(question.options.challenge, ORIGIN, true, counter) };
    assert.deepEqual(await checks.write(caller, ACTION, CONTENT, proof, assert.fail), { outcome: "refused" });
    assert.deepEqual(await checks.write(host.caller, ACTION, CONTENT, proof, assert.fail), { outcome: "refused" });
  }
});

void test("a failed first activation save leaves the latch absent and activation retryable", async context => {
  const host = await fixture(context);
  await host.seed({ everActive: false, keys: [], events: [], pending: { key, activatesAt: host.time.value } });
  const saved = await readFile(host.path, "utf8");
  const blocked = openPersonCheckStore(host.path, () => host.time.value, () => Promise.reject(new Error("cannot save activation")));
  const read = (state: PersonState) => Promise.resolve(state.everActive);
  await assert.rejects(blocked(read), /cannot save activation/u);
  await assert.rejects(stat(host.latch), { code: "ENOENT" });
  assert.equal(await readFile(host.path, "utf8"), saved);
  assert.equal(await openPersonCheckStore(host.path, () => host.time.value)(read), true);
  assert.equal(await readFile(host.latch, "utf8"), "");
});

void test("open questions are capped per sign-in and enrollment approval belongs to that sign-in", async context => {
  const host = await fixture(context);
  const authenticator = softwareKey(ORIGIN);
  await host.seed({ everActive: true, keys: [authenticator.key], events: [] });
  const checks = host.open();
  const other = { ...host.caller, signIn: "other-browser" };
  const registration = await checks.registration(host.caller);
  assert.equal(registration.outcome, "challenge");
  const foreignApproval = await checks.enrollmentQuestion(other, registration.id);
  assert.equal(foreignApproval.outcome, "challenge");
  assert.deepEqual(await checks.approveEnrollment(other, registration.id, {
    id: foreignApproval.id, response: authenticator.assertion(foreignApproval.options.challenge),
  }), { outcome: "refused" });
  const approval = await checks.enrollmentQuestion(host.caller, registration.id);
  assert.equal(approval.outcome, "challenge");
  assert.deepEqual(await checks.approveEnrollment(host.caller, registration.id, {
    id: approval.id, response: authenticator.assertion(approval.options.challenge),
  }), { outcome: "verified" });
  assert.deepEqual(await checks.register(host.caller, {
    id: registration.id, response: softwareKey(ORIGIN).registration(registration.options.challenge),
  }), { outcome: "verified" });
  for (let index = 0; index < 16; index += 1) {
    assert.equal((await checks.question(host.caller, ACTION, CONTENT)).outcome, "challenge");
  }
  assert.equal((await checks.question(host.caller, ACTION, CONTENT)).outcome, "refused");
  assert.equal((await checks.question(other, ACTION, CONTENT)).outcome, "challenge");
});

void test("replacement cannot change key state after another request claims its code", async context => {
  const host = await fixture(context);
  await host.seed({ everActive: true, keys: [softwareKey(ORIGIN).key], events: [] });
  const checks = host.open();
  const challenge = await checks.recoveryRegistration(host.caller, true);
  assert.equal(challenge.outcome, "challenge");
  const proof = { id: challenge.id, response: softwareKey(ORIGIN).registration(challenge.options.challenge) };
  assert.deepEqual(await checks.register(host.caller, proof, undefined, () => Promise.resolve(false)), { outcome: "refused" });
  const status = await checks.status(host.caller);
  assert.ok("activatesAt" in status);
  assert.equal(status.activatesAt, undefined);
  assert.equal(status.recoveryAt, undefined);
});

void test("replacement rechecks the current permit at commit and removes only the permit it used", async context => {
  const host = await fixture(context);
  const original = softwareKey(ORIGIN);
  await host.seed({ everActive: true, keys: [original.key], events: [] });
  const checks = host.open();
  const directory = dirname(host.path);
  const permitPath = join(directory, PERSON_CHECK_RECOVERY_FILE_NAME);
  const previous = "first-test-code";
  const current = "second-test-code";
  await savePersonRecoveryPermit(directory, previous);
  const replace = async (code: string, beforeCommit?: () => Promise<void>) => {
    const question = await checks.recoveryRegistration(host.caller, true);
    assert.equal(question.outcome, "challenge");
    const proof = { id: question.id, response: softwareKey(ORIGIN).registration(question.options.challenge) };
    return checks.register(host.caller, proof, undefined, async (save, isLive) => {
      await beforeCommit?.();
      return usePersonRecoveryPermit(host.path, code, isLive, save, assert.fail);
    });
  };
  assert.deepEqual(await replace(previous, () => savePersonRecoveryPermit(directory, current)), { outcome: "refused" });
  const unchanged = await checks.status(host.caller);
  assert.ok("recoveryAt" in unchanged && unchanged.recoveryAt === undefined);
  assert.deepEqual(await replace(current), { outcome: "verified" });
  await assert.rejects(readFile(permitPath), { code: "ENOENT" });
  await savePersonRecoveryPermit(directory, "outstanding-test-code");
  const cancellation = await checks.cancellationQuestion(host.caller);
  assert.equal(cancellation.outcome, "challenge");
  assert.deepEqual(await checks.cancel(host.caller, {
    id: cancellation.id, response: original.assertion(cancellation.options.challenge),
  }), { outcome: "verified" });
  await assert.rejects(readFile(permitPath), { code: "ENOENT" });
  const status = await checks.status(host.caller);
  assert.ok("keyCount" in status);
  assert.equal(status.recoveryAt, undefined);
  assert.equal(status.activatesAt, undefined);
  const asked = await checks.question(host.caller, ACTION, CONTENT);
  assert.equal(asked.outcome, "challenge");
  assert.deepEqual(await checks.write(host.caller, ACTION, CONTENT, {
    id: asked.id, response: original.assertion(asked.options.challenge),
  }, () => Promise.resolve()), { outcome: "verified" });
});


void test("a first web-address key activates after 24 hours and binds the exact signed-in write", async context => {
  const host = await fixture(context);
  await host.seed({ everActive: true, keys: [key], events: [] });
  assert.equal((await host.open().question(host.caller, ACTION, CONTENT)).outcome, "challenge");
  const origin = ALLOWED_ORIGIN;
  const access = { email: "operator", assertion: "first", expiresAt: Date.now() + HOUR };
  const caller = { origin, signIn: hash(access.assertion).toString("hex"), live: () => true };
  const authenticator = softwareKey(origin);
  const checks = openPersonChecks(host.path, () => host.time.value, undefined, false, origin);
  const verifier: AccessAssertionVerifier = { personChecks: checks, personWebOrigin: origin,
    verify: () => Promise.resolve({ kind: "identity", email: access.email, operatorAccess: access }) };
  const write = context.mock.fn(() => Promise.resolve());
  const save = (proof?: Parameters<typeof checks.write>[3]) => requirePersonFor(host.request, verifier, ACTION, CONTENT, proof, write);
  assert.deepEqual(await save(), { outcome: "refused" });
  host.request.headers.origin = origin;
  assert.equal((await checks.question(caller, ACTION, CONTENT)).outcome, "no-web-key");
  assert.equal((await save()).outcome, "written-unchecked");
  const registration = await checks.webRegistration(caller);
  assert.equal(registration.outcome, "challenge");
  assert.equal(registration.options.rp.id, new URL(origin).hostname);
  assert.equal((await checks.register(caller, { id: registration.id, response: authenticator.registration(registration.options.challenge) })).outcome, "verified");
  const enrolled = JSON.parse(await readFile(host.path, "utf8")) as PersonState & { web?: Record<string, PersonState> };
  assert.deepEqual(enrolled.keys, [key]);
  assert.equal(Object.values(enrolled.web ?? {})[0]?.pending?.key.rpId, new URL(origin).hostname);
  host.time.value += PERSON_CHECK_WAIT_MS - 1;
  assert.equal((await save()).outcome, "written-unchecked");
  host.time.value += 1;
  assert.equal((await save()).outcome, "required");
  for (const changed of [{ action: "different" }, { content: "different" }, { assertion: "second" }, {}]) {
    const question = await checks.question(caller, ACTION, CONTENT);
    assert.equal(question.outcome, "challenge");
    const proof = { id: question.id, response: authenticator.assertion(question.options.challenge, origin) };
    access.assertion = changed.assertion ?? "first";
    const result = await requirePersonFor(host.request, verifier, changed.action ?? ACTION, changed.content ?? CONTENT, proof, write);
    assert.equal(result.outcome, Object.keys(changed).length === 0 ? "verified" : "refused");
  }
  assert.equal(write.mock.callCount(), 3);
  const renamed = new URL(UNTRUSTED_ORIGIN);
  const moved = openPersonChecks(host.path, () => host.time.value, undefined, false, renamed.origin);
  const nextCaller = { ...caller, origin: renamed.origin };
  assert.equal((await moved.question(nextCaller, ACTION, CONTENT)).outcome, "no-web-key");
  assert.equal((await moved.write(nextCaller, ACTION, CONTENT, undefined, write)).outcome, "written-unchecked");
  assert.equal((await moved.webRegistration(nextCaller)).outcome, "challenge");
  assert.equal((await checks.question(caller, ACTION, CONTENT)).outcome, "challenge");
  await rm(host.path);
  assert.equal((await checks.question(caller, ACTION, CONTENT)).outcome, "damaged");
});


void test("a web key's latch closes writes when state disappears after the deadline and before promotion", async context => {
  const { path, time } = await fixture(context);
  const origin = ALLOWED_ORIGIN;
  const authenticator = softwareKey(origin);
  const caller = { origin, signIn: "operator", live: () => true };
  const checks = openPersonChecks(path, () => time.value, undefined, false, origin);
  const register = async () => {
    const question = await checks.webRegistration(caller);
    assert.equal(question.outcome, "challenge");
    assert.equal((await checks.register(caller, { id: question.id, response: authenticator.registration(question.options.challenge) })).outcome, "verified");
  };
  await register();
  const latch = personCheckLatchName(new URL(origin).hostname);
  assert.equal(JSON.parse(await readFile(join(dirname(path), latch), "utf8")), time.value + PERSON_CHECK_WAIT_MS);
  await rm(path);
  const write = context.mock.fn(() => Promise.resolve());
  assert.equal((await checks.write(caller, ACTION, CONTENT, undefined, write)).outcome, "written-unchecked");
  time.value++;
  await register();
  time.value += PERSON_CHECK_WAIT_MS;
  await rm(path);
  const blocked = await checks.write(caller, ACTION, CONTENT, undefined, write);
  assert.equal(blocked.outcome, "damaged");
  assert.ok("message" in blocked && blocked.message.includes(latch));
  assert.equal(write.mock.callCount(), 1);
});


void test("web enrollment cannot replace a latch that expires during verification", async context => {
  const { path, time } = await fixture(context);
  const origin = ALLOWED_ORIGIN;
  const authenticator = softwareKey(origin);
  const latch = join(dirname(path), personCheckLatchName(new URL(origin).hostname));
  const deadline = time.value + 1;
  await writeFile(latch, String(deadline));
  let reads = 0;
  let registering = false;
  const caller = { origin, signIn: "operator", live: () => {
    if (registering && ++reads === 2) time.value = deadline;
    return true;
  } };
  const checks = openPersonChecks(path, () => time.value, undefined, false, origin);
  const question = await checks.webRegistration(caller);
  assert.equal(question.outcome, "challenge");
  registering = true;
  assert.equal((await checks.register(caller, { id: question.id, response: authenticator.registration(question.options.challenge) })).outcome, "refused");
  assert.equal(await readFile(latch, "utf8"), String(deadline));
  await assert.rejects(stat(path), { code: "ENOENT" });
});

void test("an unpublished web enrollment restores the previous latch or leaves no latch", async context => {
  const { path, time } = await fixture(context);
  const rpId = new URL(ALLOWED_ORIGIN).hostname;
  const latch = join(dirname(path), personCheckLatchName(rpId));
  const deadline = time.value + 1;
  const refused = new Error("cannot publish");
  const store = openPersonCheckStore(path, () => time.value, () => Promise.reject(refused), rpId);
  const enroll = () => store((state, save) => {
    state.pending = { key: softwareKey(ALLOWED_ORIGIN).key, activatesAt: time.value + PERSON_CHECK_WAIT_MS };
    return save();
  });
  await assert.rejects(enroll(), error => error === refused);
  await assert.rejects(stat(latch), { code: "ENOENT" });
  await writeFile(latch, String(deadline));
  await assert.rejects(enroll(), error => error === refused);
  assert.equal(await readFile(latch, "utf8"), String(deadline));
  await assert.rejects(stat(path), { code: "ENOENT" });
});

void test("a failed latch sync removes the numeric marker before the key is saved", async context => {
  const { path, time } = await fixture(context);
  const rpId = new URL(ALLOWED_ORIGIN).hostname;
  const latch = join(dirname(path), personCheckLatchName(rpId));
  const deadline = time.value + PERSON_CHECK_WAIT_MS;
  const refused = new Error("cannot flush directory");
  const store = openPersonCheckStore(path, () => time.value, undefined, rpId, async published => {
    assert.equal(published, latch);
    assert.equal(await readFile(published, "utf8"), String(deadline));
    throw refused;
  });
  await assert.rejects(store((state, save) => {
    state.pending = { key: softwareKey(ALLOWED_ORIGIN).key, activatesAt: deadline };
    return save();
  }), { message: `Cannot sync ${latch}` });
  await assert.rejects(stat(latch), { code: "ENOENT" });
  await assert.rejects(stat(path), { code: "ENOENT" });
});
