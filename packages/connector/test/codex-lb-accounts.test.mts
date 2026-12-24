import assert from "node:assert/strict";
import { once } from "node:events";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { providerAccountsResultSchema } from "@cairn/contract";
import { providerAccountOptions } from "../src/bin.ts";
import { fileIdentity } from "../src/model-gateway/client-key.ts";
import { createCodexLbAccounts } from "../src/uplink/codex-lb-accounts.ts";

const signal = new AbortController().signal;
const username = "sentinel-operator";
const password = "sentinel-password";
const cookie = "codex_lb_dashboard_session=sentinel-cookie";

/** A codex-lb on loopback that answers like the pinned one, and an admin login file held in memory. */
async function gateway(context: TestContext, {
  loginStatus = 200, role = "operator", accounts = [] as { accountId: string; alias?: unknown }[], onLogin = undefined as undefined | (() => Promise<void>),
  listHeld = false, session = undefined as object | undefined, writeReply = "ok",
  onWrite = undefined as undefined | (() => Promise<void>), refusal = "read_only_access",
  started = {}, lostStart = 0, onStart = undefined as undefined | (() => Promise<void>), startRefused = false,
} = {}) {
  const stored = [...accounts] as { accountId: string; alias?: unknown; status?: string }[];
  const flows = new Map<string, { status: string; errorMessage: string | null }>();
  const finish = (flow: number, errorMessage: string | null = null) => {
    flows.set(`sentinel-flow-${flow}`, { status: errorMessage === null ? "success" : "error", errorMessage });
  };
  const signedIn = (accountId: string) => {
    const at = stored.findIndex((account) => account.accountId === accountId);
    stored[at] = { ...stored[at]!, status: "active" };
  };
  let listsFail = false;
  const requests: string[] = [];
  const cookies: (string | undefined)[] = [];
  let logins = 0;
  let abandoned: () => void = () => undefined;
  const dropped = new Promise<void>((resolve) => { abandoned = resolve; });
  let held: () => void = () => undefined;
  const listing = new Promise<void>((resolve) => { held = resolve; });
  const messages: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", (): void => {
      if (request.url === "/api/dashboard-auth/session") { response.end(JSON.stringify(session ?? { authenticated: false, passwordRequired: true, totpRequiredOnLogin: false, guestAccessEnabled: false })); return; }
      requests.push(`${request.method} ${request.url} ${body}`.trim());
      cookies.push(request.headers.cookie);
      if (request.url === "/api/oauth/start") {
        const flowId = `sentinel-flow-${flows.size + 1}`;
        flows.set(flowId, { status: "pending", errorMessage: null });
        const number = flows.size;
        void (onStart?.() ?? Promise.resolve()).then(() => {
          if (number === lostStart) return void response.destroy();
          if (startRefused) { response.writeHead(403); response.end(JSON.stringify({ error: { code: "read_only_access" } })); return; }
          response.end(JSON.stringify({ flowId, verificationUrl: "https://auth.openai.com/codex/device", userCode: `CODE-0000${flows.size}`, expiresInSeconds: 900, ...started }));
        });
        return;
      }
      if (request.url?.startsWith("/api/oauth/status?")) {
        // As the pinned codex-lb does, a flow it does not know is "pending".
        const flowId = new URL(request.url, "http://codex-lb").searchParams.get("flowId") ?? "";
        response.end(JSON.stringify(flows.get(flowId) ?? { status: "pending", errorMessage: null }));
        return;
      }
      if (request.method === "POST") {
        logins += 1;
        const value = logins === 1 ? cookie : `${cookie}-${logins}`;
        void (onLogin?.() ?? Promise.resolve()).then(() => {
          response.writeHead(loginStatus, { "set-cookie": [`${value}; HttpOnly; Path=/`] });
          response.end(JSON.stringify({ authenticated: true, role }));
        });
        return;
      }
      if (request.method === "PUT" || request.method === "DELETE") {
        const id = decodeURIComponent((request.url ?? "").split("/")[3] ?? "");
        const at = stored.findIndex((account) => account.accountId === id);
        if (writeReply === "ok" || writeReply === "lost") {
          if (request.method === "DELETE") stored.splice(at, 1);
          else stored[at] = { ...stored[at]!, alias: (JSON.parse(body) as { alias: string }).alias };
        }
        void (onWrite?.() ?? Promise.resolve()).then(() => {
          if (writeReply === "lost") return void response.destroy();
          if (writeReply === "refused") response.writeHead(403);
          response.end(JSON.stringify(writeReply === "refused" ? { error: { code: refusal, message: "sentinel-detail" } } : { status: "ok" }));
        });
        return;
      }
      if (listHeld) { response.on("close", () => abandoned()); held(); return; }
      if (listsFail) return void response.destroy();
      response.end(JSON.stringify({ accounts: stored }));
    });
  });
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const open = (overrides: { usagePort?: number; adminLoginPath?: string | undefined; filePresent?: boolean; now?: () => number } = {}) => createCodexLbAccounts({
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
    installedPort: address.port, usagePort: overrides.usagePort,
    adminLoginPath: "adminLoginPath" in overrides ? overrides.adminLoginPath : "admin-login",
    onDiagnostic: (message) => messages.push(message),
    readKey: () => Promise.resolve(overrides.filePresent === false
      ? { kind: "unusable", reason: "gateway-key-missing" }
      : { kind: "read", key: JSON.stringify({ username, password }), identity: "first" }),
  });
  const failLists = () => { listsFail = true; };
  const add = (account: { accountId: string }) => { stored.push(account); };
  return { requests, cookies, dropped, listing, messages, open, port: address.port, failLists, add, finish, signedIn, forget: () => flows.clear() };
}

