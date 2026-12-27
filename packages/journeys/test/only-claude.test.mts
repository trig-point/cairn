import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeCodex, requireThrowawayGuest } from "../support/only-claude.mts";

const environment = (context: TestContext, values: Record<string, string>) => {
  const before = Object.keys(values).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  context.after(() => { for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
};
const temporaryHome = async (context: TestContext) => {
  const home = await mkdtemp(join(tmpdir(), "only-claude-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".codex"));
  await writeFile(join(home, ".codex", "auth.json"), "{}");
  return home;
};
const at = (directory: string) => ({ found: true, command: "codex", directory, executable: join(directory, "codex"), environment: {} }) as const;
const absent = { found: false, command: "codex", absent: true, detail: "Service PATH did not contain codex" } as const;
const windowsGuest = { GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "2", CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "7-2" };

void test("a guest loses every Codex that setup would find, and its folder", async context => {
  environment(context, { CAIRN_MACOS_GUEST: "1", ...windowsGuest });
  for (const [platform, places, prefixes] of [
    ["darwin", ["/guest/.local/bin", "/opt/homebrew/bin"], ["/guest/.local", "/opt/homebrew"]],
    ["win32", ["D:\\tools\\npm"], ["D:\\tools\\npm"]],
  ] as const) {
    const home = await temporaryHome(context), left: string[] = [...places], commands: string[][] = [];
    await removeCodex(home, (program, args) => { commands.push([program, ...args]); left.shift(); return Promise.resolve(); },
      () => Promise.resolve(left[0] === undefined ? absent : at(left[0])), platform);
    assert.deepEqual(commands, prefixes.map(prefix => ["npm", "uninstall", "--global", "--prefix", prefix, "@openai/codex"]), platform);
    assert.deepEqual(left, []);
    await assert.rejects(stat(join(home, ".codex")), { code: "ENOENT" });
  }
});

void test("a Codex that npm can't remove, or a search that fails, stops the run and names the reason", async context => {
  environment(context, { CAIRN_MACOS_GUEST: "1" });
  const home = await temporaryHome(context);
  for (const [answer, reason] of [
    [at("/Applications/Codex.app/bin"), /Codex is still in \/Applications\/Codex\.app\/bin after npm removed it/u],
    [{ found: false, command: "codex", detail: "/bin/zsh lookup failed" }, /Codex search failed: \/bin\/zsh lookup failed/u],
  ] as const) {
    await assert.rejects(removeCodex(home, () => Promise.resolve(), () => Promise.resolve(answer), "darwin"), reason);
    assert.equal(await readFile(join(home, ".codex", "auth.json"), "utf8"), "{}");
  }
  await assert.rejects(removeCodex(home, () => Promise.reject(new Error("npm exited 1")), () => Promise.resolve(at("/opt/homebrew/bin")), "darwin"), /^Error: npm exited 1$/u);
});

void test("outside a throwaway guest nothing is searched or removed, and the refusal names what is missing", async context => {
  for (const [platform, values, reason] of [
    ["darwin", { CAIRN_MACOS_GUEST: "" }, /CAIRN_MACOS_GUEST is not 1/u],
    ["win32", { ...windowsGuest, CAIRN_WINDOWS_GUEST_INSTANCE: "" }, /missing CAIRN_WINDOWS_GUEST_INSTANCE/u],
    ["win32", { ...windowsGuest, CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "" }, /missing CAIRN_WINDOWS_GUEST_RESET_ATTEMPT/u],
    ["win32", { ...windowsGuest, CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "7-1" }, /CAIRN_WINDOWS_GUEST_RESET_ATTEMPT is not this attempt, 7-2/u],
    ["linux", { ...windowsGuest, CAIRN_MACOS_GUEST: "1" }, /no guests on linux/u],
  ] as const) {
    assert.throws(() => requireThrowawayGuest(values, platform), reason);
    environment(context, values);
    const home = await temporaryHome(context), unexpected = () => { throw new Error("Unexpected step outside a guest"); };
    await assert.rejects(removeCodex(home, unexpected, unexpected, platform), reason);
    assert.equal(await readFile(join(home, ".codex", "auth.json"), "utf8"), "{}");
  }
  assert.doesNotThrow(() => requireThrowawayGuest(windowsGuest, "win32"));
});
