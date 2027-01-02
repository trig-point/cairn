import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildAgentTestEnvironment, prepareAgentTestDirs } from "../src/agent-test/env.ts";
import { ONLY_TOOL_ARG, readRealCorpusMcpEntry, restrictCorpusMcpEntry } from "../src/agent-test/mcp-entry.ts";

const FIXTURE_HOME = "/fixture/home";
const WIN_FIXTURE_HOME = "D:\\fixture\\home";
const POSIX_TOOLS = {
  agentExecutable: `${FIXTURE_HOME}/.local/bin/claude`,
  nodeExecutable: `${FIXTURE_HOME}/.local/share/cairn/tools/node-v22/bin/node`,
};
const WIN_TOOLS = {
  agentExecutable: `${WIN_FIXTURE_HOME}\\AppData\\Roaming\\npm\\claude.cmd`,
  nodeExecutable: `${WIN_FIXTURE_HOME}\\.local\\node\\node.exe`,
};
const DIRECT_ENTRY = {
  command: "/opt/node/bin/node",
  args: ["/opt/cairn/packages/mcp/dist/server.mjs"],
  env: { CAIRN_DISABLE_DENSE: "1" },
};
const MUX_ENTRY = {
  command: "/usr/bin/env",
  args: [
    "-i", `HOME=${FIXTURE_HOME}`, `XDG_CONFIG_HOME=${FIXTURE_HOME}/.config`,
    `${FIXTURE_HOME}/.local/share/cairn/tools/mcp-mux/0.1.0/darwin-arm64/mcp-mux`,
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
  const muxLocked = restrictCorpusMcpEntry(muxRead.entry, { HOME: FIXTURE_HOME });
  assert.equal(muxLocked.args.at(-1), ONLY_TOOL_ARG);
  assert.deepEqual(muxLocked.env, {});

  const museFile = join(home, ".config", "muse", "settings.json");
  await mkdir(join(home, ".config", "muse"), { recursive: true });
  await writeFile(museFile, JSON.stringify({ mcpServers: { "cairn-corpus": DIRECT_ENTRY } }));
  const museRead = await readRealCorpusMcpEntry("muse", {}, home, "darwin");
  assert.equal(museRead.status, "ok");
  assert.equal(museRead.entry.mode, "direct");
  const museLocked = restrictCorpusMcpEntry(museRead.entry, { HOME: FIXTURE_HOME, XDG_CONFIG_HOME: `${FIXTURE_HOME}/.config` });
  assert.deepEqual(museLocked.args, ["/opt/cairn/packages/mcp/dist/server.mjs", ONLY_TOOL_ARG]);
  assert.equal(museLocked.env.HOME, FIXTURE_HOME);
  assert.equal(museLocked.env.XDG_CONFIG_HOME, `${FIXTURE_HOME}/.config`);
});

