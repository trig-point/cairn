import assert from "node:assert/strict";
import test from "node:test";
import { linearTicketResponseSchema } from "../src/linear-ticket.ts";

void test("a ticket reply holds only its fixed fields, so a description or comment is refused", () => {
  const ticket = { key: "CAI-1", title: "Look up one ticket", status: { name: "In Progress", category: "started" }, project: null, updatedAt: "2026-12-05T12:00:00.000Z" };
  const reply = { outcome: "read", ticket, readAt: "2026-12-05T12:00:01.000Z" };
  assert.deepEqual(linearTicketResponseSchema.parse(reply), reply);
  for (const extra of [{ ...reply, ticket: { ...ticket, description: "private" } }, { ...reply, ticket: { ...ticket, comments: [] } }, { ...reply, description: "private" }]) {
    assert.equal(linearTicketResponseSchema.safeParse(extra).success, false);
  }
});
