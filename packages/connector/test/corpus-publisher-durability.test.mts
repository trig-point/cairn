import assert from "node:assert/strict";
import test from "node:test";
import { interpretPublisherReply } from "../src/corpus/publisher-reply.ts";

void test("publisher parser preserves durability and pre-publish refusal codes for the executor", () => {
  for (const code of ["DURABILITY_UNCONFIRMED", "PUBLISHER_ORPHANED", "ALREADY_EXISTS"]) {
    assert.deepEqual(interpretPublisherReply("write", {isError: true, text: `[${code}] refused`, stderr: ""}),
      {outcome: "publisher-rejected", code, message: "refused"});
  }
});
