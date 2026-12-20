import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import { deliverChildInput } from "../src/child-input.ts";

void test("a stdin destroyed but not yet closed reports the input undelivered", async () => {
  let finishDestroy: ((error: Error | null) => void) | undefined;
  const stdin = new Writable({ write: (_chunk, _encoding, callback) => callback(), destroy: (_error, callback) => { finishDestroy = callback; } });
  stdin.destroy();
  assert.equal(stdin.closed, false);
  const delivered = deliverChildInput(stdin, "release\n");
  finishDestroy?.(null);
  assert.match((await delivered)?.message ?? "delivered", /already closed/u);
});
