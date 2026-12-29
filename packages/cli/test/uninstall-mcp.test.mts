import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import { loginShellAgent } from "../../../test-support/agent-cli.mts";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { SESSION_ENVIRONMENT } from "../src/corpus-launch.ts";
import { readMcp, runAgentMcp } from "../src/uninstall-mcp.ts";
import { type UninstallContext } from "../src/uninstall-plan.ts";
import { withUninstallCommandContext } from "../src/uninstall-command.ts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
import { domain, type Fixture, sandbox, uninstallContext, uninstall, put, windowsServices, fakeDocker } from "./support/uninstall-fixture.mts";

const MCP_REMOVE = { claude: "claude mcp remove --scope user cairn-corpus", codex: "codex mcp remove cairn-corpus", gemini: "agy mcp remove cairn-corpus" } as const;

type AgentCli = keyof typeof MCP_REMOVE;

const claudeFile = (fixture: Fixture) => join(fixture.paths.home, ".claude.json");

const codexFile = (fixture: Fixture) => join(fixture.paths.home, ".codex", "config.toml");

const geminiFile = (fixture: Fixture) => join(fixture.paths.home, ".gemini", "config", "mcp_config.json");

const mcpLines = (fixture: Fixture) => fixture.output.filter((line) => line.includes("cairn-corpus MCP server"));

/** The node-and-bundle entry setup registers outside the macOS Claude mux, for an earlier release. */
function directEntry(fixture: Fixture, rules: typeof win32 | undefined = undefined) {
  const at = (...parts: string[]) => rules === undefined ? join(fixture.root, ...parts).replaceAll("\\", "/") : rules.join("C:\\Cairn", ...parts);
  return { command: at("tools", rules === undefined ? "node" : "node.exe"), args: [at("old-release", "packages", "mcp", "dist", "server.mjs")],
    env: { XDG_CONFIG_HOME: fixture.context.environment.XDG_CONFIG_HOME! } };
}

function muxEntry(fixture: Fixture) {
  const direct = directEntry(fixture);
  return { type: "stdio", command: "/usr/bin/env", args: ["-i", `HOME=${fixture.paths.home}`, ...Object.entries(SESSION_ENVIRONMENT).map(([name, value]) => `${name}=${value}`), join(fixture.root, "mux", "mcp-mux"), "--isolated", direct.command, ...direct.args], env: {} };
}

async function registerClaude(fixture: Fixture, entry: object | undefined) {
  await put(claudeFile(fixture), JSON.stringify({ numStartups: 3, mcpServers: entry === undefined ? {} : { "cairn-corpus": entry } }));
}

async function registerCodex(fixture: Fixture, entry: ReturnType<typeof directEntry> | undefined) {
  const lines = ['model = "gpt"', ...entry === undefined ? [] : ["[mcp_servers.cairn-corpus]", `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((value) => JSON.stringify(value)).join(", ")}]`, "[mcp_servers.cairn-corpus.env]",
    ...Object.entries(entry.env).map(([name, value]) => `${name} = ${JSON.stringify(value)}`)]];
  await put(codexFile(fixture), `${lines.join("\n")}\n`);
}

const OTHER_SERVER = { command: "/usr/bin/true", env: { MADE_UP_KEY: "made-up-value" }, unknownField: 1 };

async function registerGemini(fixture: Fixture, entry: object | undefined) {
  await put(geminiFile(fixture), JSON.stringify({ mcpServers: { other: OTHER_SERVER, ...(entry === undefined ? {} : { "cairn-corpus": entry }) } }));
}

/** The agent CLIs' `mcp remove`, in memory; a test must never run the machine's own claude or codex. */
function fakeAgentCli(fixture: Fixture, effect: "removes" | "keeps" = "removes") {
  const calls: string[] = [];
  const agentMcp = async (cli: AgentCli, args: readonly string[]) => {
    calls.push(`${cli === "gemini" ? "agy" : cli} ${args.join(" ")}`);
    if (effect === "removes") await { claude: registerClaude, codex: registerCodex, gemini: registerGemini }[cli](fixture, undefined);
    return 0;
  };
  return { calls, agentMcp };
}

