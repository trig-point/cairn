import assert from "node:assert/strict";
import test from "node:test";
import {
  GITHUB_WEB_ORIGIN, LOCAL_SIGN_IN_ENDED_ERROR, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_PATH, PERSON_CHECK_PATH,
  PERSON_CHECK_PROOF_HEADER, PERSON_CHECK_WEB_KEY_MISSING, SEND_WORKFLOW_CHANGE, personCheckContent,
} from "@cairn/contract";
import { createHash } from "node:crypto";
import { WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH, WORKFLOW_CHANGE_RETURN_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH } from "@cairn/contract/workflow-change-view";

import { LOCAL_SIGN_IN_STORAGE_KEY } from "../src/features/transport/localSignIn.ts";
import { launchBrowser } from "./support/launched-browser.mts";
import { openWorkflowChanges } from "./support/workflow-changes-page.mts";

launchBrowser();

const AT = "2026-12-27T18:00:00.000Z";
const listed = { id: "change-1", version: 3, repository: "acme/widgets", branch: "agent/proof", title: "Say goodbye", handedInAt: AT };
const text = { kind: "text", text: "on: push\n" } as const;
const view = {
  ...listed, head: "a".repeat(40), repositoryNumber: 1, defaultBranch: { name: "main", commit: "b".repeat(40) }, commitMessage: "Say goodbye",
  files: [{ path: ".github/workflows/ci.yml", change: "changed" as const, headMode: 0o100644, newText: "on: release\n", head: text, default: text }],
  otherFiles: [], complete: true, missing: [], digest: "d".repeat(64),
};

const answers = {
  list: { changes: [{ ...listed, files: [] }] },
  view: { outcome: "view" as const, view, sending: { state: "ready" as const }, lastPress: null },
};

void test("a local Send goes to GitHub and posts the returned approval after clearing the address", async (context) => {
  const signIn = "test browser sign-in";
  const change = await openWorkflowChanges(answers, `/${listed.id}`, {}, signIn);
  context.after(change.close);
  const { page, callback } = change;
  const code = "test approval code";
  const state = "test approval state";
  const authorize = `${GITHUB_WEB_ORIGIN}/login/oauth/authorize?state=${encodeURIComponent(state)}`;
  await page.route(authorize, (route) => {
    callback.search = new URLSearchParams({ code, state }).toString();
    return route.fulfill({ status: 302, headers: { location: callback.href } });
  });
  await page.route(`**${WORKFLOW_CHANGE_PRESS_API_PATH}`, (route) => route.fulfill({ json: { outcome: "github", url: authorize } }));
  const posted: { query: string; signIn: string | undefined; body: unknown }[] = [];
  await page.route(`**${WORKFLOW_CHANGE_VIEW_API_PATH}`, (route) => route.fulfill({ json: posted.length > 0 ? { ...answers.view,
    lastPress: { outcome: "sent", reason: null, commit: view.head, handedBack: true } } : answers.view }));
  await page.route(`**${WORKFLOW_CHANGE_RETURN_API_PATH}`, async (route) => {
    const request = route.request();
    posted.push({ query: new URL(page.url()).search, signIn: (await request.allHeaders())[LOCAL_SIGN_IN_HEADER], body: request.postDataJSON() });
    await route.fulfill(posted.length === 1 ? { json: { changeId: listed.id } }
      : { status: 400, json: { error: "GitHub did not return an approval. Start again." } });
  });
  const before = page.url();
  await page.getByRole("heading", { name: listed.title }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Send to GitHub" }).count(), 1);
  await page.getByRole("button", { name: "Send to GitHub" }).click();
  await page.getByRole("region", { name: "Last send" }).getByText("Sent", { exact: true }).waitFor();
  assert.equal(page.url(), before);
  assert.deepEqual(posted, [{ query: "", signIn, body: { code, state } }]);
  callback.search = "";
  await page.goto(callback.href);
  await page.getByRole("heading", { name: "Workflow changes", exact: true }).or(page.getByRole("alert")).first().waitFor();
  assert.equal(await page.getByRole("heading", { name: "Workflow changes", exact: true }).count(), 1);
  assert.equal(posted.length, 1);
});

void test("a local browser with an ended sign-in clears the approval from the address without posting it", async (context) => {
  const change = await openWorkflowChanges(answers, `/${listed.id}`, {}, "old sign-in");
  context.after(change.close);
  const { page, callback } = change;
  await page.route(`**${LOCAL_SIGN_IN_PATH}`, (route) => route.fulfill({ status: 401, json: { error: LOCAL_SIGN_IN_ENDED_ERROR } }));
  let posted = false;
  await page.route(`**${WORKFLOW_CHANGE_RETURN_API_PATH}`, (route) => { posted = true; return route.abort(); });
  callback.search = new URLSearchParams({ code: "test code", state: "test state" }).toString();
  await page.goto(callback.href);
  await page.getByRole("alert").or(page.getByRole("heading", { name: "Page not found" })).first().waitFor();
  assert.equal(new URL(page.url()).search, "");
  await page.getByRole("alert").filter({ hasText: "Run cairn open to sign in, then start again." }).waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), LOCAL_SIGN_IN_STORAGE_KEY), null);
  assert.equal(posted, false);
});