void test("buildAgentTestEnvironment isolates every home and temp variable inside runDir and passes real home only to MCP", async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "cairn-agent-test-env-"));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const posixRunDir = "/tmp/cairn-run-1";
  const realEnv = {
    PATH: `${FIXTURE_HOME}/.local/bin:/usr/bin:/bin`, SHELL: "/bin/zsh", SSL_CERT_FILE: "/etc/ssl/cert.pem",
    SSL_CERT_DIR: "/etc/ssl/certs", NODE_EXTRA_CA_CERTS: "/etc/ca.pem", HOME: FIXTURE_HOME,
    XDG_CONFIG_HOME: `${FIXTURE_HOME}/.config`, XDG_CACHE_HOME: `${FIXTURE_HOME}/.cache`,
    XDG_DATA_HOME: `${FIXTURE_HOME}/.local/share`, XDG_STATE_HOME: `${FIXTURE_HOME}/.local/state`,
    TMPDIR: "/var/folders/real-tmp", CLAUDE_CONFIG_DIR: `${FIXTURE_HOME}/.claude`,
    CODEX_HOME: `${FIXTURE_HOME}/.codex`, CODEX_SQLITE_HOME: `${FIXTURE_HOME}/.codex-sqlite`,
    MUSE_AUTH_PATH: `${FIXTURE_HOME}/.muse/auth.json`, ANTHROPIC_API_KEY: "secret-key",
  };
  const { dirs, agentEnv, mcpEnv } = buildAgentTestEnvironment({ runDir: posixRunDir, realEnv, platform: "darwin", ...POSIX_TOOLS });
  for (const [key, value] of Object.entries(agentEnv)) {
    assert.ok(value.length > 0, `${key} must be non-empty`);
    assert.equal(value.includes(FIXTURE_HOME), false, `${key} leaked real home`);
    assert.equal(value.includes("real-tmp"), false, `${key} leaked real temp`);
  }
  for (const blocked of ["ANTHROPIC_API_KEY", "SHELL", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"]) {
    assert.equal(agentEnv[blocked], undefined);
  }
  assert.equal(agentEnv.PATH, `${posixRunDir}/bin:/usr/bin:/bin:/usr/sbin:/sbin`);
  assert.equal(agentEnv.HOME, dirs.home);
  assert.equal(agentEnv.CODEX_HOME, dirs.codexHome);
  assert.equal(agentEnv.CLAUDE_CONFIG_DIR, dirs.claudeConfig);
  assert.equal(agentEnv.DISABLE_AUTOUPDATER, "1");
  const expectedMcp = { HOME: FIXTURE_HOME, XDG_CONFIG_HOME: `${FIXTURE_HOME}/.config`, XDG_STATE_HOME: `${FIXTURE_HOME}/.local/state` };
  assert.deepEqual(mcpEnv, expectedMcp);
  assert.deepEqual(buildAgentTestEnvironment({ runDir: posixRunDir, realEnv: { HOME: FIXTURE_HOME }, platform: "darwin", ...POSIX_TOOLS }).mcpEnv, expectedMcp);

  const localBuilt = buildAgentTestEnvironment({
    runDir: join(scratch, "run-1"),
    realEnv: { HOME: process.platform === "win32" ? WIN_FIXTURE_HOME : FIXTURE_HOME },
    platform: process.platform,
    ...(process.platform === "win32" ? WIN_TOOLS : POSIX_TOOLS),
  });
  await prepareAgentTestDirs(localBuilt.dirs, process.platform);
  assert.ok((await stat(join(localBuilt.dirs.work, ".git"))).isDirectory());
  assert.ok((await stat(localBuilt.dirs.codexHome)).isDirectory());
  const shimPath = join(localBuilt.dirs.bin, process.platform === "win32" ? "node.cmd" : "node");
  assert.ok((await readFile(shimPath, "utf8")).includes((process.platform === "win32" ? WIN_TOOLS : POSIX_TOOLS).nodeExecutable));

  const win = buildAgentTestEnvironment({
    runDir: "D:\\cairn\\runs\\run-1",
    realEnv: {
      Path: `${WIN_FIXTURE_HOME}\\bin;C:\\Windows\\System32`, SystemRoot: "C:\\Windows",
      HOME: "D:\\fixture\\home-first", USERPROFILE: WIN_FIXTURE_HOME, APPDATA: `${WIN_FIXTURE_HOME}\\AppData\\Roaming`,
    },
    platform: "win32", ...WIN_TOOLS,
  });
  assert.equal(win.agentEnv.USERPROFILE, "D:\\cairn\\runs\\run-1\\home");
  assert.equal(win.agentEnv.HOMEDRIVE, "D:");
  assert.equal(win.agentEnv.HOMEPATH, "\\cairn\\runs\\run-1\\home");
  assert.equal(win.agentEnv.PATH, "D:\\cairn\\runs\\run-1\\bin;C:\\Windows\\System32;C:\\Windows");
  assert.equal(win.agentEnv.PATH.includes(WIN_FIXTURE_HOME), false);
  assert.deepEqual(win.mcpEnv, {
    HOME: "D:\\fixture\\home-first", USERPROFILE: "D:\\fixture\\home-first",
    XDG_CONFIG_HOME: "D:\\fixture\\home-first\\.config", XDG_STATE_HOME: "D:\\fixture\\home-first\\.local\\state",
    APPDATA: `${WIN_FIXTURE_HOME}\\AppData\\Roaming`,
  });
});

void test("buildAgentTestEnvironment refuses empty home, config, runDir and extra values", () => {
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: "" }, platform: "darwin", ...POSIX_TOOLS }), /missing or empty/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "D:\\cairn\\runs\\run-1", realEnv: { USERPROFILE: "" }, platform: "win32", ...WIN_TOOLS }), /missing or empty/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: FIXTURE_HOME, XDG_CONFIG_HOME: "" }, platform: "darwin", ...POSIX_TOOLS }), /Empty environment value/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "", realEnv: { HOME: FIXTURE_HOME }, platform: "darwin", ...POSIX_TOOLS }), /absolute path/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: FIXTURE_HOME }, platform: "darwin", ...POSIX_TOOLS, extra: { HOME: "" } }), /Empty environment value|Cannot override/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: FIXTURE_HOME }, platform: "darwin", ...POSIX_TOOLS, extra: { CODEX_HOME: `${FIXTURE_HOME}/.codex` } }), /Cannot override/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: FIXTURE_HOME }, platform: "darwin", agentExecutable: "", nodeExecutable: POSIX_TOOLS.nodeExecutable }), /Empty environment value/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: FIXTURE_HOME }, platform: "darwin", agentExecutable: undefined as unknown as string, nodeExecutable: POSIX_TOOLS.nodeExecutable }), /Empty environment value/u);
  assert.throws(() => buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: FIXTURE_HOME }, platform: "darwin", agentExecutable: POSIX_TOOLS.agentExecutable, nodeExecutable: undefined as unknown as string }), /Empty environment value/u);
  const { agentEnv } = buildAgentTestEnvironment({ runDir: "/tmp/run-1", realEnv: { HOME: FIXTURE_HOME, LANG: "" }, platform: "darwin", ...POSIX_TOOLS });
  assert.equal(agentEnv.LANG, undefined);
});
