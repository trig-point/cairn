import { linkDirectory } from "../../../test-support/symlink.mts";
import filesystem from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { discoverSlashCommands, SlashCommandReader } from "../src/slash-commands.ts";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "slash-review-")));
  const homeDirectory = join(root, "home");
  const claudeHome = join(homeDirectory, ".claude");
  await mkdir(join(claudeHome, "commands"), { recursive: true });
  const diagnostics: string[] = [];
  const options = { homeDirectory, claudeHome, codexHome: join(homeDirectory, ".codex"), onDiagnostic: (message: string) => { diagnostics.push(message); } };
  return { root, options, diagnostics };
}

void test("user links stay usable inside and outside home, and a project link that escapes is refused", async () => {
  const { root, options, diagnostics } = await fixture();
  try {
    const shared = join(options.homeDirectory, "Developer", "canary-probe");
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "SKILL.md"), "---\nname: canary-probe\n---");
    await mkdir(join(options.claudeHome, "skills"));
    await linkDirectory(shared, join(options.claudeHome, "skills", "canary-probe"));
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.md"), "---\ndescription: Private\n---");
    await linkDirectory(outside, join(options.claudeHome, "commands", "escape"));
    const plugin = join(options.homeDirectory, "plugin");
    await mkdir(join(plugin, "commands"), { recursive: true });
    await writeFile(join(shared, "allowed.md"), "---\ndescription: Shared\n---");
    await mkdir(join(options.claudeHome, "plugins"));
    await writeFile(join(options.claudeHome, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "demo@market": [{ scope: "user", installPath: plugin }] } }));
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), [{ name: "/canary-probe", description: "" }, { name: "/escape:secret", description: "Private" }]);
    assert.equal(diagnostics.length, 0);
    const cwd = join(root, "repo");
    await mkdir(join(cwd, ".claude", "commands"), { recursive: true });
    await linkDirectory(outside, join(cwd, ".claude", "commands", "escape"));
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd, projectOnly: true }), []);
    assert.equal(diagnostics.filter((message) => message.includes("escape")).length, 1);
    assert.ok(diagnostics.every((message) => !message.includes(root)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("failed roots retain their own entries and revision, clean empty roots clear", async (context) => {
  const { root, options, diagnostics } = await fixture();
  const commands = join(options.claudeHome, "commands");
  try {
    await writeFile(join(commands, "watch.md"), "---\ndescription: Watch\n---");
    const reader = new SlashCommandReader(options);
    await reader.refresh();
    const previous = reader.current();
    const readdir = filesystem.readdir;
    context.mock.method(filesystem, "readdir", (...arguments_: Parameters<typeof readdir>) => {
      if (arguments_[0] === commands) return Promise.reject(Object.assign(new Error("fixture access denied"), { code: "EACCES" }));
      return readdir(...arguments_);
    });
    syncBuiltinESMExports();
    await reader.refresh();
    assert.deepEqual(reader.current(), previous);
    assert.ok(diagnostics.length > 0);
    context.mock.restoreAll(); syncBuiltinESMExports();
    await rm(join(commands, "watch.md"));
    await reader.refresh();
    assert.deepEqual(reader.current()?.claude, []);
    assert.notEqual(reader.current()?.revision, previous?.revision);
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});
