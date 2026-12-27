import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { inspect } from "node:util";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AgentProfileStore } from "../src/agent-profile-store.ts";
import { profileDigest } from "../src/agent-profile.ts";
import { registerCodexHook } from "../src/codex-hook-registration.ts";
import { hookLauncher, profileHookGroup, readLegacyHookPaths, verifyRuntimeMove } from "../src/codex-hook-runtime.ts";
import { manageCodexProfile, type CodexProfileOptions } from "../src/codex-profile.ts";
import {
  assertCodexLaunchConfig, codexHomeServers, codexPaneProbe, codexResumeIsLegacy, prepareCodexProfileLaunch, prepareCodexProfileResume,
} from "../src/codex-profile-launch.ts";
import { CodexAppServerError, isRecord, readThreadId } from "../src/transcript/codex/app-server.ts";
import { CODEX_PROFILE_HANDLER, CODEX_PROFILE_HANDLER_FILE } from "../src/codex-profile-hook.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS } from "../src/durable-write.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { codexProfileHookIdentity, codexProfileServer, codexProfileShell, codexProfileTurn } from "../smoke/codex-profile-turn.mts";

const executable = process.env.CAIRN_REAL_CODEX;
const skip = process.platform !== "darwin" || executable === undefined ? "Set CAIRN_REAL_CODEX to the macOS Codex executable." : false;


function fixture(context: TestContext, drain?: () => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-codex-profile-")));
  context.after(async () => {
    await drain?.();
    rmSync(root, { recursive: true, force: true });
  });
  const codexHome = join(root, "codex");
  const cwd = join(root, "work");
  mkdirSync(codexHome);
  mkdirSync(cwd);
  const options: CodexProfileOptions = { stateRoot: join(root, "state"), nodeId: "test-member",
    codexHome, executable: executable ?? assert.fail("Missing native Codex"), cwd,
    environment: { HOME: root, CODEX_HOME: codexHome, PATH: process.env.PATH },
    signal: AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS) };
  const store = new AgentProfileStore(options.stateRoot, options.nodeId);
  function publish(revision: string, includeHook: boolean) {
    const files = [
      ["AGENTS.md", `CAIRN-RULES-${revision}\n`],
      ["skills/orchestrator/SKILL.md", "---\nname: orchestrator\ndescription: profile canary\n---\nSkill body\n"],
      ["workflows/managed-lane-launch.md", "Workflow fixture\n"],
      ...(includeHook ? [["hooks/required.json", JSON.stringify({ handler: CODEX_PROFILE_HANDLER }) + "\n"]] : []),
    ];
    const contents = files.map(([, content]) => content ?? assert.fail("Missing content"));
    store.stage({ contents, desired: { outcome: "desired",
      identity: { hostId: "profile-host", epoch: "11111111-1111-4111-8111-111111111111", revision: revision.repeat(64) },
      manifest: { version: 1, entries: files.map(([path], index) => ({
        path: path ?? assert.fail("Missing path"), sha256: profileDigest(contents[index] ?? assert.fail("Missing content")),
      })) } } });
    store.commit(() => { store.publish(); store.sync(); });
  }
  return { options, store, publish };
}

void test("Codex shares thread writer ownership and keeps the session pin write-once", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const servers: ReturnType<typeof codexProfileServer>[] = [];
  const { options, publish } = fixture(context, async () => {
    await Promise.all(servers.map(server => server.stopAndWaitForExit()));
  });
  writeFileSync(join(options.codexHome, "config.toml"), `[projects.${JSON.stringify(options.cwd)}]\ntrust_level = "trusted"\n`);
  publish("a", false);
  const pin = prepareCodexProfileLaunch(options, await manageCodexProfile(options, "install"));
  const createServer = (home: string) => codexProfileServer({ ...options, codexHome: home,
    environment: { ...options.environment, CODEX_SQLITE_HOME: options.codexHome } });
  const owner = createServer(pin.environment.CODEX_HOME);
  const reader = createServer(options.codexHome);
  servers.push(owner, reader);
  const deadline = { signal: options.signal, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MS };
  const started = await owner.call({ ...deadline, method: "thread/start", params: { cwd: options.cwd } });
  const threadId = readThreadId(started);
  assert.ok(threadId);
  await owner.call({ ...deadline, method: "thread/inject_items", params: { threadId,
    items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: "Writer ownership fixture" }] }] } });
  const loaded = await reader.call({ ...deadline, method: "thread/read", params: { threadId, includeTurns: false } });
  assert.ok(isRecord(loaded) && isRecord(loaded.thread) && Number.isSafeInteger(loaded.thread.createdAt));
  assert.match(String(loaded.thread.createdAt), /^\d{10}$/u);
  const digest = pin.journal(threadId, "attempt-one", []);
  assert.equal(pin.journal(threadId, "attempt-one", []), digest);
  assert.throws(() => pin.journal(threadId, "attempt-two", []), /could not be recorded/u);
  const override = join(pin.environment.CODEX_HOME, "AGENTS.override.md");
  writeFileSync(override, "unexpected rules\n");
  assert.throws(() => pin.verify(), /launch pin changed/u);
  rmSync(override);
  const resume = { ...deadline, method: "thread/resume", params: { threadId } } as const;
  await assert.rejects(reader.call(resume), error => error instanceof CodexAppServerError && error.rpcCode === -32600);
  assert.equal(await owner.stopAndWaitForExit(), true);
  const resumed = await reader.call(resume);
  assert.ok(isRecord(resumed) && isRecord(resumed.thread));
  assert.equal(resumed.thread.id, threadId);
  publish("b", false);
  const current = await manageCodexProfile(options, "install");
  assert.equal(current.identity.revision, "b".repeat(64));
  const configPath = join(options.codexHome, "config.toml");
  writeFileSync(configPath, `${readFileSync(configPath, "utf8")}\n[tui]\nscreen_reader_detection_done = true\n`);
  const restored = prepareCodexProfileResume(options, threadId, digest);
  assert.equal(restored.identity.revision, "a".repeat(64));
  assert.match(readFileSync(join(restored.environment.CODEX_HOME, "AGENTS.md"), "utf8"), /CAIRN-RULES-a/u);
  const uiConfig = readFileSync(configPath, "utf8");
  writeFileSync(configPath, `${uiConfig}foreign_key = true\n`);
  assert.throws(() => restored.verify(), /unqualified/u);
  writeFileSync(configPath, uiConfig);
  rmSync(dirname(realpathSync(join(restored.environment.CODEX_HOME, "AGENTS.md"))), { recursive: true });
  assert.throws(() => prepareCodexProfileResume(options, threadId, digest));
});

