import assert from "node:assert/strict";
import { once } from "node:events";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { providerAccountsResultSchema } from "@cairn/contract";
import { fileIdentity } from "../src/model-gateway/client-key.ts";
import { createCodexLbAccounts } from "../src/uplink/codex-lb-accounts.ts";

const signal = new AbortController().signal;
const username = "sentinel-operator";
const password = "sentinel-password";
const cookie = "codex_lb_dashboard_session=sentinel-cookie";

/** A codex-lb on loopback that answers like the pinned one, and an admin login file held in memory. */
async function gateway(context: TestContext, { loginStatus = 200, accounts = [] as object[] } = {}) {
  const requests: string[] = [];
  const messages: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", (): void => {
      requests.push(`${request.method} ${request.url} ${body}`.trim());
      if (request.method === "POST") {
        response.writeHead(loginStatus, { "set-cookie": [`${cookie}; HttpOnly; Path=/`] });
        response.end(JSON.stringify({ authenticated: true, role: "operator" }));
        return;
      }
      response.end(JSON.stringify({ accounts }));
    });
  });
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const open = (overrides: { usagePort?: number; adminLoginPath?: string | undefined; filePresent?: boolean } = {}) => createCodexLbAccounts({
    installedPort: address.port, usagePort: overrides.usagePort,
    adminLoginPath: "adminLoginPath" in overrides ? overrides.adminLoginPath : "admin-login",
    onDiagnostic: (message) => messages.push(message),
    readKey: () => Promise.resolve(overrides.filePresent === false
      ? { kind: "unusable", reason: "gateway-key-missing" }
      : { kind: "read", key: JSON.stringify({ username, password }), identity: "first" }),
  });
  return { requests, messages, open, port: address.port };
}

const row = (accountId: string, alias: string | null, status = "active") =>
  ({ accountId, alias, status, email: `${accountId}@example.invalid` });

void test("the admin login lists each account under its own handle and leaks no identity", async (context) => {
  const { requests, messages, open } = await gateway(context, {
    accounts: [row("acct_first", "Work"), row("acct_second", "Work"), row("acct_third", null, "reauth_required")],
  });
  const accounts = open();
  const first = await accounts.list(signal);
  assert.deepEqual(providerAccountsResultSchema.parse(first), first);
  assert.ok(first.status === "available");
  assert.deepEqual(requests, [`POST /api/dashboard-auth/password/login ${JSON.stringify({ username, password })}`, "GET /api/accounts"]);
  assert.deepEqual(first.accounts.map((account) => [account.displayLabel, account.accountState]),
    [["Work", "active"], ["Work", "active"], [null, "sign-in-required"]]);
  assert.equal(new Set(first.accounts.map((account) => account.handle)).size, 3);
  // A new connector process makes new handles, so none is computed from the account id alone.
  const restarted = await open().list(signal);
  assert.ok(restarted.status === "available");
  assert.equal(restarted.accounts.some((account) => first.accounts.some((before) => before.handle === account.handle)), false);
  requests.length = 0;
  const second = await accounts.list(signal);
  assert.ok(second.status === "available");
  assert.deepEqual(second.accounts.map((account) => account.handle), first.accounts.map((account) => account.handle));
  assert.deepEqual(requests, ["GET /api/accounts"], "the session cookie is kept");
  const visible = JSON.stringify([first, messages]);
  for (const secret of ["acct_", "example.invalid", username, password, "sentinel-cookie"]) assert.equal(visible.includes(secret), false, secret);
  assert.deepEqual(messages.slice(0, 2), ["provider accounts: codex list started", "provider accounts: codex list ended: ok"]);
});

void test("a port mismatch, a missing login file or no admin login reads nothing", async (context) => {
  const { requests, open, port } = await gateway(context);
  for (const [overrides, reason] of [
    [{ usagePort: port + 1 }, "port-mismatch"],
    [{ adminLoginPath: undefined }, "not-configured"],
    [{ filePresent: false }, "login-file-unusable"],
  ] as const) {
    assert.deepEqual(await open(overrides).list(signal), { status: "unavailable", reason });
  }
  assert.deepEqual(requests, []);
});

void test("a refused admin login is not tried again during its cooldown", async (context) => {
  const { requests, open } = await gateway(context, { loginStatus: 401 });
  const accounts = open();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await accounts.list(signal), { status: "unavailable", reason: "authentication-failed" });
  }
  assert.equal(requests.length, 1);
});

void test("an unchanged login file is checked once, and a changed one again", async (context) => {
  const { port } = await gateway(context);
  const folder = mkdtempSync(join(tmpdir(), "cairn-codex-login-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "login.json");
  writeFileSync(path, "first");
  let checks = 0;
  const accounts = createCodexLbAccounts({ installedPort: port, usagePort: undefined, adminLoginPath: path, onDiagnostic: () => undefined,
    readKey: () => {
      checks += 1;
      return Promise.resolve({ kind: "read", key: JSON.stringify({ username, password }), identity: fileIdentity(lstatSync(path, { bigint: true })) });
    } });
  await accounts.list(signal);
  await accounts.list(signal);
  assert.equal(checks, 1);
  writeFileSync(path, "second version");
  await accounts.list(signal);
  assert.equal(checks, 2);
});
