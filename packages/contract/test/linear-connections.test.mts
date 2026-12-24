import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { LINEAR_KEY_MAX, LINEAR_VAULT_MAX_ROWS, linearConnectionChangeSchema, linearConnectionsResponseSchema, linearWebhookRowsSchema } from "../src/linear-connections.ts";

void test("a Linear change is refused, never rewritten, when its name, workspace or key breaks the shared rules", () => {
  const add = { operation: "add", name: "personal", workspace: "trig-point", key: "lin_api_fixture" };
  assert.deepEqual(linearConnectionChangeSchema.parse(add), add);
  assert.deepEqual(linearConnectionChangeSchema.parse({ operation: "remove", name: "personal" }), { operation: "remove", name: "personal" });
  const refused = [
    ["untrimmed name", { ...add, name: " personal" }],
    ["empty name", { ...add, name: "" }],
    ["long name", { ...add, name: "n".repeat(201) }],
    ["untrimmed workspace", { ...add, workspace: "trig-point " }],
    ["uppercase workspace", { ...add, workspace: "Trig-Point" }],
    ["key with whitespace", { ...add, key: "lin_api fixture" }],
    ["empty key", { operation: "replace", name: "personal", key: "" }],
    ["long key", { ...add, key: "k".repeat(LINEAR_KEY_MAX + 1) }],
    ["workspace on replace", { operation: "replace", name: "personal", workspace: "trig-point", key: "lin_api_fixture" }],
  ] as const;
  assert.deepEqual(refused.filter(([, change]) => linearConnectionChangeSchema.safeParse(change).success).map(([name]) => name), []);
});

void test("the Linear connections reply holds only public fields: a config row may lack a workspace and a check time, and nothing else is allowed", () => {
  const reply = { rows: [{ name: "personal", workspace: null, source: "config", checkedAt: null, webhook: null }, { name: "work", workspace: "work", source: "settings", checkedAt: "2026-12-11T12:00:00.000Z", webhook: "on" }], writable: false };
  assert.deepEqual(linearConnectionsResponseSchema.parse(reply), reply);
  assert.equal(linearConnectionsResponseSchema.safeParse({ ...reply, rows: [{ ...reply.rows[1], key: "lin_api_fixture" }] }).success, false);
  assert.equal(linearConnectionsResponseSchema.safeParse({ ...reply, rows: [{ ...reply.rows[1], secret: "5e".repeat(32) }] }).success, false);
  assert.equal(linearConnectionsResponseSchema.safeParse({ rows: reply.rows }).success, false);
});

void test("the webhook vault holds one active webhook for each organization, and a cleanup row may stand beside it without a secret", () => {
  const active = () => ({ organizationId: randomUUID(), workspace: "acme", webhookId: randomUUID(), secret: "5e".repeat(32), createdAt: "2026-12-23T12:00:00.000Z" });
  const first = active();
  const cleanup = { organizationId: first.organizationId, webhookId: randomUUID() };
  assert.deepEqual(linearWebhookRowsSchema.parse([first, active(), cleanup]).length, 3);
  const refused = [
    ["two active rows for one organization", [first, { ...active(), organizationId: first.organizationId }]],
    ["one webhook in two rows", [first, { ...cleanup, webhookId: first.webhookId }]],
    ["a secret that is not 64 hex digits", [{ ...first, secret: "5e" }]],
    ["an unknown field", [{ ...first, url: "/linear" }]],
    ["a cleanup row with a secret", [{ ...cleanup, secret: first.secret }]],
    ["more rows than the vault may hold", Array.from({ length: LINEAR_VAULT_MAX_ROWS + 1 }, active)],
  ] as const;
  assert.deepEqual(refused.filter(([, rows]) => linearWebhookRowsSchema.safeParse(rows).success).map(([name]) => name), []);
});
