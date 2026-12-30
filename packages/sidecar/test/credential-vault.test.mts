import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { inspect } from "node:util";
import { GITHUB_WEB_ORIGIN, githubAppVaultSchema, githubWorkflowAppVaultSchema, LINEAR_CONNECTION_NAME_MAX, LINEAR_KEY_MAX, LINEAR_VAULT_MAX_ROWS, LINEAR_WORKSPACE_MAX, linearVaultRowsSchema, linearWebhookRowsSchema, VAULT_DIRECTORIES } from "@cairn/contract";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX, githubAccessVaultSchema } from "@cairn/contract/config";
import { inspectNativeFile, nativeHandleIdentity, type NativeFileReading } from "@cairn/host-service";
import { toolRun } from "@cairn/host-service/native-file/testing";
import { ConfigPublicationError, nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import * as vaultModule from "../src/credential-vault.ts";
import {
  eraseUninstallVaults, githubAccessVault, githubAppsProbeVault, githubAppsVault, githubWorkflowAppsProbeVault, githubWorkflowAppsVault, KEYCHAIN_MAX_BUFFER, linearConnectionsVault, linearWebhooksVault, readCredentialVault, readSettingsKeyPresence, replaceVaultFile, WINDOWS_VAULT_MAX_BYTES,
  type CredentialVault, type CredentialVaultOperations,
} from "../src/credential-vault.ts";

const directory = await mkdtemp(join(tmpdir(), "cairn-credential-vault-"));
after(() => rm(directory, { recursive: true, force: true }));
let states = 0;
const freshState = () => join(directory, `state-${states += 1}`);

/** The private reading `inspectNativeFile` gives on Windows for the file as it is now, with any field changed. */
async function windowsReading(file: string, changes: Partial<Extract<NativeFileReading, { kind: "read" }>> = {}): Promise<NativeFileReading> {
  const owner = "S-1-5-21-1000";
  return { kind: "read", identity: nativeHandleIdentity(await stat(file, { bigint: true })), owner, user: owner, reparse: false, private: true, realPath: file, ...changes };
}

/** A Keychain keyed by the exact request text, and a DPAPI that base64-encodes, so both platforms run on any host. */
function fakeOperations(platform: NodeJS.Platform, overrides: Partial<CredentialVaultOperations> = {}) {
  const keychain = new Map<string, string>();
  const operations: CredentialVaultOperations = {
    platform,
    keychain: (request, operation, value) => {
      if (operation === "store") keychain.set(request, value ?? "");
      if (operation === "erase") keychain.delete(request);
      const stored = keychain.get(request);
      return Promise.resolve(operation === "get" && stored !== undefined ? `password=${stored}\n` : "");
    },
    keychainEntryExists: (host, account) => Promise.resolve(keychain.has(`protocol=https\nhost=${host}\nusername=${account}\n`)),
    userData: (operation, value) => Promise.resolve(operation === "protect" ? Buffer.from(value).toString("base64") : Buffer.from(value, "base64").toString("utf8")),
    inspectFile: (file) => windowsReading(file),
    createPrivateDirectory: async (path) => void await mkdir(path, { recursive: true }),
    replaceFile: (file, value) => writeFile(file, value),
    ...overrides,
  };
  return { keychain, operations };
}

const token = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "Fixture".repeat(5);
const githubRows = [{ owner: "trig-point", expiresAt: null, status: "readable", generation: randomUUID(), token }];
const linearRow = (name: string, key: string) => ({ name, workspace: name, organizationId: randomUUID(), key, generation: randomUUID(), checkedAt: "2026-12-11T12:00:00.000Z" });
const linearRows = [linearRow("personal", "lin_api_fixture")];
const webhookRows = [{ organizationId: randomUUID(), workspace: "acme", webhookId: randomUUID(), secret: "5e".repeat(32), createdAt: "2026-12-23T12:00:00.000Z" }];

const appRows = [{ kind: "checks", appId: 1, name: `${PRODUCT_NAME} acme ab12`, owner: "acme", accountId: 2, clientId: "Iv1.client", privateKey: "made up" }];
const CLIENT_ID = "Iv1.client";
const workflowRows = [{ kind: "workflow-push", appId: 1, name: `${PRODUCT_NAME} push acme ab12`, owner: "acme", accountId: 2, clientId: CLIENT_ID, clientSecret: "made up", pageUrl: `${GITHUB_WEB_ORIGIN}/apps/made-up` }];

const VAULTS = [
  { label: "GitHub app", open: githubWorkflowAppsVault, request: (account: string) => `protocol=https\nhost=cairn-github-workflow-push.invalid\nusername=${account}\n`, file: "github-workflow-push/apps.dpapi", schema: githubWorkflowAppVaultSchema, rows: workflowRows },
  { label: "GitHub app", open: githubWorkflowAppsProbeVault, request: (account: string) => `protocol=https\nhost=cairn-github-workflow-push-probe.invalid\nusername=${account}\n`, file: "github-workflow-push/probe.dpapi", schema: githubWorkflowAppVaultSchema, rows: workflowRows },
  { label: "GitHub", open: githubAccessVault, request: (account: string) => `protocol=https\nhost=cairn-github-access.invalid\nusername=${account}\n`, file: "github-access/tokens.dpapi", schema: githubAccessVaultSchema, rows: githubRows },
  { label: "Linear", open: linearConnectionsVault, request: (account: string) => `protocol=https\nhost=cairn-linear-connections.invalid\nusername=${account}\n`, file: "linear-connections/connections.dpapi", schema: linearVaultRowsSchema, rows: linearRows },
  { label: "Linear webhook", open: linearWebhooksVault, request: (account: string) => `protocol=https\nhost=cairn-linear-webhooks.invalid\nusername=${account}\n`, file: "linear-webhooks/webhooks.dpapi", schema: linearWebhookRowsSchema, rows: webhookRows },
  { label: "GitHub app", open: githubAppsVault, request: (account: string) => `protocol=https\nhost=cairn-github-apps.invalid\nusername=${account}\n`, file: "github-apps/apps.dpapi", schema: githubAppVaultSchema, rows: appRows },
  { label: "GitHub app", open: githubAppsProbeVault, request: (account: string) => `protocol=https\nhost=cairn-github-apps-probe.invalid\nusername=${account}\n`, file: "github-apps/probe.dpapi", schema: githubAppVaultSchema, rows: appRows },
] as const;

void test("setup learns only whether a GitHub token and a Linear key are saved, on both platforms", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const state = freshState(), { operations } = fakeOperations(platform);
    const github = githubAccessVault(state, operations)!, linear = linearConnectionsVault(state, operations)!;
    for (const folder of ["github-access", "linear-connections"]) await mkdir(join(state, folder), { recursive: true });
    assert.deepEqual(await readSettingsKeyPresence(state, operations), { github: "missing", linear: "missing" });
    await github.write(JSON.stringify(githubRows));
    assert.deepEqual(await readSettingsKeyPresence(state, operations), { github: "saved", linear: "missing" });
    await linear.write(JSON.stringify(linearRows));
    const failing = { ...operations, keychain: () => Promise.reject(new Error(token)), userData: () => Promise.reject(new Error(token)) };
    assert.deepEqual(await readSettingsKeyPresence(state, failing), { github: "unreadable", linear: "unreadable" });
    if (platform === "darwin") {
      // Git's helper prints nothing for a locked Keychain, the same as for no entry.
      const silent = { ...operations, keychain: () => Promise.resolve("") };
      assert.deepEqual(await readSettingsKeyPresence(state, silent), { github: "unreadable", linear: "unreadable" });
      assert.deepEqual(await readSettingsKeyPresence(freshState(), silent), { github: "missing", linear: "missing" });
      assert.deepEqual(await readSettingsKeyPresence(freshState(), { ...silent, keychainEntryExists: () => Promise.reject(new Error("no answer")) }), { github: "unreadable", linear: "unreadable" });
    }
    await github.write("[]");
    assert.deepEqual(await readSettingsKeyPresence(state, operations), { github: "missing", linear: "saved" });
  }
});

