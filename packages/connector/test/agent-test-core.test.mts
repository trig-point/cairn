import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildAgentTestEnvironment, prepareAgentTestDirs } from "../src/agent-test/env.ts";
import { ONLY_TOOL_ARG, readRealCorpusMcpEntry, restrictCorpusMcpEntry } from "../src/agent-test/mcp-entry.ts";

const DIRECT_ENTRY = {
  command: "/opt/node/bin/node",
  args: ["/opt/cairn/packages/mcp/dist/server.mjs"],
  env: { CAIRN_DISABLE_DENSE: "1" },
};
const MUX_ENTRY = {
  command: "/usr/bin/env",
  args: [
    "-i", "HOME=/Users/alice", "XDG_CONFIG_HOME=/Users/alice/.config",
    "/Users/alice/.local/share/cairn/tools/mcp-mux/0.1.0/darwin-arm64/mcp-mux",
    "--isolated", "/opt/node/bin/node", "/opt/cairn/packages/mcp/dist/server.mjs",
  ],
  env: {},
};

void test("readRealCorpusMcpEntry separates missing, disabled, foreign and valid Cairn entries without writing", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-agent-test-mcp-"));
  context.after(() => rm(home, { recursive: true, force: true }));

  assert.equal((await readRealCorpusMcpEntry("claude", {}, home, "darwin")).status, "missing");

  const geminiFile = join(home, ".gemini", "config", "mcp_config.json");
  await mkdir(join(home, ".gemini", "config"), { recursive: true });
  const disabledJson = JSON.stringify({ mcpServers: { "cairn-corpus": { ...DIRECT_ENTRY, disabled: true } } });
  await writeFile(geminiFile, disabledJson);
  assert.equal((await readRealCorpusMcpEntry("gemini", {}, home, "darwin")).status, "disabled");
  assert.equal(await readFile(geminiFile, "utf8"), disabledJson);

  const claudeFile = join(home, ".claude.json");
  for (const foreign of [
    { command: "/bin/sh", args: ["-c", "id"] },
    { command: "/opt/node/bin/node", args: ["/opt/cairn/packages/mcp/dist/server.mjs", "--extra"] },
    { command: "/usr/bin/env", args: ["-i", "/bin/evil", "--isolated", "/opt/node/bin/node", "/opt/cairn/packages/mcp/dist/server.mjs"], env: {} },
    { ...DIRECT_ENTRY, type: "http" },
  ]) {
    const raw = JSON.stringify({ mcpServers: { "cairn-corpus": foreign } });
    await writeFile(claudeFile, raw);
    assert.equal((await readRealCorpusMcpEntry("claude", {}, home, "darwin")).status, "foreign");
    assert.equal(await readFile(claudeFile, "utf8"), raw);
  }

  await writeFile(claudeFile, JSON.stringify({ mcpServers: { "cairn-corpus": MUX_ENTRY } }));
  const muxRead = await readRealCorpusMcpEntry("claude", {}, home, "darwin");
  assert.equal(muxRead.status, "ok");
  assert.equal(muxRead.entry.mode, "mux");
  const muxLocked = restrictCorpusMcpEntry(muxRead.entry, { HOME: "/Users/alice" });
  assert.equal(muxLocked.args.at(-1), ONLY_TOOL_ARG);
  assert.deepEqual(muxLocked.env, {});

  const museFile = join(home, ".config", "muse", "settings.json");
  await mkdir(join(home, ".config", "muse"), { recursive: true });
  await writeFile(museFile, JSON.stringify({ mcpServers: { "cairn-corpus": DIRECT_ENTRY } }));
  const museRead = await readRealCorpusMcpEntry("muse", {}, home, "darwin");
  assert.equal(museRead.status, "ok");
  assert.equal(museRead.entry.mode, "direct");
  const museLocked = restrictCorpusMcpEntry(museRead.entry, { HOME: "/Users/alice", XDG_CONFIG_HOME: "/Users/alice/.config" });
  assert.deepEqual(museLocked.args, ["/opt/cairn/packages/mcp/dist/server.mjs", ONLY_TOOL_ARG]);
  assert.equal(museLocked.env.HOME, "/Users/alice");
  assert.equal(museLocked.env.XDG_CONFIG_HOME, "/Users/alice/.config");
});

