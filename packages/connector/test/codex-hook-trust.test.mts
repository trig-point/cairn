import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { CODEX_HOOK_TRUST_BYPASS_FLAG } from "../src/actions/launch-flags.ts";
import { checkCodexHookTrust, CODEX_HOOK_LIST_TIMEOUT_MS } from "../src/actions/codex-hook-trust.ts";
import { waitUntil } from "./support/settle.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { fakeAppServerWorld, fakeThreadServers, standardReply } from "./support/fake-app-server.mts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-hook-inventory-")));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
const repo = join(scratch, "repo");
const parent = join(repo, "parent");
const cwd = join(parent, "lane");
const codexHome = join(repo, ".codex");
for (const directory of [cwd, codexHome, join(repo, ".git")]) mkdirSync(directory, { recursive: true });
writeFileSync(join(codexHome, "hooks.json"), "{}");

const hook = (source: string, sourcePath: string, trustStatus: string, keySource = sourcePath) =>
  ({ key: `${keySource}:session_start:0:0`, enabled: true, source, sourcePath, trustStatus });
const home = hook("user", join(codexHome, "hooks.json"), "untrusted");
const plugin = hook("plugin", join(codexHome, "plugins/example/hooks/hooks.json"), "untrusted", "example@market:hooks/hooks.json");
const project = hook("project", join(cwd, ".codex/hooks.json"), "modified");
const listing = (hooks: readonly unknown[], errors: readonly unknown[] = [], warnings: readonly unknown[] = []) =>
  ({ data: [{ cwd, hooks, warnings, errors }] });
const duplicateRepresentation = `loading hooks from both ${join(codexHome, "hooks.json")} and ${join(codexHome, "config.toml")}; prefer a single representation for this layer`;
const reviewedPlugin = { ...plugin, trustStatus: "trusted" };
const defaultLaunch = { executable: "/opt/codex/bin/codex", cwd, environment: { CODEX_HOME: codexHome } };

async function expectHookDecision(result: unknown, expected: boolean, message: string, launch = defaultLaunch): Promise<void> {
  const { CODEX_HOME: listedHome } = launch.environment;
  const world = fakeAppServerWorld(standardReply({
    initialize: id => JSON.stringify({ id, result: { userAgent: "cairn-connector/0.169.1", codexHome: listedHome } }),
    "hooks/list": id => result === "timeout" ? undefined
      : JSON.stringify(result === "rpc-error" ? { id, error: { code: -32603, message: "private" } } : { id, result }),
  }), { codexHome: listedHome, workingDirectory: launch.cwd });
  let now = 0;
  const pending = checkCodexHookTrust(launch, ["-c", "check_for_update_on_startup=false"], new AbortController().signal,
    5_000, (configArgs, invocation) => {
      assert.deepEqual(invocation, launch);
      assert.deepEqual(configArgs, ["-c", "check_for_update_on_startup=false"]);
      return world.server;
    }, () => now);
  if (result === "timeout") {
    assert.ok(await waitUntil(() => world.children[0]?.methods().includes("hooks/list") === true, CONNECTOR_TEST_HANG_CEILING_MS));
    now += CODEX_HOOK_LIST_TIMEOUT_MS;
    world.timer.runDelay(CODEX_HOOK_LIST_TIMEOUT_MS);
  }
  const decision = await pending;
  assert.deepEqual([decision.flags.includes(CODEX_HOOK_TRUST_BYPASS_FLAG), decision.message.split(", ").at(-1)], [expected, message]);
  assert.equal(world.launches[0]?.env.CODEX_HOME, listedHome);
  assert.deepEqual(world.children[0]?.requests.at(-1)?.params, { cwds: [launch.cwd] });
  assert.equal(world.children[0]?.reaped, 1);
}

void test("a project hook needing review keeps the prompt", async () =>
  await expectHookDecision(listing([home, project]), false, "project hook needs review"));
void test("a trusted plugin does not block an untrusted home hook", async () =>
  await expectHookDecision(listing([home, reviewedPlugin]), true, "all 1 hooks needing review come from home"));
void test("no hooks needing review leaves the flag off", async () =>
  await expectHookDecision(listing([reviewedPlugin, { ...home, enabled: false }]), false, "no hooks need review"));
void test("a hooks listing error keeps the prompt", async () =>
  await expectHookDecision(listing([home], [{ message: "private" }]), false, "listing reported errors or warnings"));
void test("Codex's both-files hooks warning does not block an untrusted home hook", async () =>
  await expectHookDecision(listing([home], [], [duplicateRepresentation]), true, "all 1 hooks needing review come from home"));
void test("any other hooks warning keeps the prompt, even beside the both-files warning", async () => {
  const outcomes = await Promise.allSettled([
    expectHookDecision(listing([home], [], ["skipped an unreadable hook"]), false, "listing reported errors or warnings"),
    expectHookDecision(listing([home], [], [duplicateRepresentation, "skipped an unreadable hook"]), false, "listing reported errors or warnings"),
    expectHookDecision(listing([home], [], [{ message: duplicateRepresentation }]), false, "listing reported errors or warnings"),
  ]);
  assert.deepEqual(outcomes.flatMap(result => result.status === "rejected" ? [String(result.reason)] : []), []);
});
void test("a malformed hooks listing keeps the prompt", async () =>
  await expectHookDecision({ data: [{ hooks: [home] }] }, false, "malformed listing"));
