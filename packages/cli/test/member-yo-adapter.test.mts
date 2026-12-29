import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { adapterConfigPath, alertStatePath, yoProgramPath } from "@cairn/connector/yo-adapter";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { serviceName } from "@cairn/host-service";
import { readInstallRecord } from "../src/host-install-record.ts";
import { reconcileYoAdapter } from "../src/member-yo-adapter.ts";
import { checkSetupMember } from "../src/setup-member-runtime.ts";
import { runMemberInstall, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { memberFixture, memberRequest, memberUninstallContext } from "./member-install-fixture.mts";
import type { MemberInstallContext } from "../src/member-install-types.ts";

const macOnly = { skip: process.platform === "win32" ? "The yo adapter is a macOS launchd job" : false };
const label = "cairn.yo-adapter";
const rerun = { role: "member" as const, overwrite: false };
const tokenSha256 = "a".repeat(64);
const settings = (listenPort: number) => ({
  listenPort, tokenSha256, yoOrigin: "http://127.0.0.1:4141",
  requestHeaderBytes: 16_384, requestHeaderFields: 32, requestHeaderMilliseconds: 5_000, requestBodyMilliseconds: 30_000,
  requestBodyBytes: 4_194_304, maxUnauthenticated: 16, maxActive: 8, responseHeaderBytes: 16_384, responseHeaderFields: 128,
  responseBytes: 16_777_216, eventBytes: 1_048_576, responseHeaderMilliseconds: 1_200_000, responseIdleMilliseconds: 1_200_000,
  absoluteMilliseconds: 1_200_000, secretMilliseconds: 5_000, stopMilliseconds: 5_000,
});

async function listen(port = 0): Promise<Server> {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/** An admitted member with a settings file and a yo program, not yet configured as a yo provider. */
async function member() {
  const fixture = await memberFixture("darwin");
  const free = await listen();
  const port = (free.address() as AddressInfo).port;
  await close(free);
  fixture.control.admission = { kind: "admitted", nodeId: memberRequest.nodeId! };
  const home = fixture.paths.home;
  for (const [path, text, mode] of [[adapterConfigPath(home), JSON.stringify(settings(port)), 0o600], [yoProgramPath(home), "", 0o700]] as const) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { mode });
  }
  const install = async (context: MemberInstallContext = fixture.context, request: Parameters<typeof runMemberInstall>[0] = rerun) => {
    const outcome = await runMemberInstall(request, context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  };
  const configure = async (yoAdapter: object | undefined) => {
    const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { yoAdapter?: object | undefined } };
    config.connector.yoAdapter = yoAdapter;
    await writeFile(fixture.paths.configPath, JSON.stringify(config, null, 2));
  };
  const provide = () => configure({ role: "provider", relayUrl: "wss://127.0.0.1", adapterPort: port });
  await install(fixture.context, memberRequest);
  const plist = join(fixture.root, "agents", `${label}.plist`);
  const recorded = async () => (await readInstallRecord(fixture.paths.recordPath, [])).services[label];
  const adapterLines = () => fixture.output.filter((line) => line.startsWith("yo adapter:"));
  const jobCalls = (name: string) => fixture.launchctl.calls.filter((call) => (call[1] === "bootout" || call[1] === "bootstrap") && call.some((part) => part.includes(name)));
  return { ...fixture, port, install, configure, provide, plist, recorded, adapterLines, jobCalls };
}

async function sandbox(body: (input: Awaited<ReturnType<typeof member>>) => Promise<void>) {
  const input = await member();
  try { await body(input); } finally { await input.close(); }
}

void test("member install adds the yo adapter only for a macOS provider", macOnly, () => sandbox(async (input) => {
  await input.configure({ role: "client", relayUrl: "wss://127.0.0.1", listenPort: input.port });
  await input.install();
  assert.equal(input.launchctl.loaded.has(label), false);
  await input.provide();
  await input.install();
  assert.equal(input.launchctl.loaded.has(label), true);
  const definition = await readFile(input.plist, "utf8");
  assert.match(definition, /yo-adapter\/bin\.js/u);
  assert.match(definition, /<key>ThrottleInterval<\/key><integer>3<\/integer>/u);
  assert.deepEqual(input.adapterLines(), ["yo adapter: registered; it needs a login session"]);
  for (const platform of ["linux", "win32"] as const) {
    await reconcileYoAdapter({} as never, { platform } as never, false);
  }
}));

void test("member install skips the yo adapter while its port is held", macOnly, () => sandbox(async (input) => {
  const holder = await listen(input.port);
  try {
    await input.provide();
    await input.install();
    assert.equal(input.launchctl.loaded.has(label), false);
    assert.equal(await input.recorded(), undefined);
    assert.deepEqual(input.adapterLines(), [`yo adapter: port ${input.port} is in use; not installed`]);
  } finally { await close(holder); }
}));

void test("member install succeeds when the yo adapter cannot be planned and leaves it running", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  const calls = input.jobCalls(label).length;
  await chmod(adapterConfigPath(input.paths.home), 0o644);
  await input.install();
  assert.equal(input.launchctl.loaded.has(label), true);
  assert.equal(input.jobCalls(label).length, calls);
  assert.equal(input.adapterLines().at(-1), "yo adapter: not changed: adapter.json must have mode 600 or 400");
  assert.equal(input.output.join("\n").includes(tokenSha256), false);
}));

