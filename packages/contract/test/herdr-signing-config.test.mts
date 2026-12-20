import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveHerdrSigningRollbackRecord, resolveHerdrSigningStateDirectory } from "../src/config.ts";

void test("signing state is account-wide, requires an absolute home, and target-specific rollback records do not collide", () => {
  assert.equal(resolveHerdrSigningStateDirectory(), join(userInfo().homedir, ".local", "state", "cairn", "herdr-signing"));
  assert.throws(() => resolveHerdrSigningStateDirectory(""), /must be absolute/);
  assert.throws(() => resolveHerdrSigningStateDirectory("relative"), /must be absolute/);
  const state = resolveHerdrSigningStateDirectory("/fixture/account");
  assert.equal(state, join("/fixture/account", ".local", "state", "cairn", "herdr-signing"));
  assert.notEqual(resolveHerdrSigningRollbackRecord(state, "/service/first"), resolveHerdrSigningRollbackRecord(state, "/service/second"));
  assert.equal(resolveHerdrSigningRollbackRecord(state, "/service/first"), resolveHerdrSigningRollbackRecord(state, "/service/first"));
});