void test("Codex pinned launch hides a late user skill and keeps the user HOME for tools and MCP", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const servers: ReturnType<typeof codexProfileServer>[] = [];
  const { options, publish } = fixture(context, async () => { await Promise.all(servers.map(server => server.stopAndWaitForExit())); });
  const [userHome, mcpHome] = [join(dirname(options.cwd), "user"), join(options.cwd, "mcp-home")];
  Object.assign(options.environment, { HOME: userHome, SHELL: "/bin/zsh" });
  mkdirSync(join(userHome, ".codex"), { recursive: true });
  writeFileSync(join(userHome, ".codex/config.toml"), "[invalid-fixture\n");
  writeFileSync(join(userHome, ".codex/AGENTS.md"), "ORDINARY-USER-RULES\n");
  writeFileSync(join(userHome, ".zprofile"), 'export CAIRN_PROFILE_HOME="$HOME/profile"\n');
  writeFileSync(join(userHome, ".zshrc"), 'cairn_user_rc() { printf "H=%s P=%s\\n" "$HOME" "$CAIRN_PROFILE_HOME"; }\n');
  writeFileSync(join(options.codexHome, "config.toml"), `[projects.${JSON.stringify(options.cwd)}]\ntrust_level = "trusted"\n\n`
    + `[mcp_servers.probe]\ncommand = "/bin/sh"\nargs = ["-c", ${JSON.stringify(`printf %s "$HOME" > ${mcpHome}`)}]\n`);
  publish("a", false);
  const pin = prepareCodexProfileLaunch(options, await manageCodexProfile(options, "install"));
  const pinned = { ...options, codexHome: pin.environment.CODEX_HOME, configArgs: pin.pinFlags([]), environment: { ...pin.environment, HOME: pin.processHome } };
  const [managed, ordinary] = [codexProfileServer(pinned), codexProfileServer({ ...options, environment: { ...options.environment, CODEX_SQLITE_HOME: options.codexHome } })];
  servers.push(managed, ordinary);
  const skills = async (server: typeof managed, forceReload: boolean) => ((await server.call({ method: "skills/list", params: { cwds: [options.cwd], forceReload },
    signal: options.signal, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MS })) as { data: { skills: { name: string; path: string }[] }[] })
    .data[0]?.skills.filter(skill => !skill.path.includes("/.system/")).map(skill => [skill.name, realpathSync(skill.path)]);
  await Promise.all([skills(managed, false), skills(ordinary, false)]);
  mkdirSync(join(userHome, ".agents/skills/late"), { recursive: true });
  writeFileSync(join(userHome, ".agents/skills/late/SKILL.md"), "---\nname: late\ndescription: late ordinary skill\n---\nLate body\n");
  assert.ok((await skills(ordinary, true))?.some(([name]) => name === "late"));
  assert.deepEqual(await skills(managed, true), [["orchestrator", realpathSync(join(pin.environment.CODEX_HOME, "skills/orchestrator/SKILL.md"))]]);
  const requests: string[] = [];
  const output = await codexProfileTurn(pinned, "cairn_user_rc", pinned.configArgs, {
    observeInput: input => requests.push(JSON.stringify(input)),
    observeStderr: stderr => assert.doesNotMatch(stderr, /Under-development features enabled: shell_snapshot_v2/u),
  });
  assert.deepEqual([output.trimEnd().split("\n").at(-1), readFileSync(mcpHome, "utf8")], [`H=${userHome} P=${userHome}/profile`, userHome]);
  assert.match(requests.join("\n"), /CAIRN-RULES-a/u);
  assert.doesNotMatch(requests.join("\n"), /ORDINARY-USER-RULES/u);
  assert.deepEqual(pin.pinFlags(["-c", "model_providers.local.name=Local"]), pin.pinFlags([]));
  assert.throws(() => { mkdirSync(join(pin.processHome, ".agents")); pin.verify(); }, /holds user skills/u);
});