void test("member install succeeds when applying the yo adapter fails", macOnly, () => sandbox(async (input) => {
  input.launchctl.bootstrapFailureLabels.add(label);
  await input.provide();
  await input.install();
  assert.equal(input.launchctl.loaded.has(label), false);
  assert.match(input.adapterLines().at(-1)!, /^yo adapter: service cairn\.yo-adapter: register failed.*rerun cairn install member to retry$/u);
}));

void test("member install upgrades the yo adapter while it holds its port", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  const before = (await input.recorded())!.appliedDigest;
  const own = await listen(input.port);
  try {
    await writeFile(adapterConfigPath(input.paths.home), JSON.stringify({ ...settings(input.port), tokenSha256: "b".repeat(64) }));
    await input.install();
    assert.notEqual((await input.recorded())!.appliedDigest, before);
    assert.equal(input.launchctl.loaded.has(label), true);
  } finally { await close(own); }
}));

void test("member install keeps the running yo adapter when the port it is moved to is held", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  const calls = input.jobCalls(label).length;
  // Holding the adapter's own port keeps the system from handing it out again as the occupied one.
  const own = await listen(input.port);
  const holder = await listen();
  const moved = (holder.address() as AddressInfo).port;
  try {
    await writeFile(adapterConfigPath(input.paths.home), JSON.stringify(settings(moved)));
    await input.configure({ role: "provider", relayUrl: "wss://127.0.0.1", adapterPort: moved });
    await input.install();
    assert.equal(input.jobCalls(label).length, calls);
    assert.equal(input.launchctl.loaded.has(label), true);
    assert.equal(input.adapterLines().at(-1), `yo adapter: port ${moved} is in use; not changed`);
  } finally {
    await close(holder);
    await close(own);
  }
}));

void test("member install replaces the yo adapter when the release changes", macOnly, () => sandbox(async (input) => {
  await input.provide();
  const release = (name: string) => ({ ...input.context, member: { ...input.context.member, connectorDigest: () => name } });
  await input.install(release("first release"));
  const before = (await input.recorded())!.appliedDigest;
  const calls = input.jobCalls(label).length;
  await input.install(release("second release"));
  assert.notEqual((await input.recorded())!.appliedDigest, before);
  assert.ok(input.jobCalls(label).length > calls);
}));

void test("member install names why the yo adapter it would remove cannot be read", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  await input.configure(undefined);
  const real = input.launchctl.manager;
  const manager: typeof real = { ...real, inspect: (target, options) => serviceName(target) === label
    ? Promise.resolve({ status: "unreadable", name: label, message: "launchctl print failed" }) : real.inspect(target, options) };
  await input.install({ ...input.context, member: { ...input.context.member, manager } });
  assert.equal(input.launchctl.loaded.has(label), true);
  assert.equal(input.adapterLines().at(-1), `yo adapter: service unreadable ${label}: launchctl print failed; rerun cairn install member to retry`);
}));

void test("member install removes the yo adapter without --overwrite once the config stops naming it", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  await input.configure(undefined);
  await input.install();
  assert.equal(input.launchctl.loaded.has(label), false);
  await assert.rejects(lstat(input.plist), { code: "ENOENT" });
  assert.equal(await input.recorded(), undefined);
}));

void test("a record that cannot be written while the yo adapter is removed fails the member install", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  await input.configure(undefined);
  const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: async (source: string, destination: string) => {
    if (destination === input.paths.recordPath && !input.launchctl.loaded.has(label)) throw new Error("record write refused");
    await nodeConfigWriteOperations.commitReplacing(source, destination);
  } };
  assert.equal((await runMemberInstall(rerun, { ...input.context, writeOperations })).status, "refused");
}));

void test("a cancelled run stops before the yo adapter is changed", macOnly, async () => {
  await assert.rejects(reconcileYoAdapter({} as never, { platform: "darwin", signal: AbortSignal.abort() } as never, false), { name: "AbortError" });
});

void test("a rerun with a stopped yo adapter restarts neither herdr nor the connector", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  await input.install();
  input.launchctl.loaded.delete(label);
  const herdr = input.jobCalls("cairn.herdr").length, connector = input.jobCalls("cairn.connector").length;
  await input.install();
  assert.equal(input.launchctl.loaded.has(label), true);
  assert.deepEqual([input.jobCalls("cairn.herdr").length, input.jobCalls("cairn.connector").length], [herdr, connector]);
}));

void test("setup reports a member done while the yo adapter is stopped", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  input.launchctl.loaded.delete(label);
  assert.deepEqual(await checkSetupMember(memberRequest, input.context, new AbortController().signal), { state: "done-and-ours" });
}));

void test("uninstall removes the yo adapter and keeps adapter.json", macOnly, () => sandbox(async (input) => {
  await input.provide();
  await input.install();
  const state = alertStatePath(input.paths.home);
  const ask = "11111111-2222-4333-8444-555555555555";
  await mkdir(dirname(state), { recursive: true });
  await writeFile(state, JSON.stringify({ id: ask, posted: true }));
  // No host answers the revoke here, so uninstall reports 1.
  assert.equal(await runUninstallCommand(["--yes"], memberUninstallContext(input)), 1, input.output.join("\n"));
  assert.equal(input.launchctl.loaded.has(label), false);
  await assert.rejects(lstat(input.plist), { code: "ENOENT" });
  await assert.rejects(lstat(state), { code: "ENOENT" });
  await lstat(adapterConfigPath(input.paths.home));
  assert.ok(input.output.some((line) => line.endsWith(`cairn ask withdraw ${ask}`)), input.output.join("\n"));
}));
