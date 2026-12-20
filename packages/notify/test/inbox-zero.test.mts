import assert from "node:assert/strict";
import test from "node:test";
import { applyRules, renderNotification } from "../src/event.ts";
import { adaptInboxZeroWebhook, sourceInput } from "../src/inbox-zero.ts";
import { capturedInboxZeroWebhookPayload } from "./support/inbox-zero-webhook.captured.fixture.mts";

void test("captured Inbox Zero payload passes rules and renders the sender above the subject", () => {
  const result = adaptInboxZeroWebhook(capturedInboxZeroWebhookPayload);
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.event.kind, "dm");
  assert.equal(result.event.sender, "Alex Example");
  assert.equal(result.event.channel, "");
  assert.equal(result.event.title, capturedInboxZeroWebhookPayload.email.subject);
  assert.equal(result.event.body, capturedInboxZeroWebhookPayload.email.subject);
  assert.equal(result.event.sourceId, capturedInboxZeroWebhookPayload.email.messageId);
  assert.equal(result.event.account, `inbox-zero:${capturedInboxZeroWebhookPayload.executedRule.ruleId}`);
  assert.deepEqual(sourceInput("email", capturedInboxZeroWebhookPayload), result.event);
  assert.deepEqual(applyRules(result.event), { pass: true, rule: "dm" });
  assert.deepEqual(applyRules({ ...result.event, kind: "direct" }), { pass: false, reason: "not-priority" });
  assert.deepEqual(applyRules({ ...result.event, kind: "direct" }, ["confirm"]), { pass: true, rule: "keyword" });
  assert.deepEqual(renderNotification(result.event), {
    title: "Alex Example",
    message: capturedInboxZeroWebhookPayload.email.subject,
  });
});

void test("Inbox Zero uses the From address when the sender has no display name", () => {
  const payload = {
    ...capturedInboxZeroWebhookPayload,
    email: { ...capturedInboxZeroWebhookPayload.email, from: "jane@invalid" },
  };
  const result = adaptInboxZeroWebhook(payload);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.event.sender, "jane@invalid");
});
