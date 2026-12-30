import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { WebSocket } from "ws";
import { chromium } from "playwright";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { LOCAL_SIGN_IN_CODE_MS, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_FILE_NAME, LOCAL_SIGN_IN_PAGE_PATH, LOCAL_SIGN_IN_PATH, PERSON_CHECK_CHALLENGE_MS, PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_FILE_NAME, PERSON_CHECK_FIRST_KEY_SAVED, PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED, PERSON_CHECK_LATCH_FILE_NAME, PERSON_CHECK_DAMAGED, PROVIDER_KEYS_PATH, PERSON_CHECK_PATH, PERSON_CHECK_REFUSED, PERSON_CHECK_NO_AUTHENTICATOR, SAVE_PROVIDER_KEY, PERSON_CHECK_UNCHANGED, parseClientMessage, PERSON_CHECK_RECOVERY_FILE_NAME, PERSON_CHECK_RECOVERY_PENDING, PERSON_CHECK_RECOVERY_SAVED, PERSON_CHECK_SIGN_IN_RECOVERY, PERSON_CHECK_WAIT_MS, PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX, SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import { decodeSocketText } from "@cairn/contract/fleet";
import { CorpusApprovalHandler } from "../src/corpus-approval/index.ts";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { runClientHello } from "../src/handshake/hello.ts";
import type { SidecarConnection } from "../src/sidecar.ts";
import { openPersonChecks } from "../src/person-check.ts";
import { savePersonRecoveryPermit, savePersonSetupPermit } from "../src/person-check-store.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, closeTestSidecar, sidecarConfig, startHandshakeTestSidecar, TEST_HANG_CEILING_MILLISECONDS, VALID_TOKEN } from "../test/helpers.mts";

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

void test("two browser sign-ins require separate verified answers and a replacement grants recovery only", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const home = await mkdtemp(join(tmpdir(), "person-sign-in-browser-"));
  const personCheckPath = join(home, PERSON_CHECK_FILE_NAME);
  let now = Date.now();
  const handle = await startHandshakeTestSidecar({
    ...sidecarConfig({ authToken: VALID_TOKEN }), hostMode: "local",
    webBuildDirectory: fileURLToPath(new URL("../../../apps/web/dist", import.meta.url)),
  }, { localSignIns: { path: join(home, LOCAL_SIGN_IN_FILE_NAME), personCheckPath, now: () => now, onDiagnostic: context.diagnostic.bind(context) } });
  context.after(async () => {
    await closeTestSidecar(handle);
    await rm(home, { recursive: true, force: true });
  });
  const origin = `http://localhost:${handle.address.port}`;
  const mintPage = async (recovery = false) => {
    const minted = await fetch(origin + LOCAL_SIGN_IN_CODE_PATH, { method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` } });
    assert.equal(minted.status, 200);
    const { code } = await minted.json() as { code: string };
    if (recovery) await savePersonRecoveryPermit(home, code);
    return `${origin}${LOCAL_SIGN_IN_PAGE_PATH}#code=${code}`;
  };
  const browser = await chromium.launch({ headless: true, env: { HOME: home, TMPDIR: home, PATH: process.env.PATH } });
  try {
    const enrolling = await browser.newPage();
    await enrolling.goto(await mintPage());
    await enrolling.waitForFunction(() => localStorage.getItem("cairn.sign-in") !== null);
    const heldBeforeEnrollment = await enrolling.evaluate(() => localStorage.getItem("cairn.sign-in"));
    const enrollCdp = await enrolling.context().newCDPSession(enrolling);
    await enrollCdp.send("WebAuthn.enable");
    const options = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true } as const;
    const { authenticatorId } = await enrollCdp.send("WebAuthn.addVirtualAuthenticator", { options });
    await enrolling.goto(await mintPage(true));
    await enrolling.getByRole("button", { name: "Set up device key" }).click();
    await enrolling.getByRole("button", { name: "Register device key" }).click();
    await enrolling.getByText(PERSON_CHECK_FIRST_KEY_SAVED, { exact: true }).waitFor();
    assert.equal(await enrolling.evaluate(() => localStorage.getItem("cairn.sign-in")), heldBeforeEnrollment);
    const { credentials } = await enrollCdp.send("WebAuthn.getCredentials", { authenticatorId });
    const post = (reply: { url(): string; request(): { method(): string } }) => new URL(reply.url()).pathname === LOCAL_SIGN_IN_PATH && reply.request().method() === "POST";
    const signIns = new Set<string>();
    let signedInPage = enrolling;
    let signedInCdp = enrollCdp;
    let signedInAuthenticator = authenticatorId;
    let originalCounter = credentials[0]!.signCount;
    const signInWithOriginal = async (delay: boolean) => {
      const page = await browser.newPage();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("WebAuthn.enable");
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options });
      const enrolled = credentials[0]!;
      await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: { ...enrolled, signCount: originalCounter } });
      const asked = page.waitForResponse(post);
      await page.goto(await mintPage());
      assert.equal((await (await asked).json() as { outcome?: string }).outcome, "challenge");
      const verify = page.getByRole("button", { name: "Verify", exact: true });
      await verify.waitFor();
      assert.equal(await page.getByRole("button", { name: "Replace key" }).count(), 0);
      if (delay) now += LOCAL_SIGN_IN_CODE_MS + 1;
      const answer = page.waitForResponse(post);
      await verify.click();
      const { signIn, error } = await (await answer).json() as { signIn?: string; error?: string };
      assert.ok(typeof signIn === "string", error ?? "missing sign-in");
      await page.waitForFunction(token => localStorage.getItem("cairn.sign-in") === token, signIn);
      signIns.add(signIn);
      signedInPage = page;
      signedInCdp = cdp;
      signedInAuthenticator = authenticatorId;
      originalCounter += 1;
    };
    await signInWithOriginal(true);
    await signInWithOriginal(true);
    assert.equal(signIns.size, 2);
    const recovery = await browser.newPage();
    const recoveryCdp = await recovery.context().newCDPSession(recovery);
    await recoveryCdp.send("WebAuthn.enable");
    await recoveryCdp.send("WebAuthn.addVirtualAuthenticator", { options });
    const replace = async (page: typeof recovery, held: string | null) => {
      await page.bringToFront();
      await page.goto(await mintPage(true));
      await page.getByRole("button", { name: "Replace key" }).click();
      await page.getByText(PERSON_CHECK_SIGN_IN_RECOVERY, { exact: true }).waitFor();
      const saved = page.waitForResponse(post);
      await page.getByRole("button", { name: "Register replacement" }).click();
      assert.deepEqual(await (await saved).json(), { error: PERSON_CHECK_RECOVERY_SAVED });
      await page.getByText(PERSON_CHECK_RECOVERY_SAVED, { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => localStorage.getItem("cairn.sign-in")), held);
    };
    const held = await signedInPage.evaluate(() => localStorage.getItem("cairn.sign-in"));
    assert.ok(held);
    const original = credentials[0]!;
    await signedInCdp.send("WebAuthn.removeCredential", { authenticatorId: signedInAuthenticator, credentialId: original.credentialId });
    await replace(signedInPage, held);
    await signedInCdp.send("WebAuthn.addCredential", { authenticatorId: signedInAuthenticator, credential: { ...original, signCount: originalCounter } });
    await assert.rejects(readFile(join(home, PERSON_CHECK_RECOVERY_FILE_NAME)), { code: "ENOENT" });
    const cancel = signedInPage.getByRole("button", { name: "Cancel replacement", exact: true });
    await signedInPage.getByText(PERSON_CHECK_RECOVERY_PENDING, { exact: true }).waitFor();
    const cancellationQuestion = signedInPage.waitForResponse(post);
    await cancel.click();
    assert.equal((await (await cancellationQuestion).json() as { outcome?: string }).outcome, "challenge");
    const verifyCancel = signedInPage.getByRole("button", { name: "Verify", exact: true });
    await verifyCancel.waitFor();
    const cancelled = signedInPage.waitForResponse(post);
    await verifyCancel.click();
    assert.equal((await cancelled).status(), 200);
    await cancel.waitFor({ state: "hidden" });
    assert.equal(await signedInPage.getByText(PERSON_CHECK_RECOVERY_SAVED, { exact: true }).count(), 0);
    const restored = await openPersonChecks(personCheckPath, () => now).status({ origin, signIn: "status", live: () => true });
    assert.ok("recoveryAt" in restored);
    assert.equal(restored.recoveryAt, undefined);
    assert.equal(restored.activatesAt, undefined);
    originalCounter += 1;
    await signInWithOriginal(false);
    assert.equal(signIns.size, 3);
    await replace(recovery, null);
    await recovery.goto(await mintPage());
    await recovery.getByRole("alert").filter({ hasText: PERSON_CHECK_RECOVERY_PENDING }).waitFor();
    now += PERSON_CHECK_WAIT_MS;
    await recovery.goto(await mintPage());
    const verify = recovery.getByRole("button", { name: "Verify", exact: true });
    await verify.waitFor();
    const recovered = recovery.waitForResponse(post);
    await verify.click();
    assert.equal(typeof (await (await recovered).json() as { signIn?: string }).signIn, "string");
  } finally {
    await browser.close();
  }
});