void test("each vault keeps its own Keychain entry and DPAPI file, and an existing vault reads through the factory on both platforms", async () => {
  for (const { label, open, request: requestFor, file, schema, rows } of VAULTS) {
    const state = freshState();
    const mac = fakeOperations("darwin");
    const request = requestFor(createHash("sha256").update(state).digest("hex"));
    mac.keychain.set(request, JSON.stringify(rows));
    const keychainVault = open(state, mac.operations)!;
    assert.deepEqual([keychainVault.label, await readCredentialVault(keychainVault, schema)], [label, { kind: "rows", rows }]);

    const windows = fakeOperations("win32");
    await mkdir(dirname(join(state, file)), { recursive: true });
    await writeFile(join(state, file), Buffer.from(JSON.stringify(rows)).toString("base64"));
    assert.deepEqual(await readCredentialVault(open(state, windows.operations)!, schema), { kind: "rows", rows });

    const written = freshState();
    const writer = open(written, windows.operations)!;
    const lock = await writer.takeWriteLock();
    await writer.write("[]");
    lock?.release();
    assert.equal(await readFile(join(written, file), "utf8"), Buffer.from("[]").toString("base64"));
    assert.equal(open(state, fakeOperations("linux").operations), undefined);
  }
});

void test("uninstall and the saved host state cover every vault that can be opened", async () => {
  const state = freshState(), { keychain, operations } = fakeOperations("darwin");
  const openers = Object.entries(vaultModule).filter(([name]) => name.endsWith("Vault") && name !== "readCredentialVault").map(([, open]) => open);
  assert.deepEqual(new Set<unknown>(openers), new Set<unknown>(VAULTS.map(({ open }) => open)));
  for (const { open, rows } of VAULTS) await open(state, operations)!.write(JSON.stringify(rows));
  assert.equal(keychain.size, VAULTS.length);
  assert.deepEqual(await eraseUninstallVaults(state, operations), { erased: VAULTS.length, kept: [] });
  assert.equal(keychain.size, 0);
  assert.deepEqual(new Set(VAULT_DIRECTORIES), new Set(VAULTS.map(({ file }) => dirname(file))));
  assert.deepEqual(VAULT_DIRECTORIES.filter((path) => !HOST_STATE.some((entry) => entry.root === "state" && entry.path === path && entry.keys === true)), []);
});

