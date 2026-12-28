import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { removeCodex, requireThrowawayGuest } from "../support/only-claude.mts";
import { claudeSettings, claudeState, pointAgentsAtStandIn } from "../support/stand-in-model.mts";
import { windowsHarnessDirectory } from "../support/install-windows-attempt.mts";
import { fakeWindowsMachine } from "./support/windows-machine.fixture.mts";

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

void test("a Windows guest loses the Codex from OpenAI's installer without npm, and then the one from npm", async context => {
  const home = await temporaryHome(context), local = join(home, "AppData", "Local"), installer = join(local, "Programs", "OpenAI", "Codex");
  environment(context, { ...windowsGuest, LOCALAPPDATA: local });
  const program = join(home, ".codex", "packages", "standalone", "current", "bin");
  await mkdir(program, { recursive: true });
  await mkdir(installer, { recursive: true });
  await symlink(program, join(installer, "bin"), "junction");
  const commands: string[] = [];
  const search = () => stat(join(installer, "bin")).then(() => at(join(installer, "bin")), () => commands.length === 0 ? at("D:\\tools\\npm") : absent);
  await removeCodex(home, (name, args) => { commands.push([name, ...args].join(" ")); return Promise.resolve(); }, search, "win32");
  assert.deepEqual(commands, ["npm uninstall --global --prefix D:\\tools\\npm @openai/codex"]);
  assert.deepEqual(await readdir(join(local, "Programs", "OpenAI")), []);
  await assert.rejects(stat(join(home, ".codex")), { code: "ENOENT" });
});

void test("a Codex that npm can't remove, or a search that fails, stops the run and names the reason", async context => {
  environment(context, { CAIRN_MACOS_GUEST: "1" });
  const home = await temporaryHome(context);
  for (const [answer, reason] of [
    [at("/Applications/Codex.app/bin"), /Codex is still in \/Applications\/Codex\.app\/bin after its removal/u],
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

void test("a machine without Codex gets Claude's stand-in settings and no Codex folder", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-stand-in-"));
  context.after(() => rm(folder, { recursive: true }));
  await pointAgentsAtStandIn(folder, "no-codex");
  assert.equal(await readFile(join(folder, ".claude", "settings.json"), "utf8"), claudeSettings(undefined));
  assert.equal(await readFile(join(folder, ".claude.json"), "utf8"), claudeState(undefined));
  await assert.rejects(stat(join(folder, ".codex")), { code: "ENOENT" });
});

void test("Windows inventory leaves only Claude in a reset guest, and refuses that choice anywhere else", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  const guest = { CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-1" };
  for (const [choice, proof, failure] of [
    ["true", { ...guest, CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "" }, /missing CAIRN_WINDOWS_GUEST_RESET_ATTEMPT/u],
    ["claude", guest, /CAIRN_RUN_WITHOUT_CODEX must be true or false, not claude/u],
    ["true", guest, undefined], ["", {}, undefined], ["false", {}, undefined],
  ] as const) {
    const home = await mkdtemp(join(directory, "home-"));
    await writeFile(join(home, "codex.cmd"), "fixture");
    const result = run("inventory", { FIXTURE_HOME: home, LOCALAPPDATA: home, RUNNER_TEMP: home, SystemRoot: "C:\\Windows", CAIRN_INSTALLED_AGENT: "claude", CAIRN_RUN_WITHOUT_CODEX: choice, ...proof });
    const codexSteps = result.stdout.split("\n").filter(line => line.startsWith("Fixture: "));
    if (failure) {
      assert.equal(result.status, 1);
      assert.match(result.stderr, failure);
      assert.deepEqual(codexSteps, []);
      continue;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, choice === "true" ? /^Later steps use: claude$/mu : /^Later steps use: both agents$/mu);
    assert.deepEqual(codexSteps, choice === "true" ? ["Fixture: npm uninstall --global --prefix C:\\guest\\npm @openai/codex"] : [`Fixture: codex install ${MANAGED_CODEX_VERSION}`, "Fixture: codex login"]);
    assert.deepEqual((await readdir(home)).filter(name => name === ".codex" || name === "codex.cmd").sort(), choice === "true" ? [] : [".codex", "codex.cmd"]);
    assert.match(await readFile(join(home, ".claude", "settings.json"), "utf8"), /ANTHROPIC_BASE_URL/u);
  }
});

void test("a Windows step given another choice than the run started with ends red and names both, and cleanup still runs by the first", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  for (const [chosen, given, agents] of [["true", "", "claude"], ["false", "true", "both agents"]] as const) {
    const home = await mkdtemp(join(directory, "home-")), statePath = join(windowsHarnessDirectory(home, "1-1"), "state.json");
    await writeFile(join(home, "codex.cmd"), "fixture");
    const step = (stage: string, choice: string) => run(stage, { FIXTURE_HOME: home, LOCALAPPDATA: home, RUNNER_TEMP: home, SystemRoot: "C:\\Windows",
      CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-1", CAIRN_RUN_WITHOUT_CODEX: choice });
    const state = async () => JSON.parse(await readFile(statePath, "utf8")) as { outcomes: Record<string, string> };
    const both = (stage: string) => new RegExp(`Windows ${stage} has CAIRN_RUN_WITHOUT_CODEX=${given || "false"}, but this run started with ${chosen}`, "u");
    assert.equal(step("inventory", chosen).status, 0);
    const refused = step("save", given);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, both("save"));
    assert.equal((await state()).outcomes.save, undefined);
    await writeFile(statePath, JSON.stringify({ ...await state(), started: true }));
    await mkdir(join(home, "Cairn", "bin"), { recursive: true });
    await writeFile(join(home, "Cairn", "bin", "cairn.cmd"), "fixture launcher");
    const cleaned = step("uninstall", given);
    assert.equal(cleaned.status, 1);
    assert.match(cleaned.stderr, both("uninstall"));
    assert.equal((await state()).outcomes.uninstall, "success");
    assert.match(cleaned.stdout, new RegExp(`^Later steps use: ${agents}$`, "mu"));
  }
});
