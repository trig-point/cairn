import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { PERSON_CHECK_FILE_NAME } from "@cairn/contract";
import { openPersonChecks } from "../src/person-check.ts";
import { savePersonSetupPermit } from "../src/person-check-store.ts";

void test("a virtual authenticator proves one exact write and cancels recovery", async context => {
  const home = await mkdtemp(join(tmpdir(), "person-check-browser-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, PERSON_CHECK_FILE_NAME);
  let now = Date.now();
  const host = openPersonChecks(path, () => now);
  const server = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<title>Person check test</title>"));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "localhost", resolve);
  });
  context.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://localhost:${address.port}`;
  const caller = { origin, signIn: "first", live: () => true };
  const other = { ...caller, signIn: "second" };
  const homeNames = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "GH_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
  const env = { ...process.env, ...Object.fromEntries(homeNames.map(name => [name, home])) };
  const browser = await chromium.launch({ headless: true, env });
  try {
    const page = await browser.newPage();
    await page.goto(origin);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
    });
    const permit = await savePersonSetupPermit(path, now);
    const register = async (browserPage: typeof page, permit?: string) => {
      const registration = await host.registration(caller);
      assert.equal(registration.outcome, "challenge");
      const credential = await browserPage.evaluate(async options => {
        const registered = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
        return (registered as PublicKeyCredential).toJSON() as RegistrationResponseJSON;
      }, registration.options);
      assert.deepEqual(await host.register(caller, { id: registration.id, response: credential }, permit), { outcome: "verified" });
    };
    await register(page, permit);

    const action = "save-key";
    const content = '{"slot":"one"}';
    let writes = 0;
    const perform = () => { writes += 1; return Promise.resolve(); };
    const assertion = async (question = host.question(caller, action, content), requireUv = true) => {
      const challenge = await question;
      assert.equal(challenge.outcome, "challenge");
      const response = await page.evaluate(async ({ options, requireUv }) => {
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
        if (!requireUv) publicKey.userVerification = "discouraged";
        return ((await navigator.credentials.get({ publicKey })) as PublicKeyCredential).toJSON() as AuthenticationResponseJSON;
      }, { options: challenge.options, requireUv });
      return { id: challenge.id, response };
    };
    for (const changed of [{ caller: other }, { caller: { ...caller, origin: `http://localhost:${address.port - 1}` } }, { action: "lift-stop" }, { content: "other" }]) {
      const proof = await assertion();
      assert.deepEqual(await host.write(changed.caller ?? caller, changed.action ?? action, changed.content ?? content, proof, perform), { outcome: "refused" });
      assert.deepEqual(await host.write(caller, action, content, proof, perform), { outcome: "refused" });
    }
    const old = await assertion();
    now += 2 * 60_000;
    assert.deepEqual(await host.write(caller, action, content, old, perform), { outcome: "refused" });
    await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
    assert.deepEqual(await host.write(caller, action, content, await assertion(undefined, false), perform), { outcome: "refused" });
    await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
    for (const expectedWrites of [1, 2]) {
      const proof = await assertion();
      assert.deepEqual(await host.write(caller, action, content, proof, perform), { outcome: "verified" });
      assert.equal(writes, expectedWrites);
      assert.deepEqual(await host.write(caller, action, content, proof, perform), { outcome: "refused" });
    }
    assert.deepEqual(await host.recover(other), { outcome: "verified" });
    const replacement = await browser.newPage();
    await replacement.goto(origin);
    const replacementCdp = await replacement.context().newCDPSession(replacement);
    await replacementCdp.send("WebAuthn.enable");
    await replacementCdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
    });
    await register(replacement);
    const pending = await host.status(other);
    assert.ok("activatesAt" in pending && pending.activatesAt !== undefined);
    assert.deepEqual(await host.write(caller, action, content, undefined, perform), { outcome: "closed" });
    assert.deepEqual(await host.cancel(other, await assertion(host.cancellationQuestion(other))), { outcome: "verified" });
    const status = await host.status(other);
    assert.ok("notices" in status);
    assert.equal(status.recoveryAt, undefined);
    assert.equal(status.activatesAt, undefined);
    assert.equal(status.keyCount, 1);
    assert.ok(status.notices.some(event => event.kind === "recovery"));
  } finally {
    await browser.close();
  }
});