void test("Codex pin flags restore HOME only for stdio servers and refuse what a moved HOME cannot serve", () => {
  const stdio = { command: "/bin/sh" };
  assert.deepEqual(codexHomeServers([{ mcp_servers: { kept: stdio, own: { ...stdio, env: { HOME: "/x" } }, web: { url: "remote", enabled: false } } }]), ["kept"]);
  for (const [document, reason] of [[{ mcp_servers: { "bad name": stdio } }, /name/u], [{ mcp_servers: { web: { url: "remote" } } }, /HTTP MCP server web/u],
    [{ model_providers: { helper: { auth: { command: "token" } } } }, /provider auth/u], [{ model_providers: { bedrock: { aws: { profile: "lane" } } } }, /provider auth/u]] as const) assert.throws(() => codexHomeServers([document]), reason);
});

void test("Codex launch refuses a project folder that contains the user home", context => {
  const home = realpathSync(mkdtempSync(join(process.platform === "win32" ? process.cwd() : tmpdir(), "cairn-codex-chain-")));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const [codexHome, cwd] = [join(home, "codex"), join(home, "codex", "work")];
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), `[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`);
  const options = { stateRoot: join(home, "state"), nodeId: "test-member", codexHome, executable: process.execPath, cwd, environment: { HOME: home }, signal: AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MS) };
  assertCodexLaunchConfig(options);
  assert.throws(() => { renameSync(join(cwd, ".git"), join(home, ".git")); assertCodexLaunchConfig(options); }, /contains the user home/u);
});

// The pin path needs no native Codex: the snapshot is hand-made and Node stands in for the executable.
function pinnedConversation(context: TestContext, base = 'model = "fixture-model"\n') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-codex-folders-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const [codexHome, cwd] = [join(root, "codex"), join(root, "work")];
  mkdirSync(cwd);
  const key = `${"a".repeat(64)}.${"b".repeat(64)}`;
  mkdirSync(join(codexHome, ".cairn-profile", key), { recursive: true });
  writeFileSync(join(codexHome, ".cairn-profile", key, "AGENTS.md"), "rules\n");
  const configPath = join(codexHome, "config.toml");
  const config = `${base}\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n`;
  writeFileSync(configPath, config);
  const options = { stateRoot: join(root, "state"), nodeId: "test-member", codexHome, executable: process.execPath, cwd,
    environment: { HOME: root }, signal: context.signal };
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const digest = prepareCodexProfileLaunch(options, {
    identity: { hostId: "host", epoch: sessionId, revision: "c".repeat(64) },
    snapshot: { key, hookless: true, executableDigest: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
      files: [{ path: "AGENTS.md", sha256: profileDigest("rules\n") }] },
  }).journal(sessionId, "attempt", []);
  const resume = (saved = digest) => prepareCodexProfileResume(options, sessionId, saved).verify();
  /** Rewrites the pin as the release before this one saved it, over the whole file. */
  function saveAsEarlierRelease(): string {
    const journal = join(options.stateRoot, "codex-profile-sessions", profileDigest(options.nodeId), sessionId);
    const record = JSON.parse(readFileSync(journal, "utf8")) as { descriptor: { configuration: { digest: string } } };
    record.descriptor.configuration.digest = createHash("sha256").update(readFileSync(configPath)).digest("hex");
    const text = JSON.stringify(record);
    rmSync(journal);
    writeFileSync(journal, text);
    return profileDigest(text);
  }
  return { options, cwd, configPath, config, resume, saveAsEarlierRelease };
}

const otherFolder = (name: string) => `\n[projects.${JSON.stringify(`/elsewhere/${name}`)}]\ntrust_level = "trusted"\n`;
const skipOnWindows = process.platform === "win32" ? "Codex pins need POSIX ownership." : false;

void test("Codex launch reads a config file with many trusted folders", { skip: skipOnWindows }, context => {
  const { options, config, configPath, resume } = pinnedConversation(context);
  writeFileSync(configPath, config + Array.from({ length: 2000 }, (_, index) => otherFolder(`folder-${index}`)).join(""));
  assert.ok(statSync(configPath).size > 100 * 1024);
  assertCodexLaunchConfig(options);
  resume();
});

void test("Codex launch names an oversized config file and its size", { skip: skipOnWindows }, context => {
  const { options, config, configPath } = pinnedConversation(context);
  writeFileSync(configPath, `${config}# PRIVATE-LINE ${"x".repeat(1024 * 1024)}\n`);
  assert.throws(() => assertCodexLaunchConfig(options), { message:
    `Codex profile file ${JSON.stringify(configPath)} is ${statSync(configPath).size} bytes, over the limit of 1048576.` });
});