const row = (accountId: string, alias: string | null, status = "active") =>
  ({ accountId, alias, status, email: `${accountId}@example.invalid` });

void test("the admin login lists each account under its own handle and leaks no identity", async (context) => {
  const { requests, cookies, messages, open } = await gateway(context, {
    accounts: [row("acct_first", "Work"), row("acct_second", "Work"), row("acct_third", null, "reauth_required"),
      row("acct_fourth", `Team ${password}`), row("acct_fifth", `${username} main`),
      row("acct_sixth", `${username.toUpperCase()} spare`)],
  });
  const accounts = open();
  const first = await accounts.list(signal);
  assert.deepEqual(providerAccountsResultSchema.parse(first), first);
  assert.ok(first.status === "available");
  assert.deepEqual(requests, [`POST /api/dashboard-auth/password/login ${JSON.stringify({ username, password })}`, "GET /api/accounts"]);
  assert.deepEqual(first.accounts.map((account) => [account.displayLabel, account.accountState]),
    [["Work", "active"], ["Work", "active"], [null, "sign-in-required"], [null, "active"], [null, "active"], [null, "active"]]);
  assert.deepEqual(cookies, [undefined, cookie], "the list read carries the session cookie");
  assert.equal(new Set(first.accounts.map((account) => account.handle)).size, 6);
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

void test("a guest session is not accepted as the admin", async (context) => {
  const { requests, open } = await gateway(context, { role: "guest", accounts: [row("acct_first", "Work")] });
  assert.deepEqual(await open().list(signal), { status: "unavailable", reason: "authentication-failed" });
  assert.equal(requests.some((entry) => entry.startsWith("GET /api/accounts")), false);
});

void test("no password goes to a program that does not answer as codex-lb", async (context) => {
  for (const session of [{}, { authenticated: false }, { status: "ok" }]) {
    const { requests, open } = await gateway(context, { session });
    assert.deepEqual(await open().list(signal), { status: "unavailable", reason: "not-codex-lb" });
    assert.deepEqual(requests, []);
  }
});

void test("a login file replaced during a read publishes nothing", async (context) => {
  const { port } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  let reads = 0;
  const accounts = createCodexLbAccounts({ installedPort: port, usagePort: undefined, adminLoginPath: "admin-login", onDiagnostic: () => undefined,
    readKey: () => Promise.resolve({ kind: "read", key: JSON.stringify({ username, password }), identity: (reads += 1) < 3 ? "first" : "second" }) });
  assert.deepEqual(await accounts.list(signal), { status: "unavailable", reason: "read-failed" });
});

void test("a login under way for a replaced file never writes into the new login's session", async (context) => {
  let release: () => void = () => undefined;
  let arrived: () => void = () => undefined;
  const first = new Promise<void>((resolve) => { arrived = resolve; });
  let held = false;
  const { requests, cookies, port } = await gateway(context, { onLogin: () => {
    if (held) return Promise.resolve();
    held = true;
    arrived();
    return new Promise<void>((resolve) => { release = resolve; });
  } });
  let current = password;
  const accounts = createCodexLbAccounts({ installedPort: port, usagePort: undefined, adminLoginPath: "admin-login", onDiagnostic: () => undefined,
    readKey: () => Promise.resolve({ kind: "read", key: JSON.stringify({ username, password: current }), identity: current }) });
  const old = accounts.list(signal);
  await first;
  current = "sentinel-second";
  const next = await accounts.list(signal);
  release();
  await old;
  requests.length = 0;
  cookies.length = 0;
  const after = await accounts.list(signal);
  assert.equal(next.status, "available");
  assert.equal(after.status, "available");
  assert.deepEqual(cookies, [`${cookie}-2`], "only the new login's cookie is sent");
});

void test("a cancelled read stops the HTTP call", async (context) => {
  // The reader's own request deadline never fires here, so only the cancel can end the call.
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { open, dropped, listing } = await gateway(context, { listHeld: true });
  const cancel = new AbortController();
  const reading = open().list(cancel.signal);
  await listing;
  cancel.abort();
  await dropped;
  assert.deepEqual(await reading, { status: "unavailable", reason: "read-failed" });
});

void test("the accounts reader is built from the gateway's installed codex-lb port", () => {
  const opened: unknown[] = [];
  const config = { connector: { modelGateway: { mode: "gateway", codex: { port: 2455 } },
    providerUsage: { codex: { port: 2460, adminLoginPath: "admin-login" } } } } as unknown as Parameters<typeof providerAccountOptions>[0];
  providerAccountOptions(config, () => undefined, (options) => { opened.push(options); return { list: () => Promise.reject(new Error("unused")), write: () => Promise.reject(new Error("unused")), signIn: () => Promise.reject(new Error("unused")) }; });
  assert.deepEqual(opened.map((options) => ({ ...(options as object), onDiagnostic: undefined })),
    [{ installedPort: 2455, usagePort: 2460, adminLoginPath: "admin-login", onDiagnostic: undefined }]);
});

void test("a gateway with only TeamClaude serves its accounts and no codex-lb ones", () => {
  const config = { connector: { modelGateway: { mode: "gateway", claude: { port: 3456 } } } } as unknown as Parameters<typeof providerAccountOptions>[0];
  assert.deepEqual(Object.keys(providerAccountOptions(config, () => undefined).providerAccounts ?? {}), ["claude"]);
});

type Accounts = ReturnType<typeof createCodexLbAccounts>;
async function rows(accounts: Accounts) {
  const listed = await accounts.list(signal);
  assert.ok(listed.status === "available");
  return listed.accounts;
}
const handleOf = async (accounts: Accounts, label: string | null) => (await rows(accounts)).find((account) => account.displayLabel === label)!.handle;
const remove = (handle: string) => ({ balancer: "codex", op: "remove", handle }) as const;
const rename = (handle: string, label: string) => ({ balancer: "codex", op: "rename", handle, label }) as const;
const writes = (requests: readonly string[]) => requests.filter((entry) => /^(?:PUT|DELETE) /u.test(entry));

void test("a removed account is gone from the next list", async (context) => {
  const { requests, open } = await gateway(context, { accounts: [row("acct_first", "Work"), row("acct_second", "Home")] });
  const accounts = open();
  const handle = await handleOf(accounts, "Work");
  assert.deepEqual(await accounts.write(remove(handle), signal), { status: "done" });
  assert.deepEqual((await rows(accounts)).map((account) => account.displayLabel), ["Home"]);
  assert.deepEqual(writes(requests), ["DELETE /api/accounts/acct_first"]);
});

void test("a rename is done only when the list shows the new name", async (context) => {
  const { requests, messages, open } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  const accounts = open();
  const handle = await handleOf(accounts, "Work");
  const result = await accounts.write(rename(handle, "Office"), signal);
  assert.deepEqual(result, { status: "done" });
  assert.equal(await handleOf(accounts, "Office"), handle);
  assert.deepEqual(writes(requests), [`PUT /api/accounts/acct_first/alias ${JSON.stringify({ alias: "Office" })}`]);
  const visible = JSON.stringify([result, messages]);
  for (const secret of ["acct_", "example.invalid", username, password, "sentinel-cookie"]) assert.equal(visible.includes(secret), false, secret);
  assert.deepEqual(messages.slice(2, 4), [`provider accounts: codex rename ${handle} started`, `provider accounts: codex rename ${handle} ended: done`]);
});

void test("a retired handle changes nothing", async (context) => {
  const { requests, open, add } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  const accounts = open();
  const handle = await handleOf(accounts, "Work");
  await accounts.write(remove(handle), signal);
  add(row("acct_first", "Work"));
  requests.length = 0;
  for (const change of [remove(handle), rename(handle, "Office")]) {
    assert.deepEqual(await accounts.write(change, signal), { status: "unavailable", reason: "unknown-account" });
  }
  assert.deepEqual(writes(requests), []);
  assert.notEqual(await handleOf(accounts, "Work"), handle);
});

void test("a lost delete reply is settled by reading the list", async (context) => {
  for (const change of [remove, (handle: string) => rename(handle, "Office")]) {
    const { requests, open } = await gateway(context, { accounts: [row("acct_first", "Work")], writeReply: "lost" });
    const accounts = open();
    assert.deepEqual(await accounts.write(change(await handleOf(accounts, "Work")), signal), { status: "done" });
    assert.equal(writes(requests).length, 1, "never sent twice");
  }
});

void test("a change that no read can settle is unconfirmed", async (context) => {
  const ignored = await gateway(context, { accounts: [row("acct_first", "Work")], writeReply: "ignored" });
  const accounts = ignored.open();
  assert.deepEqual(await accounts.write(remove(await handleOf(accounts, "Work")), signal), { status: "unconfirmed" });
  let fail: () => void = () => undefined;
  const unread = await gateway(context, { accounts: [row("acct_first", "Work")], onWrite: () => { fail(); return Promise.resolve(); } });
  fail = unread.failLists;
  const second = unread.open();
  assert.deepEqual(await second.write(remove(await handleOf(second, "Work")), signal), { status: "unconfirmed" });
});

void test("a refused change reads as refused and keeps only a listed code", async (context) => {
  const { requests, messages, open } = await gateway(context, { accounts: [row("acct_first", "Work")], writeReply: "refused" });
  const accounts = open();
  const result = await accounts.write(remove(await handleOf(accounts, "Work")), signal);
  assert.deepEqual(result, { status: "unavailable", reason: "write-refused" });
  assert.equal(writes(requests).length, 1);
  assert.equal(JSON.stringify([result, messages]).includes("sentinel-detail"), false);
});

void test("a name the label check hides is refused before the write", async (context) => {
  const { requests, open } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  const accounts = open();
  const handle = await handleOf(accounts, "Work");
  for (const label of ["someone@example.invalid", "acct_first spare", `${username.toUpperCase()} main`, `x ${password}`, "12345", " padded "]) {
    assert.deepEqual(await accounts.write(rename(handle, label), signal), { status: "unavailable", reason: "name-hidden" }, label);
  }
  assert.deepEqual(writes(requests), []);
});

void test("without an admin login every write is refused", async (context) => {
  const { requests, open } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  for (const change of [remove("a".repeat(43)), rename("a".repeat(43), "Office")]) {
    assert.deepEqual(await open({ adminLoginPath: undefined }).write(change, signal), { status: "unavailable", reason: "not-configured" });
  }
  assert.deepEqual(requests, []);
});

void test("a second change while the first runs sends nothing", async (context) => {
  let release: () => void = () => undefined;
  let arrived: () => void = () => undefined;
  const sent = new Promise<void>((resolve) => { arrived = resolve; });
  const { requests, open } = await gateway(context, { accounts: [row("acct_first", "Work")], onWrite: () => {
    arrived();
    return new Promise<void>((resolve) => { release = resolve; });
  } });
  const accounts = open();
  const handle = await handleOf(accounts, "Work");
  const first = accounts.write(remove(handle), signal);
  await sent;
  assert.deepEqual(await accounts.write(remove(handle), signal), { status: "unavailable", reason: "busy" });
  release();
  assert.deepEqual(await first, { status: "done" });
  assert.equal(writes(requests).length, 1);
});

void test("a rename whose later read still shows the old name is not done", async (context) => {
  const { open } = await gateway(context, { accounts: [row("acct_first", "Work")], writeReply: "ignored" });
  const accounts = open();
  assert.deepEqual(await accounts.write(rename(await handleOf(accounts, "Work"), "Office"), signal), { status: "unconfirmed" });
});

void test("a refusal code that is not listed reads as unconfirmed", async (context) => {
  const { open } = await gateway(context, { accounts: [row("acct_first", "Work")], writeReply: "refused", refusal: "teapot" });
  const accounts = open();
  assert.deepEqual(await accounts.write(remove(await handleOf(accounts, "Work")), signal), { status: "unconfirmed" });
});

void test("a login file replaced before the send sends nothing", async (context) => {
  const { requests, port } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  let reads = 0;
  let replacedAt = Number.POSITIVE_INFINITY;
  const accounts = createCodexLbAccounts({ installedPort: port, usagePort: undefined, adminLoginPath: "admin-login", onDiagnostic: () => undefined,
    readKey: () => Promise.resolve({ kind: "read", key: JSON.stringify({ username, password }), identity: (reads += 1) < replacedAt ? "first" : "second" }) });
  const handle = await handleOf(accounts, "Work");
  // A change reads the file to open it, before its list and after it; the fourth read is the send's.
  replacedAt = reads + 4;
  assert.deepEqual(await accounts.write(remove(handle), signal), { status: "unavailable", reason: "read-failed" });
  assert.deepEqual(writes(requests), []);
});

const add = { balancer: "codex", op: "add" } as const;
const signInAgain = (handle: string) => ({ balancer: "codex", op: "sign-in", handle }) as const;
async function codeOf(accounts: Accounts, request: typeof add | ReturnType<typeof signInAgain> = add) {
  const result = await accounts.signIn(request, signal);
  assert.ok(result.status === "code", JSON.stringify(result));
  return result;
}
const poll = (accounts: Accounts, attemptId: string) => accounts.signIn({ balancer: "codex", op: "sign-in-status", attemptId }, signal);
const expiredAccount = () => [row("acct_first", "Work", "reauth_required"), row("acct_second", "Spare", "reauth_required")];

void test("a targeted sign-in changes only the chosen account", async (context) => {
  const { requests, messages, open, finish, signedIn } = await gateway(context, { accounts: expiredAccount() });
  const accounts = open();
  const started = await codeOf(accounts, signInAgain(await handleOf(accounts, "Work")));
  assert.deepEqual(providerAccountsResultSchema.parse(started), started);
  assert.ok(requests.includes(`POST /api/oauth/start ${JSON.stringify({ forceMethod: "device", accountId: "acct_first" })}`));
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "pending" });
  signedIn("acct_first");
  finish(1);
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "done" });
  const visible = JSON.stringify([started, messages]);
  for (const secret of ["acct_", "sentinel-flow", "example.invalid", username, password, "sentinel-cookie"]) {
    assert.equal(visible.includes(secret), false, secret);
  }
  assert.equal(JSON.stringify(messages).includes(started.code), false, "the code is not logged");
});