void test("a vault read never throws, and a failure is a fixed labelled string with no cause, path or key in it", async () => {
  const key = "lin_api_K+y/=9";
  const forms = [key, Buffer.from(key).toString("base64"), encodeURIComponent(key)];
  const rejecting = () => Promise.reject(Object.assign(new Error(`native failure ${forms.join(" ")}`), { code: "EACCES", path: forms.join("/") }));
  const read = (vault: CredentialVault | undefined) => readCredentialVault(vault!, linearVaultRowsSchema);
  const stored = (value: string) => {
    const state = freshState();
    const mac = fakeOperations("darwin");
    mac.keychain.set(`protocol=https\nhost=cairn-linear-connections.invalid\nusername=${createHash("sha256").update(state).digest("hex")}\n`, value);
    return linearConnectionsVault(state, mac.operations);
  };
  const vaultFile = async (mode: number) => {
    const state = freshState();
    await mkdir(join(state, "linear-connections"), { recursive: true });
    await writeFile(join(state, "linear-connections", "connections.dpapi"), Buffer.from("[]").toString("base64"), { mode });
    return state;
  };
  const cases: (readonly [string, () => Promise<unknown>, unknown])[] = [
    ["empty entry", () => read(stored("[]")), { kind: "rows", rows: [] }],
    ["no file", () => read(linearConnectionsVault(freshState(), fakeOperations("win32").operations)), { kind: "missing" }],
    ["Keychain call fails", () => read(linearConnectionsVault(freshState(), fakeOperations("darwin", { keychain: rejecting }).operations)), { kind: "unavailable", reason: "Linear Keychain store unavailable" }],
    ["DPAPI fails", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { userData: rejecting }).operations)), { kind: "unavailable", reason: "Linear credential store unavailable" }],
    ["file is not private", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { inspectFile: (file) => windowsReading(file, { private: false }) }).operations)), { kind: "corrupt", reason: "Linear credential store unreadable" }],
    ["file is another file now", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { inspectFile: (file) => windowsReading(file, { identity: { volume: "00000000", fileId: "0000000000000000" } }) }).operations)), { kind: "corrupt", reason: "Linear credential store unreadable" }],
    ["reached through a reparse point", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { inspectFile: () => Promise.resolve({ kind: "unreadable", reason: "WINDOWS_REPARSE_POINT" }) }).operations)), { kind: "corrupt", reason: "Linear credential store unreadable" }],
    // The production parser's own answer when powershell.exe cannot start: WINDOWS_NATIVE_FILE_FAILED, a failed check that may pass next time.
    ["PowerShell cannot start for the inspection", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { inspectFile: (file) => inspectNativeFile(file, "file", { platform: "win32", runTool: rejecting }) }).operations)), { kind: "unavailable", reason: "Linear credential store unavailable" }],
    ["the file is swapped between the inspector's two opens", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { inspectFile: (file) => inspectNativeFile(file, "file", { platform: "win32", runTool: () => Promise.resolve(toolRun({ status: "failed", step: "path-identity-recheck", message: "PATH_IDENTITY_CHANGED" }, 1)) }) }).operations)), { kind: "corrupt", reason: "Linear credential store unreadable" }],
    ["the inspector finds another kind of file", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { inspectFile: (file) => inspectNativeFile(file, "file", { platform: "win32", runTool: () => Promise.resolve(toolRun({ status: "failed", step: "open-and-identify", message: "WRONG_KIND" }, 1)) }) }).operations)), { kind: "corrupt", reason: "Linear credential store unreadable" }],
    ["the inspection throws", async () => read(linearConnectionsVault(await vaultFile(0o600), fakeOperations("win32", { inspectFile: rejecting }).operations)), { kind: "unavailable", reason: "Linear credential store unavailable" }],
    ["not JSON", () => read(stored(key)), { kind: "corrupt", reason: "Linear credential store unreadable" }],
    ["not the schema", () => read(stored(JSON.stringify([{ name: "personal", key }]))), { kind: "corrupt", reason: "Linear credential store unreadable" }],
    ["vault throws a native error", () => read({ label: "Linear", read: rejecting, takeWriteLock: rejecting, write: rejecting }), { kind: "unavailable", reason: "Linear credential store unavailable" }],
    // Windows ignores a POSIX mode, so only POSIX hosts can refuse the open itself.
    ...process.platform === "win32" ? [] : [["file cannot open", async () => read(linearConnectionsVault(await vaultFile(0o000), fakeOperations("win32").operations)), { kind: "unavailable", reason: "Linear credential store unavailable" }] as const],
  ];
  assert.throws(() => JSON.parse(key), (error: Error) => error.message.includes(key));
  const failed = await inspectNativeFile(join(directory, "absent"), "file", { platform: "win32", runTool: rejecting });
  assert.equal(failed.kind === "unreadable" && failed.reason.startsWith("WINDOWS_NATIVE_FILE_FAILED"), true);
  for (const [name, reading, expected] of cases) {
    const result = await reading();
    assert.deepEqual(result, expected, name);
    const printed = inspect(result, { showHidden: true, depth: null });
    assert.deepEqual(forms.filter((form) => printed.includes(form)), [], name);
  }
});