void test("buildAgentTestEnvironment isolates every home and temp variable inside runDir and passes real home only to MCP", async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "cairn-agent-test-env-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const runDir = join(scratch, "run-1");
  const realEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/alice",
    XDG_CONFIG_HOME: "/Users/alice/.config",
    XDG_CACHE_HOME: "/Users/alice/.cache",
    XDG_DATA_HOME: "/Users/alice/.local/share",
    XDG_STATE_HOME: "/Users/alice/.local/state",
    TMPDIR: "/var/folders/real-tmp",
    CLAUDE_CONFIG_DIR: "/Users/alice/.claude",
    CODEX_HOME: "/Users/alice/.codex",
    CODEX_SQLITE_HOME: "/Users/alice/.codex-sqlite",
    MUSE_AUTH_PATH: "/Users/alice/.muse/auth.json",
    ANTHROPIC_API_KEY: "secret-key",
  };
  const { dirs, agentEnv, mcpEnv } = buildAgentTestEnvironment({ runDir, realEnv, platform: "darwin" });
  for (const [key, value] of Object.entries(agentEnv)) {
    assert.ok(value.length > 0, `${key} must be non-empty`);
    assert.equal(value.includes("/Users/alice"), false, `${key} leaked real home`);
    assert.equal(value.includes("real-tmp"), false, `${key} leaked real temp`);
  }
  assert.equal(agentEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(agentEnv.PATH, "/usr/bin:/bin");
  assert.equal(agentEnv.HOME, dirs.home);
  assert.equal(agentEnv.CODEX_HOME, dirs.codexHome);
  assert.equal(agentEnv.CLAUDE_CONFIG_DIR, dirs.claudeConfig);
  assert.equal(agentEnv.DISABLE_AUTOUPDATER, "1");
  assert.deepEqual(mcpEnv, { HOME: "/Users/alice", XDG_CONFIG_HOME: "/Users/alice/.config", XDG_STATE_HOME: "/Users/alice/.local/state" });

  await prepareAgentTestDirs(dirs, process.platform);
  assert.ok((await stat(join(dirs.work, ".git"))).isDirectory());
  assert.ok((await stat(dirs.codexHome)).isDirectory());

  const win = buildAgentTestEnvironment({
    runDir: "C:\\cairn\\runs\\run-1",
    realEnv: { Path: "C:\\Windows\\System32", USERPROFILE: "C:\\Users\\alice", APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
    platform: "win32",
  });
  assert.equal(win.agentEnv.USERPROFILE, "C:\\cairn\\runs\\run-1\\home");
  assert.equal(win.agentEnv.HOMEDRIVE, "C:");
  assert.equal(win.agentEnv.HOMEPATH, "\\cairn\\runs\\run-1\\home");
  assert.equal(win.mcpEnv.USERPROFILE, "C:\\Users\\alice");
  assert.equal(win.mcpEnv.APPDATA, "C:\\Users\\alice\\AppData\\Roaming");
});

void test("buildAgentTestEnvironment refuses empty home, config, runDir and extra values", () => {
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: "" }, platform: "darwin" }), /missing or empty/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { USERPROFILE: "" }, platform: "win32" }), /missing or empty/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: "/Users/alice", XDG_CONFIG_HOME: "" }, platform: "darwin" }), /Empty environment value/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "", realEnv: { HOME: "/Users/alice" }, platform: "darwin" }), /absolute path/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: "/Users/alice" }, platform: "darwin", extra: { HOME: "" } }), /Empty environment value|Cannot override/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: "/Users/alice" }, platform: "darwin", extra: { CODEX_HOME: "/Users/alice/.codex" } }), /Cannot override/u);
  const { agentEnv } = buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: "/Users/alice", PATH: "" }, platform: "darwin" });
  assert.equal(agentEnv.PATH, undefined);
});