void test("Codex resume ignores trust added for another folder", { skip: skipOnWindows }, context => {
  const { config, configPath, resume } = pinnedConversation(context);
  writeFileSync(configPath, config + otherFolder("added"));
  assert.doesNotThrow(() => resume());
  writeFileSync(configPath, `${config}\n[tui]\nscreen_reader_detection_done = true\n${otherFolder("added")}`);
  assert.doesNotThrow(() => resume());
});

void test("Codex resume refuses a change to its own folder's trust table", { skip: skipOnWindows }, context => {
  const { config, configPath, resume } = pinnedConversation(context);
  writeFileSync(configPath, `${config}note = "changed"\n`);
  assert.throws(() => resume(), /resume configuration changed/u);
  writeFileSync(configPath, config.replace('"trusted"', '"untrusted"'));
  assert.throws(() => resume(), /unqualified/u);
});

void test("Codex resume refuses another model provider or MCP server", { skip: skipOnWindows }, context => {
  const { config, configPath, resume } = pinnedConversation(context);
  for (const change of ['model_provider = "other"\n', 'mcp_servers.added.command = "/bin/sh"\n']) {
    writeFileSync(configPath, change + config);
    assert.throws(() => resume(), /resume configuration changed/u);
  }
});

void test("Codex resume accepts a pin an earlier release saved", { skip: skipOnWindows }, context => {
  const { resume, saveAsEarlierRelease } = pinnedConversation(context);
  const saved = saveAsEarlierRelease();
  assert.doesNotThrow(() => resume(saved));
});

void test("Codex resume refuses an earlier release's pin after a real change", { skip: skipOnWindows }, context => {
  const { config, configPath, resume, saveAsEarlierRelease } = pinnedConversation(context);
  const saved = saveAsEarlierRelease();
  writeFileSync(configPath, `model_provider = "other"\n${config}`);
  assert.throws(() => resume(saved), /resume configuration changed/u);
});

void test("Codex launch names the broken line of a config file without quoting it", { skip: skipOnWindows }, context => {
  const { options, config, configPath } = pinnedConversation(context);
  writeFileSync(configPath, `${config}api_key = "PRIVATE-LINE" broken\n`);
  const message = `Codex config file ${JSON.stringify(configPath)} is not valid TOML at line ${config.split("\n").length}.`;
  assert.throws(() => assertCodexLaunchConfig(options), (error: Error) => {
    assert.equal(error.message, message);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(inspect(error), /PRIVATE-LINE/u);
    return true;
  });
});

void test("Codex resume accepts an earlier release's pin after Codex appended its counters", { skip: skipOnWindows }, context => {
  const { config, configPath, resume, saveAsEarlierRelease } = pinnedConversation(context);
  const saved = saveAsEarlierRelease();
  writeFileSync(configPath, `${config}\n[tui]\nscreen_reader_detection_done = true\n`);
  assert.doesNotThrow(() => resume(saved));
});

void test("Codex pin parsing refuses missing malformed and out-of-root records", context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-bad-pin-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeId = "test-member";
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const journal = join(root, "codex-profile-sessions", profileDigest(nodeId), sessionId);
  const options = { stateRoot: root, codexHome: root, cwd: root, nodeId, executable: process.execPath, environment: {}, signal: context.signal };
  assert.throws(() => prepareCodexProfileResume(options, sessionId, "a".repeat(64)), /unavailable/u);
  mkdirSync(dirname(journal), { recursive: true });
  writeFileSync(journal, "{");
  assert.throws(() => prepareCodexProfileResume(options, sessionId, profileDigest("{")), SyntaxError);
  const bad = JSON.stringify({ sessionId, attempt: "attempt", descriptor: { key: `${"a".repeat(64)}.${"b".repeat(64)}`,
    executableDigest: "c".repeat(64), files: [{ path: "../AGENTS.md", sha256: "d".repeat(64) }], invocationFlags: [] } });
  writeFileSync(journal, bad);
  assert.throws(() => prepareCodexProfileResume(options, sessionId, profileDigest(bad)), /pin is invalid/u);
});

void test("Codex pane probe requires the child to inherit the approved home", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { options } = fixture(context);
  const bin = join(options.cwd, "bin");
  mkdirSync(bin);
  const command = join(bin, "codex");
  symlinkSync(options.executable, command);
  const environment = { ...options.environment, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: options.codexHome,
    CODEX_SQLITE_HOME: options.codexHome, FIXTURE_HOME: options.codexHome };
  const digest = profileDigest(JSON.stringify([options.environment.HOME, options.codexHome, options.codexHome, options.cwd, command]));
  const nonce = "a".repeat(32);
  const probe = codexPaneProbe(nonce, digest);
  assert.equal(await codexProfileShell({ ...options, environment }, probe), `${nonce}:verified`);
  assert.equal(await codexProfileShell({ ...options, environment }, `unset CODEX_HOME; CODEX_HOME=$FIXTURE_HOME; ${probe}`), `${nonce}:refused`);
});