async function plantMcpState(fixture: Fixture): Promise<string[]> {
  const files = [join(fixture.paths.cairnState, "mcp-registration.json"), join(fixture.paths.home, ".cm", "0a1b2c3d", "scratch")];
  for (const path of files) await put(path, "planted\n");
  return files;
}

void test("CAI-3188: a cairn-corpus server setup did not register is named with its removal command and never removed", async () => sandbox(async (fixture) => {
  await registerClaude(fixture, { type: "stdio", command: join(fixture.root, "elsewhere", "corpus-server"), args: [], env: {} });
  const cli = fakeAgentCli(fixture);
  assert.equal(await uninstall(fixture, { agentMcp: cli.agentMcp }), 0, fixture.output.join("\n"));
  assert.deepEqual(cli.calls, []);
  assert.deepEqual(mcpLines(fixture), [`Left the cairn-corpus MCP server in claude: it is not the one setup registers. Remove it with: ${MCP_REMOVE.claude}`]);
  assert.match(await readFile(claudeFile(fixture), "utf8"), /cairn-corpus/u);
}));

void test("CAI-3188: a removal the read-back does not confirm keeps the registration record and namespace, and the summary is incomplete", async () => sandbox(async (fixture) => {
  await registerClaude(fixture, muxEntry(fixture));
  const kept = await plantMcpState(fixture);
  const cli = fakeAgentCli(fixture, "keeps");
  assert.equal(await uninstall(fixture, { agentMcp: cli.agentMcp }), 1, fixture.output.join("\n"));
  assert.deepEqual(cli.calls, [MCP_REMOVE.claude]);
  assert.ok(fixture.output.includes(`Could not remove the cairn-corpus MCP server from claude. Remove it with: ${MCP_REMOVE.claude}`), fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Cairn uninstall incomplete: the cairn-corpus MCP server is unconfirmed in claude."));
  for (const path of kept) assert.equal(await readFile(path, "utf8"), "planted\n", path);
  await assert.rejects(lstat(fixture.paths.configPath), { code: "ENOENT" });
}));

void test("CAI-3188: the macOS Claude mux entry is removed with its registration record and namespace", async () => sandbox(async (fixture) => {
  await registerClaude(fixture, muxEntry(fixture));
  await plantMcpState(fixture);
  const cli = fakeAgentCli(fixture);
  assert.equal(await uninstall(fixture, { agentMcp: cli.agentMcp }), 0, fixture.output.join("\n"));
  assert.deepEqual(cli.calls, [MCP_REMOVE.claude]);
  assert.deepEqual(mcpLines(fixture), ["Removed the cairn-corpus MCP server from claude."]);
  for (const gone of [join(fixture.paths.cairnState, "mcp-registration.json"), join(fixture.paths.home, ".cm")]) await assert.rejects(lstat(gone), { code: "ENOENT" }, gone);
  assert.equal((JSON.parse(await readFile(claudeFile(fixture), "utf8")) as { numStartups: number }).numStartups, 3);
}));

for (const [name, entry, exit, calls, line] of [
  ["setup's own", (fixture: Fixture) => ({ ...directEntry(fixture), disabled: false }), 0, [MCP_REMOVE.gemini], "Removed the cairn-corpus MCP server from gemini."],
  ["another one", () => ({ command: "/elsewhere/server", args: [], disabled: false }), 0, [], `Left the cairn-corpus MCP server in gemini: it is not the one setup registers. Remove it with: ${MCP_REMOVE.gemini}`],
  ["none", () => undefined, 0, [], undefined],
  ["an unreadable file", undefined, 1, [], "Could not check gemini for the cairn-corpus MCP server: <file> could not be read."],
] as const) void test(`uninstall takes only setup's own entry out of Gemini's file: ${name}`, async () => sandbox(async (fixture) => {
  if (entry === undefined) await put(geminiFile(fixture), '{ "mcpServers": { "other": "made-up-value');
  else await registerGemini(fixture, entry(fixture));
  const before = await readFile(geminiFile(fixture), "utf8"), cli = fakeAgentCli(fixture);
  assert.equal(await uninstall(fixture, { agentMcp: cli.agentMcp }), exit, fixture.output.join("\n"));
  assert.deepEqual(cli.calls, calls);
  const said = fixture.output.filter((text) => /gemini/u.test(text) && !text.startsWith("Cairn uninstall incomplete"));
  assert.deepEqual(said, line === undefined ? [] : [line.replace("<file>", geminiFile(fixture))]);
  assert.doesNotMatch(fixture.output.join("\n"), /made-up-value/u);
  const after = await readFile(geminiFile(fixture), "utf8");
  if (calls.length === 0) assert.equal(after, before);
  else assert.deepEqual(JSON.parse(after), { mcpServers: { other: OTHER_SERVER } });
}));

void test("CAI-3188: a rerun after config and the install record are gone still finds and removes the server", async () => sandbox(async (fixture) => {
  await registerCodex(fixture, directEntry(fixture));
  const cli = fakeAgentCli(fixture);
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), agentMcp: cli.agentMcp }), 1, fixture.output.join("\n"));
  assert.deepEqual(mcpLines(fixture), ["Would remove the cairn-corpus MCP server from codex."]);
  assert.deepEqual(cli.calls, []);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture), 0, fixture.output.join("\n"));
  assert.deepEqual(mcpLines(fixture), [`Kept the cairn-corpus MCP server in codex. Remove it with: ${MCP_REMOVE.codex}`]);
  await assert.rejects(lstat(fixture.paths.configPath), { code: "ENOENT" });
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { agentMcp: cli.agentMcp }), 0, fixture.output.join("\n"));
  assert.deepEqual(cli.calls, [MCP_REMOVE.codex]);
  assert.deepEqual(mcpLines(fixture), ["Removed the cairn-corpus MCP server from codex."]);
  assert.equal(fixture.output.includes("Nothing to remove."), false);
}));

