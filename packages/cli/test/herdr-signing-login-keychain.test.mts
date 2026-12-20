import assert from "node:assert/strict";
import { test } from "node:test";
import { HERDR_SIGNING_SECURITY_PROGRAM } from "@cairn/contract/config";
import { readLoginKeychainPath } from "../src/herdr-signing/login-keychain.ts";
import { fakeLoginKeychain } from "./helpers/login-keychain.mts";

await test("login lookup uses exactly the bare argv and resolves one quoted absolute path", async () => {
  const expected = "/tmp/tester/Library/Keychains/login.keychain-db";
  const result = await readLoginKeychainPath((request) => {
    assert.equal(request.program, HERDR_SIGNING_SECURITY_PROGRAM);
    assert.deepEqual(request.arguments, ["login-keychain"]);
    return Promise.resolve(fakeLoginKeychain(request, `    ${JSON.stringify(expected)}\n`));
  });
  assert.equal(result, expected);
});