void test("a Discard confirmed offline fails there and then, and reconnecting sends nothing", async (context) => {
  const change = await openWorkflowChanges(answers, `/${listed.id}`);
  context.after(change.close);
  const { page, posts } = change;
  await page.getByRole("button", { name: "Send to GitHub" }).waitFor();
  await change.setOffline(true);
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
  await page.getByRole("alert").filter({ hasText: "The host didn't answer" }).waitFor();
  await page.clock.runFor(10_000);
  await page.getByText("Out of date. Reload the page.").waitFor();
  await change.setOffline(false);
  await page.clock.runFor(10_000);
  // The list is read again, so anything held for the reconnect is gone by now.
  await page.getByText("Out of date. Reload the page.").waitFor({ state: "hidden" });
  assert.deepEqual(posts, []);
});

void test("a load and a reload send nothing, Send posts the shown digest once, and Discard asks first", async (context) => {
  const title = "t".repeat(200);
  const newText = `# token is read-only${" ".repeat(500)}permissions: {}\n`;
  const wide = { ...view, title, commitMessage: title, files: [{ ...view.files[0]!, newText }] };
  const change = await openWorkflowChanges({ ...answers, view: { ...answers.view, view: wide } }, `/${listed.id}`, { viewport: { width: 390, height: 844 } });
  context.after(change.close);
  const { page, posts } = change;
  const send = page.getByRole("button", { name: "Send to GitHub" });
  await send.waitFor();
  await change.load();
  await send.waitFor();
  assert.equal(await page.locator("main").evaluate((main) => main.scrollWidth - main.clientWidth), 0);
  const long = page.locator("[data-row]").filter({ hasText: "permissions: {}" }).first();
  assert.equal(await long.locator("[data-line-number]").count(), 1);
  // Back again, the page still has the last answer, which Send must not trust.
  await page.getByRole("link", { name: "Back to changes" }).click();
  const release = change.holdViews();
  await page.getByRole("link", { name: listed.title }).click();
  await send.waitFor();
  assert.equal(await send.isDisabled(), true);
  release();
  await page.getByText("Out of date. Reload the page.").waitFor({ state: "hidden" });
  assert.equal(await send.isEnabled(), true);
  assert.deepEqual(posts, []);
  const fields = { id: listed.id, version: 3, digest: view.digest };
  const checks: unknown[] = [];
  await page.route(`**${PERSON_CHECK_PATH}`, (route) => {
    checks.push(route.request().postDataJSON());
    return route.fulfill({ json: { outcome: "no-web-key" } });
  });
  const person = page.getByRole("dialog", { name: "Confirm sending this workflow change." });
  await send.click();
  await person.getByText(PERSON_CHECK_WEB_KEY_MISSING).waitFor();
  await person.getByRole("button", { name: "Cancel" }).click();
  await send.and(page.locator(":enabled")).waitFor();
  assert.deepEqual(posts, []);
  await send.click();
  await person.getByRole("button", { name: "Continue" }).click();
  await page.getByText("The branch has moved.").waitFor();
  const check = { action: SEND_WORKFLOW_CHANGE, content: createHash("sha256").update(personCheckContent(fields)).digest("hex") };
  assert.deepEqual(checks, [check, check]);
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Discard change" });
  await confirm.waitFor();
  const press = { path: WORKFLOW_CHANGE_PRESS_API_PATH, body: fields };
  assert.deepEqual(posts, [press]);
  await confirm.getByRole("button", { name: "Discard" }).click();
  await page.getByRole("heading", { name: "Workflow changes" }).waitFor();
  assert.deepEqual(posts, [press, { path: WORKFLOW_CHANGE_DISCARD_API_PATH, body: { id: listed.id, version: 3 } }]);
});

void test("Send posts the device proof from its confirmation challenge", async context => {
  const change = await openWorkflowChanges(answers, `/${listed.id}`);
  context.after(change.close);
  const { page } = change;
  const answer = { id: "test-credential", type: "public-key" };
  await page.evaluate(response => {
    Object.defineProperty(navigator.credentials, "get", {
      value: () => Promise.resolve(Object.create(PublicKeyCredential.prototype, { toJSON: { value: () => response } })),
    });
  }, answer);
  const challengeId = "test-challenge";
  await page.route(`**${PERSON_CHECK_PATH}`, route => route.fulfill({
    json: { outcome: "challenge", id: challengeId, options: { challenge: "dGVzdA", userVerification: "required" } },
  }));
  const posted = page.waitForRequest(request => new URL(request.url()).pathname === WORKFLOW_CHANGE_PRESS_API_PATH);
  await page.getByRole("button", { name: "Send to GitHub" }).click();
  await page.getByRole("dialog", { name: "Confirm sending this workflow change." }).getByRole("button", { name: "Verify" }).click();
  assert.equal(await (await posted).headerValue(PERSON_CHECK_PROOF_HEADER), JSON.stringify({ id: challengeId, response: answer }));
  await page.getByText("The branch has moved.").waitFor();
});

void test("with no change left, the list page still clears the access it shows, by its press", async (context) => {
  const unproven = { pressId: "press-1", settingsUrl: `${GITHUB_WEB_ORIGIN}/settings/apps/authorizations`, problem: "GitHub gave no access." };
  const change = await openWorkflowChanges({ ...answers, list: { changes: [], unproven } });
  context.after(change.close);
  const { page, posts } = change;
  await page.getByText(unproven.problem).waitFor();
  await page.getByRole("button", { name: "I removed it" }).click();
  await page.getByRole("alert").filter({ hasText: "Reload the page." }).waitFor();
  assert.deepEqual(posts, [{ path: WORKFLOW_CHANGE_REMOVED_API_PATH, body: { pressId: "press-1" } }]);
});
