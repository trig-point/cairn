import assert from "node:assert/strict";
import test from "node:test";
import { applyRules, notificationEventSchema, renderNotification } from "../src/event.ts";
import { event } from "./support.mts";

void test("DM, mention, VIP and keyword pass; channel, newsletter and ordinary direct events name their drop", () => {
  for (const [input, rule] of [
    [event({ kind: "dm" }), "dm"], [event({ kind: "mention" }), "mention"],
    [event({ kind: "direct", senderIsVip: true }), "vip"], [event({ kind: "keyword" }), "keyword"],
  ] as const) assert.deepEqual(applyRules(input), { pass: true, rule });
  assert.deepEqual(applyRules(event({ kind: "direct" })), { pass: false, reason: "channel-message" });
  assert.deepEqual(applyRules(event({ kind: "direct", newsletter: true })), { pass: false, reason: "newsletter" });
  assert.deepEqual(applyRules(event({ kind: "direct", channel: "" })), { pass: false, reason: "not-priority" });
  assert.deepEqual(applyRules(event({ kind: "direct", body: "An INCIDENT happened" }), ["incident"]), { pass: true, rule: "keyword" });
});

void test("event schema rejects missing, malformed, unknown and unsafe fields", () => {
  for (const invalid of [null, {}, { ...event(), source: "unknown" }, { ...event(), receivedAt: "yesterday" },
    { ...event(), senderIsVip: "true" }, { ...event(), link: "not a URL" }, { ...event(), link: "javascript:alert(1)" }, { ...event(), extra: true },
    { ...event(), body: "x".repeat(16_001) }]) assert.equal(notificationEventSchema.safeParse(invalid).success, false);
  assert.equal(notificationEventSchema.safeParse(event()).success, true);
});

void test("notification title uses sender and channel; body preserves at most 300 Unicode characters", () => {
  const rendered = renderNotification(event({ sender: "VIP\r\nSender", channel: "alerts", body: "🦊".repeat(301), title: "unused private subject" }));
  assert.equal(rendered.title, "VIP  Sender · alerts");
  assert.equal(Array.from(rendered.message).length, 300);
  assert.equal(rendered.message, "🦊".repeat(300));
  assert.ok(!rendered.title.includes("unused"));
});
