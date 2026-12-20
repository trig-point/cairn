import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { fileSymlinkSkip } from "../../../test-support/symlink.mts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test as nodeTest } from "node:test";
import { readdir, readFile, writeFile, rm, stat, realpath, chmod, link, symlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { ConfigPublicationError, nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { refusePublication } from "./support/publication-refusal.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { CloudflareError, createCloudflareClient } from "../src/setup/cloudflare-client.ts";
import { setupCloudflareTunnel } from "../src/setup/cloudflare-tunnel.ts";
import { runSetupSteps, type SetupContext } from "../src/setup-runner.ts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { SetupStepFailed } from "../src/setup-types.ts";
import type { TunnelIntent } from "../src/setup/cloudflare-tunnel-files.ts";
import { buildHostInstallConfig } from "@cairn/contract/install-config";
import { finishTests, test } from "./support/shared-test-powershell.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const accountId = "699d98642c564d2e855e9661899b7252";
const tunnelId = "f70ff985-a4ef-4643-bbbc-4a0ed4fc8415";
const token = "synthetic".repeat(5);
const remote = { id: tunnelId, account_tag: accountId, name: "cairn-test-host", config_src: "local", deleted_at: null };
const success = (result: unknown, result_info?: unknown) => Response.json({ success: true, errors: [], messages: [], result, ...(result_info === undefined ? {} : { result_info }) });
async function fixture(context: { after(callback: () => void | Promise<void>): void }, beforeWrite?: () => Promise<void>) {
  const { cloudflareTunnel } = await import("../src/setup/cloudflare-tunnel.ts");
  const { tunnelFiles } = await import("../src/setup/cloudflare-tunnel-files.ts");
  const directory = await realpath(await privateTempDirectory(join(tmpdir(), "cai2865-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const files = tunnelFiles(directory, process.platform);
  let listed: unknown[] = [];
  let secret = "";
  let interrupted = false;
  let noCreate = false;
  let failList = false;
  let tokenResult: unknown;
  let detail: unknown;
  let connections: unknown = [];
  let connectionsInfo: unknown;
  let rejection: Response | undefined;
  let onCreate: (() => Promise<void>) | undefined;
  let onRequest: ((url: URL) => Promise<void>) | undefined;
  const methods: string[] = [];
  const fetcher: typeof fetch = async (input, request) => {
    const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
    methods.push(request?.method ?? "GET");
    await onRequest?.(url);
    assert.equal(new Headers(request?.headers).get("Authorization"), `Bearer ${token}`);
    assert.ok(url.pathname.startsWith(`/client/v4/accounts/${accountId}/cfd_tunnel`));
    if (request?.method === "POST") {
      assert.equal(typeof request.body, "string");
      const body = JSON.parse(request.body as string) as { name: string; tunnel_secret: string; config_src: string };
      const intent = await files.read(join(directory, "intent.json")) as TunnelIntent;
      assert.equal(intent.attempted, true);
      assert.equal(intent.secret, body.tunnel_secret);
      assert.deepEqual(Object.keys(body).sort(), ["config_src", "name", "tunnel_secret"]);
      assert.equal(body.name, remote.name); assert.equal(body.config_src, "local");
      assert.equal(Buffer.from(body.tunnel_secret, "base64").length, 32);
      assert.equal(await files.read(join(directory, "credentials.json")), undefined);
      secret = body.tunnel_secret;
      await onCreate?.();
      if (rejection) return rejection.clone();
      if (!noCreate) listed = [remote];
      if (interrupted) throw new Error(`transport includes ${token} ${secret}`);
      return success(remote);
    }
    if (url.pathname.endsWith("/connections")) return success(connections, connectionsInfo);
    if (url.pathname.endsWith("/token")) return success(tokenResult ?? Buffer.from(JSON.stringify({ a: accountId, t: tunnelId, s: secret })).toString("base64"));
    if (url.pathname.endsWith(tunnelId)) return success(detail ?? remote);
    assert.equal(url.searchParams.get("name"), remote.name);
    assert.equal(url.searchParams.get("is_deleted"), "false");
    if (failList) throw new Error(token);
    return success(listed);
  };
  const client = createCloudflareClient(Buffer.from(token), fetcher, undefined, undefined, beforeWrite);
  context.after(() => { client.dispose(); });
  const session = (writeOperations?: ConfigWriteOperations) => cloudflareTunnel({ client, accountId, nodeId: "test-host", directory, platform: process.platform, ...(writeOperations === undefined ? {} : { writeOperations }) });
  return { directory, files, session, methods, client, get secret() { return secret; }, set listed(value: unknown[]) { listed = value; }, set interrupted(value: boolean) { interrupted = value; }, set noCreate(value: boolean) { noCreate = value; }, set failList(value: boolean) { failList = value; }, set tokenResult(value: unknown) { tokenResult = value; }, set detail(value: unknown) { detail = value; }, set connections(value: unknown) { connections = value; }, set connectionsInfo(value: unknown) { connectionsInfo = value; }, set rejection(value: Response | undefined) { rejection = value; }, set onCreate(value: () => Promise<void>) { onCreate = value; }, set onRequest(value: (url: URL) => Promise<void>) { onRequest = value; } };
}
await test("tunnel preflight refusal leaves no attempted create", options, async context => {
  const input = await fixture(context, () => Promise.reject(new Error("Fixture preflight refused")));
  await input.session().create();
  assert.equal(input.methods.includes("POST"), false);
  assert.equal((await input.files.read(join(input.directory, "intent.json")) as { attempted?: boolean }).attempted, false);
});
function tunnelActionFailureMessage(error: unknown, windowsCredentialWrite: boolean): string {
  if (windowsCredentialWrite) {
    assert.ok(error instanceof ConfigPublicationError);
    assert.equal(error.outcome, "confirmed-refused");
    assert.match(error.message, /credentials\.json/);
  } else {
    assert.ok(error instanceof SetupStepFailed);
  }
  return error.message;
}

function assertTunnelDiagnostic(actual: string | undefined, expected: string, phase: string, fault: string, windowsCredentialWrite: boolean): void {
  if (!windowsCredentialWrite) assert.equal(actual, expected, `${phase}/${fault}`);
}

await test("tunnel diagnostics name failed operations and withhold secret exception text", options, async (context) => {
  for (const [phase, fault, expected, windowsCredentialWrite = false] of [
    ["check", "list", "tunnel list failed: HTTP 403, code 10000"], ["action", "list", "tunnel list failed: HTTP 403, code 10000"],
    ["wrapper-check", "readiness", "tunnel readiness failed: HTTP 403, code 10000"], ["wrapper-action", "readiness", "tunnel readiness failed: HTTP 403, code 10000"],
    ["action", "create", "tunnel create failed: HTTP 403, code 10000"], ["wrapper-action", "create", "tunnel create failed: HTTP 403, code 10000"],
    ["check", "intent", "tunnel intent read failed"], ["check", "credentials", "tunnel credential read failed"],
    ["check", "token", "tunnel credential read failed: HTTP 403, code 10000"], ["action", "write", "tunnel credential write failed", process.platform === "win32"],
    ["runner", "create", "cloudflare-tunnel: tunnel create failed: HTTP 403, code 10000"],
    ["runner", "uncertain", "cloudflare-tunnel: tunnel create failed: HTTP 500, code 10000"],
    ["result", "list", "Verify the Cloudflare tunnel first. tunnel list failed: HTTP 403, code 10000"],
  ] as const) {
    const input = await fixture(context); const secret = "synthetic-private-diagnostic";
    const failure = Object.assign(new CloudflareError("authentication", 403, [10000], true), { message: secret });
    if (["create", "uncertain"].includes(fault)) input.rejection = Response.json({ success: false, errors: [{ code: 10000, message: secret }] }, { status: fault === "create" ? 403 : 500 });
    if (["intent", "credentials"].includes(fault)) await writeFile(join(input.directory, `${fault}.json`), secret, { mode: 0o600 });
    if (["token", "write"].includes(fault)) { await input.session().create(); await rm(join(input.directory, "credentials.json")); }
    let tokenReads = 0;
    input.onRequest = async (url) => {
      if (fault === "list" || fault === "token" && url.pathname.endsWith("/token")) throw failure;
      if (fault === "write" && url.pathname.endsWith("/token") && ++tokenReads === 2) await mkdir(join(input.directory, "credentials.json"));
    };
    const candidate = setupCloudflareTunnel(() => fault === "readiness" ? Promise.reject(failure) : Promise.resolve({ client: input.client, accountId, zoneId: accountId, zoneName: "example.test", identityProviderId: "provider", teamDomain: "example" }), { nodeId: "test-host", directory: input.directory, platform: process.platform, zoneName: "example.test" });
    const step = phase.startsWith("wrapper") || phase === "runner" ? candidate.step : input.session().step;
    const setup: SetupContext<SetupAnswers> = { answers: { version: 1, role: "host", nodeId: "test-host", agents: [], gatewayKinds: [], destination: { hostNodeId: "test-host", uplinkUrl: "wss://example.test/connector", reviewResearchHost: "test-host", corpusRepository: "", modelGatewayMachine: null } }, platform: process.platform, environment: { HOME: input.directory, XDG_STATE_HOME: input.directory }, repositoryRoot: input.directory };
    const lines: string[] = []; let actual: string | undefined;
    if (phase === "runner") { const result = await runSetupSteps([step], setup, { print: line => lines.push(line) }); assert.equal(result.exitCode, 1); actual = lines[0]?.split("\n")[0]; }
    else if (phase.endsWith("check")) { const reading = await step.check(setup, new AbortController().signal); assert.equal(reading.state, "unknown"); actual = "reason" in reading ? reading.reason : undefined; }
    else if (phase === "result") await assert.rejects(input.session().result(), (error: unknown) => { assert.ok(error instanceof SetupStepFailed); actual = error.message; return true; });
    else await assert.rejects(step.action(setup, { human: assert.fail, terminal: assert.fail, secret: assert.fail }, new AbortController().signal), (error: unknown) => {
      actual = tunnelActionFailureMessage(error, windowsCredentialWrite);
      return true;
    });
    assertTunnelDiagnostic(actual, expected, phase, fault, windowsCredentialWrite);
    assert.doesNotMatch(JSON.stringify({ actual, lines }), new RegExp(`${secret}|${token}`));
    assert.ok(input.methods.filter(method => method === "POST").length <= 1);
  }
});
await test("tunnel creates from protected intent and atomically publishes server-issued credentials", options, async (context) => {
  const input = await fixture(context);
  assert.equal((await input.session().check()).state, "absent");
  await assert.rejects(input.session().result(), /Verify the Cloudflare tunnel first/);
  const result = await input.session().create();
  assert.deepEqual(result, { state: "done-and-ours", value: { tunnelId, credentialsPath: join(input.directory, "credentials.json") } });
  const credentials = await input.files.read(join(input.directory, "credentials.json"));
  assert.deepEqual(credentials, { AccountTag: accountId, TunnelID: tunnelId, TunnelSecret: input.secret });
  if (process.platform !== "win32") for (const name of ["intent.json", "credentials.json"]) assert.equal((await stat(join(input.directory, name))).mode & 0o777, 0o600);
  assert.equal(input.methods.filter((method) => method === "POST").length, 1);
  assert.equal(inspect(result).includes(input.secret), false);
  assert.deepEqual(await input.session().result(), { tunnelId, credentialsPath: join(input.directory, "credentials.json") });
});
await test("fresh sessions adopt only the verified tunnel and matching private credentials", options, async (context) => {
  const input = await fixture(context);
  await input.session().create();
  input.methods.length = 0;
  assert.equal((await input.session().create()).state, "done-and-ours");
  assert.ok(input.methods.every((method) => method === "GET"));
  await input.files.write(join(input.directory, "credentials.json"), { AccountTag: accountId, TunnelID: tunnelId, TunnelSecret: "wrong" }, true);
  assert.equal((await input.session().create()).state, "conflicting");
  assert.ok(input.methods.every((method) => method === "GET"));
});
await test("lost create response recovers by name and secret without another POST", options, async (context) => {
  const input = await fixture(context); input.interrupted = true;
  assert.equal((await input.session().create()).state, "done-and-ours");
  assert.equal((await input.session().create()).state, "done-and-ours");
  assert.equal(input.methods.filter((method) => method === "POST").length, 1);
});
await test("an unobserved create never becomes a blind retry, even in a fresh session", options, async (context) => {
  const input = await fixture(context); input.interrupted = true; input.noCreate = true;
  const reading = await input.session().create();
  assert.equal(reading.state, "unknown");
  assert.equal("code" in reading && reading.code, "tunnel-create-uncertain");
  assert.ok("reason" in reading && reading.reason.includes(input.directory));
  assert.equal((await input.session().create()).state, "unknown");
  assert.equal(input.methods.filter((method) => method === "POST").length, 1);
  assert.equal(await input.files.read(join(input.directory, "credentials.json")), undefined);
});
await test("malformed credential observations remain unknown and never publish credentials", options, async (context) => {
  const input = await fixture(context); input.interrupted = true; input.tokenResult = "not-json";
  assert.equal((await input.session().create()).state, "unknown");
  assert.equal(await input.files.read(join(input.directory, "credentials.json")), undefined);
  assert.equal(input.methods.filter((method) => method === "POST").length, 1);
});
await test("a prepared intent reuses its secret after a restart before the first request", options, async (context) => {
  const input = await fixture(context);
  const secret = Buffer.alloc(32, 7).toString("base64");
  await input.files.write(join(input.directory, "intent.json"), { version: 1, accountId, name: remote.name, secret, attempted: false }, false);
  assert.equal((await input.session().create()).state, "done-and-ours");
  assert.equal(input.secret, secret);
});
await test("a leftover tunnel nothing is connected to is reused with its own secret after uninstall", options, async (context) => {
  const input = await fixture(context);
  const leftoverSecret = Buffer.alloc(32, 7).toString("base64");
  input.listed = [remote];
  input.detail = { ...remote, status: "down", conns_inactive_at: "2026-10-23T22:39:12Z" };
  input.tokenResult = Buffer.from(JSON.stringify({ a: accountId, t: tunnelId, s: leftoverSecret })).toString("base64");
  const timeZone = process.env.TZ;
  process.env.TZ = "America/New_York";
  context.after(() => { if (timeZone === undefined) delete process.env.TZ; else process.env.TZ = timeZone; });
  const notices: string[] = [];
  assert.equal((await input.session().check()).state, "absent");
  const result = await input.session().create(undefined, (line) => notices.push(line.replace(/\u202f/gu, " ")));
  assert.deepEqual(result, { state: "done-and-ours", value: { tunnelId, credentialsPath: join(input.directory, "credentials.json") } });
  assert.deepEqual(notices, [`Reusing tunnel cairn-test-host (${tunnelId}, last connected Oct 23, 2026, 6:39 PM EDT) from an earlier setup.`]);
  assert.deepEqual(await input.files.read(join(input.directory, "credentials.json")), { AccountTag: accountId, TunnelID: tunnelId, TunnelSecret: leftoverSecret });
  assert.equal(input.methods.includes("POST"), false);
  input.detail = { ...remote, status: "healthy" }; input.connections = [{ id: tunnelId }];
  assert.equal((await input.session().check()).state, "done-and-ours", "the installed host's own connection keeps a reused tunnel ours");
});
await test("a leftover tunnel that is connected, mismatched or of unproven status is never reused", options, async (context) => {
  const input = await fixture(context);
  input.listed = [remote];
  for (const [detail, connections] of [[{ ...remote, status: "healthy" }, []], [{ ...remote, status: "down" }, [{ id: tunnelId }]]] as const) {
    input.detail = detail; input.connections = connections;
    assert.deepEqual(await input.session().create(), { state: "conflicting", reason: "Tunnel cairn-test-host is connected from another machine. Choose another node ID." });
  }
  input.connections = [];
  for (const detail of [{ ...remote, status: "down", config_src: "cloudflare" }, { ...remote, status: "healthy", config_src: "cloudflare" }]) {
    input.detail = detail;
    assert.deepEqual(await input.session().create(), { state: "conflicting", reason: "Tunnel or credentials conflict. Choose another host name." });
  }
  for (const detail of [remote, { ...remote, status: "suspended" }]) {
    input.detail = detail;
    assert.equal((await input.session().create()).state, "unknown");
  }
  input.detail = { ...remote, status: "down" };
  for (const info of [{ total_count: 1 }, { total_pages: 2 }]) {
    input.connectionsInfo = info;
    assert.equal((await input.session().create()).state, "unknown");
  }
  assert.equal(await input.files.read(join(input.directory, "intent.json")), undefined);
  assert.equal(input.methods.includes("POST"), false);
});
await test("a reuse interrupted before its credentials rechecks that nothing is connected on the next run", options, async (context) => {
  const input = await fixture(context);
  const leftoverSecret = Buffer.alloc(32, 7).toString("base64");
  await input.files.prepare();
  await input.files.write(join(input.directory, "intent.json"), { version: 1, accountId, name: remote.name, secret: leftoverSecret, attempted: true, tunnelId, reused: true }, false);
  input.listed = [remote]; input.detail = { ...remote, status: "healthy" };
  input.tokenResult = Buffer.from(JSON.stringify({ a: accountId, t: tunnelId, s: leftoverSecret })).toString("base64");
  assert.deepEqual(await input.session().create(), { state: "conflicting", reason: "Tunnel cairn-test-host is connected from another machine. Choose another node ID." });
  assert.equal(await input.files.read(join(input.directory, "credentials.json")), undefined);
  input.detail = { ...remote, status: "down" };
  assert.equal((await input.session().create()).state, "done-and-ours");
  input.detail = { ...remote, status: "healthy" }; input.connections = [{ id: tunnelId }];
  assert.equal((await input.session().check()).state, "done-and-ours");
});
await test("failed and malformed observations never create tunnels", options, async (context) => {
  const input = await fixture(context);
  for (const listing of [[remote, remote], [{ ...remote, account_tag: "other" }]]) {
    input.listed = listing;
    assert.equal((await input.session().create()).state, "unknown");
  }
  input.failList = true;
  assert.equal((await input.session().create()).state, "unknown");
  assert.equal(input.methods.includes("POST"), false);
});
await test("missing credentials are rebuilt from verified intent without creating a tunnel", options, async (context) => {
  const input = await fixture(context); await input.session().create();
  await rm(join(input.directory, "credentials.json")); input.methods.length = 0;
  assert.equal((await input.session().check()).state, "absent");
  assert.equal((await input.session().create()).state, "done-and-ours");
  assert.equal(input.methods.includes("POST"), false);
});
await test("empty, malformed, shared, linked and symlinked intent is refused without network writes", options, async (context) => {
  const input = await fixture(context);
  const path = join(input.directory, "intent.json");
  for (const text of ["", "{", "{}"]) {
    await input.files.write(path, text, (await input.files.read(path).catch(() => null)) !== undefined);
    assert.equal((await input.session().create()).state, "conflicting");
  }
  await rm(path);
  await writeFile(path, "", { mode: 0o600 });
  await assert.rejects(input.files.read(path), SyntaxError);
  assert.equal((await input.session().create()).state, "unknown");
  await context.test("POSIX mode", { skip: process.platform === "win32" ? "Windows ACLs do not implement POSIX mode bits" : false }, async () => {
    await chmod(path, 0o644);
    await assert.rejects(input.files.read(path), /Unsafe tunnel file/);
    assert.equal((await input.session().create()).state, "unknown");
    await chmod(path, 0o600);
  });
  await link(path, `${path}.alias`);
  await assert.rejects(input.files.read(path), /Unsafe tunnel file/);
  assert.equal((await input.session().create()).state, "unknown");
  await context.test("file symlink", { skip: fileSymlinkSkip }, async () => {
    await rm(path); await symlink(`${path}.alias`, path);
    assert.equal((await input.session().create()).state, "unknown");
  });
  assert.equal(input.methods.includes("POST"), false);
});
await test("concurrent sessions cannot send two creates for the same intent", options, async (context) => {
  const input = await fixture(context);
  const entered = Promise.withResolvers<void>(); const finish = Promise.withResolvers<void>();
  input.onCreate = async () => { entered.resolve(); await finish.promise; };
  const first = input.session().create();
  try {
    await entered.promise;
    assert.equal((await input.session().create()).state, "unknown");
  } finally { finish.resolve(); }
  assert.equal((await first).state, "done-and-ours");
  assert.equal(input.methods.filter((method) => method === "POST").length, 1);
});
await nodeTest("failed atomic publication leaves credentials absent and resumes without another create", { ...options, skip: process.platform === "win32" ? "This fault injects POSIX publication; Windows uses native publication APIs" : false }, async (context) => {
  const input = await fixture(context);
  const publish = nodeConfigWriteOperations.commitWithoutReplacing.bind(nodeConfigWriteOperations);
  const mock = context.mock.method(nodeConfigWriteOperations, "commitWithoutReplacing", async (temporary: string, target: string) => {
    if (target.endsWith("credentials.json")) throw new Error("publication interrupted");
    await publish(temporary, target);
  });
  assert.equal((await input.session().create()).state, "unknown");
  assert.equal(await input.files.read(join(input.directory, "credentials.json")), undefined);
  assert.equal((await readdir(input.directory)).some((name) => name.endsWith(".tmp")), false);
  mock.mock.restore();
  assert.equal((await input.session().create()).state, "done-and-ours");
  assert.equal(input.methods.filter((method) => method === "POST").length, 1);
});
await nodeTest("setup stops when the tunnel credentials write is refused or unconfirmed", { ...options, skip: process.platform === "win32" }, async context => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const input = await fixture(context);
    const path = join(input.directory, "credentials.json");
    const setup = { answers: { role: "host" } as SetupAnswers, platform: process.platform,
      environment: { HOME: input.directory, XDG_STATE_HOME: input.directory }, repositoryRoot: input.directory };
    const step = setupCloudflareTunnel(() => Promise.resolve({ client: input.client, accountId, zoneId: accountId,
      zoneName: "example.test", identityProviderId: "provider", teamDomain: "example" }),
    { nodeId: "test-host", directory: input.directory, platform: process.platform, zoneName: "example.test", writeOperations: refusePublication(path, outcome) }).step;
    let advanced = false;
    const result = await runSetupSteps([step, { id: "later", applies: () => true,
      check: () => { advanced = true; return Promise.resolve({ state: "done-and-ours" }); }, action: () => Promise.resolve() }],
    setup, { print: () => undefined });
    assert.equal(result.exitCode, 1);
    assert.equal(advanced, false);
    assert.equal(result.reason?.split(" Log: ")[0], outcome + ": move at " + path);
    assert.equal(await input.files.read(path) === undefined, outcome === "confirmed-refused");
  }
});
await nodeTest("Cloudflare stops before dispatch when marking tunnel intent is refused or unconfirmed", { ...options, skip: process.platform === "win32" }, async context => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const input = await fixture(context);
    const path = join(input.directory, "intent.json");
    const writes = refusePublication(path, outcome);
    let marking = false;
    const session = input.session({ ...writes, commitReplacing: (source, target, baseline) => {
      marking = true; return writes.commitReplacing(source, target, baseline);
    }, commitWithoutReplacing: (source, target, baseline) => nodeConfigWriteOperations.commitWithoutReplacing(source, target, baseline) });
    await assert.rejects(session.create(), { outcome, message: outcome + ": move at " + path });
    assert.equal(marking, true);
    assert.equal(input.methods.includes("POST"), false);
    assert.equal((await input.files.read(path) as TunnelIntent).attempted, outcome === "unconfirmed");
  }
});
await test("host install renders the verified credentials path for cloudflared without the secret", options, async (context) => {
  const { renderTunnelConfig } = await import("../src/host-install-config.ts");
  const input = await fixture(context);
  const result = await input.session().create();
  assert.equal(result.state, "done-and-ours");
  if (result.state !== "done-and-ours") assert.fail("tunnel must be ready");
  const config = buildHostInstallConfig({ nodeId: "test-host", browserOrigin: "https://browser.example.test", uplinkHostname: "uplink.example.test", tunnelName: "cairn-test-host", reviewResearchHostNodeId: "test-host", environment: { HOME: input.directory }, repositoryRoot: input.directory, nodeProgram: process.execPath, connectorLabel: "cairn-test" });
  config.tunnel.id = result.value.tunnelId;
  config.tunnel.credentialsFile = result.value.credentialsPath;
  const text = renderTunnelConfig(config)!;
  assert.ok(text.includes(`tunnel: "${tunnelId}"`));
  assert.ok(text.includes(`credentials-file: ${JSON.stringify(result.value.credentialsPath)}`));
  assert.ok(text.includes('hostname: "browser.example.test"'));
  assert.ok(text.includes('hostname: "uplink.example.test"'));
  assert.equal(text.includes(input.secret), false);
});
await test("recorded M1 response fields support creation, adoption, uncertain recovery and deletion", options, async (context) => {
  const { cloudflareTunnel } = await import("../src/setup/cloudflare-tunnel.ts");
  const { cleanupTunnelSmoke } = await import("../smoke/setup-cloudflare-tunnel.mts");
  const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/tunnel-m1-responses.json", import.meta.url), "utf8")) as { fixtures: { method: string; path: string; response: unknown }[] };
  const selectedAccount = "11111111111111111111111111111111";
  const selectedTunnel = "00000000-0000-4000-8000-000000000001";
  for (const interrupted of [false, true]) {
    const root = await realpath(await privateTempDirectory(join(tmpdir(), "cai2865-recorded-")));
    context.after(() => rm(root, { recursive: true, force: true }));
    let secret: string | undefined;
    const queue = [...recorded.fixtures.slice(0, 7), ...recorded.fixtures.slice(5, 7), ...recorded.fixtures.slice(7)];
    const methods: string[] = [];
    const client = createCloudflareClient(Buffer.from(token), (input, request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = request?.method ?? "GET";
      methods.push(method);
      if (url.pathname.endsWith("/token")) {
        assert.ok(secret);
        return Promise.resolve(success(Buffer.from(JSON.stringify({ a: selectedAccount, t: selectedTunnel, s: secret })).toString("base64")));
      }
      const next = queue.shift();
      assert.ok(next);
      assert.equal(method, next.method);
      assert.equal(url.pathname, next.path);
      if (method === "POST") {
        if (typeof request?.body !== "string") assert.fail("Expected a JSON request body.");
        const body = JSON.parse(request.body) as { tunnel_secret: string; name: string; config_src: string };
        secret = body.tunnel_secret;
        assert.equal(body.name, "cairn-setup-test-host");
        assert.equal(body.config_src, "local");
        if (interrupted) throw new Error("Create response interrupted.");
      }
      return Promise.resolve(Response.json(next.response));
    });
    context.after(() => { client.dispose(); });
    const session = () => cloudflareTunnel({ client, accountId: selectedAccount, nodeId: "setup-test-host", directory: join(root, "tunnel"), platform: process.platform });
    assert.equal((await session().check()).state, "absent");
    const created = await session().create();
    assert.deepEqual(created, { state: "done-and-ours", value: { tunnelId: selectedTunnel, credentialsPath: join(root, "tunnel", "credentials.json") } });
    assert.deepEqual(await session().create(), created);
    const connections = await client.request(`/accounts/${selectedAccount}/cfd_tunnel/${selectedTunnel}/connections`);
    assert.ok(Array.isArray(connections.result) && connections.result.length > 0);
    assert.equal(await cleanupTunnelSmoke(client, root, selectedAccount, "setup-test-host", selectedTunnel), true);
    assert.equal(methods.filter((method) => method === "POST").length, 1);
    assert.equal(methods.filter((method) => method === "DELETE").length, 1);
    assert.equal(queue.length, 0);
    await assert.rejects(stat(root), { code: "ENOENT" });
  }
});

await test("publication crash aliases are reconciled before verifying existing credentials", { ...options, skip: process.platform === "win32" ? "Windows native publication does not create POSIX crash aliases" : false }, async (context) => {
  const input = await fixture(context);
  await input.session().create();
  const target = join(input.directory, "credentials.json");
  await rm(target);
  const script = `
    import { link } from "node:fs/promises";
    const { writeConfigFileAtomically, nodeConfigWriteOperations } = await import(${JSON.stringify(new URL("../../contract/src/config-writer.ts", import.meta.url).href)});
    let text = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) text += chunk;
    nodeConfigWriteOperations.commitWithoutReplacing = async (temporary, destination) => {
      await link(temporary, destination);
      process.exit(19);
    };
    await writeConfigFileAtomically(${JSON.stringify(target)}, text, { replaceExisting: false });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  let errors = "";
  child.stderr.on("data", (bytes: Buffer) => { errors += bytes.toString(); });
  const exited = new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
  child.stdin.end(JSON.stringify({ AccountTag: accountId, TunnelID: tunnelId, TunnelSecret: input.secret }));
  assert.equal(await exited, 19, errors);
  const temporaryName = (await readdir(input.directory)).find((name) => name.startsWith("credentials.json.") && name.endsWith(".tmp"));
  assert.ok(temporaryName);
  const temporary = join(input.directory, temporaryName);
  assert.equal((await stat(target)).nlink, 2);
  input.methods.length = 0;
  assert.equal((await input.session().check()).state, "done-and-ours");
  assert.equal((await stat(target)).nlink, 1);
  await assert.rejects(stat(temporary), { code: "ENOENT" });
  assert.ok(input.methods.every((method) => method === "GET"));
});
await test("publication reconciliation leaves unrelated aliases and other inodes untouched", { ...options, skip: process.platform === "win32" ? "Windows native publication does not create POSIX crash aliases" : false }, async (context) => {
  const input = await fixture(context);
  await input.session().create();
  const target = join(input.directory, "credentials.json");
  const unrelated = `${target}.alias`;
  const temporary = `${target}.123.00000000-0000-4000-8000-000000000001.tmp`;
  await link(target, unrelated);
  await writeFile(temporary, await readFile(target), { mode: 0o600 });
  assert.equal((await input.session().check()).state, "unknown");
  assert.equal((await stat(unrelated)).nlink, 2);
  assert.equal((await stat(temporary)).nlink, 1);
});
for (const status of [409]) await test(`decoded create rejection ${status} clears attempted and permits a later explicit retry`, options, async (context) => {
    const input = await fixture(context);
    input.rejection = Response.json({ success: false, errors: [{ code: 1000, message: "Rejected" }], result: null }, { status });
    assert.equal((await input.session().create()).state, "absent");
    assert.equal((await input.files.read(join(input.directory, "intent.json")) as TunnelIntent).attempted, false);
    assert.equal(input.methods.filter((method) => method === "POST").length, 1);
    input.rejection = undefined;
    assert.equal((await input.session().create()).state, "done-and-ours");
    assert.equal(input.methods.filter((method) => method === "POST").length, 2);
});
await test("completed credentials with no remote tunnel stop before another create", options, async (context) => {
  const input = await fixture(context); await input.session().create();
  input.listed = []; input.methods.length = 0;
  const result = await input.session().create();
  assert.equal(result.state, "conflicting");
  assert.equal("code" in result && result.code, "tunnel-missing");
  assert.ok("reason" in result && result.reason.includes(input.directory));
  assert.ok("reason" in result && result.reason.includes("Cloudflare dashboard"));
  assert.equal(input.methods.includes("POST"), false);
});

await finishTests();