void test("Codex accepts only pre-cutover provenance when both managed records are absent", async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-codex-cutover-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeId = "test-member";
  const journal = join(root, "codex-profile-sessions", profileDigest(nodeId));
  mkdirSync(journal, { recursive: true });
  writeFileSync(join(journal, "cutover"), "1700000000");
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const legacy = (createdAt?: number) => codexResumeIsLegacy({ stateRoot: root, home: root, nodeId, sessionId,
    signal: new AbortController().signal, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MS,
    server: { call: () => Promise.resolve({ thread: { createdAt } }) } });
  assert.equal(await legacy(1_699_999_999), true);
  assert.equal(await legacy(1_700_000_000), false);
  assert.equal(await legacy(), false);
  writeFileSync(join(journal, sessionId), "{}");
  assert.equal(await legacy(1_699_999_999), false);
  rmSync(journal, { recursive: true });
  rmSync(join(root, "codex-profile-sessions"), { recursive: true });
  mkdirSync(join(root, ".cairn-profile"));
  assert.equal(await legacy(1_700_000_000), false);
});

void test("Codex discovery and readiness refuse foreign paths config drift and revocation", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { options, store, publish } = fixture(context);
  const rules = join(options.codexHome, "AGENTS.md");
  publish("a", false);
  writeFileSync(rules, "foreign");
  await assert.rejects(manageCodexProfile(options, "install"), /Foreign Codex file/u);
  assert.equal(readFileSync(rules, "utf8"), "foreign");
  rmSync(rules);
  const override = join(options.codexHome, "AGENTS.override.md");
  writeFileSync(override, "Foreign user rules");
  await assert.rejects(manageCodexProfile(options, "install"), /shadows managed rules/u);
  assert.throws(() => lstatSync(rules), { code: "ENOENT" });
  rmSync(override);
  assert.equal((await manageCodexProfile(options, "install")).identity.revision, "a".repeat(64));
  const installedSkill = join(options.codexHome, "skills", "orchestrator");
  const installedTarget = readlinkSync(installedSkill);
  rmSync(installedSkill);
  await assert.rejects(manageCodexProfile(options, "install"), /Codex discovery path changed/u);
  symlinkSync(installedTarget, installedSkill);
  chmodSync(rules, 0o644);
  await assert.rejects(manageCodexProfile(options, "check"), /profile permissions changed/u);
  chmodSync(rules, 0o600);
  const skill = realpathSync(join(options.codexHome, "skills/orchestrator/SKILL.md"));
  await assert.rejects(manageCodexProfile({ ...options, configArgs: ["-c", `skills.config=[{path=${JSON.stringify(skill)},enabled=false}]`] }, "check"),
    /did not discover exactly one approved orchestrator skill/u);
  const competing = join(options.cwd, ".agents", "skills", "orchestrator");
  mkdirSync(competing, { recursive: true });
  writeFileSync(join(competing, "SKILL.md"), "---\nname: orchestrator\ndescription: competing skill\n---\nForeign\n");
  await assert.rejects(manageCodexProfile(options, "check"), /did not discover exactly one approved orchestrator skill/u);
  rmSync(competing, { recursive: true });
  publish("b", false);
  await assert.rejects(manageCodexProfile(options, "check"), /stale/u);
  mkdirSync(competing, { recursive: true });
  writeFileSync(join(competing, "SKILL.md"), "---\nname: orchestrator\ndescription: competing skill\n---\nForeign\n");
  await assert.rejects(manageCodexProfile(options, "install"), /did not discover exactly one approved orchestrator skill/u);
  assert.match(readFileSync(rules, "utf8"), /CAIRN-RULES-a/u);
  rmSync(competing, { recursive: true });
  assert.equal((await manageCodexProfile(options, "install")).identity.revision, "b".repeat(64));
  store.commit(() => store.revoke());
  await assert.rejects(manageCodexProfile(options, "check"), /revoked/u);
  assert.match(readFileSync(rules, "utf8"), /CAIRN-RULES-b/u);
});

void test("Codex refuses a skill root that reaches private profile storage before staging", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  for (const entry of ["workspace", "system"]) {
    const { options, publish } = fixture(context);
    const owner = join(options.codexHome, ".cairn-profile");
    const alias = entry === "workspace" ? join(options.cwd, ".agents", "skills", "archive") : join(options.codexHome, "skills", ".system");
    mkdirSync(owner, { mode: 0o700 });
    publish("a", false);
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(owner, alias);
    await assert.rejects(manageCodexProfile(options, "install"), /skill root overlaps/u);
    assert.deepEqual(readdirSync(owner), ["activation.lock"]);
    for (const name of ["AGENTS.md", "skills/orchestrator", "workflows/managed-lane-launch.md"]) {
      assert.throws(() => lstatSync(join(options.codexHome, name)), { code: "ENOENT" });
    }
  }
});

void test("Codex refuses a lower-layer disable of the future ordinary skill", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { options, publish } = fixture(context);
  const config = join(options.codexHome, "config.toml");
  const alias = join(options.codexHome, "skills", "orchestrator", "SKILL.md");
  const configText = `[[skills.config]]\npath = ${JSON.stringify(alias)}\nenabled = false\n`;
  writeFileSync(config, configText);
  publish("a", false);
  await assert.rejects(manageCodexProfile({ ...options,
    configArgs: ["-c", 'skills.config=[{name="different-skill",enabled=true}]'] }, "install"), /settings disable/u);
  assert.equal(readFileSync(config, "utf8"), configText);
  assert.throws(() => lstatSync(join(options.codexHome, "AGENTS.md")), { code: "ENOENT" });
});