void test("another identity is reported as the wrong account", async (context) => {
  const { open, finish } = await gateway(context, { accounts: expiredAccount() });
  const accounts = open();
  const started = await codeOf(accounts, signInAgain(await handleOf(accounts, "Work")));
  finish(1, "The account you signed in as is not the one being re-authenticated. No changes were made.");
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "unavailable", reason: "wrong-account" });
});

void test("any sentence codex-lb ends a flow with becomes one of the fixed reasons", async (context) => {
  for (const [sentence, reason] of [["Device code expired.", "sign-in-expired"], ["access_denied", "sign-in-denied"],
    ["Multiple accounts match the authenticated identity. Remove duplicate accounts and retry OAuth.", "duplicate-account"],
    ["sentinel-detail", "sign-in-failed"]] as const) {
    const { open, finish } = await gateway(context);
    const accounts = open();
    const started = await codeOf(accounts);
    finish(1, sentence);
    assert.deepEqual(await poll(accounts, started.attemptId), { status: "unavailable", reason }, sentence);
  }
});

void test("an account that needs no sign-in is not signed in again", async (context) => {
  const { requests, open } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  const accounts = open();
  assert.deepEqual(await accounts.signIn(signInAgain(await handleOf(accounts, "Work")), signal),
    { status: "unavailable", reason: "sign-in-not-needed" });
  assert.equal(requests.some((entry) => entry.includes("/api/oauth/")), false);
});