void test("Settings explains a provider save before WebAuthn, cancels cleanly, and accepts one verified write", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const home = await mkdtemp(join(tmpdir(), "person-settings-browser-"));
  const personCheckPath = join(home, PERSON_CHECK_FILE_NAME);
  let now = Date.now();
  const permit = await savePersonSetupPermit(personCheckPath, now);
  const saved: string[] = [];
  let gatewayRefuses = false;
  let expireAtDispatch = false;
  let expiredDispatches = 0;
  let expireAtCommit = false;
  let approvalRequired = true;
  let approvalReadFails = false;
  let approvalSaveUnknown = false;
  const corpusNode = "host";
  let controlEpoch = "ready";
  let publishEpoch: (() => void) | undefined;
  let readingHeld: Promise<void> | undefined;
  const rootId = "a".repeat(64);
  const approval = new CorpusApprovalHandler({
    authority: new MachineAuthorityRegistry({ sendOnControlLeg: assert.fail }),
    canonicalNodeId: corpusNode, epochFor: () => controlEpoch, callDeadlineMs: 5_000,
    onRefusal: context.diagnostic.bind(context),
    local: { requirePerson: true, onDiagnostic: error => { throw new Error("Unexpected approval writer failure", { cause: error }); }, writer: {
      read: async () => {
        await readingHeld;
        return approvalReadFails ? { outcome: "refused" } : { outcome: "state", rootId, approvalRequired };
      },
      save: (input, check) => {
        if (expireAtCommit) now += PERSON_CHECK_CHALLENGE_MS;
        check();
        if (approvalSaveUnknown) return Promise.resolve({ outcome: "unknown" });
        approvalRequired = input.approvalRequired;
        return Promise.resolve({ outcome: "state", rootId, approvalRequired });
      },
    } },
  });
  const handle = await startHandshakeTestSidecar({
    ...sidecarConfig({ authToken: VALID_TOKEN }), hostMode: "local",
    webBuildDirectory: fileURLToPath(new URL("../../../apps/web/dist", import.meta.url)),
  }, {
    localSignIns: { path: join(home, LOCAL_SIGN_IN_FILE_NAME), personCheckPath, now: () => now },
    nodeId: corpusNode,
    onConnection(connection) {
      connection.socket.on("message", raw => {
        const frame = parseClientMessage(JSON.parse(decodeSocketText(raw)));
        if (frame.type === "agent.feed.subscribe") {
          publishEpoch = () => connection.socket.send(JSON.stringify({ type: "agent.feed.status", status: "feed-available", nodeId: corpusNode, corpusApprovalEpoch: controlEpoch }));
          publishEpoch();
        }
        if (frame.type === "corpus.approval") {
          void approval.handle(frame, { ...connection, ownerId: connection.ownerId!, signal: context.signal }).then(
            reply => connection.socket.send(JSON.stringify(reply)), context.diagnostic.bind(context));
        }
      });
    },
    providerKeys: {
      dispatch: (request, live) => {
        if (request.op === "list") return Promise.resolve({ status: "paid", names: [] });
        if (expireAtDispatch) { expiredDispatches += 1; now += PERSON_CHECK_CHALLENGE_MS; }
        if (!live()) return Promise.resolve(undefined);
        if (gatewayRefuses) return Promise.resolve({ status: "unavailable", reason: "write-refused" });
        if (request.op === "add") saved.push(request.key);
        return Promise.resolve({ status: "added", fingerprint: "a".repeat(64) });
      },
      onDiagnostic: context.diagnostic.bind(context),
    },
  });
  context.after(async () => { await closeTestSidecar(handle); await rm(home, { recursive: true, force: true }); });
  const origin = `http://localhost:${handle.address.port}`;
  const browser = await chromium.launch({ headless: true, env: { HOME: home, TMPDIR: home, PATH: process.env.PATH } });
  try {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
    });
    const minted = await fetch(origin + LOCAL_SIGN_IN_CODE_PATH, { method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` } });
    const { code } = await minted.json() as { code: string };
    await page.goto(`${origin}${LOCAL_SIGN_IN_PAGE_PATH}#code=${code}`);
    await page.waitForFunction(() => localStorage.getItem("cairn.sign-in") !== null);
    await page.goto(origin + "/settings");
    const open = async (key: string) => {
      const field = page.getByLabel("OpenAI API key", { exact: true });
      const form = field.locator("xpath=ancestor::form");
      await form.getByLabel("Paid key name").fill("example");
      await field.fill(key);
      await form.getByRole("button", { name: "Add paid key" }).click();
    };
    const dialog = page.getByRole("dialog", { name: "Confirm saving this provider key." });
    const key = ["sk", randomUUID()].join("-");
    await open(key);
    await dialog.getByText("Confirm saving this provider key.", { exact: true }).waitFor();
    await dialog.getByText("Run cairn open --recover-key on the host.").waitFor();
    await dialog.getByText("After setup, close this dialog and try again.").waitFor();
    const posted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const replied = Promise.withResolvers<void>();
    await page.route(`**${PERSON_CHECK_PATH}`, async route => {
      const body = route.request().postDataJSON() as { proof?: object };
      if (body.proof === undefined) return route.fallback();
      posted.resolve();
      await release.promise;
      try { await route.fulfill({ json: { outcome: "refused" } }); }
      finally { replied.resolve(); }
    });
    try {
      await dialog.getByLabel("Setup permit").fill(permit);
      await dialog.getByRole("button", { name: "Set up device key" }).click();
      await posted.promise;
      await page.keyboard.press("Escape");
      await page.getByText("Change cancelled. Device key setup may have finished.", { exact: true }).waitFor();
      assert.deepEqual(saved, []);
    } finally { release.resolve(); }
    await replied.promise;
    await page.unroute(`**${PERSON_CHECK_PATH}`);
    await open(key);
    await dialog.getByLabel("Setup permit").fill(` ${permit} `);
    await dialog.getByRole("button", { name: "Set up device key" }).click();
    await dialog.getByRole("button", { name: "Verify" }).waitFor();
    assert.deepEqual(saved, []);
    await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: false });
    await dialog.getByRole("button", { name: "Verify" }).click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.getByText(PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED, { exact: true }).waitFor();
    assert.deepEqual(saved, []);
    await cdp.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: true });
    await rm(personCheckPath);
    await rm(join(home, PERSON_CHECK_LATCH_FILE_NAME));
    const retryPermit = await savePersonSetupPermit(personCheckPath, now);
    await open(key);
    await dialog.getByLabel("Setup permit").fill(retryPermit);
    await dialog.getByRole("button", { name: "Set up device key" }).click();
    await dialog.getByRole("button", { name: "Verify" }).waitFor();
    await page.route(`**${PROVIDER_KEYS_PATH}`, route => route.request().method() === "POST"
      ? route.fulfill({ status: 403, json: { reason: PERSON_CHECK_REFUSED } }) : route.fallback());
    await dialog.getByRole("button", { name: "Verify" }).click();
    await page.getByText("Device key saved. Provider key save cancelled.", { exact: true }).waitFor();
    await page.unroute(`**${PROVIDER_KEYS_PATH}`);
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "OpenAI API key");
    assert.deepEqual(saved, []);
    expireAtDispatch = true;
    await open(key);
    await dialog.getByRole("button", { name: "Verify" }).click();
    await page.getByText(PERSON_CHECK_UNCHANGED, { exact: true }).waitFor();
    assert.deepEqual(saved, []);
    assert.equal(expiredDispatches, 1);
    expireAtDispatch = false;

    gatewayRefuses = true;
    await open(key);
    await dialog.getByRole("button", { name: "Verify" }).click();
    await page.getByText("Not added", { exact: true }).waitFor();
    gatewayRefuses = false;
    await open(key);
    await dialog.getByRole("button", { name: "Verify" }).click();
    await page.getByText("Added", { exact: true }).waitFor();
    assert.deepEqual(saved, [key]);

    const toggle = page.getByRole("switch", { name: /Require my approval/u });
    const approvalDialog = page.getByRole("dialog", { name: "Confirm publishing agent documents without approval." });
    await toggle.click();
    await approvalDialog.getByRole("button", { name: "Verify" }).waitFor();
    const releaseRead = Promise.withResolvers<void>();
    readingHeld = releaseRead.promise;
    try {
      controlEpoch = "changed";
      assert.ok(publishEpoch);
      publishEpoch();
      await page.getByText("Loading approval setting", { exact: true }).waitFor();
      await approvalDialog.getByRole("button", { name: "Cancel" }).click();
      await page.getByText(PERSON_CHECK_UNCHANGED, { exact: true }).waitFor();
    } finally {
      releaseRead.resolve();
    }
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[role="switch"]')?.disabled === false);
    assert.equal(await toggle.evaluate(element => element === document.activeElement), false, "a stale confirmation does not focus a later reading");

    expireAtCommit = true;
    await toggle.click();
    await approvalDialog.getByRole("button", { name: "Verify" }).click();
    await page.getByText(PERSON_CHECK_UNCHANGED, { exact: true }).waitFor();
    assert.equal(approvalRequired, true);
    expireAtCommit = false;

    for (const changes of [{ action: SAVE_PROVIDER_KEY }, { content: "b".repeat(64) }]) {
      const tamper = async (route: import("playwright").Route) => route.continue({ postData: {
        ...route.request().postDataJSON() as object, ...changes,
      } });
      await page.route(`**${PERSON_CHECK_PATH}`, tamper, { times: 1 });
      await toggle.click();
      await approvalDialog.getByRole("button", { name: "Verify" }).click();
      await page.getByText(PERSON_CHECK_UNCHANGED, { exact: true }).waitFor();
      assert.equal(approvalRequired, true);
    }
    await toggle.click();
    await approvalDialog.getByRole("button", { name: "Verify" }).click();
    await page.waitForFunction(() => {
      const control = document.querySelector<HTMLInputElement>('input[role="switch"]');
      return control !== null && !control.checked && document.activeElement === control;
    });
    assert.equal(approvalRequired, false);

    approvalSaveUnknown = true;
    approvalReadFails = true;
    await toggle.click();
    await page.getByRole("dialog", { name: "Confirm requiring approval for agent documents." })
      .getByRole("button", { name: "Verify" }).click();
    const reload = page.getByRole("button", { name: "Reload setting" });
    await reload.waitFor();
    approvalReadFails = false;
    await reload.click();
    await page.waitForFunction(() => {
      const control = document.querySelector<HTMLInputElement>('input[role="switch"]');
      return control !== null && !control.disabled;
    });
    assert.equal(await toggle.evaluate(element => element === document.activeElement), false);

    await page.route(`**${PROVIDER_KEYS_PATH}`, async route => {
      if ((route.request().postDataJSON() as { op: string }).op === "add") await writeFile(personCheckPath, "damaged");
      await route.continue();
    });
    await open(key);
    await dialog.getByRole("button", { name: "Verify" }).click();
    await page.getByText(PERSON_CHECK_DAMAGED, { exact: true }).waitFor();
    await page.unroute(`**${PROVIDER_KEYS_PATH}`);
    await open(key);
    await dialog.getByText(PERSON_CHECK_DAMAGED, { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(saved, [key]);
    const noKeyHome = await mkdtemp(join(home, "no-authenticator-"));
    const withoutKey = await startHandshakeTestSidecar({
      ...sidecarConfig({ authToken: VALID_TOKEN }), hostMode: "local", localPersonCheckWithoutAuthenticator: true,
      webBuildDirectory: fileURLToPath(new URL("../../../apps/web/dist", import.meta.url)),
    }, {
      localSignIns: { path: join(noKeyHome, LOCAL_SIGN_IN_FILE_NAME), personCheckPath: join(noKeyHome, PERSON_CHECK_FILE_NAME) },
      providerKeys: {
        dispatch: request => Promise.resolve(request.op === "list" ? { status: "paid", names: [] }
          : { status: "added", fingerprint: "a".repeat(64) }),
        onDiagnostic: context.diagnostic.bind(context),
      },
    });
    try {
      const address = `http://localhost:${withoutKey.address.port}`;
      const reply = await fetch(address + LOCAL_SIGN_IN_CODE_PATH, { method: "POST", headers: { authorization: `Bearer ${VALID_TOKEN}` } });
      assert.equal(reply.status, 200);
      const { code } = await reply.json() as { code: string };
      await page.goto(`${address}${LOCAL_SIGN_IN_PAGE_PATH}#code=${code}`);
      await page.waitForFunction(() => localStorage.getItem("cairn.sign-in") !== null);
      await page.goto(address + "/settings");
      await open(key);
      await dialog.getByText(PERSON_CHECK_NO_AUTHENTICATOR, { exact: true }).waitFor();
      await dialog.getByRole("button", { name: "Continue" }).click();
      await page.getByText(`Added. ${PERSON_CHECK_NO_AUTHENTICATOR}`, { exact: true }).waitFor();
    } finally {
      await page.close();
      await closeTestSidecar(withoutKey);
    }
  } finally {
    await browser.close();
  }
});