void test("malformed hook entries keep the prompt", async () => {
  const outcomes = await Promise.allSettled([
    expectHookDecision(listing([home, { ...reviewedPlugin, key: "bad:session_start:0:0" }]), false, "invalid hook key"),
    expectHookDecision(listing([home, { ...reviewedPlugin, enabled: undefined }]), false, "malformed hook entry"),
    expectHookDecision(listing([project, { ...reviewedPlugin, trustStatus: "unknown" }]), false, "unknown hook trust status"),
  ]);
  assert.deepEqual(outcomes.flatMap(result => result.status === "rejected" ? [String(result.reason)] : []), []);
});
void test("the Codex home resolves its alias and refuses a lookalike hook", async () => {
  const alias = join(scratch, "Alias");
  symlinkSync(codexHome, alias, "junction");
  const launch = { ...defaultLaunch, environment: { CODEX_HOME: process.platform === "win32" ? alias.toLowerCase() : alias } };
  await expectHookDecision(listing([home]), true, "all 1 hooks needing review come from home", launch);
  const outside = join(scratch, "Alias-extra", "hooks.json");
  mkdirSync(dirname(outside));
  writeFileSync(outside, "{}");
  await expectHookDecision(listing([hook("user", outside, "untrusted")]), false, "hook outside the Codex home layer needs review", launch);
  if (process.platform !== "win32") {
    const linked = join(codexHome, "config.toml");
    symlinkSync(outside, linked);
    try {
      await expectHookDecision(listing([hook("user", linked, "untrusted")]), false, "hook outside the Codex home layer needs review", defaultLaunch);
    } finally {
      rmSync(linked);
    }
  }
});
void test("a hooks listing RPC error keeps the prompt", async () =>
  await expectHookDecision("rpc-error", false, "listing failed (rpc-error)"));
void test("a hooks listing timeout keeps the prompt", async () =>
  await expectHookDecision("timeout", false, "listing timed out"));

function projectFile(context: TestContext, directory: string, file = ".codex/hooks.json"): void {
  const path = join(directory, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}");
  context.after(() => rmSync(path));
}

async function expectProjectRefusal(context: TestContext, directory: string, file: string): Promise<void> {
  projectFile(context, directory, file);
  await expectHookDecision(listing([home]), false, `project hook configuration (${file})`);
}
void test("a lane hooks file blocks an otherwise eligible listing", context => expectProjectRefusal(context, cwd, ".codex/hooks.json"));
void test("a parent hooks file blocks an otherwise eligible listing", context => expectProjectRefusal(context, parent, ".codex/hooks.json"));
void test("a project config file blocks an otherwise eligible listing", context => expectProjectRefusal(context, cwd, ".codex/config.toml"));
void test("a hooks file above the repo root leaves the flag on", async context => {
  projectFile(context, scratch);
  await expectHookDecision(listing([home]), true, "all 1 hooks needing review come from home");
});

const launchArgs = ["-c", "check_for_update_on_startup=false"];
const pluginOff = ["-c", `hooks.state={"${plugin.key}"={enabled=false}}`];
const bothListings = [launchArgs, [...launchArgs, ...pluginOff]];
async function switchOff(...listings: unknown[]) {
  const servers = fakeThreadServers(standardReply({
    initialize: id => JSON.stringify({ id, result: { userAgent: "cairn-connector/0.169.1", codexHome } }),
    "hooks/list": id => JSON.stringify({ id, result: listings.shift() }),
  }), { codexHome, workingDirectory: cwd });
  const configArgs: (readonly string[])[] = [];
  const decision = await checkCodexHookTrust(defaultLaunch, launchArgs, new AbortController().signal, 5_000, args => {
    configArgs.push(args);
    return servers.startServer(args);
  }, () => 0);
  assert.deepEqual(servers.children.map(child => child.reaped), configArgs.map(() => 1));
  return { decision, configArgs };
}
void test("an unreviewed plugin hook is switched off for the launch and the rest is decided without it", async () => {
  const off = { ...plugin, enabled: false };
  const withHome = await switchOff(listing([home, plugin]), listing([home, off]));
  const modified = await switchOff(listing([{ ...plugin, trustStatus: "modified" }]), listing([off]));
  assert.deepEqual([withHome.configArgs, withHome.decision.flags], [bothListings, [...pluginOff, CODEX_HOOK_TRUST_BYPASS_FLAG]]);
  assert.match(withHome.decision.message, /switched off plugin hooks needing review: example@market:hooks\/hooks\.json:session_start:0:0$/u);
  assert.deepEqual([modified.configArgs, modified.decision], [bothListings,
    { flags: pluginOff, message: `Codex hook trust: no flag, no hooks need review; switched off plugin hooks needing review: ${plugin.key}`, reviewNotNeeded: true }]);
});
void test("an already-disabled plugin hook needs no second listing", async () =>
  assert.deepEqual(await switchOff(listing([{ ...plugin, enabled: false }])), { configArgs: [launchArgs],
    decision: { flags: [], message: "Codex hook trust: no flag, no hooks need review", reviewNotNeeded: true } }));
void test("a plugin hook Codex does not switch off keeps the prompt", async () =>
  assert.deepEqual(await switchOff(listing([home, plugin]), listing([home, plugin])), { configArgs: bothListings,
    decision: { flags: [], message: "Codex hook trust: no flag, plugin hook needs review" } }));