void test("a second start replaces the first flow", async (context) => {
  const { requests, open, finish, add: listed } = await gateway(context, { accounts: [row("acct_first", "Work")] });
  const accounts = open();
  const older = await codeOf(accounts);
  const newer = await codeOf(accounts);
  finish(1);
  requests.length = 0;
  assert.deepEqual(await poll(accounts, older.attemptId), { status: "unconfirmed" });
  assert.deepEqual(requests, [], "the older flow is not asked about");
  assert.deepEqual(await poll(accounts, newer.attemptId), { status: "pending" });
  listed(row("acct_second", null));
  finish(2);
  const done = await poll(accounts, newer.attemptId);
  assert.ok(done.status === "done");
  assert.equal(done.handle, await handleOf(accounts, null));
});

void test("an add that makes no single new row is not confirmed", async (context) => {
  for (const added of [[], [row("acct_second", null), row("acct_third", null)]]) {
    const { open, finish, add: listed } = await gateway(context, { accounts: [row("acct_first", "Work")] });
    const accounts = open();
    const started = await codeOf(accounts);
    for (const account of added) listed(account);
    finish(1);
    assert.deepEqual(await poll(accounts, started.attemptId), { status: "unconfirmed" });
  }
});

void test("an expired flow is reported expired", async (context) => {
  const { open } = await gateway(context);
  let clock = 0;
  const accounts = open({ now: () => clock });
  const started = await codeOf(accounts);
  clock = 899_999;
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "pending" });
  clock = 900_000;
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "unavailable", reason: "sign-in-expired" });
});