void test("Codex refuses publication when ordinary discovery inputs change after the private probe", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { options, publish } = fixture(context);
  const rules = join(options.codexHome, "AGENTS.md");
  const owner = join(options.codexHome, ".cairn-profile");
  publish("a", false);
  await manageCodexProfile(options, "install");
  publish("b", false);
  const privateHome = () => readdirSync(owner).find(name => name.startsWith("qualification-"));
  let finished = false;
  const result = manageCodexProfile(options, "install").finally(() => { finished = true; });
  const refused = assert.rejects(result, /discovery inputs changed/u);
  void refused.catch(() => undefined);
  while (!finished && privateHome() === undefined) await nextTurn();
  while (!finished && privateHome() !== undefined) await nextTurn();
  writeFileSync(join(options.cwd, "AGENTS.md"), "Workspace instructions added during qualification.");
  await refused;
  assert.match(readFileSync(rules, "utf8"), /CAIRN-RULES-a/u);
  assert.throws(() => lstatSync(join(owner, "pending.json")), { code: "ENOENT" });
});

void test("Codex requires the exact trusted entry and its wrapper refuses handler startup faults", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { options, publish } = fixture(context);
  publish("a", true);
  const hooks = join(options.codexHome, "hooks.json");
  const foreign = { matcher: "^foreign$", hooks: [{ type: "command", command: "echo foreign" }] };
  writeFileSync(hooks, JSON.stringify({ hooks: { PreToolUse: [foreign] } }));
  await assert.rejects(manageCodexProfile(options, "install"), /needs native Codex trust/u);
  assert.equal(existsSync(join(options.codexHome, "AGENTS.md")), false);
  const registered = readFileSync(hooks, "utf8");
  const json = JSON.parse(registered) as { hooks: { PreToolUse: unknown[] } };
  assert.deepEqual(json.hooks.PreToolUse[0], foreign);
  const native = await codexProfileHookIdentity(options, 1);
  const registeredInode = statSync(hooks).ino;
  const config = join(options.codexHome, "config.toml");
  writeFileSync(config, `[hooks.state.${JSON.stringify(native.key)}]\ntrusted_hash = "${native.currentHash}"\n`);
  assert.equal((await manageCodexProfile(options, "install")).trustedHash, native.currentHash);
  assert.equal(readFileSync(hooks, "utf8"), registered);
  assert.equal(statSync(hooks).ino, registeredInode);
  const marker = join(options.cwd, "marker");
  const command = "printf ran > marker";
  await codexProfileTurn(options, command);
  assert.equal(readFileSync(marker, "utf8"), "ran");
  rmSync(marker);
  const owner = join(options.codexHome, ".cairn-profile");
  const handler = join(owner, "current", CODEX_PROFILE_HANDLER_FILE);
  const approvedHandler = readFileSync(handler, "utf8");
  rmSync(handler);
  assert.match(await codexProfileTurn(options, command), /blocked by PreToolUse hook/u);
  assert.equal(existsSync(marker), false);
  writeFileSync(handler, approvedHandler);
  chmodSync(handler, 0);
  assert.match(await codexProfileTurn(options, command), /blocked by PreToolUse hook/u);
  assert.equal(existsSync(marker), false);
  chmodSync(handler, 0o600);
  const dispatcher = join(owner, "dispatch.mjs");
  const original = readFileSync(dispatcher, "utf8");
  for (const fault of ["missing", "unreadable", "startup"] as const) {
    if (fault === "missing") rmSync(dispatcher);
    if (fault === "unreadable") { writeFileSync(dispatcher, original); chmodSync(dispatcher, 0); }
    if (fault === "startup") { chmodSync(dispatcher, 0o600); writeFileSync(dispatcher, "invalid javascript here"); }
    assert.match(await codexProfileTurn(options, command), /blocked by PreToolUse hook/u, fault);
    assert.equal(existsSync(marker), false, fault);
  }
  await assert.rejects(manageCodexProfile(options, "check"), /dispatcher changed/u);
  writeFileSync(dispatcher, original);
  assert.match(await codexProfileTurn(options, "printf CAIRN_PROFILE_PROHIBITED > marker"), /blocked by PreToolUse hook/u);
  assert.equal(existsSync(marker), false);
  writeFileSync(config, "");
  await assert.rejects(manageCodexProfile(options, "check"), /needs native Codex trust/u);
  publish("b", false);
  rmSync(dispatcher);
  assert.equal((await manageCodexProfile(options, "install")).trustedHash, undefined);
  assert.equal(readFileSync(dispatcher, "utf8"), original);
  assert.equal((await manageCodexProfile(options, "check")).identity.revision, "b".repeat(64));
  assert.equal(readFileSync(hooks, "utf8"), registered);
});

