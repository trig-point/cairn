import assert from "node:assert/strict";
import filesystem, { mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { discoverSlashCommands } from "../src/slash-commands.ts";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";

const windowsOnly = process.platform === "win32" ? false : "junctions and UNC targets exist only on Windows";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "slash-windows-")));
  const homeDirectory = join(root, "home");
  const claudeHome = join(homeDirectory, ".claude");
  await mkdir(join(claudeHome, "commands"), { recursive: true });
  await mkdir(join(claudeHome, "skills"), { recursive: true });
  const diagnostics: string[] = [];
  const options = { homeDirectory, claudeHome, codexHome: join(homeDirectory, ".codex"), onDiagnostic: (message: string) => { diagnostics.push(message); } };
  return { root, claudeHome, diagnostics, options };
}

void test("a skill junction outside home lists and a junction cycle is refused once", { skip: windowsOnly }, async () => {
  const { root, claudeHome, diagnostics, options } = await fixture();
  try {
    const skill = join(root, "agent-config", "skills", "orchestrator");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: orchestrator\ndescription: Run the crew\n---\nsecret");
    await linkDirectory(skill, join(claudeHome, "skills", "orchestrator"));
    assert.match(await readlink(join(claudeHome, "skills", "orchestrator")), /agent-config/u);
    await writeFile(join(claudeHome, "commands", "ok.md"), "---\ndescription: Fine\n---");
    await linkDirectory(join(claudeHome, "commands"), join(claudeHome, "commands", "cycle"));
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), [
      { name: "/ok", description: "Fine" },
      { name: "/orchestrator", description: "Run the crew" },
    ]);
    assert.equal(diagnostics.length, 1, diagnostics.join(" | "));
    assert.ok(diagnostics[0]?.endsWith(" commands/cycle"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("links to UNC and device paths are refused before they are followed", { skip: windowsOnly || fileSymlinkSkip }, async () => {
  const { root, claudeHome, diagnostics, options } = await fixture();
  try {
    await writeFile(join(claudeHome, "commands", "ok.md"), "---\ndescription: Fine\n---");
    await symlink("\\\\127.0.0.1\\cairn-missing-share\\commands", join(claudeHome, "commands", "share"), "dir");
    await symlink("\\\\.\\pipe\\cairn-missing-pipe", join(claudeHome, "commands", "pipe.md"), "file");
    await mkdir(join(claudeHome, "skills", "remote"));
    await symlink("\\\\127.0.0.1\\cairn-missing-share\\SKILL.md", join(claudeHome, "skills", "remote", "SKILL.md"), "file");
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude" }), [{ name: "/ok", description: "Fine" }]);
    assert.equal(diagnostics.length, 3, diagnostics.join(" | "));
    assert.ok(diagnostics.some((message) => message.includes("network path") && message.endsWith(" commands/share")));
    assert.ok(diagnostics.some((message) => message.includes("device path") && message.endsWith(" commands/pipe.md")));
    assert.ok(diagnostics.some((message) => message.includes("network path") && message.endsWith(" skills/remote/SKILL.md")));
    assert.ok(diagnostics.every((message) => !message.includes("127.0.0.1")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a project .claude linked to a UNC share is refused without a native realpath on it", { skip: windowsOnly || fileSymlinkSkip }, async (context) => {
  const { root, diagnostics, options } = await fixture();
  const cwd = join(root, "repo");
  const linked = join(cwd, ".claude");
  try {
    await mkdir(cwd);
    await symlink("\\\\127.0.0.1\\cairn-missing-share\\claude", linked, "dir");
    const resolved: string[] = [];
    const original = filesystem.realpath;
    context.mock.method(filesystem, "realpath", (...arguments_: Parameters<typeof original>) => {
      resolved.push(String(arguments_[0]));
      return String(arguments_[0]).startsWith(linked) ? Promise.reject(Object.assign(new Error("fixture share"), { code: "ENOENT" })) : original(...arguments_);
    });
    syncBuiltinESMExports();
    assert.deepEqual(await discoverSlashCommands({ ...options, agentKind: "claude", cwd, projectOnly: true }), []);
    assert.deepEqual(resolved.filter((path) => path.startsWith(linked)), []);
    assert.ok(diagnostics.some((message) => message.includes("network path")), diagnostics.join(" | "));
  } finally { context.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});