void test("a targeted sign-in codex-lb has forgotten is not reported as success", async (context) => {
  const { open, signedIn } = await gateway(context, { accounts: expiredAccount() });
  let clock = 0;
  const accounts = open({ now: () => clock });
  const started = await codeOf(accounts, signInAgain(await handleOf(accounts, "Work")));
  // The account is active again, but not through a success of this flow.
  signedIn("acct_first");
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "pending" });
  clock = 900_000;
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "unavailable", reason: "sign-in-expired" });
});

void test("a lost start shows no code, and the next start works", async (context) => {
  const { requests, open } = await gateway(context, { lostStart: 2 });
  const accounts = open();
  const older = await codeOf(accounts);
  assert.deepEqual(await accounts.signIn(add, signal), { status: "unconfirmed" });
  requests.length = 0;
  assert.deepEqual(await poll(accounts, older.attemptId), { status: "unconfirmed" });
  assert.deepEqual(requests, [], "the flow the lost start replaced is not asked about");
  await codeOf(accounts);
});

void test("a success that leaves the account needing sign-in is not confirmed", async (context) => {
  const { open, finish } = await gateway(context, { accounts: expiredAccount() });
  const accounts = open();
  const started = await codeOf(accounts, signInAgain(await handleOf(accounts, "Work")));
  finish(1);
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "unconfirmed" });
});