void test("Codex reinstalls a missing registration with a valid existing dispatcher", { skip, timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const { options, publish } = fixture(context);
  publish("a", true);
  await assert.rejects(manageCodexProfile(options, "install"), /needs native Codex trust/u);
  const hooks = join(options.codexHome, "hooks.json");
  const dispatcher = join(options.codexHome, ".cairn-profile", "dispatch.mjs");
  const inode = statSync(dispatcher).ino;
  const original: unknown = JSON.parse(readFileSync(hooks, "utf8"));
  const { foreignGroup, bytes } = competingWriter(hooks, 0);
  rmSync(hooks);
  await assert.rejects(manageCodexProfile(options, "install"), /needs native Codex trust/u);
  assert.deepEqual(JSON.parse(readFileSync(hooks, "utf8")), original);
  writeFileSync(hooks, bytes(1));
  await assert.rejects(manageCodexProfile(options, "install"), /needs native Codex trust/u);
  const merged = JSON.parse(readFileSync(hooks, "utf8")) as { hooks: { PreToolUse: unknown[] } };
  assert.deepEqual(merged.hooks.PreToolUse[0], foreignGroup(1));
  assert.equal(merged.hooks.PreToolUse.length, 2);
  assert.equal(statSync(dispatcher).ino, inode);
});

const managedGroup = { matcher: "^managed$", hooks: [{ type: "command", command: "echo CAIRN_PROFILE_REQUIRED_HOOK", timeout: 60 }] };

function hookFiles(context: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "cairn-hook-registration-"));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = join(home, ".cairn-profile");
  mkdirSync(owner, { mode: 0o700 });
  return { owner, path: join(home, "hooks.json") };
}

function competingWriter(path: string, saves: number, timing: "staging" | "read" = "staging") {
  const foreignGroup = (save: number) => ({ matcher: "^foreign$", hooks: [{ type: "command", command: `echo édition ${save}` }] });
  const bytes = (save: number) => Buffer.from(JSON.stringify({ hooks: { PreToolUse: [foreignGroup(save)] } }) + "\r\n");
  let edits = 0;
  let staged = false;
  function save() {
    if (edits === saves) return;
    writeFileSync(path + ".editor", bytes(++edits));
    renameSync(path + ".editor", path);
  }
  const stagingOperations = { ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    rename(from: string, to: string) {
      renameSync(from, to);
      staged = true;
      if (timing === "staging") save();
    },
    readHookBytes(descriptor: number, buffer: Buffer, offset: number, length: number, position: null) {
      if (staged && timing === "read") {
        staged = false;
        save();
      }
      return readSync(descriptor, buffer, offset, length, position);
    },
  };
  return { foreignGroup, bytes, stagingOperations, edits: () => edits };
}

void test("Codex hook registration merges a competing save and backs up both inputs exactly", { skip: process.platform === "win32" }, context => {
  const { path, owner } = hookFiles(context);
  const writer = competingWriter(path, 1);
  writeFileSync(path, writer.bytes(0));
  assert.equal(registerCodexHook(path, owner, managedGroup, true, writer.stagingOperations).registered, true);
  assert.equal(writer.edits(), 1);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { hooks: { PreToolUse: [writer.foreignGroup(1), managedGroup] } });
  for (const input of [writer.bytes(0), writer.bytes(1)]) {
    const backup = join(owner, `hooks-${createHash("sha256").update(input).digest("hex")}.backup`);
    assert.deepEqual(readFileSync(backup), input);
    assert.equal(statSync(backup).mode & 0o777, 0o600);
  }
  assert.equal(readdirSync(owner).length, 2);
});

void test("Codex hook registration refuses after three competing saves and preserves the last bytes", { skip: process.platform === "win32" }, context => {
  const { path, owner } = hookFiles(context);
  const writer = competingWriter(path, 4);
  writeFileSync(path, writer.bytes(0));
  assert.throws(() => registerCodexHook(path, owner, managedGroup, true, writer.stagingOperations), /Retry the install after edits/u);
  assert.equal(writer.edits(), 3);
  assert.deepEqual(readFileSync(path), writer.bytes(3));
  assert.equal(readdirSync(owner).length, 3);
});

void test("Codex hook registration retries a save during comparison within the same three-attempt limit", { skip: process.platform === "win32" }, context => {
  const { path, owner } = hookFiles(context);
  const writer = competingWriter(path, 1, "read");
  writeFileSync(path, writer.bytes(0));
  assert.equal(registerCodexHook(path, owner, managedGroup, true, writer.stagingOperations).registered, true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { hooks: { PreToolUse: [writer.foreignGroup(1), managedGroup] } });

  const persistent = competingWriter(path, 4, "read");
  writeFileSync(path, persistent.bytes(0));
  assert.throws(() => registerCodexHook(path, owner, managedGroup, true, persistent.stagingOperations), /Retry the install after edits/u);
  assert.equal(persistent.edits(), 3);
  assert.deepEqual(readFileSync(path), persistent.bytes(3));
});

void test("Codex hook registration creates exclusively and accepts the exact registration without writing", { skip: process.platform === "win32" }, context => {
  const { path, owner } = hookFiles(context);
  const writer = competingWriter(path, 1);
  assert.throws(() => registerCodexHook(path, owner, managedGroup, true, writer.stagingOperations), /Retry the install after edits/u);
  assert.deepEqual(readFileSync(path), writer.bytes(1));
  rmSync(path);
  assert.equal(registerCodexHook(path, owner, managedGroup, true).registered, true);
  const bytes = readFileSync(path);
  const inode = statSync(path).ino;
  assert.equal(registerCodexHook(path, owner, managedGroup, true).registered, true);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(statSync(path).ino, inode);
  assert.deepEqual(readdirSync(owner), []);
});

