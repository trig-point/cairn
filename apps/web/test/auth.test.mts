import assert from "node:assert/strict";
import test from "node:test";

import {
  clearStoredAuthToken,
  loginRedirectTarget,
  prepareLoginSubmission,
  readStoredAuthToken,
  storeAuthToken,
  type AuthStorage,
} from "../src/app/auth.ts";
import { webConfig } from "../src/app/config.ts";

const testRouterOrigin = "http://127.0.0.1";

class MemoryAuthStorage implements AuthStorage {
  private readonly values = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  public removeItem(key: string): void {
    this.values.delete(key);
  }
}

void test("stores and forgets the raw credential in the configured session key", () => {
  const storage = new MemoryAuthStorage();
  const credential = "opaque-session-credential";

  storeAuthToken(credential, storage);
  assert.equal(storage.getItem(webConfig.authTokenStorageKey), credential);
  assert.equal(readStoredAuthToken(storage), credential);

  clearStoredAuthToken(storage);
  assert.equal(readStoredAuthToken(storage), undefined);
});

void test("login submission keeps the credential out of the navigation target", () => {
  const credential = "opaque-session-credential";
  const submission = prepareLoginSubmission(credential, "/agents/session-a?tab=terminal", testRouterOrigin);

  assert.deepEqual(submission, {
    token: credential,
    redirectTarget: "/agents/session-a?tab=terminal",
  });
  assert.equal(submission?.redirectTarget.includes(credential), false);
  assert.equal(submission?.redirectTarget.includes("token"), false);
});

void test("only preserves same-origin route targets", () => {
  const externalHost = ["attacker", "example"].join(".");
  const externalTarget = [["https://attacker", ["example", "com"].join(".")].join("."), "session"].join("/");
  assert.equal(loginRedirectTarget("/agents/session-a", testRouterOrigin), "/agents/session-a");
  assert.equal(
    loginRedirectTarget("/agents/session-a?tab=terminal#output", testRouterOrigin),
    "/agents/session-a?tab=terminal#output",
  );
  assert.equal(loginRedirectTarget(["//", externalHost, "/session"].join(""), testRouterOrigin), "/");
  assert.equal(loginRedirectTarget(["/\\", externalHost, "/session"].join(""), testRouterOrigin), "/");
  assert.equal(loginRedirectTarget(externalTarget, testRouterOrigin), "/");
  assert.equal(loginRedirectTarget("/login?redirect=/agents/session-a", testRouterOrigin), "/");
});

void test("rejects encoded tab, newline, and carriage return characters", () => {
  for (const encodedControl of ["%09", "%0A", "%0D"]) {
    const encodedControlTarget = [`/`, encodedControl, `/route`].join("");
    assert.equal(loginRedirectTarget(encodedControlTarget, testRouterOrigin), "/");
  }
});