for (const volume of ["gone", "there"] as const) void test(`an unconfirmed uninstall with codex-lb's volume ${volume} accounts for its saved logins once`, async () => sandbox(async (fixture) => {
  await registerClaude(fixture, muxEntry(fixture));
  const { saved } = codexLoginPaths(fixture.paths.cairnState), cli = fakeAgentCli(fixture, "keeps");
  await put(saved, "synthetic saved logins\n");
  // The plan still sees the volume; "gone" removes it while the run is under way.
  const volumes = new Set(["codex-lb-data"]);
  const agentMcp: typeof cli.agentMcp = (...call) => { if (volume === "gone") volumes.clear(); return cli.agentMcp(...call); };
  assert.equal(await uninstall(fixture, { agentMcp, docker: fakeDocker(new Map(), volumes, new Set()) }), 1, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Cairn uninstall incomplete: the cairn-corpus MCP server is unconfirmed in claude."), fixture.output.join("\n"));
  assert.deepEqual(fixture.output.filter((line) => line.includes(saved)), [volume === "gone" ? `Removed ${saved}.` : `Kept ${saved}: it holds the password for Docker volume codex-lb-data.`]);
}));

void test("CAI-3188 win32: a server setup registered is named with its removal command and the CLI is never run", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  await registerCodex(fixture, directEntry(fixture, win32));
  const cli = fakeAgentCli(fixture);
  const context: UninstallContext = { ...windows.context, environment: { ...fixture.context.environment, LOCALAPPDATA: join(fixture.root, "local") }, agentMcp: cli.agentMcp };
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  assert.deepEqual(cli.calls, []);
  assert.deepEqual(mcpLines(fixture), [`Kept the cairn-corpus MCP server in codex. Remove it with: ${MCP_REMOVE.codex}`]);
}));