void test("Codex hook registration refuses invalid files and conflicting registrations without writing", { skip: process.platform === "win32" }, context => {
  const { path, owner } = hookFiles(context);
  const invalidFiles = [
    [Buffer.alloc(0), /Invalid Codex hook configuration/u],
    [Buffer.from(competingWriter(path, 0).bytes(0).toString().replace("édition", "\xff"), "latin1"), /Invalid UTF-8/u],
    [Buffer.from("{"), /Invalid Codex hook configuration/u],
    [Buffer.alloc(2_097_153), /Invalid Codex hook file/u],
    [Buffer.from(JSON.stringify({ hooks: { PreToolUse: [managedGroup, managedGroup] } })), /registration changed/u],
  ] as const;
  for (const [bytes, error] of invalidFiles) {
    writeFileSync(path, bytes);
    assert.throws(() => registerCodexHook(path, owner, managedGroup, true), error);
    assert.deepEqual(readFileSync(path), bytes);
  }
  renameSync(path, path + ".target");
  symlinkSync(path + ".target", path);
  assert.throws(() => registerCodexHook(path, owner, managedGroup, true), /Cannot open Codex hook file/u);
  assert.deepEqual(readdirSync(owner), []);
});

void test("Codex migration replaces only the owned command bytes in place", { skip: process.platform === "win32" }, context => {
  const { path, owner } = hookFiles(context);
  const oldCommand = JSON.stringify(managedGroup.hooks[0]?.command);
  const next = { ...managedGroup, hooks: [{ type: "command", command: "echo CAIRN_PROFILE_REQUIRED_HOOK moved", timeout: 60 }] };
  const foreign = '{ "matcher" : "^other$", "hooks" : [{ "type":"command", "command":"echo édition" }] }';
  const bytes = `{ "note": ${oldCommand}, "hooks": { "PreToolUse": [${foreign}, ${JSON.stringify(managedGroup)}, ${foreign}] }}\r\n`;
  const expected = bytes.replace(`"command":${oldCommand}`, `"command":${JSON.stringify(next.hooks[0]?.command)}`);
  writeFileSync(path, bytes);
  assert.equal(registerCodexHook(path, owner, next, true, SYSTEM_DURABLE_WRITE_OPERATIONS, managedGroup).registered, true);
  assert.equal(readFileSync(path, "utf8"), expected);
  const inode = statSync(path).ino;
  registerCodexHook(path, owner, next, true, SYSTEM_DURABLE_WRITE_OPERATIONS, managedGroup);
  assert.equal(statSync(path).ino, inode);
});

void test("Codex migration refuses missing or altered ownership without publishing", { skip: process.platform === "win32" }, context => {
  const { path, owner } = hookFiles(context);
  const next = { ...managedGroup, hooks: [{ type: "command", command: "echo CAIRN_PROFILE_REQUIRED_HOOK moved", timeout: 60 }] };
  const inputs = [[], [{ ...managedGroup, matcher: "^altered$" }], [managedGroup, next]]
    .map(PreToolUse => JSON.stringify({ hooks: { PreToolUse } }));
  inputs.push(`{"hooks":{},"hooks":{"PreToolUse":[${JSON.stringify(managedGroup)}]}}`);
  for (const bytes of inputs) {
    writeFileSync(path, bytes);
    assert.throws(() => registerCodexHook(path, owner, next, true, SYSTEM_DURABLE_WRITE_OPERATIONS, managedGroup), /registration changed/u);
    assert.equal(readFileSync(path, "utf8"), bytes);
  }
  assert.deepEqual(readdirSync(owner), []);
});

void test("Codex runtime moves retain the unchanged component's digest", { skip: process.platform === "win32" }, () => {
  const tools = join(tmpdir(), "Cairn's tools");
  const dispatcher = (revision: string) => join(tools, "releases", `cairn-${revision.repeat(40)}`, "packages", "connector", "dist", "codex-profile-hook.js");
  const node = join(tools, "node-v22.23.4", "bin", "node");
  const owner = join(tools, "codex", ".cairn-profile");
  const oldRuntime = { node, dispatcher: dispatcher("a"), nodeHash: "a".repeat(64), dispatcherHash: "b".repeat(64), versioned: false };
  const { node: previousNode, dispatcher: previousDispatcher } = readLegacyHookPaths(owner, hookLauncher(oldRuntime),
    profileHookGroup(owner, join(owner, "dispatch.mjs"), node));
  assert.deepEqual([previousNode, previousDispatcher], [node, oldRuntime.dispatcher]);
  const next = { ...oldRuntime, dispatcher: dispatcher("b"), versioned: true };
  verifyRuntimeMove(oldRuntime, next);
  assert.throws(() => verifyRuntimeMove(oldRuntime, { ...next, nodeHash: "c".repeat(64) }), /runtime changed/u);
});