void test("a sign-in that was done stays done when codex-lb forgets the flow", async (context) => {
  const { open, finish, signedIn, forget } = await gateway(context, { accounts: expiredAccount() });
  const accounts = open();
  const started = await codeOf(accounts, signInAgain(await handleOf(accounts, "Work")));
  signedIn("acct_first");
  finish(1);
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "done" });
  forget();
  assert.deepEqual(await poll(accounts, started.attemptId), { status: "done" });
});

void test("a link or code in another shape is not shown", async (context) => {
  for (const started of [{ verificationUrl: "https://auth.openai.com.example.invalid/codex/device" }, { userCode: "<b>code</b>" }, { flowId: 7 }]) {
    const { open } = await gateway(context, { started });
    assert.deepEqual(await open().signIn(add, signal), { status: "unavailable", reason: "sign-in-failed" });
  }
});

void test("a second start while the first is held sends nothing", async (context) => {
  let release: () => void = () => undefined;
  let held: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { held = resolve; });
  const { requests, open } = await gateway(context, { onStart: () => new Promise<void>((resolve) => { release = resolve; held(); }) });
  const accounts = open();
  const first = accounts.signIn(add, signal);
  await reached;
  assert.deepEqual(await accounts.signIn(add, signal), { status: "unavailable", reason: "busy" });
  release();
  assert.equal((await first).status, "code");
  assert.equal(requests.filter((entry) => entry.startsWith("POST /api/oauth/start")).length, 1);
});

void test("a start codex-lb refuses for the login reads as refused", async (context) => {
  const { open } = await gateway(context, { startRefused: true });
  assert.deepEqual(await open().signIn(add, signal), { status: "unavailable", reason: "write-refused" });
});

void test("the end of a sign-in is logged once with its reason", async (context) => {
  const { messages, open, finish } = await gateway(context);
  const accounts = open();
  const started = await codeOf(accounts);
  await poll(accounts, started.attemptId);
  assert.equal(messages.some((message) => message.includes("finished")), false);
  finish(1, "access_denied");
  await Promise.all([poll(accounts, started.attemptId), poll(accounts, started.attemptId)]);
  await poll(accounts, started.attemptId);
  assert.deepEqual(messages.filter((message) => message.includes("finished")), ["provider accounts: codex add finished: sign-in-denied"]);
});