void test("the web address registers a virtual device key and requires it after 24 hours", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const home = await mkdtemp(join(tmpdir(), "person-web-browser-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const key = { ...await exportJWK(publicKey), kid: "smoke", alg: "RS256" };
  const operator = "operator@example.invalid";
  const assertion = await new SignJWT({ type: "app", email: operator }).setProtectedHeader({ alg: "RS256", kid: key.kid })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG).setExpirationTime("1h").sign(privateKey);
  const origin = `https://${["cairn", "example", "invalid"].join(".")}`;
  const config = sidecarConfig({ access: true, authToken: VALID_TOKEN });
  let now = Date.now();
  const saved: string[] = [];
  const connected = Promise.withResolvers<SidecarConnection>();
  const handle = await startHandshakeTestSidecar({ ...config, allowedOrigins: [origin], access: { ...config.access!, operatorEmail: operator } }, {
    onConnection: connected.resolve,
    accessKeySet: createLocalJWKSet({ keys: [key] }), personWebOrigin: origin,
    localSignIns: { path: join(home, LOCAL_SIGN_IN_FILE_NAME), personCheckPath: join(home, PERSON_CHECK_FILE_NAME), now: () => now },
    providerKeys: { onDiagnostic: context.diagnostic.bind(context), dispatch: (request, live) => {
      assert.ok(live() && request.op === "add");
      saved.push(request.key);
      return Promise.resolve({ status: "added", fingerprint: "a".repeat(64) });
    } },
  });
  context.after(() => closeTestSidecar(handle));
  const socket = new WebSocket(`ws://localhost:${handle.address.port}/ws`, SIDECAR_AUTH_SUBPROTOCOL, {
    origin, headers: { "cf-access-jwt-assertion": assertion },
  });
  context.after(() => socket.terminate());
  await once(socket, "open");
  await runClientHello(socket, { requestId: "web-person", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [], timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS });
  const check = (await connected.promise).personWriteCheck;
  assert.ok(check);
  const browser = await chromium.launch({ headless: true, env: { HOME: home, TMPDIR: home, PATH: process.env.PATH } });
  context.after(() => browser.close());
  const page = await browser.newPage();
  await page.route(`${origin}/**`, async route => {
    const request = route.request();
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: "<title>Cairn device check</title>" });
    const response = await route.fetch({ url: `http://localhost:${handle.address.port}${new URL(request.url()).pathname}`,
      headers: { ...request.headers(), origin, "cf-access-jwt-assertion": assertion } });
    await route.fulfill({ response });
  });
  await page.goto(origin);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
  } });
  const post = (path: string, body: object, proof?: object) => page.evaluate(async ({ path, body, proof, header }) => {
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json",
      ...(proof === undefined ? {} : { [header]: JSON.stringify(proof) }) }, body: JSON.stringify(body) });
    return { status: response.status, reply: await response.json() as { outcome: string; id: string; options: object } };
  }, { path, body, proof, header: PERSON_CHECK_PROOF_HEADER });
  const input = { op: "add", balancer: "gemini", key: "f".repeat(38) };
  const { personCheckContentDigest } = await import("../src/person-check-http.ts");
  const fields = { action: SAVE_PROVIDER_KEY, content: personCheckContentDigest(input) };
  const register = { action: "register-web-key" };
  assert.equal((await post(PERSON_CHECK_PATH, fields)).reply.outcome, "no-web-key");
  const enrollment = (await post(PERSON_CHECK_PATH, register)).reply;
  assert.equal(enrollment.outcome, "challenge");
  const credential = (options: object, create: boolean) => page.evaluate(async ({ options, create }) => {
    const value = create
      ? await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options as PublicKeyCredentialCreationOptionsJSON) })
      : await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options as PublicKeyCredentialRequestOptionsJSON) });
    return (value as PublicKeyCredential).toJSON() as object;
  }, { options, create });
  assert.equal((await post(PERSON_CHECK_PATH, { ...register, proof: { id: enrollment.id, response: await credential(enrollment.options, true) } })).reply.outcome, "verified");
  assert.equal((await post(PROVIDER_KEYS_PATH, input)).status, 200);
  now += PERSON_CHECK_WAIT_MS;
  assert.equal((await post(PROVIDER_KEYS_PATH, input)).status, 403);
  const question = (await post(PERSON_CHECK_PATH, fields)).reply;
  assert.equal(question.outcome, "challenge");
  assert.equal((await post(PROVIDER_KEYS_PATH, input, { id: question.id, response: await credential(question.options, false) })).status, 200);
  const socketQuestion = (await post(PERSON_CHECK_PATH, fields)).reply;
  assert.equal(socketQuestion.outcome, "challenge");
  const socketProof = { id: socketQuestion.id, response: await credential(socketQuestion.options, false) as AuthenticationResponseJSON };
  const socketWrite = context.mock.fn(() => Promise.resolve());
  assert.equal((await check(fields.action, fields.content, socketProof, socketWrite)).outcome, "verified");
  assert.equal(socketWrite.mock.callCount(), 1);
  assert.equal((await check(fields.action, fields.content, undefined, socketWrite)).outcome, "required");
  assert.equal(saved.length, 2);
});