void test("twenty worst-case Linear rows fit under the macOS Keychain buffer and the Windows file and DPAPI caps", () => {
  // Control characters are the costliest JSON text: six bytes each.
  const longest = (length: number, start: number) => Array.from({ length }, (_, index) => String.fromCharCode(1 + (start + index) % 8)).join("");
  const rows = Array.from({ length: LINEAR_VAULT_MAX_ROWS }, (_, index) => ({
    name: `${index}`.padEnd(LINEAR_CONNECTION_NAME_MAX, "\u0001"),
    workspace: `w${index}`.padEnd(LINEAR_WORKSPACE_MAX, "-"),
    organizationId: randomUUID(),
    key: `k${longest(LINEAR_KEY_MAX - 1, index)}`,
    generation: randomUUID(),
    checkedAt: "2026-12-11T12:00:00.000Z",
  }));
  assert.equal(linearVaultRowsSchema.safeParse(rows).success, true);
  assert.equal(linearVaultRowsSchema.safeParse([...rows, linearRow("one-more", "lin_api_fixture")]).success, false);
  const payload = Buffer.byteLength(JSON.stringify(rows));
  // The Keychain answers with the password line plus the request's own lines; DPAPI adds a header, padding and a MAC.
  const KEYCHAIN_LINES = 1024;
  const DPAPI_OVERHEAD = 1024;
  const base64 = (bytes: number) => Math.ceil(bytes / 3) * 4 + 2;
  assert.ok(payload + KEYCHAIN_LINES <= KEYCHAIN_MAX_BUFFER, `${payload} bytes`);
  assert.ok(base64(payload + DPAPI_OVERHEAD) <= WINDOWS_VAULT_MAX_BYTES, `${payload} bytes`);
});

void test("the Windows vault file moves with the Node mover and keeps its prior bytes on a refused or unconfirmed stage", async () => {
  const file = join(freshState(), "tokens.dpapi");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "prior");
  const windowsWriter = { ...nodeConfigWriteOperations,
    commitReplacing: () => assert.fail("the vault used the Windows mover"), commitWithoutReplacing: () => assert.fail("the vault used the Windows mover") };
  await replaceVaultFile(file, "next", windowsWriter);
  assert.equal(await readFile(file, "utf8"), "next");
  const latch = join(dirname(file), "activation");
  await replaceVaultFile(latch, "active", windowsWriter, { replaceExisting: false });
  await assert.rejects(replaceVaultFile(latch, "other", windowsWriter, { replaceExisting: false }), { code: "EEXIST" });
  assert.equal(await readFile(latch, "utf8"), "active");
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const refusal = new ConfigPublicationError(outcome, `${outcome}: stage at ${file}`);
    await assert.rejects(replaceVaultFile(file, "later", { ...windowsWriter, writeNewFile: () => Promise.reject(refusal) }), error => error === refusal);
    assert.equal(await readFile(file, "utf8"), "next");
  }
});


void test("the vault publication check refuses both Keychain and Windows writes before replacing a value", async () => {
  const refusal = new Error("Person check expired");
  const check = () => { throw refusal; };
  const fake = fakeOperations("darwin");
  const keychain = githubAppsVault(freshState(), fake.operations)!;
  await keychain.write("prior");
  await assert.rejects(keychain.write("[]", check), error => error === refusal);
  assert.equal(await keychain.read(), "prior");

  const file = join(freshState(), "apps.dpapi");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "prior");
  await assert.rejects(replaceVaultFile(file, "replacement", nodeConfigWriteOperations, { check }), error => error === refusal);
  assert.equal(await readFile(file, "utf8"), "prior");
});
