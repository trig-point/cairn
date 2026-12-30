import assert from "node:assert/strict";
import filesystem, { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { discoverSlashCommands, SlashCommandReader } from "../src/slash-commands.ts";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";

void test("discovery reads Claude commands and scoped plugins and lists Codex skills as slash commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "slash-commands-"));
  const claudeHome = join(root, "claude");
  const codexHome = join(root, "codex");
  const cwd = join(root, "project");
  const plugin = join(root, "plugin");
  const write = async (path: string, contents: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  };
  try {
    await write(join(claudeHome, "commands", "ship.md"), "---\ndescription: Ship the change\n---\nprivate body");
    await write(join(claudeHome, "commands", "db", "migrate.md"), "Run it");
    await write(join(claudeHome, "skills", "watch", "SKILL.md"), "---\nname: watch\ndescription: >-\n  Watch the\n  lane\n---\nsecret");
    await write(join(claudeHome, "skills", "hidden", "SKILL.md"), "---\nname: hidden\nuser-invocable: false\n---\nsecret");
    await write(join(claudeHome, "commands", "broken.md"), "---\ndescription: [unterminated\n---");
    await write(join(codexHome, "prompts", "draft.md"), "---\ndescription: Draft a PR\n---\nsecret");
    await write(join(codexHome, "skills", "watch", "SKILL.md"), "---\nname: watch\ndescription: Watch the lane\n---");
    await write(join(root, ".agents", "skills", "status", "SKILL.md"), "---\nname: status\ndescription: Status skill\n---");
    await write(join(root, ".agents", "skills", "standup", "SKILL.md"), "---\nname: standup\ndescription: Write the standup\n---");
    await write(join(cwd, ".agents", "skills", "logbook", "SKILL.md"), "---\nname: logbook\ndescription: Write the logbook\n---");
    await write(join(cwd, ".git"), "gitdir: ../unused");
    await mkdir(join(cwd, "nested"));
    await write(join(cwd, ".claude", "commands", "local.md"), "---\ndescription: Project command\n---");
    await write(join(plugin, "commands", "review.md"), "---\ndescription: Review changes\n---");
    await write(join(claudeHome, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {
      "example@market": [{ scope: "user", installPath: plugin }],
    } }));
    const diagnostics: string[] = [];
    const options = { homeDirectory: root, claudeHome, codexHome, onDiagnostic: (message: string) => diagnostics.push(message) };
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), [
      { name: "/db:migrate", description: "" },
      { name: "/example:review", description: "Review changes" },
      { name: "/ship", description: "Ship the change" },
      { name: "/watch", description: "Watch the lane" },
    ]);
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd, projectOnly: true }), [
      { name: "/local", description: "Project command" },
    ]);
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "codex" }), [
      { name: "/standup", description: "Write the standup" }, { name: "/watch", description: "Watch the lane" },
    ]);
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "codex", cwd, projectOnly: true }), [{ name: "/logbook", description: "Write the logbook" }]);
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "codex", cwd: join(cwd, "nested"), projectOnly: true }), [{ name: "/logbook", description: "Write the logbook" }]);
    assert.ok(diagnostics.some((message) => message.includes("broken.md")));
    assert.equal(JSON.stringify(await discoverSlashCommands({ ...options, agentKind: "claude" })).includes("secret"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("refresh changes the machine hash only with metadata and replaces project commands after reset", async () => {
  const { SlashCommandReader } = await import("../src/slash-commands.ts");
  const root = await mkdtemp(join(tmpdir(), "slash-refresh-"));
  const cwd = join(root, "project");
  try {
    const commandsPath = join(root, "commands");
    await mkdir(commandsPath, { recursive: true });
    const userCommand = join(commandsPath, "watch.md");
    await writeFile(userCommand, "---\ndescription: Watch\n---\nBody");
    const projectPath = join(cwd, ".claude", "commands");
    await mkdir(projectPath, { recursive: true });
    await writeFile(join(projectPath, "deploy.md"), "---\ndescription: Deploy\n---");
    const reader = new SlashCommandReader({ homeDirectory: root, claudeHome: root, codexHome: join(root, "codex"), onDiagnostic: () => undefined });
    await reader.refresh();
    const initialRevision = reader.current()!.revision;
    await writeFile(userCommand, "---\ndescription: Watch\n---\nDifferent body");
    await reader.refresh();
    assert.equal(reader.current()!.revision, initialRevision);
    await writeFile(userCommand, "---\ndescription: Observe\n---");
    await reader.refresh();
    assert.notEqual(reader.current()!.revision, initialRevision);
    const listing = { event: "agent.list" as const, agents: [{ terminal_id: "terminal", agent_status: "working" as const, pane_id: "pane", workspace_id: "workspace", agent: "claude", cwd }] };
    reader.apply(listing);
    await reader.refresh();
    const populated = reader.apply(listing);
    assert.ok(populated.event === "agent.list");
    assert.deepEqual(populated.agents[0]?.slash_commands, [{ name: "/deploy", description: "Deploy" }]);
    await rm(projectPath, { recursive: true });
    await reader.refresh();
    assert.deepEqual(reader.apply(listing), listing);
    reader.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("gemini discovery reads user and project skills and publishes them separately from claude", async () => {
  const { SlashCommandReader } = await import("../src/slash-commands.ts");
  const root = await mkdtemp(join(tmpdir(), "slash-gemini-"));
  const cwd = join(root, "project");
  const write = async (path: string, contents: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  };
  try {
    await write(join(root, ".agents", "skills", "ship", "SKILL.md"), "---\nname: ship\ndescription: Ship the change\n---\nsecret");
    await write(join(root, ".agents", "skills", "hidden", "SKILL.md"), "---\nname: hidden\nuser-invocable: false\n---\nsecret");
    await write(join(root, ".gemini", "config", "skills", "ship", "SKILL.md"), "---\nname: ship\ndescription: Global override\n---");
    await write(join(root, ".gemini", "config", "skills", "brief", "SKILL.md"), "---\ndescription: Daily brief\n---");
    await write(join(root, ".gemini", "antigravity-cli", "builtin", "skills", "antigravity_guide", "SKILL.md"), "---\nname: antigravity-guide\ndescription: Built-in guide\n---");
    await write(join(cwd, ".agents", "skills", "local-flow", "SKILL.md"), "---\nname: local-flow\ndescription: Workspace flow\n---");
    await write(join(cwd, ".agents", "skills", "second-flow", "SKILL.md"), "---\nname: second-flow\ndescription: Second workspace flow\n---");
    await write(join(cwd, ".claude", "commands", "claude-only.md"), "---\ndescription: Claude only\n---");
    const reader = new SlashCommandReader({
      homeDirectory: root,
      claudeHome: join(root, ".claude"),
      codexHome: join(root, ".codex"),
      onDiagnostic: () => undefined,
    });
    await reader.refresh();
    assert.deepEqual(reader.current()?.gemini, [
      { name: "/antigravity-guide", description: "Built-in guide" },
      { name: "/brief", description: "Daily brief" },
      { name: "/ship", description: "Global override" },
    ]);
    const initialRevision = reader.current()!.revision;
    await write(join(root, ".agents", "skills", "standup", "SKILL.md"), "---\nname: standup\ndescription: Daily standup\n---");
    await reader.refresh();
    assert.notEqual(reader.current()!.revision, initialRevision);
    assert.equal(reader.current()?.gemini?.some((entry) => entry.name === "/standup"), true);
    const listing = {
      event: "agent.list" as const,
      agents: [
        { terminal_id: "term-g", agent_status: "working" as const, pane_id: "pane-g", workspace_id: "w1", agent: "agy", cwd },
        { terminal_id: "term-c", agent_status: "working" as const, pane_id: "pane-c", workspace_id: "w1", agent: "claude", cwd },
      ],
    };
    reader.apply(listing);
    await reader.refresh();
    const populated = reader.apply(listing);
    assert.ok(populated.event === "agent.list");
    assert.deepEqual(populated.agents[0]?.slash_commands, [
      { name: "/local-flow", description: "Workspace flow" },
      { name: "/second-flow", description: "Second workspace flow" },
    ]);
    assert.deepEqual(populated.agents[1]?.slash_commands, [{ name: "/claude-only", description: "Claude only" }]);
    reader.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function linkedFixture(parent = tmpdir()) {
  const root = await realpath(await mkdtemp(join(parent, "slash-scope-")));
  const homeDirectory = join(root, "home");
  const claudeHome = join(homeDirectory, ".claude");
  const outside = join(root, "agent-config");
  const write = async (path: string, contents: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  };
  await mkdir(join(claudeHome, "commands"), { recursive: true });
  await mkdir(join(claudeHome, "skills"), { recursive: true });
  const diagnostics: string[] = [];
  const options = { homeDirectory, claudeHome, codexHome: join(homeDirectory, ".codex"), onDiagnostic: (message: string) => { diagnostics.push(message); } };
  return { root, homeDirectory, claudeHome, outside, write, diagnostics, options };
}

void test("user scope lists file and directory links that resolve outside home, frontmatter only, under every user root", { skip: fileSymlinkSkip }, async () => {
  const { root, homeDirectory, claudeHome, outside, write, diagnostics, options } = await linkedFixture();
  try {
    await write(join(outside, "commands", "ship.md"), "---\ndescription: Ship it\n---\nsecret body");
    await write(join(outside, "skills", "watch", "SKILL.md"), "---\nname: watch\ndescription: Watch lanes\n---\nsecret body");
    await write(join(outside, "skills", "brief", "SKILL.md"), "---\ndescription: Daily brief\n---\nsecret body");
    await symlink(join(outside, "commands", "ship.md"), join(claudeHome, "commands", "ship.md"), "file");
    await linkDirectory(join(outside, "skills", "watch"), join(claudeHome, "skills", "watch"));
    await mkdir(join(homeDirectory, ".agents", "skills"), { recursive: true });
    await linkDirectory(join(outside, "skills", "brief"), join(homeDirectory, ".agents", "skills", "brief"));
    const claude = await discoverSlashCommands({ ...options, agentKind: "claude" });
    assert.deepEqual(claude, [{ name: "/ship", description: "Ship it" }, { name: "/watch", description: "Watch lanes" }]);
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "gemini" }), [{ name: "/brief", description: "Daily brief" }]);
    assert.equal(JSON.stringify(claude).includes("secret"), false);
    assert.deepEqual(diagnostics, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a linked skills root, a leaf file link inside a linked directory and two names for one directory all list", { skip: fileSymlinkSkip }, async () => {
  const { root, claudeHome, outside, write, diagnostics, options } = await linkedFixture();
  try {
    await write(join(outside, "real-skills", "plan", "SKILL.md"), "---\ndescription: Plan\n---");
    await mkdir(join(outside, "skills"), { recursive: true });
    await linkDirectory(join(outside, "real-skills", "plan"), join(outside, "skills", "plan"));
    await rm(join(claudeHome, "skills"), { recursive: true });
    await linkDirectory(join(outside, "skills"), join(claudeHome, "skills"));
    await write(join(outside, "team", "sources", "review.md"), "---\ndescription: Review\n---");
    await symlink(join(outside, "team", "sources", "review.md"), join(outside, "team", "review.md"), "file");
    await linkDirectory(join(outside, "team"), join(claudeHome, "commands", "team"));
    await linkDirectory(join(outside, "team"), join(claudeHome, "commands", "crew"));
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), [
      { name: "/crew:review", description: "Review" },
      { name: "/crew:sources:review", description: "Review" },
      { name: "/plan", description: "Plan" },
      { name: "/team:review", description: "Review" },
      { name: "/team:sources:review", description: "Review" },
    ]);
    assert.deepEqual(diagnostics, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("user-scope refusals give one diagnostic each, without the target, while siblings still list", { skip: fileSymlinkSkip }, async (context) => {
  // macOS caps a socket path at 103 bytes and its default tmpdir is long, so the socket fixture lives under /tmp there.
  const { root, homeDirectory, claudeHome, outside, write, diagnostics, options } = await linkedFixture(process.platform === "darwin" ? "/tmp" : tmpdir());
  const commands = join(claudeHome, "commands");
  const server = createServer();
  try {
    await write(join(commands, "ok.md"), "---\ndescription: Fine\n---");
    await symlink(join(commands, "loop-b.md"), join(commands, "loop-a.md"), "file");
    await symlink(join(commands, "loop-a.md"), join(commands, "loop-b.md"), "file");
    await linkDirectory(commands, join(commands, "cycle"));
    await mkdir(join(root, "gone"));
    await linkDirectory(join(root, "gone"), join(commands, "broken"));
    await rm(join(root, "gone"), { recursive: true });
    await write(join(commands, "locked.md"), "---\ndescription: Locked\n---");
    await write(join(commands, "huge.md"), `---\ndescription: ${"x".repeat(20_000)}\n---`);
    await write(join(root, "elsewhere", "leak.md"), "---\ndescription: Leak\n---");
    await mkdir(join(outside, "team"), { recursive: true });
    await linkDirectory(join(root, "elsewhere"), join(outside, "team", "nested"));
    await linkDirectory(join(outside, "team"), join(commands, "team"));
    if (process.platform !== "win32") {
      await new Promise<void>((resolve) => { server.listen(join(commands, "socket.md"), resolve); });
      assert.ok((await lstat(join(commands, "socket.md"))).isSocket());
    }
    const locked = join(commands, "locked.md");
    const open = filesystem.open;
    context.mock.method(filesystem, "open", (...arguments_: Parameters<typeof open>) => {
      if (arguments_[0] === locked) return Promise.reject(Object.assign(new Error("fixture access denied"), { code: "EACCES" }));
      return open(...arguments_);
    });
    syncBuiltinESMExports();
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), [{ name: "/ok", description: "Fine" }]);
    const expected = ["loop-a.md", "loop-b.md", "cycle", "broken", "locked.md", "huge.md", "team/nested", ...process.platform === "win32" ? [] : ["socket.md"]];
    for (const name of expected) assert.equal(diagnostics.filter((message) => message.endsWith(` commands/${name}`)).length, 1, `${name}: ${diagnostics.join(" | ")}`);
    assert.equal(diagnostics.length, expected.length, diagnostics.join(" | "));
    assert.ok(diagnostics.every((message) => !message.includes(root) && !message.includes(homeDirectory)));
  } finally {
    context.mock.restoreAll(); syncBuiltinESMExports();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

void test("project scope outside home lists in-project links and refuses links that escape, including into home and a sibling prefix", async () => {
  const { root, homeDirectory, write, diagnostics, options } = await linkedFixture();
  const cwd = join(root, "repo");
  const commands = join(cwd, ".claude", "commands");
  try {
    await write(join(commands, "local.md"), "---\ndescription: Local\n---");
    await write(join(cwd, "shared", "inner.md"), "---\ndescription: Inner\n---");
    await write(join(homeDirectory, "notes", "private.md"), "---\ndescription: Private\n---");
    await write(join(root, "repo-other", "near.md"), "---\ndescription: Near\n---");
    await linkDirectory(join(cwd, "shared"), join(commands, "shared"));
    await linkDirectory(join(homeDirectory, "notes"), join(commands, "home"));
    await linkDirectory(join(root, "repo-other"), join(commands, "sibling"));
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd, projectOnly: true }), [
      { name: "/local", description: "Local" },
      { name: "/shared:inner", description: "Inner" },
    ]);
    assert.equal(diagnostics.length, 2, diagnostics.join(" | "));
    assert.ok(diagnostics.some((message) => message.includes("commands/home")));
    assert.ok(diagnostics.some((message) => message.includes("commands/sibling")));
    assert.ok(diagnostics.every((message) => !message.includes(root)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a worktree under .claude/worktrees and a subfolder pane read only their own folder", async () => {
  const { root, write, diagnostics, options } = await linkedFixture();
  const repository = join(root, "repo");
  const worktree = join(repository, ".claude", "worktrees", "lane");
  try {
    await write(join(repository, ".claude", "commands", "top.md"), "---\ndescription: Top\n---");
    await write(join(worktree, ".claude", "commands", "lane.md"), "---\ndescription: Lane\n---");
    await linkDirectory(join(repository, ".claude", "commands"), join(worktree, ".claude", "commands", "parent"));
    await mkdir(join(repository, "packages", "web"), { recursive: true });
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd: worktree, projectOnly: true }), [{ name: "/lane", description: "Lane" }]);
    assert.equal(diagnostics.filter((message) => message.includes("commands/parent")).length, 1);
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd: join(repository, "packages", "web"), projectOnly: true }), []);
    assert.equal(diagnostics.length, 1, diagnostics.join(" | "));
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("plugin scope refuses asset links, a linked registry, a linked plugin folder or ancestor, and a registry off home", { skip: fileSymlinkSkip }, async () => {
  const { root, homeDirectory, claudeHome, outside, write, diagnostics, options } = await linkedFixture();
  const registry = join(claudeHome, "plugins", "installed_plugins.json");
  const writeRegistry = (path: string, installPaths: Record<string, string>) => write(path, JSON.stringify({ plugins: Object.fromEntries(Object.entries(installPaths).map(([name, installPath]) => [`${name}@market`, [{ scope: "user", installPath }]])) }));
  try {
    await write(join(homeDirectory, "plugins", "good", "commands", "kept.md"), "---\ndescription: Kept\n---");
    await write(join(homeDirectory, "notes", "asset.md"), "---\ndescription: Asset\n---");
    await symlink(join(homeDirectory, "notes", "asset.md"), join(homeDirectory, "plugins", "good", "commands", "asset.md"), "file");
    await write(join(homeDirectory, "real-plugin", "commands", "folder.md"), "---\ndescription: Folder\n---");
    await linkDirectory(join(homeDirectory, "real-plugin"), join(homeDirectory, "plugins", "linked"));
    await write(join(homeDirectory, "real-cache", "deep", "commands", "ancestor.md"), "---\ndescription: Ancestor\n---");
    await linkDirectory(join(homeDirectory, "real-cache"), join(homeDirectory, "cache"));
    await writeRegistry(registry, { good: join(homeDirectory, "plugins", "good"), linked: join(homeDirectory, "plugins", "linked"), deep: join(homeDirectory, "cache", "deep") });
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), [{ name: "/good:kept", description: "Kept" }]);
    assert.equal(diagnostics.length, 3, diagnostics.join(" | "));
    diagnostics.length = 0;
    await writeRegistry(join(homeDirectory, "real-registry.json"), { good: join(homeDirectory, "plugins", "good") });
    await rm(registry);
    await symlink(join(homeDirectory, "real-registry.json"), registry, "file");
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), []);
    assert.equal(diagnostics.length, 1, diagnostics.join(" | "));
    diagnostics.length = 0;
    const offHome = join(outside, ".claude");
    await writeRegistry(join(offHome, "plugins", "installed_plugins.json"), { good: join(homeDirectory, "plugins", "good") });
    assert.deepEqual(await discoverSlashCommands({ ...options, claudeHome: offHome, agentKind: "claude" }), []);
    assert.equal(diagnostics.length, 1, diagnostics.join(" | "));
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("the reader logs a standing refusal once, names each refused SKILL.md, and forgets a dropped cwd", { skip: fileSymlinkSkip }, async () => {
  const { root, homeDirectory, write, diagnostics, options } = await linkedFixture();
  const cwd = join(root, "repo");
  try {
    await write(join(homeDirectory, "notes", "SKILL.md"), "---\ndescription: Private\n---");
    for (const name of ["alpha", "beta"]) {
      await mkdir(join(cwd, ".claude", "skills", name), { recursive: true });
      await symlink(join(homeDirectory, "notes", "SKILL.md"), join(cwd, ".claude", "skills", name, "SKILL.md"), "file");
    }
    const reader = new SlashCommandReader(options);
    const listing = { event: "agent.list" as const, agents: [{ terminal_id: "terminal", agent_status: "working" as const, pane_id: "pane", workspace_id: "workspace", agent: "claude", cwd }] };
    reader.apply(listing);
    for (let refresh = 0; refresh < 3; refresh += 1) await reader.refresh();
    assert.equal(diagnostics.length, 2, diagnostics.join(" | "));
    assert.ok(diagnostics.some((message) => message.includes("skills/alpha/SKILL.md")));
    assert.ok(diagnostics.some((message) => message.includes("skills/beta/SKILL.md")));
    reader.apply({ event: "agent.list", agents: [] });
    reader.apply(listing);
    await reader.refresh();
    assert.equal(diagnostics.length, 4, diagnostics.join(" | "));
    reader.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a pane whose cwd is home lists user entries once, with no project scan and no refusals", async () => {
  const { root, homeDirectory, claudeHome, write, diagnostics, options } = await linkedFixture();
  try {
    await write(join(claudeHome, "commands", "watch.md"), "---\ndescription: Watch\n---");
    const reader = new SlashCommandReader(options);
    const listing = { event: "agent.list" as const, agents: [{ terminal_id: "terminal", agent_status: "working" as const, pane_id: "pane", workspace_id: "workspace", agent: "claude", cwd: homeDirectory }] };
    reader.apply(listing);
    await reader.refresh();
    assert.deepEqual(reader.current()?.claude, [{ name: "/watch", description: "Watch" }]);
    const published = reader.apply(listing);
    assert.ok(published.event === "agent.list");
    assert.equal(published.agents[0]?.slash_commands, undefined);
    assert.deepEqual(diagnostics, []);
    reader.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("an explicit refusal drops its entry even when a sibling folder read fails in the same root", async (context) => {
  const { root, homeDirectory, write, options } = await linkedFixture();
  const cwd = join(homeDirectory, "repo");
  const commands = join(cwd, ".claude", "commands");
  try {
    await write(join(commands, "kept.md"), "---\ndescription: Kept\n---");
    await write(join(cwd, "shared", "moved.md"), "---\ndescription: Moved\n---");
    await write(join(commands, "sub", "deep.md"), "---\ndescription: Deep\n---");
    await linkDirectory(join(cwd, "shared"), join(commands, "moved"));
    const reader = new SlashCommandReader(options);
    const listing = { event: "agent.list" as const, agents: [{ terminal_id: "terminal", agent_status: "working" as const, pane_id: "pane", workspace_id: "workspace", agent: "claude", cwd }] };
    reader.apply(listing);
    await reader.refresh();
    const first = reader.apply(listing);
    assert.ok(first.event === "agent.list");
    assert.deepEqual(first.agents[0]?.slash_commands?.map((entry) => entry.name), ["/kept", "/moved:moved", "/sub:deep"]);
    await rm(join(commands, "moved"));
    await write(join(root, "elsewhere", "moved.md"), "---\ndescription: Moved\n---");
    await linkDirectory(join(root, "elsewhere"), join(commands, "moved"));
    const readdir = filesystem.readdir;
    context.mock.method(filesystem, "readdir", (...arguments_: Parameters<typeof readdir>) => {
      if (String(arguments_[0]).endsWith(`${sep}sub`)) return Promise.reject(Object.assign(new Error("fixture access denied"), { code: "EACCES" }));
      return readdir(...arguments_);
    });
    syncBuiltinESMExports();
    await reader.refresh();
    const second = reader.apply(listing);
    assert.ok(second.event === "agent.list");
    assert.deepEqual(second.agents[0]?.slash_commands?.map((entry) => entry.name), ["/kept"]);
    reader.stop();
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});

void test("the path classifier refuses UNC and device forms and the containment helper rejects cross-drive and sibling paths", async () => {
  const { classifyPath, containsPath } = await import("../src/slash-command-paths.ts");
  const cases: [string, string][] = [
    ["D:\\profile\\.claude", "local"], ["C:\\work\\agent-config", "local"], ["\\\\?\\C:\\work", "local"], ["\\??\\C:\\work", "local"],
    ["\\\\server\\share\\skill", "network"], ["//server/share/skill", "network"], ["\\\\?\\UNC\\server\\share", "network"], ["\\??\\UNC\\server\\share", "network"],
    ["\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1", "device"], ["\\\\.\\pipe\\cairn", "device"], ["\\??\\pipe\\cairn", "device"], ["\\\\.\\C:\\", "device"], ["\\\\?\\Volume{0}\\", "device"],
  ];
  for (const [path, expected] of cases) assert.equal(classifyPath(path, "win32"), expected, path);
  assert.equal(classifyPath("//server/share", "posix"), "local");
  assert.equal(containsPath("D:\\profile", "C:\\work\\x.md", "win32"), false);
  assert.equal(containsPath("C:\\work\\repo", "C:\\work\\repo-other\\x.md", "win32"), false);
  assert.equal(containsPath("C:\\work\\repo", "c:\\work\\REPO\\..foo.md", "win32"), true);
  assert.equal(containsPath("C:\\work\\repo", "\\\\?\\C:\\work\\repo\\x.md", "win32"), true);
  assert.equal(containsPath("C:\\work\\repo", "C:\\work\\repo", "win32"), true);
  assert.equal(containsPath("C:\\work\\repo", "C:\\work", "win32"), false);
  assert.equal(containsPath("/srv/work/repo", "/srv/work/repo-other/x.md", "posix"), false);
  assert.equal(containsPath("/srv/work/repo", "/srv/work/repo/..foo.md", "posix"), true);
  assert.equal(containsPath("/srv/work/repo", "/srv/work/Repo/x.md", "posix"), false);
});

const paneListing = (cwd: string) => ({ event: "agent.list" as const, agents: [{ terminal_id: "terminal", agent_status: "working" as const, pane_id: "pane", workspace_id: "workspace", agent: "claude", cwd }] });

void test("a project file whose real path differs from its walked path is checked like a link", async (context) => {
  const { root, write, diagnostics, options } = await linkedFixture();
  const cwd = join(root, "repo");
  const walked = join(cwd, ".claude", "commands", "moved.md");
  try {
    await write(walked, "---\ndescription: Moved\n---");
    await write(join(root, "elsewhere", "moved.md"), "---\ndescription: Moved\n---");
    const original = filesystem.realpath;
    context.mock.method(filesystem, "realpath", (...arguments_: Parameters<typeof original>) => arguments_[0] === walked ? Promise.resolve(join(root, "elsewhere", "moved.md")) : original(...arguments_));
    syncBuiltinESMExports();
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd, projectOnly: true }), []);
    assert.equal(diagnostics.filter((message) => message.endsWith(" .claude/commands/moved.md")).length, 1, diagnostics.join(" | "));
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});

void test("a second directory link inside a linked user directory keeps the first link's root", async () => {
  const { root, claudeHome, outside, write, diagnostics, options } = await linkedFixture();
  const team = join(outside, "team");
  try {
    await write(join(team, "shared", "review.md"), "---\ndescription: Review\n---");
    await mkdir(join(team, "deep"), { recursive: true });
    await linkDirectory(join(team, "shared"), join(team, "deep", "back"));
    await linkDirectory(join(team, "deep"), join(team, "nested"));
    await linkDirectory(team, join(claudeHome, "commands", "team"));
    const names = (await discoverSlashCommands({ ...options, agentKind: "claude" })).map((entry) => entry.name);
    assert.ok(names.includes("/team:nested:back:review"), names.join(" "));
    assert.deepEqual(diagnostics, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("two user roots that resolve to one directory keep separate last-good listings", async (context) => {
  const { root, claudeHome, write, options } = await linkedFixture();
  const commands = join(claudeHome, "commands");
  try {
    await write(join(commands, "watch.md"), "---\ndescription: Watch\n---");
    await write(join(commands, "brief", "SKILL.md"), "---\ndescription: Brief\n---");
    await rm(join(claudeHome, "skills"), { recursive: true });
    await linkDirectory(commands, join(claudeHome, "skills"));
    const reader = new SlashCommandReader(options);
    await reader.refresh();
    const before = reader.current()?.claude;
    assert.deepEqual(before?.map((entry) => entry.name), ["/brief", "/brief:SKILL", "/watch"]);
    const readdir = filesystem.readdir;
    context.mock.method(filesystem, "readdir", (...arguments_: Parameters<typeof readdir>) => arguments_[0] === commands ? Promise.reject(Object.assign(new Error("fixture access denied"), { code: "EACCES" })) : readdir(...arguments_));
    syncBuiltinESMExports();
    await reader.refresh();
    assert.deepEqual(reader.current()?.claude, before);
    reader.stop();
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});

void test("a project read that outlives its cwd logs nothing, and the cwd's refusal logs again when it returns", async (context) => {
  const { root, homeDirectory, write, diagnostics, options } = await linkedFixture();
  const cwd = join(root, "repo");
  const commands = join(cwd, ".claude", "commands");
  try {
    await write(join(homeDirectory, "notes", "private.md"), "---\ndescription: Private\n---");
    await mkdir(commands, { recursive: true });
    await mkdir(join(cwd, ".claude", "skills"));
    await linkDirectory(join(homeDirectory, "notes"), join(commands, "home"));
    const readdir = filesystem.readdir;
    let reached: () => void = () => undefined;
    let release: () => void = () => undefined;
    let skillsRead: () => void = () => undefined;
    const atCommands = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const atSkills = new Promise<void>((resolve) => { skillsRead = resolve; });
    let held = false;
    context.mock.method(filesystem, "readdir", async (...arguments_: Parameters<typeof readdir>) => {
      if (arguments_[0] === commands && !held) { held = true; reached(); await gate; }
      if (arguments_[0] === join(cwd, ".claude", "skills")) skillsRead();
      return readdir(...arguments_);
    });
    syncBuiltinESMExports();
    const reader = new SlashCommandReader(options);
    reader.apply(paneListing(cwd));
    await atCommands;
    reader.apply({ event: "agent.list", agents: [] });
    release();
    await atSkills;
    assert.equal(diagnostics.length, 0, diagnostics.join(" | "));
    reader.apply(paneListing(cwd));
    await reader.refresh();
    assert.equal(diagnostics.filter((message) => message.endsWith(" .claude/commands/home")).length, 1, diagnostics.join(" | "));
    reader.stop();
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});

void test("an unreadable claudeHome skips the home pane's project scan with one diagnostic", async (context) => {
  const { root, homeDirectory, claudeHome, write, diagnostics, options } = await linkedFixture();
  try {
    await write(join(claudeHome, "commands", "watch.md"), "---\ndescription: Watch\n---");
    const original = filesystem.realpath;
    context.mock.method(filesystem, "realpath", (...arguments_: Parameters<typeof original>) => arguments_[0] === claudeHome ? Promise.reject(Object.assign(new Error("fixture access denied"), { code: "EACCES" })) : original(...arguments_));
    syncBuiltinESMExports();
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd: homeDirectory, projectOnly: true }), []);
    assert.equal(diagnostics.filter((message) => message.includes("cannot read: claude project .claude")).length, 1, diagnostics.join(" | "));
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});

void test("Codex root lookup reports a .git read error and thread lookup reads live and past project skills", async (context) => {
  const { root, write, diagnostics, options } = await linkedFixture();
  const liveCwd = join(root, "live");
  const nestedCwd = join(liveCwd, "nested");
  const pastCwd = join(root, "past");
  try {
    await write(join(options.codexHome, "skills", "watch", "SKILL.md"), "---\nname: watch\ndescription: Watch\n---");
    await write(join(liveCwd, ".agents", "skills", "parent-skill", "SKILL.md"), "---\nname: parent-skill\ndescription: Parent\n---");
    await write(join(nestedCwd, ".agents", "skills", "local-skill", "SKILL.md"), "---\nname: local-skill\ndescription: Local\n---");
    await write(join(pastCwd, ".agents", "skills", "past-skill", "SKILL.md"), "---\nname: past-skill\ndescription: Past\n---");
    const blockedGit = join(nestedCwd, ".git");
    const originalLstat = filesystem.lstat;
    context.mock.method(filesystem, "lstat", (...arguments_: Parameters<typeof originalLstat>) =>
      arguments_[0] === blockedGit ? Promise.reject(Object.assign(new Error("fixture access denied"), { code: "EACCES" })) : originalLstat(...arguments_));
    syncBuiltinESMExports();
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "codex", cwd: nestedCwd, projectOnly: true }), [
      { name: "/local-skill", description: "Local" },
    ]);
    assert.ok(diagnostics.some((message) => message.includes("cannot check Codex project root (Error)")));
    context.mock.restoreAll();
    syncBuiltinESMExports();
    const reader = new SlashCommandReader(options);
    await reader.refresh();
    reader.apply({
      event: "agent.list",
      agents: [{
        terminal_id: "term-codex", agent_status: "done", pane_id: "pane-codex", workspace_id: "w1",
        agent: "codex", cwd: liveCwd, agent_session: { agent: "codex", kind: "id", source: "herdr:codex", value: "THREAD-LIVE" },
      }],
    });
    await reader.refresh();
    const pastThread = "01a0ede1-7102-7b33-a371-0587ae9a5f35";
    const startedAt = new Date(Number.parseInt(pastThread.replace("-", "").slice(0, 12), 16));
    const dayFolder = join(options.codexHome, "sessions", String(startedAt.getFullYear()),
      String(startedAt.getMonth() + 1).padStart(2, "0"), String(startedAt.getDate()).padStart(2, "0"));
    await write(join(dayFolder, `rollout-2026-10-01-${pastThread}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { cwd: pastCwd } })}\n`);
    const archivedThread = "00000000-0000-4000-8000-0000000000aa";
    await write(join(options.codexHome, "archived_sessions", `rollout-2026-10-01-${archivedThread}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { cwd: pastCwd } })}\n`);
    assert.deepEqual(await reader.codexSkillNamesForThread("thread-live"), ["/watch", "/parent-skill"]);
    assert.deepEqual(await reader.codexSkillNamesForThread(pastThread), ["/watch", "/past-skill"]);
    assert.deepEqual(await reader.codexSkillNamesForThread(archivedThread), ["/watch", "/past-skill"]);
    assert.deepEqual(await reader.codexSkillNamesForThread("thread-unknown"), ["/watch"]);
    assert.deepEqual(await reader.readCodexSkillNames(pastCwd), ["/watch", "/past-skill"]);
    reader.stop();
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});

void test("Muse skills are listed without the disabled ones, and a failed read lists none", async () => {
  const { SlashCommandReader, museSkillCommands } = await import("../src/slash-commands.ts");
  const listed = museSkillCommands(JSON.stringify({ skills: [
    { name: "plan", description: "Plan\n the change", activation: "on" },
    { name: "blender", description: "Off", activation: "off" },
    { name: "bad name", description: "Invalid", activation: "on" },
  ] }));
  assert.deepEqual(listed, [{ name: "/plan", description: "Plan the change" }]);
  assert.deepEqual(museSkillCommands(JSON.stringify({ skills: [] })), []);
  assert.throws(() => museSkillCommands("not json"), SyntaxError);
  assert.equal(museSkillCommands("{}"), undefined);

  const root = await mkdtemp(join(tmpdir(), "slash-muse-"));
  try {
    for (const [read, expected] of [[() => Promise.resolve(listed), listed], [() => Promise.reject(new Error("no muse")), []]] as const) {
      const reader = new SlashCommandReader({ homeDirectory: root, claudeHome: root, codexHome: join(root, "codex"), readMuseSkills: read, onDiagnostic: () => undefined });
      await reader.refresh();
      await reader.refreshMuseSkills();
      await reader.refresh();
      assert.deepEqual(reader.current()!.muse, expected);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a failed Muse skill read keeps the last list and is tried again at the next refresh", async () => {
  const { SlashCommandReader } = await import("../src/slash-commands.ts");
  const skill = (name: string) => [{ name, description: "" }];
  const answer = (name: string) => () => Promise.resolve(skill(name));
  let muse: () => Promise<ReturnType<typeof skill> | undefined> = answer("/first");
  let now = 0;
  const root = await mkdtemp(join(tmpdir(), "slash-muse-retry-"));
  try {
    const reader = new SlashCommandReader({ homeDirectory: root, claudeHome: root, codexHome: join(root, "codex"),
      now: () => now, readMuseSkills: () => muse(), onDiagnostic: () => undefined });
    const listed = async (afterMs: number, read: typeof muse) => {
      now += afterMs;
      muse = read;
      await reader.refreshMuseSkills();
      await reader.refresh();
      return reader.current()!.muse.map(command => command.name);
    };
    assert.deepEqual(await listed(0, answer("/first")), ["/first"]);
    assert.deepEqual(await listed(10 * 60_000, () => Promise.reject(new Error("timed out"))), ["/first"]);
    assert.deepEqual(await listed(60_000, () => Promise.resolve(undefined)), ["/first"]);
    assert.deepEqual(await listed(60_000, answer("/second")), ["/second"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a hanging Muse skill read does not hold up the refresh", async () => {
  const { SlashCommandReader } = await import("../src/slash-commands.ts");
  const skills = [{ name: "/plan", description: "Plan the change" }];
  const pending = Promise.withResolvers<typeof skills | undefined>();
  let now = 0;
  const root = await mkdtemp(join(tmpdir(), "slash-muse-hanging-"));
  try {
    const reader = new SlashCommandReader({ homeDirectory: root, claudeHome: root, codexHome: join(root, "codex"),
      now: () => now, readMuseSkills: () => pending.promise, onDiagnostic: () => undefined });
    await reader.refresh();
    assert.deepEqual(reader.current()!.muse, []);
    now += 60_000;
    pending.resolve(skills);
    await reader.refreshMuseSkills();
    await reader.refresh();
    assert.deepEqual(reader.current()!.muse, skills);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("missing Muse clears skills for ten minutes and failures keep distinct safe diagnostics", async () => {
  const { SlashCommandReader, museSkillsReader } = await import("../src/slash-commands.ts");
  const root = await mkdtemp(join(tmpdir(), "slash-muse-missing-"));
  let now = 0;
  let calls = 0;
  const diagnostics: string[] = [];
  const responses = [
    { kind: "output", stdout: '\uFEFF{"skills":[{"name":"plan","activation":"on"}]}' },
    { kind: "missing", reason: "missing" },
    { kind: "failed", reason: "deadline exceeded" },
    { kind: "failed", reason: "deadline exceeded" },
    { kind: "failed", reason: "output limit exceeded" },
    { kind: "output", stdout: '{"private-output":' },
  ] as const;
  try {
    const read = museSkillsReader(() => Promise.resolve(responses[calls++]!));
    const reader = new SlashCommandReader({ homeDirectory: root, claudeHome: root, codexHome: join(root, "codex"),
      now: () => now, readMuseSkills: read, onDiagnostic: (message) => diagnostics.push(message) });
    await reader.refreshMuseSkills();
    await reader.refresh();
    assert.deepEqual(reader.current()!.muse.map((command) => command.name), ["/plan"]);
    now = 10 * 60_000;
    await reader.refreshMuseSkills();
    await reader.refresh();
    assert.deepEqual(reader.current()!.muse, []);
    now += 9 * 60_000;
    await reader.refreshMuseSkills();
    assert.equal(calls, 2);
    now += 60_000;
    await reader.refreshMuseSkills();
    await reader.refreshMuseSkills();
    await reader.refreshMuseSkills();
    await reader.refreshMuseSkills();
    assert.deepEqual(diagnostics, [
      "Slash commands: no Muse skills read (Error: deadline exceeded)",
      "Slash commands: no Muse skills read (Error: output limit exceeded)",
      "Slash commands: no Muse skills read (SyntaxError)",
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
