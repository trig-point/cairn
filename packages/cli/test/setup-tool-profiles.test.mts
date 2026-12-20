import assert from "node:assert/strict";
import * as filesystem from "node:fs/promises";
import { appendFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";
import { fakeToolPowerShell } from "./support/setup-tool-powershell.mts";

// bash and zsh login files are POSIX shell profiles; Windows has its own PATH mechanism, covered by the PowerShell cases.
const POSIX_PROFILES = process.platform === "win32" ? "POSIX shell profile files do not exist on Windows" : false;
let appendDuringRead: string | undefined;
async function concurrentAppend(path: unknown): Promise<void> {
  if (path === appendDuringRead) { appendDuringRead = undefined; await appendFile(String(path), "export CONCURRENT_EDIT=kept\n"); }
}
mock.module("node:fs/promises", { namedExports: { ...filesystem,
  readFile: async (...argumentsList: Parameters<typeof filesystem.readFile>) => { const result = await filesystem.readFile(...argumentsList); await concurrentAppend(argumentsList[0]); return result; },
  open: async (...argumentsList: Parameters<typeof filesystem.open>) => {
    const handle = await filesystem.open(...argumentsList);
    const original = handle.readFile.bind(handle);
    mock.method(handle, "readFile", async (options: Parameters<typeof original>[0]) => { const result = await original(options); await concurrentAppend(argumentsList[0]); return result; });
    return handle;
  },
} });
const platform = await import("../src/setup-tool-platform.ts");
const { exposeToolDirectory } = platform;
async function sandbox(run: (context: SetupToolContext, home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "setup-profiles-"));
  const context: SetupToolContext = { platform: "darwin", architecture: "arm64", environment: { HOME: home, SHELL: "/bin/bash" }, signal: new AbortController().signal };
  try { await run(context, home); }
  finally { appendDuringRead = undefined; mock.restoreAll(); await rm(home, { recursive: true, force: true }); }
}

void test("bash appends to its first existing login file without hiding another file", { skip: POSIX_PROFILES }, async () => {
  for (const names of [[".profile"], [".bash_login", ".profile"], [".bash_profile", ".bash_login", ".profile"], []]) {
    await sandbox(async (context, home) => {
      for (const name of names) await writeFile(join(home, name), `export EXISTING=${name}\n`);
      const selected = names[0] ?? ".bash_profile";
      await exposeToolDirectory(context, join(home, "bin"));
      assert.ok((await readFile(join(home, selected), "utf8")).includes("export PATH="));
      for (const name of names.slice(1)) assert.equal(await readFile(join(home, name), "utf8"), `export EXISTING=${name}\n`);
      if (selected !== ".bash_profile") await assert.rejects(readFile(join(home, ".bash_profile")), { code: "ENOENT" });
    });
  }
});

void test("zsh honors ZDOTDIR and absolute shell paths by basename", { skip: POSIX_PROFILES }, async () => {
  await sandbox(async (context, home) => {
    const directory = join(home, "zsh config");
    await mkdir(directory);
    const configured = { ...context, environment: { ...context.environment, SHELL: "/bin/zsh", ZDOTDIR: directory } };
    await exposeToolDirectory(configured, join(home, "bin"));
    assert.ok((await readFile(join(directory, ".zprofile"), "utf8")).includes("export PATH="));
    await assert.rejects(readFile(join(home, ".zprofile")), { code: "ENOENT" });
    assert.equal(await platform.toolShellProfile({ ...configured, environment: { ...configured.environment, SHELL: "/opt/homebrew/bin/zsh" } }), join(directory, ".zprofile"));
    assert.equal(await platform.toolShellProfile({ ...context, environment: { ...context.environment, SHELL: "/usr/local/bin/bash" } }), join(home, ".bash_profile"));
    for (const environment of [{ SHELL: "bash" }, { SHELL: "/bin/fish" }, { SHELL: "/bin/zsh", ZDOTDIR: "relative" }]) {
      await assert.rejects(platform.toolShellProfile({ ...context, environment: { ...context.environment, ...environment } }));
    }
  });
});

void test("Windows PATH commands preserve raw references and registry expansion type", { skip: process.platform === "win32" }, async () => {
  await sandbox(async (context, home) => {
    const capture = join(home, "command.txt");
    await exposeToolDirectory({ ...context, platform: "win32", environment: { ...await fakeToolPowerShell(home, { capture, output: "present" }), LOCALAPPDATA: home } }, "C:\\cairn-tools");
    const source = await readFile(capture, "utf8");
    assert.match(source, /GetValue\('Path','',\[Microsoft\.Win32\.RegistryValueOptions\]::DoNotExpandEnvironmentNames\)/u);
    assert.match(source, /SetValue\('Path',.*\[Microsoft\.Win32\.RegistryValueKind\]::ExpandString\)/u);
    assert.match(source, /\$updated=if \(\[string\]::IsNullOrEmpty\(\$value\)\) \{ \$directory \} else \{ \$directory\+';'\+\$value \}/u);
    assert.match(source, /SetValue\('Path',\$updated,/u);
  });
});

void test("profile writes append without losing an edit made after the read", { skip: POSIX_PROFILES }, async () => {
  await sandbox(async (context, home) => {
    const profile = join(home, ".profile");
    await writeFile(profile, "export ORIGINAL=kept\n");
    const before = await lstat(profile);
    appendDuringRead = profile;
    await exposeToolDirectory(context, join(home, "bin"));
    const text = await readFile(profile, "utf8");
    assert.ok(text.startsWith("export ORIGINAL=kept\nexport CONCURRENT_EDIT=kept\n"));
    assert.equal((await lstat(profile)).ino, before.ino);
  });
});

void test("owned symlink targets receive the PATH append without replacing the link", { skip: POSIX_PROFILES }, async () => {
  await sandbox(async (context, home) => {
    const target = join(home, "managed-profile");
    const profile = join(home, ".bash_profile");
    await writeFile(target, "export MANAGED=yes\n");
    await symlink(target, profile);
    await exposeToolDirectory(context, join(home, "bin"));
    assert.equal((await lstat(profile)).isSymbolicLink(), true);
    assert.ok((await readFile(target, "utf8")).startsWith("export MANAGED=yes\nexport PATH="));
    await rm(target);
    await assert.rejects(exposeToolDirectory(context, join(home, "bin")), /Repair the profile symlink/u);
  });
});

void test("removing the PATH lines setup added gives back the profile's original bytes", { skip: POSIX_PROFILES }, async () => {
  const { removeLineInPlace } = await import("../src/uninstall-lines.ts");
  for (const [original, restored] of [["", ""], ["export EXISTING=kept\n", "export EXISTING=kept\n"], ["export EXISTING=kept", "export EXISTING=kept\n"]] as const) {
    await sandbox(async (context, home) => {
      const profile = join(home, ".bash_profile");
      await writeFile(profile, original);
      for (const tool of ["herdr", "cloudflared"]) await exposeToolDirectory(context, join(home, tool));
      assert.ok((await readFile(profile, "utf8")).endsWith(`export PATH='${join(home, "cloudflared")}':"$PATH"\n`));
      for (const tool of ["cloudflared", "herdr"]) assert.notEqual(await removeLineInPlace(profile, `export PATH='${join(home, tool)}':"$PATH"`), undefined);
      assert.equal(await readFile(profile, "utf8"), restored);
    });
  }
});