void test("CAI-3724 win32: a cache file a running MCP server holds open stops the uninstall before anything is removed", async () => sandbox(async (fixture) => {
  const windows = await windowsServices(fixture);
  const database = join(fixture.context.environment.HOME!, ".cache", "cairn", "aidb-vec.db");
  await put(database, "vectors\n");
  const herdrConfig = join(fixture.paths.herdr, "config.toml");
  assert.match(await readFile(herdrConfig, "utf8"), /resume_agents_on_restore = false/u);
  const cloudflare = `Delete this yourself: Cloudflare DNS record browser.${domain}, in the zone's DNS > Records.`;
  const beforeStop: number[] = [];
  const manager = { ...windows.context.manager, stop: (...args: Parameters<typeof windows.context.manager.stop>) => {
    beforeStop.push(fixture.output.filter(line => line === cloudflare).length);
    return windows.context.manager.stop(...args);
  } };
  let held = true;
  const context: UninstallContext = { ...windows.context, environment: { ...fixture.context.environment, LOCALAPPDATA: join(fixture.root, "local") },
    manager, heldOpen: (path) => { assert.equal(windows.running.size, 0, "Cairn's reader must exit before checking held files"); return Promise.resolve(held && path === database); } };
  assert.equal(await runUninstallCommand(["--yes"], context), 1, fixture.output.join("\n"));
  assert.deepEqual(beforeStop, [1, 1, 1], fixture.output.join("\n"));
  assert.equal(fixture.output.filter(line => line === cloudflare).length, 1);
  assert.deepEqual(fixture.output.filter(line => !line.startsWith("Command log: ")).slice(-3), [`In use by another program: ${database}`, "Cairn was not removed. Close Claude, Codex, Gemini and the ChatGPT app, then rerun.", "Cairn is stopped."]);
  for (const path of [database, fixture.paths.configPath, fixture.paths.recordPath]) assert.ok(await lstat(path), path);
  assert.equal(windows.tasks.size, 3);
  await assert.rejects(readFile(herdrConfig), { code: "ENOENT" });
  held = false;
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  assert.equal(windows.tasks.size, 0);
}));

void test("uninstall runs the Codex shim with the login shell PATH", { skip: process.platform === "win32" }, async context => {
  const home = await mkdtemp(join(tmpdir(), "uninstall-agent-cli-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const { environment } = await loginShellAgent(home, "codex",
    'if (process.argv.slice(2).join(" ") !== "mcp remove cairn-corpus") process.exit(3);');
  const result = await withUninstallCommandContext({ platform: "darwin", environment }, () => runAgentMcp("codex", ["mcp", "remove", "cairn-corpus"]));
  assert.equal(result, 0);
});

void test("uninstall owns a direct MCP entry whether it spells the default XDG_CONFIG_HOME or omits it, and not one for another config scope", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-mcp-scope-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const platform = process.platform === "win32" ? "win32" : "linux";
  const [defaultHome, custom] = [join(home, ".config"), join(home, "elsewhere")];
  const ownState = join(home, "own-state");
  for (const [configured, entryEnv, state, stateHome] of [
    [defaultHome, {}, "owned"], [undefined, { XDG_CONFIG_HOME: defaultHome }, "owned"], [defaultHome, { XDG_CONFIG_HOME: defaultHome }, "owned"],
    [custom, {}, "foreign"], [defaultHome, { XDG_CONFIG_HOME: custom }, "foreign"], [defaultHome, { AIDB_ROOT: "other" }, "foreign"],
    [defaultHome, { XDG_STATE_HOME: ownState }, "owned", ownState], [defaultHome, {}, "owned", ownState], [defaultHome, { XDG_STATE_HOME: custom }, "foreign", ownState],
  ] as const) {
    const lines = ["[mcp_servers.cairn-corpus]", `command = ${JSON.stringify(join(home, "tools", "node"))}`,
      `args = [${JSON.stringify(join(home, "old-release", "packages", "mcp", "dist", "server.mjs"))}]`, "[mcp_servers.cairn-corpus.env]",
      ...Object.entries(entryEnv).map(([name, value]) => `${name} = ${JSON.stringify(value)}`)];
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), `${lines.join("\n")}\n`);
    const environment = { ...(configured === undefined ? {} : { XDG_CONFIG_HOME: configured }), ...(stateHome === undefined ? {} : { XDG_STATE_HOME: stateHome }) };
    const plan = await readMcp(environment, platform, home, undefined);
    assert.equal(plan.readings.find((reading) => reading.cli === "codex")?.state, state, JSON.stringify({ configured, entryEnv, stateHome }));
  }
});

await finishTests();
